import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import type { ChatCompletionChunk } from 'openai/resources/chat/completions'

import { loadAuthConfig } from '../src/auth/config.ts'
import { AuthService } from '../src/auth/service.ts'
import { createApp } from './app.ts'

const HOST = '127.0.0.1:4321' // Host lógico exigido por la app; el socket usa un puerto efímero.
const SECRET_ENV = 'MODEL_SECRET_API_INFERENCE_FIXTURE'
const SECRET = 'synthetic-api-inference-fixture-value'
const MODEL = 'subscription-fixture-model'
const FIRST = 'Respuesta en vivo. '
const LAST = 'Fin.'
const VISIBLE = `${FIRST}[credencial oculta]. ${LAST}`

async function listen(t: TestContext, listener: RequestListener) {
  const server = createServer(listener)
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as AddressInfo).port
}

function http(port: number, path: string, options: { cookie?: string; body?: string; contentType?: string } = {}) {
  const { cookie, body, contentType = 'application/json' } = options
  const headers: Record<string, string> = { host: HOST }
  if (cookie) headers.cookie = cookie
  if (body !== undefined) {
    headers.origin = `http://${HOST}`
    headers['content-type'] = contentType
    headers['content-length'] = String(Buffer.byteLength(body))
  }
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers,
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(15_000) }, resolve)
    req.on('error', reject)
    req.end(body)
  })
}

async function* readEvents(response: IncomingMessage) {
  response.setEncoding('utf8')
  let buffer = ''
  for await (const chunk of response) {
    const frames = (buffer + chunk).split('\n\n')
    buffer = frames.pop() ?? ''
    for (const frame of frames) {
      if (!frame.startsWith('data: ')) continue
      assert.ok(!frame.includes(SECRET), 'SSE expuso el valor de la credencial')
      yield JSON.parse(frame.slice(6)) as Record<string, unknown>
    }
  }
}

function completion(response: ServerResponse, model: string) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const write = (choice: ChatCompletionChunk.Choice) => {
    const chunk: ChatCompletionChunk = { id: 'chatcmpl-loopback', model, object: 'chat.completion.chunk',
      created: 1, choices: [choice] }
    response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  return {
    delta: (content: string, first = false) => write({ index: 0,
      delta: { content, ...(first ? { role: 'assistant' } : {}) }, finish_reason: null }),
    end: () => {
      write({ index: 0, delta: {}, finish_reason: 'stop' })
      response.end('data: [DONE]\n\n')
    },
  }
}

test('chat streams OpenAI-compatible API inference, keeps env credentials server-side and never falls back on failure', { timeout: 20_000 }, async t => {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-api-inference-'))
  process.chdir(dir)
  const previousSecret = process.env[SECRET_ENV]
  process.env[SECRET_ENV] = SECRET
  let startStream!: () => void
  const ready = new Promise<void>(resolve => { startStream = resolve })
  let service: AuthService | undefined
  let app: ReturnType<typeof createApp> | undefined
  let sse: IncomingMessage | undefined
  t.after(async () => {
    sse?.destroy()
    startStream()
    try { await app?.close() }
    finally {
      try { service?.close() }
      finally {
        if (previousSecret === undefined) delete process.env[SECRET_ENV]
        else process.env[SECRET_ENV] = previousSecret
        process.chdir(cwd)
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  const hits: Array<{ path: string | undefined; method: string | undefined; authorization: string | undefined;
    cookie: string | undefined; body: { model: string; stream: boolean; messages: unknown[] } }> = []
  let stream: ReturnType<typeof completion> | undefined
  let rejectInference = false
  const fixturePort = await listen(t, async (req, res) => {
    const payload = await text(req)
    const body = payload ? JSON.parse(payload) : {}
    hits.push({ path: req.url, method: req.method, authorization: req.headers.authorization, cookie: req.headers.cookie, body })
    if (req.method !== 'POST') return res.writeHead(404).end()
    if (req.url === '/default/v1/chat/completions') {
      const fallback = completion(res, body.model)
      fallback.delta('Respuesta del predeterminado.', true)
      return fallback.end()
    }
    if (req.url !== '/selected/v1/chat/completions') return res.writeHead(404).end()
    if (req.headers.authorization !== `Bearer ${SECRET}` || rejectInference) {
      return res.writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: `Credencial de prueba rechazada: ${SECRET}` } }))
    }
    await ready // No emitir texto hasta que el cliente esté suscrito al SSE del chat.
    stream = completion(res, body.model)
    stream.delta(FIRST, true)
  })
  const origin = `http://127.0.0.1:${fixturePort}`

  service = AuthService.open(loadAuthConfig({ STRANDS_DB_PATH: join(dir, 'app.sqlite3') }))
  const password = 'synthetic test administrator password'
  await service.createInitialAdmin('admin', 'Admin', password)
  app = createApp({ authService: service }) // Sin inyectar generate: usa el runner real.
  const port = await listen(t, app.listener)
  const login = await http(port, '/auth/login', {
    body: new URLSearchParams({ username: 'admin', password, next: '/' }).toString(),
    contentType: 'application/x-www-form-urlencoded',
  })
  await text(login)
  assert.equal(login.statusCode, 303)
  const cookie = login.headers['set-cookie']?.[0]?.split(';')[0]
  assert.match(cookie ?? '', /^strands_session=.+/u)

  async function call(path: string, payload?: object, expected = 200) {
    const response = await http(port, path, { cookie, body: payload === undefined ? undefined : JSON.stringify(payload) })
    const body = await text(response)
    assert.ok(!body.includes(SECRET), `${path} expuso el valor de la credencial`)
    assert.equal(response.statusCode, expected, body)
    return body
  }
  const providers = '/api/providers'
  const conversations = '/api/conversations'
  const defaultModel = JSON.parse(await call('/api/models')).default
  assert.equal(defaultModel.providerId, 'local-llama')
  // Incluso un fallback accidental sólo podría llegar al fixture, nunca al servicio local existente.
  const updated = JSON.parse(await call(providers, { action: 'update', id: defaultModel.providerId, baseUrl: `${origin}/default/v1` }))
  assert.equal(updated.baseUrl, `${origin}/default/v1`)
  const created = JSON.parse(await call(providers, { action: 'create', name: 'API Fixture', kind: 'openai-compatible',
    baseUrl: `${origin}/selected/v1`, enabled: true, externalAuthorized: false, apiKeyEnv: SECRET_ENV }, 201))
  assert.equal(created.baseUrl, `${origin}/selected/v1`)
  assert.equal(created.apiKeyEnv, SECRET_ENV)
  assert.equal(created.hasApiKey, true)
  const model = { providerId: created.id, modelId: MODEL }
  await call(providers, { action: 'add-model', ...model, enabled: true }, 201)
  const catalog = JSON.parse(await call('/api/models'))
  assert.deepEqual(catalog.default, defaultModel)
  assert.ok(catalog.models.some((item: typeof model) => item.providerId === model.providerId && item.modelId === MODEL))

  const send = async (prompt: string, selection: { id?: string; model?: typeof model }) => JSON.parse(await call(conversations,
    { action: 'send', requestId: randomUUID(), prompt, ...selection }, 202))
  const first = await send('Hola API', { model })
  const id = first.conversationId
  const snapshot = () => call(`${conversations}?id=${encodeURIComponent(id)}`)
  sse = await http(port, `/events?conversation=${encodeURIComponent(id)}`, { cookie })
  assert.equal(sse.statusCode, 200)
  assert.equal(sse.headers['content-type'], 'text/event-stream')
  const events = readEvents(sse)
  const next = async (predicate: (event: Record<string, unknown>) => boolean) => {
    for (;;) {
      const item = await events.next()
      assert.ok(!item.done, 'El SSE terminó antes del evento esperado')
      if (predicate(item.value)) return item.value
    }
  }
  await next(event => event.type === 'available' && event.ok === true)
  startStream()
  const firstText = await next(event => event.messageId === first.messageId && (event.type === 'text' || event.type === 'terminal'))
  assert.equal(firstText.type, 'text')
  assert.equal(firstText.text, FIRST)
  assert.ok(stream) // El cliente ya vio un delta y el upstream todavía no envió [DONE].
  stream.delta(SECRET.slice(0, 16))
  stream.delta(`${SECRET.slice(16)}. ${LAST}`)
  stream.end()

  const deltas = [firstText.text]
  const terminal = await next(event => {
    if (event.messageId !== first.messageId) return false
    if (event.type === 'text') deltas.push(String(event.text))
    return event.type === 'terminal'
  })
  assert.equal(terminal.state, 'completed')
  assert.equal(deltas.join(''), VISIBLE)
  const savedBody = await snapshot()
  const saved = JSON.parse(savedBody)
  assert.deepEqual(saved.conversation.modelSelection, model)
  assert.equal(saved.turns.length, 1)
  const [turn] = saved.turns
  assert.equal(turn.state, 'completed')
  assert.deepEqual(turn.metadata.provider, { id: model.providerId, name: 'API Fixture', kind: 'openai-compatible' })
  assert.equal(turn.metadata.model.id, MODEL)
  assert.equal(turn.metadata.stopReason, 'endTurn')
  assert.equal(turn.events.map((event: { text: string }) => event.text).join(''), VISIBLE)
  const assertRequests = (prompts: string[]) => {
    assert.deepEqual(hits.map(hit => ({ path: hit.path, method: hit.method, model: hit.body.model, stream: hit.body.stream })),
      prompts.map(() => ({ path: '/selected/v1/chat/completions', method: 'POST', model: MODEL, stream: true })))
    for (const [index, hit] of hits.entries()) {
      assert.ok(hit.authorization === `Bearer ${SECRET}`, 'El proveedor no recibió el bearer sintético')
      assert.equal(hit.cookie, undefined)
      assert.deepEqual(hit.body.messages.at(-1), { role: 'user', content: [{ type: 'text', text: prompts[index] }] })
    }
  }
  assertRequests(['Hola API'])

  delete process.env[SECRET_ENV]
  const listed = JSON.parse(await call(providers)).providers.find((provider: { id: string }) => provider.id === model.providerId)
  assert.equal(listed.apiKeyEnv, SECRET_ENV)
  assert.equal(listed.hasApiKey, false)
  const missing = await call(conversations, { action: 'send', requestId: randomUUID(), id, prompt: 'Sin clave' }, 409)
  assert.equal(missing, `La variable de entorno ${SECRET_ENV} no está configurada.`)
  assert.equal(await snapshot(), savedBody)
  assertRequests(['Hola API'])

  process.env[SECRET_ENV] = SECRET
  rejectInference = true
  const failed = await send('Rechazo remoto', { id })
  const failure = await next(event => event.messageId === failed.messageId && event.type === 'terminal')
  assert.equal(failure.state, 'error')
  assert.equal(failure.error, 'El modelo no pudo completar la respuesta.')
  assert.deepEqual(failure.events, [])
  const afterFailure = JSON.parse(await snapshot())
  assert.deepEqual(afterFailure.conversation.modelSelection, model)
  assert.equal(afterFailure.turns.length, 2)
  assert.deepEqual(afterFailure.turns[0], turn)
  const failedTurn = afterFailure.turns[1]
  assert.equal(failedTurn.state, 'error')
  assert.equal(failedTurn.metadata.error, failure.error)
  assert.deepEqual(failedTurn.metadata.provider, turn.metadata.provider)
  assert.equal(failedTurn.metadata.model.id, MODEL)
  assert.deepEqual(failedTurn.events, [])
  assertRequests(['Hola API', 'Rechazo remoto'])
})
