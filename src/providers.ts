// Persistencia de proveedores, modelos y selección predeterminada en la base SQLite compartida.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './auth/db.ts'
import { MANAGED_CHAT_PROVIDER_ID, type ManagedChatRegistry } from './managed-chat.ts'
import type { ManagedLlamaLease } from './managed-llama.ts'
import { discoverProviderModels, testProvider, type ProviderTestResult } from './provider-adapters.ts'
import {
  defaultCapabilities, normalizeCapabilities, normalizeParameters, ProviderError,
  resolveProviderSecret, slugifyProvider, validateApiKeyEnv, validateBaseUrl, validateModelInput,
  validateModelId, validateProviderId, validateProviderInput,
  type CapabilityStatus, type DiscoveredModel, type FeatureSupport, type ModelCapabilities,
  type ModelParameters, type ModelRecord, type ModelSelectionRef, type ProviderKind, type ProviderRecord,
  type ProviderWithModels, type PublicModelSnapshot, type RuntimeModel,
} from './provider-core.ts'

type ProviderRow = {
  id: string; name: string; kind: ProviderKind; base_url: string; enabled: number;
  external_authorized: number; api_key_env: string | null; created_at: number; updated_at: number;
  metadata: string
}
type ModelRow = {
  provider_id: string; model_id: string; display_name: string; enabled: number;
  source: 'manual' | 'discovered'; capabilities: string; parameters: string;
  discovered_at: number | null; updated_at: number
}

export type PublicModelInfo = PublicModelSnapshot & { capabilities: ModelCapabilities }
export type ResolvedModel = { ref: ModelSelectionRef; snapshot: PublicModelSnapshot } & (
  | { runtime: RuntimeModel; managed?: undefined }
  | { managed: { capabilities: ModelCapabilities; acquire: (signal: AbortSignal) => Promise<ManagedLlamaLease> }; runtime?: undefined }
)
export type ModelCatalog = { models: PublicModelInfo[]; default: ModelSelectionRef | null }

function unavailableModel() {
  return new ProviderError('El modelo seleccionado ya no está disponible. Elegí otro modelo.', 409)
}

function parseObject(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

function decodeCapabilities(value: string): ModelCapabilities {
  try { return normalizeCapabilities(JSON.parse(value)) } catch { return defaultCapabilities() }
}

function decodeParameters(value: string): ModelParameters {
  try { return normalizeParameters(JSON.parse(value)) } catch { return {} }
}

function encodeCapabilities(value: ModelCapabilities) {
  return JSON.stringify({
    status: value.status,
    tools: value.tools,
    vision: value.vision,
    contextWindow: value.contextWindow,
  })
}

function encodeParameters(value: ModelParameters) {
  const result: ModelParameters = {}
  if (value.temperature !== undefined) result.temperature = value.temperature
  if (value.maxTokens !== undefined) result.maxTokens = value.maxTokens
  if (value.topP !== undefined) result.topP = value.topP
  return JSON.stringify(result)
}

function mapProvider(row: ProviderRow): ProviderRecord {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    enabled: row.enabled === 1,
    externalAuthorized: row.external_authorized === 1,
    apiKeyEnv: row.api_key_env,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseObject(row.metadata),
  }
}

function mapModel(row: ModelRow): ModelRecord {
  return {
    providerId: row.provider_id,
    modelId: row.model_id,
    displayName: row.display_name,
    enabled: row.enabled === 1,
    source: row.source,
    capabilities: decodeCapabilities(row.capabilities),
    parameters: decodeParameters(row.parameters),
    discoveredAt: row.discovered_at,
    updatedAt: row.updated_at,
  }
}

function selectionFromPreference(value: string | undefined): ModelSelectionRef | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const item = parsed as Record<string, unknown>
    if (typeof item.providerId !== 'string' || typeof item.modelId !== 'string') return null
    return { providerId: item.providerId, modelId: item.modelId }
  } catch { return null }
}

function snapshot(provider: ProviderRecord, model: ModelRecord): PublicModelSnapshot {
  return {
    providerId: provider.id,
    modelId: model.modelId,
    providerName: provider.name,
    providerKind: provider.kind,
    modelDisplayName: model.displayName,
    parameters: model.parameters,
  }
}

export type PublicProvider = Omit<ProviderRecord, 'metadata'> & {
  hasApiKey: boolean
  models: ModelRecord[]
}

function publicProvider(provider: ProviderWithModels): PublicProvider {
  const { metadata: _metadata, ...rest } = provider
  return {
    ...rest,
    hasApiKey: Boolean(provider.apiKeyEnv && process.env[provider.apiKeyEnv]),
  }
}

export function publicProviderView(provider: ProviderWithModels): PublicProvider {
  return publicProvider(provider)
}

function parseSelection(value: unknown): ModelSelectionRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('La selección de modelo no es válida.')
  const raw = value as Record<string, unknown>
  return { providerId: validateProviderId(raw.providerId), modelId: validateModelId(raw.modelId) }
}

function positiveEnvNumber(value: string | undefined, options: { integer?: boolean; min: number; max: number }): number | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || number < options.min || number > options.max) return undefined
  if (options.integer && !Number.isInteger(number)) return undefined
  return number
}

export class ProviderStore {
  private readonly db: DatabaseSync
  private readonly now: () => number
  private managedChat?: ManagedChatRegistry

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  useManagedChat(registry: ManagedChatRegistry) {
    this.managedChat = registry
  }

  private providerRow(id: string): ProviderRow | undefined {
    return this.db.prepare('SELECT * FROM inference_providers WHERE id=?').get(id) as ProviderRow | undefined
  }

  private modelRow(providerId: string, modelId: string): ModelRow | undefined {
    return this.db.prepare('SELECT * FROM inference_models WHERE provider_id=? AND model_id=?').get(providerId, modelId) as ModelRow | undefined
  }

  private modelsFor(providerId: string): ModelRecord[] {
    return (this.db.prepare('SELECT * FROM inference_models WHERE provider_id=? ORDER BY model_id').all(providerId) as ModelRow[]).map(mapModel)
  }

  private getPreference(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM inference_preferences WHERE key=?').get(key) as { value: string } | undefined
    return row?.value
  }

  private setPreference(key: string, value: string | null) {
    if (value === null) this.db.prepare('DELETE FROM inference_preferences WHERE key=?').run(key)
    else this.db.prepare(`INSERT INTO inference_preferences(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value)
  }

  private assertProvider(providerId: string): ProviderRecord {
    const row = this.providerRow(validateProviderId(providerId))
    if (!row) throw new ProviderError('Proveedor no encontrado.', 404)
    return mapProvider(row)
  }

  private assertModel(providerId: string, modelId: string): { provider: ProviderRecord; model: ModelRecord } {
    const provider = this.assertProvider(providerId)
    const row = this.modelRow(provider.id, validateModelId(modelId))
    if (!row) throw new ProviderError('Modelo no encontrado.', 404)
    return { provider, model: mapModel(row) }
  }

  private clearDefaultIfMatches(predicate: (selection: ModelSelectionRef) => boolean) {
    const current = selectionFromPreference(this.getPreference('default_model'))
    if (current && predicate(current)) this.setPreference('default_model', null)
  }

  /**
   * Imports legacy LOCAL_LLM_* values once. Existing user edits are never overwritten on later starts.
   */
  importLegacyEnv(env: NodeJS.ProcessEnv = process.env) {
    if (this.getPreference('legacy_env_imported') === '1') return
    transaction(this.db, () => {
      if (this.getPreference('legacy_env_imported') === '1') return
      const now = this.now()
      const seedRow = this.providerRow('local-llama')
      if (seedRow) {
        const seed = mapProvider(seedRow)
        const requestedBase = env.LOCAL_LLM_BASE_URL?.trim()
        let baseUrl = seed.baseUrl
        if (requestedBase) {
          try { baseUrl = validateBaseUrl('llamacpp', requestedBase) } catch { /* keep the seeded default */ }
        }
        const envModel = validateEnvModel(env.LOCAL_LLM_MODEL)
        const modelRow = this.modelRow('local-llama', 'local-lfm')
        const existingModel = modelRow ? mapModel(modelRow) : undefined
        const temperature = positiveEnvNumber(env.LOCAL_LLM_TEMPERATURE, { min: 0, max: 2 }) ?? existingModel?.parameters.temperature ?? 0.1
        const maxTokens = positiveEnvNumber(env.LOCAL_LLM_MAX_TOKENS, { integer: true, min: 1, max: 1_000_000 }) ?? existingModel?.parameters.maxTokens ?? 512
        const modelId = envModel ?? existingModel?.modelId ?? 'local-lfm'
        const parameters: ModelParameters = { temperature, maxTokens }
        const metadata = { ...seed.metadata, seeded: true, legacyImported: true }
        this.db.prepare(`UPDATE inference_providers SET base_url=?, updated_at=?, metadata=? WHERE id='local-llama'`)
          .run(baseUrl, now, JSON.stringify(metadata))
        if (existingModel) {
          if (modelId !== existingModel.modelId && this.modelRow('local-llama', modelId)) {
            // Never collide with a manually added model; keep the existing model entry.
            this.db.prepare(`UPDATE inference_models SET parameters=?, updated_at=? WHERE provider_id='local-llama' AND model_id=?`)
              .run(encodeParameters(parameters), now, existingModel.modelId)
          } else {
            this.db.prepare(`UPDATE inference_models SET model_id=?, display_name=?, parameters=?, updated_at=?
              WHERE provider_id='local-llama' AND model_id='local-lfm'`)
              .run(modelId, modelId, encodeParameters(parameters), now)
            const currentDefault = selectionFromPreference(this.getPreference('default_model'))
            if (!currentDefault || (currentDefault.providerId === 'local-llama' && currentDefault.modelId === 'local-lfm')) {
              this.setPreference('default_model', JSON.stringify({ providerId: 'local-llama', modelId }))
            }
          }
        } else {
          this.db.prepare(`INSERT INTO inference_models(provider_id, model_id, display_name, enabled, source, capabilities, parameters, discovered_at, updated_at)
            VALUES ('local-llama', ?, ?, 1, 'manual', ?, ?, NULL, ?)`)
            .run(modelId, modelId, encodeCapabilities(defaultCapabilities()), encodeParameters(parameters), now)
          const currentDefault = selectionFromPreference(this.getPreference('default_model'))
          if (!currentDefault) this.setPreference('default_model', JSON.stringify({ providerId: 'local-llama', modelId }))
        }
      }
      this.setPreference('legacy_env_imported', '1')
    })
  }

  listProviders(): ProviderWithModels[] {
    const rows = this.db.prepare('SELECT * FROM inference_providers ORDER BY created_at, id').all() as ProviderRow[]
    return rows.map((row) => ({ ...mapProvider(row), models: this.modelsFor(row.id) }))
  }

  getProvider(id: string): ProviderRecord {
    return this.assertProvider(id)
  }

  preferences(): { default: ModelSelectionRef | null } {
    return { default: selectionFromPreference(this.getPreference('default_model')) }
  }

  publicProviderList() {
    return this.listProviders().map((provider) => publicProvider(provider))
  }

  createProvider(input: Record<string, unknown>): ProviderWithModels {
    const data = validateProviderInput(input)
    return transaction(this.db, () => {
      let id = slugifyProvider(data.name)
      if (this.providerRow(id)) {
        let candidate = ''
        for (let index = 2; index < 100; index++) {
          const suffix = `-${index}`
          const tryId = `${id.slice(0, 32 - suffix.length)}${suffix}`
          if (!this.providerRow(tryId)) { candidate = tryId; break }
        }
        id = candidate || `p-${randomUUID().slice(0, 8)}`
      }
      const now = this.now()
      this.db.prepare(`INSERT INTO inference_providers(id, name, kind, base_url, enabled, external_authorized, api_key_env, created_at, updated_at, metadata)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`).run(
        id, data.name, data.kind, data.baseUrl, Number(data.enabled), Number(data.externalAuthorized), data.apiKeyEnv, now, now,
      )
      return { ...this.assertProvider(id), models: [] }
    })
  }

  updateProvider(id: string, input: Record<string, unknown>): ProviderWithModels {
    const current = this.assertProvider(id)
    const merged = {
      name: 'name' in input ? input.name : current.name,
      kind: 'kind' in input ? input.kind : current.kind,
      baseUrl: 'baseUrl' in input ? input.baseUrl : current.baseUrl,
      enabled: 'enabled' in input ? input.enabled : current.enabled,
      externalAuthorized: 'externalAuthorized' in input ? input.externalAuthorized : current.externalAuthorized,
      apiKeyEnv: 'apiKeyEnv' in input ? input.apiKeyEnv : current.apiKeyEnv,
    }
    const data = validateProviderInput(merged)
    this.db.prepare(`UPDATE inference_providers SET name=?, kind=?, base_url=?, enabled=?, external_authorized=?, api_key_env=?, updated_at=?
      WHERE id=?`).run(
      data.name, data.kind, data.baseUrl, Number(data.enabled), Number(data.externalAuthorized), data.apiKeyEnv, this.now(), current.id,
    )
    return { ...this.assertProvider(current.id), models: this.modelsFor(current.id) }
  }

  deleteProvider(id: string) {
    this.assertProvider(id)
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM inference_providers WHERE id=?').run(id)
      this.clearDefaultIfMatches((selection) => selection.providerId === id)
    })
  }

  addModel(providerId: string, input: Record<string, unknown>): ModelRecord {
    const provider = this.assertProvider(providerId)
    const data = validateModelInput(input)
    if (this.modelRow(provider.id, data.modelId)) throw new ProviderError('Ese modelo ya existe en el proveedor.', 409)
    const now = this.now()
    this.db.prepare(`INSERT INTO inference_models(provider_id, model_id, display_name, enabled, source, capabilities, parameters, discovered_at, updated_at)
      VALUES (?, ?, ?, ?, 'manual', ?, ?, NULL, ?)`).run(
      provider.id, data.modelId, data.displayName, Number(data.enabled), encodeCapabilities(data.capabilities), encodeParameters(data.parameters), now,
    )
    return mapModel(this.modelRow(provider.id, data.modelId)!)
  }

  updateModel(providerId: string, modelId: string, input: Record<string, unknown>): ModelRecord {
    const { provider, model } = this.assertModel(providerId, modelId)
    if ('modelId' in input && input.modelId !== model.modelId) throw new ProviderError('El identificador del modelo no se puede cambiar.')
    const data = validateModelInput({
      modelId: model.modelId,
      displayName: 'displayName' in input ? input.displayName : model.displayName,
      enabled: 'enabled' in input ? input.enabled : model.enabled,
      capabilities: 'capabilities' in input ? input.capabilities : model.capabilities,
      parameters: 'parameters' in input ? input.parameters : model.parameters,
    })
    this.db.prepare(`UPDATE inference_models SET display_name=?, enabled=?, capabilities=?, parameters=?, updated_at=?
      WHERE provider_id=? AND model_id=?`).run(
      data.displayName, Number(data.enabled), encodeCapabilities(data.capabilities), encodeParameters(data.parameters), this.now(), provider.id, model.modelId,
    )
    return mapModel(this.modelRow(provider.id, model.modelId)!)
  }

  deleteModel(providerId: string, modelId: string) {
    const { provider, model } = this.assertModel(providerId, modelId)
    transaction(this.db, () => {
      this.db.prepare('DELETE FROM inference_models WHERE provider_id=? AND model_id=?').run(provider.id, model.modelId)
      this.clearDefaultIfMatches((selection) => selection.providerId === provider.id && selection.modelId === model.modelId)
    })
  }

  setDefault(value: unknown): ModelSelectionRef | null {
    if (value === null || value === undefined) {
      this.setPreference('default_model', null)
      return null
    }
    const ref = parseSelection(value)
    if (ref.providerId === MANAGED_CHAT_PROVIDER_ID && this.managedChat) {
      if (!this.managedChat.model(ref.modelId)) throw unavailableModel()
    } else {
      const { provider, model } = this.assertModel(ref.providerId, ref.modelId)
      if (!provider.enabled || !model.enabled) throw new ProviderError('Elegí un modelo de un proveedor habilitado.')
    }
    this.setPreference('default_model', JSON.stringify(ref))
    return ref
  }

  upsertDiscovered(providerId: string, discovered: DiscoveredModel[]): number {
    const provider = this.assertProvider(providerId)
    const now = this.now()
    let count = 0
    transaction(this.db, () => {
      for (const entry of discovered) {
        const modelId = validateModelId(entry.modelId)
        const capabilities: ModelCapabilities = {
          ...entry.capabilities,
          contextWindow: entry.capabilities.contextWindow ?? null,
        }
        const existing = this.modelRow(provider.id, modelId)
        if (!existing) {
          this.db.prepare(`INSERT INTO inference_models(provider_id, model_id, display_name, enabled, source, capabilities, parameters, discovered_at, updated_at)
            VALUES (?, ?, ?, 1, 'discovered', ?, '{}', ?, ?)`).run(
            provider.id, modelId, entry.displayName || modelId, encodeCapabilities(capabilities), now, now,
          )
        } else {
          const current = mapModel(existing)
          const mergedCapabilities = current.capabilities.status === 'confirmed' ? current.capabilities : capabilities
          this.db.prepare(`UPDATE inference_models SET display_name=?, capabilities=?, discovered_at=?, updated_at=?
            WHERE provider_id=? AND model_id=?`).run(
            current.source === 'manual' ? current.displayName : (entry.displayName || modelId),
            encodeCapabilities(mergedCapabilities), now, now, provider.id, modelId,
          )
        }
        count++
      }
    })
    return count
  }

  async testConnection(providerId: string): Promise<ProviderTestResult> {
    const provider = this.assertProvider(providerId)
    return await testProvider(provider)
  }

  async discover(providerId: string): Promise<{ discovered: number; models: ModelRecord[] }> {
    const provider = this.assertProvider(providerId)
    const found = await discoverProviderModels(provider)
    const discovered = this.upsertDiscovered(provider.id, found)
    return { discovered, models: this.modelsFor(provider.id) }
  }

  catalog(): ModelCatalog {
    const providers = this.listProviders().filter((provider) => provider.enabled)
    const models: PublicModelInfo[] = []
    for (const provider of providers) {
      for (const model of provider.models) {
        if (!model.enabled) continue
        models.push({ ...snapshot(provider, model), capabilities: model.capabilities })
      }
    }
    models.push(...(this.managedChat?.catalog() ?? []))
    return { models, default: selectionFromPreference(this.getPreference('default_model')) }
  }

  resolveModel(selection?: unknown): ResolvedModel {
    const ref = selection === undefined || selection === null
      ? selectionFromPreference(this.getPreference('default_model'))
      : parseSelection(selection)
    if (!ref) throw new ProviderError('No hay un modelo predeterminado disponible. Configurá un proveedor y un modelo.', 409)
    const registry = this.managedChat
    if (ref.providerId === MANAGED_CHAT_PROVIDER_ID && registry) {
      const model = registry.model(ref.modelId)
      if (!model) throw unavailableModel()
      const { capabilities, ...snapshot } = model
      return { ref, snapshot, managed: { capabilities, acquire: signal => registry.acquire(ref.modelId, signal) } }
    }
    const providerRow = this.providerRow(ref.providerId)
    const modelRow = providerRow ? this.modelRow(ref.providerId, ref.modelId) : undefined
    if (!providerRow || !modelRow) throw unavailableModel()
    const provider = mapProvider(providerRow)
    const model = mapModel(modelRow)
    if (!provider.enabled || !model.enabled) {
      throw new ProviderError('El modelo seleccionado está deshabilitado. Elegí otro modelo o habilitalo.', 409)
    }
    let secret: string | undefined
    try {
      secret = resolveProviderSecret(provider)
    } catch (error) {
      if (error instanceof ProviderError) throw new ProviderError(error.message, 409)
      throw error
    }
    const publicSnapshot = snapshot(provider, model)
    const runtime: RuntimeModel = {
      ...publicSnapshot,
      baseUrl: provider.baseUrl,
      externalAuthorized: provider.externalAuthorized,
      apiKeyEnv: provider.apiKeyEnv,
      hasApiKey: Boolean(secret),
      capabilities: model.capabilities,
      ...(secret ? { apiKey: secret } : {}),
    }
    return { ref, snapshot: publicSnapshot, runtime }
  }
}

function validateEnvModel(value: string | undefined): string | undefined {
  if (!value || !value.trim()) return undefined
  try { return validateModelId(value) } catch { return undefined }
}

// Re-export helpers used by routes and tests without duplicating validation logic.
export {
  ProviderError, validateApiKeyEnv, validateBaseUrl, validateProviderId,
  type CapabilityStatus, type FeatureSupport, type ModelCapabilities, type ModelParameters,
  type ModelRecord, type ModelSelectionRef, type ProviderKind, type ProviderRecord,
  type ProviderWithModels, type PublicModelSnapshot, type RuntimeModel,
}
