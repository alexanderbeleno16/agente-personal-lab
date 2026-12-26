// Manejador HTTP de la aplicación: mismas rutas de siempre, ahora detrás de autenticación.
import { fork, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { auth } from '@modelcontextprotocol/client'

import { COROS_MCP_URL, CorosAuth } from '../src/coros.ts'
import { MAX_BODY, PORT, parseConfig, readConfig, requestAllowed, saveConfig, trustedOrigins } from '../src/agent-config.ts'
import { AuthHttp } from '../src/auth/http.ts'
import type { AuthService } from '../src/auth/service.ts'
import { etagMatches, loadStaticAssets } from './static-assets.ts'

// Cada página carga un fichero: / el que escribes, /solution el resuelto
const AGENTS = { '/': 'src/agent.ts', '/solution': 'src/agent.solution.ts' }
const isPage = (value: string): value is keyof typeof AGENTS => Object.hasOwn(AGENTS, value)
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

type Evento = { type: string; [key: string]: unknown }
type Client = { target: string; sessionId: string }

export type AppOptions = {
  authService: AuthService
  spawn?: boolean
  sseCheckIntervalMs?: number
  cleanupIntervalMs?: number
  watchSources?: boolean
  now?: () => number
}

class RequestError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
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
  const clients = new Map<ServerResponse, Client>()
  let page: keyof typeof AGENTS = '/'
  let log: Evento[] = []
  let child: ChildProcess | undefined
  let ready = false
  let busy = false
  let watcher: FSWatcher | undefined
  let watchTimer: NodeJS.Timeout | undefined
  let closed = false

  const emit = (evento: Evento) => {
    log.push(evento)
    for (const [res, client] of clients) if (client.target === page) sendEvent(res, evento)
  }

  const conectado = () => page === '/solution' && Boolean(new CorosAuth().tokens())

  // Arranca el proceso con los agentes. Cada reinicio es una conversación nueva.
  function run() {
    child?.kill()
    child = undefined
    ready = busy = false
    log = []
    emit({ type: 'reset', coros: conectado() })
    if (!spawn) return

    if (!existsSync(AGENTS[page])) return emit({ type: 'ready', ok: false, steps: {} })

    const proc = fork('ui/runner.ts', [AGENTS[page]], {
      execArgv: [],
      stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
    })
    child = proc

    proc.on('message', (evento: Evento) => {
      if (child !== proc) return
      if (evento.type === 'ready') ready = evento.ok === true
      if (evento.type === 'done' || evento.type === 'error') busy = false
      emit(evento)
    })
    proc.on('exit', () => {
      if (child !== proc) return
      ready = busy = false
      emit({ type: 'ready', ok: false, steps: {} })
    })
    proc.on('error', () => { if (child === proc) emit({ type: 'crash', text: 'Could not start the agent.' }) })
    proc.stderr?.setEncoding('utf8').on('data', (text: string) => child === proc && emit({ type: 'crash', text }))
  }

  if (spawn && options.watchSources !== false) {
    watcher = watch('src', { recursive: true }, () => {
      clearTimeout(watchTimer)
      watchTimer = setTimeout(run, 200)
    })
  }

  // Login de COROS: /login manda al navegador a autorizar y /callback guarda los tokens
  let pending: { state: string; expires: number } | undefined
  async function login(state: string, code?: string) {
    const provider = Object.assign(new CorosAuth(), { state: () => state })
    let destino = '/solution'
    provider.onRedirect = (url) => (destino = url.href)

    await auth(provider, { serverUrl: COROS_MCP_URL, ...(code && { authorizationCode: code }) })
    if (destino === '/solution' && page === '/solution') run()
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
  const assets = loadStaticAssets()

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
      try { saveConfig(parseConfig(input)) }
      catch (error) { throw new RequestError(400, (error as Error).message) }
      if (page === '/') run()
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
      if (page === '/solution') run()
      return res.writeHead(303, { location: '/solution' }).end()
    }

    if (path === '/reset' && post) {
      run()
      return res.end()
    }

    if (path === '/events' && !post) {
      const target = searchParams.get('path') ?? '/'
      if (!isPage(target)) return res.writeHead(400).end()
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.flushHeaders()
      if (target === page) for (const evento of log) sendEvent(res, evento)
      clients.set(res, { target, sessionId: session.sessionId })
      res.on('close', () => clients.delete(res))
      return
    }

    // La página avisa de qué fichero quiere; solo reiniciamos si cambia
    if (path === '/page' && post) {
      const nueva = searchParams.get('path') ?? '/'
      if (!isPage(nueva)) return res.writeHead(400).end()
      if (nueva !== page) {
        for (const [res, client] of clients) if (client.target === page) sendEvent(res, { type: 'inactive' })
        page = nueva
        run()
      }
      return res.end()
    }

    if (path === '/ask' && post) {
      const input = await body(req) as { prompt?: unknown } | null
      const prompt = input?.prompt
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000) throw new RequestError(400, 'Invalid prompt')
      if ((searchParams.get('path') ?? '/') !== page || !ready || busy || !child?.connected) {
        throw new RequestError(409, 'Chat inactive or busy')
      }
      busy = true
      emit({ type: 'ask', prompt })
      const proc = child
      proc.send({ prompt }, (error) => {
        if (!error || child !== proc) return
        busy = false
        emit({ type: 'error', text: 'Could not send the prompt to the agent.' })
      })
      return res.end()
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
      }
      if (etagMatches(req.headers['if-none-match'], asset.etag)) {
        return res.writeHead(304, headers).end()
      }
      res.writeHead(200, { ...headers, 'content-length': String(asset.content.length) })
      return res.end(asset.content)
    }

    const file = isPage(path) ? 'index.html' : path === '/settings' ? 'settings.html' : /^\/(fonts|img)\/[\w.-]+\.(woff2|png)$/.test(path) ? path.slice(1) : ''
    const url = new URL(file, import.meta.url)
    if (!file || !existsSync(url)) return res.writeHead(404).end()
    const content = readFileSync(url)
    const isDocument = file === 'index.html' || file === 'settings.html'
    res.writeHead(200, {
      'content-type': MIME[file.split('.').pop() ?? ''],
      ...(isDocument ? { 'content-security-policy': PAGE_CSP } : {}),
    })
    res.end(content)
  }

  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy()
      res.writeHead(error instanceof RequestError ? error.status : 500, {
        'content-type': 'text/plain; charset=utf-8', connection: 'close',
      }).end(error instanceof RequestError ? error.message : 'Request failed')
    })
  }

  // Cierra SSE de sesiones expiradas o revocadas y limpia sesiones caducadas periódicamente.
  const sseTimer = setInterval(() => {
    for (const [res, client] of clients) {
      if (service.isSessionActive(client.sessionId)) continue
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

  const close = () => {
    if (closed) return
    closed = true
    clearInterval(sseTimer)
    clearInterval(cleanupTimer)
    clearTimeout(watchTimer)
    watcher?.close()
    child?.kill()
    for (const res of clients.keys()) res.end()
    clients.clear()
  }

  // Arranque inicial: sin esto el primer GET / no iniciaba el runner hasta /page, /reset o un cambio en src.
  run()

  return { listener, handle, close }
}
