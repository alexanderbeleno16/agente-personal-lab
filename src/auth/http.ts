// Rutas /auth/*, cookies, CSRF basado en Origin/Host existente y autorización por lista blanca.
import type { IncomingMessage, ServerResponse } from 'node:http'

import type { ActiveSession } from './sessions.ts'
import { LOGIN_PAGE_CSP, renderLoginPage } from './page.ts'
import type { AuthService } from './service.ts'

export const SESSION_COOKIE = 'strands_session'
const LOGIN_BODY_LIMIT = 4096
const ALLOWED_NEXT = new Set(['/', '/solution', '/settings', '/orchestrator', '/agents', '/mcp', '/tools', '/memory', '/models'])

export function parseCookies(header: string | undefined) {
  const cookies = new Map<string, string>()
  if (!header) return cookies
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name && !cookies.has(name)) cookies.set(name, value)
  }
  return cookies
}

export function sessionTokenFromRequest(req: IncomingMessage) {
  return parseCookies(req.headers.cookie).get(SESSION_COOKIE) ?? null
}

export function resolveNext(value: unknown): string {
  if (typeof value !== 'string') return '/'
  if (ALLOWED_NEXT.has(value)) return value
  if (/^\/\?chat=[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value)) return value
  if (/^\/mcp\?(tab=installed|manage=1|installation=[a-z][a-z0-9_]{0,23})$/.test(value)) return value
  if (/^\/mcp\?server=[\w.%/-]{1,600}$/.test(value)) {
    const name = new URLSearchParams(value.slice(5)).get('server') ?? ''
    if (name.length <= 200 && /^[\w.-]+\/[\w./-]+$/.test(name)) return value
  }
  if (/^\/models\?tab=(?:providers|explore)$/u.test(value)) return value
  if (/^\/models\?tab=explore&model=[\w][\w.-]{0,95}(?:(?:%2F|\/)[\w][\w.-]{0,95})?$/iu.test(value) && !value.includes('..')) return value
  return '/'
}

function clientIp(req: IncomingMessage) {
  // Nunca se confía en X-Forwarded-For ni cabeceras equivalentes del cliente.
  return req.socket.remoteAddress ?? 'unknown'
}

export function serializeSessionCookie(token: string, options: { secure: boolean; remember: boolean; maxAgeSeconds?: number }) {
  const parts = [`${SESSION_COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax']
  if (options.secure) parts.push('Secure')
  if (options.remember && options.maxAgeSeconds) parts.push(`Max-Age=${options.maxAgeSeconds}`)
  return parts.join('; ')
}

export function clearSessionCookie(secure: boolean) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0']
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

type RouteKind = 'page' | 'admin-page' | 'api' | 'admin-api' | 'stream' | 'static' | 'asset' | 'coros'

type RouteRule = { kind: RouteKind }

function matchProtectedRoute(method: string | undefined, pathname: string): RouteRule | null {
  if (method === 'GET' && ['/', '/solution', '/memory'].includes(pathname)) return { kind: 'page' }
  if (method === 'GET' && ['/settings', '/orchestrator', '/agents', '/mcp', '/tools', '/models'].includes(pathname)) return { kind: 'admin-page' }
  if (method === 'GET' && pathname === '/api/models') return { kind: 'api' }
  if ((method === 'GET' || method === 'POST') && ['/api/providers', '/api/model-library', '/api/model-store'].includes(pathname)) return { kind: 'admin-api' }
  if (method === 'GET' && pathname === '/api/model-library/avatar') return { kind: 'admin-api' }
  if ((method === 'GET' || method === 'POST') && pathname === '/api/settings') return { kind: 'admin-api' }
  if ((method === 'GET' || method === 'POST') && pathname === '/api/mcp') return { kind: 'admin-api' }
  if ((method === 'GET' || method === 'POST') && pathname === '/api/conversations') return { kind: 'api' }
  if ((method === 'GET' || method === 'POST') && ['/api/mcp-config', '/api/catalog'].includes(pathname)) return { kind: 'admin-api' }
  if (method === 'GET' && pathname === '/api/catalog/icon') return { kind: 'admin-api' }
  if (method === 'POST' && (pathname === '/reset' || pathname === '/page' || pathname === '/ask')) return { kind: 'api' }
  if (method === 'GET' && pathname === '/events') return { kind: 'stream' }
  if (method === 'GET' && pathname.startsWith('/assets/')) return { kind: 'asset' }
  if ((method === 'POST' && pathname === '/login') || (method === 'GET' && pathname === '/callback') || (method === 'POST' && pathname === '/logout')) {
    return { kind: 'coros' }
  }
  if (method === 'GET' && /^\/(fonts|img)\/[\w.-]+\.(woff2|png)$/.test(pathname)) return { kind: 'static' }
  return null
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  return res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers }).end(JSON.stringify(payload))
}

function sendLoginPage(res: ServerResponse, status: number, params: { username?: string; error?: string; next: string }, headers: Record<string, string> = {}) {
  const html = renderLoginPage(params)
  return res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': LOGIN_PAGE_CSP,
    ...headers,
  }).end(html)
}

function loginRedirect(next: string) {
  return next === '/' ? '/auth/login' : `/auth/login?next=${encodeURIComponent(next)}`
}

async function readForm(req: IncomingMessage) {
  const type = req.headers['content-type'] ?? ''
  if (!type.toLowerCase().startsWith('application/x-www-form-urlencoded')) return null
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > LOGIN_BODY_LIMIT) return null
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > LOGIN_BODY_LIMIT) return null
    chunks.push(chunk)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

export class AuthHttp {
  private service: AuthService
  private onSessionRevoked: (sessionId: string) => void

  constructor(service: AuthService, onSessionRevoked: (sessionId: string) => void = () => {}) {
    this.service = service
    this.onSessionRevoked = onSessionRevoked
  }

  private currentSession(req: IncomingMessage) {
    return this.service.getSession(sessionTokenFromRequest(req))
  }

  async handle(req: IncomingMessage, res: ServerResponse, pathname: string, method: string | undefined): Promise<boolean> {
    if (pathname === '/auth/login' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://localhost')
      const next = resolveNext(query.searchParams.get('next'))
      const session = this.currentSession(req)
      if (session) {
        res.writeHead(303, { location: next }).end()
        return true
      }
      sendLoginPage(res, 200, { next })
      return true
    }

    if (pathname === '/auth/login' && method === 'POST') {
      const form = await readForm(req)
      if (!form) {
        sendLoginPage(res, 400, { next: '/', error: 'Solicitud de inicio de sesión no válida.' })
        return true
      }
      const username = form.get('username') ?? ''
      const password = form.get('password') ?? ''
      const next = resolveNext(form.get('next'))
      const remember = ['on', '1', 'true'].includes((form.get('remember') ?? '').toLowerCase())
      if (!username.trim() || !password) {
        sendLoginPage(res, 401, { username, next, error: 'Usuario o contraseña incorrectos.' })
        return true
      }
      const existingToken = sessionTokenFromRequest(req)
      const result = await this.service.login({ username, password, remember, ip: clientIp(req), existingToken })
      if (!result.ok) {
        if (result.reason === 'rate-limited' || result.reason === 'busy') {
          const retryAfter = String(result.retryAfter ?? 60)
          sendLoginPage(res, 429, { username, next, error: 'Demasiados intentos. Inténtalo de nuevo más tarde.' }, { 'retry-after': retryAfter })
        } else {
          sendLoginPage(res, 401, { username, next, error: 'Usuario o contraseña incorrectos.' })
        }
        return true
      }
      const cookie = serializeSessionCookie(result.token, {
        secure: this.service.config.cookieSecure,
        remember: result.remember,
        maxAgeSeconds: result.maxAgeSeconds,
      })
      res.writeHead(303, { location: next, 'set-cookie': cookie }).end()
      return true
    }

    if (pathname === '/auth/logout' && method === 'POST') {
      const token = sessionTokenFromRequest(req)
      const session = this.service.logout(token)
      if (session) this.onSessionRevoked(session.sessionId)
      res.writeHead(303, {
        location: '/auth/login',
        'set-cookie': clearSessionCookie(this.service.config.cookieSecure),
      }).end()
      return true
    }

    if (pathname === '/auth/session' && method === 'GET') {
      const session = this.currentSession(req)
      if (!session) {
        sendJson(res, 401, { error: 'Authentication required' })
        return true
      }
      sendJson(res, 200, {
        user: {
          id: session.user.id,
          username: session.user.username,
          displayName: session.user.displayName,
          role: session.user.role,
        },
        expiresAt: session.expiresAt,
      })
      return true
    }

    return false
  }

  authorize(req: IncomingMessage, res: ServerResponse, pathname: string, method: string | undefined): ActiveSession | null {
    const rule = matchProtectedRoute(method, pathname)
    const session = this.currentSession(req)
    if (!rule) {
      if (session) res.writeHead(404).end()
      else sendJson(res, 401, { error: 'Authentication required' })
      return null
    }
    if (!session) {
      if (rule.kind === 'page' || rule.kind === 'admin-page') {
        const next = pathname === '/' || pathname === '/mcp' || pathname === '/models' ? resolveNext(req.url) : pathname
        res.writeHead(303, { location: loginRedirect(pathname === '/models' && next === '/' ? pathname : next) }).end()
      } else if (rule.kind === 'api' || rule.kind === 'admin-api') {
        sendJson(res, 401, { error: 'Authentication required' })
      } else {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }).end('Authentication required')
      }
      return null
    }
    const adminOnly = rule.kind === 'admin-page' || rule.kind === 'admin-api' || rule.kind === 'coros'
    if (adminOnly && session.user.role !== 'admin') {
      if (rule.kind === 'admin-api') sendJson(res, 403, { error: 'Administrator role required' })
      else if (rule.kind === 'admin-page') res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Administrator role required')
      else res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Administrator role required')
      return null
    }
    return session
  }
}
