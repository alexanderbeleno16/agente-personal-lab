import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import { migrate, openAuthDb } from '../src/auth/db.ts'
import { MIGRATIONS } from '../src/auth/migrations.ts'
import { discoverProviderModels, testProvider } from '../src/provider-adapters.ts'
import {
  assertUrlNetworkAllowed, classifyAddress, createProviderModelFetch, normalizeCapabilities,
  normalizeParameters, openAiBaseUrl, ProviderError, readLimitedText, readProviderJson,
  resolveProviderSecret, safeProviderRequest, validateApiKeyEnv, validateBaseUrl, validateModelId,
  validateProviderInput, type RuntimeModel,
} from '../src/provider-core.ts'
import { ProviderStore } from '../src/providers.ts'

function tempDir(t: TestContext, prefix = 'personal-ai-providers-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function openStore(t: TestContext) {
  const db = openAuthDb(join(tempDir(t), 'app.sqlite3'), () => 1000)
  t.after(() => { try { db.close() } catch { /* already closed */ } })
  return { db, store: new ProviderStore(db, () => 1000) }
}

async function fixtureServer(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>) {
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    await handler(req, res, body)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  }))
  const address = server.address() as AddressInfo
  return { origin: `http://127.0.0.1:${address.port}`, port: address.port }
}

function json(res: ServerResponse, payload: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload))
}

function setEnv(t: TestContext, key: string, value: string | undefined) {
  const previous = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
}

function lookupOf(addresses: string[]) {
  return async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
}

const providerBase = { enabled: true, externalAuthorized: false, apiKeyEnv: null }

// ---------- Validación, SSRF y transporte ----------

test('address classification, base URL validation and secret references fail closed', () => {
  assert.equal(classifyAddress('127.0.0.1'), 'loopback')
  assert.equal(classifyAddress('127.1.2.3'), 'loopback')
  assert.equal(classifyAddress('10.0.0.5'), 'private')
  assert.equal(classifyAddress('172.16.0.1'), 'private')
  assert.equal(classifyAddress('172.31.255.254'), 'private')
  assert.equal(classifyAddress('192.168.1.50'), 'private')
  assert.equal(classifyAddress('100.64.0.1'), 'private')
  assert.equal(classifyAddress('::1'), 'loopback')
  assert.equal(classifyAddress('fc00::1'), 'private')
  assert.equal(classifyAddress('fd12:3456::1'), 'private')
  assert.equal(classifyAddress('::ffff:127.0.0.1'), 'loopback')
  assert.equal(classifyAddress('::ffff:10.0.0.1'), 'private')
  assert.equal(classifyAddress('8.8.8.8'), 'public')
  assert.equal(classifyAddress('2606:4700:4700::1111'), 'public')
  for (const blocked of ['0.0.0.0', '169.254.169.254', '100.100.100.200', '224.0.0.1', '255.255.255.255',
    '192.0.2.1', '198.18.0.1', '203.0.113.9', '2001:db8::1', 'fe80::1', 'ff02::1', '::', '::ffff:169.254.169.254', 'fd00:ec2::254']) {
    assert.equal(classifyAddress(blocked), 'blocked', blocked)
  }

  assert.equal(validateBaseUrl('llamacpp', 'http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1')
  assert.equal(validateBaseUrl('llamacpp', 'http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1')
  assert.equal(validateBaseUrl('ollama', 'http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434')
  assert.equal(validateBaseUrl('openai-compatible', 'http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1')
  assert.equal(openAiBaseUrl('ollama', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1')
  assert.equal(openAiBaseUrl('llamacpp', 'http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1')

  for (const bad of [
    'ftp://127.0.0.1/model', 'http://user:secret@127.0.0.1:8080', 'http://127.0.0.1:8080/?x=1',
    'http://127.0.0.1:8080/#frag', 'http://169.254.169.254/latest', 'http://[fe80::1]/', 'http://127.0.0.1/a b',
    'http://127.0.0.1/a%5Cb', 'http://127.0.0.1/%ZZ', '', 'not a url',
  ]) {
    assert.throws(() => validateBaseUrl('openai-compatible', bad), ProviderError, bad)
  }

  assert.equal(validateApiKeyEnv(null), null)
  assert.equal(validateApiKeyEnv('MODEL_SECRET_OPENAI_2'), 'MODEL_SECRET_OPENAI_2')
  for (const bad of ['API_KEY', 'OPENAI_API_KEY', 'MODEL_SECRET_', 'MODEL_SECRET_bad', 'MODEL_SECRET_WITH-DASH', 3]) {
    assert.throws(() => validateApiKeyEnv(bad), ProviderError)
  }

  assert.throws(() => validateProviderInput({ ...providerBase, name: 'Local', kind: 'unknown', baseUrl: 'http://127.0.0.1:8080' }), ProviderError)
  assert.throws(() => validateProviderInput({ ...providerBase, name: '', kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080' }), ProviderError)
  assert.throws(() => validateProviderInput({ ...providerBase, name: 'Local', kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080', externalAuthorized: 'yes' }), ProviderError)
  assert.equal(validateModelId('  model-a:7b  '), 'model-a:7b')
  for (const bad of ['', 'x'.repeat(201), 'bad\nname', 5]) assert.throws(() => validateModelId(bad), ProviderError)

  assert.deepEqual(normalizeParameters({ temperature: '0.4', maxTokens: '128', topP: 0.9 }), { temperature: 0.4, maxTokens: 128, topP: 0.9 })
  assert.throws(() => normalizeParameters({ temperature: 3 }), ProviderError)
  assert.throws(() => normalizeParameters({ maxTokens: 1.5 }), ProviderError)
  assert.throws(() => normalizeParameters({ topP: 1.1 }), ProviderError)
  assert.throws(() => normalizeParameters({ unknown: 1 }), ProviderError)
  assert.deepEqual(normalizeCapabilities({ status: 'unknown', contextWindow: 4096, tools: 'supported' }),
    { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null })
  assert.deepEqual(normalizeCapabilities({ status: 'declared', tools: 'supported', vision: 'unsupported', contextWindow: '2048' }),
    { status: 'declared', tools: 'supported', vision: 'unsupported', contextWindow: 2048 })
  assert.throws(() => normalizeCapabilities({ status: 'guessed' }), ProviderError)
  assert.throws(() => normalizeCapabilities({ status: 'declared', tools: 'maybe' }), ProviderError)
  assert.throws(() => normalizeCapabilities({ status: 'declared', contextWindow: 0 }), ProviderError)

  assert.equal(resolveProviderSecret({ apiKeyEnv: null }), undefined)
  assert.throws(() => resolveProviderSecret({ apiKeyEnv: 'MODEL_SECRET_TEST_VALUE' }), /MODEL_SECRET_TEST_VALUE no está configurada/)
  setEnv(test, 'MODEL_SECRET_TEST_VALUE', 'synthetic-provider-secret')
  assert.equal(resolveProviderSecret({ apiKeyEnv: 'MODEL_SECRET_TEST_VALUE' }), 'synthetic-provider-secret')
})

test('network checks allow loopback/private targets, block metadata networks and require explicit external authorization', async () => {
  await assert.doesNotReject(assertUrlNetworkAllowed('http://127.0.0.1:8080/v1', false))
  await assert.doesNotReject(assertUrlNetworkAllowed('http://192.168.1.20:11434', false))
  await assert.doesNotReject(assertUrlNetworkAllowed('http://localhost:8080', false))
  await assert.doesNotReject(assertUrlNetworkAllowed('http://[fd00::1]:8080', false))

  let calls = 0
  const lookup = (addresses: string[]) => async () => { calls++; return lookupOf(addresses)() }
  await assert.rejects(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', false, { lookup: lookup(['93.184.216.34']) }),
    (error: unknown) => error instanceof ProviderError && error.status === 403)
  await assert.doesNotReject(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', true, { lookup: lookup(['93.184.216.34']) }))
  await assert.rejects(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', true, { lookup: lookup(['10.0.0.8', '93.184.216.34']) }),
    (error: unknown) => error instanceof ProviderError && error.status === 403)
  await assert.rejects(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', true, { lookup: lookup(['169.254.169.254']) }),
    (error: unknown) => error instanceof ProviderError && error.status === 403)
  await assert.rejects(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', false, { lookup: lookup([]) }),
    (error: unknown) => error instanceof ProviderError && error.status === 502)
  await assert.rejects(assertUrlNetworkAllowed('https://api.fixture.invalid/v1', false, {
    lookup: async () => { throw new Error('dns down') },
  }), (error: unknown) => error instanceof ProviderError && error.status === 502)
  assert.equal(calls >= 4, true)
})

test('safe transport enforces origin, base path, redirects and strips credential placeholders', async (t) => {
  const hits: string[] = []
  let redirectedTo = 0
  const server = await fixtureServer(t, (req, res) => {
    hits.push(`${req.method} ${req.url}`)
    if (req.url === '/v1/redirect') return res.writeHead(302, { location: '/v1/target' }).end()
    if (req.url === '/v1/target') { redirectedTo++; return json(res, { ok: true }) }
    if (req.url === '/v1/echo') return json(res, { headers: req.headers })
    if (req.url === '/health') return json(res, { ok: true })
    if (req.url === '/v1/chat/completions') return json(res, { headers: req.headers })
    return res.writeHead(404).end()
  })
  const provider = { baseUrl: `${server.origin}/v1`, externalAuthorized: false }
  const ok = await safeProviderRequest(provider, `${server.origin}/v1/echo`)
  assert.equal(ok.status, 200)
  await assert.rejects(safeProviderRequest(provider, `${server.origin}/health`), /Destino de proveedor no permitido/)
  await assert.rejects(safeProviderRequest(provider, 'http://127.0.0.1:1/v1/echo'), /Destino de proveedor no permitido/)
  const management = await safeProviderRequest(provider, `${server.origin}/health`, {}, { withinBase: false })
  assert.equal(management.status, 200)
  await assert.rejects(safeProviderRequest(provider, `${server.origin}/v1/redirect`), /No se pudo conectar con el proveedor/)
  assert.equal(redirectedTo, 0)

  const runtime: RuntimeModel = {
    providerId: 'fixture', modelId: 'model-a', providerName: 'Fixture', providerKind: 'openai-compatible',
    modelDisplayName: 'Model A', parameters: {}, baseUrl: `${server.origin}/v1`, externalAuthorized: false,
    apiKeyEnv: null, hasApiKey: false, capabilities: { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null },
  }
  const fetchModel = createProviderModelFetch(runtime)
  const headers = new Headers({ authorization: 'Bearer local', cookie: 'sid=secret', 'x-fixture': '1' })
  await fetchModel(`${server.origin}/v1/chat/completions`, { method: 'POST', headers, body: '{}' })
  const first = hits.find((line) => line === 'POST /v1/chat/completions')
  assert.ok(first)
  const echoed = await (await fetchModel(`${server.origin}/v1/echo`, { headers: { cookie: 'sid=secret' } })).json() as { headers: Record<string, string> }
  assert.equal(echoed.headers.authorization, undefined)
  assert.equal(echoed.headers.cookie, undefined)
  await assert.rejects(fetchModel(`${server.origin}/v1/../health`), /Destino de proveedor no permitido/)

  const withKey = createProviderModelFetch({ ...runtime, apiKey: 'synthetic-provider-secret', hasApiKey: true })
  const keyed = await (await withKey(`${server.origin}/v1/echo`, { headers: { cookie: 'sid=secret' } })).json() as { headers: Record<string, string> }
  assert.equal(keyed.headers.authorization, 'Bearer synthetic-provider-secret')
  assert.equal(keyed.headers.cookie, undefined)

})

test('limited response reading rejects wrong content types, invalid JSON and oversized bodies', async () => {
  assert.deepEqual(await readProviderJson(new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })), { ok: true })
  await assert.rejects(readProviderJson(new Response('<html></html>', { headers: { 'content-type': 'text/html' } })), /inesperada/)
  await assert.rejects(readProviderJson(new Response('not-json', { headers: { 'content-type': 'application/json' } })), /JSON no válido/)
  await assert.rejects(readLimitedText(new Response('{"value":"0123456789"}', { headers: { 'content-type': 'application/json' } }), 8), /demasiado grande/)
  await assert.rejects(readLimitedText(new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '9999' } }), 8), /demasiado grande/)
})

// ---------- Persistencia, migración y CRUD ----------

test('migration 3 shows the seeded provider and ProviderStore handles CRUD, defaults and discovery', (t) => {
  const { store } = openStore(t)
  const initial = store.catalog()
  assert.deepEqual(initial.default, { providerId: 'local-llama', modelId: 'local-lfm' })
  assert.deepEqual(initial.models.map((model) => [model.providerId, model.modelId, model.parameters]), [
    ['local-llama', 'local-lfm', { temperature: 0.1, maxTokens: 512 }],
  ])
  assert.equal(store.listProviders().length, 1)

  const created = store.createProvider({
    name: 'Ollama Local', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1',
    enabled: true, externalAuthorized: false, apiKeyEnv: 'MODEL_SECRET_STORE',
  })
  assert.equal(created.id, 'ollama-local')
  assert.equal(created.baseUrl, 'http://127.0.0.1:11434')
  assert.equal(created.apiKeyEnv, 'MODEL_SECRET_STORE')
  const duplicate = store.createProvider({ ...providerBase, name: 'Ollama Local', kind: 'ollama', baseUrl: 'http://127.0.0.1:11435' })
  assert.equal(duplicate.id, 'ollama-local-2')

  const updated = store.updateProvider(created.id, { name: 'Ollama Casa', enabled: false })
  assert.equal(updated.name, 'Ollama Casa')
  assert.equal(updated.kind, 'ollama')
  assert.equal(updated.enabled, false)
  assert.equal(updated.apiKeyEnv, 'MODEL_SECRET_STORE')
  const publicView = store.publicProviderList().find((provider) => provider.id === created.id)
  assert.ok(publicView)
  assert.equal('metadata' in publicView, false)
  assert.equal(publicView.hasApiKey, false)
  assert.equal(JSON.stringify(publicView).includes('synthetic-store-secret'), false)

  assert.throws(() => store.createProvider({ ...providerBase, name: 'Mal', kind: 'ollama', baseUrl: 'http://169.254.169.254' }), ProviderError)

  const manual = store.addModel(created.id, {
    modelId: 'qwen:latest', displayName: 'Qwen local', enabled: true,
    capabilities: { status: 'declared', tools: 'supported', vision: 'unknown', contextWindow: 8192 },
    parameters: { temperature: 0.2, maxTokens: 256, topP: 0.9 },
  })
  assert.equal(manual.source, 'manual')
  assert.deepEqual(manual.capabilities, { status: 'declared', tools: 'supported', vision: 'unknown', contextWindow: 8192 })
  assert.throws(() => store.addModel(created.id, { modelId: 'qwen:latest', enabled: true }), /ya existe/)
  assert.throws(() => store.addModel(created.id, { modelId: 'bad-model', parameters: { temperature: 9 } }), ProviderError)

  const disabled = store.updateModel(created.id, 'qwen:latest', { enabled: false })
  assert.equal(disabled.enabled, false)
  assert.equal(disabled.displayName, 'Qwen local')
  assert.equal(disabled.capabilities.contextWindow, 8192)
  assert.throws(() => store.updateModel(created.id, 'qwen:latest', { modelId: 'other' }), /no se puede cambiar/)
  assert.throws(() => store.setDefault({ providerId: created.id, modelId: 'qwen:latest' }), /habilitado/)

  // Re-enable and set as default; deleting the model clears the default instead of pointing at nothing.
  store.updateProvider(created.id, { enabled: true })
  store.updateModel(created.id, 'qwen:latest', { enabled: true })
  assert.deepEqual(store.setDefault({ providerId: created.id, modelId: 'qwen:latest' }), { providerId: created.id, modelId: 'qwen:latest' })
  assert.deepEqual(store.preferences().default, { providerId: created.id, modelId: 'qwen:latest' })

  store.upsertDiscovered(created.id, [{
    modelId: 'qwen:latest', displayName: 'Qwen renamed', capabilities: { status: 'declared', tools: 'unsupported', vision: 'supported', contextWindow: 4096 },
  }, {
    modelId: 'llava:latest', displayName: 'LLaVA', capabilities: { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null },
  }])
  const afterDiscovery = store.listProviders().find((provider) => provider.id === created.id)!
  const manualAfter = afterDiscovery.models.find((model) => model.modelId === 'qwen:latest')!
  assert.equal(manualAfter.source, 'manual')
  assert.equal(manualAfter.displayName, 'Qwen local')
  assert.equal(manualAfter.capabilities.contextWindow, 4096)
  const discovered = afterDiscovery.models.find((model) => model.modelId === 'llava:latest')!
  assert.equal(discovered.source, 'discovered')
  assert.equal(discovered.parameters.temperature, undefined)

  // Confirmed capabilities are preserved on later discovery runs.
  store.updateModel(created.id, 'qwen:latest', { capabilities: { status: 'confirmed', tools: 'supported', vision: 'supported', contextWindow: 16384 } })
  store.upsertDiscovered(created.id, [{ modelId: 'qwen:latest', displayName: 'Ignored', capabilities: { status: 'declared', tools: 'unsupported', vision: 'unsupported', contextWindow: 1024 } }])
  assert.deepEqual(store.listProviders().find((provider) => provider.id === created.id)!.models.find((model) => model.modelId === 'qwen:latest')!.capabilities,
    { status: 'confirmed', tools: 'supported', vision: 'supported', contextWindow: 16384 })

  // Disabled providers and models disappear from the public catalog and fail explicit resolution.
  store.deleteModel(created.id, 'llava:latest')
  store.updateModel(created.id, 'qwen:latest', { enabled: false })
  assert.equal(store.catalog().models.some((model) => model.modelId === 'qwen:latest'), false)
  assert.throws(() => store.resolveModel({ providerId: created.id, modelId: 'qwen:latest' }), /deshabilitado/)
  assert.throws(() => store.resolveModel({ providerId: created.id, modelId: 'missing' }), /ya no está disponible/)

  store.deleteProvider(created.id)
  assert.equal(store.preferences().default, null)
  assert.throws(() => store.resolveModel({ providerId: created.id, modelId: 'qwen:latest' }), /ya no está disponible/)
  assert.equal(store.setDefault(null), null)
  assert.throws(() => store.deleteProvider('missing'), /no encontrado/)
})

test('legacy LOCAL_LLM variables import once and never overwrite later user changes', (t) => {
  const { store } = openStore(t)
  const env = {
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:9090',
    LOCAL_LLM_MODEL: 'legacy-model',
    LOCAL_LLM_TEMPERATURE: '0.65',
    LOCAL_LLM_MAX_TOKENS: '768',
  }
  store.importLegacyEnv(env)
  const seed = store.getProvider('local-llama')
  assert.equal(seed.baseUrl, 'http://127.0.0.1:9090/v1')
  assert.equal(seed.metadata.legacyImported, true)
  const model = store.listProviders().find((provider) => provider.id === 'local-llama')!.models[0]
  assert.equal(model.modelId, 'legacy-model')
  assert.deepEqual(model.parameters, { temperature: 0.65, maxTokens: 768 })
  assert.deepEqual(store.preferences().default, { providerId: 'local-llama', modelId: 'legacy-model' })

  store.updateProvider('local-llama', { name: 'Mi llama' })
  store.addModel('local-llama', { modelId: 'later-model', enabled: true })
  store.setDefault({ providerId: 'local-llama', modelId: 'later-model' })
  store.importLegacyEnv({ LOCAL_LLM_MODEL: 'other-model', LOCAL_LLM_BASE_URL: 'http://127.0.0.1:9999', LOCAL_LLM_TEMPERATURE: '1.5' })
  const unchanged = store.getProvider('local-llama')
  assert.equal(unchanged.name, 'Mi llama')
  assert.equal(unchanged.baseUrl, 'http://127.0.0.1:9090/v1')
  assert.deepEqual(store.preferences().default, { providerId: 'local-llama', modelId: 'later-model' })
  const models = store.listProviders().find((provider) => provider.id === 'local-llama')!.models
  assert.ok(models.some((item) => item.modelId === 'later-model'))
  assert.ok(models.some((item) => item.modelId === 'legacy-model'))
})

test('an existing version 2 database migrates to version 3 preserving conversations and restarting idempotently', (t) => {
  const path = join(tempDir(t), 'app.sqlite3')
  const legacy = new DatabaseSync(path)
  legacy.exec('PRAGMA foreign_keys = ON')
  legacy.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_at INTEGER NOT NULL)')
  for (const migration of MIGRATIONS.filter((item) => item.version <= 2)) {
    legacy.exec(migration.sql)
    legacy.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, 1)
  }
  legacy.exec(`INSERT INTO users(id, username, display_name, password_hash, role, is_active, created_at, updated_at)
    VALUES ('u1', 'admin', 'Admin', 'hash', 'admin', 1, 1, 1)`)
  legacy.exec(`INSERT INTO chat_conversations(id, owner_id, title, search_title, created_at, updated_at)
    VALUES ('c1', 'u1', 'Old chat', 'old chat', 1, 1)`)
  legacy.exec(`INSERT INTO chat_messages(id, conversation_id, position, role, created_at, content, search_text, state, metadata)
    VALUES ('m1', 'c1', 1, 'user', 1, 'Hola', 'hola', 'completed', '{}'),
           ('m2', 'c1', 1, 'assistant', 1, '[]', '', 'completed', '{"provider":{"id":"legacy"}}')`)
  legacy.close()

  const migrated = openAuthDb(path, () => 2000)
  const versions = (migrated.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((row) => row.version)
  assert.deepEqual(versions, [1, 2, 3])
  const conversation = migrated.prepare('SELECT model_selection FROM chat_conversations WHERE id=?').get('c1') as { model_selection: string | null }
  assert.equal(conversation.model_selection, null)
  assert.equal((migrated.prepare('SELECT content FROM chat_messages WHERE id=?').get('m2') as { content: string }).content, '[]')
  const store = new ProviderStore(migrated, () => 2000)
  assert.deepEqual(store.preferences().default, { providerId: 'local-llama', modelId: 'local-lfm' })
  migrate(migrated, () => 3000)
  assert.deepEqual((migrated.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((row) => row.version), [1, 2, 3])
  migrated.close()
})

// ---------- Adaptadores contra servidores de prueba locales ----------

test('llama.cpp adapter discovers models and tests health/props with secret headers', async (t) => {
  const requests: Array<{ path: string; auth?: string }> = []
  let state: 'ready' | 'loading' = 'ready'
  let metaContext = true
  const server = await fixtureServer(t, (req, res) => {
    requests.push({ path: req.url ?? '', auth: req.headers.authorization })
    if (req.headers.authorization !== 'Bearer synthetic-adapter-secret') return res.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    if (req.url === '/llama/health') return res.writeHead(state === 'loading' ? 503 : 200, { 'content-type': 'application/json' }).end('{}')
    if (req.url === '/llama/props') return json(res, { build_info: 'b4512', default_generation_settings: { n_ctx: 4096 } })
    if (req.url === '/llama/v1/models') return json(res, { data: [{
      id: 'local-lfm', architecture: { input_modalities: ['text', 'image'] },
      meta: { ...(metaContext ? { n_ctx_train: 2048 } : {}), general: { name: 'LFM Local' } },
    }] })
    return res.writeHead(404).end()
  })
  setEnv(t, 'MODEL_SECRET_LLAMA_TEST', 'synthetic-adapter-secret')
  const provider = {
    kind: 'llamacpp' as const, baseUrl: `${server.origin}/llama/v1`, externalAuthorized: false, apiKeyEnv: 'MODEL_SECRET_LLAMA_TEST',
  }
  const tested = await testProvider(provider)
  assert.equal(tested.ok, true)
  assert.match(tested.detail, /llama\.cpp listo · 1 modelo · b4512/)
  assert.equal(tested.version, 'b4512')
  assert.ok(requests.every((entry) => entry.auth === 'Bearer synthetic-adapter-secret'))
  assert.ok(requests.some((entry) => entry.path === '/llama/health'))
  assert.ok(requests.some((entry) => entry.path === '/llama/props'))

  const discovered = await discoverProviderModels(provider)
  assert.deepEqual(discovered, [{
    modelId: 'local-lfm', displayName: 'LFM Local',
    capabilities: { status: 'declared', tools: 'unknown', vision: 'supported', contextWindow: 2048 },
  }])

  metaContext = false
  const fallback = await discoverProviderModels(provider)
  assert.equal(fallback[0].capabilities.contextWindow, 4096)

  state = 'loading'
  await assert.rejects(testProvider(provider), (error: unknown) => error instanceof ProviderError && error.status === 503 && /cargando/.test(error.message))

  // Missing credential reference fails before contacting the server.
  delete process.env.MODEL_SECRET_LLAMA_TEST
  const before = requests.length
  await assert.rejects(testProvider(provider), /MODEL_SECRET_LLAMA_TEST no está configurada/)
  assert.equal(requests.length, before)
  // Restore for the cleanup helper.
  process.env.MODEL_SECRET_LLAMA_TEST = 'synthetic-adapter-secret'
})

test('OpenAI-compatible adapter discovers declared context windows and maps authentication errors', async (t) => {
  let mode: 'ok' | 'invalid' | 'denied' = 'ok'
  const server = await fixtureServer(t, (req, res) => {
    if (req.url !== '/compat/v1/models') return res.writeHead(404).end()
    if (mode === 'denied') return res.writeHead(401, { 'content-type': 'application/json' }).end('{}')
    if (mode === 'invalid') return json(res, { object: 'list' })
    if (req.headers.authorization !== 'Bearer synthetic-compatible-secret') return res.writeHead(401).end()
    return json(res, { data: [{ id: 'model-a', context_length: 8192 }, { id: 'model-b', display_name: 'Model B' }] })
  })
  setEnv(t, 'MODEL_SECRET_COMPAT_TEST', 'synthetic-compatible-secret')
  const provider = {
    kind: 'openai-compatible' as const, baseUrl: `${server.origin}/compat/v1`, externalAuthorized: false, apiKeyEnv: 'MODEL_SECRET_COMPAT_TEST',
  }
  const tested = await testProvider(provider)
  assert.match(tested.detail, /compatible con OpenAI correcta · 2 modelos/)
  assert.deepEqual(await discoverProviderModels(provider), [
    { modelId: 'model-a', displayName: 'model-a', capabilities: { status: 'declared', tools: 'unknown', vision: 'unknown', contextWindow: 8192 } },
    { modelId: 'model-b', displayName: 'Model B', capabilities: { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null } },
  ])
  mode = 'invalid'
  await assert.rejects(discoverProviderModels(provider), /lista de modelos no válida/)
  mode = 'denied'
  await assert.rejects(testProvider(provider), /rechazó la credencial/)
})

test('Ollama adapter uses native discovery endpoints and bounded per-model show calls', async (t) => {
  const paths: string[] = []
  let inFlight = 0
  let peak = 0
  const server = await fixtureServer(t, async (req, res, body) => {
    paths.push(`${req.method} ${req.url}`)
    if (req.url === '/ollama/api/version') return json(res, { version: '0.6.0' })
    if (req.url === '/ollama/api/tags') return json(res, { models: [
      { name: 'qwen:latest', details: { family: 'qwen' } },
      { name: 'llava:latest' },
      { name: 'qwen:latest' },
      { name: 'broken:latest' },
      { name: 'extra-a:latest' },
      { name: 'extra-b:latest' },
      { name: 'extra-c:latest' },
    ] })
    if (req.url === '/ollama/api/show') {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 15))
      inFlight--
      const { model } = JSON.parse(body) as { model: string }
      if (model === 'broken:latest') return res.writeHead(500).end()
      if (model === 'llava:latest') return json(res, { capabilities: ['completion', 'vision'] })
      if (model.startsWith('extra-')) return json(res, { capabilities: ['completion'] })
      return json(res, { capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 32768 } })
    }
    return res.writeHead(404).end()
  })
  const provider = { kind: 'ollama' as const, baseUrl: `${server.origin}/ollama`, externalAuthorized: false, apiKeyEnv: null }
  const tested = await testProvider(provider)
  assert.equal(tested.version, '0.6.0')
  assert.match(tested.detail, /Ollama 0\.6\.0 listo · 7 modelos/)
  const discovered = await discoverProviderModels(provider)
  assert.equal(discovered.length, 6)
  assert.equal(peak <= 4, true)
  assert.deepEqual(discovered.find((model) => model.modelId === 'qwen:latest'), {
    modelId: 'qwen:latest', displayName: 'qwen:latest',
    capabilities: { status: 'declared', tools: 'supported', vision: 'unsupported', contextWindow: 32768 },
  })
  assert.deepEqual(discovered.find((model) => model.modelId === 'llava:latest'), {
    modelId: 'llava:latest', displayName: 'llava:latest',
    capabilities: { status: 'declared', tools: 'unsupported', vision: 'supported', contextWindow: null },
  })
  assert.deepEqual(discovered.find((model) => model.modelId === 'broken:latest'), {
    modelId: 'broken:latest', displayName: 'broken:latest',
    capabilities: { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null },
  })
  assert.deepEqual(discovered.find((model) => model.modelId === 'extra-a:latest')?.capabilities, {
    status: 'declared', tools: 'unsupported', vision: 'unsupported', contextWindow: null,
  })
  assert.equal(paths.includes('POST /ollama/api/show'), true)
  assert.equal(paths.some((entry) => entry.includes('/v1/')), false)
})
