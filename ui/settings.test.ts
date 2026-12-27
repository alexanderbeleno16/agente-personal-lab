import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
const html = read('settings.html')
const css = read('assets/css/mcp-library.css')
const script = read('assets/js/settings.js')

test('chat navigation resolves to the integrated MCP library', () => {
  const shell = read('index.html')
  const nav = shell.match(/<nav\b[\s\S]*?<\/nav>/)?.[0] ?? ''
  assert.match(nav, /href="\/mcp"[\s\S]*?Servidores MCP/)
  assert.match(html, /<section[^>]+id="mcp-library"/)
  assert.match(css, /@media\s*\(/)
  assert.match(shell, /<link rel="stylesheet" href="\/assets\/css\/settings\.css">/)
  assert.doesNotMatch(html, /id="workspace-settings"|<select|<details/)
  assert.match(html, /<dialog[^>]+id="mcp-edit-dialog"/)
  assert.equal(/<style[\s>]/.test(html), false)
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/.test(html), false)
})

class Element {
  value = ''
  textContent = ''
  disabled = false
  children: Element[] = []
  handlers: Record<string, () => unknown> = {}
  tag: string
  constructor(tag = '') { this.tag = tag }
  append(...children: Element[]) { this.children.push(...children) }
  replaceChildren(...children: Element[]) { this.children = children }
  addEventListener(name: string, fn: () => unknown) { this.handlers[name] = fn }
  focus() {}
  setAttribute() {}
  querySelector() { return null }
  all(tag: string): Element[] {
    return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(child => child.all(tag))]
  }
}

const fixture = {
  prompt: 'Main instructions', endpoints: { docs: 'https://tools.example.invalid/mcp' },
  tools: { docs: ['search'] },
  subagents: [{ name: 'editor', description: 'Reviews drafts', prompt: 'Review', tools: { docs: ['read'] } }],
}

async function mount(result = 204, load = 200) {
  const elements = Object.fromEntries([...html.matchAll(/id="([\w-]+)"/g)].map(([, id]) => [id, new Element()]))
  const requests: { path: string; init?: RequestInit }[] = []
  const fetch = async (path: string, init?: RequestInit) => {
    requests.push({ path, init })
    return init?.method === 'POST' ? new Response(null, { status: result }) : new Response(JSON.stringify({
      config: fixture, trustedOrigins: ['https://tools.example.invalid'],
    }), { status: load })
  }
  const content = script.replaceAll('export ', '')
  await new Function('document', 'fetch', `return (async () => {${content}\nactive = 'tools'; await load(active)})()` )(
    { getElementById: (id: string) => elements[id], createElement: (tag: string) => new Element(tag), querySelectorAll: () => [] }, fetch,
  )
  const submit = () => {
    const input = elements.settings.handlers.input as (event: { target: { closest(): boolean } }) => void
    input({ target: { closest: () => true } })
    return (elements.settings.handlers.submit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} })
  }
  return { elements, requests, submit, payload: () => JSON.parse(String(requests.at(-1)?.init?.body)) }
}

test('editing orchestrator tool assignments sends only that section', async () => {
  const { elements, requests, submit, payload } = await mount()
  await submit()
  assert.equal(requests.length, 1)
  assert.equal(elements['main-tools'].all('input')[0].value, 'search')
  elements['main-tools'].all('input')[0].value = 'index, search'
  await submit()
  assert.deepEqual(payload(), { section: 'tools', value: { docs: ['index', 'search'] } })
  assert.equal(requests.at(-1)?.path, '/api/settings')
  assert.match(elements.status.textContent, /guardados/)
})

test('failed section saves retain edits and allow retry', async () => {
  const { elements, submit, payload } = await mount(400)
  const tools = elements['main-tools'].all('input')[0]
  tools.value = 'lookup'
  await submit()
  assert.deepEqual(payload().value, { docs: ['lookup'] })
  assert.equal(tools.value, 'lookup')
  assert.equal(elements.save.disabled, false)
  assert.match(elements.status.textContent, /No se pudo guardar/)
})

test('a load error prevents saving over existing settings', async () => {
  const { elements, requests, submit } = await mount(204, 500)
  await submit()
  assert.equal(requests.length, 1)
  assert.equal(elements.save.disabled, true)
  assert.match(elements.status.textContent, /No se pudo cargar/)
})

test('imports ordinary MCP entries as disabled drafts and rejects raw secrets', () => {
  const source = read('assets/js/mcp-editor.js').replaceAll('export ', '')
  const parse = new Function(`${source}\nreturn importMcp`)()
  const imported = parse(JSON.stringify({ mcpServers: {
    docs: { url: 'https://tools.example.invalid/mcp', headers: { Authorization: '${MCP_SECRET_DOCS}' } },
    local: { command: 'node', args: ['preinstalled.js'], env: { TOKEN: 'MCP_SECRET_LOCAL' } },
  } }))
  assert.equal(imported[0][1].headers.authorization, 'MCP_SECRET_DOCS')
  assert.equal(imported[1][1].enabled, false)
  assert.deepEqual(imported[1][1].args, ['preinstalled.js'])
  assert.throws(() => parse('{"local":{"command":"node","env":{"TOKEN":"synthetic-raw-value"}}}'), /referencias/)
  assert.throws(() => parse('{"local":{"command":"node","args":"not-a-list"}}'), /lista JSON/)
  assert.throws(() => parse('{"local":{"url":"https://user:private@example.invalid/mcp"}}'), /sin credenciales/)
  assert.throws(() => parse('{"mcpServers":{"local":{"command":"node"},"lo\\u0063al":{"command":"python"}}}'), /duplicadas/)
})
