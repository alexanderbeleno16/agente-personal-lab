import { createHash } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'

const HUB = 'https://huggingface.co'
const TRUSTED_ORIGINS = new Set([HUB, ...[
  'cdn-lfs.huggingface.co', 'cdn-lfs.hf.co', 'cdn-lfs-us-1.hf.co', 'cdn-lfs-eu-1.hf.co', 'cas-bridge.xethub.hf.co', 'us.aws.cdn.hf.co',
].map(host => `https://${host}`)])
const REDIRECT = new Set([301, 302, 303, 307, 308])
const IDLE_MS = 30_000

export type ModelStoreCode = 'auxiliary-model' | 'invalid-selection' | 'artifact-not-found' | 'catalog-unavailable' | 'unsupported-artifact'
  | 'untrusted-redirect' | 'download-timeout' | 'download-failed' | 'invalid-range' | 'invalid-size' | 'incomplete-transfer'
  | 'integrity-mismatch' | 'quota-exceeded' | 'insufficient-space' | 'path-conflict' | 'not-found' | 'closed'
  | 'busy' | 'active-model' | 'activity-unknown' | 'unmanaged-model' | 'invalid-quota'

export class ModelStoreError extends Error {
  readonly code: ModelStoreCode
  constructor(code: ModelStoreCode) {
    super(code)
    this.name = 'ModelStoreError'
    this.code = code
  }
}

// Unlike a bad body size, a rejected Content-Length has not touched the partial.
export class InvalidContentLength extends ModelStoreError {
  constructor() { super('invalid-size') }
}

export type ModelSelection = { repoId: string; revision: string; path: string }
export type ModelProvenance = ModelSelection & {
  source: 'hugging-face'
  integrity: { algorithm: 'sha256' | 'git-blob-sha1'; digest: string }
}

function resolver(selection: ModelSelection) {
  const encode = (path: string) => path.split('/').map(encodeURIComponent).join('/')
  return new URL(`${HUB}/${encode(selection.repoId)}/resolve/${selection.revision}/${encode(selection.path)}`)
}

async function request(send: typeof fetch, selection: ModelSelection, offset: number, signal: AbortSignal, touch: () => void) {
  let target = resolver(selection)
  for (let redirects = 0; ; redirects++) {
    if (target.protocol !== 'https:' || !TRUSTED_ORIGINS.has(target.origin) || target.username || target.password || target.hash) {
      throw new ModelStoreError('untrusted-redirect')
    }
    touch()
    const response = await send(target.href, {
      redirect: 'manual', credentials: 'omit', signal,
      headers: { 'accept-encoding': 'identity', ...(offset ? { range: `bytes=${offset}-` } : {}) },
    })
    if (!REDIRECT.has(response.status)) return response
    await response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!location || redirects >= 4) throw new ModelStoreError('untrusted-redirect')
    try { target = new URL(location, target) }
    catch { throw new ModelStoreError('untrusted-redirect') }
  }
}

export async function download(options: {
  send: typeof fetch; provenance: ModelProvenance; size: number; offset: number; part: FileHandle;
  controller: AbortController; progress: (bytes: number) => void;
}) {
  const { send, provenance, size, part, controller, progress } = options
  const { signal } = controller
  let offset = options.offset
  if (offset === size) return
  let timer: ReturnType<typeof setTimeout> | undefined
  const touch = () => {
    clearTimeout(timer)
    timer = setTimeout(() => controller.abort(new ModelStoreError('download-timeout')), IDLE_MS)
    timer.unref()
  }
  let response: Response | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const abortRead = () => { void reader?.cancel().catch(() => {}) }
  try {
    response = await request(send, provenance, offset, signal, touch)
    signal.throwIfAborted()
    if (response.status !== 200 && response.status !== 206) throw new ModelStoreError('download-failed')
    if (response.status === 206) {
      if (!offset || response.headers.get('content-range') !== `bytes ${offset}-${size - 1}/${size}`) {
        throw new ModelStoreError('invalid-range')
      }
    }
    const encoding = response.headers.get('content-encoding')
    if (encoding && encoding.toLowerCase() !== 'identity') throw new ModelStoreError('invalid-range')
    const length = response.headers.get('content-length')
    const expected = response.status === 206 ? size - offset : size
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) !== expected)) throw new InvalidContentLength()
    if (!response.body) throw new ModelStoreError('incomplete-transfer')
    if (offset && response.status === 200) {
      await part.truncate(0)
      offset = 0
      progress(0)
    }
    reader = response.body.getReader()
    signal.addEventListener('abort', abortRead, { once: true })
    for (;;) {
      signal.throwIfAborted()
      touch()
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      if (chunk.value.byteLength > size - offset) throw new ModelStoreError('invalid-size')
      let written = 0
      while (written < chunk.value.byteLength) {
        signal.throwIfAborted()
        const result = await part.write(chunk.value, written, chunk.value.byteLength - written, offset)
        if (!result.bytesWritten) throw new ModelStoreError('download-failed')
        written += result.bytesWritten
        offset += result.bytesWritten
        progress(offset)
      }
    }
    if (offset !== size) throw new ModelStoreError('incomplete-transfer')
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', abortRead)
    if (reader) await reader.cancel().catch(() => {})
    else await response?.body?.cancel().catch(() => {})
  }
}

export async function verify(part: FileHandle, size: number, integrity: ModelProvenance['integrity'], signal: AbortSignal) {
  if ((await part.stat()).size !== size) throw new ModelStoreError('invalid-size')
  const git = integrity.algorithm === 'git-blob-sha1'
  const hash = createHash(git ? 'sha1' : 'sha256')
  if (git) hash.update(`blob ${size}\0`)
  const buffer = Buffer.allocUnsafe(256 * 1024)
  for (let offset = 0; offset < size;) {
    signal.throwIfAborted()
    const { bytesRead } = await part.read(buffer, 0, Math.min(size - offset, buffer.length), offset)
    if (!bytesRead) throw new ModelStoreError('invalid-size')
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  signal.throwIfAborted()
  if (hash.digest('hex') !== integrity.digest) throw new ModelStoreError('integrity-mismatch')
}
