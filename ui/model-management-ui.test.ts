import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

class Element {
  tag: string
  children: Element[] = []
  attrs: Record<string, string> = {}
  dataset: Record<string, string> = {}
  handlers: Record<string, Function[]> = {}
  value = ''
  href = ''
  hidden = false
  disabled = false
  text = ''
  firstElementChild: Element | null = null
  constructor(tag: string) { this.tag = tag }
  set innerHTML(_value: string) { this.firstElementChild = new Element('svg') }
  set textContent(value: string) { this.text = value; this.children = [] }
  get textContent(): string { return this.text + this.children.map(node => node.textContent).join('') }
  append(...nodes: (Element | string)[]) {
    this.children.push(...nodes.map(node => typeof node === 'string' ? Object.assign(new Element('#text'), { text: node }) : node))
  }
  replaceChildren(...nodes: Element[]) { this.textContent = ''; this.append(...nodes) }
  setAttribute(name: string, value: string) { this.attrs[name] = String(value) }
  removeAttribute(name: string) { delete this.attrs[name] }
  addEventListener(name: string, handler: Function) { (this.handlers[name] ??= []).push(handler) }
  async dispatch(name: string) {
    await Promise.all((this.handlers[name] ?? []).map(fn => fn({ target: this, preventDefault() {} })))
    await settle()
  }
  click() { assert.equal(this.disabled, false, this.textContent); return this.dispatch('click') }
  focus() {}
  findAll(predicate: (node: Element) => boolean): Element[] {
    const own: Element[] = predicate(this) ? [this] : []
    return own.concat(this.children.flatMap(node => node.findAll(predicate)))
  }
  findVisible(predicate: (node: Element) => boolean): Element[] {
    if (this.hidden) return []
    const own: Element[] = predicate(this) ? [this] : []
    return own.concat(this.children.flatMap(node => node.findVisible(predicate)))
  }
  one(predicate: (node: Element) => boolean): Element {
    const result = this.findAll(predicate)
    assert.equal(result.length, 1, `expected one element in ${this.textContent}`)
    return result[0]
  }
  button(label: string) { return this.one(node => node.tag === 'button' && node.textContent === label) }
  querySelectorAll(selector: string) { return selector === '[data-models-tab]' ? this.children : [] }
  querySelector() { return null }
  contains(node: Element) { return this.findAll(child => child === node).length > 0 }
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const endpoint = '/api/model-store'
const initial = () => ({
  enabled: true,
  models: [
    { id: 'a', name: 'Modelo A', bytes: 2048, quantization: 'Q4_K_M', repoId: 'autor/modelo', deletable: true },
    { id: 'b', name: 'Modelo B', bytes: 1024, deletable: false },
  ],
  downloads: [
    { id: 'dl', name: 'En curso', state: 'downloading', received: 1024, total: 4096, speed: 2048, resumable: false },
    { id: 'q', name: 'En espera', state: 'queued', received: 0, total: 4096, speed: 0, resumable: false },
    { id: 'p', name: 'Pausado', state: 'paused', received: 1024, total: 4096, speed: 0, resumable: true },
    { id: 'f', name: 'No reanudable', state: 'failed', received: 0, total: 4096, speed: 0, error: 'checksum', resumable: false },
    { id: 'c', name: 'Cancelado', state: 'cancelled', received: 1024, total: 4096, speed: 0, resumable: true },
    { id: 'd', name: 'Terminado', state: 'completed', received: 4096, total: 4096, speed: 0, resumable: false },
  ],
  storage: { total: 65536, available: 8192, used: 3072, partial: 2048, limit: null as number | null },
  runtime: { enabled: true, activeId: null as string | null, busy: false },
})

function harness(t: test.TestContext) {
  const globals = { document: globalThis.document, fetch: globalThis.fetch, location: globalThis.location, confirm: globalThis.confirm }
  const nodes = new Map<string, Element>()
  const make = (id: string, tag = 'div') => { const node = new Element(tag); nodes.set(id, node); return node }
  globalThis.document = { createElement: (tag: string) => new Element(tag), getElementById: (id: string) => nodes.get(id) ?? null } as unknown as Document
  const redirects: string[] = []
  globalThis.location = { pathname: '/models', search: '?tab=providers', assign: (url: string) => redirects.push(url) } as unknown as Location
  const calls: Array<[string, string, unknown]> = []
  const state = initial()
  const control = { postError: '', getStatus: 200, allowDelete: false, confirmations: [] as string[] }
  globalThis.confirm = (message = '') => { control.confirmations.push(message); return control.allowDelete }
  globalThis.fetch = async (input, options) => {
    const path = String(input)
    const method = options?.method ?? 'GET'
    const body = options?.body ? JSON.parse(String(options.body)) : null
    calls.push([method, path, body])
    if (path === '/api/providers') return Response.json({ providers: [], preferences: { default: null } })
    assert.equal(path, endpoint)
    if (method === 'GET') return control.getStatus === 200 ? Response.json(state) : new Response('', { status: control.getStatus })
    if (control.postError) return new Response(control.postError, { status: 409 })
    if (body.action === 'quota') state.storage.limit = body.limit
    if (body.action === 'load') state.runtime.activeId = body.id
    if (body.action === 'unload') state.runtime.activeId = null
    if (body.action === 'delete') state.models = state.models.filter(item => item.id !== body.id)
    if (body.action === 'cancel' || body.action === 'resume') state.downloads.find(item => item.id === body.id)!.state = body.action === 'cancel' ? 'cancelled' : 'downloading'
    return Response.json({ ok: true })
  }
  const controller = new AbortController()
  t.after(() => { controller.abort(); Object.assign(globalThis, globals) })
  return { state, calls, controller, make, control, redirects }
}

// Browser modules are plain JS; describe only the public interfaces this fixture exercises.
const asset = (file: string) => new URL(`./assets/js/${file}`, import.meta.url).href
interface Source { repoId: string; revision: string; path: string; bytes: number; id: string; url: string }
type ValidateSource = (detail: unknown, page: unknown, file: unknown) => Source
const loadManagement = (): Promise<{
  openModelManagement(opts: { host: Element; tab: 'mine' | 'downloads' | 'storage'; signal: AbortSignal }): unknown
  createBrowserInstall(detail: unknown, page: unknown, signal: AbortSignal): Element | null
  enableBrowserModelInstall(validate: ValidateSource): () => void
}> => import(asset('model-management.js'))
const loadModels = (): Promise<{ openModels(signal: AbortSignal): unknown }> => import(asset('models.js'))
const loadDetail = (): Promise<{
  openModelDetail(opts: {
    host: Element; id: string; signal: AbortSignal; request(params: { view: string; revision?: string }): Promise<unknown>
    cacheStatus(): string; modelMark(): Element; backHref: string
  }): void
}> => import(asset('model-library-detail.js'))
const loadEngine = (): Promise<{ browserModelSource: ValidateSource }> => import(asset('browser-engine.js'))

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const get = ['GET', endpoint, null]
const post = (body: object) => ['POST', endpoint, body]

test('management navigation keeps provider settings and routes downloads and storage', async t => {
  const h = harness(t)
  const nav = h.make('models-nav', 'nav')
  const ids = ['configured-models', 'model-providers', 'providers-list', 'models-status', 'hf-library', 'managed-models', 'managed-downloads', 'managed-storage', 'models-mine']
  const elements = Object.fromEntries(ids.map(id => [id, h.make(id)]))
  for (const tab of ['mine', 'providers', 'explore', 'downloads', 'storage']) {
    const link = new Element('a'); link.dataset.modelsTab = tab; nav.append(link)
  }
  const { openModels } = await loadModels()
  await openModels(h.controller.signal)
  assert.equal(nav.children[1].attrs['aria-current'], 'page')
  assert.equal(elements['model-providers'].hidden, false)
  assert.equal(elements['managed-models'].hidden, true)
  assert.match(elements['providers-list'].textContent, /No hay proveedores configurados/)
  assert.deepEqual(h.calls, [['GET', '/api/providers', null]])
  const html = read('./settings.html')
  for (const [index, tab, label, id] of [[3, 'downloads', 'Descargas', 'managed-downloads'], [4, 'storage', 'Almacenamiento', 'managed-storage']] as const) {
    const route = new AbortController()
    t.after(() => route.abort())
    globalThis.location.search = `?tab=${tab}`
    await openModels(route.signal)
    await settle()
    route.abort()
    assert.equal(nav.children[index].attrs['aria-current'], 'page')
    assert.equal(elements[id].hidden, false)
    assert.equal(elements['model-providers'].hidden, true)
    assert.match(html, new RegExp(`href="/models\\?tab=${tab}"[^>]*>${label}<`))
    assert.match(html, new RegExp(`id="${id}"`))
  }
  assert.deepEqual(h.calls, [['GET', '/api/providers', null], get, get])
})

test('downloads show real progress and server states, poll, cancel and resume', async t => {
  const h = harness(t)
  const { openModelManagement } = await loadManagement()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const host = h.make('downloads')
  openModelManagement({ host, tab: 'downloads', signal: h.controller.signal })
  await settle()
  assert.deepEqual(h.calls, [get])
  const progress = host.findAll(node => node.tag === 'progress')[0] as Element & { max: number }
  assert.equal(progress.value, 1024)
  assert.equal(progress.max, 4096)
  assert.match(host.textContent, /1 KiB de 4 KiB · 2 KiB\/s/)
  assert.match(host.textContent, /En cola.*En pausa.*Fallida.*checksum.*Cancelada.*Completada/)
  assert.equal(host.findAll(node => node.tag === 'button' && node.textContent === 'Reanudar').length, 2)
  assert.equal(host.findAll(node => node.tag === 'button' && node.textContent === 'Cancelar').length, 2)
  h.state.downloads[0].received = 2048
  t.mock.timers.tick(2000)
  await settle()
  assert.deepEqual(h.calls, [get, get])
  assert.equal(progress.value, 2048)
  await host.findAll(node => node.tag === 'button' && node.textContent === 'Cancelar')[0].click()
  await host.findAll(node => node.tag === 'button' && node.textContent === 'Reanudar')[0].click()
  assert.deepEqual(h.calls, [get, get, post({ action: 'cancel', id: 'dl' }), get, post({ action: 'resume', id: 'p' }), get])
  h.controller.abort()
  t.mock.timers.tick(20000)
  await settle()
  assert.equal(h.calls.length, 6)
})

test('storage shows actual accounting, preserves edits during refresh and sets or clears quota', async t => {
  const h = harness(t)
  const { openModelManagement } = await loadManagement()
  const host = h.make('storage')
  openModelManagement({ host, tab: 'storage', signal: h.controller.signal })
  await settle()
  for (const label of ['Espacio total64 KiB', 'Espacio disponible8 KiB', 'Espacio utilizado por modelos3 KiB', 'Descargas parciales2 KiB', 'Límite actualSin límite']) {
    assert.ok(host.textContent.includes(label), host.textContent)
  }
  const form = host.one(node => node.tag === 'form')
  const input = host.one(node => node.tag === 'input')
  input.value = '12800'; await input.dispatch('input')
  await host.button('Actualizar').click()
  assert.equal(input.value, '12800')
  await form.dispatch('submit')
  assert.equal(h.state.storage.limit, 12800)
  input.value = '-1'; await input.dispatch('input'); await form.dispatch('submit')
  assert.match(host.textContent, /El límite debe ser un número entero de bytes válido/)
  assert.equal(h.state.storage.limit, 12800)
  input.value = ''; await input.dispatch('input'); await form.dispatch('submit')
  assert.deepEqual(h.calls, [get, get, post({ action: 'quota', limit: 12800 }), get, post({ action: 'quota', limit: null }), get])
  assert.equal(h.state.storage.limit, null)
})

test('installed models show runtime state, recover from a refused load and confirm deletion', async t => {
  const h = harness(t)
  const { openModelManagement } = await loadManagement()
  const host = h.make('models')
  openModelManagement({ host, tab: 'mine', signal: h.controller.signal })
  await settle()
  assert.match(host.textContent, /Modelo A.*2 KiB.*Q4_K_M.*autor\/modelo/)
  h.state.runtime.busy = true
  await host.button('Actualizar').click()
  assert.ok(host.findAll(node => node.tag === 'button' && node.textContent === 'Cargar').every(node => node.disabled))
  h.state.runtime.busy = false
  await host.button('Actualizar').click()
  h.control.postError = 'Motor ocupado'
  await host.findAll(node => node.tag === 'button' && node.textContent === 'Cargar')[0].click()
  assert.match(host.textContent, /Motor ocupado/)
  assert.equal(h.state.runtime.activeId, null)
  assert.equal(host.findAll(node => node.tag === 'button' && node.textContent === 'Descargar de memoria').length, 0)
  h.control.postError = ''
  await host.findAll(node => node.tag === 'button' && node.textContent === 'Cargar')[0].click()
  assert.match(host.textContent, /Modelo A.*En memoria/)
  await host.button('Descargar de memoria').click()
  await host.button('Eliminar').click()
  assert.match(h.control.confirmations[0], /Modelo A.*conversaciones/)
  assert.equal(h.state.models.length, 2)
  h.control.allowDelete = true
  await host.button('Eliminar').click()
  assert.doesNotMatch(host.textContent, /Modelo A/)
  assert.deepEqual(h.calls, [get, get, get, post({ action: 'load', id: 'a' }), post({ action: 'load', id: 'a' }), get, post({ action: 'unload', id: 'a' }), get, post({ action: 'delete', id: 'a' }), get])
  h.state.enabled = false
  await host.button('Actualizar').click()
  assert.match(host.textContent, /no está habilitada/)
  assert.equal(host.findVisible(node => node.tag === 'button' && node.textContent === 'Cargar').length, 0)
})

test('model detail installs only the exact eligible pinned GGUF selected from real files', async t => {
  const h = harness(t)
  const { openModelDetail } = await loadDetail()
  const host = h.make('detail')
  const revision = 'a'.repeat(40)
  const model = {
    id: 'autor/modelo', name: 'Modelo', revision: 'main', visibility: 'public', url: 'https://huggingface.co/autor/modelo',
    documented: {}, architectures: [], family: [], formats: ['gguf'], tags: [], downloads: null, likes: null, contextWindow: null,
  }
  const file = { path: 'pesos/modelo-Q4_K_M.gguf', bytes: 4096, format: 'gguf', kind: 'weights', quantization: 'Q4_K_M', lfsSha256: 'b'.repeat(64) }
  const catalog: unknown[] = []
  openModelDetail({ host, id: model.id, signal: h.controller.signal, request: async params => {
    catalog.push(params)
    return params.view === 'model' ? { data: { ...model } } : {
      data: { repoId: model.id, revision, totalBytes: 8192, files: [
        file, { ...file, path: 'modelo-Q8_0.gguf', quantization: 'Q8_0' }, { ...file, path: 'part-00001-of-00002.gguf', shard: { part: 1, count: 2 } },
        { ...file, format: 'onnx', path: 'weights.onnx' }, { ...file, path: 'unverified.gguf', lfsSha256: null },
        { ...file, path: 'mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf' },
        { ...file, path: 'mmproj-F16.gguf', kind: 'auxiliary' },
      ] },
    }
  }, cacheStatus: () => '', modelMark: () => new Element('div'), backHref: '/models?tab=explore' })
  await settle()
  await host.button('Archivos').click()
  assert.equal(host.findVisible(node => node.tag === 'select').length, 0)
  assert.deepEqual(h.calls, [])
  model.revision = revision
  await host.button('Actualizar').click()
  const select = host.one(node => node.tag === 'select')
  assert.deepEqual(select.children.map(node => node.value), ['', file.path, 'modelo-Q8_0.gguf'])
  assert.match(select.children[1].textContent, /Q4_K_M · 4 KiB/)
  assert.ok(host.one(node => node.tag === 'p' && node.textContent.startsWith('MTP auxiliar · requiere el modelo base · GGUF')))
  assert.ok(host.one(node => node.tag === 'p' && node.textContent.startsWith('mmproj auxiliar · requiere el modelo base · GGUF')))
  select.value = file.path
  await select.dispatch('change')
  assert.match(host.textContent, /RAM orientativa: pesos ≈ 4 KiB.*contexto y el motor.*no garantiza/u)
  await host.one(node => node.tag === 'form').dispatch('submit')
  assert.deepEqual(h.calls, [get, post({ action: 'start', repoId: model.id, revision, path: file.path }), get])
  assert.match(host.textContent, /La descarga se solicitó al servidor/)
  assert.equal(host.one(node => node.tag === 'a' && node.textContent === 'Ver descargas').href, '/models?tab=downloads')
  assert.ok(catalog.some(params => (params as { view: string; revision: string }).view === 'files' && (params as { revision: string }).revision === revision))
  // The server may reject a previously cached catalog selection after revalidation.
  h.control.postError = JSON.stringify({ error: 'auxiliary-model' })
  select.value = file.path
  await select.dispatch('change')
  await host.one(node => node.tag === 'form').dispatch('submit')
  assert.deepEqual(h.calls.slice(3), [post({ action: 'start', repoId: model.id, revision, path: file.path })])
  assert.match(host.textContent, /requiere el modelo base y no se instala por separado\. Elegí los pesos del modelo base\./u)
  assert.doesNotMatch(host.textContent, /auxiliary-model/u)
})

test('browser install extension uses pinned catalog data only in a secure context', async t => {
  const h = harness(t)
  const revision = 'c'.repeat(40)
  const detail = { id: 'autor/modelo', revision, visibility: 'public', gated: false }
  const file = { path: 'model.gguf', bytes: 1024, format: 'gguf', kind: 'weights', shard: null }
  const page = { files: [file, { ...file, path: 'large.gguf', bytes: 2 ** 31 },
    { ...file, path: 'part-00001-of-00002.gguf', shard: { part: 1, count: 2 } },
    { ...file, path: 'mtp-draft.gguf' }, { ...file, path: 'mmproj-F16.gguf', kind: 'auxiliary' }],
    repoId: detail.id, revision, source: 'hugging-face' }
  const events: CustomEvent[] = []
  Object.assign(globalThis.document, { dispatchEvent: (event: CustomEvent) => events.push(event) })
  const original = globalThis.isSecureContext
  Object.assign(globalThis, { isSecureContext: false })
  t.after(() => Object.assign(globalThis, { isSecureContext: original }))
  const { createBrowserInstall, enableBrowserModelInstall } = await loadManagement()
  const { browserModelSource } = await loadEngine()
  assert.equal(createBrowserInstall(detail, page, h.controller.signal), null)
  let source: Source | undefined
  const unregister = enableBrowserModelInstall((actualDetail, actualPage, actualFile) => {
    assert.equal(actualDetail, detail)
    assert.equal(actualPage, page)
    const validated = browserModelSource(actualDetail, actualPage, actualFile)
    source = validated
    return validated
  })
  t.after(unregister)
  assert.equal(createBrowserInstall(detail, page, h.controller.signal), null)
  Object.assign(globalThis, { isSecureContext: true })
  const widget = createBrowserInstall(detail, page, h.controller.signal)
  assert.ok(widget)
  assert.match(widget.textContent, /2 GiB/u)
  assert.match(widget.textContent, /varias partes/u)
  assert.match(widget.textContent, /pesos.*1 KiB.*contexto.*motor.*no garantiza/isu)
  assert.equal(widget.findVisible(node => node.tag === 'button').length, 1)
  await widget.button('Instalar en este navegador').click()
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'personal-ai:browser-install')
  assert.deepEqual(events[0].detail, { repoId: detail.id, revision, path: file.path, size: file.bytes, source })
  assert.equal(events[0].detail.source, source)
  Object.assign(globalThis, { isSecureContext: false })
  await widget.button('Instalar en este navegador').click()
  assert.equal(events.length, 1)
  assert.match(read('./settings.html'), /id="browser-models"/)
})

test('model store preserves authenticated navigation on session expiry', async t => {
  const h = harness(t)
  h.control.getStatus = 401
  const { openModelManagement } = await loadManagement()
  const host = h.make('storage')
  openModelManagement({ host, tab: 'storage', signal: h.controller.signal })
  await settle()
  assert.deepEqual(h.redirects, ['/auth/login?next=%2Fmodels%3Ftab%3Dproviders'])
  assert.match(host.textContent, /La sesión ha caducado/)
})
