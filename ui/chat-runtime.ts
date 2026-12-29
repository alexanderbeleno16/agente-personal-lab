import { ChatError, type ChatEvent, type ChatRun, type ContextMessage, type ConversationStore, type GenerationState } from '../src/conversations.ts'
import { managedInferenceModel } from '../src/managed-chat.ts'
import type { ManagedLlamaLease } from '../src/managed-llama.ts'
import type { ModelSelectionRef, ProviderStore, PublicModelSnapshot, ResolvedModel } from '../src/providers.ts'
import type { Generate } from './chat-provider.ts'

type Active = {
  owner: string
  run: ChatRun
  events: ChatEvent[]
  bytes: number
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
  stop?: 'cancelled' | 'interrupted' | 'error'
  metadata: Record<string, unknown>
  task: Promise<void>
}

const maxTurnBytes = 256 * 1024
const sensitive = /^(authorization|proxy-authorization|cookie|api[-_]?key|password|(?:access[-_]?|refresh[-_]?|id[-_]?|auth[-_]?)?token|(?:client[-_]?)?secret)$/i
const knownSecrets = () => Object.entries(process.env).flatMap(([key, value]) =>
  (key.startsWith('MCP_SECRET_') || key.startsWith('MODEL_SECRET_')) && value ? [value] : [])

function scrub<T>(value: T, secrets: string[], toolOutput = false, managedKey?: string): T {
  if (typeof value === 'string') {
    if (toolOutput && /^\s*[{\[]/.test(value)) {
      try { return JSON.stringify(scrub(JSON.parse(value), secrets, true, managedKey)) as T }
      catch { /* Plain text or truncated JSON is still checked for known values. */ }
    }
    return secrets.reduce((text, secret) => text.replaceAll(secret, '[credencial oculta]'), value) as T
  }
  if (Array.isArray(value)) return value.map(item => scrub(item, secrets, toolOutput, managedKey)) as T
  if (value && typeof value === 'object') {
    const isResultEvent = 'type' in value && value.type === 'toolEnd'
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [managedKey ? key.replaceAll(managedKey, '[credencial oculta]') : key, sensitive.test(key) ? '[credencial oculta]'
        : scrub(item, secrets, toolOutput || key === 'toolResult' || (isResultEvent && key === 'result'), managedKey)])) as T
  }
  return value
}

function selectionMetadata(snapshot: PublicModelSnapshot) {
  return {
    provider: { id: snapshot.providerId, name: snapshot.providerName, kind: snapshot.providerKind },
    model: { id: snapshot.modelId, displayName: snapshot.modelDisplayName },
    parameters: { ...snapshot.parameters },
  }
}

export class ChatRuntime {
  private active?: Active
  private closed = false
  private readonly store: ConversationStore
  private readonly providers: ProviderStore
  private readonly generate?: Generate
  private readonly publish: (owner: string, conversation: string, event: ChatEvent) => void

  constructor(store: ConversationStore, providers: ProviderStore, generate: Generate | undefined,
    publish: ChatRuntime['publish']) {
    this.store = store
    this.providers = providers
    this.generate = generate
    this.publish = publish
    store.recoverInterrupted()
  }

  get ready() { return Boolean(this.generate) && !this.closed }

  snapshot(owner: string, id: string, before?: number) {
    const data = this.store.thread(owner, id, before)
    const active = this.active
    const turn = active?.owner === owner && active.run.conversationId === id
      ? data.turns.find(item => item.id === active.run.messageId) : undefined
    if (turn && active) turn.events = active.events
    return data
  }

  private resolveSelection(owner: string, conversation: string | undefined,
    branch: { userId: string; regenerate: boolean } | undefined, requested: unknown): {
    resolved: ResolvedModel
    explicit: ModelSelectionRef | null | undefined
  } {
    const source = conversation ? this.store.find(owner, conversation) : undefined
    if (requested === null) {
      return { resolved: this.providers.resolveModel(undefined), explicit: null }
    }
    if (requested !== undefined) {
      const resolved = this.providers.resolveModel(requested)
      return { resolved, explicit: resolved.ref }
    }
    if (branch && source) {
      if (source.modelSelection) {
        const resolved = this.providers.resolveModel(source.modelSelection)
        return { resolved, explicit: source.modelSelection }
      }
      return { resolved: this.providers.resolveModel(undefined), explicit: null }
    }
    if (source?.modelSelection) {
      return { resolved: this.providers.resolveModel(source.modelSelection), explicit: undefined }
    }
    return { resolved: this.providers.resolveModel(undefined), explicit: undefined }
  }

  start(owner: string, requestId: string, prompt: string, conversation?: string,
    branch?: { userId: string; regenerate: boolean }, requested?: unknown) {
    if (conversation) this.store.find(owner, conversation)
    const previous = this.store.duplicate(owner, requestId)
    if (previous) return previous
    if (!this.generate || this.closed) throw new ChatError(409, 'El modelo no está disponible.')
    if (this.active) throw new ChatError(409, 'El modelo está ocupado. Tu mensaje aún no se envió.')
    const secrets = knownSecrets()
    if (secrets.some(secret => prompt.includes(secret))) throw new ChatError(400, 'Retirá la credencial configurada antes de enviar el mensaje.')
    const { resolved, explicit } = this.resolveSelection(owner, conversation, branch, requested)
    const run = this.store.begin(owner, requestId, prompt, conversation, branch, explicit)
    const metadata = scrub(selectionMetadata(resolved.snapshot), secrets)
    const active: Active = {
      owner, run, events: [], bytes: 0, controller: new AbortController(), metadata, task: Promise.resolve(),
    }
    this.active = active
    this.send(active, { type: 'ask', prompt: run.prompt, userId: run.userId, position: run.position,
      model: resolved.snapshot })
    active.task = this.execute(active, this.generate, !branch, resolved)
    return { id: run.id, conversationId: run.conversationId, messageId: run.messageId }
  }

  private send(active: Active, event: ChatEvent) {
    const { run } = active
    this.publish(active.owner, run.conversationId, {
      ...event, conversationId: run.conversationId, messageId: run.messageId, runId: run.id,
    })
  }

  private async execute(active: Active, generate: Generate, allowTools: boolean, resolved: ResolvedModel) {
    const { run, owner, controller } = active
    const secrets = knownSecrets()
    let state: GenerationState = 'completed'
    let context: ContextMessage[] | undefined
    let metadata: Record<string, unknown> = active.metadata
    let error = ''
    let pendingText: ChatEvent | undefined
    let lease: ManagedLlamaLease | undefined
    const record = (event: ChatEvent) => {
      if (event.type === 'text' && !event.text) return
      const last = active.events.at(-1)
      if (last?.type === 'text' && event.type === 'text' && last.by === event.by) {
        last.text = String(last.text ?? '') + String(event.text ?? '')
      } else active.events.push(event)
      if (!active.timer) {
        active.timer = setTimeout(() => {
          active.timer = undefined
          try { this.store.write(run, 'generating', active.events, undefined, active.metadata) }
          catch { active.stop = 'error'; controller.abort(new Error('No se pudo guardar el avance de la respuesta.')) }
        }, 350)
        active.timer.unref()
      }
      this.send(active, event)
    }
    try {
      const previous = scrub(this.store.selectContext(owner, run.conversationId, run.position), secrets)
      this.store.write(run, 'generating', active.events, undefined, active.metadata)
      const model = resolved.managed
        ? managedInferenceModel(resolved.snapshot, resolved.managed.capabilities, lease = await resolved.managed.acquire(controller.signal))
        : resolved.runtime
      if (lease) {
        secrets.push(lease.apiKey)
        lease.signal.throwIfAborted()
      }
      const signal = lease?.signal ?? controller.signal
      const output = await generate({ prompt: run.prompt, context: previous, allowTools, model,
        signal, emit: event => {
        if (signal.aborted) return
        active.bytes += Buffer.byteLength(JSON.stringify(event))
        if (active.bytes > maxTurnBytes) {
          active.stop = 'error'
          controller.abort(new Error('La respuesta superó el límite de almacenamiento de un turno. Se guardó su avance.'))
          return
        }
        const textEvent = event.type === 'text' && typeof event.text === 'string'
        const continuation = textEvent && pendingText && pendingText.by === event.by
        if (pendingText && !continuation) record(pendingText)
        const text = continuation ? String(pendingText?.text) + event.text : event.text
        pendingText = undefined
        const safe = scrub({ ...event, ...(textEvent ? { text } : {}) }, secrets, false, lease?.apiKey)
        if (textEvent) {
          const value = String(safe.text)
          // A credential can be split across model deltas. Hold only a possible prefix.
          let tail = 0
          for (const secret of secrets) {
            for (let size = Math.min(secret.length - 1, value.length); size > tail; size--) {
              if (value.endsWith(secret.slice(0, size))) { tail = size; break }
            }
          }
          if (tail) {
            pendingText = { ...safe, text: value.slice(-tail) }
            safe.text = value.slice(0, -tail)
          }
        }
        record(safe)
      } })
      lease?.signal.throwIfAborted()
      metadata = { ...(output.metadata ?? {}), ...active.metadata, stopReason: output.stopReason }
      if (output.stopReason === 'cancelled') state = 'cancelled'
      else if (output.stopReason !== 'endTurn' && output.stopReason !== 'stopSequence') {
        state = 'error'
        if (output.stopReason === 'modelContextWindowExceeded') {
          error = 'El modelo alcanzó su límite de contexto. El historial sigue guardado.'
        } else if (output.stopReason === 'maxTokens' || output.stopReason === 'limitOutputTokens') {
          error = 'La respuesta quedó incompleta porque alcanzó el límite de salida.'
        } else error = 'El modelo no completó la respuesta.'
      } else {
        context = scrub(output.context, secrets, false, lease?.apiKey)
        if (Buffer.byteLength(JSON.stringify(context)) > maxTurnBytes) {
          context = undefined
          state = 'error'
          error = 'El contexto de este turno es demasiado grande. El resultado visible sigue guardado.'
        }
      }
    } catch (cause) {
      state = 'error'
      error = cause instanceof Error ? cause.message : 'No se pudo completar la respuesta.'
    } finally {
      // A Generate promise settles after runner shutdown and managed tool cleanup.
      lease?.release()
      if (pendingText) record(pendingText)
      clearTimeout(active.timer)
      state = active.stop ?? state
      error = state === 'cancelled' ? 'Respuesta detenida.' : state === 'interrupted'
        ? 'La respuesta se interrumpió.' : state === 'error' ? error || 'El asistente no pudo completar la respuesta.' : ''
      error = scrub(error, secrets)
      const events = active.events
      const finalMetadata = scrub({ ...metadata, error }, secrets, false, lease?.apiKey)
      try {
        this.store.write(run, state, events, state === 'completed' ? context : undefined, finalMetadata)
      } catch {
        state = 'error'
        error = 'No se pudo guardar la respuesta.'
      }
      this.active = undefined
      this.send(active, { type: 'terminal', state, error, events, metadata: finalMetadata })
    }
  }

  async cancel(owner: string, conversation: string, messageId?: string) {
    this.store.find(owner, conversation)
    const active = this.active
    if (active?.owner !== owner || active.run.conversationId !== conversation ||
      (messageId && active.run.messageId !== messageId)) return
    active.stop ??= 'cancelled'
    active.controller.abort()
    await active.task
  }

  async close() {
    this.closed = true
    const active = this.active
    if (active) {
      active.stop ??= 'interrupted'
      active.controller.abort()
      await active.task
    }
  }
}
