import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
// @ts-expect-error The browser ships native JS outside the TypeScript project.
import { browserChatHref, browserChatRoute, browserPickerModels, createBrowserChat } from './assets/js/browser-chat.js'

type BrowserTurn = { prompt: string, metadata: { model: { id: string } } }
type TextBlock = { type: string, text: string }
type HistoryEntry = { id: string }

const model = { id: 'https://huggingface.co/org/repo/resolve/commit/mini.gguf', repoId: 'org/repo', path: 'mini.gguf' }
const other = { ...model, id: `${model.id}2`, path: 'other.gguf' }
const [ref, otherRef] = browserPickerModels([model, other])

class LocalStorage {
  items = new Map<string, string>()
  get length() { return this.items.size }
  key(i: number) { return [...this.items.keys()][i] ?? null }
  getItem(key: string) { return this.items.get(key) ?? null }
  setItem(key: string, value: string) { this.items.set(key, value) }
  removeItem(key: string) { this.items.delete(key) }
}

function harness(storage = new LocalStorage(), account = 'account/one') {
  const calls: unknown[][] = []
  const chats: { signal: AbortSignal, onDelta: (text: string) => void, resolve: (text: string) => void }[] = []
  const notices: string[] = []
  const engine = {
    loadedModel: null as null | { id: string },
    async load(id: string) { calls.push(['load', id]); return engine.loadedModel = { id } },
    unload() { calls.push(['unload']); engine.loadedModel = null },
    chat(messages: unknown, { signal, onDelta }: { signal: AbortSignal, onDelta: (text: string) => void }) {
      calls.push(['chat', messages]);
      return new Promise<string>((resolve, reject) => {
        chats.push({ signal, onDelta, resolve });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  }
  let serial = 0
  const chat = createBrowserChat({ engine, storage: () => storage, newId: () => `${++serial}`, onError: (message: string) => notices.push(message) })
  chat.setAccount(account)
  return { calls, chats, chat, engine, storage, notices }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

test('browser routing is explicit, including a blank local chat; server URLs remain server URLs', () => {
  assert.equal(browserChatRoute(new URLSearchParams('chat=server')), null)
  assert.deepEqual(browserChatRoute(new URLSearchParams('browser=&chat=server')), { id: '' })
  assert.equal(browserChatHref('random+id'), '/?browser=random%2Bid')
  assert.equal(browserChatHref(), '/?browser=')
  assert.equal(ref.execution, 'browser')
  assert.equal(ref.capabilities.tools, 'unsupported')
  assert.equal(ref.modelId, model.id)
})

test('streams text only and restores browser history and per-turn model metadata only for its account', async () => {
  const { chat, calls, chats, storage } = harness()
  chat.open('')
  chat.select(ref)
  const first = chat.submit('privado')
  await tick()
  const initial = calls.slice()
  chats[0].onDelta('pri')
  assert.equal(chat.state().busy, true)
  assert.deepEqual(chat.state().turns[0].blocks.map((block: TextBlock) => [block.type, block.text]), [['text', 'pri']])
  chats[0].resolve('primero')
  await first.completion
  assert.deepEqual(initial, [['load', model.id], ['chat', [{ role: 'user', content: 'privado' }]]])
  chat.select(otherRef)
  const second = chat.submit('otra pregunta')
  await tick()
  assert.deepEqual(calls.slice(2), [['unload'], ['load', other.id], ['chat', [
    { role: 'user', content: 'privado' }, { role: 'assistant', content: 'primero' }, { role: 'user', content: 'otra pregunta' },
  ]]])
  chats[1].resolve('segundo')
  await second.completion
  const restored = harness(storage).chat
  restored.open(first.id)
  assert.equal(restored.state().conversation.modelSelection.modelId, other.id)
  assert.deepEqual(restored.state().turns.map((turn: BrowserTurn) => [turn.prompt, turn.metadata.model.id]), [['privado', model.id], ['otra pregunta', other.id]])
  assert.deepEqual(restored.list().map((item: HistoryEntry) => item.id), [first.id])
  const foreign = harness(storage, 'account/two').chat
  assert.deepEqual(foreign.list(), [])
  assert.throws(() => foreign.open(first.id), { message: 'No se encontró este chat en el navegador para esta cuenta.' })
  assert.equal(foreign.state().ready, false)
  assert.deepEqual(foreign.state().turns, [])
  restored.remove(first.id)
  assert.deepEqual(harness(storage).chat.list(), [])
})

test('abort, navigation and a failed load never call another provider or append late deltas', async () => {
  const { chat, calls, chats, engine } = harness()
  chat.open('')
  chat.select(ref)
  const first = chat.submit('detener')
  await tick()
  chats[0].onDelta('parte')
  chat.cancel()
  chats[0].onDelta('tarde')
  await first.completion
  assert.equal(chats[0].signal.aborted, true)
  assert.equal(chat.state().busy, false)
  assert.equal(chat.state().turns[0].error, 'Respuesta detenida.')
  assert.equal(chat.state().turns[0].blocks[0].text, 'parte')

  engine.load = async id => { calls.push(['load', id]); throw Object.assign(new Error('raw runtime detail'), { code: 'not-downloaded' }) }
  const failed = chat.submit('no enviar')
  await failed.completion
  assert.deepEqual(calls, [['load', model.id], ['chat', [{ role: 'user', content: 'detener' }]], ['unload'], ['load', model.id]])
  assert.equal(chat.state().turns[1].error, 'El modelo ya no está descargado en este navegador. Descargalo de nuevo desde Modelos.')
  assert.equal(chat.state().conversation.modelSelection.modelId, model.id)
  assert.equal(chat.state().busy, false)

  engine.load = async id => engine.loadedModel = { id }
  const third = chat.submit('salir')
  await tick()
  chat.leave()
  await third.completion
  assert.equal(chats[1].signal.aborted, true)
  assert.equal(engine.loadedModel, null)
  assert.deepEqual(chat.state().turns, [])
  assert.throws(() => chat.submit('no enviar'), { message: 'Elegí un modelo descargado en este navegador.' })
})

test('missing account and local storage write failures reject before loading or sending', () => {
  const { chat, calls, storage } = harness()
  chat.setAccount('')
  assert.throws(() => chat.open(''), { message: 'No se pudo verificar la cuenta para el chat en el navegador.' })
  assert.deepEqual(chat.list(), [])
  chat.setAccount('account/one')
  chat.open('')
  chat.select(ref)
  storage.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }
  assert.throws(() => chat.submit('no enviar'), { message: 'No se pudo guardar el chat en este navegador. Revisá el almacenamiento disponible.' })
  assert.deepEqual(calls, [])
  assert.deepEqual(chat.state().turns, [])
  assert.deepEqual(chat.list(), [])
})

test('legacy auxiliary chats remain readable but cannot generate or change stored data on rejection', () => {
  const { chat, calls, engine, storage } = harness()
  for (const path of ['mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 'mmproj-F16.gguf']) {
    const source = { ...model, id: model.id.replace('mini.gguf', path), path }
    const legacy = { ...ref, modelId: source.id, modelDisplayName: path }
    const previous = { id: path, title: path, model: legacy, updatedAt: '2026-01-01',
      turns: [{ id: 'previous', prompt: 'hola', text: 'hola', status: 'done', error: '', model: legacy }] }
    storage.setItem(`personal-ai.browser-chat.v1:account%2Fone:${path}`, JSON.stringify(previous))
    chat.open(path)
    assert.equal(chat.state().turns[0].prompt, 'hola')
    engine.loadedModel = { id: source.id }
    const before = [...storage.items]
    const message = /requiere.*modelo base.*[Ee]legí/u
    assert.throws(() => chat.submit('no enviar'), { message })
    assert.throws(() => chat.select(legacy), { message })
    assert.deepEqual(calls, [])
    assert.deepEqual([...storage.items], before)
    assert.deepEqual(browserPickerModels([source, model]), [ref])
  }
})

// Minimal document fixture for the real shell, composer and picker. Stub rendering and the WASM motor,
// but exercise routing, model choice, network calls, account storage and the actual submit/cancel handlers.
class NodeFixture extends EventTarget {
  children: NodeFixture[] = []
  attrs = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = { setProperty() {}, height: '', overflowY: '' }
  classList = { toggle() {}, contains() { return false } }
  textContent = ''
  className = ''
  value = ''
  open = false
  hidden = false
  disabled = false
  onclick?: (event: Event) => void
  readonly tag: string
  constructor(tag = '') { super(); this.tag = tag }
  setAttribute(key: string, value: string) { this.attrs.set(key, value) }
  removeAttribute(key: string) { this.attrs.delete(key) }
  getAttribute(key: string) { return this.attrs.get(key) ?? null }
  get childElementCount() { return this.children.length }
  get firstElementChild() { return this.children[0] }
  append(...nodes: NodeFixture[]) { this.children.push(...nodes.flatMap(node => node.tag === '#fragment' ? node.children : [node])) }
  replaceChildren(...nodes: NodeFixture[]) { this.children = []; this.append(...nodes) }
  after() {}
  focus() {}
  querySelectorAll() { return [] }
  querySelector() { return new NodeFixture() }
  closest() { return this }
  showModal() { this.open = true }
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
  click() { this.dispatchEvent(new Event('click')) }
}

let documentId = 0
async function bootShell(t: TestContext, route = '/', sessionStorage = new LocalStorage(),
  account = 'account/one', shared = harness()) {
  const ids = new Map<string, NodeFixture>()
  const node = (id: string) => {
    if (!ids.has(id)) ids.set(id, new NodeFixture())
    return ids.get(id)!
  }
  const document = Object.assign(new NodeFixture(), {
    getElementById: node, createElement: (tag: string) => new NodeFixture(tag),
    createDocumentFragment: () => new NodeFixture('#fragment'), documentElement: new NodeFixture(),
  })
  const initial = new URL(route, 'https://example.test')
  const navigations: string[] = []
  const pushes: string[] = []
  const location = { pathname: initial.pathname, search: initial.search, hash: initial.hash, origin: initial.origin,
    assign: (href: string) => { navigations.push(href) }, reload: () => { navigations.push('reload') } }
  const setUrl = (_state: unknown, _title: string, href: string) => {
    const url = new URL(href, location.origin)
    location.pathname = url.pathname
    location.search = url.search
    location.hash = url.hash
  }
  const clickLink = (href: string, brand = false) => {
    const url = new URL(href, location.origin)
    const event = Object.assign(new Event('click', { cancelable: true }), { button: 0 })
    const link = Object.assign(new NodeFixture('a'), {
      pathname: url.pathname, search: url.search, hash: url.hash, origin: url.origin,
      classList: { toggle() {}, contains(name: string) { return brand && name === 'brand' } },
    })
    Object.defineProperty(event, 'target', { value: link })
    document.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
  }
  const shellEvents = new EventTarget()
  const sent: unknown[] = []
  let historyFetched!: () => void
  const historyFetch = new Promise<void>(resolve => { historyFetched = resolve })
  const streams: Stream[] = []
  class Stream {
    onmessage?: (message: { data: string }) => void
    closed = false
    readonly url: string
    constructor(url: string) { this.url = url; streams.push(this) }
    close() { this.closed = true }
    emit(value: object) { this.onmessage?.({ data: JSON.stringify(value) }) }
  }
  const { engine, chats, calls, storage } = shared
  Object.assign(engine, { list: async () => [model] })
  const serverModel = { providerId: 'cloud', modelId: 'server-model', modelDisplayName: 'Modelo API', providerName: 'API' }
  const globals: Record<string, unknown> = { document, location, Element: NodeFixture, localStorage: storage, sessionStorage, EventSource: Stream,
    history: { pushState(state: unknown, title: string, href: string) { pushes.push(href); setUrl(state, title, href) }, replaceState: setUrl },
    addEventListener: shellEvents.addEventListener.bind(shellEvents), removeEventListener: shellEvents.removeEventListener.bind(shellEvents),
    __browserChatFixtureEngine: engine,
    fetch: async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        assert.equal(url, '/api/conversations')
        sent.push(JSON.parse(init.body as string))
        return Response.json({ conversationId: 'server-chat' })
      }
      if (url === '/auth/session') return Response.json({ user: { id: account } })
      if (url === '/api/models') return Response.json({ default: serverModel, models: [serverModel] })
      assert.match(url, /^\/api\/conversations\?/)
      if (url.includes('id=server-chat')) return Response.json({ conversation: { id: 'server-chat' }, turns: [] })
      historyFetched()
      return Response.json({ items: [] })
    },
  }
  const originalGlobals = new Map(Object.entries(globals).map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const hooks = registerHooks({ load(url, context, nextLoad) {
    const modules: Record<string, string> = {
      '/browser-engine.js': 'export const browserEngine = globalThis.__browserChatFixtureEngine;',
      '/features/chat/chat.js': 'export const createChatView = () => ({ render() {}, destroy() {} });',
      '/features/shell/sidebar.js': 'export const initSidebar = () => ({ closeDrawer() {} });',
      '/settings.js': 'export const openSettings = () => {};',
    }
    const entry = Object.keys(modules).find(path => url.endsWith(path))
    return entry ? { format: 'module', source: modules[entry], shortCircuit: true } : nextLoad(url, context)
  } })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    shellEvents.dispatchEvent(new Event('pagehide'))
    hooks.deregister()
    for (const [key, original] of originalGlobals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
  t.after(close)
  await import(new URL(`./assets/js/main.js?fixture=${++documentId}`, import.meta.url).href)
  await historyFetch
  await tick()
  const type = (value: string) => {
    node('composer-input').value = value
    node('composer-input').dispatchEvent(new Event('input'))
  }
  return { node, type, sent, streams, calls, chats, engine, navigations, pushes, location, clickLink, close,
    popTo(href: string) { setUrl(null, '', href); shellEvents.dispatchEvent(new Event('popstate')) } }
}

test('the actual composer keeps a browser prompt local, then restores explicit server sends', async t => {
  const { node, type, sent, streams, calls, chats, engine, location } = await bootShell(t)
  streams[0].emit({ type: 'ready', ok: true })
  node('model-selector').click()
  await tick()
  const options = () => node('model-picker-list').children.filter(item => item.className === 'model-picker-item')
  assert.equal(options().length, 3)
  options()[2].click()
  await tick()
  assert.equal(location.search, '?browser=')
  assert.equal(streams[0].closed, true)
  assert.equal(node('composer-input').disabled, false)
  assert.match(node('model-selector-label').textContent, /Navegador/)
  assert.equal(node('activity-toggle').hidden, true)

  const submit = (prompt: string) => {
    type(prompt)
    node('composer-form').dispatchEvent(new Event('submit', { cancelable: true }))
  }
  submit('secreto del chat local')
  await tick()
  assert.match(location.search, /^\?browser=[a-f0-9]+$/)
  assert.deepEqual(calls, [['load', model.id], ['chat', [{ role: 'user', content: 'secreto del chat local' }]]])
  assert.deepEqual(sent, [])
  assert.equal(streams.length, 1)
  node('composer-form').dispatchEvent(new Event('submit', { cancelable: true }))
  await tick()
  assert.equal(chats[0].signal.aborted, true)
  assert.equal(engine.loadedModel, null)
  assert.deepEqual(sent, [])

  node('model-selector').click()
  await tick()
  options()[1].click()
  await tick()
  assert.equal(location.search, '')
  assert.equal(node('composer-input').value, '')
  assert.equal(streams[1].url, '/events')
  streams[1].emit({ type: 'ready', ok: true })
  submit('mensaje para la API')
  await tick()
  assert.deepEqual(sent, [{ action: 'send', id: null, prompt: 'mensaje para la API', requestId: (sent[0] as {requestId: string}).requestId,
    model: { providerId: 'cloud', modelId: 'server-model' } }])
  assert.equal(location.search, '?chat=server-chat')
  assert.deepEqual(calls.at(-1), ['unload'])
})

test('entering and leaving Modelos requests the destination document without losing the server draft or history URL', async t => {
  const storage = new LocalStorage()
  const chat = await bootShell(t, '/?chat=server-chat', storage)
  chat.type('borrador del servidor')
  chat.clickLink('/models?tab=downloads#browser-models')
  assert.deepEqual(chat.navigations, ['/models?tab=downloads#browser-models'])
  assert.deepEqual(chat.pushes, [])
  assert.equal(chat.location.search, '?chat=server-chat')
  chat.close()

  const models = await bootShell(t, '/models?tab=downloads#browser-models', storage)
  models.clickLink('/models?tab=explore')
  assert.deepEqual(models.pushes, ['/models?tab=explore'])
  assert.deepEqual(models.navigations, [])
  models.clickLink('/', true)
  assert.deepEqual(models.navigations, ['/?chat=server-chat'])
  models.close()

  const returned = await bootShell(t, '/?chat=server-chat', storage)
  assert.equal(returned.node('composer-input').value, 'borrador del servidor')
  assert.equal(returned.streams[0].url, '/events?conversation=server-chat')
  assert.deepEqual(returned.sent, [])
  returned.popTo('/models?tab=downloads')
  assert.deepEqual(returned.navigations, ['reload'])
  assert.deepEqual(returned.pushes, [])
})

test('a local draft stays local across the document boundary and is not restored for another account', async t => {
  const sessionStorage = new LocalStorage()
  const shared = harness()
  const chat = await bootShell(t, '/', sessionStorage, 'account/one', shared)
  chat.type('borrador del servidor')
  chat.node('model-selector').click()
  await tick()
  chat.node('model-picker-list').children.at(-1)!.click()
  chat.type('borrador privado')
  chat.clickLink('/models?tab=downloads')
  assert.deepEqual(chat.navigations, ['/models?tab=downloads'])
  chat.close()

  const models = await bootShell(t, '/models?tab=downloads', sessionStorage, 'account/one', shared)
  models.popTo('/?browser=')
  assert.deepEqual(models.navigations, ['reload'])
  models.close()

  const local = await bootShell(t, '/?browser=', sessionStorage, 'account/one', shared)
  assert.equal(local.node('composer-input').value, 'borrador privado')
  assert.equal(local.node('composer-input').disabled, false)
  local.clickLink('/', false)
  assert.deepEqual(local.navigations, ['/'])
  assert.deepEqual(local.sent, [])
  local.close()

  const wrongAccount = await bootShell(t, '/', sessionStorage, 'account/two', shared)
  assert.equal(wrongAccount.node('composer-input').value, '')
  assert.deepEqual(wrongAccount.sent, [])
})
