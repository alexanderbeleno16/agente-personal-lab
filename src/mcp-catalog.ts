import { chmodSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { z } from 'zod'

const endpoint = 'https://registry.modelcontextprotocol.io/v0.1/servers'
const pageSize = 100
const day = 86_400_000
type SyncPhase = 'downloading' | 'publishing'
type CatalogOperation = { forceFull: boolean } | { clear: true }
type WorkerEvent = { phase: SyncPhase } | { error: string }
const overlap = 120_000
const official = 'io.modelcontextprotocol.registry/official'
const date = z.string().refine(value => Number.isFinite(Date.parse(value)))
const identity = z.string().min(1).max(200).regex(/^[\w.-]+\/[\w./-]+$/)
const pageSchema = z.object({
  servers: z.array(z.object({
    server: z.object({ name: identity, version: z.string().min(1).max(128) }).passthrough(),
    _meta: z.object({
      [official]: z.object({
        status: z.enum(['active', 'deprecated', 'deleted']),
        isLatest: z.boolean(),
        publishedAt: date,
        updatedAt: date,
      }),
    }),
  })).max(pageSize),
  metadata: z.object({ nextCursor: z.string().max(1024).nullish(), count: z.number().int().nonnegative() }),
})
const text = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const list = (value: unknown, limit: number) => Array.isArray(value) ? value.slice(0, limit) as unknown[] : []
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function link(value: unknown) {
  if (typeof value !== 'string' || value.length > 1500) return ''
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : ''
}
function requirements(value: unknown) {
  return list(value, 16).map(record).map(item => ({
    name: text(item.name ?? item.valueHint ?? item.type, 80),
    description: text(item.description, 180),
    required: item.isRequired === true,
    secret: item.isSecret === true,
  })).filter(item => item.name)
}

const categories: Array<[string, string, RegExp]> = [
  ['development', 'Desarrollo', /\b(git(hub|lab)?|code|coding|sdk|developer|repository|documentation|pull requests?)\b/],
  ['data', 'Bases de datos', /\b(sql|sqlite|postgres|mongodb|mysql|database|redis|snowflake|bigquery)\b/],
  ['files', 'Archivos y almacenamiento', /\b(filesystem|storage|files|folders|s3|dropbox|cloud drive)\b/],
  ['research', 'Investigación', /\b(search|research|papers|arxiv|scholar|search engine)\b/],
  ['communication', 'Comunicación', /\b(email|mail|message|slack|discord|teams|telegram|sms)\b/],
  ['design', 'Diseño', /\b(design|figma|canva|design system|drawing|graphics)\b/],
  ['infrastructure', 'Infraestructura', /\b(kubernetes|docker|terraform|cloud infrastructure|observability|monitoring|linux|ssh)\b/],
  ['automation', 'Automatización', /\b(automation|browser|playwright|workflow|zapier|n8n|scraping)\b/],
  ['productivity', 'Productividad', /\b(calendar|meeting|tasks|notes|documents|scheduling|notion|productivity|office)\b/],
  ['ai', 'Inteligencia artificial', /\b(llm|agent|inference|rag|ai models?|embeddings|language model)\b/],
]

function normalize(entry: z.infer<typeof pageSchema>['servers'][number]) {
  const { server } = entry
  const meta = entry._meta[official]
  const title = text(server.title, 100) || server.name.split('/').at(-1) || server.name
  const description = text(server.description, 1000)
  const publisher = server.name.split('/')[0]
  const keywords = list(server.keywords ?? server.tags, 20).map(value => text(value, 60)).filter(Boolean)
  const subject = `${server.name.slice(publisher.length + 1)} ${title}`.toLowerCase().replace(/[._/-]/g, ' ')
  const context = `${description} ${keywords.join(' ')}`.toLowerCase()
  const classification = categories.find(([, , pattern]) => pattern.test(subject))
    ?? categories.find(([, , pattern]) => pattern.test(context))
  const category = classification?.[0] ?? 'other'
  const categoryLabel = classification?.[1] ?? 'Otros'
  const remotes = list(server.remotes, 12).map(record).flatMap(remote => {
    const url = link(remote.url)
    const type = remote.type
    if (!url || (type !== 'streamable-http' && type !== 'sse')) return []
    const parsed = new URL(url)
    // Any query or fragment may contain a credential and is unsupported by the installer.
    const endpoint = parsed.search || parsed.hash ? '' : url
    const variables = Object.entries(record(remote.variables)).slice(0, 16).map(([name, item]) => ({ ...record(item), name }))
    return [{ type, url: endpoint, headers: requirements(remote.headers), variables: requirements(variables) }]
  })
  const packages = list(server.packages, 12).map(record).flatMap(pkg => {
    const identifier = text(pkg.identifier, 300)
    if (!identifier) return []
    return [{
      identifier, registryType: text(pkg.registryType, 30), version: text(pkg.version, 80),
      runtimeHint: text(pkg.runtimeHint, 30), transport: text(record(pkg.transport).type, 30),
      environment: requirements(pkg.environmentVariables), arguments: requirements(pkg.packageArguments), runtimeArguments: requirements(pkg.runtimeArguments),
    }]
  })
  const icon = list(server.icons, 6).map(record).map(icon => link(icon.src)).find(url => {
    const parsed = URL.parse(url)
    return parsed && !parsed.search && !parsed.hash && !parsed.port && /\.(png|jpe?g|webp)$/i.test(parsed.pathname)
  }) ?? ''
  const transports = [...new Set([...remotes.map(remote => remote.type), ...packages.map(pkg => pkg.transport).filter(Boolean)])]
  return {
    name: server.name, version: server.version, title, description, publisher, category, categoryLabel, icon, transports,
    website: link(server.websiteUrl), repository: link(record(server.repository).url), license: text(server.license, 100),
    remotes, packages, status: meta.status, latest: meta.isLatest,
    published: Date.parse(meta.publishedAt), updated: Date.parse(meta.updatedAt),
    search: `${server.name} ${title} ${description} ${publisher} ${categoryLabel} ${keywords.join(' ')}`.toLowerCase(),
  }
}

type Entry = ReturnType<typeof normalize>
type Listing = Pick<Entry, 'name' | 'version' | 'title' | 'description' | 'category' | 'categoryLabel' | 'transports' | 'published' | 'updated' | 'status'> & { hasIcon: boolean }
function listItem(entry: Entry): Listing {
  const { name, version, title, description, category, categoryLabel, transports, published, updated, status, icon } = entry
  return { name, version, title, description, category, categoryLabel, transports, published, updated, status, hasIcon: Boolean(icon) }
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Empty registry response')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4 * 1024 * 1024) throw new Error('Registry page exceeds limit')
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(() => {}) }
  return pageSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

export class McpCatalog {
  private readonly db: DatabaseSync
  private readonly path: string
  private readonly send: typeof fetch
  private readonly now: () => number
  private readonly pageDelay: number
  private timer?: ReturnType<typeof setTimeout>
  private pending?: Promise<void>
  private abort?: AbortController
  private readonly historyAbort = new AbortController()
  private historyInFlight = 0
  private generation = 0
  private closed = false
  private automatic = false
  private failures = 0
  private error = ''
  private worker?: Worker
  private workerMode = false
  private readonly workerUrl: URL
  private readonly onPhase?: (phase: SyncPhase) => void
  private phase?: SyncPhase
  private clearing?: Promise<void>

  constructor(path: string, { send = fetch, now = Date.now, pageDelay = 125, workerUrl = new URL('./mcp-catalog-worker.ts', import.meta.url), onPhase }:
    { send?: typeof fetch; now?: () => number; pageDelay?: number; workerUrl?: URL; onPhase?: (phase: SyncPhase) => void } = {}) {
    this.path = path
    this.send = send
    this.now = now
    this.pageDelay = pageDelay
    this.workerUrl = workerUrl
    this.onPhase = onPhase
    this.db = new DatabaseSync(path)
    try {
      if (path !== ':memory:') chmodSync(path, 0o600)
      this.initializeStorage()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private initializeStorage() {
    this.db.exec(`
      PRAGMA temp_store=FILE;
      CREATE TABLE IF NOT EXISTS catalog (
        name TEXT NOT NULL, version TEXT NOT NULL, latest INTEGER NOT NULL, status TEXT NOT NULL,
        published INTEGER NOT NULL, updated INTEGER NOT NULL, category TEXT NOT NULL, search TEXT NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(name, version)
      );
      CREATE INDEX IF NOT EXISTS catalog_latest ON catalog(latest, status, updated);
      CREATE INDEX IF NOT EXISTS catalog_by_name ON catalog(name, latest);
      CREATE INDEX IF NOT EXISTS catalog_recent ON catalog(updated DESC, name) WHERE latest=1 AND status != 'deleted';
      CREATE INDEX IF NOT EXISTS catalog_publication ON catalog(published DESC, name) WHERE latest=1 AND status != 'deleted';
      CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog_icons (url TEXT PRIMARY KEY, media TEXT NOT NULL, data BLOB NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS catalog_versions (
        name TEXT NOT NULL, version TEXT NOT NULL, status TEXT NOT NULL, published INTEGER NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY(name, version)
      );
      CREATE TABLE IF NOT EXISTS catalog_staging AS SELECT * FROM catalog WHERE 0;
      CREATE UNIQUE INDEX IF NOT EXISTS catalog_staging_identity ON catalog_staging(name, version);
      CREATE TABLE IF NOT EXISTS catalog_progress (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        full INTEGER NOT NULL, started INTEGER NOT NULL, since INTEGER NOT NULL, cursor TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS catalog_cursors (cursor TEXT PRIMARY KEY);
    `)
  }

  private get(key: string) {
    return (this.db.prepare('SELECT value FROM catalog_meta WHERE key=?').get(key)?.value as number | undefined) ?? 0
  }

  private put(key: string, value: number) {
    this.db.prepare('INSERT INTO catalog_meta VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
  }

  status() {
    const pages = Number(this.db.prepare('SELECT COUNT(*) AS total FROM catalog_cursors').get()?.total)
    const lastSync = this.get('success') || this.get('checkpoint') || null
    const bytes = this.path === ':memory:' ? 0 : statSync(this.path).size +
      (statSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0)
    return {
      count: Number(this.db.prepare("SELECT COUNT(*) AS total FROM catalog WHERE latest=1 AND status != 'deleted'").get()?.total),
      lastSync, lastFull: this.get('full') || null,
      interval: this.get('interval') || 60, syncing: Boolean(this.pending), error: this.error,
      phase: this.clearing ? 'clearing' : this.phase ?? null,
      pages, bytes, cacheBytes: lastSync || pages ? bytes : 0,
    }
  }

  search(query: string, category: string, page: number, order: string) {
    const args = [query.trim().toLowerCase().slice(0, 120), category, category, order ? this.now() - 30 * day : 0]
    const field = order === 'new' ? 'published' : 'updated'
    const size = 24
    const index = order === 'new' ? 'catalog_publication' : 'catalog_recent'
    const rows = this.db.prepare(`
      SELECT data FROM catalog INDEXED BY ${index} WHERE latest=1 AND status != 'deleted' AND instr(search, ?) > 0
        AND (? = '' OR category = ?) AND ${field} >= ?
      ORDER BY ${field} DESC, name LIMIT ? OFFSET ?
    `)
      .all(...args, size + 1, (page - 1) * size)
    return { entries: rows.slice(0, size).map(row => listItem(JSON.parse(String(row.data)))), page, more: rows.length > size }
  }

  detail(name: string) {
    const row = this.db.prepare('SELECT data FROM catalog WHERE name=? AND latest=1').get(name)
    if (!row) return null
    const { icon, search, latest, ...entry }: Entry = JSON.parse(String(row.data))
    const versions = this.db.prepare(`
      SELECT version, status, published, updated FROM (
        SELECT version, status, published, updated FROM catalog WHERE name=?
        UNION ALL
        SELECT version, status, published, updated FROM catalog_versions AS history WHERE name=? AND NOT EXISTS (
          SELECT 1 FROM catalog WHERE catalog.name=history.name AND catalog.version=history.version
        )
      ) ORDER BY published DESC LIMIT 40
    `).all(name, name)
    return { ...entry, hasIcon: Boolean(icon), versions }
  }

  async versionPage(name: string, cursor: string) {
    if (!identity.safeParse(name).success || !this.detail(name)) throw new Error('Integración no disponible.')
    if (this.historyInFlight >= 2 || this.closed || this.clearing) throw new Error('Hay otra consulta en curso. Inténtalo de nuevo.')
    const url = new URL(`${endpoint}/${encodeURIComponent(name)}/versions`)
    url.searchParams.set('limit', String(pageSize))
    url.searchParams.set('include_deleted', 'true')
    if (cursor) url.searchParams.set('cursor', cursor)
    const generation = this.generation
    this.historyInFlight++
    try {
      const page = await this.download(url, this.historyAbort.signal)
      if (page.metadata.count !== page.servers.length || (cursor && cursor === page.metadata.nextCursor) ||
        page.servers.some(item => item.server.name !== name)) throw new Error('Historial inválido.')
      const versions = page.servers.map(item => ({
        version: item.server.version, status: item._meta[official].status,
        published: Date.parse(item._meta[official].publishedAt), updated: Date.parse(item._meta[official].updatedAt),
      }))
      if (this.closed || this.generation !== generation || !this.detail(name)) throw new Error('La caché cambió durante la consulta.')
      const insert = this.db.prepare('INSERT OR REPLACE INTO catalog_versions VALUES (?, ?, ?, ?, ?)')
      this.db.exec('BEGIN')
      try {
        for (const item of versions) insert.run(name, item.version, item.status, item.published, item.updated)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      return { versions, next: page.metadata.nextCursor || null }
    } finally { this.historyInFlight-- }
  }

  iconUrl(name: string) {
    const row = this.db.prepare('SELECT data FROM catalog WHERE name=? AND latest=1 LIMIT 1').get(name)
    return row ? (JSON.parse(String(row.data)) as Entry).icon : ''
  }

  getIcon(url: string) {
    return this.db.prepare('SELECT media, data FROM catalog_icons WHERE url=?').get(url) as { media: string; data: Uint8Array } | undefined
  }

  putIcon(url: string, media: string, data: Uint8Array) {
    if (this.closed || this.clearing) return
    this.db.prepare('INSERT OR REPLACE INTO catalog_icons VALUES (?, ?, ?, ?)').run(url, media, data, this.now())
    this.db.exec('DELETE FROM catalog_icons WHERE url IN (SELECT url FROM catalog_icons ORDER BY updated DESC LIMIT -1 OFFSET 128)')
  }

  private async download(url: URL, signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await this.send(url, {
          redirect: 'error', credentials: 'omit', headers: { accept: 'application/json' },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        })
        if (response.ok) {
          if (!response.headers.get('content-type')?.startsWith('application/json')) throw new RangeError('Formato no válido.')
          return await readResponse(response)
        }
        await response.body?.cancel()
        if (response.status !== 429 && response.status < 500) throw new RangeError(`HTTP ${response.status}.`)
        const retryAfter = response.headers.get('retry-after')
        if (retryAfter && /^\d+$/.test(retryAfter) && Number(retryAfter) > 10) throw new RangeError('Límite de solicitudes del registro.')
        if (retryAfter && /^\d+$/.test(retryAfter)) await delay(Number(retryAfter) * 1000, undefined, { signal })
      } catch (error) {
        if (signal.aborted || error instanceof RangeError || error instanceof z.ZodError || error instanceof SyntaxError || attempt >= 2) throw error
      }
      if (attempt >= 2) throw new Error('Registry unavailable')
      await delay(500 * 2 ** attempt, undefined, { signal })
    }
  }

  private async run(forceFull: boolean, signal: AbortSignal) {
    let progress = this.db.prepare('SELECT full, started, since, cursor FROM catalog_progress').get() as
      | { full: number; started: number; since: number; cursor: string }
      | undefined
    if (!progress || forceFull || this.now() - progress.started >= day) {
      const started = this.now()
      const full = Number(forceFull || !this.get('checkpoint') || started - this.get('full') >= day)
      const since = full ? 0 : Math.max(0, this.get('checkpoint') - overlap)
      this.db.exec('BEGIN; DELETE FROM catalog_staging; DELETE FROM catalog_cursors; DELETE FROM catalog_progress;')
      try {
        this.db.prepare("INSERT INTO catalog_progress VALUES (1, ?, ?, ?, '')").run(full, started, since)
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      progress = { full, started, since, cursor: '' }
    }
    const { full, started, since } = progress
    const url = new URL(endpoint)
    url.searchParams.set('limit', String(pageSize))
    url.searchParams.set('version', 'latest')
    url.searchParams.set('include_deleted', 'true')
    if (since) url.searchParams.set('updated_since', new Date(since).toISOString())
    const insert = this.db.prepare(`INSERT INTO catalog_staging VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name, version) DO UPDATE SET latest=excluded.latest, status=excluded.status,
      published=excluded.published, updated=excluded.updated, category=excluded.category, search=excluded.search, data=excluded.data
      WHERE excluded.updated >= catalog_staging.updated`)
    const seen = this.db.prepare('SELECT 1 FROM catalog_cursors WHERE cursor=?')
    const addCursor = this.db.prepare('INSERT INTO catalog_cursors VALUES (?)')
    const advance = this.db.prepare('UPDATE catalog_progress SET cursor=? WHERE singleton=1')
    let cursor = progress.cursor
    let requests = 0
    do {
      signal.throwIfAborted()
      if (++requests > 2000) throw new Error('Traversal paused')
      if (cursor) url.searchParams.set('cursor', cursor)
      const page = await this.download(url, signal)
      const next = page.metadata.nextCursor || undefined
      if (page.metadata.count !== page.servers.length || page.servers.some(item => !item._meta[official].isLatest) ||
        (!page.servers.length && (next || (full && cursor))) || (next && seen.get(next))) {
        throw new RangeError('Paginación incompleta o inválida.')
      }
      this.db.exec('BEGIN')
      try {
        for (const raw of page.servers) {
          const item = normalize(raw)
          insert.run(item.name, item.version, Number(item.latest), item.status, item.published, item.updated, item.category, item.search, JSON.stringify(item))
        }
        if (next) {
          addCursor.run(next)
          advance.run(next)
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
      if (next) {
        await delay(this.pageDelay, undefined, { signal })
      }
      cursor = next ?? ''
    } while (cursor)
    signal.throwIfAborted()
    this.phase = 'publishing'
    this.onPhase?.(this.phase)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (full) {
        const count = Number(this.db.prepare("SELECT COUNT(*) AS total FROM catalog_staging WHERE latest=1 AND status != 'deleted'").get()?.total)
        if (!count) throw new RangeError('El registro devolvió un catálogo vacío.')
        this.db.exec('UPDATE catalog SET latest=0 WHERE latest=1')
      }
      this.db.exec(`
        UPDATE catalog SET latest=0
          WHERE latest=1 AND name IN (SELECT name FROM catalog_staging WHERE latest=1)
            AND NOT EXISTS (SELECT 1 FROM catalog_staging WHERE catalog_staging.name=catalog.name
              AND catalog_staging.version=catalog.version AND catalog_staging.latest=1);
        INSERT INTO catalog SELECT * FROM catalog_staging WHERE true
          ON CONFLICT(name, version) DO UPDATE SET latest=excluded.latest, status=excluded.status,
            published=excluded.published, updated=excluded.updated, category=excluded.category, search=excluded.search, data=excluded.data
          WHERE excluded.updated >= catalog.updated;
        UPDATE catalog AS old INDEXED BY catalog_by_name SET latest=0
        WHERE old.name IN (SELECT name FROM catalog_staging) AND old.latest=1 AND EXISTS (
          SELECT 1 FROM catalog AS fresh INDEXED BY catalog_by_name WHERE fresh.name=old.name AND fresh.latest=1
          AND (fresh.updated, fresh.version) > (old.updated, old.version)
        );
      `)
      if (full) this.db.exec(`
        DELETE FROM catalog WHERE latest=0 AND NOT EXISTS (
          SELECT 1 FROM catalog AS current INDEXED BY catalog_by_name WHERE current.name=catalog.name AND current.latest=1
        )
      `)
      this.db.exec(`
        DELETE FROM catalog_staging;
        DELETE FROM catalog_progress;
        DELETE FROM catalog_cursors;
      `)
      this.put('checkpoint', started)
      this.put('success', this.now())
      this.put('cleared', 0)
      if (full) this.put('full', this.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  synchronize(forceFull = false) {
    if (this.pending || this.closed || this.clearing) return this.pending ?? Promise.resolve()
    clearTimeout(this.timer)
    this.phase = 'downloading'
    this.abort = new AbortController()
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(15 * 60_000)])
    const operation = this.workerMode ? this.runWorker({ forceFull }) : this.run(forceFull, signal)
    this.pending = operation.then(() => {
      this.failures = 0
      this.error = ''
    }).catch(error => {
      if (this.closed || this.clearing || this.abort?.signal.aborted) return
      this.failures++
      const reason = error instanceof RangeError ? error.message
        : error instanceof z.ZodError || error instanceof SyntaxError ? 'Respuesta incompatible con el esquema.'
        : 'No se pudo completar la sincronización.'
      this.error = `${reason} Se conserva la última caché válida, si existe.`
    }).finally(() => {
      this.pending = undefined
      this.abort = undefined
      this.phase = undefined
      this.schedule()
    })
    return this.pending
  }

  private async runWorker(operation: CatalogOperation) {
    const worker = new Worker(this.workerUrl, {
      workerData: { path: this.path, ...operation },
      execArgv: [],
    })
    this.worker = worker
    try {
      await new Promise<void>((resolve, reject) => {
        let result: string | undefined
        worker.on('message', (event: WorkerEvent) => {
          if ('phase' in event) this.phase = event.phase
          else result = event.error
        })
        worker.once('error', reject)
        worker.once('exit', code => {
          if (code !== 0 || result === undefined) reject(new Error('El proceso de la caché MCP se interrumpió.'))
          else if (result) reject(new RangeError(result))
          else resolve()
        })
      })
    } finally {
      if (this.worker === worker) this.worker = undefined
    }
  }

  private schedule() {
    clearTimeout(this.timer)
    if (!this.automatic || this.closed || this.pending || this.clearing) return
    const progress = this.db.prepare('SELECT 1 FROM catalog_progress').get()
    const last = this.get('cleared') || this.get('success') || this.get('checkpoint')
    const interval = this.get('interval') || 60
    const ms = this.failures
      ? Math.min(30 * 60_000, 60_000 * 2 ** Math.min(this.failures - 1, 5))
      : progress || !last ? 0 : Math.max(0, last + interval * 60_000 - this.now())
    this.timer = setTimeout(() => { void this.synchronize() }, ms)
    this.timer.unref()
  }

  start() {
    this.automatic = true
    this.schedule()
  }

  /** Run registry work on a dedicated thread so SQLite publication cannot block HTTP. */
  startInWorker() {
    if (this.path === ':memory:') throw new Error('A persistent catalog is required for worker synchronization')
    this.db.exec('PRAGMA journal_mode=WAL')
    this.workerMode = true
    this.start()
  }

  interval(minutes: number) {
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new Error('Usa un intervalo entre 5 y 1440 minutos.')
    this.put('interval', minutes)
    this.schedule()
  }

  clear() {
    if (this.clearing) return this.clearing
    clearTimeout(this.timer)
    this.generation++
    this.clearing = Promise.resolve().then(async () => {
      this.abort?.abort()
      if (this.worker) await this.worker.terminate()
      await this.pending
      if (this.closed) return
      if (this.workerMode) await this.runWorker({ clear: true })
      else this.clearStorage()
      this.error = ''
      this.failures = 0
    }).finally(() => {
      this.clearing = undefined
      this.schedule()
    })
    return this.clearing
  }

  private clearStorage() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.exec(`
      DELETE FROM catalog;
      DELETE FROM catalog_icons;
      DELETE FROM catalog_versions;
      DELETE FROM catalog_staging;
      DELETE FROM catalog_progress;
      DELETE FROM catalog_cursors;
      DELETE FROM catalog_meta WHERE key IN ('checkpoint', 'success', 'full');
      `)
      this.put('cleared', this.now())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    if (this.path !== ':memory:') {
      const checkpoint = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)')
      this.db.exec('VACUUM')
      if (checkpoint.get()?.busy) throw new RangeError('Se vació el catálogo, pero SQLite todavía no pudo liberar todo el espacio.')
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this.timer)
    this.abort?.abort()
    this.historyAbort.abort()
    if (this.worker && !this.clearing) await this.worker.terminate()
    await this.pending
    await this.clearing?.catch(() => {})
    this.db.close()
  }
}
