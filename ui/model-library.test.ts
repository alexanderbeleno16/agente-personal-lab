import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { catalogQuery, HuggingFaceCatalogProvider, ModelCatalogError } from '../src/hugging-face-catalog.ts'
import { ModelLibrary, modelLibraryTtl } from '../src/model-library.ts'

function json(value: unknown, headers: Record<string, string> = {}, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
}

test('catalog search uses Hub filters, stable sorting and opaque pagination without forwarding credentials', async () => {
  const calls: URL[] = []
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    const target = new URL(String(input))
    calls.push(target)
    assert.equal(options?.redirect, 'error')
    assert.equal(options?.credentials, 'omit')
    assert.deepEqual([...new Headers(options.headers).keys()], ['accept'])
    return json([
      { id: 'org/one', tags: ['gguf', 'license:mit'], gated: 'manual', private: false, likes: 0 },
      { id: 'org/one' },
      { id: 'org/two', tags: ['onnx'], gated: false, private: false },
    ], { link: '<https://huggingface.co/api/models?ignored=1&cursor=A%2B%3D>; rel="next"' })
  })
  const params = new URLSearchParams({
    q: 'org/one', author: 'org', architecture: 'llama', family: 'org/base', format: 'gguf',
    task: 'conversational', engine: 'llamacpp', tags: 'demo,demo', size: 'min:1B,max:8B', license: 'MIT', sort: 'createdAt',
  })
  const first = await provider.search(catalogQuery(params))
  assert.ok(!first.unchanged)
  assert.deepEqual(first.data.map(model => model.id), ['org/one', 'org/two'])
  assert.equal(first.data[1].visibility, 'public')
  assert.equal(first.data[1].likes, null)
  assert.equal(first.cursor, 'A+=')
  params.set('cursor', first.cursor!)
  const second = await provider.search(catalogQuery(params))
  assert.ok(!second.unchanged)
  assert.equal(second.cursor, null, 'a repeated cursor must not loop')
  const request = calls[1].searchParams
  assert.equal(calls[1].origin, 'https://huggingface.co')
  assert.equal(request.get('search'), 'org/one')
  assert.equal(request.get('author'), 'org')
  assert.equal(request.get('num_parameters'), 'min:1B,max:8B')
  assert.equal(request.get('sort'), 'createdAt')
  assert.equal(request.get('direction'), '-1')
  assert.equal(request.get('ignored'), null)
  assert.deepEqual(request.getAll('filter'), ['gguf', 'llama', 'base_model:org/base', 'license:mit', 'conversational', 'demo'])
  assert.equal(request.get('cursor'), 'A+=')
})

test('catalog rejects unsafe pagination, invalid input and malformed upstream responses', async () => {
  for (const query of ['cursor=https%3A%2F%2Fexample.com', 'q=a&q=b', 'sort=arbitrary', 'author=../a', 'size=3GB']) {
    assert.throws(() => catalogQuery(new URLSearchParams(query)), error => error instanceof ModelCatalogError && error.status === 400)
  }
  const query = catalogQuery(new URLSearchParams({ task: 'image-text-to-text' }))
  const provider = new HuggingFaceCatalogProvider(async input => {
    assert.equal(new URL(String(input)).searchParams.get('pipeline_tag'), 'image-text-to-text')
    return json([{ id: 'org/one', gated: 'auto', private: false, likes: 0 }], { link: '<https://127.0.0.1/api/models?cursor=A>; rel="next"' })
  })
  const page = await provider.search(query)
  assert.ok(!page.unchanged)
  assert.equal(page.cursor, null)
  assert.equal(page.data[0].visibility, 'restricted')
  assert.equal(page.data[0].likes, 0)
  for (const response of [
    json([{ id: '../one' }]), json({ unexpected: true }),
    new Response('<html>', { headers: { 'content-type': 'text/html' } }),
    json([], { 'content-length': '900000' }),
  ]) {
    await assert.rejects(new HuggingFaceCatalogProvider(async () => response).search(query), ModelCatalogError)
  }
})

test('catalog retries transient errors, honors rate limit cooldown and accepts conditional revalidation', async () => {
  let now = 100_000
  let calls = 0
  const provider = new HuggingFaceCatalogProvider(async (_input, options) => {
    calls++
    if (calls === 1) return json({}, {}, 503)
    if (calls === 2) return json([], { etag: '"first"' })
    if (calls === 3) return json({}, { ratelimit: '"api";r=0;t=20' }, 429)
    assert.equal(new Headers(options?.headers).get('if-none-match'), '"first"')
    return new Response(null, { status: 304 })
  }, () => now)
  const query = catalogQuery(new URLSearchParams())
  const page = await provider.search(query)
  assert.ok(!page.unchanged)
  assert.equal(page.etag, '"first"')
  await assert.rejects(provider.search(query), { status: 429, retryAt: 120_000 })
  await assert.rejects(provider.search(query), { status: 429, retryAt: 120_000 })
  assert.equal(calls, 3)
  now = 120_000
  assert.deepEqual(await provider.search(query, undefined, page.etag!), { unchanged: true })
})

test('catalog cache persists, expires, revalidates manually and periodically, and survives offline', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hf-cache-'))
  const path = join(directory, 'catalog.sqlite3')
  let now = 100_000
  let offline = false
  let calls = 0
  const provider = new HuggingFaceCatalogProvider(async (_input, options) => {
    calls++
    if (offline) throw new Error('offline')
    if (new Headers(options?.headers).has('if-none-match')) return new Response(null, { status: 304 })
    return json([{ id: 'org/cached' }], { etag: '"cached"' })
  }, () => now)
  const ttl = modelLibraryTtl('1')
  assert.equal(modelLibraryTtl('invalid'), 60 * ttl)
  let cache = new ModelLibrary(path, { provider, now: () => now, ttl })
  t.after(() => { cache.close(); rmSync(directory, { recursive: true, force: true }) })
  const query = catalogQuery(new URLSearchParams({ q: 'cached' }))
  const first = await cache.search(query)
  assert.equal(first.data[0].id, 'org/cached')
  assert.equal(first.updatedAt, now)
  cache.close()
  cache = new ModelLibrary(path, { provider, now: () => now, ttl })
  assert.deepEqual(await cache.search(query), first)
  assert.equal(calls, 1)
  now += ttl
  const stale = await cache.search(query)
  assert.equal(stale.stale, true)
  assert.equal(stale.refreshing, true)
  assert.equal(stale.updatedAt, first.updatedAt)
  assert.equal((await cache.search(query, { force: true })).updatedAt, now)
  assert.equal(calls, 2, 'manual refresh joins the background refresh')
  now += ttl
  await cache.refreshRecent()
  assert.equal(calls, 3)
  assert.equal((await cache.search(query)).stale, false)
  now += ttl
  offline = true
  const failed = await cache.search(query, { force: true })
  assert.equal(failed.data[0].id, 'org/cached')
  assert.equal(failed.updatedAt, now - ttl)
  assert.equal(failed.stale, true)
  assert.match(failed.warning!, /conectar/u)
  assert.equal(calls, 5)
  assert.deepEqual(await cache.search(query), failed)
  assert.equal(calls, 5, 'polling stale results during backoff does not hit the Hub')
  offline = false
  assert.equal((await cache.search(query, { force: true })).stale, false)
})

test('catalog cache bounds storage and cancels a cold search when its last waiter disconnects', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'hf-cache-size-'))
  const path = join(directory, 'catalog.sqlite3')
  let aborts = 0
  let calls = 0
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    calls++
    if (new URL(String(input)).searchParams.get('search') === 'wait') {
      return await new Promise<Response>((_, reject) => options!.signal!.addEventListener('abort', () => {
        aborts++
        reject(options!.signal!.reason)
      }, { once: true }))
    }
    return json([])
  })
  const cache = new ModelLibrary(path, { provider })
  t.after(() => { cache.close(); rmSync(directory, { recursive: true, force: true }) })
  const first = new AbortController()
  const second = new AbortController()
  const query = catalogQuery(new URLSearchParams({ q: 'wait' }))
  const one = cache.search(query, { signal: first.signal })
  const two = cache.search(query, { signal: second.signal })
  first.abort()
  await assert.rejects(one, { name: 'AbortError' })
  assert.equal(aborts, 0)
  second.abort()
  await assert.rejects(two, { name: 'AbortError' })
  assert.equal(aborts, 1)
  assert.equal(calls, 1)
  for (let idx = 0; idx < 135; idx++) {
    await cache.search(catalogQuery(new URLSearchParams({ q: `page-${idx}` })))
  }
  const db = new DatabaseSync(path, { readOnly: true })
  try { assert.equal(db.prepare('SELECT COUNT(*) AS size FROM hf_metadata_cache').get()?.size, 128) }
  finally { db.close() }
})

test('the periodic refresh timer revalidates a recently accessed search without another browser request', async t => {
  let now = 100_000
  let calls = 0
  const refreshed = Promise.withResolvers<void>()
  const provider = new HuggingFaceCatalogProvider(async () => {
    if (++calls === 2) refreshed.resolve()
    return json([])
  }, () => now)
  const cache = new ModelLibrary(':memory:', { provider, now: () => now, ttl: 20 })
  t.after(() => cache.close())
  await cache.search(catalogQuery(new URLSearchParams({ q: 'recent' })))
  now += 21
  cache.start()
  const timeout = new AbortController()
  const fired = await Promise.race([refreshed.promise.then(() => true), delay(1200, false, { signal: timeout.signal })])
  timeout.abort()
  assert.equal(fired, true)
  assert.equal(calls, 2)
})

const REVISION = 'a'.repeat(40)
const REPO = 'author/model'

const auxiliaryPaths = ['nested/mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 'nested/model_MmPrOj.GGUF']

test('catalog classifies auxiliary GGUFs separately from stand-alone weights', async () => {
  const ordinary = ['mtp/model.gguf', 'nested/model-mmprojection.gguf', 'nested/model-mtproxy.gguf']
  const provider = new HuggingFaceCatalogProvider(async () => json(
    [...auxiliaryPaths, ...ordinary].map(path => ({ type: 'file', path, size: 10 })),
  ))
  const page = await provider.files(REPO, REVISION, '')
  assert.ok(!page.unchanged)
  assert.deepEqual(page.data.files.map(({ path, kind, format }) => [path, kind, format]), [
    ...auxiliaryPaths.map(path => [path, 'auxiliary', 'gguf']),
    ...ordinary.map(path => [path, 'weights', 'gguf']),
  ])
})

test('a cached legacy file page cannot advertise auxiliary GGUFs as weights after a 304 or offline', async t => {
  let offline = false
  let calls = 0
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    if (new URL(String(input)).pathname.includes('/revision/')) {
      return json({ id: REPO, sha: REVISION, tags: ['gguf'], cardData: { description: 'Tagged GGUF repository' } })
    }
    calls++
    if (offline) throw new Error('offline')
    assert.equal(new Headers(options?.headers).get('if-none-match'), '"legacy"')
    return new Response(null, { status: 304 })
  })
  const files = provider.files.bind(provider)
  provider.files = async (...args) => !args[4] ? {
    data: { source: 'hugging-face', repoId: REPO, revision: REVISION, complete: args[2] === '', totalBytes: 20,
      files: auxiliaryPaths.map(path => ({ path, format: 'gguf', kind: 'weights', bytes: 10,
        quantization: null, shard: null, gitOid: null, lfsSha256: null })) },
    cursor: null, etag: '"legacy"', hasNextLink: false,
  } : files(...args)
  const cache = new ModelLibrary(':memory:', { provider })
  t.after(() => cache.close())
  await cache.model(REPO)
  const incomplete = await cache.files(REPO, REVISION, 'later')
  const gguf = (page: typeof incomplete) => page.data.compatibility.filter(engine => engine.format === 'gguf')
  for (const engine of gguf(incomplete)) {
    assert.equal(engine.status, 'potential')
    assert.equal(engine.formatSource, 'tag', 'an incomplete page cannot rule out weights on other pages')
  }
  const initial = await cache.files(REPO, REVISION, '')
  const revalidated = await cache.files(REPO, REVISION, '', { force: true })
  offline = true
  const stale = await cache.files(REPO, REVISION, '', { force: true })
  assert.deepEqual([initial.stale, revalidated.stale, stale.stale], [false, false, true])
  assert.equal(calls, 3, 'one revalidation and two offline attempts')
  for (const result of [initial, revalidated, stale]) {
    assert.deepEqual(result.data.files.map(({ path, kind }) => [path, kind]), auxiliaryPaths.map(path => [path, 'auxiliary']))
    for (const engine of gguf(result)) {
      assert.equal(engine.status, 'incompatible')
      assert.equal(engine.formatSource, null)
    }
  }
})

test('an individual metadata request exposes only documented fields, uses a bounded plain card and respects gated access', async () => {
  const calls: URL[] = []
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    const target = new URL(String(input))
    calls.push(target)
    if (target.pathname.includes('/raw/')) {
      assert.equal(target.pathname, `/${REPO}/raw/${REVISION}/README.md`)
      assert.equal(new Headers(options?.headers).get('range'), 'bytes=0-8191')
      assert.equal(options?.redirect, 'error')
      return new Response('---\nlicense: mit\n---\n# Title\n<!-- ignored -->\n```\nnever() \n```\nA useful [description](https://example.test) with <img src=javascript:alert(1)>.', {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
    if (target.pathname.includes('missing')) return json({ error: 'Credential in upstream errors must not be returned' }, {}, 401)
    const id = target.pathname.includes('gated') ? 'author/gated' : REPO
    return json({
      id, sha: REVISION, private: false, gated: id === REPO ? false : 'manual', pipeline_tag: 'text-generation',
      tags: ['gguf', 'conversational'], config: { architectures: ['TestArchitecture'], auto_map: { load: 'untrusted.py' } },
      baseModels: { models: [{ id: 'author/base' }] }, cardData: { license: 'mit' },
      gguf: { architecture: 'test-architecture', total: 123, context_length: 2048, chat_template: '{% remote code %}' },
    })
  })
  const response = await provider.model(REPO)
  assert.ok(!response.unchanged)
  assert.equal(calls.length, 2)
  assert.equal(response.data.revision, REVISION)
  assert.equal(response.data.descriptionSource, 'readme')
  assert.match(response.data.description!, /A useful description/u)
  assert.doesNotMatch(JSON.stringify(response.data), /<img|remote code|untrusted\.py|never\(\)/u)
  assert.equal(response.data.documented.chatTemplate, true)
  assert.deepEqual(response.data.family, ['author/base'])
  assert.deepEqual(response.data.parameters, { count: 123, source: 'gguf' })
  assert.equal(response.data.contextWindow, 2048)
  const gated = await provider.model('author/gated')
  assert.ok(!gated.unchanged)
  assert.equal(gated.data.visibility, 'restricted')
  assert.equal(gated.data.gated, 'manual')
  assert.equal(gated.data.description, null)
  assert.equal(calls.filter(url => url.pathname.includes('/raw/')).length, 1)
  await assert.rejects(provider.model('author/missing'), error =>
    error instanceof ModelCatalogError && error.status === 403 && !error.message.includes('Credential'))
})

test('file metadata is pinned to an immutable revision and identifies size, alternate formats, parts and LFS hashes', async () => {
  const calls: URL[] = []
  const provider = new HuggingFaceCatalogProvider(async input => {
    const target = new URL(String(input))
    calls.push(target)
    if (target.pathname.includes('/treesize/')) return json({ path: '/', size: 999 })
    if (target.searchParams.has('cursor')) return json([{ type: 'file', path: 'onnx/model_q4f16.onnx', size: 100 }])
    return json([
      { type: 'directory', path: 'model' },
      { type: 'file', path: 'model/test.Q4_K_M-00001-of-00002.gguf', size: 5, lfs: { size: 400, oid: 'b'.repeat(64) }, oid: REVISION },
      { type: 'file', path: 'mlc-chat-config.json', size: 3 },
      { type: 'file', path: 'params_shard_1.bin', size: 100 },
      { type: 'file', path: 'vocab.json', size: 10 },
      { type: 'file', path: 'onnx/model.onnx_data' },
      { type: 'file', path: 'README.md', size: 12 },
    ], { link: `<https://huggingface.co/api/models/${REPO}/tree/${REVISION}?cursor=abc>; rel="next"` })
  })
  const first = await provider.files(REPO, REVISION, '')
  assert.ok(!first.unchanged)
  assert.equal(first.cursor, 'abc')
  assert.equal(first.data.complete, false)
  assert.equal(first.data.totalBytes, 999)
  assert.deepEqual(first.data.files[0], {
    path: 'model/test.Q4_K_M-00001-of-00002.gguf', bytes: 400, format: 'gguf', kind: 'weights',
    quantization: 'Q4_K_M', shard: { part: 1, count: 2 }, gitOid: REVISION, lfsSha256: 'b'.repeat(64),
  })
  assert.deepEqual(first.data.files.slice(1).map(({ kind, format }) => [kind, format]), [
    ['configuration', 'mlc'], ['weights', 'mlc'], ['tokenizer', null], ['auxiliary', null], ['auxiliary', null],
  ])
  assert.equal(first.data.files[4].bytes, null)
  const second = await provider.files(REPO, REVISION, first.cursor!)
  assert.ok(!second.unchanged)
  assert.equal(second.data.files[0].quantization, 'Q4F16')
  assert.equal(second.cursor, null)
  assert.equal(second.data.complete, false, 'last page alone is not the complete tree')
  assert.equal(calls.every(url => url.pathname.endsWith(REVISION) && !url.pathname.includes('/resolve/')), true)
  await assert.rejects(provider.files(REPO, 'main', ''), { status: 400 })
  const bad = new HuggingFaceCatalogProvider(async () => json([{ type: 'file', path: '../anything' }]))
  await assert.rejects(bad.files(REPO, REVISION, ''), ModelCatalogError)
})

test('compatibility separates metadata evidence, format candidates, runtime availability and hardware unknowns', async t => {
  const provider = new HuggingFaceCatalogProvider(async input => {
    const target = new URL(String(input))
    if (target.pathname.includes('/revision/')) return json({
      id: REPO, sha: REVISION, tags: ['onnx'], config: { architectures: ['DeclaredArchitecture'] }, cardData: { description: 'An indexed repo' },
    })
    return json([{ type: 'file', path: 'model.Q8_0.gguf', size: 42 }])
  })
  const cache = new ModelLibrary(':memory:', { provider })
  t.after(() => cache.close())
  const model = await cache.model(REPO)
  assert.equal(model.data.compatibility.find(item => item.id === 'llamacpp')?.status, 'unknown')
  const files = await cache.files(REPO, REVISION, '')
  assert.equal(files.data.totalBytes, 42)
  const { compatibility } = files.data
  const llama = compatibility.find(item => item.id === 'llamacpp')!
  const transformers = compatibility.find(item => item.id === 'transformers')!
  const webllm = compatibility.find(item => item.id === 'webllm')!
  assert.deepEqual(llama.architectures, ['DeclaredArchitecture'])
  assert.equal(llama.architectureVerified, false)
  assert.equal(llama.status, 'potential')
  assert.equal(llama.formatSource, 'file')
  assert.equal(llama.integration, 'provider')
  assert.equal(llama.hardware.requirements.ramBytes, null)
  assert.deepEqual(llama.hardware.targets, ['moto-g54', 'inference-server'])
  assert.equal(transformers.integration, 'pending')
  assert.equal(transformers.formatSource, 'tag')
  assert.equal(webllm.status, 'incompatible')
  assert.equal(compatibility.some(item => item.tested), false)
})

test('official avatars are fetched lazily, cached, and limited to the approved CDN and raster content', async t => {
  const calls: string[] = []
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCGUAAAAASUVORK5CYII=', 'base64')
  const provider = new HuggingFaceCatalogProvider(async (input, options) => {
    const url = new URL(String(input))
    calls.push(url.href)
    assert.equal(options?.redirect, 'error')
    assert.equal(options?.credentials, 'omit')
    if (url.pathname.includes('/organizations/unknown/')) return json({ avatarUrl: 'http://127.0.0.1/internal.png' })
    if (url.pathname.includes('/organizations/unsafe/')) return json({ avatarUrl: 'https://cdn-avatars.huggingface.co/v1/production/uploads/unsafe.png' })
    if (url.pathname.includes('/organizations/author/')) return json({}, {}, 404)
    if (url.pathname.includes('/users/author/')) return json({ avatarUrl: 'https://cdn-avatars.huggingface.co/v1/production/uploads/a/b.png' })
    if (url.pathname.endsWith('/unsafe.png')) return new Response('<svg onload="bad()"></svg>', { headers: { 'content-type': 'image/png' } })
    return new Response(png, { headers: { 'content-type': 'image/png' } })
  })
  const cache = new ModelLibrary(':memory:', { provider })
  t.after(() => cache.close())
  assert.deepEqual((await cache.avatar('author'))?.data, png)
  assert.equal((await cache.avatar('author'))?.media, 'image/png')
  assert.equal(calls.length, 3)
  assert.equal(await cache.avatar('unknown'), null)
  assert.equal(calls.length, 4)
  assert.equal(await cache.avatar('unsafe'), null)
  assert.equal(await cache.avatar('../local'), null)
  assert.equal(calls.length, 6)
})
