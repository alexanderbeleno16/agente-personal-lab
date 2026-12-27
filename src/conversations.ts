import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './auth/db.ts'

export type GenerationState = 'pending' | 'generating' | 'completed' | 'cancelled' | 'interrupted' | 'error'
export type ChatEvent = { type: string; [key: string]: unknown }
export type ContextMessage = { role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }
export type ConversationModelSelection = { providerId: string; modelId: string }
type ConversationRow = {
  id: string; title: string; updatedAt: number; createdAt: number; archived: number;
  originId: string | null; modelSelection: string | null
}
type Conversation = Omit<ConversationRow, 'modelSelection'> & { modelSelection: ConversationModelSelection | null }
type Message = { id: string; position: number; content: string; state: GenerationState; createdAt: number; metadata: string }
type TurnRow = Message & { userId: string; prompt: string; runId: string | null }
export type ChatRun = { id: string; conversationId: string; messageId: string; userId: string; prompt: string; position: number }

export class ChatError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const projection = 'c.id, c.title, c.updated_at AS updatedAt, c.created_at AS createdAt, c.archived, c.origin_id AS originId, c.model_selection AS modelSelection'
const searchable = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

function decodeSelection(value: string | null): ConversationModelSelection | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const raw = parsed as Record<string, unknown>
    if (typeof raw.providerId !== 'string' || typeof raw.modelId !== 'string') return null
    return { providerId: raw.providerId, modelId: raw.modelId }
  } catch { return null }
}

function encodeSelection(value: ConversationModelSelection | null | undefined): string | null {
  return value ? JSON.stringify({ providerId: value.providerId, modelId: value.modelId }) : null
}

function mapConversation(row: ConversationRow): Conversation {
  return { ...row, modelSelection: decodeSelection(row.modelSelection) }
}

function parseMetadata(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

function autoTitle(prompt: string) {
  const text = prompt.replace(/\s+/gu, ' ').trim()
  const letters = Array.from(text)
  if (letters.length <= 60) return text
  const shortened = letters.slice(0, 59).join('')
  const lastSpace = shortened.lastIndexOf(' ')
  return `${lastSpace > 36 ? shortened.slice(0, lastSpace) : shortened}…`
}

export class ConversationStore {
  private readonly db: DatabaseSync
  private readonly now: () => number

  constructor(db: DatabaseSync, now = Date.now) {
    this.db = db
    this.now = now
  }

  recoverInterrupted() {
    transaction(this.db, () => {
      this.db.exec(`UPDATE chat_messages SET state='interrupted' WHERE state IN ('pending','generating')`)
      this.db.prepare(`UPDATE chat_runs SET state='interrupted', updated_at=? WHERE state IN ('pending','generating')`).run(this.now())
    })
  }

  find(owner: string, id: string) {
    const row = this.db.prepare(`SELECT ${projection} FROM chat_conversations c WHERE c.owner_id=? AND c.id=?`)
      .get(owner, id) as ConversationRow | undefined
    if (!row) throw new ChatError(404, 'Conversación no encontrada.')
    return mapConversation(row)
  }

  list(owner: string, archived: boolean, query: string, cursor?: { updatedAt: number; id: string }) {
    const q = searchable(query.trim())
    const rows = this.db.prepare(`
      SELECT ${projection} FROM chat_conversations c
      WHERE c.owner_id=? AND c.archived=? AND (c.updated_at, c.id) < (?, ?)
      AND (? = '' OR instr(c.search_title, ?) > 0 OR EXISTS (
        SELECT 1 FROM chat_messages m WHERE m.conversation_id=c.id AND instr(m.search_text, ?) > 0
      ))
      ORDER BY c.updated_at DESC, c.id DESC LIMIT 26
    `).all(owner, Number(archived), cursor?.updatedAt ?? Number.MAX_SAFE_INTEGER, cursor?.id ?? '', q, q, q) as ConversationRow[]
    const items = rows.slice(0, 25).map(mapConversation)
    const last = items.at(-1)
    return { items, cursor: rows.length > 25 && last ? { updatedAt: last.updatedAt, id: last.id } : null }
  }

  thread(owner: string, id: string, before = Number.MAX_SAFE_INTEGER) {
    const conversation = this.find(owner, id)
    const rows = this.db.prepare(`
      SELECT a.id, a.position, a.content, a.state, a.created_at AS createdAt, a.metadata,
        u.id AS userId, u.content AS prompt, r.id AS runId
      FROM chat_messages a JOIN chat_messages u
        ON u.conversation_id=a.conversation_id AND u.position=a.position AND u.role='user'
      LEFT JOIN chat_runs r ON r.message_id=a.id
      WHERE a.conversation_id=? AND a.role='assistant' AND a.position<? ORDER BY a.position DESC LIMIT 26
    `).all(id, before) as TurnRow[]
    const turns = rows.slice(0, 25).reverse().map(({ content, metadata, ...turn }) => {
      const parsedMetadata = parseMetadata(metadata)
      return {
        ...turn, events: JSON.parse(content) as ChatEvent[], error: String(parsedMetadata.error ?? ''),
        metadata: parsedMetadata,
      }
    })
    return { conversation, turns, before: rows.length > 25 ? turns[0].position : null }
  }

  duplicate(owner: string, requestId: string) {
    return this.db.prepare(`SELECT r.id, r.message_id AS messageId, a.conversation_id AS conversationId
      FROM chat_runs r JOIN chat_messages a ON a.id=r.message_id WHERE r.owner_id=? AND r.request_id=?`)
      .get(owner, requestId) as Pick<ChatRun, 'id' | 'messageId' | 'conversationId'> | undefined
  }

  begin(owner: string, requestId: string, prompt: string, conversationId?: string,
    branch?: { userId: string; regenerate: boolean },
    selection?: ConversationModelSelection | null): ChatRun {
    return transaction(this.db, () => {
      if (this.db.prepare("SELECT 1 FROM chat_runs WHERE state IN ('pending','generating') LIMIT 1").get()) {
        throw new ChatError(409, 'El modelo está ocupado. Tu mensaje aún no se envió.')
      }
      const now = this.now()
      let id = conversationId
      const source = id ? this.find(owner, id) : undefined
      let position = 1
      if (branch) {
        if (!source) throw new ChatError(404, 'Conversación no encontrada.')
        const anchor = this.db.prepare(`SELECT position, content FROM chat_messages
          WHERE id=? AND conversation_id=? AND role='user'`).get(branch.userId, source.id) as Pick<Message, 'position' | 'content'> | undefined
        if (!anchor) throw new ChatError(404, 'Mensaje no encontrado.')
        if (branch.regenerate) prompt = anchor.content
        id = randomUUID()
        position = anchor.position
        const title = `${autoTitle(prompt)} · Rama`
        const inherited = selection !== undefined ? encodeSelection(selection) : encodeSelection(source.modelSelection)
        this.db.prepare(`INSERT INTO chat_conversations(id,owner_id,title,search_title,created_at,updated_at,origin_id,origin_position,model_selection)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(id, owner, title, searchable(title), now, now, source.id, position, inherited)
        this.db.prepare(`INSERT INTO chat_messages(id,conversation_id,position,role,created_at,content,search_text,model_context,state,metadata)
          SELECT lower(hex(randomblob(16))), ?, position, role, created_at, content, search_text, model_context,
            CASE WHEN state IN ('pending','generating') THEN 'interrupted' ELSE state END, metadata
          FROM chat_messages WHERE conversation_id=? AND position<?`).run(id, source.id, position)
      } else if (!id) {
        id = randomUUID()
        const title = autoTitle(prompt)
        this.db.prepare(`INSERT INTO chat_conversations(id,owner_id,title,search_title,created_at,updated_at,model_selection) VALUES (?,?,?,?,?,?,?)`)
          .run(id, owner, title, searchable(title), now, now, encodeSelection(selection))
      } else {
        if (source?.archived) throw new ChatError(409, 'Desarchivá el chat para continuarlo.')
        if (selection !== undefined) {
          this.db.prepare('UPDATE chat_conversations SET model_selection=? WHERE id=? AND owner_id=?')
            .run(encodeSelection(selection), id, owner)
        }
        position = Number(this.db.prepare('SELECT COALESCE(MAX(position),0)+1 AS position FROM chat_messages WHERE conversation_id=?')
          .get(id)?.position)
      }
      const runId = randomUUID()
      const messageId = randomUUID()
      const userId = randomUUID()
      const insert = this.db.prepare(`INSERT INTO chat_messages(id,conversation_id,position,role,created_at,content,search_text,state)
        VALUES (?,?,?,?,?,?,?,?)`)
      insert.run(userId, id, position, 'user', now, prompt, searchable(prompt), 'completed')
      insert.run(messageId, id, position, 'assistant', now, '[]', '', 'pending')
      this.db.prepare(`INSERT INTO chat_runs(id,owner_id,request_id,message_id,state,created_at,updated_at) VALUES (?,?,?,?,'pending',?,?)`)
        .run(runId, owner, requestId, messageId, now, now)
      this.db.prepare('UPDATE chat_conversations SET updated_at=? WHERE id=?').run(now, id)
      return { id: runId, conversationId: id, messageId, userId, prompt, position }
    })
  }

  selectContext(owner: string, id: string, before: number, after = 0): ContextMessage[] {
    this.find(owner, id)
    const rows = this.db.prepare(`SELECT model_context AS context FROM chat_messages
      WHERE conversation_id=? AND role='assistant' AND state='completed' AND model_context IS NOT NULL
        AND position>? AND position<? ORDER BY position LIMIT 65`).all(id, after, before) as { context: string }[]
    if (rows.length > 64 || rows.reduce((size, row) => size + Buffer.byteLength(row.context), 0) > 192 * 1024) {
      throw new ChatError(409, 'El contexto excede el límite de esta conversación. Iniciá una rama o un chat nuevo.')
    }
    return rows.flatMap(({ context }) => JSON.parse(context) as ContextMessage[])
  }

  write(run: ChatRun, state: GenerationState, events: ChatEvent[], context?: ContextMessage[], metadata: Record<string, unknown> = {}) {
    const now = this.now()
    transaction(this.db, () => {
      const text = events.flatMap(event => event.type === 'text' && typeof event.text === 'string' ? [event.text] : []).join(' ')
      this.db.prepare(`UPDATE chat_messages SET state=?, content=?, search_text=?, model_context=?, metadata=? WHERE id=?`)
        .run(state, JSON.stringify(events), searchable(text), context ? JSON.stringify(context) : null, JSON.stringify(metadata), run.messageId)
      this.db.prepare(`UPDATE chat_runs SET state=?, updated_at=?, metadata=? WHERE id=?`)
        .run(state, now, JSON.stringify(metadata), run.id)
      if (state !== 'pending' && state !== 'generating') {
        this.db.prepare('UPDATE chat_conversations SET updated_at=MAX(updated_at, ?) WHERE id=?').run(now, run.conversationId)
      }
    })
  }

  setModel(owner: string, id: string, selection: ConversationModelSelection | null) {
    this.find(owner, id)
    this.db.prepare('UPDATE chat_conversations SET model_selection=? WHERE owner_id=? AND id=?')
      .run(encodeSelection(selection), owner, id)
    return this.find(owner, id)
  }

  change(owner: string, id: string, change: { title: string } | { archived: boolean }) {
    this.find(owner, id)
    if ('title' in change) this.db.prepare('UPDATE chat_conversations SET title=?, search_title=?, title_custom=1, updated_at=? WHERE owner_id=? AND id=?')
      .run(change.title, searchable(change.title), this.now(), owner, id)
    else this.db.prepare('UPDATE chat_conversations SET archived=? WHERE owner_id=? AND id=?').run(Number(change.archived), owner, id)
    return this.find(owner, id)
  }

  remove(owner: string, id: string) {
    this.find(owner, id)
    this.db.prepare('DELETE FROM chat_conversations WHERE id=? AND owner_id=?').run(id, owner)
  }
}
