import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { ModelStore, ModelStoreError } from '../src/model-store.ts'

const bytes = Buffer.from('GGUF sample weights')
const filename = 'nested/model-Q4_K_M.gguf'
const revision = 'a'.repeat(40)
const spec = { repoId: 'example/gguf', revision, path: filename }
const tree = `/api/models/${spec.repoId}/tree/${revision}`
const resolver = `https://huggingface.co/${spec.repoId}/resolve/${revision}/${filename}`
const sha = createHash('sha256').update(bytes).digest('hex')
const wrong = Buffer.alloc(bytes.length, 120)
const asset = { type: 'file', path: filename, size: 128, lfs: { size: bytes.length, oid: sha } }

function mock(body: (url: string, req: RequestInit) => Response | Promise<Response>, entry: object = asset): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.pathname === tree) return Response.json([entry])
    return body(url.href, init)
  }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'personal-ai-model-store-'))
  const stores: ModelStore[] = []
  t.after(async () => {
    try { for (const store of stores) await store.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  return {
    root,
    open(options: Omit<ConstructorParameters<typeof ModelStore>[0], 'root'>) {
      const store = new ModelStore({ ...options, root })
      stores.push(store)
      return store
    },
  }
}

function code(expected: string) {
  return (error: unknown) => error instanceof ModelStoreError && error.code === expected
}

function heldResponse(signal: AbortSignal, prefix: Buffer) {
  return new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      controller.enqueue(prefix)
    },
  }))
}

async function progressed(store: ModelStore, id: string, n: number) {
  for (let i = 0; i < 100; i++) {
    const item = store.list().find(entry => entry.id === id)!
    if (item.downloadedBytes === n) return item
    await delay(10)
  }
  assert.fail(`No progress for ${id}`)
}

test('registers one verified file from pinned catalog metadata through a trusted redirect', async t => {
  const { open } = await setup(t)
  const cdn = 'https://cas-bridge.xethub.hf.co/signed?token=mock'
  const hits: string[] = []
  const store = open({ fetch: mock((url, req) => {
    hits.push(url)
    assert.equal(req.redirect, 'manual')
    assert.equal(req.credentials, 'omit')
    assert.equal(new Headers(req.headers).get('authorization'), null)
    assert.equal(new Headers(req.headers).get('accept-encoding'), 'identity')
    if (url === resolver) return new Response(null, { status: 302, headers: { location: cdn } })
    assert.equal(url, cdn)
    return new Response(bytes)
  }) })
  const [started, duplicate] = await Promise.all([store.start(spec), store.start({ ...spec, revision: revision.toUpperCase() })])
  assert.equal(started.id, duplicate.id)
  const ready = await store.wait(started.id)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.downloadedBytes, bytes.length)
  assert.equal(ready.sizeBytes, bytes.length)
  assert.equal(ready.quantization, 'Q4_K_M')
  assert.deepEqual(ready.provenance, { source: 'hugging-face', ...spec, integrity: { algorithm: 'sha256', digest: sha } })
  assert.deepEqual(await readFile(ready.localPath!), bytes)
  assert.deepEqual(hits, [resolver, cdn])
  assert.deepEqual(store.list(), [ready])
  assert.equal(store.storage().modelBytes, bytes.length)
  assert.equal(store.storage().partialBytes, 0)
  assert.equal((await store.start(spec)).id, ready.id)
  assert.deepEqual(hits, [resolver, cdn])
})

test('rejects auxiliary GGUF selections before touching the catalog, transfer, or quota', async t => {
  const { open } = await setup(t)
  let hits = 0
  const store = open({ fetch: async () => { hits++; return new Response(bytes) } })
  for (const path of ['nested/mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 'nested/model_MMProJ.GGUF']) {
    await assert.rejects(store.start({ ...spec, path }), code('auxiliary-model'))
  }
  assert.equal(hits, 0)
  assert.deepEqual(store.list(), [])
  assert.equal(store.storage().modelBytes, 0)
  assert.equal(store.storage().partialBytes, 0)
})

test('legacy auxiliary downloads cannot be resumed or started again and remain safely removable', async t => {
  const { root, open } = await setup(t)
  const legacy = { ...spec, path: 'nested/model.mtp.gguf' }
  const id = createHash('sha256').update(JSON.stringify([legacy.repoId, legacy.revision, legacy.path])).digest('hex')
  const directory = join(root, '.model-store-v1', id)
  const part = join(directory, 'payload.part')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(part, bytes.subarray(0, 5))
  const { dev, ino } = await stat(part, { bigint: true })
  await writeFile(join(directory, 'record.json'), JSON.stringify({
    id, provenance: { ...legacy, source: 'hugging-face', integrity: { algorithm: 'sha256', digest: sha } },
    status: 'paused', size: bytes.length, quantization: null, error: null, part: { dev: String(dev), ino: String(ino) },
  }))
  let hits = 0
  const store = open({ isActive: () => false, fetch: async () => { hits++; return new Response(bytes) } })
  const before = store.list()
  assert.equal(before.length, 1)
  assert.equal(before[0].downloadedBytes, 5)
  await assert.rejects(store.resume(id), code('auxiliary-model'))
  await assert.rejects(store.start(legacy), code('auxiliary-model'))
  assert.equal(hits, 0)
  assert.deepEqual(store.list(), before)
  assert.equal(store.storage().partialBytes, 5)
  assert.deepEqual(await readFile(part), bytes.subarray(0, 5))
  await store.delete(id)
  assert.deepEqual(store.list(), [])
  assert.equal(store.storage().partialBytes, 0)
})

test('persists real partial progress and resumes after cancellation and restart', async t => {
  const { open } = await setup(t)
  let attempt = 0
  const send = mock((url, req) => {
    assert.equal(url, resolver)
    const range = new Headers(req.headers).get('range')
    switch (++attempt) {
      case 1:
        assert.equal(range, null)
        return heldResponse(req.signal!, bytes.subarray(0, 5))
      case 2:
        assert.equal(range, 'bytes=5-')
        return new Response(new ReadableStream({ start(controller) {
          req.signal!.addEventListener('abort', () => controller.error(req.signal!.reason), { once: true })
          controller.enqueue(bytes.subarray(5, 9))
        } }), { status: 206, headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` } })
      default:
        assert.equal(range, 'bytes=9-')
        return new Response(bytes.subarray(9), { status: 206, headers: { 'content-range': `bytes 9-${bytes.length - 1}/${bytes.length}` } })
    }
  })
  const store = open({ fetch: send })
  const { id } = await store.start(spec)
  const active = await progressed(store, id, 5)
  assert.equal(active.status, 'downloading')
  assert.ok(active.bytesPerSecond > 0)
  assert.equal(active.localPath, null)
  assert.equal(store.storage().partialBytes, 5)
  const cancelled = await store.cancel(id)
  assert.equal(cancelled.status, 'paused')
  assert.equal(cancelled.bytesPerSecond, 0)
  assert.equal(cancelled.downloadedBytes, 5)
  await store.resume(id)
  await progressed(store, id, 9)
  await store.close()
  const reopened = open({ fetch: send })
  assert.equal(reopened.list()[0].status, 'paused')
  assert.equal(reopened.storage().partialBytes, 9)
  await reopened.resume(id)
  const ready = await reopened.wait(id)
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await readFile(ready.localPath!), bytes)
  assert.equal(reopened.storage().partialBytes, 0)
})

test('rejects untrusted redirects and unsafe or unlisted selections without touching unrelated state', async t => {
  const { root, open } = await setup(t)
  const existing = join(root, 'previous.gguf')
  const settings = join(root, 'settings.json')
  await writeFile(existing, 'PREEXISTING')
  await writeFile(settings, 'SETTINGS')
  const links = ['http://huggingface.co/x', 'https://huggingface.co.evil.invalid/x', 'https://a@huggingface.co/x',
    'https://huggingface.co:444/x', 'blob:https://huggingface.co/x']
  for (const location of links) {
    let hits = 0
    const store = open({ fetch: mock(url => {
      hits++
      assert.equal(url, resolver)
      return new Response(null, { status: 302, headers: { location } })
    }) })
    assert.equal(store.list().length, 1)
    const before = store.storage()
    await assert.rejects(store.start({ ...spec, path: '../previous.gguf' }), code('invalid-selection'))
    await assert.rejects(store.start({ ...spec, path: 'unlisted.gguf' }), code('artifact-not-found'))
    assert.equal(store.storage().modelBytes, before.modelBytes)
    assert.equal(store.storage().partialBytes, 0)
    const { id } = await store.start(spec)
    const failed = await store.wait(id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, 'untrusted-redirect')
    assert.equal(failed.localPath, null)
    assert.equal(hits, 1)
    await store.delete(id)
    assert.deepEqual(store.list().map(item => item.status), ['existing'])
    await store.close()
  }
  assert.equal(await readFile(existing, 'utf8'), 'PREEXISTING')
  assert.equal(await readFile(settings, 'utf8'), 'SETTINGS')
})

test('does not register bad sizes or hashes and safely restarts when Range is ignored', async t => {
  const { open } = await setup(t)
  let attempt = 0
  const store = open({ fetch: mock((_url, req) => {
    const range = new Headers(req.headers).get('range')
    switch (++attempt) {
      case 1: return new Response(Buffer.concat([bytes, bytes]))
      case 2: return new Response(wrong)
      case 3: return heldResponse(req.signal!, bytes.subarray(0, 4))
      case 4:
        assert.equal(range, 'bytes=4-')
        return new Response(bytes.subarray(5), { status: 206, headers: { 'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}` } })
      case 5:
        assert.equal(range, 'bytes=4-')
        return new Response(bytes)
      default: assert.fail('Unexpected request')
    }
  }) })
  const { id } = await store.start(spec)
  assert.equal((await store.wait(id)).error, 'invalid-size')
  assert.equal(store.storage().modelBytes, 0)
  await store.resume(id)
  assert.equal((await store.wait(id)).error, 'integrity-mismatch')
  assert.equal(store.storage().partialBytes, 0)
  await store.resume(id)
  await progressed(store, id, 4)
  await store.cancel(id)
  await store.resume(id)
  assert.equal((await store.wait(id)).error, 'invalid-range')
  assert.equal(store.storage().partialBytes, 4)
  await store.resume(id)
  const ready = await store.wait(id)
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await readFile(ready.localPath!), bytes)
})

test('accounts for existing models, enforces quota, and fails closed when deleting a registered model', async t => {
  const { root, open } = await setup(t)
  const old = join(root, 'previous.GGUF')
  await writeFile(old, 'OLD')
  await writeFile(join(root, 'conversation.json'), 'keep')
  let hits = 0
  const send = mock(() => { hits++; return new Response(bytes) })
  const quota = open({ fetch: send, quotaBytes: bytes.length + 2 })
  const existing = quota.list()[0]
  assert.equal(existing.status, 'existing')
  assert.equal(existing.sizeBytes, 3)
  const storage = quota.storage()
  assert.equal(storage.quotaBytes, bytes.length + 2)
  assert.ok(storage.totalBytes >= storage.availableBytes && storage.availableBytes > 0)
  assert.equal(storage.modelBytes, 3)
  assert.equal(storage.partialBytes, 0)
  await assert.rejects(quota.start(spec), code('quota-exceeded'))
  await assert.rejects(quota.delete(existing.id), code('unmanaged-model'))
  assert.deepEqual(quota.list(), [existing])
  assert.equal(hits, 0)
  await quota.close()

  const withoutGuard = open({ fetch: send })
  const { id } = await withoutGuard.start(spec)
  const ready = await withoutGuard.wait(id)
  await assert.rejects(withoutGuard.delete(id), code('activity-unknown'))
  assert.deepEqual(await readFile(ready.localPath!), bytes)
  await withoutGuard.close()

  let activity: boolean | null | Error = true
  const store = open({ fetch: send, isActive: entry => {
    assert.equal(entry.id, id)
    if (activity instanceof Error) throw activity
    return activity
  } })
  for (const [input, error] of [[true, 'active-model'], [null, 'activity-unknown'], [new Error('offline'), 'activity-unknown']] as const) {
    activity = input
    await assert.rejects(store.delete(id), code(error))
    assert.deepEqual(await readFile(ready.localPath!), bytes)
    assert.equal(store.storage().modelBytes, bytes.length + 3)
  }
  activity = false
  await store.delete(id)
  assert.deepEqual(store.list(), [existing])
  await assert.rejects(readFile(ready.localPath!), { code: 'ENOENT' })
  assert.equal(store.storage().modelBytes, 3)
  assert.equal(await readFile(old, 'utf8'), 'OLD')
  assert.equal(await readFile(join(root, 'conversation.json'), 'utf8'), 'keep')
})

test('does not adopt or overwrite a preexisting destination that collides with a managed job', async t => {
  const { root, open } = await setup(t)
  const send = mock((_url, req) => heldResponse(req.signal!, bytes.subarray(0, 1)))
  const store = open({ fetch: send })
  const { id } = await store.start(spec)
  await progressed(store, id, 1)
  await store.close()
  const dir = join(root, '.model-store-v1', id)
  const destination = join(dir, 'model.gguf')
  const existing = join(root, 'unrelated.gguf')
  await writeFile(existing, 'DO NOT TOUCH')
  await link(existing, destination)
  const reopened = open({ fetch: mock(() => new Response(bytes)) })
  assert.equal(reopened.list().find(entry => entry.id === id)?.localPath, null)
  await assert.rejects(reopened.resume(id), code('path-conflict'))
  await assert.rejects(reopened.delete(id), code('path-conflict'))
  assert.equal(await readFile(destination, 'utf8'), 'DO NOT TOUCH')
  assert.equal(await readFile(existing, 'utf8'), 'DO NOT TOUCH')
  assert.equal(reopened.storage().partialBytes, 1)
})
