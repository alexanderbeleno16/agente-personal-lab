import { ggufAuxiliaryRole } from './gguf-role.js'

const HUB = 'https://huggingface.co'
const DOWNLOAD_ORIGINS = new Set([HUB, 'https://cas-bridge.xethub.hf.co', 'https://us.aws.cdn.hf.co', ...['huggingface.co', 'hf.co'].flatMap(domain =>
  ['cdn-lfs', 'cdn-lfs-us-1', 'cdn-lfs-eu-1'].map(prefix => `https://${prefix}.${domain}`))])
const REPO = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,95})?$/u
const REVISION = /^[a-f0-9]{40}$/iu
const ID = /^[a-f0-9]{64}$/u
const MAX_BYTES = 2 ** 31 - 1
const STORAGE_NAME = 'personal-ai-browser-models-v1'
const RUNTIME_LOCK = 'personal-ai-browser-runtime-v1'
const WASM_HEADER = [0, 97, 115, 109, 1, 0, 0, 0]
// Match the SIMD and native exception probes used by the pinned wllama build.
const WASM_PROBES = [
  [1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11],
  [1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 6, 64, 25, 11, 11],
]

class EngineError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'BrowserEngineError'
    this.code = code
  }
}

const reasons = {
  'insecure-context': 'Browser inference requires trusted HTTPS or loopback HTTP.',
  'wasm-unavailable': 'This browser does not support WebAssembly SIMD and exception handling.',
  'worker-unavailable': 'This browser does not support workers.',
  'storage-unavailable': 'Writable browser-private storage and Web Locks are required.',
  'browser-api-unavailable': 'This browser does not support cancellable streaming downloads.',
}

function abortError() { return new DOMException('Browser engine operation aborted.', 'AbortError') }
function invalidSource() { return new EngineError('invalid-source', 'Select a public, commit-pinned, single-file GGUF weight from the catalog.') }

function requireBrowserWeights(source, shard = null, kind = 'weights') {
  if (ggufAuxiliaryRole(source.path) || kind === 'auxiliary') {
    throw new EngineError('auxiliary-model', 'This auxiliary GGUF requires its base model.')
  }
  if (shard !== null || /[-_]\d{1,5}-of-\d{1,5}(?=\.)/iu.test(source.path)) {
    throw new EngineError('sharded-model', 'Este GGUF tiene varias partes. Para el navegador, elegí un GGUF de un solo archivo.')
  }
  if (kind !== 'weights') throw invalidSource()
  if (source.bytes > MAX_BYTES) {
    throw new EngineError('model-too-large', 'El motor del navegador solo admite archivos de menos de 2 GiB. Elegí un GGUF más pequeño.')
  }
  return source
}

// Manifest integrity is independent of whether the saved file can run.
function descriptor(repoId, revision, path, bytes) {
  if (typeof repoId !== 'string' || !REPO.test(repoId) || repoId.includes('..') ||
      typeof revision !== 'string' || !REVISION.test(revision) || typeof path !== 'string' || path.length > 512 ||
      !/\.gguf$/iu.test(path) ||
      /[\u0000-\u001f\u007f\\]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..') ||
      !Number.isSafeInteger(bytes) || bytes < 4) throw invalidSource()
  revision = revision.toLowerCase()
  let url
  try { url = `${HUB}/${repoId}/resolve/${revision}/${path.split('/').map(encodeURIComponent).join('/')}` }
  catch { throw invalidSource() }
  const id = url // Stable, readable pinned identity; OPFS names are derived separately.
  return Object.freeze({ id, url, repoId, revision, path, bytes })
}

export function browserModelSource(detail, filePage, file) {
  if (!detail || !filePage || !file || detail.visibility !== 'public' || detail.gated !== false ||
      filePage.source !== 'hugging-face' || detail.id !== filePage.repoId || detail.revision !== filePage.revision ||
      file.format !== 'gguf' || (file.kind !== 'weights' && file.kind !== 'auxiliary') ||
      !Array.isArray(filePage.files) || !filePage.files.some(entry => entry && entry.path === file.path &&
        entry.format === file.format && entry.kind === file.kind && entry.bytes === file.bytes &&
        (entry.shard === null ? file.shard === null : entry.shard && file.shard &&
          entry.shard.part === file.shard.part && entry.shard.count === file.shard.count))) throw invalidSource()
  return requireBrowserWeights(descriptor(detail.id, detail.revision, file.path, file.bytes), file.shard, file.kind)
}

function validated(source) {
  const value = descriptor(source?.repoId, source?.revision, source?.path, source?.bytes)
  if (source.id !== value.id || source.url !== value.url) throw invalidSource()
  return value
}

function contextReason() {
  const { protocol, hostname } = globalThis.location ?? {}
  const loopback = hostname === 'localhost' || hostname?.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
  if (!globalThis.isSecureContext || !(protocol === 'https:' || (protocol === 'http:' && loopback))) return 'insecure-context'
  if (typeof WebAssembly !== 'object' || !WASM_PROBES.every(code => WebAssembly.validate(Uint8Array.from([...WASM_HEADER, ...code])))) return 'wasm-unavailable'
  if (typeof Worker !== 'function') return 'worker-unavailable'
  if (!globalThis.navigator?.storage?.getDirectory || !navigator.locks?.request ||
      !globalThis.FileSystemFileHandle?.prototype.createWritable ||
      !globalThis.FileSystemDirectoryHandle?.prototype.entries) return 'storage-unavailable'
  if (typeof fetch !== 'function' || typeof ReadableStream !== 'function' || !globalThis.AbortSignal?.any ||
      !globalThis.crypto?.subtle) return 'browser-api-unavailable'
  return null
}

async function openRoot() {
  const reason = contextReason()
  if (reason) throw new EngineError(reason, reasons[reason])
  try { return await navigator.storage.getDirectory() }
  catch (cause) { throw new EngineError('storage-unavailable', reasons['storage-unavailable'], { cause }) }
}

async function estimateStorage() {
  try {
    const { quota, usage } = await navigator.storage.estimate()
    if (Number.isFinite(quota) && Number.isFinite(usage)) return { quota, usage, availableBytes: Math.max(0, quota - usage) }
  } catch { /* Estimates can be unavailable even if OPFS works. */ }
  return { quota: null, usage: null, availableBytes: null }
}

export async function probeBrowserEngine() {
  const caps = { available: false, reason: null, backend: 'wasm-cpu', threads: 1,
    quota: null, usage: null, availableBytes: null, persisted: null, canRequestPersistence: false }
  try { await openRoot() } catch (error) { return { ...caps, reason: error.code } }
  let persisted = null
  try { persisted = await navigator.storage.persisted?.() ?? null } catch { /* Optional permission. */ }
  return { ...caps, ...await estimateStorage(), available: true, persisted, canRequestPersistence: typeof navigator.storage.persist === 'function' }
}

async function fileKey(id) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))), byte =>
    byte.toString(16).padStart(2, '0')).join('')
}

async function readStored(directory) {
  let source, file
  try {
    const manifest = await (await directory.getFileHandle('manifest.json')).getFile()
    if (manifest.size > 8192) return null
    source = validated(JSON.parse(await manifest.text()))
    file = await (await directory.getFileHandle('model.gguf')).getFile()
  } catch (error) {
    if (error.name === 'NotFoundError' || error.name === 'SyntaxError' || error.code === 'invalid-source') return null
    throw error
  }
  return file.size === source.bytes ? { source, file } : null
}

async function discard(parent, name) {
  try { await parent.removeEntry(name, { recursive: true }); return true }
  catch (error) { if (error.name === 'NotFoundError') return false; throw error }
}

async function storedEntry(parent, key) {
  try { return await readStored(await parent.getDirectoryHandle(key)) }
  catch (error) { if (error.name === 'NotFoundError') return null; throw error }
}

async function withStorage(task, signal) {
  signal?.throwIfAborted()
  const root = await openRoot()
  return navigator.locks.request(STORAGE_NAME, signal ? { signal } : {}, async () => {
    signal?.throwIfAborted()
    return task(await root.getDirectoryHandle(STORAGE_NAME, { create: true }))
  })
}

function invalidDownload() { return new EngineError('invalid-download', 'Hugging Face did not return the expected complete GGUF file.') }

async function streamDownload(directory, source, signal, onProgress) {
  const controller = new AbortController()
  const transferSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let reader, writer
  try {
    const response = await fetch(source.url, {
      credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors', cache: 'no-store', signal: transferSignal,
    })
    reader = response.body?.getReader()
    if (response.status !== 200 || !reader || (response.redirected && !DOWNLOAD_ORIGINS.has(new URL(response.url).origin))) throw invalidDownload()
    writer = await (await directory.getFileHandle('model.gguf', { create: true })).createWritable()
    let loaded = 0
    const magic = [71, 71, 85, 70] // GGUF
    onProgress?.({ loaded, total: source.bytes })
    while (true) {
      transferSignal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      if (loaded + value.byteLength > source.bytes) throw invalidDownload()
      for (let i = 0; i < value.byteLength && loaded + i < magic.length; i++) {
        if (value[i] !== magic[loaded + i]) throw invalidDownload()
      }
      await writer.write(value)
      loaded += value.byteLength
      onProgress?.({ loaded, total: source.bytes })
    }
    transferSignal.throwIfAborted()
    if (loaded !== source.bytes) throw invalidDownload()
    await writer.close()
    writer = null
    transferSignal.throwIfAborted()
    writer = await (await directory.getFileHandle('manifest.json', { create: true })).createWritable()
    await writer.write(JSON.stringify(source))
    transferSignal.throwIfAborted()
    await writer.close()
    writer = null
    transferSignal.throwIfAborted()
  } finally {
    controller.abort()
    await reader?.cancel().catch(() => {})
    await writer?.abort().catch(() => {})
  }
}

let active = null
let operation = null
let released = Promise.resolve()
let nextRequest = 0

async function startRuntime(signal) {
  await released
  signal.throwIfAborted()
  let notify, release
  const acquired = new Promise(resolve => { notify = resolve })
  const hold = new Promise(resolve => { release = resolve })
  const lease = navigator.locks.request(RUNTIME_LOCK, { ifAvailable: true }, async lock => {
    notify(Boolean(lock))
    if (lock) await hold
  })
  if (!await Promise.race([acquired, lease.then(() => false)])) {
    throw new EngineError('runtime-in-use', 'Browser inference is already running in another tab.')
  }
  try {
    signal.throwIfAborted()
    const worker = new Worker(new URL('./browser-engine-worker.js', import.meta.url), { type: 'module' })
    return { worker, release, lease, source: null }
  } catch (error) {
    release()
    await lease
    throw error
  }
}

function stopRuntime(reason = abortError()) {
  if (!active) return
  const runtime = active
  active = null
  runtime.reject?.(reason)
  runtime.worker.terminate()
  runtime.release()
  released = runtime.lease
}

function run(runtime, type, input, signal, onDelta) {
  return new Promise((resolve, reject) => {
    const id = ++nextRequest
    const { worker } = runtime
    let output = '', timeout
    const fail = error => stopRuntime(error)
    const onAbort = () => fail(signal.reason ?? abortError())
    const onError = () => fail(new EngineError('worker-error', 'The browser inference worker failed to start or stopped unexpectedly.'))
    const refresh = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => fail(new EngineError('worker-timeout', 'The browser inference worker stopped responding.')), 180_000)
    }
    const cleanup = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.removeEventListener('messageerror', onError)
      runtime.reject = null
    }
    const onMessage = ({ data }) => {
      if (data.id !== id) return
      if (data.type === 'delta') {
        refresh()
        output += data.text
        try { onDelta?.(data.text) } catch (error) { fail(error) }
      } else if (data.type === 'done') {
        cleanup()
        resolve(output)
      } else if (data.type === 'error') {
        fail(new EngineError(type === 'load' ? 'load-failed' : 'chat-failed', data.message))
      }
    }
    runtime.reject = reason => { cleanup(); reject(reason) }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    worker.addEventListener('messageerror', onError)
    refresh()
    try { worker.postMessage({ id, type, ...input }) } catch (error) { fail(error) }
  })
}

function begin() {
  if (operation) throw new EngineError('busy', 'Wait for the current browser inference operation or unload the model.')
  operation = new AbortController()
  return operation
}

export const browserEngine = Object.freeze({
  get loadedModel() { return active?.source ?? null },

  async requestPersistence() {
    await openRoot()
    try { return await navigator.storage.persist?.() ?? false } catch { return false }
  },

  async download(source, { signal, onProgress } = {}) {
    source = requireBrowserWeights(validated(source))
    return withStorage(async directory => {
      const key = await fileKey(source.id)
      const existing = await storedEntry(directory, key)
      signal?.throwIfAborted()
      if (existing?.source.bytes === source.bytes) {
        onProgress?.({ loaded: source.bytes, total: source.bytes })
        signal?.throwIfAborted()
        return existing.source
      }
      if (existing) throw invalidSource()
      await discard(directory, key)
      const { availableBytes } = await estimateStorage()
      if (availableBytes !== null && availableBytes < source.bytes) {
        throw new EngineError('quota', 'Not enough browser storage for this model.')
      }
      signal?.throwIfAborted()
      const model = await directory.getDirectoryHandle(key, { create: true })
      try { await streamDownload(model, source, signal, onProgress) }
      catch (error) {
        try { await discard(directory, key) } catch (cause) {
          throw new EngineError('storage-cleanup-failed', 'Could not discard the incomplete model; retry the download to replace it.', { cause })
        }
        if (error?.name === 'QuotaExceededError') throw new EngineError('quota', 'Not enough browser storage for this model.', { cause: error })
        throw error
      }
      return source
    }, signal)
  },

  async list() {
    return withStorage(async directory => {
      const models = []
      for await (const [key, handle] of directory.entries()) {
        if (handle.kind !== 'directory' || !ID.test(key)) continue
        const entry = await readStored(handle)
        if (entry && key === await fileKey(entry.source.id)) models.push(entry.source)
      }
      return models.sort((a, b) => a.id.localeCompare(b.id))
    })
  },

  async remove(id) {
    if (typeof id !== 'string' || !id.startsWith(`${HUB}/`) || id.length > 8192) throw invalidSource()
    return withStorage(async directory => {
      if (active?.source?.id === id) throw new EngineError('model-loaded', 'Unload this browser model before removing it.')
      return discard(directory, await fileKey(id))
    })
  },

  async load(id) {
    if (typeof id !== 'string' || !id.startsWith(`${HUB}/`) || id.length > 8192) throw invalidSource()
    const { signal } = begin()
    try {
      return await withStorage(async directory => {
        if (active?.source?.id === id) return requireBrowserWeights(active.source)
        const entry = await storedEntry(directory, await fileKey(id))
        if (entry?.source.id === id) requireBrowserWeights(entry.source)
        stopRuntime()
        if (!entry || entry.source.id !== id) throw new EngineError('not-downloaded', 'Download this browser model before loading it.')
        const runtime = active = await startRuntime(signal)
        await run(runtime, 'load', { file: entry.file }, signal)
        signal.throwIfAborted()
        runtime.source = entry.source
        return entry.source
      }, signal)
    } finally { operation = null }
  },

  unload() {
    operation?.abort()
    stopRuntime()
  },

  async chat(messages, { signal, maxTokens = 256, onDelta } = {}) {
    if (!Array.isArray(messages) || !messages.length || !messages.every(message =>
      message && ['system', 'user', 'assistant'].includes(message.role) && typeof message.content === 'string') ||
      !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 2048) {
      throw new EngineError('invalid-chat', 'Provide text chat messages and a token limit between 1 and 2048.')
    }
    signal?.throwIfAborted()
    const current = begin()
    try {
      if (!active?.source) throw new EngineError('model-not-loaded', 'Load a browser model before chatting.')
      requireBrowserWeights(active.source)
      const combined = signal ? AbortSignal.any([signal, current.signal]) : current.signal
      return await run(active, 'chat', { messages: messages.map(({ role, content }) => ({ role, content })), maxTokens }, combined, onDelta)
    } finally { operation = null }
  },
})
