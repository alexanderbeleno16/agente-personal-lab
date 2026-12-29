import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { ASSET_PATHS } from './static-assets.ts'
import { ApiError, createApi, loginUrlFor, safeNext } from './assets/js/core/api.js'
import { copyText } from './assets/js/ui/clipboard.js'
import { initials } from './assets/js/core/dom.js'
import { createStore } from './assets/js/core/store.js'
import { createSseClient } from './assets/js/core/sse.js'
import { createHeader } from './assets/js/features/shell/header.js'
import { canSubmitPrompt, createComposer, enterAction, MAX_PROMPT_LENGTH } from './assets/js/features/composer/composer.js'
import { createInitialState, reduceEvent } from './assets/js/features/chat/stream.js'
import { parseMarkdown, renderMarkdown, sanitizeUrl } from './assets/js/ui/markdown.js'
import { isNearBottom } from './assets/js/ui/scroll.js'

const readAsset = (path: string) => readFileSync(new URL(`./assets/${path}`, import.meta.url), 'utf8')
const flush = () => new Promise((resolve) => setImmediate(resolve))

// ---------- Markdown seguro ----------

class FakeText {
  nodeType = 3
  textContent: string
  constructor(textContent: string) { this.textContent = textContent }
}

class FakeElement {
  nodeType = 1
  childNodes: Array<FakeElement | FakeText> = []
  attrs: Record<string, string> = {}
  className = ''
  tag: string
  doc: FakeDocument
  constructor(tag: string, doc: FakeDocument) {
    this.tag = tag
    this.doc = doc
    Object.defineProperty(this, 'innerHTML', {
      set() { throw new Error('innerHTML must not be used for model content') },
    })
  }
  set textContent(value: string) {
    this.childNodes = value ? [new FakeText(String(value))] : []
  }
  get textContent() {
    return this.childNodes.map((node) => node.textContent).join('')
  }
  setAttribute(name: string, value: string) { this.attrs[name] = String(value) }
  append(...nodes: Array<FakeElement | FakeText | string>) {
    for (const node of nodes) {
      this.childNodes.push(typeof node === 'string' ? new FakeText(node) : node)
    }
  }
}

class FakeDocument {
  createElement(tag: string) { return new FakeElement(tag.toLowerCase(), this) }
  createTextNode(text: string) { return new FakeText(String(text)) }
}

function walk(node: FakeElement | FakeText, visit: (node: FakeElement | FakeText) => void) {
  visit(node)
  if (node.nodeType === 1) for (const child of node.childNodes) walk(child, visit)
}

function serialize(node: FakeElement | FakeText): string {
  if (node.nodeType === 3) return node.textContent.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const attrs = Object.entries(node.attrs)
    .map(([name, value]) => ` ${name}="${String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`)
    .join('')
  return `<${node.tag}${node.className ? ` class="${node.className}"` : ''}${attrs}>${node.childNodes.map(serialize).join('')}</${node.tag}>`
}

test('markdown renderer keeps raw HTML as text, blocks dangerous URLs and never renders remote images', () => {
  assert.equal(sanitizeUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(sanitizeUrl('mailto:person@example.com'), 'mailto:person@example.com')
  for (const bad of [
    'javascript:alert(1)', 'data:text/html,hola', 'vbscript:x', 'file:///etc/passwd',
    'https://user:pass@example.com/x', 'https://example.com/a b', 'https://example.com/a\nb',
    'https://example.com\\evil', '', 'jav&#x61;script:alert(1)',
  ]) assert.equal(sanitizeUrl(bad), null, bad)

  const source = [
    '<script>alert("xss")</script> y <img src=x onerror=alert(2)>',
    '',
    '**negrita** y `codigo <b>`',
    '',
    '[seguro](https://example.com/a?x=1) [peligro](javascript:alert(1)) [datos](data:text/html,hola) [credenciales](https://user:pass@example.com/x)',
    '',
    '![remota](https://tracker.example/pixel.png)',
    '',
    '```html',
    '<svg onload=alert(3)>',
    '```',
    '',
    '| Col | Otra |',
    '| --- | --- |',
    '| <b>uno</b> | dos |',
  ].join('\n')

  const doc = new FakeDocument()
  const rendered = renderMarkdown(source, doc as unknown as Document) as unknown as FakeElement
  const html = serialize(rendered)
  const forbiddenTags = new Set(['script', 'img', 'style', 'svg', 'iframe', 'object', 'embed', 'form', 'input', 'video', 'audio', 'source'])
  const links: FakeElement[] = []
  walk(rendered, (node) => {
    if (node.nodeType !== 1) return
    assert.equal(forbiddenTags.has(node.tag), false, `forbidden tag ${node.tag}`)
    assert.equal(/^on/i.test(node.tag), false)
    for (const name of Object.keys(node.attrs)) {
      assert.equal(/^on/i.test(name), false, `event handler attribute ${name}`)
      assert.equal(name === 'style' || name === 'src' || name === 'srcset', false, `dangerous attribute ${name}`)
    }
    if (node.tag === 'a') links.push(node)
  })
  assert.ok(links.some((link) => link.attrs.href === 'https://example.com/a?x=1'))
  assert.ok(links.some((link) => link.attrs.href === 'https://tracker.example/pixel.png'))
  assert.ok(links.every((link) => /^(https?:|mailto:)/.test(link.attrs.href)))
  assert.ok(links.every((link) => link.attrs.target === '_blank' && link.attrs.rel === 'noopener noreferrer nofollow'))
  assert.equal(links.some((link) => link.textContent.includes('peligro')), false)
  assert.ok(rendered.textContent.includes('peligro'))
  assert.ok(rendered.textContent.includes('credenciales'))
  assert.ok(rendered.textContent.includes('Imagen: remota'))
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('<script'), false)
  assert.ok(html.includes('&lt;script&gt;alert("xss")&lt;/script&gt;'))
  assert.ok(html.includes('&lt;svg onload=alert(3)&gt;'))
  assert.ok(html.includes('&lt;b&gt;uno&lt;/b&gt;'))

  const blocks = parseMarkdown('# Título\n\n- uno\n- dos\n\n> cita\n\n---')
  assert.deepEqual(blocks.map((block) => block.type), ['heading', 'list', 'blockquote', 'hr'])
})

// ---------- Reductor SSE e idempotencia ----------

test('SSE reducer builds real turns, hides internal traces and is idempotent on full log replay', () => {
  const events = [
    { type: 'reset', coros: false },
    { type: 'ready', ok: true, steps: { memoria: true } },
    { type: 'ask', prompt: 'Hola' },
    { type: 'text', text: 'Hola ' },
    { type: 'tool', id: 'tool-1', name: 'buscar', input: '{"q":"x"}' },
    { type: 'toolEnd', id: 'tool-1', ok: true },
    { type: 'text', text: 'mundo' },
    { type: 'done', stopReason: 'end_turn', trace: [{ role: 'assistant', blocks: ['reasoning'] }] },
  ]
  let state = createInitialState()
  for (const event of events) state = reduceEvent(state, event)
  assert.equal(state.ready, true)
  assert.equal(state.readyKnown, true)
  assert.equal(state.busy, false)
  assert.equal(state.turns.length, 1)
  const turn = state.turns[0]
  assert.equal(turn.status, 'done')
  assert.equal(turn.prompt, 'Hola')
  assert.deepEqual(turn.blocks.map((block: { type: string }) => block.type), ['text', 'tool', 'text'])
  assert.equal(turn.blocks[0].text + turn.blocks[2].text, 'Hola mundo')
  assert.equal(turn.blocks[1].state, 'ok')
  const serialized = JSON.stringify(state)
  assert.equal(serialized.includes('stopReason'), false)
  assert.equal(serialized.includes('reasoning'), false)
  assert.equal(serialized.includes('trace'), false)
  assert.equal(serialized.includes('steps'), false)

  // Al reconectar, el servidor reenvía el log completo empezando por reset.
  let replayed = state
  for (const event of events) replayed = reduceEvent(replayed, event)
  assert.deepEqual(replayed, state)
})

test('SSE reducer handles subagents, errors, inactivity, crashes and unknown events without leaking details', () => {
  let state = createInitialState()
  for (const event of [
    { type: 'reset' }, { type: 'ready', ok: true }, { type: 'ask', prompt: 'Investiga' },
    { type: 'tool', by: 'experto', id: 'sub-1', name: 'leer', input: '{}' },
    { type: 'text', by: 'experto', text: 'avance' },
    { type: 'text', by: 'experto', text: ' final' },
    { type: 'toolEnd', by: 'experto', id: 'sub-1', ok: true },
    { type: 'text', text: 'Resultado' }, { type: 'done', stopReason: 'end_turn', trace: [] },
  ]) state = reduceEvent(state, event)
  const subagent = state.turns[0].blocks.find((block: { type: string }) => block.type === 'subagent')
  assert.equal(subagent.name, 'experto')
  assert.equal(subagent.state, 'done')
  assert.equal(subagent.text, 'avance final')
  assert.equal(subagent.tools[0].state, 'ok')

  let failing = createInitialState()
  for (const event of [{ type: 'ready', ok: true }, { type: 'ask', prompt: 'x' }, { type: 'tool', id: 'a', name: 't', input: '' }, { type: 'error', text: 'Fallo del modelo' }]) {
    failing = reduceEvent(failing, event)
  }
  assert.equal(failing.busy, false)
  assert.equal(failing.turns[0].status, 'error')
  assert.equal(failing.turns[0].error, 'Fallo del modelo')
  assert.equal(failing.turns[0].blocks[0].state, 'error')

  let interrupted = createInitialState()
  for (const event of [{ type: 'ready', ok: true }, { type: 'ask', prompt: 'x' }, { type: 'text', text: 'parcial' }, { type: 'inactive' }]) {
    interrupted = reduceEvent(interrupted, event)
  }
  assert.equal(interrupted.inactive, true)
  assert.equal(interrupted.ready, false)
  assert.equal(interrupted.busy, false)
  assert.match(interrupted.turns[0].error, /desactivó/)

  const crashed = reduceEvent(interrupted, { type: 'crash', text: 'stderr secreto completo' })
  assert.equal(crashed.crashCount, 1)
  assert.equal(JSON.stringify(crashed).includes('secreto'), false)
  assert.equal(reduceEvent(crashed, { type: 'evento-futuro', data: 1 }), crashed)

  const notReady = reduceEvent({ ...createInitialState(), busy: true }, { type: 'ready', ok: false })
  assert.equal(notReady.readyKnown, true)
  assert.equal(notReady.ready, false)
  assert.equal(notReady.busy, false)
})

// ---------- Cliente SSE ----------

class FakeEventSource {
  static instances: FakeEventSource[] = []
  static reset() { FakeEventSource.instances = [] }
  url: string
  options: unknown
  readyState = 0
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(url: string, options: unknown) {
    this.url = url
    this.options = options
    FakeEventSource.instances.push(this)
  }
  close() { this.closed = true; this.readyState = 2 }
  open() { this.readyState = 1; this.onopen?.() }
  message(data: string) { this.onmessage?.({ data }) }
  fail(readyState = 2) { this.readyState = readyState; this.onerror?.() }
}

function fakeTimers() {
  const timers: Array<{ fn: () => void; delay: number; cancelled: boolean }> = []
  return {
    timers,
    setTimeoutImpl(fn: () => void, delay: number) {
      const timer = { fn, delay, cancelled: false }
      timers.push(timer)
      return timer
    },
    clearTimeoutImpl(timer: { cancelled: boolean } | undefined) { if (timer) timer.cancelled = true },
    run() {
      const pending = timers.splice(0)
      for (const timer of pending) if (!timer.cancelled) timer.fn()
    },
  }
}

test('SSE client parses events, reconnects with backoff and stops permanently on 401', async () => {
  FakeEventSource.reset()
  const timers = fakeTimers()
  const events: unknown[] = []
  const states: string[] = []
  const parseErrors: unknown[] = []
  let checks = 0
  const client = createSseClient({
    EventSourceImpl: FakeEventSource,
    url: '/events?path=%2F',
    onEvent: (event: unknown) => events.push(event),
    onState: (state: string) => states.push(state),
    onParseError: (event: unknown) => parseErrors.push(event),
    checkSession: async () => { checks += 1; return 'ok' },
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  })
  assert.equal(FakeEventSource.instances.length, 1)
  const first = FakeEventSource.instances[0]
  assert.equal(first.url, '/events?path=%2F')
  assert.deepEqual(first.options, { withCredentials: true })
  assert.equal(states.at(-1), 'connecting')
  first.open()
  assert.equal(client.getState(), 'open')
  first.message('{"type":"ready","ok":true}')
  first.message('not-json')
  first.message('{"type":123}')
  assert.deepEqual(events, [{ type: 'ready', ok: true }])
  assert.equal(parseErrors.length, 2)

  first.fail()
  assert.equal(client.getState(), 'reconnecting')
  await flush()
  assert.equal(checks, 1)
  assert.equal(timers.timers.length, 1)
  assert.equal(timers.timers[0].delay, 1000)
  timers.run()
  assert.equal(FakeEventSource.instances.length, 2)
  const second = FakeEventSource.instances[1]
  assert.equal(client.getState(), 'reconnecting')
  second.fail()
  await flush()
  assert.equal(timers.timers.at(-1)?.delay, 2000)
  timers.run()
  const third = FakeEventSource.instances.at(-1)!
  third.open()
  assert.equal(client.getState(), 'open')
  client.close()
  assert.equal(client.getState(), 'closed')
  assert.equal(third.closed, true)
  assert.equal(timers.timers.some((timer) => !timer.cancelled), false)

  FakeEventSource.reset()
  const expiredTimers = fakeTimers()
  let expiringChecks = 0
  const expired = createSseClient({
    EventSourceImpl: FakeEventSource,
    url: '/events?path=%2F',
    checkSession: async () => { expiringChecks += 1; return 'unauthorized' },
    setTimeoutImpl: expiredTimers.setTimeoutImpl,
    clearTimeoutImpl: expiredTimers.clearTimeoutImpl,
  })
  FakeEventSource.instances[0].fail()
  await flush()
  assert.equal(expiringChecks, 1)
  assert.equal(expired.getState(), 'unauthorized')
  assert.equal(expiredTimers.timers.length, 0)
  assert.equal(FakeEventSource.instances.length, 1)
  expiredTimers.run()
  assert.equal(FakeEventSource.instances.length, 1)
})

// ---------- API y sesión ----------

test('API client maps auth, CSRF, busy and network errors without losing prompt semantics', async () => {
  assert.equal(safeNext('/settings'), '/settings')
  assert.equal(safeNext('/solution'), '/solution')
  assert.equal(safeNext('https://evil.example'), '/')
  assert.equal(loginUrlFor({ pathname: '/settings' }), '/auth/login?next=%2Fsettings')
  assert.equal(loginUrlFor({ pathname: '/unknown' }), '/auth/login?next=%2F')

  let redirects = 0
  const unauthorizedApi = createApi({
    fetchImpl: async () => new Response('Authentication required', { status: 401 }),
    location: { pathname: '/', assign() {} },
    onUnauthorized: () => { redirects += 1 },
  })
  await assert.rejects(unauthorizedApi.getSession(), (error: unknown) => error instanceof ApiError && error.status === 401 && error.code === 'UNAUTHORIZED')
  await assert.rejects(unauthorizedApi.sendPrompt('hola'), (error: unknown) => error instanceof ApiError && error.status === 401)
  await assert.rejects(unauthorizedApi.resetConversation(), (error: unknown) => error instanceof ApiError && error.status === 401)
  assert.equal(redirects, 1)
  assert.equal(await unauthorizedApi.checkSession(), 'unauthorized')
  assert.equal(redirects, 1)

  const calls: Array<{ url: string; init?: RequestInit }> = []
  let behavior: { status: number; body?: string } | 'network' = { status: 200, body: '{"ok":true}' }
  const api = createApi({
    fetchImpl: async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (behavior === 'network') throw new TypeError('offline')
      return new Response(behavior.body ?? '', { status: behavior.status })
    },
    location: { pathname: '/', assign() {} },
    onUnauthorized: () => { redirects += 1 },
  })

  await api.sendPrompt('  hola  ')
  assert.equal(calls.at(-1)?.url, '/ask?path=%2F')
  assert.equal(calls.at(-1)?.init?.method, 'POST')
  assert.equal(calls.at(-1)?.init?.credentials, 'same-origin')
  assert.equal(calls.at(-1)?.init?.body, '{"prompt":"  hola  "}')

  behavior = { status: 409 }
  await assert.rejects(api.sendPrompt('hola'), (error: unknown) => error instanceof ApiError && error.code === 'BUSY')
  behavior = { status: 400 }
  await assert.rejects(api.sendPrompt('hola'), (error: unknown) => error instanceof ApiError && error.code === 'BAD_REQUEST')
  behavior = { status: 403 }
  await assert.rejects(api.resetConversation(), (error: unknown) => error instanceof ApiError && error.code === 'FORBIDDEN')
  await assert.rejects(api.setPage('/'), (error: unknown) => error instanceof ApiError && error.code === 'FORBIDDEN')
  assert.equal(redirects, 1)
  behavior = 'network'
  await assert.rejects(api.sendPrompt('hola'), (error: unknown) => error instanceof ApiError && error.code === 'NETWORK')
  behavior = { status: 200, body: '{"ok":true}' }
  const session = await api.getSession()
  assert.deepEqual(session, { ok: true })
  const sessionCall = calls.at(-1)
  assert.equal(sessionCall?.url, '/auth/session')
  assert.equal(sessionCall?.init?.cache, 'no-store')
  await api.resetConversation()
  assert.equal(calls.at(-1)?.url, '/reset')
  await api.setPage('/settings')
  assert.equal(calls.at(-1)?.url, '/page?path=%2Fsettings')
  assert.equal(await api.checkSession(), 'ok')
})

// ---------- Compositor ----------

class FakeTarget {
  handlers: Record<string, (event: any) => unknown> = {}
  addEventListener(name: string, handler: (event: any) => unknown) { this.handlers[name] = handler }
}

class FakeInput extends FakeTarget {
  value = ''
  disabled = false
  placeholder = ''
  style: Record<string, string> = {}
  scrollHeight = 28
  attrs: Record<string, string> = {}
  focused = false
  setAttribute(name: string, value: string) { this.attrs[name] = value }
  focus() { this.focused = true }
}

class FakeSend extends FakeTarget {
  disabled = false
  attrs: Record<string, string> = {}
  classes = new Set<string>()
  classList = { toggle: (name: string, active?: boolean) => { if (active) this.classes.add(name); else this.classes.delete(name) } }
  setAttribute(name: string, value: string) { this.attrs[name] = value }
}

function composerHarness() {
  const form = new FakeTarget()
  const input = new FakeInput()
  const sendButton = new FakeSend()
  const errorNode = { hidden: true, textContent: '' }
  const charCount = { hidden: true, textContent: '' }
  const hint = { textContent: '' }
  return { form, input, sendButton, errorNode, charCount, hint }
}

test('composer rules honor IME, mobile Enter, Shift+Enter, length limits and no duplicate submissions', async () => {
  assert.equal(enterAction({ key: 'Enter', finePointer: true }), 'send')
  assert.equal(enterAction({ key: 'Enter', shiftKey: true, finePointer: true }), 'newline')
  assert.equal(enterAction({ key: 'Enter', finePointer: false }), 'newline')
  assert.equal(enterAction({ key: 'Enter', isComposing: true, finePointer: true }), 'none')
  assert.equal(enterAction({ key: 'a', finePointer: true }), 'none')
  assert.equal(canSubmitPrompt({ value: 'hola', disabled: false, busy: false, submitting: false }), true)
  assert.equal(canSubmitPrompt({ value: '   ', disabled: false, busy: false, submitting: false }), false)
  assert.equal(canSubmitPrompt({ value: 'hola', disabled: true, busy: false, submitting: false }), false)
  assert.equal(canSubmitPrompt({ value: 'hola', disabled: false, busy: true, submitting: false }), false)
  assert.equal(canSubmitPrompt({ value: 'hola', disabled: false, busy: false, submitting: true }), false)
  assert.equal(canSubmitPrompt({ value: 'x'.repeat(MAX_PROMPT_LENGTH), disabled: false, busy: false, submitting: false }), true)
  assert.equal(canSubmitPrompt({ value: 'x'.repeat(MAX_PROMPT_LENGTH + 1), disabled: false, busy: false, submitting: false }), false)

  const ui = composerHarness()
  const calls: string[] = []
  let resolver: (value: { ok: boolean; error?: string }) => void = () => {}
  const composer = createComposer({
    ...ui,
    onSubmit: (prompt: string) => {
      calls.push(prompt)
      return new Promise((resolve) => { resolver = resolve })
    },
  })
  composer.setState({ disabled: false, busy: false, placeholder: 'Escribe un mensaje…' })
  assert.equal(ui.input.disabled, false)
  assert.equal(ui.sendButton.disabled, true)

  ui.input.value = 'primer mensaje'
  ui.input.handlers.input({})
  assert.equal(ui.sendButton.disabled, false)
  const prevented: number[] = []
  const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, preventDefault: () => prevented.push(1) }
  ui.input.handlers.keydown(enter)
  ui.input.handlers.keydown(enter)
  ui.form.handlers.submit({ preventDefault() {} })
  assert.deepEqual(calls, ['primer mensaje'])
  assert.equal(prevented.length, 2)
  assert.equal(ui.sendButton.disabled, true)
  assert.equal(ui.input.value, 'primer mensaje')

  resolver({ ok: false, error: 'Sin conexión' })
  await flush()
  assert.equal(ui.input.value, 'primer mensaje')
  assert.equal(ui.errorNode.hidden, false)
  assert.equal(ui.errorNode.textContent, 'Sin conexión')
  assert.equal(ui.sendButton.disabled, false)

  ui.input.value = 'primer mensaje ampliado'
  ui.input.handlers.input({})
  assert.equal(ui.errorNode.hidden, true)
  ui.input.handlers.keydown(enter)
  assert.equal(calls.length, 2)
  resolver({ ok: true })
  await flush()
  assert.equal(ui.input.value, '')
  assert.equal(ui.input.style.height, '28px')
  assert.equal(ui.errorNode.hidden, true)

  ui.input.value = 'x'.repeat(7000)
  ui.input.handlers.input({})
  assert.equal(ui.charCount.hidden, false)
  assert.equal(ui.charCount.textContent, `7000 / ${MAX_PROMPT_LENGTH}`)

  // Shift+Enter y IME no envían.
  ui.input.value = 'linea'
  ui.input.handlers.input({})
  ui.input.handlers.keydown({ ...enter, shiftKey: true })
  ui.input.handlers.compositionstart({})
  ui.input.handlers.keydown(enter)
  assert.equal(calls.length, 2)
  ui.input.handlers.compositionend({})
  ui.input.handlers.keydown(enter)
  assert.equal(calls.length, 3)
  resolver({ ok: true })
  await flush()

  // En puntero táctil (móvil), Enter inserta salto de línea y el botón sí envía.
  const previousMatchMedia = globalThis.matchMedia
  globalThis.matchMedia = ((query: string) => ({ matches: !query.includes('pointer: fine') })) as typeof globalThis.matchMedia
  try {
    const mobileUi = composerHarness()
    const mobileCalls: string[] = []
    createComposer({
      ...mobileUi,
      onSubmit: async (prompt: string) => { mobileCalls.push(prompt); return { ok: true } },
    }).setState({ disabled: false, busy: false })
    mobileUi.input.value = 'desde movil'
    mobileUi.input.handlers.input({})
    let mobilePrevented = 0
    mobileUi.input.handlers.keydown({ ...enter, preventDefault: () => { mobilePrevented += 1 } })
    assert.equal(mobileCalls.length, 0)
    assert.equal(mobilePrevented, 0)
    mobileUi.form.handlers.submit({ preventDefault() {} })
    await flush()
    assert.deepEqual(mobileCalls, ['desde movil'])
    assert.equal(mobileUi.input.value, '')
  } finally {
    globalThis.matchMedia = previousMatchMedia
  }
})

test('composer preserves its height when hidden and remeasures when shown', () => {
  const ui = composerHarness()
  ui.input.scrollHeight = 0
  ui.input.style.height = '76px'
  const composer = createComposer({ ...ui, onSubmit: async () => ({ ok: true }) })
  assert.equal(ui.input.style.height, '76px')
  ui.input.scrollHeight = 48
  composer.resize()
  assert.equal(ui.input.style.height, '48px')
  ui.input.scrollHeight = 280
  composer.resize()
  assert.equal(ui.input.style.height, '200px')
  assert.equal(ui.input.style.overflowY, 'auto')
  ui.input.scrollHeight = 0
  composer.clear()
  assert.equal(ui.input.style.height, '200px')
  ui.input.scrollHeight = 44
  composer.resize()
  assert.equal(ui.input.style.height, '44px')
  assert.equal(ui.input.style.overflowY, 'hidden')
})

// ---------- Utilidades UI ----------

test('clipboard, scroll, store, initials and header indicators remain small and real', async () => {
  assert.equal(initials('Ana María López'), 'AL')
  assert.equal(initials('admin'), 'AD')
  assert.equal(initials(''), '?')

  let stored = 0
  const store = createStore(1)
  const unsubscribe = store.subscribe((value: number) => { stored = value })
  store.setState(2)
  store.update((value: number) => value + 3)
  assert.equal(store.getState(), 5)
  assert.equal(stored, 5)
  unsubscribe()
  assert.equal(store.listenerCount(), 0)

  assert.equal(isNearBottom({ scrollTop: 150, clientHeight: 300, scrollHeight: 500 }), true)
  assert.equal(isNearBottom({ scrollTop: 0, clientHeight: 300, scrollHeight: 1200 }), false)

  let copied = ''
  const okClipboard = await copyText('texto', {
    navigator: { clipboard: { writeText: async (value: string) => { copied = value } } },
    document: undefined,
  })
  assert.deepEqual(okClipboard, { ok: true, method: 'clipboard' })
  assert.equal(copied, 'texto')

  const appended: FakeTextArea[] = []
  class FakeTextArea {
    value = ''
    style: Record<string, string> = {}
    attrs: Record<string, string> = {}
    removed = false
    focused = false
    selected = false
    setAttribute(name: string, value: string) { this.attrs[name] = value }
    focus() { this.focused = true }
    select() { this.selected = true }
    setSelectionRange() {}
    remove() { this.removed = true }
  }
  const fallbackDoc = {
    body: { append(node: FakeTextArea) { appended.push(node) } },
    createElement() { return new FakeTextArea() },
    execCommand(command: string) { assert.equal(command, 'copy'); return true },
  }
  const fallback = await copyText('respaldo', {
    navigator: { clipboard: { writeText: async () => { throw new Error('no secure context') } } },
    document: fallbackDoc,
  })
  assert.deepEqual(fallback, { ok: true, method: 'execCommand' })
  assert.equal(appended[0].value, 'respaldo')
  assert.equal(appended[0].removed, true)
  assert.equal(appended[0].selected, true)
  fallbackDoc.execCommand = () => false
  const failed = await copyText('x', { navigator: {}, document: fallbackDoc })
  assert.deepEqual(failed, { ok: false })

  const connection = { dataset: {} as Record<string, string>, attrs: {} as Record<string, string>, setAttribute(name: string, value: string) { this.attrs[name] = value } }
  const agent = { dataset: {} as Record<string, string>, attrs: {} as Record<string, string>, setAttribute(name: string, value: string) { this.attrs[name] = value } }
  const connectionLabel = { textContent: '' }
  const agentLabel = { textContent: '' }
  const title = { textContent: '' }
  const header = createHeader({ connectionChip: connection, connectionLabel, agentChip: agent, agentLabel, title })
  header.setConnection('open')
  assert.equal(connection.dataset.state, 'ok')
  assert.equal(connectionLabel.textContent, 'Conectado')
  header.setConnection('reconnecting')
  assert.equal(connection.dataset.state, 'reconnecting')
  header.setAgent({ ready: true, readyKnown: true, busy: false, inactive: false })
  assert.equal(agent.dataset.state, 'ok')
  assert.equal(agentLabel.textContent, 'Listo')
  header.setAgent({ ready: true, readyKnown: true, busy: true, inactive: false })
  assert.equal(agent.dataset.state, 'busy')
  assert.equal(agentLabel.textContent, 'Generando')
  header.setAgent({ ready: false, readyKnown: true, busy: false, inactive: true })
  assert.equal(agent.dataset.state, 'error')
  assert.equal(agentLabel.textContent, 'Inactivo')
  header.setTitle('Conversación')
  assert.equal(title.textContent, 'Conversación')
})

// ---------- Inventario y contratos estáticos ----------

function assetFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = `${prefix}${entry.name}`
    return entry.isDirectory() ? assetFiles(fileURLToPath(new URL(`./assets/${relative}/`, import.meta.url)), `${relative}/`) : [`/assets/${relative}`]
  })
}

test('asset manifest covers every file and shell IDs/references stay consistent', () => {
  const root = fileURLToPath(new URL('./assets/', import.meta.url))
  // Type declarations support the server import and must never be served as browser assets.
  const declaration = '/assets/js/gguf-role.d.ts'
  assert.equal(ASSET_PATHS.some(path => path === declaration), false)
  assert.deepEqual(assetFiles(root).filter(path => path !== declaration).sort(), [...ASSET_PATHS].sort())

  const indexHtml = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
  const settingsHtml = readFileSync(new URL('./settings.html', import.meta.url), 'utf8')
  const mainJs = readAsset('js/main.js')
  const settingsJs = readAsset('js/settings.js')
  const idsOf = (html: string) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]))
  const indexIds = idsOf(indexHtml + settingsHtml)
  for (const [, id] of mainJs.matchAll(/\$\('([^']+)'\)/g)) assert.ok(indexIds.has(id), `main.js references missing #${id}`)
  const settingsIds = idsOf(settingsHtml)
  for (const [, id] of settingsJs.matchAll(/\$\('([^']+)'\)/g)) assert.ok(settingsIds.has(id), `settings.js references missing #${id}`)

  const allUi = [indexHtml, settingsHtml, mainJs, ...ASSET_PATHS.filter((path) => /\.(css|js|svg)$/.test(path)).map((path) => readAsset(path.slice('/assets/'.length)))].join('\n')
  assert.equal(/entrenadora|fisio|nutricionista|agent\.ts|agent\.solution\.ts|entrenadora\.png|Geist Pixel/i.test(allUi), false)
  assert.equal(/composer-future|stopReason/.test(indexHtml), false)
  assert.match(indexHtml, /id="model-selector"/)
  assert.match(indexHtml, /id="model-picker-dialog"/)
  assert.equal(/localStorage|sessionStorage/.test(indexHtml), false)
  assert.equal(indexHtml.includes('<img'), false)
  assert.match(indexHtml, /Memoria[\s\S]*?Próximamente/)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(indexHtml), false)
  assert.equal(/<style[\s>]/.test(indexHtml), false)
})
