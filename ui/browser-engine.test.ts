import assert from 'node:assert/strict'
import test from 'node:test'
// @ts-expect-error The browser ships native JS, not a Node TypeScript module.
import { browserEngine, browserModelSource, probeBrowserEngine } from './assets/js/browser-engine.js'

class Missing extends Error { name = 'NotFoundError' }
class Directory {
  kind = 'directory'
  children = new Map<string, Directory | Entry>()
  async *entries() { yield* this.children }
  async getDirectoryHandle(name: string, { create = false } = {}) {
    if (!this.children.has(name) && create) this.children.set(name, new Directory())
    const dir = this.children.get(name)
    if (!(dir instanceof Directory)) throw new Missing()
    return dir
  }
  async getFileHandle(name: string, { create = false } = {}) {
    if (!this.children.has(name) && create) this.children.set(name, new Entry())
    const entry = this.children.get(name)
    if (!(entry instanceof Entry)) throw new Missing()
    return entry
  }
  async removeEntry(name: string) { if (!this.children.delete(name)) throw new Missing() }
}
class Entry {
  kind = 'file'
  bytes = new Uint8Array(new ArrayBuffer(0))
  async getFile() { return new Blob([this.bytes]) }
  async createWritable() {
    let data: Uint8Array<ArrayBuffer>[] = []
    return {
      write: async (part: Uint8Array<ArrayBuffer> | string) => { data.push(typeof part === 'string' ? new TextEncoder().encode(part) : part) },
      close: async () => { this.bytes = new Uint8Array(await new Blob(data).arrayBuffer()) },
      abort: async () => { data = [] },
    }
  }
}
class WorkerStub extends EventTarget {
  static started: WorkerStub[] = []
  terminated = false
  onmessage?: (event: { data: unknown }) => void
  constructor(..._args: unknown[]) { super(); WorkerStub.started.push(this) }
  terminate() { this.terminated = true }
  send(data: unknown) { this.onmessage?.({ data }); this.dispatchEvent(new MessageEvent('message', { data })) }
  postMessage(message: { type: string; id: number; messages?: { content: string }[]; file?: Blob }) {
    queueMicrotask(() => {
      if (this.terminated) return
      if (message.type === 'load') {
        assert.ok(message.file instanceof Blob)
        this.send({ id: message.id, type: 'done' })
      } else if (message.type === 'chat' && message.messages?.[0].content !== 'wait') {
        this.send({ id: message.id, type: 'delta', text: 'hola' })
        this.send({ id: message.id, type: 'delta', text: ' mundo' })
        this.send({ id: message.id, type: 'done' })
      }
    })
  }
}

const sha = 'a'.repeat(40)
const detail = { id: 'org/model', revision: sha, visibility: 'public', gated: false }
const entry = { path: 'quant/model Q4.gguf', format: 'gguf', kind: 'weights', bytes: 8, shard: null }
const page = { source: 'hugging-face', repoId: detail.id, revision: sha, files: [entry] }
const binary = Uint8Array.of(71, 71, 85, 70, 3, 0, 0, 0)
const ok = () => new Response(new ReadableStream({ start(c) { c.enqueue(binary.subarray(0, 2)); c.enqueue(binary.subarray(2)); c.close() } }))

test('catalog normalization rejects nonpublic, unpinned, mismatched, unsafe and unsupported weights', () => {
  const source = browserModelSource(detail, page, entry)
  assert.equal(source.url, `https://huggingface.co/org/model/resolve/${sha}/quant/model%20Q4.gguf`)
  assert.equal(source.bytes, 8)
  for (const d of [{ visibility: 'unknown' }, { gated: 'auto' }, { revision: 'main' }, { id: 'another/model' }]) {
    assert.throws(() => browserModelSource({ ...detail, ...d }, page, entry), { code: 'invalid-source' })
  }
  assert.throws(() => browserModelSource(detail, { ...page, files: [] }, entry), { code: 'invalid-source' })
  for (const f of [{ path: '../m.gguf' }, { path: 'm-00001-of-00002.gguf' }, { shard: { part: 1, count: 2 } },
    { format: 'onnx' }, { bytes: null }]) {
    const file = { ...entry, ...f }
    const code = file.path.includes('-of-') || file.shard ? 'sharded-model' : 'invalid-source'
    assert.throws(() => browserModelSource(detail, { ...page, files: [file] }, file), { code })
  }
  for (const [path, kind, bytes, code] of [
    ['nested/mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 'weights', 1288913056, 'auxiliary-model'],
    ['nested/mmproj-F16.gguf', 'auxiliary', 8, 'auxiliary-model'],
    ['large.gguf', 'weights', 2 ** 31, 'model-too-large'],
  ] as const) {
    const file = { ...entry, path, kind, bytes }
    assert.throws(() => browserModelSource(detail, { ...page, files: [file] }, file), { code })
  }
})

test('browser engine handles secure access, quota, direct downloads, local lifecycle and aborts', async (t) => {
  const root = new Directory()
  let quota = 100, persisted = false, fetches = 0, response = ok
  const url = `https://huggingface.co/org/model/resolve/${sha}/quant/model%20Q4.gguf`
  const secondFile = { ...entry, path: 'second.gguf' }
  const second = browserModelSource(detail, { ...page, files: [secondFile] }, secondFile)
  const runtimeLock = 'personal-ai-browser-runtime-v1'
  const held = new Set<string>()
  const fakeNavigator = {
    storage: { getDirectory: async () => root, estimate: async () => ({ quota, usage: 10 }), persisted: async () => persisted,
      persist: async () => (persisted = true) },
    locks: { async request(name: string, _opts: unknown, run: (lock: {} | null) => Promise<unknown>) {
      if (held.has(name)) return run(null)
      held.add(name)
      try { return await run({}) } finally { held.delete(name) }
    } },
  }
  const globals = { navigator: fakeNavigator, isSecureContext: true, location: new URL('http://192.168.0.3/'),
    FileSystemFileHandle: Entry, FileSystemDirectoryHandle: Directory, Worker: WorkerStub,
    fetch: async (target: string, options: RequestInit) => {
      fetches++
      assert.ok([url, second.url].includes(target))
      assert.equal(options.credentials, 'omit')
      assert.equal(options.referrerPolicy, 'no-referrer')
      assert.ok(options.signal)
      return response()
    } }
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key))
  }
  t.after(() => browserEngine.unload())
  const source = browserModelSource(detail, page, entry)
  assert.equal((await probeBrowserEngine()).reason, 'insecure-context')
  await assert.rejects(browserEngine.download(source), { code: 'insecure-context' })
  assert.equal(fetches, 0)
  globalThis.location = new URL('http://localhost:8080/') as unknown as Location
  assert.deepEqual(await probeBrowserEngine(), { available: true, reason: null, backend: 'wasm-cpu', threads: 1,
    quota: 100, usage: 10, availableBytes: 90, persisted: false, canRequestPersistence: true })
  assert.equal(await browserEngine.requestPersistence(), true)
  assert.equal((await probeBrowserEngine()).persisted, true)
  await assert.rejects(browserEngine.download({ ...source, url: 'https://example.com/weights.gguf' }), { code: 'invalid-source' })
  quota = 17
  await assert.rejects(browserEngine.download(source), { code: 'quota' })
  assert.equal(fetches, 0)
  assert.deepEqual(await browserEngine.list(), [])
  quota = 100
  response = () => new Response(binary.subarray(0, 5))
  await assert.rejects(browserEngine.download(source), { code: 'invalid-download' })
  response = () => new Response(new Uint8Array(8))
  await assert.rejects(browserEngine.download(source), { code: 'invalid-download' })
  const cancel = new AbortController()
  response = ok
  await assert.rejects(browserEngine.download(source, { signal: cancel.signal, onProgress: () => cancel.abort() }), { name: 'AbortError' })
  assert.deepEqual(await browserEngine.list(), [])
  await assert.rejects(browserEngine.load(source.id), { code: 'not-downloaded' })
  assert.equal(WorkerStub.started.length, 0)
  const progress: unknown[] = []
  assert.deepEqual(await browserEngine.download(source, { onProgress: (event: unknown) => progress.push(event) }), source)
  assert.deepEqual(progress, [{ loaded: 0, total: 8 }, { loaded: 2, total: 8 }, { loaded: 8, total: 8 }])
  assert.deepEqual(await browserEngine.download(source), source)
  assert.equal(fetches, 4)
  assert.deepEqual(await browserEngine.list(), [source])
  held.add(runtimeLock)
  await assert.rejects(browserEngine.load(source.id), { code: 'runtime-in-use' })
  assert.equal(browserEngine.loadedModel, null)
  assert.equal(WorkerStub.started.length, 0)
  held.delete(runtimeLock)
  assert.deepEqual(await browserEngine.load(source.id), source)
  assert.deepEqual(await browserEngine.load(source.id), source)
  assert.equal(WorkerStub.started.length, 1)
  assert.deepEqual(browserEngine.loadedModel, source)
  await assert.rejects(browserEngine.remove(source.id), { code: 'model-loaded' })
  const deltas: string[] = []
  assert.equal(await browserEngine.chat([{ role: 'user', content: 'Hola' }], { onDelta: (delta: string) => deltas.push(delta) }), 'hola mundo')
  assert.deepEqual(deltas, ['hola', ' mundo'])
  const signal = new AbortController()
  const waiting = browserEngine.chat([{ role: 'user', content: 'wait' }], { signal: signal.signal })
  await assert.rejects(browserEngine.chat([{ role: 'user', content: 'busy' }]), { code: 'busy' })
  signal.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(WorkerStub.started[0].terminated, true)
  assert.equal(browserEngine.loadedModel, null)
  assert.deepEqual(await browserEngine.list(), [source])
  await browserEngine.load(source.id)
  assert.deepEqual(await browserEngine.download(second), second)
  assert.deepEqual(await browserEngine.load(second.id), second)
  assert.equal(WorkerStub.started[1].terminated, true)
  assert.deepEqual(browserEngine.loadedModel, second)
  await assert.rejects(browserEngine.load(`${second.id}.not-downloaded`), { code: 'not-downloaded' })
  assert.equal(WorkerStub.started[2].terminated, true)
  assert.equal(browserEngine.loadedModel, null)
  await browserEngine.load(source.id)
  browserEngine.unload()
  assert.equal(WorkerStub.started[3].terminated, true)
  assert.equal(await browserEngine.remove(source.id), true)
  assert.equal(await browserEngine.remove(source.id), false)
  assert.deepEqual(await browserEngine.list(), [second])
  assert.equal(await browserEngine.remove(second.id), true)
  assert.deepEqual(await browserEngine.list(), [])
  assert.equal(fetches, 5)

  // Model entries created by the previous UI remain accessible as files, not for inference.
  const saved = await root.getDirectoryHandle('personal-ai-browser-models-v1')
  const legacy = await Promise.all(['mtp-draft.gguf', 'mmproj-F16.gguf'].map(async path => {
    const id = `https://huggingface.co/org/model/resolve/${sha}/${path}`
    const source = { id, url: id, repoId: detail.id, revision: sha, path, bytes: binary.length }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
    const dir = await saved.getDirectoryHandle(Buffer.from(digest).toString('hex'), { create: true })
    for (const [name, value] of [['manifest.json', JSON.stringify(source)], ['model.gguf', binary]] as const) {
      const writer = await (await dir.getFileHandle(name, { create: true })).createWritable()
      await writer.write(value)
      await writer.close()
    }
    return source
  }))
  const beforeWorkers = WorkerStub.started.length
  assert.deepEqual(await browserEngine.list(), [...legacy].reverse())
  for (const auxiliary of legacy) {
    await assert.rejects(browserEngine.load(auxiliary.id), { code: 'auxiliary-model' })
    await assert.rejects(browserEngine.download(auxiliary), { code: 'auxiliary-model' })
    assert.equal(browserEngine.loadedModel, null)
  }
  assert.equal(WorkerStub.started.length, beforeWorkers)
  assert.equal(fetches, 5)
  assert.deepEqual(await browserEngine.list(), [...legacy].reverse())
  assert.equal(await browserEngine.remove(legacy[0].id), true)
  assert.deepEqual(await browserEngine.list(), [legacy[1]])
})
