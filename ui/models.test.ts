import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createModelPicker } from './assets/js/features/composer/model-picker.js'
import { declaredHubModelLink } from './assets/js/model-library.js'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

class FakeNode {
  nodeType = 1
  tag: string
  childNodes: FakeNode[] = []
  attrs: Record<string, string> = {}
  dataset: Record<string, string> = {}
  handlers: Record<string, Array<(event: Record<string, unknown>) => unknown>> = {}
  className = ''
  hidden = false
  disabled = false
  open = false
  value = ''
  type = ''
  title = ''
  id = ''
  focused = false
  firstElementChild: FakeNode | null = null
  constructor(tag: string) { this.tag = tag }
  set textContent(value: string) { this.childNodes = value ? [new FakeText(String(value))] : [] }
  get textContent(): string {
    return this.childNodes.map((node) => node.nodeType === 3
      ? String((node as unknown as { text: string }).text) : node.textContent).join('')
  }
  set innerHTML(_value: string) {
    // icon() only builds static local SVG; expose one child for its return value.
    this.firstElementChild = new FakeNode('svg')
  }
  get innerHTML() { return '' }
  append(...nodes: FakeNode[]) { for (const node of nodes) this.childNodes.push(node) }
  replaceChildren(...nodes: FakeNode[]) { this.childNodes = [...nodes] }
  setAttribute(name: string, value: string) { this.attrs[name] = String(value) }
  removeAttribute(name: string) { delete this.attrs[name] }
  addEventListener(name: string, fn: (event: Record<string, unknown>) => unknown) {
    (this.handlers[name] ??= []).push(fn)
  }
  dispatch(name: string, event: Record<string, unknown> = {}) {
    for (const fn of this.handlers[name] ?? []) fn({ target: this, preventDefault() {}, ...event })
  }
  focus() { this.focused = true }
  showModal() { this.open = true; this.dispatch('open') }
  close() { if (!this.open) return; this.open = false; this.dispatch('close') }
  click() { this.dispatch('click') }
  queryAll(predicate: (node: FakeNode) => boolean): FakeNode[] {
    const matches = predicate(this) ? [this] : []
    const descendants = this.childNodes.flatMap((child) =>
      child.nodeType === 1 ? (child as FakeNode).queryAll(predicate) : [])
    return [...matches, ...descendants]
  }
}

class FakeText {
  nodeType = 3
  text: string
  constructor(text: string) { this.text = text }
  set textContent(value: string) { this.text = String(value) }
  get textContent() { return this.text }
}

function installDom(t: test.TestContext) {
  const previous = globalThis.document
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag.toLowerCase()),
  } as unknown as Document
  t.after(() => {
    if (previous === undefined) delete (globalThis as { document?: unknown }).document
    else globalThis.document = previous
  })
}

function pickerHarness() {
  const make = (tag: string) => new FakeNode(tag)
  const nodes = {
    button: make('button'), label: make('span'), dialog: make('dialog'), search: make('input'),
    list: make('div'), status: make('p'), closeButton: make('button'),
  }
  const events: { choices: unknown[]; opens: number; fail: Error | null } = { choices: [], opens: 0, fail: null }
  const picker = createModelPicker({
    ...nodes,
    async onOpen() { events.opens++ },
    async onChoose(selection: unknown) {
      if (events.fail) throw events.fail
      events.choices.push(selection)
    },
  })
  return { nodes, events, picker }
}

const catalog = {
  default: { providerId: 'local-llama', modelId: 'local-lfm' },
  models: [
    {
      providerId: 'local-llama', modelId: 'local-lfm', providerName: 'llama.cpp local', providerKind: 'llamacpp',
      modelDisplayName: 'LFM Local', parameters: { temperature: 0.1 },
      capabilities: { status: 'declared', tools: 'supported', vision: 'supported', contextWindow: 4096 },
    },
    {
      providerId: 'ollama-casa', modelId: 'qwen:latest', providerName: 'Ollama Casa', providerKind: 'ollama',
      modelDisplayName: 'Qwen Visión', parameters: {},
      capabilities: { status: 'user', tools: 'unsupported', vision: 'unknown', contextWindow: null },
    },
    {
      providerId: 'compatible', modelId: 'model-b', providerName: 'Compatible', providerKind: 'openai-compatible',
      modelDisplayName: 'Modelo B', parameters: {},
      capabilities: { status: 'unknown', tools: 'unknown', vision: 'unknown', contextWindow: null },
    },
  ],
}

test('model picker labels default and explicit selections, filters locally and reports missing models', async (t) => {
  installDom(t)
  const { nodes, events, picker } = pickerHarness()
  assert.equal(nodes.label.textContent, 'Sin modelos')
  assert.equal(nodes.button.dataset.state, 'empty')

  picker.setCatalog(catalog)
  assert.equal(nodes.label.textContent, 'LFM Local')
  assert.equal(nodes.button.dataset.state, 'default')
  assert.match(nodes.button.title, /Modelo predeterminado: llama\.cpp local · local-lfm/)

  await picker.open()
  assert.equal(nodes.dialog.open, true)
  assert.equal(events.opens, 1)
  assert.equal(nodes.button.attrs['aria-expanded'], 'true')
  assert.equal(nodes.search.focused, true)
  let rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(rows.length, 4)
  assert.equal(rows[0].dataset.selected, 'true')
  assert.match(rows[0].textContent, /Predeterminado del servidor · llama\.cpp local/)
  assert.match(rows[0].textContent, /4096 tokens · visión/)
  assert.match(rows[2].textContent, /sin herramientas/)
  assert.equal(rows[1].dataset.selected, 'false')

  // Search ignores accents and matches model, provider and id fields.
  nodes.search.value = 'vision'
  nodes.search.dispatch('input')
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(rows.length, 1)
  assert.match(rows[0].textContent, /Qwen Visión/)
  assert.equal(nodes.status.textContent, '')

  nodes.search.value = 'inexistente'
  nodes.search.dispatch('input')
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(rows.length, 0)
  assert.equal(nodes.status.textContent, 'No hay modelos que coincidan con la búsqueda.')

  // Explicit selection updates label and highlight; missing selection is reported honestly.
  picker.setSelection({ providerId: 'ollama-casa', modelId: 'qwen:latest' })
  assert.equal(nodes.label.textContent, 'Qwen Visión')
  assert.equal(nodes.button.dataset.state, 'selected')
  nodes.search.value = ''
  nodes.search.dispatch('input')
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(rows[0].dataset.selected, 'false')
  assert.equal(rows[2].dataset.selected, 'true')

  picker.setSelection({ providerId: 'eliminado', modelId: 'model-x' })
  assert.equal(nodes.label.textContent, 'model-x · no disponible')
  assert.equal(nodes.button.dataset.state, 'missing')
  assert.match(nodes.button.title, /no está disponible/)

  // Choosing a model awaits the callback, then closes; callback receives explicit refs.
  picker.setSelection({ providerId: 'ollama-casa', modelId: 'qwen:latest' })
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  rows[2].click()
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(events.choices, [{ providerId: 'ollama-casa', modelId: 'qwen:latest' }])
  assert.equal(nodes.dialog.open, false)
  assert.equal(nodes.button.attrs['aria-expanded'], 'false')

  // Choosing default sends an explicit null reset so the server default applies.
  await picker.open()
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  rows[0].click()
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(events.choices.at(-1), null)
  assert.equal(nodes.dialog.open, false)

  // Failures keep the picker open for retry and let the caller surface the toast.
  events.fail = new Error('modelo no disponible')
  await picker.open()
  rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  rows[3].click()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(nodes.dialog.open, true)
  events.fail = null
  nodes.closeButton.click()
  assert.equal(nodes.dialog.open, false)
})

test('model picker handles an empty catalog and dropped default without inventing models', async (t) => {
  installDom(t)
  const { nodes, picker } = pickerHarness()
  picker.setCatalog({ default: null, models: [] })
  assert.equal(nodes.label.textContent, 'Sin modelos')
  assert.equal(nodes.button.dataset.state, 'empty')
  await picker.open()
  const rows = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(rows.length, 0)
  assert.match(nodes.list.textContent, /No hay modelos habilitados/)

  picker.setSelection({ providerId: 'local-llama', modelId: 'local-lfm' })
  assert.equal(nodes.button.dataset.state, 'missing')
  picker.setCatalog(catalog)
  assert.equal(nodes.button.dataset.state, 'selected')
  assert.match(nodes.label.textContent, /LFM Local/)

  picker.setCatalog({ default: null, models: catalog.models })
  picker.setSelection(null)
  assert.equal(nodes.button.dataset.state, 'empty')
  assert.equal(nodes.label.textContent, 'Elegir modelo')
  rows.splice(0)
  const refreshed = nodes.list.queryAll((node) => node.className === 'model-picker-item')
  assert.equal(refreshed[0].disabled, true)
  assert.match(refreshed[0].textContent, /Sin modelo predeterminado/)
})

test('models pane and picker static contracts keep secrets out and separate device and server installs', () => {
  const settings = read('./settings.html')
  const index = read('./index.html')
  const models = read('./assets/js/models.js')
  const picker = read('./assets/js/features/composer/model-picker.js')
  const message = read('./assets/js/features/chat/message.js')

  assert.match(settings, /id="models-view"/)
  assert.match(settings, /id="provider-dialog"[\s\S]*?id="model-dialog"/)
  assert.match(settings, /id="managed-models"[\s\S]*?id="browser-models"/)
  assert.match(models, /import '\.\/browser-management\.js'/)
  assert.match(settings, /id="hf-library" aria-label="Biblioteca de Hugging Face"/)
  assert.match(read('./assets/js/browser-management.js'), /enableBrowserModelInstall\(browserModelSource, probeBrowserEngine\)/)
  assert.equal(settings.includes('type="password"'), false)

  for (const action of ['create', 'update', 'delete', 'test', 'discover', 'add-model', 'update-model', 'delete-model', 'set-default']) {
    assert.match(models, new RegExp(`'${action}'`), action)
  }
  assert.match(models, /apiKeyEnv/)
  assert.equal(/apiKey\s*:/.test(models), false, 'browser code must only send the env reference, never a secret')
  assert.equal(/localStorage|sessionStorage/.test(models + picker), false)
  assert.equal(/innerHTML\s*=/.test(models + picker + message.replace(/icon\([^)]*\)/g, '')), false)

  assert.match(index, /id="model-selector"[\s\S]*?id="model-selector-label"/)
  assert.match(index, /id="model-picker-dialog"[\s\S]*?id="model-picker-search"[\s\S]*?id="model-picker-list"/)
  assert.match(index, /id="model-picker-search"[^>]*aria-label="Buscar modelos"/)

  for (const label of ['Proveedor', 'Tipo de proveedor', 'Modelo', 'Identificador del modelo', 'Parámetros',
    'Uso de tokens', 'Contexto', 'Latencia', 'Motivo de finalización']) {
    assert.ok(message.includes(label), label)
  }
  assert.equal(/data\.usage|metadata\.usage/.test(index), false)
  assert.equal(/localStorage|sessionStorage/.test(index), false)
})

test('model library keeps public repository navigation separate from configured models and renders external data as text', () => {
  const settings = read('./settings.html')
  const list = read('./assets/js/model-library.js')
  const detail = read('./assets/js/model-library-detail.js')
  const tabs = /id="models-nav"[\s\S]*?<\/nav>/u.exec(settings)?.[0]
  const explore = /id="hf-library"[\s\S]*?id="provider-dialog"/u.exec(settings)?.[0]
  assert.match(tabs!, /Mis modelos[\s\S]*Descargas[\s\S]*Explorar[\s\S]*Almacenamiento[\s\S]*Proveedores/u)
  assert.match(explore!, /id="hf-search"[\s\S]*id="hf-results"[\s\S]*id="hf-next"/u)
  assert.doesNotMatch(explore!, /<(?:select|details)\b/u)
  assert.doesNotMatch(list + detail, /innerHTML|insertAdjacentHTML|\/api\/providers|localStorage|\/resolve\//u)
  assert.match(list, /api\/model-library\?/u)
  assert.match(detail, /textContent: text/u)
  assert.match(detail, /Información general[\s\S]*Archivos[\s\S]*Compatibilidad/u)
  assert.match(detail, /noopener noreferrer/u)
})

test('only a canonical explicit Hugging Face reference from a discovered provider model produces a link', () => {
  for (const modelId of ['author/model', 'https://untrusted.test/author/model', 'https://huggingface.co/author/model/resolve/main/file',
    'https://huggingface.co/author/model?secret=token', 'https://huggingface.co/author/model..name']) {
    assert.equal(declaredHubModelLink({ source: 'discovered', modelId }), null)
  }
  assert.equal(declaredHubModelLink({ source: 'manual', modelId: 'https://huggingface.co/author/model' }), null)
  assert.equal(declaredHubModelLink({ source: 'discovered', modelId: 'https://huggingface.co/author/model' }), '/models?tab=explore&model=author%2Fmodel')
})
