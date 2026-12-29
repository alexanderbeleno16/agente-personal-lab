import { chmodSync, closeSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { transaction } from './auth/db.ts'
import { catalogQuery, HuggingFaceCatalogProvider, ModelCatalogError, type CatalogFilePage, type CatalogFormat, type CatalogModel, type CatalogModelDetail } from './hugging-face-catalog.ts'
import { artifactKind, evaluateCompatibility } from './model-compatibility.ts'

type Request = { kind: 'search'; query: ReturnType<typeof catalogQuery> }
  | { kind: 'model'; id: string }
  | { kind: 'files'; id: string; revision: string; cursor: string }
type Result<T> = { data: T; cursor: string | null; etag: string | null; unchanged?: false } | { unchanged: true }
type Stored<T> = { data: T; cursor: string | null; etag: string | null; updatedAt: number }
type Row = { payload: string; updated_at: number }
type Job = { promise: Promise<Stored<unknown>>; controller: AbortController; waiters: number; retained: boolean }
type Access = { force?: boolean; signal?: AbortSignal }
type ModelCatalogProvider = Pick<HuggingFaceCatalogProvider, 'search' | 'model' | 'files' | 'avatar'>
type Avatar = Awaited<ReturnType<ModelCatalogProvider['avatar']>>

const MINUTE = 60_000
const LIMIT = 128
const MAX_ENTRY_BYTES = 64 * 1024
const CONCURRENCY = 3

export function modelLibraryTtl(value: unknown) {
  const minutes = Number(value)
  return (Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440 ? minutes : 60) * MINUTE
}

export class ModelLibrary {
  private cache: DatabaseSync
  private provider: ModelCatalogProvider
  private ttl: number
  private now: () => number
  private active = new Map<string, Job>()
  private failures = new Map<string, { error: ModelCatalogError; until: number }>()
  private avatars = new Map<string, { promise: Promise<Avatar>; expiresAt: number }>()
  private avatarRequests = 0
  private avatarLifetime = new AbortController()
  private timer: ReturnType<typeof setInterval> | undefined
  private closed = false

  constructor(path: string, options: { provider?: ModelCatalogProvider; ttl?: number; now?: () => number } = {}) {
    if (path !== ':memory:') {
      closeSync(openSync(path, 'a', 0o600))
      chmodSync(path, 0o600)
    }
    this.cache = new DatabaseSync(path)
    try {
      this.cache.exec(`PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS hf_metadata_cache (
          key TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL
        )`)
    } catch (error) {
      this.cache.close()
      throw error
    }
    this.now = options.now ?? Date.now
    this.ttl = options.ttl ?? modelLibraryTtl(undefined)
    this.provider = options.provider ?? new HuggingFaceCatalogProvider(fetch, this.now)
  }

  start() {
    if (this.timer || this.closed) return
    this.timer = setInterval(() => { void this.refreshRecent().catch(() => {}) }, Math.min(this.ttl, MINUTE))
    this.timer.unref()
  }

  async refreshRecent() {
    if (this.closed) return
    const now = this.now()
    const rows = this.cache.prepare(`SELECT key FROM hf_metadata_cache WHERE updated_at <= ? AND accessed_at >= ?
      ORDER BY accessed_at DESC`).all(now - this.ttl, now - Math.max(this.ttl * 2, 15 * MINUTE)) as { key: string }[]
    const jobs: Promise<unknown>[] = []
    for (const { key } of rows) {
      if (jobs.length >= 2 || this.active.size >= CONCURRENCY - 1) break
      const request = JSON.parse(key) as Request
      if (request.kind === 'files' || (request.kind === 'search' && request.query.cursor) || this.active.has(key) || this.failure(key)) continue
      const entry = this.saved(key)
      if (entry) jobs.push(this.begin(key, request, entry, true).promise)
    }
    await Promise.allSettled(jobs)
  }

  search(query: ReturnType<typeof catalogQuery>, options: Access = {}) {
    return this.read<CatalogModel[]>({ kind: 'search', query }, options)
  }

  model(id: string, options: Access = {}) {
    return this.read<CatalogModelDetail>({ kind: 'model', id }, options)
  }

  async files(id: string, revision: string, cursor: string, options: Access = {}) {
    const result = await this.read<CatalogFilePage>({ kind: 'files', id, revision, cursor }, options)
    const request: Request = { kind: 'model', id }
    const detail = this.saved(JSON.stringify(request))?.data as CatalogModelDetail | undefined
    const model = detail?.revision === revision ? detail : undefined
    // Normalize on read, including old cached pages revalidated with a 304.
    const files = result.data.files.map(file => {
      const kind = artifactKind(file.path, file.kind)
      return kind === file.kind ? file : { ...file, kind, quantization: null }
    })
    const auxiliaryGguf = (file: typeof files[number]) => file.format === 'gguf' && file.kind === 'auxiliary'
    const formats = files.filter(file => !auxiliaryGguf(file)).map(file => file.format)
      .filter((format): format is CatalogFormat => format !== null && format !== 'safetensors')
    const declaredFormats = model?.formats ?? []
    const onlyAuxiliaryGgufs = result.data.complete && !formats.includes('gguf') && files.some(auxiliaryGguf)
    return {
      ...result,
      data: {
        ...result.data,
        files,
        compatibility: evaluateCompatibility({
          declaredFormats: onlyAuxiliaryGgufs ? declaredFormats.filter(format => format !== 'gguf') : declaredFormats,
          artifactFormats: formats,
          architectures: model?.architectures ?? [], contextWindow: model?.contextWindow ?? null,
          completeTree: result.data.complete,
        }),
      },
    }
  }

  avatar(author: string): Promise<Avatar> {
    if (this.closed || author.length > 96) return Promise.resolve(null)
    const cached = this.avatars.get(author)
    if (cached && cached.expiresAt > this.now()) return cached.promise
    if (this.avatarRequests >= 2) return Promise.resolve(null)
    this.avatars.delete(author)
    if (this.avatars.size >= 24) this.avatars.delete(this.avatars.keys().next().value!)
    this.avatarRequests++
    const entry = { promise: this.provider.avatar(author, this.avatarLifetime.signal), expiresAt: Infinity }
    entry.promise = entry.promise.then(avatar => {
      entry.expiresAt = this.now() + (avatar ? this.ttl : 5 * MINUTE)
      return avatar
    }).finally(() => { this.avatarRequests-- })
    this.avatars.set(author, entry)
    return entry.promise
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.timer)
    this.avatarLifetime.abort()
    this.avatars.clear()
    for (const job of this.active.values()) job.controller.abort()
    this.cache.close()
  }

  private saved(key: string): Stored<unknown> | null {
    const row = this.cache.prepare('SELECT payload, updated_at FROM hf_metadata_cache WHERE key = ?').get(key) as Row | undefined
    return row ? { ...JSON.parse(row.payload), updatedAt: row.updated_at } : null
  }

  private failure(key: string) {
    const failure = this.failures.get(key)
    if (failure && failure.until > this.now()) return failure
    this.failures.delete(key)
    return undefined
  }

  private remember(key: string, entry: Stored<unknown>) {
    const { updatedAt, ...fields } = entry
    const payload = JSON.stringify(fields)
    if (Buffer.byteLength(payload) > MAX_ENTRY_BYTES) return
    transaction(this.cache, () => {
      this.cache.prepare(`INSERT INTO hf_metadata_cache(key, payload, updated_at, accessed_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`)
        .run(key, payload, updatedAt, updatedAt)
      this.cache.prepare(`DELETE FROM hf_metadata_cache WHERE key IN (
        SELECT key FROM hf_metadata_cache ORDER BY accessed_at DESC, updated_at DESC, key LIMIT -1 OFFSET ?
      )`).run(LIMIT)
    })
  }

  private load(request: Request, signal: AbortSignal, etag?: string): Promise<Result<unknown>> {
    switch (request.kind) {
      case 'search': return this.provider.search(request.query, signal, etag)
      case 'model': return this.provider.model(request.id, signal, etag)
      case 'files': return this.provider.files(request.id, request.revision, request.cursor, signal, etag)
    }
  }

  private begin(key: string, request: Request, cached: Stored<unknown> | null, retained: boolean) {
    const existing = this.active.get(key)
    if (existing && !existing.controller.signal.aborted) {
      existing.retained ||= retained
      return existing
    }
    if (this.active.size >= CONCURRENCY && !existing) throw new ModelCatalogError('El catálogo está ocupado. Intentá de nuevo en unos segundos.', 503, this.now() + 2000)
    const controller = new AbortController()
    const promise = this.load(request, controller.signal, cached?.etag ?? undefined)
      .then(result => {
        controller.signal.throwIfAborted()
        const updatedAt = this.now()
        const entry = result.unchanged
          ? { ...cached!, updatedAt }
          : { data: result.data, cursor: result.cursor, etag: result.etag, updatedAt }
        try { this.remember(key, entry) } catch { /* a transient SQLite write failure must not hide usable data */ }
        this.failures.delete(key)
        return entry
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          const failure = error instanceof ModelCatalogError ? error : new ModelCatalogError('No se pudo actualizar el catálogo.')
          this.failures.delete(key)
          if (this.failures.size >= LIMIT) this.failures.delete(this.failures.keys().next().value!)
          this.failures.set(key, { error: failure, until: failure.retryAt ?? this.now() + MINUTE })
          throw failure
        }
        throw error
      })
      .finally(() => {
        if (this.active.get(key)?.controller === controller) this.active.delete(key)
      })
    const job = { promise, controller, waiters: 0, retained }
    this.active.set(key, job)
    void promise.catch(() => {})
    return job
  }

  private async wait(job: Job, signal?: AbortSignal) {
    job.waiters++
    let abort: (() => void) | undefined
    try {
      if (!signal) return await job.promise
      signal.throwIfAborted()
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })
      return await Promise.race([job.promise, cancelled])
    } finally {
      if (abort) signal?.removeEventListener('abort', abort)
      job.waiters--
      if (signal?.aborted && job.waiters === 0 && !job.retained) job.controller.abort()
    }
  }

  private async read<T>(request: Request, { force, signal }: Access) {
    signal?.throwIfAborted()
    const key = JSON.stringify(request)
    const cached = this.saved(key)
    const now = this.now()
    if (cached) this.cache.prepare('UPDATE hf_metadata_cache SET accessed_at = ? WHERE key = ? AND accessed_at < ?').run(now, key, now - MINUTE)
    const present = (entry: Stored<unknown>, stale: boolean, refreshing = false, warning: string | null = null) =>
      ({ data: entry.data as T, cursor: entry.cursor, updatedAt: entry.updatedAt, stale, refreshing, warning })
    const failure = this.failure(key)
    if (!force && cached && now - cached.updatedAt < this.ttl) {
      return present(cached, Boolean(failure), false, failure?.error.message)
    }
    try {
      if (failure && (!force || (failure.error.retryAt && failure.error.retryAt > now))) throw failure.error
      const background = Boolean(cached && !force)
      const job = this.begin(key, request, cached, background)
      if (cached && background) return present(cached, true, true)
      return present(await this.wait(job, signal), false)
    } catch (error) {
      signal?.throwIfAborted()
      if (cached && error instanceof ModelCatalogError) return present(cached, true, false, error.message)
      throw error
    }
  }
}
