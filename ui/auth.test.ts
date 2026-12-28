import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request as httpRequest, createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { loadAuthConfig, type AuthConfig } from '../src/auth/config.ts'
import { openAuthDb } from '../src/auth/db.ts'
import { LOGIN_PAGE_CSP, renderLoginPage } from '../src/auth/page.ts'
import { hashPassword, PasswordBusyError, validatePassword, verifyPassword } from '../src/auth/password.ts'
import { AuthService } from '../src/auth/service.ts'
import { defaultConfig } from '../src/agent-config.ts'
import { McpCatalog } from '../src/mcp-catalog.ts'
import { HuggingFaceCatalogProvider } from '../src/hugging-face-catalog.ts'
import { ModelLibrary } from '../src/model-library.ts'
import { createApp, PAGE_CSP, type AppOptions } from './app.ts'
import type { Generate } from './chat-provider.ts'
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
  const app = createApp({ authService: service, spawn: false, sseCheckIntervalMs: 25, cleanupIntervalMs: 25, ...options })
  const server = createServer(app.listener)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  t.after(async () => {
    await app.close()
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

function openSse(port: number, cookie: string, path = '/events?path=/') {
  return new Promise<{ res: IncomingMessage; ended: Promise<void>; close: () => void }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: LOOPBACK_HOST, cookie } }, (res) => {
      let finish: () => void = () => {}
      const ended = new Promise<void>((done) => { finish = done })
      res.on('end', finish)
      res.on('close', finish)
      res.resume()
      resolve({ res, ended, close: () => req.destroy() })
    })
    req.on('error', (error) => reject(new Error(`GET /events: ${error.message}`)))
    req.end()
  })
}

function firstSseEvent(port: number, cookie: string, timeoutMs = 3000, path = '/events?path=/',
  matches: (event: Record<string, unknown>) => boolean = () => true) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      req.destroy()
      reject(new Error('Timed out waiting for SSE event'))
    }, timeoutMs)
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers: { host: LOOPBACK_HOST, cookie } }, (res) => {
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
        const blocks = buffer.split('\n\n')
        buffer = blocks.pop() ?? ''
        for (const block of blocks) {
          const line = block.split('\n').find((item) => item.startsWith('data: '))
          if (!line) continue
          try {
            const event = JSON.parse(line.slice(6)) as Record<string, unknown>
            if (!matches(event)) continue
            clearTimeout(timer)
            req.destroy()
            resolve(event)
          } catch (error) {
            clearTimeout(timer)
            req.destroy()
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
  assert.deepEqual(migrations.map(({ version }) => version), [1, 2, 3])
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

test('an occupied port fails cleanly before opening the MCP cache', async t => {
  const harness = await makeService(t)
  const occupied = createServer()
  try {
    await new Promise<void>((resolve, reject) => {
      occupied.once('error', reject)
      occupied.listen(4321, '127.0.0.1', resolve)
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return t.skip('Port 4321 is already in use')
    throw error
  }
  t.after(() => occupied.close())
  const child = spawn(process.execPath, ['ui/server.ts'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, HOST: '127.0.0.1', STRANDS_DB_PATH: harness.config.dbPath, MCP_CATALOG_ENABLED: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  assert.equal(exit, 1)
  assert.match(stderr, /puerto 4321 ya está ocupado/)
  assert.doesNotMatch(stderr, /Unhandled 'error' event/)
  assert.equal(existsSync(`${harness.config.dbPath}.mcp-catalog.sqlite3`), false)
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

  for (const path of ['/', '/solution', '/settings', '/orchestrator', '/agents', '/mcp', '/mcp?tab=installed', '/tools', '/memory', '/models']) {
    const res = await request(port, 'GET', path)
    assert.equal(res.status, 303, path)
    assert.equal(res.headers.location, path === '/' ? '/auth/login' : `/auth/login?next=${encodeURIComponent(path)}`)
  }
  assert.equal((await request(port, 'GET', '/api/settings')).status, 401)
  assert.equal((await request(port, 'GET', '/api/mcp')).status, 401)
  assert.equal((await request(port, 'GET', '/api/models')).status, 401)
  assert.equal((await request(port, 'GET', '/api/model-library')).status, 401)
  assert.equal((await request(port, 'GET', '/api/model-library/avatar?author=fixture')).status, 401)
  assert.equal((await request(port, 'GET', '/api/providers')).status, 401)
  assert.equal((await request(port, 'POST', '/api/providers', { body: '{}', headers: { 'content-type': 'application/json' } })).status, 401)
  for (const path of ['/api/catalog', '/api/catalog/icon', '/api/mcp-config']) {
    assert.equal((await request(port, 'GET', path)).status, 401, path)
  }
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
  for (const path of ['/', '/solution', '/settings', '/orchestrator', '/agents', '/mcp?tab=installed', '/tools', '/memory', '/models']) {
    const res = await request(port, 'GET', path, { cookie: session.cookie })
    assert.equal(res.status, 200, path)
  }
  assert.equal((await request(port, 'GET', '/api/settings', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'GET', '/api/mcp', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'GET', '/api/models', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'GET', '/api/providers', { cookie: session.cookie })).status, 200)
  assert.equal((await request(port, 'POST', '/api/mcp', { cookie: session.cookie, origin: 'http://untrusted.invalid', body: '{}' })).status, 403)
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
  assert.equal((await request(port, 'GET', '/api/mcp', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/api/providers', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/api/model-library', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'POST', '/api/providers', {
    cookie: viewer.cookie, body: '{}', headers: { 'content-type': 'application/json' },
  })).status, 403)
  for (const path of ['/models', '/mcp?tab=installed', '/api/catalog', '/api/catalog/icon', '/api/mcp-config']) {
    assert.equal((await request(port, 'GET', path, { cookie: viewer.cookie })).status, 403, path)
  }
  const viewerCatalog = await request(port, 'GET', '/api/models', { cookie: viewer.cookie })
  assert.equal(viewerCatalog.status, 200)
  assert.equal(JSON.parse(viewerCatalog.body).models[0].providerId, 'local-llama')
  assert.equal((await request(port, 'POST', '/api/settings', {
    cookie: viewer.cookie, body: '{}', headers: { 'content-type': 'application/json' },
  })).status, 403)
  assert.equal((await request(port, 'POST', '/login', { cookie: viewer.cookie })).status, 403)
  assert.equal((await request(port, 'GET', '/', { cookie: viewer.cookie })).status, 200)
  const viewerSession = JSON.parse((await request(port, 'GET', '/auth/session', { cookie: viewer.cookie })).body)
  assert.equal(viewerSession.user.role, 'user')
})

test('persistent chat HTTP isolates owners and streams, restores context and preserves branches', async t => {
  const harness = await makeService(t)
  const secret = 'synthetic-history-credential'
  process.env.MCP_SECRET_HISTORY_TEST = secret
  t.after(() => { delete process.env.MCP_SECRET_HISTORY_TEST })
  const raw = new DatabaseSync(harness.config.dbPath)
  raw.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    SELECT 'viewer-history', 'viewerhistory', 'Viewer', password_hash, 'user', 1, 1, 1, NULL FROM users WHERE username='admin'`)
  raw.close()
  const invocations: Array<{ prompt: string; context: unknown; allowTools: boolean }> = []
  let release!: () => void
  const generate: Generate = async ({ prompt, context, allowTools, emit, signal }) => {
    invocations.push({ prompt, context, allowTools })
    emit({ type: 'text', text: `Respuesta a ${prompt}` })
    if (prompt === 'Salida truncada') return { stopReason: 'maxTokens', context: [] }
    if (['Árbol inicial', 'Turno para detener', 'Turno para eliminar'].includes(prompt) && allowTools) {
      await new Promise<void>((resolve, reject) => {
        release = resolve
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    if (allowTools) {
      emit({ type: 'tool', id: 'fixture-tool', name: 'lookup', input: { topic: 'fixture', password: 'sensitive fixture value' } })
      emit({ type: 'toolEnd', id: 'fixture-tool', ok: true, result: [
        { text: JSON.stringify({ message: 'Resultado MCP de prueba', token: 'sensitive fixture value' }) },
      ] })
      emit({ type: 'text', text: ' Avance: synthetic-history-' })
      emit({ type: 'text', text: 'credential' })
    }
    return { stopReason: 'endTurn', context: [
      { role: 'user', content: [{ text: prompt }] },
      { role: 'assistant', content: [{ text: `Respuesta a ${prompt}` }] },
    ] }
  }
  const first = await startServer(t, harness.service, { generate })
  let port = first.port
  const owner = (await login(port, harness.password)).cookie
  const otherDevice = (await login(port, harness.password)).cookie
  const viewer = (await login(port, harness.password, { username: 'viewerhistory' })).cookie
  assert.ok(owner && otherDevice && viewer)
  const path = '/api/conversations'
  const post = (payload: Record<string, unknown>, cookie = owner) => request(port, 'POST', path, {
    cookie, body: JSON.stringify(payload), headers: { 'content-type': 'application/json' },
  })
  const get = (query = '', cookie = owner) => request(port, 'GET', path + query, { cookie })
  const read = async (query = '', cookie = owner) => {
    const res = await get(query, cookie)
    assert.equal(res.status, 200, res.body)
    return JSON.parse(res.body)
  }
  async function send(prompt: string, id?: string) {
    const res = await post({ action: 'send', requestId: randomUUID(), id, prompt })
    assert.equal(res.status, 202, res.body)
    return JSON.parse(res.body) as { id: string; conversationId: string; messageId: string }
  }
  assert.equal((await get('', '')).status, 401)
  assert.deepEqual((await read()).items, [])
  const payload = { action: 'send', requestId: randomUUID(), prompt: 'Árbol inicial' }
  const accepted = await post(payload)
  assert.equal(accepted.status, 202, accepted.body)
  const a = JSON.parse(accepted.body)
  assert.deepEqual(JSON.parse((await post(payload)).body), a)
  assert.equal((await post({ action: 'send', requestId: randomUUID(), prompt: 'Ocupado' })).status, 409)
  assert.equal((await get(`?id=${a.conversationId}`, viewer)).status, 404)
  assert.equal((await request(port, 'GET', `/events?conversation=${a.conversationId}`, { cookie: viewer })).status, 404)
  assert.equal((await post({ action: 'cancel', id: a.conversationId, messageId: a.messageId }, viewer)).status, 404)
  assert.equal((await post({ action: 'delete', id: a.conversationId }, viewer)).status, 404)
  assert.deepEqual((await read('?q=arbol', viewer)).items, [])
  const streamUrl = `/events?conversation=${a.conversationId}`
  const early = await firstSseEvent(port, otherDevice, 3000, streamUrl)
  assert.equal(early.type, 'snapshot')
  assert.equal((early.turns as { state: string }[])[0].state, 'generating')
  const observer = await openSse(port, owner, streamUrl)
  let received = ''
  observer.res.setEncoding('utf8').on('data', chunk => { received += chunk })
  release()
  for (let attempt = 0; attempt < 25 && !received.includes('"terminal"'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  observer.close()
  assert.match(received, /"type":"terminal"/)
  assert.match(received, new RegExp(a.id))
  assert.doesNotMatch(received, /synthetic-history-|sensitive fixture value/)
  const saved = await read(`?id=${a.conversationId}`, otherDevice)
  assert.equal(saved.turns[0].state, 'completed')
  assert.match(JSON.stringify(saved.turns[0].events), /Resultado MCP de prueba/)
  assert.match(JSON.stringify(saved.turns[0].events), /credencial oculta/)
  assert.doesNotMatch(JSON.stringify(saved.turns[0].events), /synthetic-history-|sensitive fixture value/)
  assert.equal((await read('?q=arbol')).items[0].title, 'Árbol inicial')
  assert.equal((await read('?q=respuesta')).items[0].id, a.conversationId)

  const b = await send('Segundo chat')
  assert.deepEqual(invocations.at(-1)?.context, [])
  await send('Continuación', a.conversationId)
  assert.match(JSON.stringify(invocations.at(-1)?.context), /Árbol inicial/)
  assert.doesNotMatch(JSON.stringify(invocations.at(-1)?.context), /Segundo chat/)
  assert.equal((await post({ action: 'rename', id: a.conversationId, title: 'Título privado' })).status, 204)
  assert.equal((await read('?q=titulo')).items[0].title, 'Título privado')
  assert.equal((await post({ action: 'archive', id: a.conversationId })).status, 204)
  assert.equal((await read('?archived=1')).items[0].id, a.conversationId)
  assert.equal((await post({ action: 'send', id: a.conversationId, requestId: randomUUID(), prompt: 'Archivado' })).status, 409)
  assert.equal((await post({ action: 'restore', id: a.conversationId })).status, 204)
  for (const action of ['edit', 'regenerate']) {
    const edited = await post({ action, requestId: randomUUID(), id: a.conversationId,
      userId: saved.turns[0].userId, prompt: 'Mensaje corregido' })
    assert.equal(edited.status, 202, edited.body)
    const branch = await read(`?id=${JSON.parse(edited.body).conversationId}`)
    assert.equal(branch.conversation.originId, a.conversationId)
    assert.equal(branch.turns.length, 1)
    assert.equal(branch.turns[0].prompt, action === 'edit' ? 'Mensaje corregido' : 'Árbol inicial')
    assert.equal(invocations.at(-1)?.allowTools, false)
    assert.deepEqual(invocations.at(-1)?.context, [])
  }
  assert.equal((await read(`?id=${a.conversationId}`)).turns.length, 2)
  const stopping = await send('Turno para detener', b.conversationId)
  assert.equal((await post({ action: 'cancel', id: b.conversationId, messageId: stopping.messageId }, otherDevice)).status, 204)
  assert.equal((await read(`?id=${b.conversationId}`)).turns.at(-1).state, 'cancelled')
  await send('Salida truncada', b.conversationId)
  const incomplete = (await read(`?id=${b.conversationId}`)).turns.at(-1)
  assert.equal(incomplete.state, 'error')
  assert.match(incomplete.error, /límite de salida/)
  assert.match(JSON.stringify(incomplete.events), /Salida truncada/)
  const deleting = await send('Turno para eliminar')
  assert.equal((await post({ action: 'delete', id: deleting.conversationId })).status, 204)
  assert.equal((await get(`?id=${deleting.conversationId}`)).status, 404)
  await first.app.close()
  const interrupted = harness.service.conversations()
  const interruptedRun = interrupted.begin('viewer-history', randomUUID(), 'Interrupción de prueba')
  interrupted.write(interruptedRun, 'generating', [{ type: 'text', text: 'Avance recuperable' }])
  const reopened = AuthService.open(harness.config, () => harness.clock.now)
  const second = await startServer(t, reopened, { generate })
  t.after(() => reopened.close())
  port = second.port
  const restored = await read(`?id=${a.conversationId}`, otherDevice)
  assert.equal(restored.conversation.title, 'Título privado')
  assert.equal(restored.turns.length, 2)
  const recovered = await read(`?id=${interruptedRun.conversationId}`, viewer)
  assert.equal(recovered.turns[0].state, 'interrupted')
  assert.match(JSON.stringify(recovered.turns[0].events), /Avance recuperable/)
})

test('model library exposes only anonymous Hub metadata to administrators and leaves inference selections intact', async t => {
  const { service, password } = await makeService(t)
  const calls: string[] = []
  const revision = 'a'.repeat(40)
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    calls.push(String(input))
    assert.equal(new Headers(options?.headers).has('authorization'), false)
    assert.equal(new Headers(options?.headers).has('cookie'), false)
    const pathname = new URL(String(input)).pathname
    if (pathname.endsWith('/revision/HEAD')) return Response.json({ id: 'fixture/test', sha: revision, gated: 'manual', private: false })
    if (pathname.endsWith(`/tree/${revision}`)) return Response.json([{ type: 'file', path: 'model.Q4_K_M.gguf', size: 1024 }])
    return Response.json([{ id: 'fixture/test', gated: 'manual', private: false }])
  })
  const { port } = await startServer(t, service, { modelLibrary: new ModelLibrary(':memory:', { provider }) })
  const pagePath = '/models?tab=explore&model=fixture%2Ftest'
  const unauthenticated = await request(port, 'GET', pagePath)
  assert.equal(unauthenticated.status, 303)
  assert.equal(new URLSearchParams(unauthenticated.headers.location?.split('?')[1]).get('next'), pagePath)
  const { cookie, res: signedIn } = await login(port, password, { next: pagePath })
  assert.equal(signedIn.headers.location, pagePath)
  const path = '/api/model-library?q=fixture%2Ftest'
  const current = await request(port, 'GET', '/api/models', { cookie })
  const page = await request(port, 'GET', path, { cookie, headers: { authorization: 'Bearer local-only' } })
  assert.equal(page.status, 200)
  assert.equal(JSON.parse(page.body).data[0].visibility, 'restricted')
  assert.equal(calls.length, 1)
  assert.equal((await request(port, 'GET', path, { cookie })).status, 200)
  assert.equal(calls.length, 1)
  assert.equal((await request(port, 'POST', path, { cookie, origin: 'http://untrusted.example' })).status, 403)
  assert.equal((await request(port, 'GET', path, { cookie, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await request(port, 'POST', path, { cookie })).status, 200)
  assert.equal(calls.length, 2)
  assert.equal((await request(port, 'GET', '/api/model-library?q=hf_abcdefghijklmnopqrstuvxyz', { cookie })).status, 400)
  assert.equal(calls.length, 2)
  const detail = await request(port, 'GET', '/api/model-library?view=model&id=fixture%2Ftest', { cookie })
  assert.equal(detail.status, 200)
  assert.equal(JSON.parse(detail.body).data.revision, revision)
  const filePath = '/api/model-library?view=files&id=fixture%2Ftest&revision='
  assert.equal((await request(port, 'GET', `${filePath}main`, { cookie })).status, 400)
  const files = await request(port, 'GET', filePath + revision, { cookie })
  assert.equal(files.status, 200)
  assert.equal(JSON.parse(files.body).data.files[0].quantization, 'Q4_K_M')
  assert.equal(calls.length, 4)
  assert.equal((await request(port, 'GET', '/api/models', { cookie })).body, current.body)
})

test('provider administration, per-conversation model selection and response metadata preserve history without exposing secrets', async t => {
  const harness = await makeService(t)
  const secret = 'synthetic-provider-http-secret'
  process.env.MODEL_SECRET_PROVIDER_HTTP = secret
  t.after(() => { delete process.env.MODEL_SECRET_PROVIDER_HTTP })

  const ollamaRequests: Array<{ path: string; auth?: string }> = []
  const ollama = createServer(async (request, response) => {
    let payload = ''
    for await (const chunk of request) payload += chunk
    ollamaRequests.push({ path: request.url ?? '', auth: request.headers.authorization })
    if (request.headers.authorization !== `Bearer ${secret}`) {
      return response.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    }
    const reply = (body: unknown) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (request.url === '/api/version') return reply({ version: '0.6.0' })
    if (request.url === '/api/tags') return reply({ models: [{ name: 'qwen:latest' }, { name: 'llava:latest' }] })
    if (request.url === '/api/show') {
      const { model } = JSON.parse(payload) as { model: string }
      return reply(model === 'qwen:latest'
        ? { capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 32768 } }
        : { capabilities: ['completion', 'vision'] })
    }
    return response.writeHead(404).end()
  })
  await new Promise<void>((resolve, reject) => {
    ollama.once('error', reject)
    ollama.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve) => { ollama.closeAllConnections?.(); ollama.close(() => resolve()) }))
  const ollamaAddress = ollama.address() as AddressInfo
  const ollamaOrigin = `http://127.0.0.1:${ollamaAddress.port}`

  const raw = new DatabaseSync(harness.config.dbPath)
  raw.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    SELECT 'viewer-models', 'viewermodels', 'Viewer', password_hash, 'user', 1, 1, 1, NULL FROM users WHERE username='admin'`)
  raw.close()

  const invocations: Array<{ prompt: string; modelId: string; providerKind: string; apiKey?: string; hasTools: string }> = []
  const generate: Generate = async ({ prompt, model, emit }) => {
    invocations.push({
      prompt, modelId: model.modelId, providerKind: model.providerKind,
      ...(model.apiKey ? { apiKey: model.apiKey } : {}), hasTools: model.capabilities.tools,
    })
    emit({ type: 'text', text: `Respuesta de ${model.modelId} sin filtraciones ${secret}` })
    return {
      stopReason: 'endTurn',
      context: [
        { role: 'user', content: [{ text: prompt }] },
        { role: 'assistant', content: [{ text: `Respuesta de ${model.modelId}` }] },
      ],
      metadata: {
        usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
        contextTokens: 64,
        projectedContextTokens: 72,
        latencyMs: 9,
      },
    }
  }
  const { port } = await startServer(t, harness.service, { generate })
  const admin = await login(port, harness.password)
  const viewer = await login(port, harness.password, { username: 'viewermodels' })
  const postProviders = (payload: Record<string, unknown>, cookie = admin.cookie) => request(port, 'POST', '/api/providers', {
    cookie, body: JSON.stringify(payload), headers: { 'content-type': 'application/json' },
  })
  const postConversations = (payload: Record<string, unknown>, cookie = viewer.cookie) => request(port, 'POST', '/api/conversations', {
    cookie, body: JSON.stringify(payload), headers: { 'content-type': 'application/json' },
  })
  const readConversation = async (id: string, cookie = viewer.cookie) => {
    const response = await request(port, 'GET', `/api/conversations?id=${id}`, { cookie })
    assert.equal(response.status, 200, response.body)
    return JSON.parse(response.body)
  }
  const waitDone = async (id: string) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const snapshot = await readConversation(id)
      const last = snapshot.turns.at(-1)
      if (last && last.state !== 'pending' && last.state !== 'generating') return snapshot
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error('Timed out waiting for generated turn')
  }

  // Administrators create, test and discover providers; credentials never leave the server.
  const createdResponse = await postProviders({
    action: 'create', name: 'Ollama Fixture', kind: 'ollama', baseUrl: `${ollamaOrigin}/v1`,
    enabled: true, externalAuthorized: false, apiKeyEnv: 'MODEL_SECRET_PROVIDER_HTTP',
  })
  assert.equal(createdResponse.status, 201, createdResponse.body)
  const created = JSON.parse(createdResponse.body)
  assert.equal(created.id, 'ollama-fixture')
  assert.equal(created.baseUrl, ollamaOrigin)
  assert.equal(created.hasApiKey, true)
  assert.equal(created.apiKeyEnv, 'MODEL_SECRET_PROVIDER_HTTP')
  assert.equal(createdResponse.body.includes(secret), false)
  assert.equal('metadata' in created, false)

  const invalidProvider = await postProviders({ action: 'create', name: 'Bad', kind: 'ollama', baseUrl: 'http://169.254.169.254' })
  assert.equal(invalidProvider.status, 400)
  assert.equal(invalidProvider.body.includes(secret), false)

  const tested = await postProviders({ action: 'test', id: 'ollama-fixture' })
  assert.equal(tested.status, 200, tested.body)
  assert.match(JSON.parse(tested.body).detail, /Ollama 0\.6\.0 listo/)
  assert.equal(tested.body.includes(secret), false)
  const discovered = await postProviders({ action: 'discover', id: 'ollama-fixture' })
  assert.equal(discovered.status, 200, discovered.body)
  assert.equal(JSON.parse(discovered.body).discovered, 2)
  assert.equal(discovered.body.includes(secret), false)
  assert.equal(ollamaRequests.some((entry) => entry.auth !== `Bearer ${secret}`), false)
  assert.ok(ollamaRequests.some((entry) => entry.path === '/api/tags'))
  assert.ok(ollamaRequests.some((entry) => entry.path === '/api/show'))

  const manual = await postProviders({
    action: 'add-model', providerId: 'ollama-fixture', modelId: 'manual-model', displayName: 'Manual',
    enabled: true,
    capabilities: { status: 'declared', tools: 'supported', vision: 'unknown', contextWindow: 4096 },
    parameters: { temperature: 0.3, maxTokens: 128 },
  })
  assert.equal(manual.status, 201, manual.body)
  assert.equal(JSON.parse(manual.body).source, 'manual')

  const listed = await request(port, 'GET', '/api/providers', { cookie: admin.cookie })
  assert.equal(listed.status, 200)
  assert.equal(listed.body.includes(secret), false)
  assert.equal(listed.body.includes('synthetic-provider'), false)
  const publicCatalog = await request(port, 'GET', '/api/models', { cookie: viewer.cookie })
  assert.equal(publicCatalog.status, 200)
  assert.equal(publicCatalog.body.includes(secret), false)
  const catalog = JSON.parse(publicCatalog.body)
  assert.equal(catalog.models.some((model: { modelId: string }) => model.modelId === 'qwen:latest'), true)
  assert.deepEqual(catalog.default, { providerId: 'local-llama', modelId: 'local-lfm' })
  for (const model of catalog.models) {
    assert.deepEqual(Object.keys(model).sort(), ['capabilities', 'modelDisplayName', 'modelId', 'parameters', 'providerId', 'providerKind', 'providerName'])
  }

  const setDefault = await postProviders({ action: 'set-default', model: { providerId: 'ollama-fixture', modelId: 'manual-model' } })
  assert.equal(setDefault.status, 200, setDefault.body)
  assert.deepEqual(JSON.parse(setDefault.body).default, { providerId: 'ollama-fixture', modelId: 'manual-model' })

  // Explicit per-conversation selection uses the selected model and stores complete response metadata.
  const firstResponse = await postConversations({
    action: 'send', requestId: randomUUID(), prompt: 'Hola modelo',
    model: { providerId: 'ollama-fixture', modelId: 'qwen:latest' },
  })
  assert.equal(firstResponse.status, 202, firstResponse.body)
  const firstConversation = JSON.parse(firstResponse.body).conversationId
  const firstSnapshot = await waitDone(firstConversation)
  assert.equal(invocations.at(-1)?.modelId, 'qwen:latest')
  assert.equal(invocations.at(-1)?.providerKind, 'ollama')
  assert.equal(invocations.at(-1)?.apiKey, secret)
  assert.equal(invocations.at(-1)?.hasTools, 'supported')
  const firstTurn = firstSnapshot.turns[0]
  assert.equal(firstTurn.state, 'completed')
  assert.deepEqual(firstSnapshot.conversation.modelSelection, { providerId: 'ollama-fixture', modelId: 'qwen:latest' })
  assert.deepEqual(firstTurn.metadata.provider, { id: 'ollama-fixture', name: 'Ollama Fixture', kind: 'ollama' })
  assert.equal(firstTurn.metadata.model.id, 'qwen:latest')
  assert.deepEqual(firstTurn.metadata.parameters, {})
  assert.equal(firstTurn.metadata.stopReason, 'endTurn')
  assert.deepEqual(firstTurn.metadata.usage, { inputTokens: 11, outputTokens: 7, totalTokens: 18 })
  assert.equal(firstTurn.metadata.contextTokens, 64)
  assert.equal(firstTurn.metadata.projectedContextTokens, 72)
  assert.equal(firstTurn.metadata.latencyMs, 9)
  assert.equal(JSON.stringify(firstSnapshot).includes(secret), false)
  assert.equal(JSON.stringify(firstSnapshot).includes(ollamaOrigin), false)
  assert.match(firstTurn.events[0].text, /credencial oculta/)
  assert.doesNotMatch(firstTurn.events[0].text, new RegExp(secret))

  const rejectedPrompt = await postConversations({
    action: 'send', requestId: randomUUID(), prompt: `Mi clave es ${secret}`,
    model: { providerId: 'ollama-fixture', modelId: 'qwen:latest' },
  })
  assert.equal(rejectedPrompt.status, 400)
  assert.equal(rejectedPrompt.body.includes(secret), false)
  assert.equal(invocations.length, 1)

  // A new conversation without an explicit selection follows the server default.
  const defaultResponse = await postConversations({ action: 'send', requestId: randomUUID(), prompt: 'Hola predeterminado' })
  assert.equal(defaultResponse.status, 202, defaultResponse.body)
  const defaultConversation = JSON.parse(defaultResponse.body).conversationId
  const defaultSnapshot = await waitDone(defaultConversation)
  assert.equal(invocations.at(-1)?.modelId, 'manual-model')
  assert.equal(defaultSnapshot.conversation.modelSelection, null)
  assert.deepEqual(defaultSnapshot.turns[0].metadata.parameters, { temperature: 0.3, maxTokens: 128 })
  assert.equal(defaultSnapshot.turns[0].metadata.model.displayName, 'Manual')

  // Changing the model keeps history; unavailable selections fail explicitly without fallback.
  const changed = await postConversations({
    action: 'model', id: firstConversation, model: { providerId: 'ollama-fixture', modelId: 'llava:latest' },
  })
  assert.equal(changed.status, 204)
  const afterChange = await readConversation(firstConversation)
  assert.equal(afterChange.turns.length, 1)
  assert.deepEqual(afterChange.conversation.modelSelection, { providerId: 'ollama-fixture', modelId: 'llava:latest' })
  const secondTurn = await postConversations({ action: 'send', requestId: randomUUID(), id: firstConversation, prompt: 'Segundo turno' })
  assert.equal(secondTurn.status, 202, secondTurn.body)
  const twoTurns = await waitDone(firstConversation)
  assert.equal(invocations.at(-1)?.modelId, 'llava:latest')
  assert.equal(invocations.at(-1)?.hasTools, 'unsupported')
  assert.equal(twoTurns.turns.length, 2)
  assert.equal(twoTurns.turns[0].metadata.model.id, 'qwen:latest')
  assert.equal(twoTurns.turns[1].metadata.model.id, 'llava:latest')

  const removedModel = await postProviders({ action: 'delete-model', providerId: 'ollama-fixture', modelId: 'llava:latest' })
  assert.equal(removedModel.status, 204)
  const beforeUnavailable = invocations.length
  const unavailable = await postConversations({ action: 'send', requestId: randomUUID(), id: firstConversation, prompt: 'Sin modelo' })
  assert.equal(unavailable.status, 409)
  assert.match(unavailable.body, /ya no está disponible/)
  assert.equal(invocations.length, beforeUnavailable)
  const unavailableSelection = await postConversations({
    action: 'model', id: firstConversation, model: { providerId: 'ollama-fixture', modelId: 'llava:latest' },
  })
  assert.equal(unavailableSelection.status, 409)

  const removedProvider = await postProviders({ action: 'delete', id: 'ollama-fixture' })
  assert.equal(removedProvider.status, 204)
  const afterDeleteProviders = JSON.parse((await request(port, 'GET', '/api/providers', { cookie: admin.cookie })).body)
  assert.equal(afterDeleteProviders.providers.some((provider: { id: string }) => provider.id === 'ollama-fixture'), false)
  assert.equal(afterDeleteProviders.catalog.models.some((model: { providerId: string }) => model.providerId === 'ollama-fixture'), false)
  assert.equal(afterDeleteProviders.preferences.default, null)
  const historyAfterDelete = await readConversation(firstConversation)
  assert.equal(historyAfterDelete.turns.length, 2)
  assert.equal(historyAfterDelete.turns[0].metadata.provider.name, 'Ollama Fixture')
  assert.equal(historyAfterDelete.turns[0].metadata.model.id, 'qwen:latest')
  assert.equal(historyAfterDelete.turns[1].metadata.model.id, 'llava:latest')
  const defaultHistory = await readConversation(defaultConversation)
  assert.equal(defaultHistory.turns[0].metadata.provider.name, 'Ollama Fixture')
  assert.equal(defaultHistory.turns[0].metadata.model.id, 'manual-model')
  const noDefault = await postConversations({ action: 'send', requestId: randomUUID(), prompt: 'Sin predeterminado' })
  assert.equal(noDefault.status, 409)
  assert.match(noDefault.body, /No hay un modelo predeterminado disponible/)
  assert.equal(invocations.length, beforeUnavailable)
})

test('conversation and message pages use stable cursors without loading all history', async t => {
  const harness = await makeService(t)
  const store = harness.service.conversations(() => harness.clock.now)
  const session = await harness.service.login({ username: 'admin', password: harness.password, ip: '127.0.0.1', remember: false })
  assert.ok(session.ok)
  const owner = harness.service.getSession(session.token)!.user.id
  const first = store.begin(owner, randomUUID(), 'Historial largo')
  store.write(first, 'completed', [])
  for (let i = 0; i < 27; i++) {
    const separate = store.begin(owner, randomUUID(), `Chat ${i}`)
    store.write(separate, 'completed', [])
    const continuation = store.begin(owner, randomUUID(), `Mensaje ${i}`, first.conversationId)
    store.write(continuation, 'completed', [])
  }
  const list = store.list(owner, false, '')
  assert.equal(list.items.length, 25)
  assert.ok(list.cursor)
  const next = store.list(owner, false, '', list.cursor)
  assert.equal(new Set([...list.items, ...next.items].map(item => item.id)).size, 28)
  const thread = store.thread(owner, first.conversationId)
  assert.equal(thread.turns.length, 25)
  assert.equal(thread.before, 4)
  assert.deepEqual(store.thread(owner, first.conversationId, thread.before).turns.map(item => item.position), [1, 2, 3])
})

test('catalog administration is independent from per-installation edits and permissions', async t => {
  const harness = await makeService(t)
  const catalog = new McpCatalog(':memory:')
  const { port } = await startServer(t, harness.service, { catalog })
  const { cookie } = await login(port, harness.password)
  const post = (path: string, payload: unknown, origin?: string) => request(port, 'POST', path, {
    cookie, origin, body: JSON.stringify(payload), headers: { 'content-type': 'application/json' },
  })
  const get = async (path: string) => JSON.parse((await request(port, 'GET', path, { cookie })).body)
  const fallback = await request(port, 'GET', '/api/catalog/icon?name=io.test%2Fmissing', { cookie })
  assert.equal(fallback.status, 200)
  assert.match(String(fallback.headers['content-type']), /^image\/svg\+xml/)
  assert.match(fallback.body, /width="1" height="1"/)
  const original = process.env.MCP_TRUSTED_ORIGINS
  process.env.MCP_TRUSTED_ORIGINS = 'https://fixture.example.invalid'
  t.after(() => {
    if (original === undefined) delete process.env.MCP_TRUSTED_ORIGINS
    else process.env.MCP_TRUSTED_ORIGINS = original
    rmSync('.agent-settings.json', { force: true })
  })
  const server = { name: 'Fixture', description: '', transport: 'http', enabled: false, url: 'https://fixture.example.invalid/mcp', headers: {} }
  assert.equal((await post('/api/mcp-config', { action: 'add', id: 'fixture', config: server })).status, 204)
  assert.deepEqual((await get('/api/mcp-config')).config.tools, {})
  assert.equal((await post('/api/mcp-config', { action: 'add', id: 'fixture', config: server })).status, 400)
  assert.equal((await post('/api/mcp-config', {
    action: 'add', id: 'unsafe', config: { ...server, headers: { authorization: 'fixture-raw-secret' } },
  })).status, 400)
  assert.equal((await post('/api/mcp-config', { action: 'permission', id: 'fixture', tool: 'lookup', target: '', allowed: true })).status, 400)
  const config = {
    ...defaultConfig(), mcpServers: { fixture: server }, tools: { fixture: ['lookup'] },
    subagents: [{ name: 'editor', description: 'Edits drafts', prompt: 'Review', tools: { fixture: ['lookup'] } }],
  }
  assert.equal((await post('/api/settings', config)).status, 204)
  assert.equal((await post('/api/mcp-config', { action: 'edit', id: 'fixture', newId: 'library', config: server })).status, 204)
  assert.deepEqual((await get('/api/mcp-config')).config.tools, { library: ['lookup'] })
  assert.equal((await post('/api/catalog', { action: 'clear', confirmed: true }, 'http://untrusted.invalid')).status, 403)
  assert.equal((await post('/api/catalog', { action: 'clear' })).status, 409)
  const before = await get('/api/mcp-config')
  assert.equal((await post('/api/catalog', { action: 'interval', minutes: 15 })).status, 200)
  assert.equal((await post('/api/catalog', { action: 'clear', confirmed: true })).status, 200)
  assert.equal((await get('/api/catalog?status=1')).interval, 15)
  assert.deepEqual(await get('/api/mcp-config'), before)
  assert.equal((await post('/api/mcp-config', { action: 'enable', id: 'library', enabled: true })).status, 204)
  assert.equal((await get('/api/mcp')).library.state, 'configured')
  assert.equal((await post('/api/mcp-config', { action: 'remove', id: 'library' })).status, 204)
  const after = (await get('/api/mcp-config')).config
  assert.deepEqual(after.tools, {})
  assert.deepEqual(after.subagents[0].tools, {})
})

test('authenticated HTTP stays responsive during a catalog worker write', async t => {
  const harness = await makeService(t)
  const script = join(harness.dir, 'catalog-worker.mjs')
  writeFileSync(script, `
    import { parentPort, workerData } from 'node:worker_threads'
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(workerData.path)
    db.exec('BEGIN IMMEDIATE; UPDATE catalog SET updated=updated')
    parentPort.postMessage({ phase: 'publishing' })
    const until = Date.now() + 1500
    while (Date.now() < until) {}
    db.exec('COMMIT')
    db.close()
    parentPort.postMessage({ error: '' })
  `)
  const catalog = new McpCatalog(join(harness.dir, 'catalog.sqlite3'), { workerUrl: pathToFileURL(script) })
  catalog.startInWorker()
  const pending = catalog.synchronize(true)
  const { port } = await startServer(t, harness.service, { catalog })
  const session = await login(port, harness.password)
  const start = performance.now()
  const result = await request(port, 'GET', '/api/catalog', { cookie: session.cookie })
  const elapsed = performance.now() - start
  assert.equal(result.status, 200)
  assert.equal(JSON.parse(result.body).status.syncing, true)
  assert.ok(elapsed < 1000, `HTTP request took ${elapsed}ms during a 1500ms write`)
  await pending
})

test('the catalog opens after SQLite releases its startup write lock without restarting HTTP', async t => {
  const harness = await makeService(t)
  const catalogPath = join(harness.dir, 'locked-catalog.sqlite3')
  const publishedAt = new Date().toISOString()
  const catalog = new McpCatalog(catalogPath, { send: async () => Response.json({
    servers: [{
      server: { name: 'io.test/cached', version: '1', description: 'Cached entry' },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true, publishedAt, updatedAt: publishedAt } },
    }],
    metadata: { count: 1 },
  }) })
  await catalog.synchronize()
  await catalog.close()
  const holder = new DatabaseSync(catalogPath)
  try {
    holder.exec('PRAGMA journal_mode=WAL; DROP INDEX catalog_by_name; BEGIN IMMEDIATE;')
    const { port } = await startServer(t, harness.service, { catalogPath })
    const { cookie } = await login(port, harness.password)
    const blocked = await request(port, 'GET', '/api/catalog', { cookie })
    assert.equal(blocked.status, 503)
    assert.equal(blocked.headers['retry-after'], '2')
    assert.equal((await request(port, 'GET', '/', { cookie })).status, 200)
    holder.exec('ROLLBACK')

    for (let attempt = 0; attempt < 25; attempt++) {
      const recovered = await request(port, 'GET', '/api/catalog', { cookie })
      if (recovered.status === 200) {
        assert.equal(JSON.parse(recovered.body).entries[0].name, 'io.test/cached')
        return
      }
      assert.equal(recovered.status, 503)
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    assert.fail('The catalog did not reopen after the SQLite lock was released')
  } finally { holder.close() }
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

test('a draft stream starts empty without creating a conversation or calling a legacy route', async (t) => {
  const harness = await makeService(t)
  const { port } = await startServer(t, harness.service)
  const session = await login(port, harness.password)
  const event = await firstSseEvent(port, session.cookie)
  assert.equal(event.type, 'reset')
  assert.equal(event.coros, false)
  const history = await request(port, 'GET', '/api/conversations', { cookie: session.cookie })
  assert.deepEqual(JSON.parse(history.body).items, [])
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
  for (const page of [index, settings]) {
    assert.match(page.body, /id="sidebar"/)
    assert.match(page.body, /<section[^>]+id="mcp-library"/)
    assert.doesNotMatch(page.body, /id="workspace-settings"/)
  }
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
  assert.doesNotMatch(settingsHtml, /method="post" action="\/auth\/logout"/)
})
