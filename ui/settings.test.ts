import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
const html = read('settings.html')
const css = read('assets/css/settings.css')
const script = read('assets/js/settings.js')

test('chat navigation links directly to the styled MCP editor', () => {
  const nav = read('index.html').match(/<nav\b[\s\S]*?<\/nav>/)?.[0] ?? ''
  assert.match(nav, /href="\/settings#mcp"[\s\S]*?Servidores MCP/)
  assert.match(html, /<section[^>]+id="mcp"/)
  assert.match(css, /@media\s*\(/)
  assert.match(html, /<link rel="stylesheet" href="\/assets\/css\/settings\.css">/)
  assert.match(html, /<script type="module" src="\/assets\/js\/settings\.js"><\/script>/)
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
    return init ? new Response(null, { status: result }) : new Response(JSON.stringify({
      config: fixture, trustedOrigins: ['https://tools.example.invalid'],
    }), { status: load })
  }
  await new Function('document', 'fetch', `return (async () => {${script}})()` )(
    { getElementById: (id: string) => elements[id], createElement: (tag: string) => new Element(tag) }, fetch,
  )
  const submit = () => (elements.settings.handlers.submit as (event: { preventDefault(): void }) => Promise<void>)({ preventDefault() {} })
  return { elements, requests, submit, payload: () => JSON.parse(String(requests.at(-1)?.init?.body)) }
}

test('renaming preserves explicit assignments and removing a server clears them for every agent', async () => {
  const { elements, requests, submit, payload } = await mount()
  await submit()
  assert.deepEqual(payload(), fixture)
  assert.equal(requests.at(-1)?.path, '/api/settings')
  assert.deepEqual(requests.at(-1)?.init?.headers, { 'Content-Type': 'application/json' })
  const id = elements.servers.all('input')[0]
  id.value = 'library'
  id.handlers.input()
  await submit()
  assert.deepEqual(payload().tools, { library: ['search'] })
  assert.deepEqual(payload().subagents[0].tools, { library: ['read'] })
  elements.servers.all('button')[0].handlers.click()
  await submit()
  assert.deepEqual(payload().endpoints, {})
  assert.deepEqual(payload().tools, {})
  assert.deepEqual(payload().subagents[0].tools, {})
  assert.match(elements.status.textContent, /guardados/)
})

test('new servers start unassigned; failed saves retain edits and allow retry', async () => {
  const { elements, submit, payload } = await mount(400)
  elements['add-server'].handlers.click()
  const [, , id, url] = elements.servers.all('input')
  id.value = 'notes'
  id.handlers.input()
  url.value = 'https://tools.example.invalid/notes'
  await submit()
  assert.equal(payload().endpoints.notes, url.value)
  assert.deepEqual(payload().tools, fixture.tools)
  assert.deepEqual(payload().subagents, fixture.subagents)
  assert.equal(id.value, 'notes')
  assert.equal(elements.save.disabled, false)
  assert.match(elements.status.textContent, /No se pudieron guardar/)
})

test('a load error prevents saving over existing settings', async () => {
  const { elements, requests, submit } = await mount(204, 500)
  await submit()
  assert.equal(requests.length, 1)
  assert.equal(elements.save.disabled, true)
  assert.match(elements.status.textContent, /No se pudieron cargar/)
})
