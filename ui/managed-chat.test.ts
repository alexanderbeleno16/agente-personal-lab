import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { openAuthDb } from '../src/auth/db.ts'
import { ConversationStore, type ChatEvent } from '../src/conversations.ts'
import { ManagedChatRegistry } from '../src/managed-chat.ts'
import { ManagedLlamaError, type ManagedLlamaLease, type ManagedLlamaStatus } from '../src/managed-llama.ts'
import { McpManager } from '../src/mcp-manager.ts'
import { ProviderStore } from '../src/providers.ts'
import { localProvider, type Generate } from './chat-provider.ts'
import { ChatRuntime } from './chat-runtime.ts'

const installed = { id: 'downloaded-q4', name: 'Downloaded Q4', bytes: 4000 }
const ref = { providerId: 'managed_llama', modelId: installed.id }
const ordinary = { providerId: 'local-llama', modelId: 'local-lfm' }
const key = 'synthetic-managed-credential-47a3'
const alias = 'private-process-alias'

function stores(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-managed-chat-'))
  const db = openAuthDb(join(dir, 'app.sqlite3'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  db.exec(`INSERT INTO users (id, username, display_name, password_hash, role, is_active, created_at, updated_at)
    VALUES ('owner', 'owner', 'Owner', 'fixture', 'admin', 1, 1, 1)`)
  return { dir, providers: new ProviderStore(db), conversations: new ConversationStore(db) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function chatFixture(t: TestContext, fixture: ReturnType<typeof stores>, generate: Generate) {
  const events: ChatEvent[] = []
  let onTerminal = deferred<ChatEvent>()
  let onText = deferred<ChatEvent>()
  const chat = new ChatRuntime(fixture.conversations, fixture.providers, generate, (_owner, _id, event) => {
    events.push(event)
    if (event.type === 'terminal') onTerminal.resolve(event)
    if (event.type === 'text') onText.resolve(event)
  })
  t.after(() => chat.close())
  return { chat, events, next() {
    onTerminal = deferred<ChatEvent>()
    onText = deferred<ChatEvent>()
    return { terminal: onTerminal.promise, text: onText.promise }
  } }
}

const unavailable = { status: 409, message: 'El modelo seleccionado ya no está disponible. Elegí otro modelo.' }
const ready: ManagedLlamaStatus = { state: 'ready', modelId: ref.modelId, leases: 0, error: null }
const idle: ManagedLlamaStatus = { state: 'idle', modelId: null, leases: 0, error: null }

test('installed-only registry is read-only in provider settings, resolves without leases, and leaves the ordinary default intact', t => {
  const { providers } = stores(t)
  const registry = new ManagedChatRegistry({
    status: () => idle,
    load() { assert.fail('lookup must not load the model') },
    lease() { assert.fail('lookup must not acquire a lease') },
  })
  providers.useManagedChat(registry)
  const before = providers.catalog()
  const beforeProviders = providers.publicProviderList()
  assert.deepEqual(before.default, ordinary)
  registry.replaceInventory([installed, installed])
  const after = providers.catalog()
  assert.deepEqual(after.default, before.default)
  assert.deepEqual(after.models.map(({ providerId, modelId, modelDisplayName }) => [providerId, modelId, modelDisplayName]), [
    [ordinary.providerId, ordinary.modelId, before.models[0].modelDisplayName], [ref.providerId, ref.modelId, installed.name],
  ])
  assert.deepEqual(providers.publicProviderList(), beforeProviders)
  assert.deepEqual(providers.resolveModel().ref, ordinary)
  const resolved = providers.resolveModel(ref)
  assert.deepEqual(resolved.ref, ref)
  assert.equal(resolved.snapshot.modelDisplayName, installed.name)
  assert.deepEqual(providers.setDefault(ref), ref)
  assert.deepEqual(providers.resolveModel().ref, ref)
  registry.replaceInventory([])
  assert.throws(() => providers.resolveModel(), unavailable)
  assert.throws(() => providers.resolveModel(ref), unavailable)
  assert.throws(() => providers.setDefault({ ...ref, modelId: 'uninstalled' }), {
    status: 409, message: unavailable.message,
  })
  assert.deepEqual(providers.preferences().default, ref)
  assert.deepEqual(providers.catalog().models, before.models)
  assert.deepEqual(providers.setDefault(ordinary), ordinary)
})

test('lease failures do not fall back; lease cancellation reaches generation and release follows cleanup', { timeout: 5000 }, async t => {
  const fixture = stores(t)
  const lifecycle: string[] = []
  const cleanup = deferred<void>()
  const observed = deferred<void>()
  t.after(() => { child.abort(); cleanup.resolve() })
  const child = new AbortController()
  const exited = new ManagedLlamaError('child-exited')
  let allowed = false
  let signal: AbortSignal | undefined
  const registry = new ManagedChatRegistry({
    status: () => ready,
    load() { assert.fail('a ready model must not be reloaded even if leasing fails') },
    lease(id, options) {
      assert.equal(id, ref.modelId)
      lifecycle.push('lease')
      if (!allowed) throw new ManagedLlamaError('not-ready')
      signal = AbortSignal.any([options!.signal!, child.signal])
      return { modelId: id, baseUrl: 'http://127.0.0.1:8081/v1', alias, apiKey: key, signal,
        release: () => lifecycle.push('release') }
    },
  })
  registry.replaceInventory([installed])
  fixture.providers.useManagedChat(registry)
  const { chat, next } = chatFixture(t, fixture, async input => {
    assert.equal(input.signal, signal)
    assert.equal(input.model.apiKey, key)
    assert.equal(input.model.modelId, alias)
    assert.equal(input.allowTools, true)
    input.emit({ type: 'text', text: 'Parcial.' })
    await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }))
    lifecycle.push('cleanup')
    observed.resolve()
    await cleanup.promise
    // Even a generator that does not propagate the cancellation cannot report success.
    return { context: [], stopReason: 'endTurn' }
  })
  const denied = next()
  const run = chat.start('owner', 'rejected', 'First', undefined, undefined, ref)
  const deniedEvent = await denied.terminal
  assert.equal(deniedEvent.state, 'error')
  assert.equal(deniedEvent.error, 'The requested model is not ready.')
  assert.deepEqual(lifecycle, ['lease'])
  assert.deepEqual(chat.snapshot('owner', run.conversationId).conversation.modelSelection, ref)
  allowed = true
  const started = next()
  chat.start('owner', 'installed', 'Retry', run.conversationId)
  await started.text
  child.abort(exited)
  await observed.promise
  assert.deepEqual(lifecycle, ['lease', 'lease', 'cleanup'])
  cleanup.resolve()
  const failed = await started.terminal
  assert.equal(failed.state, 'error')
  assert.equal(failed.error, exited.message)
  assert.deepEqual(lifecycle, ['lease', 'lease', 'cleanup', 'release'])
  const before = chat.snapshot('owner', run.conversationId)
  registry.replaceInventory([])
  assert.throws(() => chat.start('owner', 'removed', 'No fallback', run.conversationId), unavailable)
  assert.deepEqual(chat.snapshot('owner', run.conversationId), before)
  assert.deepEqual(lifecycle, ['lease', 'lease', 'cleanup', 'release'])
})

test('managed load failures surface the manager error without leasing or falling back', async t => {
  const fixture = stores(t)
  const calls: string[] = []
  const busyStatus: ManagedLlamaStatus = { ...ready, modelId: 'other-model', leases: 1 }
  let status = idle
  const registry = new ManagedChatRegistry({
    status: () => status,
    async load(id, options) {
      assert.equal(id, ref.modelId)
      assert.equal(options?.signal?.aborted, false)
      calls.push('load')
      throw new ManagedLlamaError(status === idle ? 'external-active' : 'busy')
    },
    lease() { calls.push('lease'); assert.fail('a failed load cannot acquire a lease') },
  })
  registry.replaceInventory([installed])
  fixture.providers.useManagedChat(registry)
  const { chat, next } = chatFixture(t, fixture, async () => {
    calls.push('generate')
    assert.fail('a failed load cannot generate or fall back')
  })
  for (const [modelStatus, code] of [[idle, 'external-active'], [busyStatus, 'busy']] as const) {
    status = modelStatus
    const { terminal } = next()
    const run = chat.start('owner', code, 'Managed only', undefined, undefined, ref)
    const event = await terminal
    assert.equal(event.state, 'error')
    assert.equal(event.error, new ManagedLlamaError(code).message)
    const thread = chat.snapshot('owner', run.conversationId)
    assert.deepEqual(thread.conversation.modelSelection, ref)
    assert.equal(thread.turns[0].state, 'error')
    assert.deepEqual(thread.turns[0].events, [])
  }
  assert.deepEqual(calls, ['load', 'load'])
  assert.deepEqual(fixture.providers.preferences().default, ordinary)
})

test('cancelling while the model loads waits for cleanup and never leases', { timeout: 5000 }, async t => {
  const fixture = stores(t)
  const loading = deferred<void>()
  const aborted = deferred<void>()
  const cleanup = deferred<void>()
  t.after(() => cleanup.resolve())
  const calls: string[] = []
  const registry = new ManagedChatRegistry({
    status: () => idle,
    async load(id, options) {
      assert.equal(id, ref.modelId)
      calls.push('load')
      assert.equal(options?.signal?.aborted, false)
      const onAbort = new Promise<void>(resolve => options!.signal!.addEventListener('abort', () => resolve(), { once: true }))
      loading.resolve()
      await onAbort
      aborted.resolve()
      await cleanup.promise
      calls.push('cleanup')
      // A readiness result racing cancellation must still never reach lease().
      return ready
    },
    lease() { calls.push('lease'); assert.fail('a cancelled load cannot acquire a lease') },
  })
  registry.replaceInventory([installed])
  fixture.providers.useManagedChat(registry)
  const { chat, events, next } = chatFixture(t, fixture, async () => {
    calls.push('generate')
    assert.fail('a cancelled load cannot generate or fall back')
  })
  const { terminal } = next()
  const run = chat.start('owner', 'pending', 'Start loading', undefined, undefined, ref)
  assert.equal(await Promise.race([loading.promise.then(() => 'loading'), terminal.then(event => event.state)]), 'loading')
  const before = chat.snapshot('owner', run.conversationId)
  assert.throws(() => chat.start('owner', 'overlap', 'No second load', run.conversationId), {
    status: 409, message: 'El modelo está ocupado. Tu mensaje aún no se envió.',
  })
  assert.deepEqual(chat.snapshot('owner', run.conversationId), before)
  const cancel = chat.cancel('owner', run.conversationId, run.messageId)
  await aborted.promise
  assert.deepEqual(calls, ['load'])
  assert.deepEqual(events.map(event => event.type), ['ask'])
  cleanup.resolve()
  await cancel
  const event = await terminal
  assert.equal(event.state, 'cancelled')
  assert.equal(event.error, 'Respuesta detenida.')
  assert.deepEqual(calls, ['load', 'cleanup'])
})

test('first managed send loads once and real runner turns preserve streaming, history and cancellable leases', { timeout: 15_000 }, async t => {
  const fixture = stores(t)
  const cwd = process.cwd()
  process.chdir(fixture.dir) // Do not read any live agent settings.
  t.after(() => process.chdir(cwd))
  writeFileSync(join(fixture.dir, '.agent-settings.json'), JSON.stringify({
    prompt: 'Fixture.', endpoints: {}, subagents: [], tools: { fixture: ['lookup'] },
    mcpServers: { fixture: { name: 'Fixture', description: '', enabled: false, transport: 'http', url: 'https://fixture.invalid/mcp', headers: {} } },
  }))
  const toolStarted = deferred<void>()
  const toolAborted = deferred<void>()
  const toolCleanup = deferred<void>()
  const mcp = new class extends McpManager {
    override configure() { /* No live MCP connections. */ }
    override async forAgent() {
      return [{ serverId: 'fixture', name: 'lookup', modelName: 'lookup', description: 'Fixture tool',
        inputSchema: { type: 'object', properties: {} } }]
    }
    override async call(id: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      assert.deepEqual([id, name, args], ['fixture', 'lookup', {}])
      toolStarted.resolve()
      await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }))
      toolAborted.resolve()
      await toolCleanup.promise
      return 'Fixture result'
    }
  }()
  t.after(() => { toolCleanup.resolve(); return mcp.close() })
  const hits: Array<{ path?: string; authorization?: string; model: string; stream: boolean; messages: unknown[] }> = []
  const upstreamClosed = deferred<void>()
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const data = JSON.parse(body)
    hits.push({ path: request.url, authorization: request.headers.authorization, ...data })
    if (request.headers.authorization !== `Bearer ${key}` || data.model !== alias || request.url !== '/v1/chat/completions') {
      response.writeHead(401, { 'content-type': 'application/json' }).end('{}')
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const write = (delta: object, finish_reason: string | null = null) => response.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: alias, created: 1, choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`)
    if (hits.length === 3) {
      write({ role: 'assistant', tool_calls: [{ index: 0, type: 'function', id: 'call_fixture',
        function: { name: 'lookup', arguments: '{}' } }] })
      write({}, 'tool_calls')
    } else {
      write({ role: 'assistant', content: hits.length === 1 ? 'Hola. ' : 'Continuación.' })
      if (hits.length === 2) { response.once('close', () => upstreamClosed.resolve()); return }
      write({ content: key.slice(0, 10) })
      write({ content: key.slice(10) })
      write({}, 'stop')
    }
    response.end('data: [DONE]\n\n')
  })
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` as ManagedLlamaLease['baseUrl']
  const lifecycle: string[] = []
  let status: ManagedLlamaStatus = { ...ready, modelId: 'other-model' }
  const registry = new ManagedChatRegistry({
    status: () => status,
    async load(modelId, options) {
      assert.equal(modelId, ref.modelId)
      assert.equal(options?.signal?.aborted, false)
      lifecycle.push('load')
      status = ready
      return status
    },
    lease(modelId, options) {
      assert.equal(modelId, ref.modelId)
      assert.equal(status.modelId, ref.modelId, 'already-ready must match the requested model')
      lifecycle.push('lease')
      return { modelId, baseUrl, alias, apiKey: key, signal: options!.signal!, release: () => lifecycle.push('release') }
    },
  })
  registry.replaceInventory([installed])
  fixture.providers.useManagedChat(registry)
  const { chat, events, next } = chatFixture(t, fixture, localProvider(mcp))
  const first = next()
  const run = chat.start('owner', 'first', 'Primero', undefined, undefined, ref)
  const firstTerminal = await first.terminal
  assert.equal(firstTerminal.state, 'completed', String(firstTerminal.error))
  const thread = chat.snapshot('owner', run.conversationId)
  assert.deepEqual(thread.conversation.modelSelection, ref)
  assert.deepEqual(thread.turns[0].metadata.model, { id: installed.id, displayName: installed.name })
  assert.equal(thread.turns[0].events[0].text, 'Hola. [credencial oculta]')
  assert.deepEqual(lifecycle, ['load', 'lease', 'release'])
  const second = next()
  const followup = chat.start('owner', 'second', 'Segundo', run.conversationId)
  assert.equal((await second.text).text, 'Continuación.')
  assert.deepEqual(lifecycle, ['load', 'lease', 'release', 'lease'])
  await chat.cancel('owner', run.conversationId, followup.messageId)
  await upstreamClosed.promise
  assert.equal((await second.terminal).state, 'cancelled')
  assert.deepEqual(lifecycle, ['load', 'lease', 'release', 'lease', 'release'])
  const third = next()
  const withTool = chat.start('owner', 'third', 'Herramienta', run.conversationId)
  await toolStarted.promise
  const cancelled = chat.cancel('owner', run.conversationId, withTool.messageId)
  await toolAborted.promise
  assert.deepEqual(lifecycle.slice(-2), ['release', 'lease'])
  toolCleanup.resolve()
  await cancelled
  assert.equal((await third.terminal).state, 'cancelled')
  assert.deepEqual(lifecycle, ['load', 'lease', 'release', 'lease', 'release', 'lease', 'release'])
  assert.equal(hits.length, 3)
  for (const hit of hits) {
    assert.equal(hit.authorization, `Bearer ${key}`)
    assert.equal(hit.model, alias)
    assert.equal(hit.stream, true)
  }
  assert.match(JSON.stringify(hits[1].messages), /Primero.*Hola.*Segundo/)
  for (const publicData of [events, chat.snapshot('owner', run.conversationId), hits[1].messages]) {
    assert.equal(JSON.stringify(publicData).includes(key), false)
    assert.equal(JSON.stringify(publicData).includes(alias), false)
  }
})
