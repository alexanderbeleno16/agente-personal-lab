// Manejador HTTP de la aplicación: mismas rutas de siempre, ahora detrás de autenticación.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { auth } from '@modelcontextprotocol/client'

import { COROS_MCP_URL, CorosAuth } from '../src/coros.ts'
import { configuredServers, MAX_BODY, PORT, parseConfig, readConfig, requestAllowed, saveConfig, trustedOrigins } from '../src/agent-config.ts'
import { AuthHttp } from '../src/auth/http.ts'
import type { AuthService } from '../src/auth/service.ts'
import { etagMatches, loadStaticAssets } from './static-assets.ts'
import { McpManager } from '../src/mcp-manager.ts'
import { McpCatalog } from '../src/mcp-catalog.ts'
import { CatalogIcons } from '../src/catalog-icons.ts'
import { ChatError } from '../src/conversations.ts'
import { ProviderError } from '../src/provider-core.ts'
import { publicProviderView } from '../src/providers.ts'
import { catalogCursor, catalogQuery, ModelCatalogError, repoId, repositoryRevision } from '../src/hugging-face-catalog.ts'
import { ModelLibrary, modelLibraryTtl } from '../src/model-library.ts'
import { disabledModelStore, modelStoreResponseError, type ModelStoreApi } from './model-store-api.ts'
import { ChatRuntime } from './chat-runtime.ts'
import { localProvider, type Generate } from './chat-provider.ts'

// Cada página carga un fichero: / el que escribes, /solution el resuelto
const isPage = (value: string) => value === '/' || value === '/solution'
const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', woff2: 'font/woff2', png: 'image/png' }

// La shell y ajustes solo cargan recursos locales y no usan estilos/scripts inline.
export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ')

// Respuesta segura por defecto para APIs, errores y respuestas sin HTML.
const DEFAULT_CSP = "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const BROWSER_MODEL_ORIGINS = [
  'huggingface.co', 'cdn-lfs.huggingface.co', 'cdn-lfs-us-1.huggingface.co', 'cdn-lfs-eu-1.huggingface.co',
  'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co', 'cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co',
].map(host => `https://${host}`).join(' ')
const BROWSER_PAGE_CSP = PAGE_CSP.replace("connect-src 'self'", `worker-src 'self'; connect-src 'self' ${BROWSER_MODEL_ORIGINS}`)
const BROWSER_WORKER_CSP = `${DEFAULT_CSP}; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'`
const EMPTY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'

type Evento = { type: string; [key: string]: unknown }
type Client = { conversation: string | null; owner: string; sessionId: string }

export type AppOptions = {
  authService: AuthService
  spawn?: boolean
  sseCheckIntervalMs?: number
  cleanupIntervalMs?: number
  now?: () => number
  mcpManager?: McpManager
  catalog?: McpCatalog
  catalogPath?: string
  modelLibrary?: ModelLibrary
  modelLibraryPath?: string
  /** An initialized server-owned service, closed with this application. */
  modelStore?: ModelStoreApi
  generate?: Generate
}

class RequestError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const catalogRetrySeconds = 2
const chatId = /^[a-f\d]{32}$|^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

function identifier(value: unknown) {
  if (typeof value !== 'string' || !chatId.test(value)) throw new RequestError(400, 'Identificador no válido.')
  return value
}

function hasCatalogSecret(values: Iterable<string>) {
  const secrets = Object.entries(process.env)
    .flatMap(([key, value]) => /^(?:MODEL_SECRET_|MCP_SECRET_|HF_TOKEN$)/u.test(key) && value ? [value] : [])
  for (const value of values) {
    if (/hf_[A-Za-z0-9]{20,}/u.test(value) || secrets.some(secret => value.includes(secret))) return true
  }
  return false
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type'] !== 'application/json') throw new RequestError(415, 'Expected application/json')
  if (Number(req.headers['content-length']) > MAX_BODY) throw new RequestError(413, 'Request is too large')
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > MAX_BODY) throw new RequestError(413, 'Request is too large')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new RequestError(400, 'Invalid JSON') }
}

function sendEvent(res: ServerResponse, evento: Evento) {
  res.write(`data: ${JSON.stringify(evento)}\n\n`)
}

export function createApp(options: AppOptions) {
  const service = options.authService
  const spawn = options.spawn !== false
  const now = options.now ?? Date.now
  const mcp = options.mcpManager ?? new McpManager()
  let catalogService = options.catalog
  let icons = catalogService ? new CatalogIcons(catalogService) : undefined
  let catalogRetry: ReturnType<typeof setTimeout> | undefined
  const clients = new Map<ServerResponse, Client>()
  const conversations = service.conversations(now)
  const providers = service.providers(now)
  const modelStore = options.modelStore
  if (modelStore?.registry) {
    modelStore.syncChatInventory()
    providers.useManagedChat(modelStore.registry)
  }
  const assets = loadStaticAssets()
  function publish(owner: string, conversation: string, event: Evento) {
    for (const [res, client] of clients) {
      if (client.owner === owner && (client.conversation === conversation || event.type === 'history')) {
        if (!service.isSessionActive(client.sessionId)) {
          clients.delete(res)
          res.end()
        } else if (res.writableLength > 512 * 1024) res.destroy()
        else sendEvent(res, event)
      }
    }
  }
  const chat = new ChatRuntime(conversations, providers, options.generate ?? (spawn ? localProvider(mcp) : undefined), (owner, id, event) => {
    publish(owner, id, event)
    if (event.type === 'ask' || event.type === 'terminal') publish(owner, id, { type: 'history', conversationId: id })
  })

  function openCatalog(path: string) {
    let candidate: McpCatalog | undefined
    try {
      candidate = new McpCatalog(path)
      candidate.startInWorker()
      catalogService = candidate
      icons = new CatalogIcons(candidate)
      if (catalogRetry) console.info('La caché MCP vuelve a estar disponible.')
      catalogRetry = undefined
    } catch (error) {
      void candidate?.close()
      const code = (error as { errcode?: number })?.errcode
      if (typeof code === 'number' && [5, 6].includes(code & 0xff)) {
        if (!catalogRetry) console.warn('La caché MCP está ocupada. Se volverá a intentar en segundo plano.')
        catalogRetry = setTimeout(() => openCatalog(path), catalogRetrySeconds * 1000)
        catalogRetry.unref()
      } else {
        catalogRetry = undefined
        console.warn(`No se pudo abrir la caché MCP: ${error instanceof Error ? error.message : 'error desconocido'}`)
      }
    }
  }

  if (!catalogService && options.catalogPath) openCatalog(options.catalogPath)
  let modelLibrary = options.modelLibrary
  if (!modelLibrary && options.modelLibraryPath) {
    try {
      modelLibrary = new ModelLibrary(options.modelLibraryPath, { ttl: modelLibraryTtl(process.env.HF_CATALOG_TTL_MINUTES) })
      modelLibrary.start()
    } catch {
      console.warn('No se pudo abrir la caché de Hugging Face.')
    }
  }

  // Login de COROS: /login manda al navegador a autorizar y /callback guarda los tokens
  let pending: { state: string; expires: number } | undefined
  async function login(state: string, code?: string) {
    const provider = Object.assign(new CorosAuth(), { state: () => state })
    let destino = '/solution'
    provider.onRedirect = (url) => (destino = url.href)

    await auth(provider, { serverUrl: COROS_MCP_URL, ...(code && { authorizationCode: code }) })
    return destino
  }

  const closeSessionStreams = (sessionId: string) => {
    for (const [res, client] of clients) {
      if (client.sessionId !== sessionId) continue
      clients.delete(res)
      res.end()
    }
  }

  const authHttp = new AuthHttp(service, closeSessionStreams)

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const host = req.headers.host
    if (!requestAllowed(host, req.headers.origin, req.method) || req.headersDistinct.host?.length !== 1) {
      return res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        .end('Host or Origin not allowed for this server')
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) return res.writeHead(400).end()
    const { pathname: path, searchParams } = new URL(req.url, `http://${host}`)
    const method = req.method
    const post = method === 'POST'
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    // `same-origin` evita que los POST de formularios nativos (login/logout) envíen `Origin: null`.
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', DEFAULT_CSP)

    if (await authHttp.handle(req, res, path, method)) return
    const session = authHttp.authorize(req, res, path, method)
    if (!session) return

    if (path === '/api/settings') {
      if (!post) {
        const payload = JSON.stringify({ config: readConfig(), trustedOrigins: trustedOrigins() })
        return res.writeHead(200, { 'content-type': 'application/json' }).end(payload)
      }
      const input = await body(req)
      try {
        const section = input as { section?: string; value?: unknown } | null
        const key = section?.section
        const config = parseConfig(key === 'prompt' || key === 'subagents' || key === 'tools'
          ? { ...readConfig(), [key]: section?.value }
          : input)
        saveConfig(config)
        mcp.configure(config)
      }
      catch (error) { throw new RequestError(400, (error as Error).message) }
      return res.writeHead(204).end()
    }

    if (path === '/api/mcp') {
      const input = post ? await body(req) : null
      mcp.configure(readConfig())
      if (post) {
        const operation = input as { id?: unknown; action?: unknown; revision?: unknown; confirmed?: unknown } | null
        if (typeof operation?.id !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(operation.id) || typeof operation.action !== 'string') {
          throw new RequestError(400, 'Acción MCP no válida.')
        }
        try {
          await mcp.action(operation.id, operation.action, typeof operation.revision === 'string' ? operation.revision : undefined, operation.confirmed === true)
        } catch (error) {
          throw new RequestError(409, (error as Error).message)
        }
      }
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(mcp.status()))
    }

    const json = (payload: unknown, status = 200) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))

    if (path === '/api/model-store') {
      if (!modelStore) return post ? json({ error: 'disabled' }, 503) : json(disabledModelStore)
      const input = post ? await body(req) : undefined
      try {
        if (!post) return json(modelStore.snapshot())
        await modelStore.mutate(input)
        return json({ ok: true })
      } catch (error) {
        const { code, status } = modelStoreResponseError(error)
        return json({ error: code }, status)
      }
    }

    if (path === '/api/models' || path === '/api/providers' || path === '/api/conversations') modelStore?.syncChatInventory()

    if (path === '/api/models' && !post) {
      return json(providers.catalog())
    }

    if (path === '/api/model-library/avatar') {
      if (req.headers['sec-fetch-site'] === 'cross-site') return res.writeHead(403).end()
      const author = searchParams.get('author')
      const avatar = author && !hasCatalogSecret([author]) ? await modelLibrary?.avatar(author) : null
      if (res.destroyed) return
      if (!avatar?.data) return res.writeHead(404).end()
      return res.writeHead(200, { 'content-type': avatar.media, 'cache-control': 'private, max-age=300' }).end(avatar.data)
    }

    if (path === '/api/model-library') {
      if (!modelLibrary) return json({ error: 'La biblioteca de Hugging Face no está disponible en este servidor.' }, 503)
      if (req.headers['sec-fetch-site'] === 'cross-site') return json({ error: 'Origen del catálogo no autorizado.' }, 403)
      const controller = new AbortController()
      const cancel = () => controller.abort()
      res.once('close', cancel)
      try {
        const view = searchParams.get('view') ?? 'search'
        const options = { force: post, signal: controller.signal }
        if (hasCatalogSecret(searchParams.values())) {
          throw new ModelCatalogError('Retirá la credencial antes de buscar en Hugging Face.', 400)
        }
        let result
        switch (view) {
          case 'search': result = await modelLibrary.search(catalogQuery(searchParams), options); break
          case 'model': result = await modelLibrary.model(repoId(searchParams.get('id')), options); break
          case 'files':
            result = await modelLibrary.files(repoId(searchParams.get('id')), repositoryRevision(searchParams.get('revision')), catalogCursor(searchParams), options)
            break
          default: throw new ModelCatalogError('La sección del catálogo no es válida.', 400)
        }
        if (!controller.signal.aborted) return json(result)
      } catch (error) {
        if (controller.signal.aborted) return
        if (!(error instanceof ModelCatalogError)) throw error
        if (error.retryAt) res.setHeader('Retry-After', String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))))
        return json({ error: error.message }, error.status)
      } finally { res.off('close', cancel) }
      return
    }

    if (path === '/api/providers') {
      if (!post) {
        return json({
          providers: providers.publicProviderList(),
          preferences: providers.preferences(),
          catalog: providers.catalog(),
        })
      }
      const input = await body(req) as Record<string, unknown> | null
      if (!input || typeof input.action !== 'string') throw new RequestError(400, 'Acción de proveedor no válida.')
      const action = input.action
      const id = typeof input.id === 'string' ? input.id : undefined
      const requiredId = () => {
        if (!id) throw new RequestError(400, 'Falta el identificador del proveedor.')
        return id
      }
      const providerPayload = (providerId: string, models: import('../src/provider-core.ts').ModelRecord[]) =>
        publicProviderView({ ...providers.getProvider(providerId), models })
      if (action === 'create') {
        const { action: _action, ...data } = input
        return json(publicProviderView(providers.createProvider(data)), 201)
      }
      if (action === 'update') {
        const providerId = requiredId()
        const { action: _action, id: _id, ...data } = input
        return json(publicProviderView(providers.updateProvider(providerId, data)))
      }
      if (action === 'delete') {
        providers.deleteProvider(requiredId())
        return res.writeHead(204).end()
      }
      if (action === 'test') {
        return json(await providers.testConnection(requiredId()))
      }
      if (action === 'discover') {
        const providerId = requiredId()
        const result = await providers.discover(providerId)
        return json({ discovered: result.discovered, provider: providerPayload(providerId, result.models) })
      }
      if (action === 'add-model') {
        const providerId = typeof input.providerId === 'string' ? input.providerId : requiredId()
        const { action: _action, providerId: _providerId, id: _id, ...data } = input
        return json(providers.addModel(providerId, data), 201)
      }
      if (action === 'update-model') {
        const providerId = typeof input.providerId === 'string' ? input.providerId : requiredId()
        const modelId = typeof input.modelId === 'string' ? input.modelId : ''
        if (!modelId) throw new RequestError(400, 'Falta el identificador del modelo.')
        const { action: _action, providerId: _providerId, id: _id, ...data } = input
        return json(providers.updateModel(providerId, modelId, data))
      }
      if (action === 'delete-model') {
        const providerId = typeof input.providerId === 'string' ? input.providerId : requiredId()
        const modelId = typeof input.modelId === 'string' ? input.modelId : ''
        if (!modelId) throw new RequestError(400, 'Falta el identificador del modelo.')
        providers.deleteModel(providerId, modelId)
        return res.writeHead(204).end()
      }
      if (action === 'set-default') {
        const selection = providers.setDefault(Object.hasOwn(input, 'model') ? input.model : null)
        return json({ default: selection, catalog: providers.catalog() })
      }
      throw new RequestError(400, 'Acción de proveedor no válida.')
    }

    if (path === '/api/conversations') {
      const owner = session.user.id
      if (!post) {
        const id = searchParams.get('id')
        if (id) {
          const before = searchParams.get('before')
          const position = before === null ? undefined : Number(before)
          if (position !== undefined && (!Number.isSafeInteger(position) || position < 1)) throw new RequestError(400, 'Página no válida.')
          return json(chat.snapshot(owner, identifier(id), position))
        }
        const cursor = searchParams.get('cursor')
        const [timestamp, lastId] = cursor?.split(':') ?? []
        const updatedAt = Number(timestamp)
        if (cursor && (!Number.isSafeInteger(updatedAt) || updatedAt < 1 || !lastId || cursor !== `${timestamp}:${lastId}`)) {
          throw new RequestError(400, 'Página no válida.')
        }
        return json(conversations.list(owner, searchParams.get('archived') === '1', (searchParams.get('q') ?? '').slice(0, 120),
          cursor ? { updatedAt, id: identifier(lastId) } : undefined))
      }
      const input = await body(req) as Record<string, unknown> | null
      const action = input?.action
      if (action === 'send' || action === 'edit' || action === 'regenerate') {
        const requestId = identifier(input?.requestId)
        const id = action === 'send' && input?.id == null ? undefined : identifier(input?.id)
        const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : ''
        if (action !== 'regenerate' && (!prompt || prompt.length > 8000)) throw new RequestError(400, 'El mensaje no es válido.')
        const selection = Object.hasOwn(input ?? {}, 'model') ? input?.model : undefined
        return json(chat.start(owner, requestId, prompt, id, action === 'send' ? undefined
          : { userId: identifier(input?.userId), regenerate: action === 'regenerate' }, selection), 202)
      }
      const id = identifier(input?.id)
      if (action === 'cancel') {
        await chat.cancel(owner, id, identifier(input?.messageId))
        return res.writeHead(204).end()
      }
      if (action === 'model') {
        if (!Object.hasOwn(input ?? {}, 'model')) throw new RequestError(400, 'Falta el modelo seleccionado.')
        const model = input?.model
        const selection = model === null ? null : providers.resolveModel(model).ref
        const changed = conversations.setModel(owner, id, selection)
        publish(owner, id, { type: 'history', conversationId: id, conversation: changed })
        return res.writeHead(204).end()
      }
      let changed
      if (action === 'delete') {
        await chat.cancel(owner, id)
        conversations.remove(owner, id)
        publish(owner, id, { type: 'deleted', conversationId: id })
      } else if (action === 'archive' || action === 'restore') {
        changed = conversations.change(owner, id, { archived: action === 'archive' })
      } else if (action === 'rename') {
        const title = typeof input?.title === 'string' ? input.title.replace(/\s+/gu, ' ').trim() : ''
        if (!title || title.length > 120) throw new RequestError(400, 'El título debe tener entre 1 y 120 caracteres.')
        changed = conversations.change(owner, id, { title })
      } else throw new RequestError(400, 'Acción de conversación no válida.')
      publish(owner, id, { type: 'history', conversationId: id, conversation: changed })
      return res.writeHead(204).end()
    }

    if (path === '/api/catalog/icon') {
      const name = searchParams.get('name') ?? ''
      const icon = name.length <= 200 ? await icons?.get(name) : undefined
      if (!icon) return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end(EMPTY_ICON)
      return res.writeHead(200, { 'content-type': icon.media, 'cache-control': 'private, max-age=3600' }).end(icon.data)
    }
    if (path === '/api/catalog') {
      const catalog = catalogService
      if (!catalog && catalogRetry) {
        res.setHeader('Retry-After', catalogRetrySeconds)
        throw new RequestError(503, 'La caché MCP está ocupada. Se abrirá cuando se libere.')
      }
      if (!catalog) throw new RequestError(503, 'El catálogo no está disponible.')
      if (post) {
        const input = await body(req) as { action?: unknown; minutes?: unknown; confirmed?: unknown } | null
        try {
          if (input?.action !== 'clear' && catalog.status().phase === 'clearing') throw new Error('Espera a que termine la limpieza.')
          if (input?.action === 'refresh') void catalog.synchronize()
          else if (input?.action === 'rebuild' && !catalog.status().syncing) void catalog.synchronize(true)
          else if (input?.action === 'rebuild') throw new Error('Espera a que termine la sincronización.')
          else if (input?.action === 'interval' && typeof input.minutes === 'number') catalog.interval(input.minutes)
          else if (input?.action === 'clear' && input.confirmed === true) {
            icons?.cancel()
            try { await catalog.clear() }
            finally { icons = new CatalogIcons(catalog) }
          } else throw new Error('Acción de catálogo no válida.')
        } catch (error) { throw new RequestError(409, (error as Error).message) }
        return json(catalog.status())
      }
      const name = searchParams.get('name')
      if (name !== null) {
        const cursor = searchParams.get('cursor') ?? ''
        if (searchParams.has('versions')) {
          if (cursor.length > 1024) throw new RequestError(400, 'Cursor no válido.')
          try { return json(await catalog.versionPage(name, cursor)) }
          catch { throw new RequestError(503, 'No se pudo consultar el historial en el registro oficial.') }
        }
        const entry = name.length <= 200 ? catalog.detail(name) : null
        return entry ? json(entry) : json({ error: 'Integración no disponible en el catálogo.' }, 404)
      }
      if (searchParams.has('status')) return json(catalog.status())
      const page = Math.min(5000, Math.max(1, Math.trunc(Number(searchParams.get('page'))) || 1))
      const order = searchParams.get('order')
      return json({ ...catalog.search(searchParams.get('q') ?? '', searchParams.get('category') ?? '', page,
        order === 'new' || order === 'updated' ? order : ''), status: catalog.status() })
    }

    if (path === '/api/mcp-config') {
      if (!post) return json({ config: readConfig(), trustedOrigins: trustedOrigins() })
      const input = await body(req) as {
        id?: unknown; action?: string; config?: unknown; target?: unknown; tool?: unknown; allowed?: unknown;
        newId?: unknown; enabled?: unknown
      } | null
      if (typeof input?.id !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(input.id)) throw new RequestError(400, 'Identificador MCP no válido.')
      const id = input.id
      const config = readConfig()
      const servers = configuredServers(config)
      const installed = servers.get(id)
      try {
        if (input.action === 'add' || input.action === 'edit') {
          if (input.action === 'add' ? installed : !installed) throw new Error('El estado de la instalación cambió. Actualiza la vista.')
          const newId = input.newId ?? id
          if (typeof newId !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(newId) || (newId !== id && servers.has(newId))) {
            throw new Error('El nuevo identificador no es válido o ya está en uso.')
          }
          delete config.endpoints[id]
          if (config.mcpServers) delete config.mcpServers[id]
          config.mcpServers = { ...config.mcpServers, [newId]: input.config } as typeof config.mcpServers
          if (newId !== id) for (const target of [config, ...config.subagents]) {
            if (!Object.hasOwn(target.tools, id)) continue
            target.tools[newId] = target.tools[id]
            delete target.tools[id]
          }
        } else if (input.action === 'enable' && installed && typeof input.enabled === 'boolean') {
          const { legacy, ...server } = installed
          delete config.endpoints[id]
          config.mcpServers = { ...config.mcpServers, [id]: { ...server, enabled: input.enabled } }
        } else if (input.action === 'remove' && installed) {
          delete config.endpoints[id]
          if (config.mcpServers) delete config.mcpServers[id]
          for (const target of [config, ...config.subagents]) delete target.tools[id]
        } else if (input.action === 'permission' && installed && typeof input.tool === 'string' && typeof input.allowed === 'boolean') {
          const target = input.target === '' ? config : config.subagents.find(agent => agent.name === input.target)
          if (!target) throw new Error('Agente no encontrado.')
          if (input.allowed && !mcp.status()[id]?.tools.some(tool => tool.name === input.tool && tool.inputSchema)) {
            throw new Error('Descubre la herramienta antes de autorizarla.')
          }
          const tools = new Set(target.tools[id] ?? [])
          if (input.allowed) tools.add(input.tool)
          else tools.delete(input.tool)
          if (tools.size) target.tools[id] = [...tools]
          else delete target.tools[id]
        } else throw new Error('Acción no válida para esta instalación.')
        const validated = parseConfig(config)
        saveConfig(validated)
        mcp.configure(validated)
      } catch (error) { throw new RequestError(400, (error as Error).message) }
      return res.writeHead(204).end()
    }

    if (path === '/login' && post) {
      if (host !== `localhost:${PORT}`) throw new RequestError(400, 'Use http://localhost:4321/solution for COROS')
      const state = randomUUID()
      pending = { state, expires: Date.now() + 300_000 }
      return res.writeHead(303, { location: await login(state), 'set-cookie': `coros_state=${state}; Path=/callback; HttpOnly; SameSite=Lax; Max-Age=300` }).end()
    }
    if (path === '/callback' && !post) {
      const code = searchParams.get('code')
      const state = searchParams.get('state')
      if (host !== `localhost:${PORT}` || !code || !pending || pending.expires < Date.now() || state !== pending.state ||
          !req.headers.cookie?.split(/;\s*/).includes(`coros_state=${state}`)) return res.writeHead(400).end()
      pending = undefined
      return res.writeHead(303, { location: await login(state!, code), 'set-cookie': 'coros_state=; Path=/callback; HttpOnly; SameSite=Lax; Max-Age=0' }).end()
    }
    if (path === '/logout' && post) {
      pending = undefined
      rmSync('.coros-auth.json', { force: true })
      return res.writeHead(303, { location: '/solution' }).end()
    }

    // Cached clients must not reset or write a shared chat.
    if (path === '/reset' && post) return res.end()

    if (path === '/events' && !post) {
      if (!isPage(searchParams.get('path') ?? '/')) return res.writeHead(400).end()
      const conversation = searchParams.get('conversation')
      const owner = session.user.id
      const snapshot = conversation ? chat.snapshot(owner, identifier(conversation)) : null
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'private, no-store' })
      res.flushHeaders()
      sendEvent(res, snapshot ? { type: 'snapshot', ...snapshot } : { type: 'reset', coros: false })
      sendEvent(res, { type: 'available', ok: chat.ready })
      clients.set(res, { conversation, owner, sessionId: session.sessionId })
      res.on('close', () => clients.delete(res))
      return
    }

    if (path === '/page' && post) {
      if (!isPage(searchParams.get('path') ?? '/')) return res.writeHead(400).end()
      return res.end()
    }

    if (path === '/ask' && post) {
      const input = await body(req) as { prompt?: unknown } | null
      const prompt = input?.prompt
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000) throw new RequestError(400, 'Invalid prompt')
      throw new RequestError(409, 'Actualizá la interfaz del chat.')
    }

    if (post) return res.writeHead(404).end()

    if (path.startsWith('/assets/')) {
      const asset = assets.get(path)
      if (!asset) return res.writeHead(404).end()
      const headers = {
        'content-type': asset.contentType,
        'cache-control': asset.cacheControl,
        etag: asset.etag,
        vary: 'Cookie',
        ...(path === '/assets/js/browser-engine-worker.js' ? { 'content-security-policy': BROWSER_WORKER_CSP } : {}),
      }
      if (etagMatches(req.headers['if-none-match'], asset.etag)) {
        return res.writeHead(304, headers).end()
      }
      res.writeHead(200, { ...headers, 'content-length': String(asset.content.length) })
      return res.end(asset.content)
    }

    const file = isPage(path) || ['/settings', '/orchestrator', '/agents', '/mcp', '/tools', '/memory', '/models'].includes(path)
      ? 'index.html'
      : /^\/(fonts|img)\/[\w.-]+\.(woff2|png)$/.test(path) ? path.slice(1) : ''
    const url = new URL(file, import.meta.url)
    if (!file || !existsSync(url)) return res.writeHead(404).end()
    const isDocument = file === 'index.html'
    const content = isDocument
      ? readFileSync(url, 'utf8').replace('<!-- workspace-settings -->', () =>
          session.user.role === 'admin' ? readFileSync(new URL('./settings.html', import.meta.url), 'utf8') : '')
      : readFileSync(url)
    res.writeHead(200, {
      'content-type': MIME[file.split('.').pop() ?? ''],
      ...(isDocument ? { 'content-security-policy': path === '/models' || (isPage(path) && searchParams.has('browser'))
        ? BROWSER_PAGE_CSP : PAGE_CSP } : {}),
    })
    res.end(content)
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy()
      const expected = error instanceof RequestError || error instanceof ChatError || error instanceof ProviderError
      res.writeHead(expected ? error.status : 500, {
        'content-type': 'text/plain; charset=utf-8', connection: 'close',
      }).end(expected ? error.message : 'Request failed')
    })
  }

  // Cierra SSE de sesiones expiradas o revocadas y limpia sesiones caducadas periódicamente.
  const sseTimer = setInterval(() => {
    for (const [res, client] of clients) {
      if (service.isSessionActive(client.sessionId)) { res.write(': heartbeat\n\n'); continue }
      clients.delete(res)
      res.end()
    }
  }, options.sseCheckIntervalMs ?? 15_000)
  sseTimer.unref()

  const cleanupTimer = setInterval(() => {
    try { service.cleanupExpired() }
    catch { console.error('Session cleanup failed') }
  }, options.cleanupIntervalMs ?? 300_000)
  cleanupTimer.unref()

  let closing: Promise<void> | undefined
  const close = () => {
    if (closing) return closing
    clearTimeout(catalogRetry)
    clearInterval(sseTimer)
    clearInterval(cleanupTimer)
    for (const res of clients.keys()) res.end()
    clients.clear()
    icons?.cancel()
    modelLibrary?.close()
    closing = Promise.allSettled([chat.close().then(() => mcp.close()), catalogService?.close(), modelStore?.close()]).then(results => {
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected) throw rejected.reason
    })
    return closing
  }

  // Arranque inicial: sin esto el primer GET / no iniciaba el runner hasta /page, /reset o un cambio en src.
  return { listener, handle, close }
}
