import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statfsSync, symlinkSync, unlinkSync, writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { ggufAuxiliaryRole } from '../ui/assets/js/gguf-role.js'
import { HuggingFaceCatalogProvider, ModelCatalogError, repoId, repositoryRevision } from './hugging-face-catalog.ts'
import { download, InvalidContentLength, ModelStoreError, verify, type ModelProvenance, type ModelSelection, type ModelStoreCode } from './model-store-transfer.ts'

export { ModelStoreError, type ModelProvenance, type ModelSelection, type ModelStoreCode } from './model-store-transfer.ts'
export type ModelStoreEntry = {
  id: string
  name: string
  status: 'existing' | 'downloading' | 'paused' | 'failed' | 'ready'
  sizeBytes: number
  downloadedBytes: number
  bytesPerSecond: number
  quantization: string | null
  provenance: ModelProvenance | null
  /** Server-side only. Do not expose local paths to a client. */
  localPath: string | null
  error: ModelStoreCode | null
}
export type ModelStorage = {
  totalBytes: number; availableBytes: number; modelBytes: number; partialBytes: number; quotaBytes: number | null;
}
export type ModelStoreOptions = {
  /** Existing, private application-owned directory; legacy top-level GGUFs are read-only. One server process per root. */
  root: string
  fetch?: typeof fetch
  quotaBytes?: number
  /** Must return exactly false to authorize deletion. Coordinate this with all model loading in the integration. */
  isActive?: (entry: Readonly<ModelStoreEntry>) => boolean | null | undefined
}

type Identity = { dev: string; ino: string }
type Publication = { dir: string; alias: Identity }
type RecordData = {
  id: string; provenance: ModelProvenance; size: number; quantization: string | null;
  status: Exclude<ModelStoreEntry['status'], 'existing'>; error: ModelStoreCode | null;
  part: Identity | null;
  staging?: string;
  deleting?: { ctimeNs: string | null };
}
type Job = { controller: AbortController; done: Promise<void>; speed: number }
const STOP = Symbol('pause model transfer')
const OPEN_ROOTS = new Set<string>()
const MANAGED = '.model-store-v1'
const RECORD = 'record.json'
const INCOMING = '.incoming-'
const INCOMING_NAME = /^\.incoming-[\da-z]{6,}$/iu
const PUBLICATION = '.publication'
const QUOTA = 'quota.json'
const PART = 'payload.part'
const STAGING = '.payload-'
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const MODEL = 'model.gguf'
const ID = /^[a-f0-9]{64}$/u
const GGUF = /\.gguf$/iu
const MAX_CATALOG_PAGES = 128

function errno(error: unknown, code: string) {
  return error instanceof Error && 'code' in error && error.code === code
}
function stat(path: string) {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) { if (!errno(error, 'ENOENT')) throw error; return null }
}
function identity(info: BigIntStats): Identity { return { dev: String(info.dev), ino: String(info.ino) } }
function sameIdentity(info: BigIntStats | null, owner: Identity | null | undefined) {
  return Boolean(info && owner && String(info.dev) === owner.dev && String(info.ino) === owner.ino)
}
function matches(info: BigIntStats | null, owner: Identity | null | undefined) {
  return Boolean(info?.isFile() && sameIdentity(info, owner))
}
function validQuota(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
}
function number(bytes: bigint) { return Number(bytes > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : bytes) }
function hash(value: string) { return createHash('sha256').update(value).digest('hex') }
function selectionId(selection: ModelSelection) {
  return hash(JSON.stringify([selection.repoId.toLowerCase(), selection.revision, selection.path]))
}
function normalize(input: ModelSelection): ModelSelection {
  try {
    const { path } = input
    if (typeof path !== 'string' || path.length > 512 || !GGUF.test(path) || /[\u0000-\u001f\u007f\\]/u.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error()
    encodeURIComponent(path) // Reject lone surrogates before constructing a resolver URL.
    return { repoId: repoId(input.repoId), revision: repositoryRevision(input.revision), path }
  } catch { throw new ModelStoreError('invalid-selection') }
}
function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
function validOwner(owner: Identity | null) {
  return owner === null || (owner && /^\d+$/u.test(owner.dev) && /^\d+$/u.test(owner.ino))
}
function readRecord(dir: string, id: string): RecordData | null {
  const path = join(dir, RECORD)
  if (!stat(path)?.isFile()) return null
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > 8192) return null
    const row = JSON.parse(readFileSync(fd, 'utf8')) as RecordData
    const source = normalize(row.provenance)
    const integrity = row.provenance.integrity
    if (row.id !== id || selectionId(source) !== id || source.revision !== row.provenance.revision ||
        row.provenance.source !== 'hugging-face' || !Number.isSafeInteger(row.size) || row.size <= 0 ||
        !['downloading', 'paused', 'failed', 'ready'].includes(row.status) || !validOwner(row.part) ||
        (row.status === 'ready' && !row.part) || !(row.quantization === null || typeof row.quantization === 'string') ||
        (row.staging !== undefined && (typeof row.staging !== 'string' || !UUID.test(row.staging) || !row.part ||
          row.status === 'ready' || row.deleting !== undefined)) ||
        (row.deleting !== undefined && !(row.deleting && (row.deleting.ctimeNs === null ||
          (row.part && typeof row.deleting.ctimeNs === 'string' && /^\d+$/u.test(row.deleting.ctimeNs))))) ||
        !(integrity?.algorithm === 'sha256' ? ID.test(integrity.digest) :
          integrity?.algorithm === 'git-blob-sha1' && /^[a-f0-9]{40}$/u.test(integrity.digest))) return null
    return row
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof ModelStoreError) return null
    throw error
  } finally { closeSync(fd) }
}

export class ModelStore {
  private readonly root: string
  private readonly managed: string
  private readonly managedOwner: Identity
  private readonly directories = new Map<string, Identity>()
  private readonly publications = new Map<string, Publication>()
  private readonly records = new Map<string, Identity>()
  private readonly send: typeof fetch
  private readonly catalog: HuggingFaceCatalogProvider
  private quota: number | null
  private quotaOwner?: Identity
  private readonly isActive: ModelStoreOptions['isActive']
  private readonly lifetime = new AbortController()
  private readonly rows = new Map<string, RecordData>()
  private readonly jobs = new Map<string, Job>()
  private closing?: Promise<void>

  constructor(options: ModelStoreOptions) {
    if (!isAbsolute(options.root) || !stat(options.root)?.isDirectory()) throw new ModelStoreError('path-conflict')
    this.root = realpathSync(options.root)
    this.managed = join(this.root, MANAGED)
    this.send = options.fetch ?? fetch
    this.catalog = new HuggingFaceCatalogProvider(this.send)
    this.quota = options.quotaBytes ?? null
    this.isActive = options.isActive
    if (!validQuota(this.quota)) throw new ModelStoreError('invalid-quota')
    if (OPEN_ROOTS.has(this.root)) throw new ModelStoreError('busy')
    try { mkdirSync(this.managed, { mode: 0o700 }) }
    catch (error) { if (!errno(error, 'EEXIST')) throw error }
    const directory = stat(this.managed)
    if (!directory?.isDirectory() || (directory.mode & 0o077n) !== 0n) throw new ModelStoreError('path-conflict')
    this.managedOwner = identity(directory)
    this.readQuota()
    syncDirectory(this.root)
    for (const id of readdirSync(this.managed)) {
      if (!ID.test(id)) continue
      const path = this.idPath(id)
      const index = stat(path)
      let dir = path
      let publication: Publication | undefined
      if (index?.isSymbolicLink()) {
        const target = readlinkSync(path)
        if (!INCOMING_NAME.test(target)) continue
        dir = join(this.managed, target)
        publication = { dir, alias: identity(index) }
      }
      const directory = stat(dir)
      if (!directory?.isDirectory() || (publication && ((directory.mode & 0o077n) !== 0n || !this.ownsPublication(id, publication)))) continue
      const record = stat(join(dir, RECORD))
      if (!record?.isFile() || record.nlink !== 1n) continue
      const row = readRecord(dir, id)
      if (!row) continue
      if (publication) this.publications.set(id, publication)
      this.directories.set(id, identity(directory))
      this.records.set(id, identity(record))
      if (row.status === 'downloading') row.status = 'paused'
      if (row.staging) {
        try { this.publishPart(row) }
        catch (error) { if (!(error instanceof ModelStoreError && error.code === 'path-conflict')) throw error }
      }
      const files = this.files(row)
      if (!files.conflict && row.status === 'ready' && files.part) {
        // Publication was durable; only the redundant link remained after a restart.
        unlinkSync(this.path(id, PART))
        syncDirectory(this.dir(id))
      }
      this.rows.set(id, row)
    }
    OPEN_ROOTS.add(this.root)
  }

  async start(input: ModelSelection): Promise<ModelStoreEntry> {
    this.checkOpen()
    const selection = normalize(input)
    if (ggufAuxiliaryRole(selection.path)) throw new ModelStoreError('auxiliary-model')
    const id = selectionId(selection)
    let row = this.rows.get(id)
    if (row) return this.entry(row)
    const metadata = await this.lookup(selection)
    this.checkOpen()
    row = this.rows.get(id)
    if (row) return this.entry(row)
    row = { id, ...metadata, status: 'paused', part: null, error: null }
    this.checkCapacity(row.size)
    this.publishInitial(row)
    this.rows.set(id, row)
    return this.begin(row)
  }

  async resume(id: string): Promise<ModelStoreEntry> {
    this.checkOpen()
    const row = this.get(id)
    if (ggufAuxiliaryRole(row.provenance.path)) throw new ModelStoreError('auxiliary-model')
    const files = this.files(row)
    if (files.conflict) throw new ModelStoreError('path-conflict')
    if (row.deleting) throw new ModelStoreError('busy')
    if (this.jobs.has(id) || row.status === 'ready') return this.entry(row)
    this.checkCapacity(row.size - number(files.part?.size ?? 0n))
    return this.begin(row)
  }

  async cancel(id: string): Promise<ModelStoreEntry> {
    this.checkOpen()
    const row = this.get(id)
    this.jobs.get(id)?.controller.abort(STOP)
    return this.wait(row.id)
  }

  /** Wait for the current attempt, if any. Failures are exposed as a typed status and error code. */
  async wait(id: string): Promise<ModelStoreEntry> {
    const row = this.get(id)
    await this.jobs.get(id)?.done
    return this.entry(row)
  }

  list(): ModelStoreEntry[] { return [...this.existing(), ...Array.from(this.rows.values(), row => this.entry(row))] }

  storage(): ModelStorage {
    const fs = statfsSync(this.root, { bigint: true })
    let modelBytes = this.existing().reduce((total, entry) => total + entry.sizeBytes, 0)
    let partialBytes = 0
    for (const row of this.rows.values()) {
      const { part, final } = this.files(row)
      if (final) modelBytes += number(final.size)
      else if (part) partialBytes += number(part.size)
    }
    return { totalBytes: number(fs.blocks * fs.bsize), availableBytes: number(fs.bavail * fs.bsize),
      modelBytes, partialBytes, quotaBytes: this.quota }
  }

  setQuota(limit: number | null): void {
    this.checkOpen()
    if (!validQuota(limit)) throw new ModelStoreError('invalid-quota')
    const path = join(this.managed, QUOTA)
    const checkOwner = () => {
      if (!this.ownsManagedDirectory()) throw new ModelStoreError('path-conflict')
      const current = stat(path)
      if (this.quotaOwner ? !matches(current, this.quotaOwner) || current?.nlink !== 1n : current !== null) {
        throw new ModelStoreError('path-conflict')
      }
    }
    checkOwner()
    const temp = join(this.managed, `.quota-${randomUUID()}`)
    const fd = openSync(temp, 'wx', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(limit))
      fsyncSync(fd)
      const owner = identity(fstatSync(fd, { bigint: true }))
      checkOwner()
      if (this.quotaOwner) renameSync(temp, path)
      else { linkSync(temp, path); unlinkSync(temp) }
      this.quotaOwner = owner
      this.quota = limit
      syncDirectory(this.managed)
    } finally {
      closeSync(fd)
      if (stat(temp)) unlinkSync(temp)
    }
  }

  private readQuota() {
    const path = join(this.managed, QUOTA)
    const info = stat(path)
    if (!info) return
    if (!info.isFile() || info.nlink !== 1n || info.size > 32n) throw new ModelStoreError('path-conflict')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd, { bigint: true })
      if (!sameIdentity(opened, identity(info)) || opened.nlink !== 1n || opened.size > 32n) throw new ModelStoreError('path-conflict')
      let value: unknown
      try { value = JSON.parse(readFileSync(fd, 'utf8')) }
      catch { throw new ModelStoreError('invalid-quota') }
      if (!validQuota(value)) throw new ModelStoreError('invalid-quota')
      this.quota = value
      this.quotaOwner = identity(opened)
    } finally { closeSync(fd) }
  }

  async delete(id: string): Promise<void> {
    this.checkOpen()
    if (this.existing().some(item => item.id === id)) throw new ModelStoreError('unmanaged-model')
    const row = this.get(id)
    if (this.jobs.has(id)) throw new ModelStoreError('busy')
    let files = this.files(row)
    if (files.conflict) throw new ModelStoreError('path-conflict')
    if (files.final) {
      let active: unknown
      try { active = this.isActive?.(this.entry(row, true)) }
      catch { throw new ModelStoreError('activity-unknown') }
      if (active !== false) throw new ModelStoreError(active === true ? 'active-model' : 'activity-unknown')
      // Recheck after the injected guard; never unlink a path that no longer belongs to this record.
      if (this.jobs.has(id)) throw new ModelStoreError('busy')
      files = this.files(row)
      if (files.conflict) throw new ModelStoreError('path-conflict')
    }
    if (!row.deleting) {
      if (files.part && files.final) {
        // Drop the redundant link first, leaving the original status recoverable until the intent is saved.
        unlinkSync(this.path(id, row.status === 'ready' ? PART : MODEL))
        files = this.files(row)
        if (files.conflict) throw new ModelStoreError('path-conflict')
      }
      const remaining = files.final ?? files.part
      // Require the same ctime on retry too, in case an unlinked inode number was reused.
      const marked = { ...row, deleting: { ctimeNs: remaining ? String(remaining.ctimeNs) : null } }
      this.save(marked)
      row.deleting = marked.deleting
      files = this.files(row)
      if (files.conflict) throw new ModelStoreError('path-conflict')
    }
    if (files.final) unlinkSync(this.path(id, MODEL))
    if (files.part) unlinkSync(this.path(id, PART))
    let dir = this.dir(id)
    syncDirectory(dir) // Make payload removal durable before dropping the deletion intent.
    if (!this.ownsDirectory(id) || !this.ownsRecord(id)) throw new ModelStoreError('path-conflict')
    const recordOwner = this.records.get(id)
    const dirOwner = this.directories.get(id)
    const publication = this.publications.get(id)
    const remaining = readdirSync(dir)
    let retired: string | undefined
    const detach = remaining.includes(RECORD) && (publication
      ? remaining.length === 2 && remaining.includes(PUBLICATION)
      : remaining.length === 1)
    if (detach) {
      // Vacate the ID atomically while the journal still exists. Startup ignores detached data.
      if (publication) unlinkSync(this.idPath(id))
      else {
        // Legacy layout: use a fresh private parent so rename cannot replace another directory.
        retired = mkdtempSync(join(this.managed, '.retired-'))
        const detached = join(retired, id)
        renameSync(dir, detached)
        dir = detached
      }
    } else {
      // Do not move unknown siblings. Keep the ID unavailable.
      unlinkSync(this.path(id, RECORD))
    }
    this.rows.delete(id)
    this.records.delete(id)
    this.directories.delete(id)
    this.publications.delete(id)
    if (detach) {
      if (retired) syncDirectory(retired)
      syncDirectory(this.managed)
      const detached = stat(dir)
      const journal = stat(join(dir, RECORD))
      if (!detached?.isDirectory() || !sameIdentity(detached, dirOwner) || journal?.nlink !== 1n || !matches(journal, recordOwner)) {
        throw new ModelStoreError('path-conflict')
      }
      if (publication) {
        const marker = join(dir, PUBLICATION)
        const info = stat(marker)
        if (!info?.isSymbolicLink() || info.nlink !== 1n || !sameIdentity(info, publication.alias)) throw new ModelStoreError('path-conflict')
        unlinkSync(marker)
      }
      unlinkSync(join(dir, RECORD))
    }
    syncDirectory(dir)
    try {
      rmdirSync(dir)
      if (retired) rmdirSync(retired)
    } catch (error) { if (!errno(error, 'ENOTEMPTY')) throw error }
    syncDirectory(this.managed)
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.lifetime.abort(STOP)
    for (const job of this.jobs.values()) job.controller.abort(STOP)
    this.closing = Promise.allSettled(Array.from(this.jobs.values(), job => job.done)).then(() => { OPEN_ROOTS.delete(this.root) })
    return this.closing
  }

  private checkOpen() { if (this.lifetime.signal.aborted) throw new ModelStoreError('closed') }
  private get(id: string) {
    const row = this.rows.get(id)
    if (!row) throw new ModelStoreError('not-found')
    return row
  }
  private idPath(id: string) { return join(this.managed, id) }
  private dir(id: string) { return this.publications.get(id)?.dir ?? this.idPath(id) }
  private path(id: string, file: string) { return join(this.dir(id), file) }

  private async lookup(selection: ModelSelection) {
    let cursor = ''
    const seen = new Set<string>()
    for (let i = 0; i < MAX_CATALOG_PAGES; i++) {
      let page: Awaited<ReturnType<HuggingFaceCatalogProvider['files']>>
      try { page = await this.catalog.files(selection.repoId, selection.revision, cursor, this.lifetime.signal) }
      catch (error) {
        this.checkOpen()
        throw new ModelStoreError(error instanceof ModelCatalogError && error.status === 404 ? 'artifact-not-found' : 'catalog-unavailable')
      }
      if (page.unchanged) throw new ModelStoreError('catalog-unavailable')
      const file = page.data.files.find(entry => entry.path === selection.path)
      if (file) {
        if (file.format !== 'gguf' || file.kind !== 'weights' || !file.bytes || (file.shard?.count ?? 1) > 1) {
          throw new ModelStoreError('unsupported-artifact')
        }
        const integrity: ModelProvenance['integrity'] | null = file.lfsSha256
          ? { algorithm: 'sha256', digest: file.lfsSha256.toLowerCase() }
          : file.gitOid ? { algorithm: 'git-blob-sha1', digest: file.gitOid.toLowerCase() } : null
        if (!integrity) throw new ModelStoreError('unsupported-artifact')
        const provenance: ModelProvenance = { ...selection, source: 'hugging-face', integrity }
        return { provenance, size: file.bytes, quantization: file.quantization }
      }
      if (!page.cursor) {
        if (page.hasNextLink) throw new ModelStoreError('catalog-unavailable')
        throw new ModelStoreError('artifact-not-found')
      }
      if (seen.has(page.cursor)) break
      seen.add(page.cursor)
      cursor = page.cursor
    }
    throw new ModelStoreError('catalog-unavailable')
  }

  private existing(): ModelStoreEntry[] {
    return readdirSync(this.root).flatMap(name => {
      if (!GGUF.test(name)) return []
      const path = join(this.root, name)
      const info = stat(path)
      if (!info?.isFile()) return []
      const size = number(info.size)
      return [{ id: `existing-${hash(name)}`, name, sizeBytes: size, downloadedBytes: size, bytesPerSecond: 0,
        status: 'existing', quantization: null, provenance: null, localPath: path, error: null }]
    })
  }

  private ownsManagedDirectory() {
    const info = stat(this.managed)
    return Boolean(info?.isDirectory() && sameIdentity(info, this.managedOwner))
  }

  private ownsPublication(id: string, publication: Publication) {
    const index = stat(this.idPath(id))
    const marker = stat(join(publication.dir, PUBLICATION))
    return Boolean(index?.isSymbolicLink() && index.nlink === 2n && sameIdentity(index, publication.alias) &&
      marker?.isSymbolicLink() && sameIdentity(marker, publication.alias))
  }

  private ownsDirectory(id: string) {
    if (!this.ownsManagedDirectory()) return false
    const info = stat(this.dir(id))
    const publication = this.publications.get(id)
    return Boolean(info?.isDirectory() && sameIdentity(info, this.directories.get(id)) &&
      (!publication || this.ownsPublication(id, publication)))
  }

  private ownsRecord(id: string) {
    const info = stat(this.path(id, RECORD))
    return Boolean(info?.nlink === 1n && matches(info, this.records.get(id)))
  }

  private files(row: RecordData) {
    if (row.staging || !this.ownsDirectory(row.id) || !this.ownsRecord(row.id)) return { conflict: true, part: null, final: null }
    const part = stat(this.path(row.id, PART))
    const final = stat(this.path(row.id, MODEL))
    const ownedPart = matches(part, row.part) ? part : null
    const ownedFinal = matches(final, row.part) ? final : null
    const links = BigInt(Number(Boolean(ownedPart)) + Number(Boolean(ownedFinal)))
    const remaining = ownedFinal ?? ownedPart
    const conflict = Boolean((part && !ownedPart) || (final && !ownedFinal) ||
      (ownedPart && (ownedPart.nlink !== links || ownedPart.size > BigInt(row.size))) ||
      (ownedFinal && (ownedFinal.nlink !== links || ownedFinal.size !== BigInt(row.size))) ||
      (row.deleting ? (links > 1n || (remaining && String(remaining.ctimeNs) !== row.deleting.ctimeNs)) :
        ((row.status === 'ready' && !ownedFinal) || (row.part && !part && !final))))
    return { conflict, part: ownedPart, final: ownedFinal }
  }

  private entry(row: RecordData, forDeletionGuard = false): ModelStoreEntry {
    const { conflict, part, final } = this.files(row)
    const deleting = row.deleting && !forDeletionGuard
    const status = conflict || deleting ? 'failed' : row.status
    return { id: row.id, name: row.provenance.path.split('/').at(-1)!, status, sizeBytes: row.size,
      downloadedBytes: number(final?.size ?? part?.size ?? 0n),
      bytesPerSecond: status === 'downloading' ? this.jobs.get(row.id)?.speed ?? 0 : 0,
      quantization: row.quantization, provenance: { ...row.provenance, integrity: { ...row.provenance.integrity } },
      localPath: status === 'ready' ? this.path(row.id, MODEL) : null, error: conflict ? 'path-conflict' : deleting ? 'busy' : row.error }
  }

  private checkCapacity(needed: number) {
    const { quotaBytes, modelBytes, partialBytes, availableBytes } = this.storage()
    let reserved = 0
    for (const id of this.jobs.keys()) {
      const row = this.get(id)
      reserved += row.size - this.entry(row).downloadedBytes
    }
    if (quotaBytes !== null && needed + reserved + modelBytes + partialBytes > quotaBytes) throw new ModelStoreError('quota-exceeded')
    if (needed + reserved > availableBytes) throw new ModelStoreError('insufficient-space')
  }

  private writeRecord(path: string, row: RecordData) {
    const fd = openSync(path, 'wx', 0o600)
    let owner: Identity | undefined
    try {
      owner = identity(fstatSync(fd, { bigint: true }))
      writeFileSync(fd, JSON.stringify(row))
      fsyncSync(fd)
      return owner
    } catch (error) {
      const current = stat(path)
      if (current?.nlink === 1n && matches(current, owner)) unlinkSync(path)
      throw error
    } finally { closeSync(fd) }
  }

  private publishInitial(row: RecordData) {
    const index = this.idPath(row.id)
    if (!this.ownsManagedDirectory() || stat(index)) throw new ModelStoreError('path-conflict')
    const dir = mkdtempSync(join(this.managed, INCOMING))
    const directory = identity(lstatSync(dir, { bigint: true }))
    const record = this.writeRecord(join(dir, RECORD), row)
    const marker = join(dir, PUBLICATION)
    symlinkSync(basename(dir), marker)
    const alias = identity(lstatSync(marker, { bigint: true }))
    syncDirectory(dir)
    syncDirectory(this.managed)
    if (!this.ownsManagedDirectory() || !sameIdentity(stat(dir), directory)) throw new ModelStoreError('path-conflict')
    const staged = stat(marker)
    if (!staged?.isSymbolicLink() || staged.nlink !== 1n || !sameIdentity(staged, alias)) throw new ModelStoreError('path-conflict')
    // link(2) publishes the symlink itself without replacing even an empty destination directory.
    // The original link proves the index belongs to this backing directory; the record has one link.
    try { linkSync(marker, index) }
    catch (error) { if (errno(error, 'EEXIST')) throw new ModelStoreError('path-conflict'); throw error }
    syncDirectory(this.managed)
    this.publications.set(row.id, { dir, alias })
    this.directories.set(row.id, directory)
    this.records.set(row.id, record)
  }

  private save(row: RecordData) {
    if (!this.ownsDirectory(row.id) || !this.ownsRecord(row.id)) throw new ModelStoreError('path-conflict')
    const path = this.path(row.id, RECORD)
    const temp = this.path(row.id, `.record-${randomUUID()}`)
    const owner = this.writeRecord(temp, row)
    try {
      renameSync(temp, path)
      this.records.set(row.id, owner)
      syncDirectory(this.dir(row.id))
    } catch (error) {
      if (stat(temp)) unlinkSync(temp)
      throw error
    }
  }

  private stagingPath(staging: string) { return join(this.managed, `${STAGING}${staging}`) }

  private publishPart(row: RecordData) {
    if (!this.ownsDirectory(row.id) || !this.ownsRecord(row.id)) throw new ModelStoreError('path-conflict')
    const source = this.stagingPath(row.staging!)
    const destination = this.path(row.id, PART)
    const staged = stat(source)
    const partial = stat(destination)
    const links = BigInt(Number(Boolean(staged)) + Number(Boolean(partial)))
    const ownedEmpty = (info: BigIntStats) => matches(info, row.part) && info.size === 0n && info.nlink === links
    if ((!staged && !partial) || (staged && !ownedEmpty(staged)) || (partial && !ownedEmpty(partial)) || stat(this.path(row.id, MODEL))) {
      throw new ModelStoreError('path-conflict')
    }
    if (!partial) {
      try { linkSync(source, destination) }
      catch (error) { if (errno(error, 'EEXIST')) throw new ModelStoreError('path-conflict'); throw error }
    }
    syncDirectory(this.dir(row.id)) // Persist the owned destination before dropping its staging link.
    if (staged) {
      unlinkSync(source)
      syncDirectory(this.managed)
    }
    const published = { ...row, staging: undefined }
    this.save(published)
    delete row.staging
  }

  private begin(row: RecordData) {
    row.status = 'downloading'
    row.error = null
    this.save(row)
    const job: Job = { controller: new AbortController(), speed: 0, done: Promise.resolve() }
    this.jobs.set(row.id, job)
    job.done = this.transfer(row, job).finally(() => { this.jobs.delete(row.id) })
    // The job belongs to the service even when no caller waits for it.
    void job.done.catch(() => {})
    return this.entry(row)
  }

  private async transfer(row: RecordData, job: Job) {
    const { signal } = job.controller
    const partial = this.path(row.id, PART)
    let file: FileHandle | undefined
    try {
      const files = this.files(row)
      if (files.conflict) throw new ModelStoreError('path-conflict')
      // Stage outside the record directory: before journaling, a crash can only leave an
      // unidentified empty scratch file, never a name that blocks this model's resume or delete.
      const staging = files.part ? undefined : randomUUID()
      file = await open(staging ? this.stagingPath(staging) : partial, constants.O_RDWR | constants.O_NOFOLLOW |
        constants.O_NONBLOCK | (staging ? constants.O_CREAT | constants.O_EXCL : 0), 0o600)
      const info = await file.stat({ bigint: true })
      if (!info.isFile() || (!staging ? !matches(info, row.part) : info.nlink !== 1n || info.size !== 0n)) {
        throw new ModelStoreError('path-conflict')
      }
      if (staging) {
        await file.sync()
        syncDirectory(this.managed)
        const prepared = { ...row, part: identity(info), staging }
        this.save(prepared)
        row.part = prepared.part
        row.staging = staging
        this.publishPart(row)
      }
      const offset = number(info.size)
      let last = offset
      let received = 0
      const started = performance.now()
      await download({ send: this.send, provenance: row.provenance, size: row.size, offset, part: file,
        controller: job.controller, progress: bytes => {
          received += Math.max(0, bytes - last)
          last = bytes
          job.speed = Math.ceil(received * 1000 / Math.max(1, performance.now() - started))
        } })
      await verify(file, row.size, row.provenance.integrity, signal)
      await file.sync()
      signal.throwIfAborted()
      const verified = this.files(row)
      if (verified.conflict || !verified.part) throw new ModelStoreError('path-conflict')
      if (!verified.final) {
        try { linkSync(partial, this.path(row.id, MODEL)) }
        catch (error) { if (errno(error, 'EEXIST')) throw new ModelStoreError('path-conflict'); throw error }
      }
      row.status = 'ready'
      this.save(row)
      unlinkSync(partial)
      syncDirectory(this.dir(row.id))
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error
      const code = cause instanceof ModelStoreError ? cause.code : 'download-failed'
      if (file && (code === 'integrity-mismatch' || (code === 'invalid-size' && !(cause instanceof InvalidContentLength))) &&
          !this.files(row).conflict) await file.truncate(0)
      if (file) await file.sync()
      row.status = cause === STOP ? 'paused' : 'failed'
      row.error = cause === STOP ? null : code
      this.save(row)
    } finally { await file?.close() }
  }
}
