// Contratos, validación y transporte seguro compartido por proveedores y adaptadores.
import { lookup as dnsLookup } from 'node:dns/promises'

export const PROVIDER_KINDS = ['llamacpp', 'openai-compatible', 'ollama'] as const
export type ProviderKind = (typeof PROVIDER_KINDS)[number]
export type CapabilityStatus = 'unknown' | 'declared' | 'confirmed'
export type FeatureSupport = 'unknown' | 'supported' | 'unsupported'

export type ModelCapabilities = {
  status: CapabilityStatus
  tools: FeatureSupport
  vision: FeatureSupport
  contextWindow: number | null
}

export type ModelParameters = {
  temperature?: number
  maxTokens?: number
  topP?: number
}

export type ProviderRecord = {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  enabled: boolean
  externalAuthorized: boolean
  apiKeyEnv: string | null
  createdAt: number
  updatedAt: number
  metadata: Record<string, unknown>
}

export type ModelRecord = {
  providerId: string
  modelId: string
  displayName: string
  enabled: boolean
  source: 'manual' | 'discovered'
  capabilities: ModelCapabilities
  parameters: ModelParameters
  discoveredAt: number | null
  updatedAt: number
}

export type ProviderWithModels = ProviderRecord & { models: ModelRecord[] }
export type ModelSelectionRef = { providerId: string; modelId: string }
export type PublicModelSnapshot = {
  providerId: string
  modelId: string
  providerName: string
  providerKind: ProviderKind
  modelDisplayName: string
  parameters: ModelParameters
}
export type RuntimeModel = PublicModelSnapshot & {
  baseUrl: string
  externalAuthorized: boolean
  apiKeyEnv: string | null
  hasApiKey: boolean
  capabilities: ModelCapabilities
  /** Only present inside the server process and the controlled runner environment. */
  apiKey?: string
}
export type DiscoveredModel = {
  modelId: string
  displayName: string
  capabilities: ModelCapabilities
}

export class ProviderError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export const MODEL_SECRET_PATTERN = /^MODEL_SECRET_[A-Z0-9_]{1,48}$/
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

export function defaultCapabilities(): ModelCapabilities {
  return { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null }
}

export function validateProviderId(value: unknown): string {
  if (typeof value !== 'string' || !PROVIDER_ID_PATTERN.test(value)) {
    throw new ProviderError('El identificador del proveedor no es válido.')
  }
  return value
}

export function validateModelId(value: unknown): string {
  if (typeof value !== 'string') throw new ProviderError('El identificador del modelo no es válido.')
  const modelId = value.trim()
  if (!modelId || modelId.length > 200 || /[\u0000-\u001f\u007f]/u.test(modelId)) {
    throw new ProviderError('El identificador del modelo no es válido.')
  }
  return modelId
}

function validateName(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new ProviderError(`${label} no es válido.`)
  const name = value.replace(/\s+/gu, ' ').trim()
  if (!name || name.length > max || /[\u0000-\u001f\u007f]/u.test(name)) throw new ProviderError(`${label} no es válido.`)
  return name
}

function validateBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new ProviderError(`${label} debe ser verdadero o falso.`)
  return value
}

export function validateApiKeyEnv(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw new ProviderError('La referencia de credencial no es válida.')
  const name = value.trim()
  if (!name) return null
  if (!MODEL_SECRET_PATTERN.test(name)) {
    throw new ProviderError('Usá una variable de entorno con el prefijo MODEL_SECRET_ (por ejemplo MODEL_SECRET_OPENAI).')
  }
  return name
}

export function slugifyProvider(name: string): string {
  const base = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24)
  return /^[a-z]/.test(base) ? base : `provider-${base || 'local'}`.replace(/-+$/g, '').slice(0, 32)
}

export function validateBaseUrl(kind: ProviderKind, value: unknown): string {
  if (typeof value !== 'string') throw new ProviderError('La URL del proveedor no es válida.')
  const raw = value.trim()
  if (!raw || raw.length > 500 || /\s/u.test(raw)) throw new ProviderError('La URL del proveedor no es válida.')
  let url: URL
  try { url = new URL(raw) } catch { throw new ProviderError('La URL del proveedor no es válida.') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ProviderError('La URL debe usar http o https.')
  if (url.username || url.password) throw new ProviderError('La URL no puede incluir credenciales.')
  if (url.search || url.hash) throw new ProviderError('La URL base no puede incluir consulta ni fragmento.')
  if (!url.hostname) throw new ProviderError('La URL del proveedor no es válida.')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const literal = classifyAddress(host)
  if (literal === 'blocked') throw new ProviderError('La URL apunta a una dirección de red bloqueada.')

  let path = url.pathname.replace(/\/+$/g, '')
  if (patternSegment(path)) throw new ProviderError('La ruta de la URL del proveedor no es válida.')
  if (kind === 'ollama' && path.endsWith('/v1')) path = path.slice(0, -3)
  if (kind === 'llamacpp' && (!path || path === '')) path = '/v1'
  const serializedPath = path === '' ? '' : path
  return `${url.origin}${serializedPath}`
}

function patternSegment(path: string) {
  let decoded: string
  try { decoded = decodeURIComponent(path) } catch { return true }
  return decoded.includes('\\') || decoded.split('/').some((segment) => segment === '..' || segment === '.')
}

export function validateProviderInput(input: {
  name?: unknown; kind?: unknown; baseUrl?: unknown; enabled?: unknown;
  externalAuthorized?: unknown; apiKeyEnv?: unknown
}) {
  if (typeof input.kind !== 'string' || !PROVIDER_KINDS.includes(input.kind as ProviderKind)) {
    throw new ProviderError('El tipo de proveedor no es válido.')
  }
  const kind = input.kind as ProviderKind
  return {
    name: validateName(input.name, 'El nombre del proveedor', 80),
    kind,
    baseUrl: validateBaseUrl(kind, input.baseUrl),
    enabled: validateBoolean(input.enabled, 'El estado habilitado'),
    externalAuthorized: validateBoolean(input.externalAuthorized, 'La autorización externa'),
    apiKeyEnv: validateApiKeyEnv(input.apiKeyEnv),
  }
}

export function normalizeParameters(value: unknown): ModelParameters {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('Los parámetros del modelo no son válidos.')
  const raw = value as Record<string, unknown>
  const allowed = new Set(['temperature', 'maxTokens', 'topP'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new ProviderError('Los parámetros del modelo contienen un campo desconocido.')
  const result: ModelParameters = {}
  if (raw.temperature !== undefined && raw.temperature !== null && raw.temperature !== '') {
    const n = typeof raw.temperature === 'number' ? raw.temperature : Number(raw.temperature)
    if (!Number.isFinite(n) || n < 0 || n > 2) throw new ProviderError('La temperatura debe estar entre 0 y 2.')
    result.temperature = n
  }
  if (raw.topP !== undefined && raw.topP !== null && raw.topP !== '') {
    const n = typeof raw.topP === 'number' ? raw.topP : Number(raw.topP)
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new ProviderError('topP debe estar entre 0 y 1.')
    result.topP = n
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null && raw.maxTokens !== '') {
    const n = typeof raw.maxTokens === 'number' ? raw.maxTokens : Number(raw.maxTokens)
    if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw new ProviderError('El máximo de tokens debe ser un entero positivo.')
    result.maxTokens = n
  }
  return result
}

export function normalizeCapabilities(value: unknown): ModelCapabilities {
  if (value === undefined || value === null) return defaultCapabilities()
  if (typeof value !== 'object' || Array.isArray(value)) throw new ProviderError('Las capacidades del modelo no son válidas.')
  const raw = value as Record<string, unknown>
  const status = raw.status ?? 'unknown'
  if (status !== 'unknown' && status !== 'declared' && status !== 'confirmed') {
    throw new ProviderError('El estado de capacidades no es válido.')
  }
  if (status === 'unknown') return defaultCapabilities()
  const tools = raw.tools ?? 'unknown'
  const vision = raw.vision ?? 'unknown'
  for (const feature of [tools, vision]) {
    if (feature !== 'unknown' && feature !== 'supported' && feature !== 'unsupported') {
      throw new ProviderError('La compatibilidad de capacidades no es válida.')
    }
  }
  let contextWindow: number | null = null
  if (raw.contextWindow !== undefined && raw.contextWindow !== null && raw.contextWindow !== '') {
    const n = typeof raw.contextWindow === 'number' ? raw.contextWindow : Number(raw.contextWindow)
    if (!Number.isInteger(n) || n < 1 || n > 10_000_000) throw new ProviderError('La ventana de contexto debe ser un entero positivo.')
    contextWindow = n
  }
  return {
    status,
    tools: tools as FeatureSupport,
    vision: vision as FeatureSupport,
    contextWindow,
  }
}

export function validateModelInput(input: {
  modelId?: unknown; displayName?: unknown; enabled?: unknown;
  capabilities?: unknown; parameters?: unknown
}) {
  const modelId = validateModelId(input.modelId)
  const displayName = input.displayName === undefined || input.displayName === null || input.displayName === ''
    ? modelId
    : validateName(input.displayName, 'El nombre visible del modelo', 120)
  return {
    modelId,
    displayName,
    enabled: input.enabled === undefined ? true : validateBoolean(input.enabled, 'El estado habilitado'),
    capabilities: normalizeCapabilities(input.capabilities),
    parameters: normalizeParameters(input.parameters),
  }
}

export function resolveProviderSecret(provider: Pick<ProviderRecord, 'apiKeyEnv'>): string | undefined {
  if (!provider.apiKeyEnv) return undefined
  const value = process.env[provider.apiKeyEnv]
  if (!value) throw new ProviderError(`La variable de entorno ${provider.apiKeyEnv} no está configurada.`)
  return value
}

export function openAiBaseUrl(kind: ProviderKind, baseUrl: string): string {
  if (kind === 'ollama') return baseUrl.endsWith('/v1') ? baseUrl : `${baseUrl}/v1`
  return baseUrl
}

export function llamaManagementBase(baseUrl: string): string {
  return baseUrl.endsWith('/v1') ? baseUrl.slice(0, -3) : baseUrl
}

type LookupAddress = { address: string; family: number }
type LookupFn = (hostname: string, options: { all: true; verbatim: true }) => Promise<LookupAddress[]>
const defaultLookup: LookupFn = async (hostname, options) => await dnsLookup(hostname, options) as LookupAddress[]

export type AddressClass = 'loopback' | 'private' | 'public' | 'blocked'

function parseIPv4(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null
  const numbers = parts.map(Number)
  return numbers.every((part) => part >= 0 && part <= 255) ? numbers : null
}

function classifyIPv4(parts: number[]): AddressClass {
  const [a, b, c, d] = parts
  if (a === 0) return 'blocked'
  if (a === 100 && b === 100 && c === 100 && d === 200) return 'blocked'
  if (a === 10) return 'private'
  if (a === 100 && b >= 64 && b <= 127) return 'private'
  if (a === 127) return 'loopback'
  if (a === 169 && b === 254) return 'blocked'
  if (a === 172 && b >= 16 && b <= 31) return 'private'
  if (a === 192 && b === 168) return 'private'
  if ((a === 192 && b === 0 && (c === 0 || c === 2)) || (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) || (a === 198 && (b === 18 || b === 19)) ||
    a >= 224) return 'blocked'
  return 'public'
}

export function classifyAddress(value: string): AddressClass {
  let address = value.trim().replace(/^\[|\]$/g, '').replace(/%.+$/u, '').toLowerCase()
  const v4 = parseIPv4(address)
  if (v4) return classifyIPv4(v4)
  if (!address.includes(':')) return 'blocked'
  try {
    const canonical = new URL(`http://[${address}]/`).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (canonical && canonical.includes(':')) address = canonical
    else return 'blocked'
  } catch { return 'blocked' }
  if (address === '::1') return 'loopback'
  if (address === 'fd00:ec2::254') return 'blocked'
  if (address === '::') return 'blocked'
  if (address.startsWith('::ffff:')) {
    const rest = address.slice(7)
    if (parseIPv4(rest)) return classifyIPv4(parseIPv4(rest)!)
    const groups = rest.split(':')
    if (groups.length === 2 && groups.every((part) => /^[0-9a-f]{1,4}$/.test(part))) {
      const high = parseInt(groups[0], 16)
      const low = parseInt(groups[1], 16)
      return classifyIPv4([(high >> 8) & 255, high & 255, (low >> 8) & 255, low & 255])
    }
    return 'blocked'
  }
  const first = parseInt(address.split(':')[0] || '0', 16)
  if (!Number.isFinite(first)) return 'blocked'
  if ((first & 0xffc0) === 0xfe80) return 'blocked'
  if ((first & 0xffc0) === 0xfec0) return 'blocked'
  if ((first & 0xfe00) === 0xfc00) return 'private'
  if ((first & 0xff00) === 0xff00) return 'blocked'
  if (address.startsWith('2001:db8:')) return 'blocked'
  return 'public'
}

function isIpLiteral(host: string) {
  return parseIPv4(host) !== null || host.includes(':')
}

export async function assertUrlNetworkAllowed(
  value: string,
  externalAuthorized: boolean,
  options: { lookup?: LookupFn } = {},
): Promise<void> {
  const url = new URL(value)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ProviderError('La URL debe usar http o https.')
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (!host) throw new ProviderError('La URL del proveedor no es válida.')
  let classes: AddressClass[]
  if (host === 'localhost' || host.endsWith('.localhost')) {
    classes = ['loopback']
  } else if (isIpLiteral(host)) {
    classes = [classifyAddress(host)]
  } else {
    let addresses: LookupAddress[]
    try {
      addresses = await (options.lookup ?? defaultLookup)(host, { all: true, verbatim: true })
    } catch {
      throw new ProviderError('No se pudo resolver el host del proveedor.', 502)
    }
    if (!addresses.length) throw new ProviderError('El host del proveedor no resolvió a ninguna dirección.', 502)
    classes = addresses.map((entry) => classifyAddress(entry.address))
  }
  if (classes.includes('blocked')) throw new ProviderError('La URL apunta a una dirección de red bloqueada.', 403)
  const hasPublic = classes.includes('public')
  const hasLocal = classes.some((entry) => entry === 'loopback' || entry === 'private')
  if (hasPublic && hasLocal) {
    throw new ProviderError('El host del proveedor resolvió a direcciones locales y externas a la vez.', 403)
  }
  if (hasPublic && !externalAuthorized) {
    throw new ProviderError('Este proveedor apunta a una dirección externa. Activá la autorización explícita para usarlo.', 403)
  }
}

function withinBasePath(base: URL, target: URL) {
  const basePath = base.pathname.replace(/\/+$/g, '')
  if (!basePath) return true
  return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`)
}

export async function safeProviderRequest(
  provider: Pick<ProviderRecord, 'baseUrl' | 'externalAuthorized'>,
  url: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; withinBase?: boolean; lookup?: LookupFn; fetch?: typeof fetch } = {},
): Promise<Response> {
  let base: URL
  let target: URL
  try {
    base = new URL(provider.baseUrl)
    target = new URL(url)
  } catch {
    throw new ProviderError('La URL del proveedor no es válida.')
  }
  if (target.origin !== base.origin) throw new ProviderError('Destino de proveedor no permitido.')
  if (options.withinBase !== false && !withinBasePath(base, target)) {
    throw new ProviderError('Destino de proveedor no permitido.')
  }
  await assertUrlNetworkAllowed(target.href, provider.externalAuthorized, { lookup: options.lookup })
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 15_000)
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
  const send = options.fetch ?? fetch
  try {
    return await send(target.href, { ...init, signal, redirect: 'error', credentials: 'omit' })
  } catch (error) {
    if (error instanceof ProviderError) throw error
    if (timeoutSignal.aborted) throw new ProviderError('El proveedor no respondió dentro del tiempo límite.', 504)
    if (init.signal?.aborted) throw error
    throw new ProviderError('No se pudo conectar con el proveedor.', 502)
  }
}

export async function readLimitedText(response: Response, maxBytes = 2 * 1024 * 1024): Promise<string> {
  const type = response.headers.get('content-type') ?? ''
  if (type && !/json|text\/plain/iu.test(type)) throw new ProviderError('El proveedor devolvió una respuesta inesperada.', 502)
  const length = Number(response.headers.get('content-length'))
  if (Number.isFinite(length) && length > maxBytes) throw new ProviderError('La respuesta del proveedor es demasiado grande.', 502)
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new ProviderError('La respuesta del proveedor es demasiado grande.', 502)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

export async function readProviderJson(response: Response): Promise<unknown> {
  const text = await readLimitedText(response)
  try { return JSON.parse(text) as unknown }
  catch { throw new ProviderError('El proveedor devolvió JSON no válido.', 502) }
}

export function createProviderModelFetch(
  model: RuntimeModel,
  fetchImpl: typeof fetch = fetch,
  options: { timeoutMs?: number; lookup?: LookupFn } = {},
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const request = input instanceof Request ? input : undefined
    const headers = new Headers(init?.headers ?? request?.headers)
    headers.delete('cookie')
    headers.delete('proxy-authorization')
    // The OpenAI SDK requires an apiKey value; never forward the internal placeholder.
    if (model.apiKey) headers.set('authorization', `Bearer ${model.apiKey}`)
    else headers.delete('authorization')
    return await safeProviderRequest(
      { baseUrl: openAiBaseUrl(model.providerKind, model.baseUrl), externalAuthorized: model.externalAuthorized },
      url,
      { ...init, headers },
      { timeoutMs: options.timeoutMs ?? 240_000, withinBase: true, lookup: options.lookup, fetch: fetchImpl },
    )
  }
}
