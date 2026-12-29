import { isAbsolute } from 'node:path'
import { ManagedChatRegistry } from '../src/managed-chat.ts'
import { ManagedLlama, ManagedLlamaError, type ManagedLlamaOptions } from '../src/managed-llama.ts'
import { ModelStore, ModelStoreError, type ModelStoreEntry, type ModelStoreOptions } from '../src/model-store.ts'
import { ggufAuxiliaryRole } from './assets/js/gguf-role.js'

type ModelManager = Pick<ManagedLlama, 'status' | 'load' | 'unload' | 'close' | 'replaceModels'> & Partial<Pick<ManagedLlama, 'lease'>>
type Options = Omit<ModelStoreOptions, 'isActive'> & { manager?: ModelManager }

export const disabledModelStore = {
  enabled: false, models: [], downloads: [], storage: { total: 0, available: 0, used: 0, partial: 0, limit: null },
  runtime: { enabled: false, activeId: null, busy: false },
}

export class ModelStoreApiError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code }
}

export function modelStoreResponseError(error: unknown): ModelStoreApiError {
  if (error instanceof ModelStoreApiError) return error
  if (error instanceof ModelStoreError) {
    const code = error.code
    const status = code === 'invalid-selection' || code === 'invalid-quota' || code === 'unsupported-artifact' || code === 'auxiliary-model' ? 400
      : code === 'not-found' || code === 'artifact-not-found' ? 404
        : code === 'closed' || code === 'catalog-unavailable' ? 503 : 409
    return new ModelStoreApiError(status, code)
  }
  if (error instanceof ManagedLlamaError) {
    const code = error.code
    const status = code === 'unknown-model' ? 404 : code === 'disabled' || code === 'closed' ? 503 : 409
    return new ModelStoreApiError(status, code)
  }
  return new ModelStoreApiError(500, 'store-failed')
}

const ready = (entry: ModelStoreEntry) => entry.status === 'ready' || entry.status === 'existing'
const auxiliary = (entry: ModelStoreEntry) => ggufAuxiliaryRole(entry.provenance?.path ?? entry.name) !== null
const modelId = /^(?:existing-)?[a-f0-9]{64}$/u
const actions = new Set(['cancel', 'resume', 'load', 'unload', 'delete'])
const invalidAction = () => new ModelStoreApiError(400, 'invalid-action')

function credentialText(value: string) {
  return /hf_[A-Za-z0-9]{20,}/u.test(value) || Object.entries(process.env).some(([key, secret]) =>
    /^(?:MODEL_SECRET_|MCP_SECRET_|HF_TOKEN$)/u.test(key) && secret && value.includes(secret))
}

function publicName(entry: ModelStoreEntry) {
  return credentialText(entry.name) ? 'Modelo' : entry.name.replace(/[\u0000-\u001f\u007f]/gu, ' ')
}

export class ModelStoreApi {
  readonly registry?: ManagedChatRegistry
  private readonly store: ModelStore
  private readonly manager?: ModelManager
  private runtimeOperation = false
  private closing?: Promise<void>

  constructor({ manager, ...options }: Options) {
    this.manager = manager
    if (manager?.lease) {
      this.registry = new ManagedChatRegistry({
        status: manager.status.bind(manager),
        load: (id, options) => this.loadModel(id, options),
        lease: manager.lease.bind(manager),
      })
    }
    this.store = new ModelStore({ ...options, isActive: entry => this.manager?.status().modelId === entry.id })
  }

  private updateInventory(entries: ModelStoreEntry[]) {
    if (!this.manager || this.closing) return
    const installed = entries.filter(entry => ready(entry) && entry.localPath !== null && !auxiliary(entry))
    this.manager.replaceModels(new Map(installed.map(entry => [entry.id, entry.localPath!])))
    this.registry?.replaceInventory(installed.map(entry => ({ id: entry.id, name: publicName(entry), bytes: entry.sizeBytes })))
  }

  syncChatInventory() {
    if (this.registry && !this.closing) this.updateInventory(this.store.list())
  }

  snapshot() {
    if (this.closing) throw new ModelStoreApiError(503, 'closed')
    const entries = this.store.list()
    this.updateInventory(entries)
    const { totalBytes, availableBytes, modelBytes, partialBytes, quotaBytes } = this.store.storage()
    const status = this.manager?.status()
    const busy = this.runtimeOperation || Boolean(status && (status.leases || status.state === 'loading' || status.state === 'stopping'))
    return {
      enabled: true,
      models: entries.filter(ready).map(entry => ({
        id: entry.id, name: publicName(entry), bytes: entry.sizeBytes,
        ...(entry.quantization ? { quantization: entry.quantization } : {}),
        ...(entry.provenance && !credentialText(entry.provenance.repoId) ? { repoId: entry.provenance.repoId } : {}),
        deletable: entry.status === 'ready' && !this.runtimeOperation && status?.modelId !== entry.id,
      })),
      downloads: entries.filter(entry => entry.provenance).map(entry => ({
        id: entry.id, name: publicName(entry), state: entry.status === 'ready' ? 'completed' : entry.status,
        received: entry.downloadedBytes, total: entry.sizeBytes, speed: entry.bytesPerSecond,
        ...(entry.error ? { error: entry.error } : {}),
        resumable: (entry.status === 'paused' || entry.status === 'failed') && entry.error !== 'path-conflict' && !auxiliary(entry),
      })),
      storage: { total: totalBytes, available: availableBytes, used: modelBytes, partial: partialBytes, limit: quotaBytes },
      runtime: { enabled: Boolean(this.manager), activeId: status?.modelId ?? null, busy },
    }
  }

  async mutate(input: unknown) {
    if (this.closing) throw new ModelStoreApiError(503, 'closed')
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidAction()
    const data = input as Record<string, unknown>
    const { action } = data
    const fields = (...keys: string[]) => Object.keys(data).length === keys.length + 1 && keys.every(key => Object.hasOwn(data, key))
    if (action === 'start') {
      const { repoId, revision, path } = data
      if (!fields('repoId', 'revision', 'path') || typeof repoId !== 'string' || typeof revision !== 'string' ||
        typeof path !== 'string' || [repoId, revision, path].some(credentialText)) throw invalidAction()
      await this.store.start({ repoId, revision, path })
      return
    }
    if (action === 'quota') {
      const { limit } = data
      if (!fields('limit') || (limit !== null && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0))) {
        throw new ModelStoreApiError(400, 'invalid-quota')
      }
      this.store.setQuota(limit)
      return
    }
    const { id } = data
    if (typeof action !== 'string' || !actions.has(action) || !fields('id') || typeof id !== 'string' || !modelId.test(id)) throw invalidAction()
    if (action === 'cancel') { await this.store.cancel(id); return }
    if (action === 'resume') { await this.store.resume(id); return }
    if (this.runtimeOperation) throw new ModelStoreApiError(409, 'busy')
    if (action === 'delete') {
      await this.store.delete(id)
      this.updateInventory(this.store.list())
      return
    }
    if (action === 'load') { await this.loadModel(id); return }
    if (!this.manager) throw new ModelStoreApiError(503, 'runtime-disabled')
    this.runtimeOperation = true
    try {
      if (this.manager.status().modelId !== id) throw new ModelStoreApiError(409, 'model-not-active')
      await this.manager.unload()
    } finally { this.runtimeOperation = false }
  }

  // Chat auto-load and admin load must share the deletion guard, including pre-spawn validation.
  private async loadModel(id: string, options?: ManagedLlamaOptions) {
    if (this.closing) throw new ModelStoreApiError(503, 'closed')
    if (this.runtimeOperation) throw new ModelStoreApiError(409, 'busy')
    if (!this.manager) throw new ModelStoreApiError(503, 'runtime-disabled')
    this.runtimeOperation = true
    try {
      const entries = this.store.list()
      const entry = entries.find(item => item.id === id)
      if (!entry) throw new ModelStoreApiError(404, 'not-found')
      if (auxiliary(entry)) throw new ManagedLlamaError('auxiliary-model')
      if (!ready(entry) || !entry.localPath) throw new ModelStoreApiError(409, 'model-not-ready')
      this.updateInventory(entries)
      return await this.manager.load(id, options)
    } finally { this.runtimeOperation = false }
  }

  close() {
    this.closing ??= (async () => {
      // Shut down the managed runtime first; still close transfers if runtime shutdown fails.
      try { await this.manager?.close() }
      finally { await this.store.close() }
    })().catch(() => { throw new ModelStoreApiError(500, 'close-failed') })
    return this.closing
  }
}

/** Only the trusted server entry point uses environment settings. */
export function openModelStoreFromEnv(env: NodeJS.ProcessEnv = process.env) {
  if (env.MODEL_STORE_ENABLED !== 'true') return undefined
  const root = env.MODEL_STORE_ROOT
  const executable = env.MANAGED_LLAMA_EXECUTABLE
  const runtimeEnabled = env.MANAGED_LLAMA_ENABLED === 'true'
  if (!root || !isAbsolute(root) || (runtimeEnabled && (!executable || !isAbsolute(executable)))) {
    throw new ModelStoreApiError(503, 'invalid-server-config')
  }
  const manager = runtimeEnabled ? new ManagedLlama({ enabled: true, executable: executable!, models: {} }) : undefined
  try { return new ModelStoreApi({ root, manager }) }
  catch (error) { void manager?.close().catch(() => {}); throw error }
}
