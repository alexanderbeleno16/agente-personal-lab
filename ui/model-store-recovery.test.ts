import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test, type TestContext } from 'node:test'
import { ModelStore, ModelStoreError } from '../src/model-store.ts'

const bytes = Buffer.from('GGUF sample weights')
const spec = { repoId: 'example/gguf', revision: 'a'.repeat(40), path: 'model-Q4_K_M.gguf' }
const tree = `/api/models/${spec.repoId}/tree/${spec.revision}`
const asset = { type: 'file', path: spec.path, size: 128, lfs: {
  size: bytes.length, oid: createHash('sha256').update(bytes).digest('hex'),
} }

function mock(body: (req: RequestInit) => Response): typeof fetch {
  return async (input, init = {}) => new URL(String(input)).pathname === tree ? Response.json([asset]) : body(init)
}

function code(expected: string) {
  return (error: unknown) => error instanceof ModelStoreError && error.code === expected
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'personal-ai-model-recovery-'))
  const stores: ModelStore[] = []
  t.after(async () => {
    try { for (const store of stores) await store.close() }
    finally { await rm(root, { recursive: true, force: true }) }
  })
  return {
    root,
    open(options: Omit<ConstructorParameters<typeof ModelStore>[0], 'root'> = {}) {
      const store = new ModelStore({ ...options, root, quotaBytes: bytes.length, fetch: options.fetch ?? mock(() => new Response(bytes)) })
      stores.push(store)
      return store
    },
  }
}

const selectionId = createHash('sha256').update(JSON.stringify([spec.repoId, spec.revision, spec.path])).digest('hex')

async function crash(root: string, point: 'allocate-initial' | 'publish-initial' | 'publish-part' | 'unlink-final' | 'unlink-journal', id = selectionId) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const point = ${JSON.stringify(point)};
    const id = ${JSON.stringify(id)};
    function stop() {
      fs.writeSync(1, point + ' ' + id + '\\n');
      process.kill(process.pid, 'SIGKILL');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    if (point === 'allocate-initial') {
      const mkdir = fs.mkdirSync;
      fs.mkdirSync = (path, ...args) => {
        const result = mkdir(path, ...args);
        if (basename(path) === id) stop();
        return result;
      };
      const mkdtemp = fs.mkdtempSync;
      fs.mkdtempSync = (prefix, ...args) => {
        const result = mkdtemp(prefix, ...args);
        if (basename(prefix) === '.incoming-') stop();
        return result;
      };
    } else if (point === 'publish-initial') {
      const link = fs.linkSync;
      fs.linkSync = (from, to) => {
        link(from, to);
        if (basename(to) === 'record.json' || basename(to) === id) stop();
      };
    } else if (point === 'publish-part') {
      const open = fs.promises.open;
      fs.promises.open = async (path, ...args) => {
        const file = await open(path, ...args);
        if (basename(path) === 'payload.part' && (args[0] & fs.constants.O_EXCL)) stop();
        return file;
      };
      const link = fs.linkSync;
      fs.linkSync = (from, to) => {
        link(from, to);
        if (basename(to) === 'payload.part') stop();
      };
    } else {
      const unlink = fs.unlinkSync;
      fs.unlinkSync = path => {
        unlink(path);
        if (basename(path) === (point === 'unlink-final' ? 'model.gguf' : 'record.json')) stop();
      };
    }
    syncBuiltinESMExports();
    const { ModelStore } = await import(${JSON.stringify(new URL('../src/model-store.ts', import.meta.url).href)});
    const store = new ModelStore({ root: ${JSON.stringify(root)}, isActive: () => false, fetch: async input => {
      if (new URL(input).pathname === ${JSON.stringify(tree)}) return Response.json([${JSON.stringify(asset)}]);
      return new Response(${JSON.stringify(bytes.toString())});
    } });
    if (point.startsWith('unlink-')) {
      await store.delete(id);
    } else {
      const entry = await store.start(${JSON.stringify(spec)});
      await store.wait(entry.id);
    }
    throw new Error('Crash point not reached');
  `], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000, killSignal: 'SIGKILL' })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve({ status, signal }))
  })
  assert.deepEqual(exit, { status: null, signal: 'SIGKILL' }, stderr)
  assert.equal(stderr, '')
  assert.equal(stdout, `${point} ${id}\n`)
  return id
}

for (const point of ['allocate-initial', 'publish-initial'] as const) {
  test(`can complete the same selection after SIGKILL at ${point}`, async t => {
    const { root, open } = await setup(t)
    const conversation = join(root, 'conversation.json')
    await writeFile(conversation, 'keep')
    const initial = open()
    initial.setQuota(bytes.length)
    await initial.close()
    const id = await crash(root, point)

    let downloads = 0
    const reopened = open({ fetch: mock(() => { downloads++; return new Response(bytes) }) })
    assert.equal(reopened.storage().quotaBytes, bytes.length)
    assert.equal(reopened.storage().modelBytes, 0)
    assert.equal(reopened.storage().partialBytes, 0)
    if (point === 'allocate-initial') {
      assert.deepEqual(reopened.list(), [])
      assert.equal((await reopened.start(spec)).id, id)
    } else {
      const entries = reopened.list()
      assert.deepEqual(entries.map(({ id, status, downloadedBytes, error }) => ({ id, status, downloadedBytes, error })),
        [{ id, status: 'paused', downloadedBytes: 0, error: null }])
      assert.equal((await reopened.start(spec)).status, 'paused')
      assert.equal(downloads, 0)
      await reopened.resume(id)
    }
    const ready = await reopened.wait(id)
    assert.equal(ready.status, 'ready')
    assert.equal(ready.downloadedBytes, bytes.length)
    assert.equal(await realpath(ready.localPath!), ready.localPath)
    assert.deepEqual(await readFile(ready.localPath!), bytes)
    assert.deepEqual(reopened.list().map(entry => entry.id), [id])
    assert.equal(reopened.storage().modelBytes, bytes.length)
    assert.equal(reopened.storage().partialBytes, 0)
    assert.equal(downloads, 1)
    assert.equal(await readFile(conversation, 'utf8'), 'keep')
  })
}

test('does not adopt, replace or delete an unmarked empty ID directory', async t => {
  const { root, open } = await setup(t)
  let downloads = 0
  const store = open({ fetch: mock(() => { downloads++; return new Response(bytes) }) })
  const index = join(root, '.model-store-v1', selectionId)
  await mkdir(index, { mode: 0o700 })
  const before = await lstat(index)
  await assert.rejects(store.start(spec), code('path-conflict'))
  await assert.rejects(store.delete(selectionId), code('not-found'))
  assert.deepEqual(store.list(), [])
  assert.equal(store.storage().modelBytes, 0)
  assert.equal(store.storage().partialBytes, 0)
  assert.equal(downloads, 0)
  const after = await lstat(index)
  assert.ok(after.isDirectory())
  assert.equal(after.ino, before.ino)
})

for (const action of ['resume', 'delete'] as const) {
  test(`can ${action} after SIGKILL immediately after creating the partial path`, async t => {
    const { root, open } = await setup(t)
    const settings = join(root, 'settings.json')
    await writeFile(settings, 'keep')
    const id = await crash(root, 'publish-part')
    if (action === 'delete') {
      const part = join(root, '.model-store-v1', id, 'payload.part')
      const parked = join(root, 'parked-part')
      const foreign = join(root, 'empty-foreign')
      await writeFile(foreign, '')
      await rename(part, parked)
      await rename(foreign, part)
      const blocked = open()
      await assert.rejects(blocked.resume(id), code('path-conflict'))
      await assert.rejects(blocked.delete(id), code('path-conflict'))
      assert.equal(blocked.storage().partialBytes, 0)
      assert.equal(await readFile(part, 'utf8'), '')
      await blocked.close()
      await rename(part, foreign)
      await rename(parked, part)
    }
    const ranges: (string | null)[] = []
    const store = open({ fetch: mock(req => {
      ranges.push(new Headers(req.headers).get('range'))
      return new Response(bytes)
    }) })
    assert.equal(store.storage().partialBytes, 0)
    assert.equal(store.storage().modelBytes, 0)
    if (action === 'resume') {
      await store.resume(id)
      const ready = await store.wait(id)
      assert.equal(ready.status, 'ready')
      assert.equal(ready.downloadedBytes, bytes.length)
      assert.deepEqual(await readFile(ready.localPath!), bytes)
      assert.deepEqual(ranges, [null])
    } else {
      await store.delete(id)
      assert.deepEqual(store.list(), [])
      assert.deepEqual(ranges, [])
      assert.equal(store.storage().partialBytes, 0)
      assert.equal(store.storage().modelBytes, 0)
      assert.equal((await store.start(spec)).id, id)
      assert.equal((await store.wait(id)).status, 'ready')
    }
    assert.equal(await readFile(settings, 'utf8'), 'keep')
  })
}

test('invalid Content-Length in a resumed response preserves committed partial bytes and quota accounting', async t => {
  const { open } = await setup(t)
  let attempts = 0
  const ranges: (string | null)[] = []
  const send = mock(req => {
    ranges.push(new Headers(req.headers).get('range'))
    if (++attempts === 1) return new Response(new ReadableStream({ start(controller) {
      req.signal!.addEventListener('abort', () => controller.error(req.signal!.reason), { once: true })
      controller.enqueue(bytes.subarray(0, 3))
    } }))
    return new Response(bytes.subarray(3), { status: 206, headers: {
      'content-range': `bytes 3-${bytes.length - 1}/${bytes.length}`,
      'content-length': String(bytes.length - (attempts === 2 ? 2 : 3)),
    } })
  })
  const store = open({ fetch: send })
  const { id } = await store.start(spec)
  for (let i = 0; i < 100 && store.list()[0].downloadedBytes !== 3; i++) await delay(10)
  assert.equal((await store.cancel(id)).downloadedBytes, 3)
  await store.resume(id)
  const rejected = await store.wait(id)
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.error, 'invalid-size')
  assert.equal(rejected.localPath, null)
  assert.equal(rejected.downloadedBytes, 3)
  assert.equal(store.storage().partialBytes, 3)
  assert.equal(store.storage().modelBytes, 0)
  await store.close()
  const reopened = open({ fetch: send })
  assert.equal(reopened.storage().partialBytes, 3)
  await reopened.resume(id)
  const ready = await reopened.wait(id)
  assert.equal(ready.status, 'ready')
  assert.deepEqual(await readFile(ready.localPath!), bytes)
  assert.deepEqual(ranges, [null, 'bytes=3-', 'bytes=3-'])
  assert.equal(reopened.storage().partialBytes, 0)
  assert.equal(reopened.storage().modelBytes, bytes.length)
})

test('can finish deletion after SIGKILL after unlink without deleting a foreign replacement', async t => {
  const { root, open } = await setup(t)
  const conversation = join(root, 'conversation.json')
  const foreign = join(root, 'unrelated')
  await writeFile(conversation, 'keep')
  await writeFile(foreign, bytes)
  const store = open()
  const { id } = await store.start(spec)
  const ready = await store.wait(id)
  assert.equal(ready.status, 'ready')
  await store.close()
  assert.equal(await crash(root, 'unlink-final', id), id)
  await assert.rejects(readFile(ready.localPath!), { code: 'ENOENT' })
  await rename(foreign, ready.localPath!)
  const reopened = open({ isActive: () => false })
  await assert.rejects(reopened.delete(id), code('path-conflict'))
  assert.deepEqual(await readFile(ready.localPath!), bytes)
  await rename(ready.localPath!, foreign)
  assert.equal(reopened.storage().modelBytes, 0)
  assert.equal(reopened.storage().partialBytes, 0)
  await reopened.delete(id)
  assert.deepEqual(reopened.list(), [])
  assert.equal(await readFile(conversation, 'utf8'), 'keep')
  assert.deepEqual(await readFile(foreign), bytes)
  assert.equal((await reopened.start(spec)).id, id)
  assert.equal((await reopened.wait(id)).status, 'ready')
})

test('can start the same selection after SIGKILL just after unlinking its deletion journal', async t => {
  const { root, open } = await setup(t)
  const store = open()
  const { id } = await store.start(spec)
  const ready = await store.wait(id)
  assert.equal(ready.status, 'ready')
  await store.close()

  assert.equal(await crash(root, 'unlink-journal', id), id)
  await assert.rejects(readFile(ready.localPath!), { code: 'ENOENT' })
  const reopened = open()
  assert.deepEqual(reopened.list(), [])
  assert.equal(reopened.storage().modelBytes, 0)
  assert.equal(reopened.storage().partialBytes, 0)
  assert.equal((await reopened.start(spec)).id, id)
  const restored = await reopened.wait(id)
  assert.equal(restored.status, 'ready')
  assert.deepEqual(await readFile(restored.localPath!), bytes)
  assert.equal(reopened.storage().modelBytes, bytes.length)
})

test('does not move a foreign sibling on delete or reclaim the resulting unmarked ID', async t => {
  const { root, open } = await setup(t)
  const store = open({ isActive: () => false })
  const { id } = await store.start(spec)
  assert.equal((await store.wait(id)).status, 'ready')
  const sibling = join(root, '.model-store-v1', id, 'foreign')
  await writeFile(sibling, 'keep')
  await store.delete(id)
  assert.equal(await readFile(sibling, 'utf8'), 'keep')
  await store.close()

  const reopened = open()
  await assert.rejects(reopened.start(spec), code('path-conflict'))
  const parked = join(root, 'foreign')
  await rename(sibling, parked)
  await assert.rejects(reopened.start(spec), code('path-conflict'))
  assert.deepEqual(reopened.list(), [])
  assert.equal(reopened.storage().modelBytes, 0)
  assert.equal(reopened.storage().partialBytes, 0)
  assert.equal(await readFile(parked, 'utf8'), 'keep')
})

test('an in-flight transfer reserves the balance of its partial against a competing selection', async t => {
  const { open } = await setup(t)
  const alternate = { ...spec, path: 'alternate-Q4_K_M.gguf' }
  let downloads = 0
  const store = open({ fetch: async (input, req) => {
    if (new URL(String(input)).pathname === tree) return Response.json([asset, { ...asset, path: alternate.path }])
    if (++downloads > 1) return new Response(bytes)
    return new Response(new ReadableStream({ start(controller) {
      req!.signal!.addEventListener('abort', () => controller.error(req!.signal!.reason), { once: true })
      controller.enqueue(bytes.subarray(0, 3))
    } }))
  } })
  const { id } = await store.start(spec)
  for (let i = 0; i < 100 && store.list()[0].downloadedBytes !== 3; i++) await delay(10)
  assert.equal(store.storage().partialBytes, 3)
  await assert.rejects(store.start(alternate), code('quota-exceeded'))
  assert.deepEqual(store.list().map(item => item.id), [id])
  assert.equal(store.storage().partialBytes, 3)
  assert.equal(store.storage().modelBytes, 0)
  assert.equal(downloads, 1)
  assert.equal((await store.cancel(id)).status, 'paused')
  await store.delete(id)
  assert.equal(store.storage().partialBytes, 0)
  const next = await store.start(alternate)
  assert.equal((await store.wait(next.id)).status, 'ready')
  assert.equal(store.storage().modelBytes, bytes.length)
  assert.equal(downloads, 2)
})
