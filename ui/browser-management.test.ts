import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'

// Browser assets ship as native JS; type the public surface exercised by this fixture.
const asset = (file: string) => new URL(`./assets/js/${file}`, import.meta.url).href
interface Source { readonly id: string; readonly url: string; readonly repoId: string; readonly revision: string; readonly path: string; readonly bytes: number }
const loadEngine = (): Promise<{
  browserModelSource(detail: unknown, page: unknown, file: unknown): Source
  browserEngine: {
    readonly loadedModel: Source | null
    list(): Promise<Source[]>
    download(source: Source): Promise<Source>
    load(id: string): Promise<Source>
    unload(): void
  }
}> => import(asset('browser-engine.js'))
const loadManagement = (): Promise<{
  createBrowserInstall(detail: unknown, page: unknown, signal: AbortSignal): Element | null
}> => import(asset('model-management.js'))
const { browserEngine, browserModelSource } = await loadEngine()
const { createBrowserInstall } = await loadManagement()

const revision = 'c'.repeat(40)
const detail = { id: 'autor/modelo', revision, visibility: 'public', gated: false }
const file = { path: 'modelo.gguf', format: 'gguf', kind: 'weights', shard: null, bytes: 8 }
const page = { repoId: detail.id, revision, source: 'hugging-face', files: [file] }
const source = browserModelSource(detail, page, file)
const otherFile = { ...file, path: 'otro.gguf' }
const other = browserModelSource(detail, { ...page, files: [otherFile] }, otherFile)
const weight = Uint8Array.of(71, 71, 85, 70, 3, 0, 0, 0)

class Element extends EventTarget {
  children: Element[] = []
  parent?: Element
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  hidden = false
  disabled = false
  value?: number
  max?: number
  #text = ''
  tag: string
  className: string
  constructor(tag: string, className = '') { super(); this.tag = tag; this.className = className }
  set textContent(text: string) { this.#text = text; this.children = [] }
  get textContent() { return this.#text + this.children.filter(child => !child.hidden).map(child => child.textContent).join(' ') }
  append(...children: Element[]) { for (const child of children) { child.parent = this; this.children.push(child) } }
  replaceChildren(...children: Element[]) { this.children = []; this.append(...children) }
  setAttribute(key: string, value: string) { this.attributes.set(key, value) }
  getAttribute(key: string) { return this.attributes.get(key) }
  closest(selector: string): Element | undefined {
    return this.className.split(' ').includes(selector.slice(1)) ? this : this.parent?.closest(selector)
  }
  contains(node: Element): boolean { return this === node || this.children.some(child => child.contains(node)) }
  find(predicate: (node: Element) => boolean): Element | undefined {
    if (this.hidden) return
    if (predicate(this)) return this
    for (const child of this.children) { const match = child.find(predicate); if (match) return match }
  }
  focus() { /* no browser focus in the fixture */ }
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
}
const button = (root: Element, label: string) => {
  const node = root.find(node => node.tag === 'button' && (node.textContent === label || node.getAttribute('aria-label') === label))
  assert.ok(node, `control visible: ${label}`)
  return node
}

class Missing extends Error { name = 'NotFoundError' }
class Entry {
  bytes = new Blob()
  async getFile() { return this.bytes }
  async createWritable() {
    const chunks: BlobPart[] = []
    return { write: async (data: BlobPart) => { chunks.push(data) }, close: async () => { this.bytes = new Blob(chunks) }, abort: async () => {} }
  }
}
class Directory {
  kind = 'directory'
  children = new Map<string, Directory | Entry>()
  async *entries() { yield* this.children }
  async getDirectoryHandle(key: string, { create = false } = {}) {
    if (!this.children.has(key) && create) this.children.set(key, new Directory())
    const dir = this.children.get(key)
    if (!(dir instanceof Directory)) throw new Missing()
    return dir
  }
  async getFileHandle(key: string, { create = false } = {}) {
    if (!this.children.has(key) && create) this.children.set(key, new Entry())
    const file = this.children.get(key)
    if (!(file instanceof Entry)) throw new Missing()
    return file
  }
  async removeEntry(key: string) { if (!this.children.delete(key)) throw new Missing() }
}
class WorkerStub extends EventTarget {
  terminated = false
  postMessage({ id }: { id: number }) { queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: { id, type: 'done' } }))) }
  terminate() { this.terminated = true }
}

const wait = async (check: () => unknown, description: string) => {
  for (let i = 0; i < 50; i++) {
    if (check()) return
    await new Promise<void>(resolve => setTimeout(resolve, 5))
  }
  assert.fail(description)
}

function harness(t: TestContext, protocol = 'https://device.test') {
  const view = new Element('section', 'models-view')
  const mine = new Element('div')
  const host = new Element('section'); host.hidden = true
  view.append(mine); mine.append(host)
  const doc = Object.assign(new EventTarget(), { createElement: (tag: string) => new Element(tag), getElementById: (id: string) => id === 'browser-models' ? host : null })
  const root = new Directory()
  const calls = { downloads: [] as string[], persist: 0, quota: 100, allow: false, persisted: false, confirm: true,
    transfer: (_signal: AbortSignal) => new Response(weight) }
  const globals = {
    document: doc, isSecureContext: true, location: new URL(protocol), Worker: WorkerStub,
    FileSystemFileHandle: Entry, FileSystemDirectoryHandle: Directory,
    confirm: () => calls.confirm,
    navigator: { storage: { getDirectory: async () => root, estimate: async () => ({ quota: calls.quota, usage: 10 }),
      persisted: async () => calls.persisted, persist: async () => { calls.persist++; return calls.persisted = calls.allow } },
      locks: { request: async (_name: string, _options: unknown, run: (lock: object) => Promise<unknown>) => run({}) } },
    fetch: async (url: string, options: RequestInit) => {
      assert.equal(options.credentials, 'omit')
      assert.ok(options.signal)
      calls.downloads.push(url)
      return calls.transfer(options.signal)
    },
  }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  t.after(() => browserEngine.unload())
  return {
    view, mine, host, calls, doc,
    async open(tag: string) { await import(asset(`browser-management.js?test=${tag}`)) },
    async ready() { await wait(() => host.textContent.includes('CPU'), 'capacidad disponible') },
    async install() {
      const widget = createBrowserInstall(detail, page, new AbortController().signal)
      assert.ok(widget)
      await wait(() => !widget.textContent.includes('Comprobando el espacio disponible'), 'consulta la cuota antes de ofrecer la descarga')
      const install = button(widget, 'Instalar en este navegador')
      if (!install.disabled) install.click()
      return { widget, install }
    },
    dispatch(detail: unknown) { doc.dispatchEvent(new CustomEvent('personal-ai:browser-install', { detail })) },
  }
}

test('auto-start refuses insecure LAN and never starts a transfer', async t => {
  const h = harness(t, 'http://192.168.1.4')
  await h.open('insecure')
  await wait(() => h.host.textContent.includes('HTTPS de confianza'), 'explica cómo acceder de forma segura')
  assert.equal(h.host.hidden, false)
  assert.equal(h.host.find(node => node.textContent === 'Solicitar almacenamiento persistente'), undefined)
  h.dispatch({ repoId: source.repoId, revision, path: source.path, size: source.bytes, source })
  await wait(() => h.view.textContent.includes('No se inició la descarga'), 'rechazo visible')
  assert.deepEqual(h.calls.downloads, [])
  assert.equal(h.calls.persist, 0)
})

test('shows estimated quota and requests persistence only from the control', async t => {
  const h = harness(t)
  await h.open('quota')
  await h.ready()
  assert.match(h.host.textContent, /Cuota estimada del sitio 100 B Usado por el sitio 10 B Disponible 90 B/)
  assert.equal(h.calls.persist, 0)
  button(h.host, 'Solicitar almacenamiento persistente').click()
  await wait(() => h.host.textContent.includes('El navegador no concedió'), 'muestra la denegación')
  assert.equal(h.calls.persist, 1)
  assert.deepEqual(h.calls.downloads, [])
  h.calls.allow = true
  button(h.host, 'Solicitar almacenamiento persistente').click()
  await wait(() => h.host.textContent.includes('Almacenamiento persistente activo'), 'muestra el permiso real')
  assert.equal(h.calls.persist, 2)
  assert.equal(h.host.find(node => node.textContent === 'Solicitar almacenamiento persistente'), undefined)
})

test('catalog hook downloads directly, displays streamed progress in Explorar and cancels without saving', async t => {
  const h = harness(t)
  await h.open('cancel')
  await h.ready()
  h.mine.hidden = true
  h.calls.transfer = signal => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(weight.subarray(0, 4))
    signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
  } }))
  await h.install()
  const progress = () => h.view.find(node => node.tag === 'progress')
  await wait(() => progress()?.value === 4, 'progreso de cuatro bytes fuera de Mis modelos')
  assert.equal(progress()?.max, 8)
  assert.equal(progress()?.getAttribute('aria-label'), 'Progreso de modelo.gguf')
  await h.install()
  assert.deepEqual(h.calls.downloads, [source.url])
  button(h.view, 'Cancelar descarga').click()
  await wait(() => h.view.textContent.includes('Descarga cancelada.'), 'muestra la cancelación')
  assert.equal(progress(), undefined)
  assert.deepEqual(await browserEngine.list(), [])
})

test('rejects malformed events and insufficient quota, then lists, unloads and removes only the selected file', async t => {
  const h = harness(t)
  await h.open('files')
  await h.ready()
  h.dispatch({ repoId: source.repoId, revision, path: source.path, size: source.bytes })
  await wait(() => h.view.textContent.includes('archivo GGUF válido'), 'rechaza evento sin descriptor')
  assert.deepEqual(h.calls.downloads, [])
  h.calls.quota = 17
  const { widget, install } = await h.install()
  assert.equal(install.disabled, true)
  assert.match(widget.textContent, /No hay espacio suficiente para la descarga: disponible aprox\. 7 B/u)
  assert.doesNotMatch(h.view.textContent, /Descargando en este dispositivo/u)
  assert.deepEqual(h.calls.downloads, [])
  assert.deepEqual(await browserEngine.list(), [])
  h.calls.quota = 100
  await browserEngine.download(other)
  await h.install()
  await wait(() => h.host.textContent.includes('modelo.gguf'), 'lista el archivo tras la descarga')
  assert.deepEqual(h.calls.downloads, [other.url, source.url])
  assert.deepEqual((await browserEngine.list()).map(item => item.id), [source.id, other.id])
  await browserEngine.load(source.id)
  button(h.host, 'Actualizar').click()
  await wait(() => h.host.textContent.includes('En memoria'), 'identifica el modelo cargado')
  button(h.host, 'Liberar memoria: modelo.gguf').click()
  await wait(() => h.host.textContent.includes('Memoria liberada.'), 'notifica la liberación')
  assert.equal(browserEngine.loadedModel, null)
  assert.equal((await browserEngine.list()).length, 2)
  h.calls.confirm = false
  button(h.host, 'Eliminar: modelo.gguf').click()
  await wait(() => !button(h.host, 'Actualizar').disabled, 'cierra la confirmación')
  assert.equal((await browserEngine.list()).length, 2)
  h.calls.confirm = true
  button(h.host, 'Eliminar: modelo.gguf').click()
  await wait(() => h.host.textContent.includes('Archivo eliminado de este navegador.'), 'confirma una eliminación real')
  assert.deepEqual((await browserEngine.list()).map(item => item.id), [other.id])
  assert.doesNotMatch(h.host.textContent, /modelo\.gguf/)
  assert.match(h.host.textContent, /otro\.gguf/)
})
