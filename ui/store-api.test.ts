import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { text } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'

import { loadAuthConfig } from '../src/auth/config.ts'
import { AuthService } from '../src/auth/service.ts'
import { ManagedLlamaError, type ManagedLlamaLease, type ManagedLlamaStatus } from '../src/managed-llama.ts'
import { createApp, PAGE_CSP, type AppOptions } from './app.ts'

const route = '/api/model-store'
const host = '127.0.0.1:4321'
const origin = `http://${host}`
const password = 'synthetic administrator test password'
const ok = { status: 200, body: '{"ok":true}' }
const error = (status: number, code: string) => ({ status, body: JSON.stringify({ error: code }) })
const empty = {
  enabled: false, models: [], downloads: [], storage: { total: 0, available: 0, used: 0, partial: 0, limit: null },
  runtime: { enabled: false, activeId: null, busy: false },
}

async function fixture(t: TestContext, options: Omit<AppOptions, 'authService'> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'managed-store-http-'))
  const config = loadAuthConfig({ STRANDS_DB_PATH: join(root, 'auth.sqlite3') })
  const authService = AuthService.open(config)
  await authService.createInitialAdmin('admin', 'Admin', password)
  const db = new DatabaseSync(config.dbPath)
  try { db.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at, last_login_at)
    SELECT 'viewer-id', 'viewer', 'Viewer', password_hash, 'user', 1, 1, 1, NULL FROM users WHERE username = 'admin'`) }
  finally { db.close() }
  const app = createApp({ authService, spawn: false, ...options })
  const server = createServer(app.listener)
  t.after(async () => {
    try { await app.close() }
    finally {
      server.close(); server.closeAllConnections(); authService.close()
      await rm(root, { recursive: true, force: true })
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  async function http(path: string, body?: string, headers: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string; headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
        headers: { host, ...(body === undefined ? {} : { origin, 'content-type': 'application/json' }), ...headers },
        signal: AbortSignal.timeout(5000) }, async res => {
        try { resolve({ status: res.statusCode!, body: await text(res), headers: res.headers }) }
        catch (error) { reject(error) }
      })
      req.on('error', reject)
      req.end(body)
    })
  }
  async function login(username: string) {
    const result = await http('/auth/login', new URLSearchParams({ username, password }).toString(),
      { 'content-type': 'application/x-www-form-urlencoded' })
    assert.equal(result.status, 303)
    return result.headers['set-cookie']![0].split(';')[0]
  }
  const cookie = await login('admin')
  async function call(payload?: object, headers: Record<string, string> = {}) {
    const { status, body } = await http(route, payload === undefined ? undefined : JSON.stringify(payload), { cookie, ...headers })
    return { status, body }
  }
  return { http, call, login, cookie, app }
}

test('model store is disabled by default and uses the existing admin and origin gates', async t => {
  const { http, call, login } = await fixture(t)
  assert.deepEqual(await call(), { status: 200, body: JSON.stringify(empty) })
  assert.deepEqual(await call({ action: 'quota', limit: 0 }), error(503, 'disabled'))
  const anonymous = await http(route)
  assert.equal(anonymous.status, 401)
  assert.equal(anonymous.body, '{"error":"Authentication required"}')
  const viewer = { cookie: await login('viewer') }
  for (const data of [undefined, { action: 'quota', limit: 0 }]) {
    assert.deepEqual(await call(data, viewer), error(403, 'Administrator role required'))
  }
  assert.deepEqual(await call({ action: 'quota', limit: 0 }, { origin: 'http://example.com' }),
    { status: 403, body: 'Host or Origin not allowed for this server' })
  assert.deepEqual(await call(), { status: 200, body: JSON.stringify(empty) })
})

test('admin actions report real progress and protect preexisting and in-use files; quota survives reopening', async t => {
  const root = await mkdtemp(join(tmpdir(), 'managed-store-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const models = join(root, 'models')
  await mkdir(models, { mode: 0o700 })
  const oldPath = join(models, 'old.gguf')
  const weights = Buffer.from('GGUF synthetic weights')
  await writeFile(oldPath, weights)
  const idFor = (name: string) => createHash('sha256').update(name).digest('hex')
  const oldId = `existing-${idFor('old.gguf')}`
  const repoId = 'sample/models'
  const revision = 'a'.repeat(40)
  const path = 'nested/test-Q4_K_M.gguf'
  const id = idFor(JSON.stringify([repoId, revision, path]))
  const start = { action: 'start', repoId, revision, path }
  let hits = 0
  let attempts = 0
  const send: typeof fetch = async (input, init) => {
    hits++
    if (new URL(String(input)).pathname === `/api/models/${repoId}/tree/${revision}`) {
      return Response.json([{ type: 'file', path, size: weights.length, lfs: { size: weights.length,
        oid: createHash('sha256').update(weights).digest('hex') } }])
    }
    assert.equal(String(input), `https://huggingface.co/${repoId}/resolve/${revision}/${path}`)
    if (++attempts === 1) return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(weights.subarray(0, 5))
      init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true })
    } }))
    assert.equal(new Headers(init?.headers).get('range'), 'bytes=5-')
    return new Response(weights.subarray(5), { status: 206, headers: { 'content-range': `bytes 5-${weights.length - 1}/${weights.length}` } })
  }
  let status: ManagedLlamaStatus = { state: 'idle', modelId: null, leases: 0, error: null }
  let allowed = new Map<string, string>()
  let finishLoad: (() => void) | undefined
  let releases = 0
  let generations = 0
  const alias = 'synthetic-child-alias'
  const key = 'synthetic-child-credential'
  const manager = {
    status: () => status,
    load: async (modelId: string) => {
      assert.ok(allowed.has(modelId))
      await new Promise<void>(resolve => { finishLoad = resolve })
      status = { ...status, state: 'ready', modelId }
      return status
    },
    unload: async () => (status = { ...status, state: 'idle', modelId: null }),
    close: async () => { finishLoad?.(); status = { ...status, state: 'closed', modelId: null } },
    replaceModels: (next: ReadonlyMap<string, string>) => { allowed = new Map(next) },
    lease: (modelId: string, options?: { signal?: AbortSignal }): ManagedLlamaLease => {
      if (status.modelId !== modelId) throw new ManagedLlamaError('not-ready')
      return { modelId, baseUrl: 'http://127.0.0.1:8081/v1', alias, apiKey: key,
        signal: options!.signal!, release: () => { releases++ } }
    },
  }
  const { ModelStoreApi } = await import('./model-store-api.ts')
  const api = new ModelStoreApi({ root: models, fetch: send, manager })
  const { call, http, cookie, app } = await fixture(t, { modelStore: api, generate: async ({ model, emit }) => {
    generations++
    assert.equal(model.modelId, alias)
    assert.equal(model.apiKey, key)
    emit({ type: 'text', text: 'Respuesta sintética.' })
    return { context: [], stopReason: 'endTurn' }
  } })
  const snapshot = async () => {
    const result = await call()
    assert.equal(result.status, 200, result.body)
    for (const privateValue of [root, 'nested/', 'localPath', 'integrity', 'apiKey', 'baseUrl']) {
      assert.ok(!result.body.includes(privateValue), `response exposed ${privateValue}`)
    }
    return JSON.parse(result.body)
  }
  const initial = await snapshot()
  assert.equal(initial.enabled, true)
  assert.deepEqual(initial.models, [{ id: oldId, name: 'old.gguf', bytes: weights.length, deletable: false }])
  assert.deepEqual(initial.downloads, [])
  assert.ok(initial.storage.total >= initial.storage.available)
  assert.equal(initial.storage.used, weights.length)
  assert.deepEqual(initial.runtime, { enabled: true, activeId: null, busy: false })
  assert.deepEqual(await call({ action: 'start', repoId, revision, path, url: 'https://example.com' }), error(400, 'invalid-action'))
  assert.deepEqual(await call({ action: 'quota', limit: -1 }), error(400, 'invalid-quota'))
  assert.deepEqual(await call({ action: 'delete', id: oldId }), error(409, 'unmanaged-model'))
  assert.equal(hits, 0)
  assert.deepEqual((await snapshot()).downloads, [])
  assert.deepEqual(await call({ action: 'quota', limit: weights.length }), ok)
  assert.deepEqual(await call(start), error(409, 'quota-exceeded'))
  assert.equal(hits, 1)
  assert.deepEqual((await snapshot()).downloads, [])
  assert.deepEqual(await call({ action: 'quota', limit: null }), ok)
  assert.deepEqual(await call(start), ok)
  async function waitUntil(check: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return
      await delay(10)
    }
    assert.fail('Timed out waiting for fixture state')
  }
  await waitUntil(async () => (await snapshot()).downloads[0]?.received === 5)
  const downloading = (await snapshot()).downloads[0]
  assert.ok(downloading.speed > 0)
  assert.deepEqual(downloading, { id, name: 'test-Q4_K_M.gguf', state: 'downloading', received: 5,
    total: weights.length, speed: downloading.speed, resumable: false })
  assert.deepEqual(await call({ action: 'load', id }), error(409, 'model-not-ready'))
  assert.deepEqual(await call({ action: 'cancel', id }), ok)
  assert.deepEqual((await snapshot()).downloads[0], { ...downloading, state: 'paused', speed: 0, resumable: true })
  assert.deepEqual(await call({ action: 'resume', id }), ok)
  await waitUntil(async () => (await snapshot()).downloads[0]?.state === 'completed')
  assert.deepEqual((await snapshot()).models[1], { id, name: 'test-Q4_K_M.gguf', bytes: weights.length,
    quantization: 'Q4_K_M', repoId, deletable: true })
  assert.deepEqual(await call(start), ok)
  assert.equal(attempts, 2)
  const loading = call({ action: 'load', id })
  await waitUntil(() => Boolean(finishLoad))
  assert.equal((await snapshot()).runtime.busy, true)
  assert.deepEqual(await call({ action: 'delete', id }), error(409, 'busy'))
  finishLoad!()
  assert.deepEqual(await loading, ok)
  assert.equal((await snapshot()).runtime.activeId, id)
  assert.equal((await snapshot()).models[1].deletable, false)
  assert.deepEqual(await call({ action: 'delete', id }), error(409, 'active-model'))
  assert.deepEqual(await call({ action: 'unload', id: oldId }), error(409, 'model-not-active'))
  assert.deepEqual(await call({ action: 'unload', id }), ok)
  finishLoad = undefined
  const ref = { providerId: 'managed_llama', modelId: id }
  const catalogResponse = await http('/api/models', undefined, { cookie })
  assert.equal(catalogResponse.status, 200)
  const catalog = JSON.parse(catalogResponse.body)
  assert.equal(catalog.default.providerId, 'local-llama')
  assert.ok(catalog.models.some((entry: typeof ref) => entry.providerId === ref.providerId && entry.modelId === id))
  const sendChat = await http('/api/conversations', JSON.stringify({ action: 'send', model: ref,
    requestId: randomUUID(), prompt: 'Hola' }), { cookie })
  assert.equal(sendChat.status, 202, sendChat.body)
  const conversationId = JSON.parse(sendChat.body).conversationId
  await waitUntil(() => Boolean(finishLoad))
  assert.deepEqual((await snapshot()).runtime, { enabled: true, activeId: null, busy: true })
  assert.deepEqual(await call({ action: 'delete', id }), error(409, 'busy'))
  const continueLoad = finishLoad as (() => void) | undefined
  assert.ok(continueLoad)
  continueLoad()
  let thread: { conversation: { modelSelection: typeof ref }; turns: { state: string; events: { text: string }[] }[] } | undefined
  await waitUntil(async () => {
    const result = await http(`/api/conversations?id=${conversationId}`, undefined, { cookie })
    assert.equal(result.status, 200)
    assert.ok(!result.body.includes(key) && !result.body.includes(alias))
    thread = JSON.parse(result.body) as NonNullable<typeof thread>
    assert.notEqual(thread.turns[0]?.state, 'error', result.body)
    return thread.turns[0]?.state === 'completed' && releases === 1
  })
  assert.deepEqual(thread?.conversation.modelSelection, ref)
  assert.equal(thread?.turns[0].events[0].text, 'Respuesta sintética.')
  assert.equal(generations, 1)
  assert.deepEqual(await call({ action: 'unload', id }), ok)
  assert.deepEqual(await call({ action: 'delete', id }), ok)
  assert.deepEqual((await snapshot()).downloads, [])
  assert.deepEqual([...allowed.keys()], [oldId])
  assert.deepEqual(await readFile(oldPath), weights)
  assert.deepEqual(await call({ action: 'quota', limit: 100 }), ok)
  await app.close()
  assert.equal(status.state, 'closed')
  const reopened = new ModelStoreApi({ root: models })
  try { assert.equal(reopened.snapshot().storage.limit, 100) }
  finally { await reopened.close() }
})

test('auxiliary GGUFs remain listed but cannot be downloaded, registered or loaded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'managed-auxiliary-fixture-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const name = 'model-mmproj.GGUF'
  const source = { repoId: 'sample/models', revision: 'b'.repeat(40), path: 'nested/mtp-Qwen.gguf' }
  const bytes = Buffer.from('GGUF synthetic auxiliary')
  const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
  const directId = `existing-${digest(name)}`
  await writeFile(join(root, name), bytes)
  async function legacy(path: string, status: 'ready' | 'paused') {
    const id = digest(JSON.stringify([source.repoId, source.revision, path]))
    const dir = join(root, '.model-store-v1', id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const payload = join(dir, status === 'ready' ? 'model.gguf' : 'payload.part')
    await writeFile(payload, status === 'ready' ? bytes : bytes.subarray(0, 5))
    const { dev, ino } = await stat(payload, { bigint: true })
    await writeFile(join(dir, 'record.json'), JSON.stringify({ id, size: bytes.length, quantization: null,
      status, error: null, part: { dev: String(dev), ino: String(ino) }, provenance: {
        ...source, path, source: 'hugging-face', integrity: { algorithm: 'sha256', digest: digest(bytes) },
      } }))
    return { id, payload }
  }
  const { id: legacyId, payload } = await legacy(source.path, 'ready')
  const paused = await legacy('nested/legacy.mmproj.gguf', 'paused')
  const idle: ManagedLlamaStatus = { state: 'idle', modelId: null, leases: 0, error: null }
  let registrations: string[] = []
  let loads = 0
  let hits = 0
  const { ModelStoreApi } = await import('./model-store-api.ts')
  const api = new ModelStoreApi({ root, fetch: async () => { hits++; return new Response(bytes) }, manager: {
    status: () => idle, load: async () => { loads++; return idle }, unload: async () => idle, close: async () => {},
    replaceModels: models => { registrations = [...models.keys()] },
    lease: () => { throw new ManagedLlamaError('not-ready') },
  } })
  const { call, http, cookie } = await fixture(t, { modelStore: api })
  const before = await call()
  assert.equal(before.status, 200)
  assert.deepEqual(JSON.parse(before.body).models.map((model: { id: string; deletable: boolean }) => [model.id, model.deletable]),
    [[directId, false], [legacyId, true]])
  assert.deepEqual(JSON.parse(before.body).downloads.find((download: { id: string }) => download.id === paused.id), {
    id: paused.id, name: 'legacy.mmproj.gguf', state: 'paused', received: 5, total: bytes.length, speed: 0, resumable: false,
  })
  assert.deepEqual(registrations, [])
  const catalog = await http('/api/models', undefined, { cookie })
  assert.equal(catalog.status, 200)
  assert.equal(JSON.parse(catalog.body).default.providerId, 'local-llama')
  assert.ok(!JSON.parse(catalog.body).models.some((model: { providerId: string }) => model.providerId === 'managed_llama'))
  assert.deepEqual(await call({ action: 'start', ...source }), error(400, 'auxiliary-model'))
  assert.deepEqual(await call({ action: 'resume', id: paused.id }), error(400, 'auxiliary-model'))
  for (const id of [directId, legacyId]) assert.deepEqual(await call({ action: 'load', id }), error(409, 'auxiliary-model'))
  assert.equal(loads, 0)
  assert.equal(hits, 0)
  assert.deepEqual(await call(), before)
  assert.deepEqual(await readFile(payload), bytes)
  assert.deepEqual(await readFile(paused.payload), bytes.subarray(0, 5))
  assert.deepEqual(await call({ action: 'delete', id: legacyId }), ok)
  assert.deepEqual(await call({ action: 'delete', id: paused.id }), ok)
  assert.deepEqual(await call({ action: 'delete', id: directId }), error(409, 'unmanaged-model'))
  assert.deepEqual(await readFile(join(root, name)), bytes)
})

test('browser runtime assets authenticate, revalidate and scope CSP to participating responses', async t => {
  const { http, cookie } = await fixture(t)
  const rolePath = '/assets/js/gguf-role.js'
  assert.equal((await http(rolePath)).status, 401)
  const role = await http(rolePath, undefined, { cookie })
  assert.equal(role.status, 200)
  assert.match(role.body, /export function ggufAuxiliaryRole/u)
  assert.equal(role.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.equal(role.headers['cache-control'], 'private, no-cache')
  assert.equal((await http(rolePath, undefined, { cookie, 'if-none-match': role.headers.etag! })).status, 304)
  const workerPath = '/assets/js/browser-engine-worker.js'
  assert.equal((await http(workerPath)).status, 401)
  const worker = await http(workerPath, undefined, { cookie })
  assert.equal(worker.status, 200)
  const policy = worker.headers['content-security-policy']
  assert.equal(policy, "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; connect-src 'self'")
  const cached = await http(workerPath, undefined, { cookie, 'if-none-match': worker.headers.etag! })
  assert.equal(cached.status, 304)
  assert.equal(cached.headers['content-security-policy'], policy)
  const wasm = await http('/assets/js/browser-engine-wllama-2.3.7.wasm', undefined, { cookie })
  assert.equal(wasm.status, 200)
  assert.equal(wasm.headers['content-type'], 'application/wasm')
  assert.doesNotMatch(String(wasm.headers['content-security-policy']), /wasm-unsafe-eval|blob:|huggingface/u)
  for (const page of ['/?browser=', '/solution?browser=example', '/models']) {
    const document = await http(page, undefined, { cookie })
    assert.equal(document.status, 200)
    const csp = String(document.headers['content-security-policy'])
    assert.match(csp, /worker-src 'self';/u)
    assert.match(csp, /connect-src 'self' https:\/\/huggingface\.co /u)
    assert.ok(csp.split(/[; ]/).includes('https://us.aws.cdn.hf.co'))
    assert.doesNotMatch(csp, /wasm-unsafe-eval|blob:/u)
  }
  for (const page of ['/', '/solution', '/mcp', '/settings']) {
    assert.equal((await http(page, undefined, { cookie })).headers['content-security-policy'], PAGE_CSP)
  }
  assert.equal((await http('/assets/js/not-allowed.js', undefined, { cookie })).status, 404)
})
