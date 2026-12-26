import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request as httpRequest, createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

import { loadAuthConfig, type AuthConfig } from '../src/auth/config.ts'
import { openAuthDb } from '../src/auth/db.ts'
import { LOGIN_PAGE_CSP, renderLoginPage } from '../src/auth/page.ts'
import { hashPassword, PasswordBusyError, validatePassword, verifyPassword } from '../src/auth/password.ts'
import { AuthService } from '../src/auth/service.ts'
import { createApp, PAGE_CSP, type AppOptions } from './app.ts'
import { ASSET_PATHS } from './static-assets.ts'

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url))
const TMP_ROOT = existsSync('/data/data/com.termux/files/usr/tmp/opencode') ? '/data/data/com.termux/files/usr/tmp/opencode' : tmpdir()
const PASSWORD = 'correct horse battery staple'
const OTHER_PASSWORD = 'another long synthetic passphrase'
const LOOPBACK_HOST = '127.0.0.1:4321'
const LOOPBACK_ORIGIN = `http://${LOOPBACK_HOST}`
// Los tests de la app trabajan en un directorio aislado para no leer ni escribir ajustes/estado reales.
const SANDBOX = mkdtempSync(join(TMP_ROOT, 'strands-auth-sandbox-'))
process.chdir(SANDBOX)
after(() => {
  try { process.chdir(PROJECT_ROOT) } finally { rmSync(SANDBOX, { recursive: true, force: true }) }
})

function tempDir(t: TestContext, prefix: string) {
  const dir = mkdtempSync(join(TMP_ROOT, `${prefix}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function configIn(dir: string, overrides: Partial<AuthConfig> = {}): AuthConfig {
  const base = loadAuthConfig({ STRANDS_DB_PATH: join(dir, 'data', 'app.sqlite3') } as NodeJS.ProcessEnv)
  return { ...base, ...overrides }
}

type Harness = {
  dir: string
  config: AuthConfig
  clock: { now: number }
  service: AuthService
  password: string
}

async function makeService(t: TestContext, overrides: Partial<AuthConfig> = {}, password = PASSWORD): Promise<Harness> {
  const dir = tempDir(t, 'strands-auth')
  const config = configIn(dir, overrides)
  const clock = { now: 1_800_000_000_000 }
  const service = AuthService.open(config, () => clock.now)
  t.after(() => { try { service.close() } catch { /* ya cerrada */ } })
  await service.createInitialAdmin('admin', 'Admin', password)
  return { dir, config, clock, service, password }
}

async function startServer(t: TestContext, service: AuthService, options: Omit<AppOptions, 'authService'> = {}) {
  const app = createApp({ authService: service, spawn: false, watchSources: false, sseCheckIntervalMs: 25, cleanupIntervalMs: 25, ...options })
  const server = createServer(app.listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  t.after(async () => {
    app.close()
    server.closeAllConnections?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { app, server, port }
}

type ReqOptions = {
  host?: string
  origin?: string | null
  headers?: Record<string, string>
  body?: string
  cookie?: string
}

function request(port: number, method: string, path: string, options: ReqOptions = {}) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const headers: Record<string, string> = {
      host: options.host ?? LOOPBACK_HOST,
      ...(options.headers ?? {}),
    }
    if (method === 'POST' && options.origin !== null && !('origin' in headers)) headers.origin = options.origin ?? LOOPBACK_ORIGIN
    if (options.cookie) headers.cookie = options.cookie
    if (options.body !== undefined) headers['content-length'] = String(Buffer.byteLength(options.body))
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (error) => reject(new Error(`${method} ${path}: ${error.message}`)))
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

type LoginResponse = { res: Awaited<ReturnType<typeof request>>; setCookie: string; token: string | null; cookie: string }

async function login(port: number, password: string, options: { username?: string; next?: string; remember?: boolean; cookie?: string; headers?: Record<string, string> } = {}): Promise<LoginResponse> {
  const form = new URLSearchParams({
    username: options.username ?? 'admin',
    password,
    next: options.next ?? '/',
  })
  if (options.remember) form.set('remember', '1')
  const res = await request(port, 'POST', '/auth/login', {
    body: form.toString(),
    cookie: options.cookie,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...(options.headers ?? {}) },
  })
  const setCookie = (res.headers['set-cookie'] ?? [])[0] ?? ''
  const token = /strands_session=([^;]*)/.exec(setCookie)?.[1] || null
  return { res, setCookie, token, cookie: token ? `strands_session=${token}` : '' }
}

function openSse(port: number, cookie: string) {
  return new Promise<{ res: IncomingMessage; ended: Promise<void>; close: () => void }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/events?path=/', method: 'GET', headers: { host: LOOPBACK_HOST, cookie } }, (res) => {
      let finish: () => void = () => {}
      const ended = new Promise<void>((done) => { finish = done })
      res.on('end', finish)
      res.on('close', finish)
      res.resume()
      resolve({ res, ended, close: () => req.destroy() })
    })
    req.on('error', (error) => reject(new Error(`${method} ${path}: ${error.message}`)))
    req.end()
  })
}

function firstSseEvent(port: number, cookie: string, timeoutMs = 3000) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy()
      reject(new Error('Timed out waiting for SSE event'))
    }, timeoutMs)
    const req = httpRequest({ host: '127.0.0.1', port, path: '/events?path=/', method: 'GET', headers: { host: LOOPBACK_HOST, cookie } }, (res) => {
      if (res.statusCode !== 200) {
        clearTimeout(timer)
        res.resume()
        req.destroy()
        reject(new Error(`Unexpected SSE status ${res.statusCode}`))
        return
      }
      let buffer = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        buffer += chunk
        for (const block of buffer.split('\n\n')) {
          const line = block.split('\n').find((item) => item.startsWith('data: '))
          if (!line) continue
          clearTimeout(timer)
          req.destroy()
          try {
            resolve(JSON.parse(line.slice(6)) as Record<string, unknown>)
          } catch (error) {
            reject(error)
          }
          return
        }
      })
    })
    req.on('error', (error) => {
      if (error.message.includes('socket hang up')) return
      clearTimeout(timer)
      reject(new Error(`SSE request failed: ${error.message}`))
    })
    req.end()
  })
}

async function waitFor<T>(promise: Promise<T>, ms = 3000, label = 'condition') {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms)),
  ])
}

test('configuration defaults are secure, explicit and fail-closed', () => {
  const defaults = loadAuthConfig({} as NodeJS.ProcessEnv)
  assert.equal(defaults.cookieSecure, true)
  assert.equal(defaults.sessionTtlMs, 86_400_000)
  assert.equal(defaults.rememberTtlMs, 2_592_000_000)
  assert.equal(defaults.maxActiveSessions, 10)
  assert.match(defaults.dbPath, /strands-sdk[/\\]app\.sqlite3$/)
  assert.equal(loadAuthConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv).cookieSecure, true)
  assert.equal(loadAuthConfig({ AUTH_COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv).cookieSecure, false)
  assert.throws(() => loadAuthConfig({ AUTH_COOKIE_SECURE: 'maybe' } as NodeJS.ProcessEnv))
  assert.throws(() => loadAuthConfig({ AUTH_SESSION_TTL_SECONDS: '0' } as NodeJS.ProcessEnv))
  assert.throws(() => loadAuthConfig({ AUTH_REMEMBER_TTL_SECONDS: 'abc' } as NodeJS.ProcessEnv))
  assert.throws(() => loadAuthConfig({ STRANDS_DB_PATH: join(PROJECT_ROOT, 'ui', 'leak.sqlite3') } as NodeJS.ProcessEnv))
  assert.throws(() => loadAuthConfig({ STRANDS_DB_PATH: join(PROJECT_ROOT, 'leak.sqlite3') } as NodeJS.ProcessEnv))
})

test('password hashing uses scrypt versioned format, random salts and bounded concurrency', async () => {
  const first = await hashPassword(PASSWORD)
  assert.match(first, /^scrypt\$v=1\$N=32768,r=8,p=1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/)
  assert.equal(await verifyPassword(PASSWORD, first), true)
  assert.equal(await verifyPassword(`${PASSWORD}!`, first), false)
  const second = await hashPassword(PASSWORD)
  assert.notEqual(first, second)
  assert.equal(await verifyPassword(PASSWORD, second), true)
  assert.equal(await verifyPassword(PASSWORD, first.replace(/\$[A-Za-z0-9_-]{43}$/, `$${'B'.repeat(43)}`)), false)
  for (const malformed of ['', 'plain', `scrypt$v=1$N=1024,r=8,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`, `scrypt$v=2$N=32768,r=8,p=1$${'A'.repeat(22)}$${'A'.repeat(43)}`]) {
    assert.equal(await verifyPassword(PASSWORD, malformed), false)
  }
  assert.throws(() => validatePassword('short'))
  assert.throws(() => validatePassword('a'.repeat(129)))
  assert.throws(() => validatePassword('ñ'.repeat(129)))

  const results = await Promise.allSettled(Array.from({ length: 8 }, () => hashPassword(PASSWORD)))
  const fulfilled = results.filter((result) => result.status === 'fulfilled')
  const rejected = results.filter((result) => result.status === 'rejected')
  assert.ok(fulfilled.length >= 1 && fulfilled.length <= 3)
  assert.ok(rejected.length >= 1)
  for (const result of rejected) {
    assert.ok(result.status === 'rejected' && result.reason instanceof PasswordBusyError)
  }
})

test('SQLite opens privately, migrates idempotently, detects newer schemas and backs up', (t) => {
  const dir = tempDir(t, 'strands-db')
  const dbPath = join(dir, 'state', 'app.sqlite3')
  const db = openAuthDb(dbPath, () => 1000)
  assert.equal(statSync(dbPath).mode & 0o777, 0o600)
  assert.equal(statSync(join(dir, 'state')).mode & 0o777, 0o700)
  assert.deepEqual({ ...(db.prepare('PRAGMA journal_mode').get() as object) }, { journal_mode: 'wal' })
  assert.equal((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1)
  assert.equal((db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout, 5000)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
  assert.ok(tables.some(({ name }) => name === 'users'))
  assert.ok(tables.some(({ name }) => name === 'sessions'))
  db.close()

  const reopened = openAuthDb(dbPath, () => 2000)
  const migrations = reopened.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>
  assert.deepEqual(migrations.map(({ version }) => version), [1])
  reopened.close()

  const newerPath = join(dir, 'newer.sqlite3')
  const newer = new DatabaseSync(newerPath)
  newer.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL);
    INSERT INTO schema_migrations VALUES (999, 'future', 0);`)
  newer.close()
  assert.throws(() => openAuthDb(newerPath), /newer/)

  const backupPath = join(dir, 'backup.sqlite3')
  const result = spawnSync(process.execPath, ['src/auth/cli.ts', 'backup', backupPath], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, STRANDS_DB_PATH: dbPath },
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(statSync(backupPath).mode & 0o777, 0o600)
  const copy = new DatabaseSync(backupPath)
  assert.equal((copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check, 'ok')
  copy.close()
  const rejected = spawnSync(process.execPath, ['src/auth/cli.ts', 'backup', join(PROJECT_ROOT, 'tmp-backup.sqlite3')], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, STRANDS_DB_PATH: dbPath },
    encoding: 'utf8',
  })
  assert.notEqual(rejected.status, 0)
  assert.equal(existsSync(join(PROJECT_ROOT, 'tmp-backup.sqlite3')), false)
})

test('initial admin is single, explicit and fails closed without defaults', async (t) => {
  const dir = tempDir(t, 'strands-init')
  const config = configIn(dir)
  const clock = { now: 1_800_000_000_000 }
  const service = AuthService.open(config, () => clock.now)
  t.after(() => { try { service.close() } catch { /* ya cerrada */ } })
  assert.throws(() => service.assertSingleAdminReady())
  assert.deepEqual(await service.login({ username: 'admin', password: 'admin', remember: false, ip: '127.0.0.1' }), { ok: false, reason: 'invalid' })
  assert.equal(service.userCount(), 0)

  await service.createInitialAdmin('admin', 'Admin', PASSWORD)
  service.assertSingleAdminReady()
  assert.equal(service.userCount(), 1)
  await assert.rejects(service.createInitialAdmin('second', 'Second', PASSWORD), /already exists/)
  assert.equal(service.userCount(), 1)
  assert.deepEqual(await service.login({ username: 'admin', password: 'password', remember: false, ip: '127.0.0.2' }), { ok: false, reason: 'invalid' })

  const raw = new DatabaseSync(config.dbPath)
  const stored = raw.prepare("SELECT password_hash FROM users WHERE username = 'admin'").get() as { password_hash: string }
  raw.close()
  assert.match(stored.password_hash, /^scrypt\$v=1\$/)
  assert.equal(stored.password_hash.includes(PASSWORD), false)
})

test('CLI refuses non-interactive input and password arguments before touching the database', (t) => {
  const dir = tempDir(t, 'strands-cli')
  const dbPath = join(dir, 'data', 'app.sqlite3')
  const env = { ...process.env, STRANDS_DB_PATH: dbPath }
  const nonTty = spawnSync(process.execPath, ['src/auth/cli.ts', 'init'], { cwd: PROJECT_ROOT, env, input: '', encoding: 'utf8' })
  assert.equal(nonTty.status, 1)
  assert.match(nonTty.stderr, /interactive terminal/)
  assert.equal(existsSync(dbPath), false)
  const withArg = spawnSync(process.execPath, ['src/auth/cli.ts', 'init', PASSWORD], { cwd: PROJECT_ROOT, env, input: '', encoding: 'utf8' })
  assert.equal(withArg.status, 1)
  assert.match(withArg.stderr, /Unexpected arguments|never accepted/)
  assert.equal(existsSync(dbPath), false)
})

test('server startup fails closed without an initialized administrator', (t) => {
  const dir = tempDir(t, 'strands-startup')
  const dbPath = join(dir, 'data', 'app.sqlite3')
  const result = spawnSync(process.execPath, ['ui/server.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, STRANDS_DB_PATH: dbPath },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Authentication startup failed/)
  assert.equal(result.signal, null)
  assert.equal(result.stdout.includes('http://'), false)

  const badConfig = spawnSync(process.execPath, ['ui/server.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, STRANDS_DB_PATH: dbPath, AUTH_COOKIE_SECURE: 'invalid' },
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(badConfig.status, 1)
  assert.match(badConfig.stderr, /AUTH_COOKIE_SECURE/)
})

test('login, session endpoint, rotation, logout and persistence across restart', async (t) => {
  const harness = await makeService(t)
  const firstServer = await startServer(t, harness.service)
  const { port } = firstServer
  const first = await login(port, harness.password)
  assert.equal(first.res.status, 303)
  assert.equal(first.token?.length, 43)
  assert.match(first.setCookie, /HttpOnly/)
  assert.match(first.setCookie, /SameSite=Lax/)
  assert.match(first.setCookie, /Secure/)
  assert.doesNotMatch(first.setCookie, /Max-Age/)
  assert.equal(first.res.headers.location, '/')

  const session = await request(port, 'GET', '/auth/session', { cookie: first.cookie })
  assert.equal(session.status, 200)
  const body = JSON.parse(session.body)
  assert.equal(body.user.username, 'admin')
  assert.equal(body.user.role, 'admin')
  assert.equal(JSON.stringify(body).includes('password'), false)
  assert.equal(JSON.stringify(body).includes('hash'), false)
  assert.equal(JSON.stringify(body).includes(first.token!), false)
  const raw = new DatabaseSync(harness.config.dbPath)
  const stored = raw.prepare('SELECT token_hash FROM sessions').all() as Array<{ token_hash: string }>
  raw.close()
  assert.ok(stored.length >= 1)
  assert.ok(stored.every(({ token_hash }) => /^[0-9a-f]{64}$/.test(token_hash) && token_hash !== first.token))

  const rotated = await login(port, harness.password, { cookie: first.cookie })
  assert.equal(rotated.res.status, 303)
  assert.notEqual(rotated.token, first.token)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: first.cookie })).status, 401)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: rotated.cookie })).status, 200)

  const logout = await request(port, 'POST', '/auth/logout', { cookie: rotated.cookie })
  assert.equal(logout.status, 303)
  assert.equal(logout.headers.location, '/auth/login')
  assert.match(String((logout.headers['set-cookie'] ?? [])[0]), /strands_session=;.*Max-Age=0/)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: rotated.cookie })).status, 401)
  const idempotent = await request(port, 'POST', '/auth/logout')
  assert.equal(idempotent.status, 303)

  const persisted = await login(port, harness.password)
  assert.equal(persisted.res.status, 303)
  firstServer.app.close()
  harness.service.close()
  const reopened = AuthService.open(harness.config, () => harness.clock.now)
  t.after(() => { try { reopened.close() } catch { /* ya cerrada */ } })
  const restarted = await startServer(t, reopened)
  const afterRestart = await request(restarted.port, 'GET', '/auth/session', { cookie: persisted.cookie })
  assert.equal(afterRestart.status, 200)
  assert.equal(JSON.parse(afterRestart.body).user.username, 'admin')
})

test('session TTL, remember expiry, active-session limit and password reset revocation', async (t) => {
  const short = await makeService(t, { sessionTtlMs: 60_000, rememberTtlMs: 120_000, maxActiveSessions: 2 })
  const { port } = await startServer(t, short.service)

  const remembered = await login(port, short.password, { remember: true })
  assert.equal(remembered.res.status, 303)
  assert.match(remembered.setCookie, /Max-Age=120/)

  short.clock.now += 60_001
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: remembered.cookie })).status, 200)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: remembered.cookie })).status, 200)
  const normal = await login(port, short.password)
  assert.doesNotMatch(normal.setCookie, /Max-Age/)
  short.clock.now += 60_001
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: remembered.cookie })).status, 401)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: normal.cookie })).status, 401)

  const sessions: LoginResponse[] = []
  for (let i = 0; i < 3; i++) {
    short.clock.now += 1
    const session = await login(port, short.password)
    assert.equal(session.res.status, 303)
    sessions.push(session)
  }
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: sessions[0].cookie })).status, 401)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: sessions[1].cookie })).status, 200)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: sessions[2].cookie })).status, 200)

  await short.service.resetPassword('admin', OTHER_PASSWORD)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: sessions[2].cookie })).status, 401)
  assert.equal((await login(port, short.password, { headers: { 'x-forwarded-for': '203.0.113.9' } })).res.status, 401)
  assert.equal((await login(port, OTHER_PASSWORD, { headers: { 'x-forwarded-for': '203.0.113.9' } })).res.status, 303)

  const expired = await login(port, OTHER_PASSWORD)
  short.clock.now += 60_001
  assert.equal(short.service.cleanupExpired() >= 1, true)
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: expired.cookie })).status, 401)
})

test('all sensitive routes deny by default and admin routes require the admin role', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)

  for (const path of ['/', '/solution', '/settings']) {
    const res = await request(port, 'GET', path)
    assert.equal(res.status, 303, path)
    assert.equal(res.headers.location, path === '/' ? '/auth/login' : `/auth/login?next=${encodeURIComponent(path)}`)
  }
  assert.equal((await request(port, 'GET', '/api/settings')).status, 401)
  assert.equal((await request(port, 'POST', '/api/settings', { body: '{}', headers: { 'content-type': 'application/json' } })).status, 401)
  assert.equal((await request(port, 'POST', '/reset')).status, 401)
  assert.equal((await request(port, 'POST', '/page?path=/')).status, 401)
  assert.equal((await request(port, 'POST', '/ask?path=/', { body: '{"prompt":"hola"}', headers: { 'content-type': 'application/json' } })).status, 401)
  assert.equal((await request(port, 'GET', '/events?path=/')).status, 401)
  assert.equal((await request(port, 'GET', '/fonts/GeistMono-Variable.woff2')).status, 401)
  assert.equal((await request(port, 'GET', '/img/entrenadora.png')).status, 401)
  assert.equal((await request(port, 'GET', '/does-not-exist')).status, 401)
  assert.equal((await request(port, 'POST', '/login')).status, 401)
  assert.equal((await request(port, 'GET', '/callback?code=x&state=y')).status, 401)
  assert.equal((await request(port, 'POST', '/logout')).status, 401)

  const session = await login(port, harness.password)
  for (const path of ['/', '/solution', '/settings']) {
    const res = await request(port, 'GET', path, { cookie: session.cookie })
    assert.equal(res.status, 200, path)
  }
  assert.equal((await request(port, 'GET', '/api/settings', { cookie: session.cookie })).status, 200)
  const invalidSettings = await request(port, 'POST', '/api/settings', {
    cookie: session.cookie,
    body: '{}',
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(invalidSettings.status, 400)
  assert.equal((await request(port, 'POST', '/reset', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'POST', '/page?path=/', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'POST', '/ask?path=/', {
    cookie: session.cookie, body: '{"prompt":"hola"}', headers: { 'content-type': 'application/json' },
  })).status, 409)
  const events = await openSse(port, session.cookie)
  assert.equal(events.res.statusCode, 200)
  events.close()
  assert.equal((await request(port, 'GET', '/does-not-exist', { cookie: session.cookie })).status, 404)
  assert.equal((await request(port, 'POST', '/does-not-exist', { cookie: session.cookie })).status, 404)
  assert.equal((await request(port, 'GET', '/auth/logout', { cookie: session.cookie })).status, 404)

  const corosLogin = await request(port, 'POST', '/login', { cookie: session.cookie })
  assert.equal(corosLogin.status, 400)
  assert.match(corosLogin.body, /localhost:4321/)
  const corosCallback = await request(port, 'GET', '/callback?code=x&state=y', { cookie: session.cookie })
  assert.equal(corosCallback.status, 400)

  const raw = new DatabaseSync(harness.config.dbPath)
  raw.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    SELECT 'viewer-id', 'viewer', 'Viewer', password_hash, 'user', 1, 1, 1, NULL FROM users WHERE username = 'admin'`)
  raw.close()
  const viewer = await login(port, harness.password, { username: 'viewer' })
  assert.equal(viewer.res.status, 303)
  assert.equal((await request(port, 'GET', '/settings', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/api/settings', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'POST', '/api/settings', {
    cookie: viewer.cookie, body: '{}', headers: { 'content-type': 'application/json' },
  })).status, 403)
  assert.equal((await request(port, 'POST', '/login', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/', { cookie: viewer.cookie })).status, 200)
  const viewerSession = JSON.parse((await request(port, 'GET', '/auth/session', { cookie: viewer.cookie })).body)
  assert.equal(viewerSession.user.role, 'user')
})

test('host/origin validation, CSRF, safe redirects and escaped login rendering', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)

  assert.equal((await request(port, 'GET', '/auth/login', { host: 'evil.example:4321' })).status, 403)
  assert.equal((await request(port, 'GET', '/auth/login', { host: '127.0.0.1' })).status, 403)
  const loginPage = await request(port, 'GET', '/auth/login?next=/settings')
  assert.equal(loginPage.status, 200)
  assert.match(loginPage.body, /Personal AI/)
  assert.match(loginPage.body, /name="next" value="\/settings"/)
  const unsafeNextPage = await request(port, 'GET', '/auth/login?next=https://evil.example')
  assert.match(unsafeNextPage.body, /name="next" value="\/"/)
  assert.equal((await login(port, harness.password, { headers: {} })).res.status, 303)

  const form = new URLSearchParams({ username: 'admin', password: harness.password, next: '/' }).toString()
  const noOrigin = await request(port, 'POST', '/auth/login', {
    origin: null, body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
  assert.equal(noOrigin.status, 403)
  const crossOrigin = await request(port, 'POST', '/auth/login', {
    origin: 'http://192.168.1.50:4321', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
  assert.equal(crossOrigin.status, 403)

  const session = await login(port, harness.password)
  assert.equal((await request(port, 'POST', '/api/settings', {
    cookie: session.cookie, origin: null, body: '{}', headers: { 'content-type': 'application/json' },
  })).status, 403)
  assert.equal((await request(port, 'POST', '/auth/logout', { cookie: session.cookie, origin: 'http://evil.example' })).status, 403)
  assert.equal((await request(port, 'POST', '/reset', { cookie: session.cookie, origin: null })).status, 403)

  const external = await login(port, harness.password, { next: 'https://evil.example/phish' })
  assert.equal(external.res.status, 303)
  assert.equal(external.res.headers.location, '/')
  const schemeRelative = await login(port, harness.password, { next: '//evil.example' })
  assert.equal(schemeRelative.res.headers.location, '/')
  const internal = await login(port, harness.password, { next: '/settings' })
  assert.equal(internal.res.headers.location, '/settings')

  const page = renderLoginPage({ username: '"><script>alert(1)</script>', error: '<b>bad</b>', next: '/settings' })
  assert.equal(page.includes('"><script>alert(1)</script>'), false)
  assert.ok(page.includes('&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(page.includes('&lt;b&gt;bad&lt;/b&gt;'))
  const xssAttempt = await login(port, 'wrong password value', { username: '<script>alert(1)</script>' })
  assert.equal(xssAttempt.res.status, 401)
  assert.equal(xssAttempt.res.body.includes('<script>alert(1)</script>'), false)
  assert.match(xssAttempt.res.body, /Usuario o contraseña incorrectos\./)

  const wrong = await login(port, 'wrong password value')
  assert.equal(wrong.res.status, 401)
  const unknown = await login(port, 'wrong password value', { username: 'nobody' })
  assert.equal(unknown.res.status, 401)
  assert.match(wrong.res.body, /Usuario o contraseña incorrectos\./)
  assert.match(unknown.res.body, /Usuario o contraseña incorrectos\./)
})

test('login rate limiting is temporary, generic and ignores X-Forwarded-For', async (t) => {
  const harness = await makeService(t, { loginMaxAttempts: 2, loginWindowMs: 5000, loginLockMs: 5000, loginMaxIpAttempts: 100 })
  const { port } = await startServer(t, harness.service)

  for (let i = 0; i < 2; i++) {
    const failed = await login(port, 'wrong password value', { headers: { 'x-forwarded-for': `203.0.113.${i + 1}` } })
    assert.equal(failed.res.status, 401)
  }
  const locked = await login(port, harness.password, { headers: { 'x-forwarded-for': '198.51.100.7' } })
  assert.equal(locked.res.status, 429)
  assert.ok(Number(locked.res.headers['retry-after']) >= 1)
  assert.match(locked.res.body, /Demasiados intentos/)
  harness.clock.now += 5001
  const recovered = await login(port, harness.password)
  assert.equal(recovered.res.status, 303)

  const ipHarness = await makeService(t, { loginMaxAttempts: 100, loginWindowMs: 5000, loginLockMs: 5000, loginMaxIpAttempts: 2 })
  const ipServer = await startServer(t, ipHarness.service)
  assert.equal((await login(ipServer.port, 'wrong password value', { username: 'one', headers: { 'x-forwarded-for': '203.0.113.1' } })).res.status, 401)
  assert.equal((await login(ipServer.port, 'wrong password value', { username: 'two', headers: { 'x-forwarded-for': '203.0.113.2' } })).res.status, 401)
  const ipLocked = await login(ipServer.port, ipHarness.password, { headers: { 'x-forwarded-for': '203.0.113.3' } })
  assert.equal(ipLocked.res.status, 429)
})

test('SSE is authenticated and closed on logout, expiry and password reset', async (t) => {
  const harness = await makeService(t, { sessionTtlMs: 5000, rememberTtlMs: 10_000 })
  const { port } = await startServer(t, harness.service)

  const one = await login(port, harness.password)
  const sseOne = await openSse(port, one.cookie)
  assert.equal(sseOne.res.statusCode, 200)
  assert.match(String(sseOne.res.headers['content-type']), /text\/event-stream/)
  await request(port, 'POST', '/auth/logout', { cookie: one.cookie })
  await waitFor(sseOne.ended, 3000, 'SSE close on logout')

  const two = await login(port, harness.password)
  const sseTwo = await openSse(port, two.cookie)
  assert.equal(sseTwo.res.statusCode, 200)
  harness.clock.now += 6000
  await waitFor(sseTwo.ended, 3000, 'SSE close on expiry')

  const three = await login(port, harness.password)
  const sseThree = await openSse(port, three.cookie)
  assert.equal(sseThree.res.statusCode, 200)
  await harness.service.resetPassword('admin', OTHER_PASSWORD)
  await waitFor(sseThree.ended, 3000, 'SSE close on password reset')
  assert.equal((await request(port, 'GET', '/auth/session', { cookie: three.cookie })).status, 401)
})

test('explicit insecure cookie mode is opt-in and never changes transport defaults', async (t) => {
  const harness = await makeService(t, { cookieSecure: false })
  const { port } = await startServer(t, harness.service)
  const session = await login(port, harness.password)
  assert.equal(session.res.status, 303)
  assert.match(session.setCookie, /HttpOnly/)
  assert.match(session.setCookie, /SameSite=Lax/)
  assert.doesNotMatch(session.setCookie, /Secure/)
  assert.equal(loadAuthConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv).cookieSecure, true)
})

test('startup initializes the agent log and replays reset without waiting for /page or /reset', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)
  const session = await login(port, harness.password)
  const event = await firstSseEvent(port, session.cookie)
  assert.equal(event.type, 'reset')
  assert.equal(event.coros, false)
})

test('shell assets require a session, revalidate safely and never weaken page CSP', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)

  for (const path of ASSET_PATHS) {
    assert.equal((await request(port, 'GET', path)).status, 401, path)
  }
  assert.equal((await request(port, 'GET', '/assets/')).status, 401)
  assert.equal((await request(port, 'GET', '/assets/../../src/auth/http.ts')).status, 401)

  const loginPage = await request(port, 'GET', '/auth/login')
  assert.equal(loginPage.status, 200)
  assert.equal(loginPage.headers['content-security-policy'], LOGIN_PAGE_CSP)
  assert.match(LOGIN_PAGE_CSP, /script-src 'sha256-/)
  assert.match(LOGIN_PAGE_CSP, /style-src 'sha256-/)
  assert.equal(LOGIN_PAGE_CSP.includes('unsafe-inline'), false)
  assert.match(LOGIN_PAGE_CSP, /frame-ancestors 'none'/)

  const session = await login(port, harness.password)
  for (const path of ['/', '/solution', '/settings']) {
    const page = await request(port, 'GET', path, { cookie: session.cookie })
    assert.equal(page.status, 200, path)
    assert.equal(page.headers['content-security-policy'], PAGE_CSP, path)
    assert.equal(page.headers['cache-control'], 'no-store', path)
    assert.equal(page.headers['x-content-type-options'], 'nosniff', path)
    assert.equal(page.headers['x-frame-options'], 'DENY', path)
    assert.equal(page.headers['referrer-policy'], 'same-origin', path)
    assert.equal(page.headers.vary, undefined)
  }
  assert.equal(PAGE_CSP.includes('unsafe-inline'), false)
  assert.match(PAGE_CSP, /default-src 'self'/)
  assert.match(PAGE_CSP, /script-src 'self'/)
  assert.match(PAGE_CSP, /object-src 'none'/)
  assert.match(PAGE_CSP, /frame-ancestors 'none'/)

  const index = await request(port, 'GET', '/', { cookie: session.cookie })
  for (const [, asset] of index.body.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)) {
    assert.ok(ASSET_PATHS.includes(asset), `index references unserved asset ${asset}`)
  }
  const settings = await request(port, 'GET', '/settings', { cookie: session.cookie })
  for (const [, asset] of settings.body.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g)) {
    assert.ok(ASSET_PATHS.includes(asset), `settings references unserved asset ${asset}`)
  }

  for (const path of ASSET_PATHS) {
    const asset = await request(port, 'GET', path, { cookie: session.cookie })
    assert.equal(asset.status, 200, path)
    assert.equal(asset.headers['cache-control'], 'private, no-cache', path)
    assert.equal(asset.headers.vary, 'Cookie', path)
    assert.match(String(asset.headers.etag), /^"[A-Za-z0-9_-]{22}"$/, path)
    assert.match(String(asset.headers['content-type']), path.endsWith('.css') ? /^text\/css;/ : path.endsWith('.svg') ? /^image\/svg\+xml/ : /^text\/javascript;/, path)
    assert.ok(asset.body.length > 10, path)
  }

  const js = await request(port, 'GET', '/assets/js/main.js', { cookie: session.cookie })
  const revalidated = await request(port, 'GET', '/assets/js/main.js', {
    cookie: session.cookie,
    headers: { 'if-none-match': String(js.headers.etag) },
  })
  assert.equal(revalidated.status, 304)
  assert.equal(revalidated.body, '')
  assert.equal(revalidated.headers.etag, js.headers.etag)
  const changed = await request(port, 'GET', '/assets/js/main.js', {
    cookie: session.cookie,
    headers: { 'if-none-match': '"stale"' },
  })
  assert.equal(changed.status, 200)
  assert.equal(changed.body, js.body)
  assert.equal((await request(port, 'GET', '/assets/js/missing.js', { cookie: session.cookie })).status, 404)
  assert.equal((await request(port, 'GET', '/assets/../../src/auth/http.ts', { cookie: session.cookie })).status, 404)

  const raw = new DatabaseSync(harness.config.dbPath)
  raw.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    SELECT 'viewer-id', 'viewer', 'Viewer', password_hash, 'user', 1, 1, 1, NULL FROM users WHERE username = 'admin'`)
  raw.close()
  const viewer = await login(port, harness.password, { username: 'viewer' })
  assert.equal((await request(port, 'GET', '/settings', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/assets/js/main.js', { cookie: viewer.cookie })).status, 200)
  assert.equal((await request(port, 'POST', '/assets/js/main.js', { cookie: viewer.cookie})).status, 404)
})

test('same-origin referrer policy keeps real Origin on native form POST requests', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)

  const loginPage = await request(port, 'GET', '/auth/login')
  assert.equal(loginPage.headers['referrer-policy'], 'same-origin')
  const session = await login(port, harness.password)
  const appPage = await request(port, 'GET', '/', { cookie: session.cookie })
  assert.equal(appPage.headers['referrer-policy'], 'same-origin')

  // Un Origin nulo sigue rechazado; el navegador enviará el real con la política same-origin.
  const nullOrigin = await request(port, 'POST', '/auth/logout', {
    cookie: session.cookie,
    origin: 'null',
    body: '',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
  assert.equal(nullOrigin.status, 403)
})

test('login and shell UI are self-contained, accessible, trainer-free and keep auth forms separate', () => {
  const loginHtml = readFileSync(new URL('./login.html', import.meta.url), 'utf8')
  const indexHtml = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
  const settingsHtml = readFileSync(new URL('./settings.html', import.meta.url), 'utf8')
  assert.match(loginHtml, /Personal AI/)
  assert.match(loginHtml, /name="username"[^>]*autocomplete="username"/)
  assert.match(loginHtml, /name="password"[^>]*autocomplete="current-password"/)
  assert.match(loginHtml, /name="remember"/)
  assert.match(loginHtml, /aria-pressed="false"/)
  assert.match(loginHtml, /role="alert"/)
  assert.match(loginHtml, /method="post" action="\/auth\/login"/)
  assert.equal(loginHtml.includes('<img'), false)
  assert.equal(loginHtml.includes('localStorage'), false)
  assert.equal(loginHtml.includes('sessionStorage'), false)
  assert.equal(loginHtml.includes('entrenadora'), false)
  assert.match(indexHtml, /id="app-logout" method="post" action="\/auth\/logout"/)
  assert.match(indexHtml, /<script type="module" src="\/assets\/js\/main\.js"><\/script>/)
  assert.equal(/<style[\s>]/.test(indexHtml), false)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(indexHtml), false)
  assert.equal(indexHtml.includes('localStorage'), false)
  assert.equal(indexHtml.includes('sessionStorage'), false)
  assert.equal(/entrenadora|fisio|nutricionista|agent\.ts|agent\.solution\.ts|entrenadora\.png/i.test(indexHtml), false)
  assert.match(settingsHtml, /method="post" action="\/auth\/logout"/)
})
