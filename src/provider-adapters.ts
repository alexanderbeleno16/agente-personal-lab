// Adaptadores de descubrimiento y prueba para llama.cpp, OpenAI-compatible y Ollama.
import {
  defaultCapabilities, llamaManagementBase, openAiBaseUrl, ProviderError, readProviderJson,
  resolveProviderSecret, safeProviderRequest, type DiscoveredModel, type FeatureSupport,
  type ModelCapabilities, type ProviderRecord,
} from './provider-core.ts'

type AdapterProvider = Pick<ProviderRecord, 'kind' | 'baseUrl' | 'externalAuthorized' | 'apiKeyEnv'>
export type ProviderTestResult = { ok: true; detail: string; version?: string }

function authHeaders(provider: AdapterProvider): Record<string, string> {
  const secret = resolveProviderSecret(provider)
  return secret ? { authorization: `Bearer ${secret}` } : {}
}

function statusError(status: number, endpoint: string): ProviderError {
  if (status === 401 || status === 403) return new ProviderError('El proveedor rechazó la credencial configurada.', 502)
  if (status === 404) return new ProviderError(`El proveedor no expone el endpoint esperado (${endpoint}).`, 502)
  if (status === 429) return new ProviderError('El proveedor limitó temporalmente las solicitudes.', 502)
  if (status >= 500) return new ProviderError(`El proveedor respondió con un error interno (${status}).`, 502)
  return new ProviderError(`El proveedor rechazó la solicitud (${status}).`, 502)
}

async function requestJson(
  provider: AdapterProvider,
  url: string,
  init: RequestInit = {},
  timeoutMs = 8_000,
  withinBase = true,
): Promise<{ status: number; body: unknown }> {
  const headers = new Headers(init.headers)
  headers.set('accept', 'application/json')
  for (const [name, value] of Object.entries(authHeaders(provider))) headers.set(name, value)
  const response = await safeProviderRequest(provider, url, { ...init, headers }, { timeoutMs, withinBase })
  if (!response.ok) throw statusError(response.status, new URL(url).pathname)
  const body = await readProviderJson(response)
  return { status: response.status, body }
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10_000_000 ? value : null
}

function declaredTools(value: unknown): FeatureSupport {
  if (!Array.isArray(value)) return 'unknown'
  return value.some((item) => item === 'tools') ? 'supported' : 'unsupported'
}

function declaredVision(value: unknown): FeatureSupport {
  if (!Array.isArray(value)) return 'unknown'
  return value.some((item) => item === 'vision') ? 'supported' : 'unsupported'
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker() {
    while (true) {
      const index = next++
      if (index >= items.length) return
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()))
  return results
}

async function llamaProps(provider: AdapterProvider): Promise<Record<string, unknown> | undefined> {
  try {
    const { body } = await requestJson(provider, `${llamaManagementBase(provider.baseUrl)}/props`, undefined, 4_000, false)
    return asObject(body)
  } catch {
    return undefined
  }
}

async function discoverLlama(provider: AdapterProvider): Promise<DiscoveredModel[]> {
  const base = openAiBaseUrl(provider.kind, provider.baseUrl)
  const { body } = await requestJson(provider, `${base}/models`)
  const payload = asObject(body)
  if (!payload || !Array.isArray(payload.data)) throw new ProviderError('El servidor llama.cpp devolvió una lista de modelos no válida.', 502)
  const props = payload.data.length === 1 ? await llamaProps(provider) : undefined
  const propsContext = positiveInteger(asObject(props?.default_generation_settings)?.n_ctx)
  const models: DiscoveredModel[] = []
  for (const raw of payload.data) {
    const item = asObject(raw)
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
    const modelId = item.id.trim()
    const meta = asObject(item.meta)
    const general = asObject(meta?.general)
    const architecture = asObject(item.architecture)
    const context = positiveInteger(meta?.n_ctx_train) ?? positiveInteger(meta?.n_ctx) ??
      (payload.data.length === 1 ? propsContext : null)
    let tools: FeatureSupport = 'unknown'
    let vision: FeatureSupport = 'unknown'
    let declared = false
    if (architecture && Array.isArray(architecture.input_modalities)) {
      declared = true
      vision = architecture.input_modalities.includes('image') ? 'supported' : 'unsupported'
    }
    const capabilities: ModelCapabilities = {
      status: declared || context !== null ? 'declared' : 'unknown',
      tools,
      vision,
      contextWindow: context,
    }
    const displayName = typeof general?.name === 'string' && general.name.trim() ? general.name.trim().slice(0, 120) : modelId
    models.push({ modelId, displayName, capabilities })
  }
  return models
}

async function testLlama(provider: AdapterProvider): Promise<ProviderTestResult> {
  const base = openAiBaseUrl(provider.kind, provider.baseUrl)
  const root = llamaManagementBase(provider.baseUrl)
  let loading = false
  try {
    const response = await safeProviderRequest(provider, `${root}/health`, { headers: authHeaders(provider) }, { timeoutMs: 5_000, withinBase: false })
    if (response.status === 503) loading = true
    else if (!response.ok && response.status !== 404) throw statusError(response.status, '/health')
  } catch (error) {
    if (error instanceof ProviderError && error.status === 403) throw error
  }
  if (loading) throw new ProviderError('El servidor llama.cpp está cargando el modelo.', 503)
  const { body } = await requestJson(provider, `${base}/models`)
  const payload = asObject(body)
  if (!payload || !Array.isArray(payload.data)) throw new ProviderError('El servidor llama.cpp devolvió una lista de modelos no válida.', 502)
  const props = await llamaProps(provider)
  const build = typeof props?.build_info === 'string' ? props.build_info.trim().slice(0, 120) : undefined
  const total = payload.data.length
  return {
    ok: true,
    detail: `llama.cpp listo · ${total} modelo${total === 1 ? '' : 's'}${build ? ` · ${build}` : ''}`,
    ...(build ? { version: build } : {}),
  }
}

async function discoverOpenAiCompatible(provider: AdapterProvider): Promise<DiscoveredModel[]> {
  const { body } = await requestJson(provider, `${provider.baseUrl}/models`)
  const payload = asObject(body)
  if (!payload || !Array.isArray(payload.data)) throw new ProviderError('El proveedor devolvió una lista de modelos no válida.', 502)
  const models: DiscoveredModel[] = []
  for (const raw of payload.data) {
    const item = asObject(raw)
    if (!item || typeof item.id !== 'string' || !item.id.trim()) continue
    const modelId = item.id.trim()
    const context = positiveInteger(item.context_length) ?? positiveInteger(item.context_window)
    const displayName = typeof item.display_name === 'string' && item.display_name.trim()
      ? item.display_name.trim().slice(0, 120) : modelId
    models.push({
      modelId,
      displayName,
      capabilities: {
        status: context !== null ? 'declared' : 'unknown',
        tools: 'unknown',
        vision: 'unknown',
        contextWindow: context,
      },
    })
  }
  return models
}

async function testOpenAiCompatible(provider: AdapterProvider): Promise<ProviderTestResult> {
  const { body } = await requestJson(provider, `${provider.baseUrl}/models`)
  const payload = asObject(body)
  if (!payload || !Array.isArray(payload.data)) throw new ProviderError('El proveedor devolvió una lista de modelos no válida.', 502)
  const total = payload.data.length
  return { ok: true, detail: `Conexión compatible con OpenAI correcta · ${total} modelo${total === 1 ? '' : 's'}` }
}

async function discoverOllama(provider: AdapterProvider): Promise<DiscoveredModel[]> {
  const { body } = await requestJson(provider, `${provider.baseUrl}/api/tags`)
  const payload = asObject(body)
  if (!payload || !Array.isArray(payload.models)) throw new ProviderError('Ollama devolvió una lista de modelos no válida.', 502)
  const entries: Array<{ modelId: string; displayName: string }> = []
  const seen = new Set<string>()
  for (const raw of payload.models) {
    const item = asObject(raw)
    if (!item) continue
    const name = typeof item.name === 'string' ? item.name.trim() : typeof item.model === 'string' ? item.model.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    const details = asObject(item.details)
    const displayName = typeof item.name === 'string' && item.name.trim()
      ? item.name.trim().slice(0, 120)
      : typeof details?.family === 'string' && details.family.trim() ? `${name} (${details.family.trim()})`.slice(0, 120) : name
    entries.push({ modelId: name, displayName })
  }
  return await mapLimit(entries, 4, async (entry) => {
    let capabilities = defaultCapabilities()
    try {
      const { body: showBody } = await requestJson(provider, `${provider.baseUrl}/api/show`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: entry.modelId }),
      }, 6_000)
      const show = asObject(showBody)
      if (show) {
        const info = asObject(show.model_info)
        let contextWindow: number | null = null
        if (info) {
          for (const [key, value] of Object.entries(info)) {
            if ((key === 'context_length' || key.endsWith('.context_length')) && positiveInteger(value) !== null) {
              const candidate = value as number
              contextWindow = contextWindow === null ? candidate : Math.max(contextWindow, candidate)
            }
          }
        }
        const rawCapabilities = Array.isArray(show.capabilities) ? show.capabilities : undefined
        const tools = declaredTools(rawCapabilities)
        const vision = declaredVision(rawCapabilities)
        const declared = rawCapabilities !== undefined || contextWindow !== null
        capabilities = {
          status: declared ? 'declared' : 'unknown',
          tools,
          vision,
          contextWindow,
        }
      }
    } catch {
      // `/api/show` is optional per model; discovery still returns the model with unknown capabilities.
    }
    return { modelId: entry.modelId, displayName: entry.displayName, capabilities }
  })
}

async function testOllama(provider: AdapterProvider): Promise<ProviderTestResult> {
  const { body } = await requestJson(provider, `${provider.baseUrl}/api/version`)
  const payload = asObject(body)
  const version = typeof payload?.version === 'string' ? payload.version.trim().slice(0, 80) : undefined
  const { body: tagsBody } = await requestJson(provider, `${provider.baseUrl}/api/tags`)
  const tags = asObject(tagsBody)
  const total = Array.isArray(tags?.models) ? tags.models.length : 0
  return {
    ok: true,
    detail: `Ollama${version ? ` ${version}` : ''} listo · ${total} modelo${total === 1 ? '' : 's'}`,
    ...(version ? { version } : {}),
  }
}

export async function testProvider(provider: AdapterProvider): Promise<ProviderTestResult> {
  if (provider.kind === 'llamacpp') return await testLlama(provider)
  if (provider.kind === 'ollama') return await testOllama(provider)
  return await testOpenAiCompatible(provider)
}

export async function discoverProviderModels(provider: AdapterProvider): Promise<DiscoveredModel[]> {
  if (provider.kind === 'llamacpp') return await discoverLlama(provider)
  if (provider.kind === 'ollama') return await discoverOllama(provider)
  return await discoverOpenAiCompatible(provider)
}
