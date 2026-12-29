import { setTimeout as delay } from 'node:timers/promises'
import { imageType } from './catalog-icons.ts'
import { readLimitedText } from './provider-core.ts'
import { artifactKind, evaluateCompatibility, type ArtifactReference, type ModelArtifact } from './model-compatibility.ts'

const HUB = 'https://huggingface.co'
const AVATAR_CDN = 'https://cdn-avatars.huggingface.co'
const PAGE_SIZE = 18
const SORTS = ['downloads', 'likes', 'lastModified', 'createdAt'] as const
const FORMATS = ['gguf', 'onnx', 'mlc'] as const
const TASKS = ['text-generation', 'conversational', 'image-text-to-text', 'feature-extraction', 'sentence-similarity'] as const
const ENGINE_FORMAT = { llamacpp: 'gguf', wllama: 'gguf', webllm: 'mlc', transformers: 'onnx', onnxruntime: 'onnx' } as const
const EXPAND = ['author', 'tags', 'library_name', 'pipeline_tag', 'private', 'gated', 'downloads', 'likes', 'createdAt', 'lastModified', 'cardData']
const ID_PART = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}'
const REPO = new RegExp(`^${ID_PART}(?:/${ID_PART})?$`)
const TAG = /^[\w][\w.:/-]{0,119}$/u
const CURSOR = /^[A-Za-z0-9_+/=-]{1,1500}$/u
const REVISION = /^[a-f0-9]{40}$/iu
const FILE_PAGE_SIZE = 32
const MAX_AVATAR_BYTES = 128 * 1024

export class ModelCatalogError extends Error {
  status: number
  retryAt: number | null
  constructor(message: string, status = 502, retryAt: number | null = null) {
    super(message)
    this.status = status
    this.retryAt = retryAt
  }
}

function readValue(params: URLSearchParams, key: string, max = 100) {
  const values = params.getAll(key)
  const value = (values[0] ?? '').trim()
  if (values.length > 1 || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new ModelCatalogError('El filtro del catálogo no es válido.', 400)
  }
  return value
}

function choice<T extends string>(values: readonly T[], value: string): T | '' {
  if (!value) return ''
  if ((values as readonly string[]).includes(value)) return value as T
  throw new ModelCatalogError('El filtro del catálogo no es válido.', 400)
}

export function catalogCursor(params: URLSearchParams) {
  const cursor = readValue(params, 'cursor', 1500)
  if (cursor && !CURSOR.test(cursor)) throw new ModelCatalogError('La página del catálogo no es válida.', 400)
  return cursor
}

export function catalogQuery(params: URLSearchParams) {
  const search = readValue(params, 'q')
  const author = readValue(params, 'author', 96)
  const architecture = readValue(params, 'architecture')
  const family = readValue(params, 'family', 193)
  const license = readValue(params, 'license', 50).toLowerCase()
  const tags = [...new Set(readValue(params, 'tags', 240).split(',').map(tag => tag.trim()).filter(Boolean))].sort()
  const size = readValue(params, 'size', 40).toUpperCase()
  if ((author && !new RegExp(`^${ID_PART}$`).test(author)) ||
      (architecture && !TAG.test(architecture)) || (family && !REPO.test(family)) ||
      (license && !/^[a-z0-9.-]+$/u.test(license)) ||
      tags.length > 4 || tags.some(tag => !TAG.test(tag)) ||
      (size && !/^(?:MIN:[1-9]\d{0,4}[MB](?:,MAX:[1-9]\d{0,4}[MB])?|MAX:[1-9]\d{0,4}[MB])$/u.test(size))) {
    throw new ModelCatalogError('El filtro del catálogo no es válido.', 400)
  }
  const format = choice(FORMATS, readValue(params, 'format'))
  const task = choice(TASKS, readValue(params, 'task'))
  const engine = choice(Object.keys(ENGINE_FORMAT) as (keyof typeof ENGINE_FORMAT)[], readValue(params, 'engine'))
  const sort = choice(SORTS, readValue(params, 'sort')) || 'downloads'
  return { search, author, architecture, family, license, tags, size, format, task, engine, sort, cursor: catalogCursor(params) }
}

type Query = ReturnType<typeof catalogQuery>
export type CatalogFormat = typeof FORMATS[number]
export type CatalogModel = ReturnType<typeof normalizeModel>
export type CatalogModelDetail = ReturnType<typeof normalizeDetail>
export type CatalogFilePage = Pick<ArtifactReference, 'source' | 'repoId' | 'revision'> & {
  files: ModelArtifact[]
  totalBytes: number | null
  complete: boolean
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function text(value: unknown, limit = 200) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : null
}

function labels(value: unknown, max = 64) {
  return Array.isArray(value) ? value.slice(0, max).flatMap(item => text(item) ?? []) : []
}

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function date(value: unknown) {
  const iso = text(value, 32)
  return iso && /^\d{4}-\d\d-\d\dT/u.test(iso) && Number.isFinite(Date.parse(iso)) ? iso : null
}

export function repoId(value: unknown) {
  if (typeof value !== 'string' || !REPO.test(value) || value.includes('..')) {
    throw new ModelCatalogError('El identificador del repositorio no es válido.', 400)
  }
  return value
}

function repoPath(id: string) {
  return repoId(id).split('/').map(encodeURIComponent).join('/')
}

export function repositoryRevision(value: unknown) {
  if (typeof value !== 'string' || !REVISION.test(value)) throw new ModelCatalogError('La revisión del repositorio no es válida.', 400)
  return value.toLowerCase()
}

function normalizeModel(value: unknown) {
  const data = object(value)
  const id = repoId(data.id)
  const tags = labels(data.tags)
  const card = object(data.cardData)
  const library = text(data.library_name)
  const gated = typeof data.gated === 'boolean' || data.gated === 'auto' || data.gated === 'manual' ? data.gated : null
  const visibility = data.private === true ? 'private' : gated ? 'restricted' : data.private === false && gated === false ? 'public' : 'unknown'
  return {
    id,
    name: text(card.model_name) ?? id.split('/').at(-1)!,
    author: text(data.author) ?? (id.includes('/') ? id.split('/')[0] : null),
    description: text(card.description, 1200),
    tags,
    formats: FORMATS.filter(format => tags.includes(format) || library === format),
    pipeline: text(data.pipeline_tag),
    library,
    license: text(card.license) ?? tags.find(tag => tag.startsWith('license:'))?.slice(8) ?? null,
    gated,
    visibility,
    downloads: count(data.downloads),
    likes: count(data.likes),
    createdAt: date(data.createdAt),
    updatedAt: date(data.lastModified),
    url: `${HUB}/${repoPath(id)}`,
  }
}

function normalizeDetail(value: unknown, requested: string) {
  const raw = object(value)
  const model = normalizeModel(raw)
  if (model.id.toLowerCase() !== requested.toLowerCase()) throw new Error('Unexpected repository')
  const config = object(raw.config)
  const gguf = object(raw.gguf)
  const card = object(raw.cardData)
  const baseModels = object(raw.baseModels)
  const baseIds = Array.isArray(baseModels.models) ? baseModels.models.slice(0, 24).map(model => object(model).id) : []
  const family = [...new Set([...baseIds, ...(Array.isArray(card.base_model) ? card.base_model.slice(0, 24) : [card.base_model])]
    .filter((id): id is string => typeof id === 'string' && REPO.test(id) && !id.includes('..')))]
  const architectures = [...new Set([
    ...labels(config.architectures, 10), text(config.model_type), text(gguf.architecture),
  ].filter((value): value is string => value !== null))]
  const safetensors = count(object(raw.safetensors).total)
  const ggufParams = count(gguf.total)
  const contextWindow = count(gguf.context_length)
  const declaredFormats = ggufParams !== null || text(gguf.architecture) ? [...new Set<CatalogFormat>([...model.formats, 'gguf'])] : model.formats
  return {
    ...model,
    formats: declaredFormats,
    revision: typeof raw.sha === 'string' && REVISION.test(raw.sha) ? raw.sha.toLowerCase() : null,
    architectures,
    family,
    parameters: safetensors !== null ? { count: safetensors, source: 'safetensors' }
      : ggufParams !== null ? { count: ggufParams, source: 'gguf' } : null,
    contextWindow,
    contextSource: contextWindow === null ? null : 'gguf',
    documented: {
      pipeline: model.pipeline,
      conversationTag: model.tags.includes('conversational'),
      chatTemplate: typeof gguf.chat_template === 'string' && Boolean(gguf.chat_template.trim()),
    },
    descriptionSource: (model.description ? 'metadata' : null) as 'metadata' | 'readme' | null,
    compatibility: evaluateCompatibility({ declaredFormats, architectures, contextWindow }),
  }
}

function describeFile(raw: unknown): ModelArtifact | null {
  const data = object(raw)
  const path = data.path
  if (typeof path !== 'string' || path.length > 512 || /[\u0000-\u001f\u007f\\]/u.test(path) ||
      path.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw new Error('Invalid file path')
  if (data.type === 'directory') return null
  if (data.type !== 'file') throw new Error('Invalid tree entry')
  const filename = path.split('/').at(-1)!
  const name = filename.toLowerCase()
  const lfs = object(data.lfs)
  const format = name.endsWith('.gguf') ? 'gguf'
    : /\.onnx$/u.test(name) ? 'onnx'
    : /^(?:mlc-chat-config\.json|ndarray-cache\.json|params_shard_\d+\.bin)$/u.test(name) ? 'mlc'
    : name.endsWith('.safetensors') ? 'safetensors' : null
  const kind = artifactKind(path, /^(?:tokenizer(?:[._-]|$)|special_tokens_map\.|vocab\.|merges\.|spiece\.model|sentencepiece[._-])/u.test(name) ? 'tokenizer'
    : /(?:^|[-_])config\.json$/u.test(name) || /(?:^ndarray-cache\.json|\.index\.json)$/u.test(name) ? 'configuration'
    : format || /^(?:pytorch_model.*\.bin|tf_model\.h5|flax_model\.msgpack|[^/]+\.tflite)$/u.test(name) ? 'weights' : 'auxiliary')
  const part = /[-_](\d{1,5})-of-(\d{1,5})(?=\.)/u.exec(name)
  const shard = part && Number(part[1]) > 0 && Number(part[1]) <= Number(part[2])
    ? { part: Number(part[1]), count: Number(part[2]) } : null
  const quantization = kind === 'weights'
    ? /(?:^|[._-])((?:IQ|TQ|Q)[1-8](?:_[0-9]|_K(?:_[SML])?|_[X]?[SML])(?:_[X]?[SML])?|Q[248]F(?:16|32)(?:_[0-9])?|INT[48]|UINT[48]|Q[48]|BF16|FP16|F16|FP32|F32)(?=[._-]|$)/iu.exec(filename)?.[1].toUpperCase() ?? null
    : null
  return {
    path, bytes: count(lfs.size) ?? count(data.size), format, kind, quantization, shard,
    gitOid: typeof data.oid === 'string' && REVISION.test(data.oid) ? data.oid : null,
    lfsSha256: typeof lfs.oid === 'string' && /^[a-f0-9]{64}$/iu.test(lfs.oid) ? lfs.oid : null,
  }
}

function cardSummary(raw: string) {
  return text(raw.replace(/^\uFEFF?---[\t ]*\r?\n[\s\S]*?(?:\r?\n---[\t ]*(?:\r?\n|$)|$)/u, '')
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/gu, '')
    .replace(/!?\[([^\]]*)\]\([^\n)]*\)/gu, '$1')
    .replace(/<[^>\n]*>/gu, '')
    .split(/\r?\n/u).filter(line => !/^\s*(?:#|https?:\/\/|\||\[!|\[\/)/u.test(line))
    .join(' ').replace(/\s+/gu, ' '), 480)
}

function avatarUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 500) return null
  try {
    const url = new URL(value)
    return url.origin === AVATAR_CDN && !url.username && !url.password && !url.search && !url.hash &&
      /^\/v1\/production\/uploads\/(?:[\w-]+\/)?[\w-]+\.(?:png|jpe?g|webp)$/iu.test(url.pathname) ? url.href : null
  } catch { return null }
}

async function avatarBytes(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return null
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, size)
      size += chunk.value.byteLength
      if (size > MAX_AVATAR_BYTES) return null
      chunks.push(Buffer.from(chunk.value))
    }
  } finally { await reader.cancel().catch(() => {}) }
}

function nextCursor(response: Response, target: URL) {
  const header = response.headers.get('link')
  if (!header || header.length > 8192) return null
  const next = /<([^<>]+)>\s*;\s*rel="?next"?(?:\s*[,;]|$)/iu.exec(header)?.[1]
  if (!next) return null
  try {
    const url = new URL(next, target)
    const values = url.searchParams.getAll('cursor')
    return url.origin === HUB && url.pathname === target.pathname && !url.username && !url.password &&
      values.length === 1 && CURSOR.test(values[0]) && values[0] !== target.searchParams.get('cursor') ? values[0] : null
  } catch { return null }
}

function rateReset(headers: Headers, now: number) {
  const retry = headers.get('retry-after')
  const date = retry && (/^\d+$/u.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry))
  const reset = /(?:^|;)\s*t=(\d+)(?:;|$)/u.exec(headers.get('ratelimit') ?? '')
  return Math.min(now + 60 * 60_000, Math.max(now + 1000, date || 0, reset ? now + Number(reset[1]) * 1000 : 0,
    date || reset ? 0 : now + 60_000))
}

export class HuggingFaceCatalogProvider {
  private send: typeof fetch
  private now: () => number
  private rateLimitedUntil = 0

  constructor(send = fetch, now = Date.now) {
    this.send = send
    this.now = now
  }

  private async get(target: URL, signal?: AbortSignal, etag?: string, maxBytes = 768 * 1024): Promise<
    { data: unknown; cursor: string | null; hasNextLink: boolean; etag: string | null; unchanged?: false } | { unchanged: true }> {
    const metadataPath = /^\/api\/(?:models(?:\/|$)|(?:users|organizations)\/[\w.-]+\/overview$)/u
    if (target.origin !== HUB || !metadataPath.test(target.pathname) || target.username || target.password) {
      throw new ModelCatalogError('Destino de catálogo no autorizado.')
    }
    for (let attempt = 0; ; attempt++) {
      if (this.now() < this.rateLimitedUntil) {
        throw new ModelCatalogError('Hugging Face alcanzó su límite de consultas.', 429, this.rateLimitedUntil)
      }
      const timeout = AbortSignal.timeout(5500)
      try {
        const response = await this.send(target.href, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          credentials: 'omit', redirect: 'error',
          headers: { accept: 'application/json', ...(etag ? { 'if-none-match': etag } : {}) },
        })
        if (response.status === 304 && etag) return { unchanged: true }
        if (!response.ok) {
          await response.body?.cancel().catch(() => {})
          if (response.status === 429) {
            this.rateLimitedUntil = rateReset(response.headers, this.now())
            throw new ModelCatalogError('Hugging Face alcanzó su límite de consultas.', 429, this.rateLimitedUntil)
          }
          if ([401, 403, 404].includes(response.status)) {
            throw new ModelCatalogError('Hugging Face no permite consultar estos datos o el repositorio ya no está disponible.', response.status === 404 ? 404 : 403)
          }
          if (response.status < 500) throw new ModelCatalogError('Hugging Face rechazó la consulta.', 502)
          throw new Error('Hub unavailable')
        }
        if (!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '')) {
          await response.body?.cancel().catch(() => {})
          throw new ModelCatalogError('Hugging Face devolvió una respuesta inesperada.')
        }
        let data: unknown
        try { data = JSON.parse(await readLimitedText(response, maxBytes)) }
        catch {
          await response.body?.cancel().catch(() => {})
          if (timeout.aborted || signal?.aborted) throw new Error('Hub request aborted')
          throw new ModelCatalogError('La respuesta de Hugging Face no es válida o excede el límite.')
        }
        const tag = response.headers.get('etag')
        return {
          data,
          cursor: nextCursor(response, target),
          hasNextLink: /;\s*rel="?next\b/iu.test(response.headers.get('link') ?? ''),
          etag: tag && /^(?:W\/)?"[\x21\x23-\x7e]{1,120}"$/u.test(tag) ? tag : null,
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof ModelCatalogError) throw error
        if (attempt === 1) throw new ModelCatalogError(timeout.aborted ? 'Hugging Face tardó demasiado en responder.' : 'No se pudo conectar con Hugging Face.', timeout.aborted ? 504 : 502)
        await delay(250 + Math.random() * 150, undefined, { signal })
      }
    }
  }

  async search(query: Query, signal?: AbortSignal, etag?: string) {
    const url = new URL('/api/models', HUB)
    const params = url.searchParams
    params.set('limit', String(PAGE_SIZE))
    params.set('sort', query.sort)
    params.set('direction', '-1')
    if (query.search) params.set('search', query.search)
    if (query.author) params.set('author', query.author)
    if (query.task && query.task !== 'conversational') params.set('pipeline_tag', query.task)
    if (query.size) params.set('num_parameters', query.size.replace(/MIN|MAX/gu, bound => bound.toLowerCase()))
    if (query.cursor) params.set('cursor', query.cursor)
    const filters = new Set([
      query.format, query.engine && ENGINE_FORMAT[query.engine], query.architecture,
      query.family && `base_model:${query.family}`, query.license && `license:${query.license}`,
      query.task === 'conversational' ? query.task : '', ...query.tags,
    ])
    for (const filter of filters) if (filter) params.append('filter', filter)
    for (const field of EXPAND) params.append('expand', field)
    const result = await this.get(url, signal, etag)
    if (result.unchanged) return result
    if (!Array.isArray(result.data) || result.data.length > PAGE_SIZE) throw new ModelCatalogError('Hugging Face devolvió una página de modelos no válida.')
    try {
      const models = new Map<string, CatalogModel>()
      for (const value of result.data) {
        const model = normalizeModel(value)
        if (!models.has(model.id)) models.set(model.id, model)
      }
      return { ...result, data: [...models.values()] }
    } catch { throw new ModelCatalogError('Hugging Face devolvió un identificador de modelo no válido.') }
  }

  async model(id: string, signal?: AbortSignal, etag?: string) {
    const path = repoPath(id)
    const url = new URL(`/api/models/${path}/revision/HEAD`, HUB)
    for (const field of [...EXPAND, 'sha', 'config', 'gguf', 'safetensors', 'baseModels']) url.searchParams.append('expand', field)
    const result = await this.get(url, signal, etag)
    if (result.unchanged) return result
    let detail
    try { detail = normalizeDetail(result.data, id) }
    catch { throw new ModelCatalogError('Hugging Face devolvió metadatos de modelo no válidos.') }
    if (!detail.description && detail.visibility === 'public' && detail.revision) {
      detail.description = await this.summary(path, detail.revision, signal)
      if (detail.description) detail.descriptionSource = 'readme'
    }
    return { ...result, cursor: null, data: detail }
  }

  private async summary(path: string, revision: string, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(2200)
    try {
      const response = await this.send(`${HUB}/${path}/raw/${revision}/README.md`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        credentials: 'omit', redirect: 'error',
        headers: { accept: 'text/plain', range: 'bytes=0-8191' },
      })
      if (!response.ok || !/^text\/plain(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      try { return cardSummary(await readLimitedText(response, 8192)) }
      finally { await response.body?.cancel().catch(() => {}) }
    } catch {
      signal?.throwIfAborted()
      return null
    }
  }

  async files(id: string, sha: string, cursor: string, signal?: AbortSignal, etag?: string) {
    const path = repoPath(id)
    const revision = repositoryRevision(sha)
    const url = new URL(`/api/models/${path}/tree/${revision}`, HUB)
    url.searchParams.set('recursive', 'true')
    url.searchParams.set('limit', String(FILE_PAGE_SIZE))
    if (cursor) url.searchParams.set('cursor', cursor)
    const result = await this.get(url, signal, etag)
    if (result.unchanged) return result
    let files: ModelArtifact[]
    try {
      if (!Array.isArray(result.data) || result.data.length > FILE_PAGE_SIZE) throw new Error('Invalid tree')
      const entries = result.data.map(describeFile).filter((file): file is ModelArtifact => file !== null)
      files = [...new Map(entries.map(file => [file.path, file])).values()]
    } catch { throw new ModelCatalogError('Hugging Face devolvió una lista de archivos no válida.') }
    const complete = !cursor && !result.hasNextLink
    let totalBytes = complete && files.every(file => file.bytes !== null) ? count(files.reduce((sum, file) => sum + file.bytes!, 0)) : null
    if (!cursor && totalBytes === null) {
      const sizeUrl = new URL(`/api/models/${path}/treesize/${revision}`, HUB)
      const timeout = AbortSignal.timeout(2400)
      try {
        const size = await this.get(sizeUrl, signal ? AbortSignal.any([signal, timeout]) : timeout)
        if (!size.unchanged) totalBytes = count(object(size.data).size)
      } catch { signal?.throwIfAborted() }
    }
    const data: CatalogFilePage = { source: 'hugging-face', repoId: id, revision, files, complete, totalBytes }
    return { ...result, data }
  }

  async avatar(author: string, signal?: AbortSignal) {
    if (!new RegExp(`^${ID_PART}$`).test(author) || author.includes('..')) return null
    const timeout = AbortSignal.timeout(3500)
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      let url = null
      for (const kind of ['organizations', 'users']) {
        const target = new URL(`/api/${kind}/${encodeURIComponent(author)}/overview`, HUB)
        try {
          const profile = await this.get(target, deadline, undefined, 48 * 1024)
          if (!profile.unchanged) url = avatarUrl(object(profile.data).avatarUrl)
          break
        } catch (error) {
          if (!(error instanceof ModelCatalogError) || error.status !== 404) throw error
        }
      }
      if (!url) return null
      const response = await this.send(url, {
        signal: deadline, credentials: 'omit', redirect: 'error',
        headers: { accept: 'image/png, image/jpeg, image/webp' },
      })
      const declared = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
      if (!response.ok || !['image/png', 'image/jpeg', 'image/webp'].includes(declared ?? '') ||
          Number(response.headers.get('content-length')) > MAX_AVATAR_BYTES) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      const data = await avatarBytes(response)
      const media = data && imageType(data)
      return media && media === declared ? { media, data } : null
    } catch { return null }
  }
}
