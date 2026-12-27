import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CatalogIcons } from '../src/catalog-icons.ts'
import { McpCatalog } from '../src/mcp-catalog.ts'

const time = Date.parse('2026-01-02T12:00:00.000Z')
const alpha = 'io.github.test/database'
const beta = 'io.test/meeting'
const gamma = 'io.test/search'

function entry(name: string, version: string, status = 'active', isLatest = true, updated = time) {
  return {
    server: {
      name, version, description: `A test ${name.split('/')[1]} service`, keywords: ['fixture'],
      icons: [{ src: 'javascript:void(0)' }, { src: 'https://fixture.invalid/logo.svg' }],
      remotes: [{ type: 'streamable-http', url: 'https://fixture.invalid/mcp', headers: [
        { name: 'Authorization', isRequired: true, value: 'fixture-credential' },
      ] }],
    },
    _meta: { 'io.modelcontextprotocol.registry/official': {
      status, isLatest, publishedAt: new Date(updated).toISOString(), updatedAt: new Date(updated).toISOString(),
    } },
  }
}

const page = (servers: unknown[], nextCursor?: string) => Response.json({ servers, metadata: { count: servers.length, nextCursor } })

test('official registry contract, cursor traversal, incremental updates, offline reads and reconciliation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-catalog-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const path = join(dir, 'catalog.sqlite3')
  let now = time
  const urls: URL[] = []
  const responses: Response[] = []
  const send: typeof fetch = async (input, options) => {
    urls.push(new URL(String(input)))
    assert.equal(options?.redirect, 'error')
    const response = responses.shift()
    assert.ok(response, 'unexpected registry request')
    return response
  }
  const catalog = new McpCatalog(path, { send, now: () => now, pageDelay: 0 })
  try {
    responses.push(page([entry(alpha, '1')], 'cursor / +'), page([entry(alpha, '1'), entry(beta, '1')]))
    const full = catalog.synchronize()
    assert.equal(catalog.synchronize(true), full)
    assert.equal(catalog.status().syncing, true)
    await full
    assert.equal(urls[0].origin + urls[0].pathname, 'https://registry.modelcontextprotocol.io/v0.1/servers')
    assert.equal(urls[0].searchParams.get('limit'), '100')
    assert.equal(urls[0].searchParams.get('version'), 'latest')
    assert.equal(urls[0].searchParams.get('include_deleted'), 'true')
    assert.equal(urls[1].searchParams.get('cursor'), 'cursor / +')
    assert.equal(catalog.status().count, 2)
    assert.equal(catalog.status().lastSync, time)
    assert.deepEqual(catalog.search('fixture', 'data', 1, '').entries.map(item => item.name), [alpha])
    const detail = catalog.detail(alpha)
    assert.ok(detail)
    assert.equal(detail.hasIcon, false)
    assert.equal(detail.remotes[0].headers[0].required, true)
    assert.doesNotMatch(JSON.stringify(detail), /fixture-credential/)
    responses.push(page([entry(alpha, '0', 'active', false, time - 60_000)], 'history-next'))
    assert.equal((await catalog.versionPage(alpha, '')).next, 'history-next')
    assert.match(urls.pop()?.pathname ?? '', /\/io\.github\.test%2Fdatabase\/versions$/)
    assert.equal(catalog.detail(alpha)?.versions.at(-1)?.version, '0')
    catalog.interval(17)

    now += 60_000
    responses.push(page([entry(alpha, '2', 'active', true, now)], 'delta'), page([
      entry(beta, '1', 'deleted', true, now), entry(gamma, '1', 'deprecated', true, now),
    ]))
    await catalog.synchronize()
    assert.equal(urls[2].searchParams.get('updated_since'), new Date(time - 120_000).toISOString())
    assert.equal(urls[3].searchParams.get('updated_since'), urls[2].searchParams.get('updated_since'))
    assert.equal(catalog.status().count, 2)
    assert.deepEqual(catalog.detail(alpha)?.versions.map(item => item.version), ['2', '1', '0'])
    assert.equal(catalog.detail(beta)?.status, 'deleted')
    assert.equal(catalog.detail(gamma)?.status, 'deprecated')

    now += 60_000
    responses.push(page([entry(alpha, '3')], 'next'), Response.json({ servers: [{}], metadata: { count: 1 } }))
    await catalog.synchronize(true)
    assert.equal(catalog.status().lastSync, now - 60_000)
    assert.match(catalog.status().error, /esquema/)
    assert.equal(catalog.detail(alpha)?.version, '2')
    responses.push(page([]))
    await catalog.synchronize(true)
    assert.match(catalog.status().error, /vacío/)
    assert.equal(catalog.status().count, 2)
  } finally { await catalog.close() }

  const reopened = new McpCatalog(path, { send, now: () => now, pageDelay: 0 })
  try {
    assert.equal(reopened.status().interval, 17)
    assert.equal(reopened.search('database', '', 1, 'new').entries[0].version, '2')
    responses.push(new Response(null, { status: 403 }))
    await reopened.synchronize()
    assert.equal(reopened.status().count, 2)
    assert.match(reopened.status().error, /403/)
    now += 86_400_000
    responses.push(page([entry(alpha, '3', 'active', true, now)]))
    await reopened.synchronize()
    assert.equal(urls.at(-1)?.searchParams.has('updated_since'), false)
    assert.equal(reopened.status().count, 1)
    assert.equal(reopened.detail(gamma), null)
    assert.equal(reopened.detail(alpha)?.version, '3')
    await reopened.clear()
    assert.equal(reopened.status().count, 0)
    assert.equal(reopened.status().interval, 17)
    responses.push(page([entry(beta, '2')]))
    await reopened.synchronize(true)
    assert.equal(reopened.status().count, 1)
  } finally { await reopened.close() }
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT data FROM catalog INDEXED BY catalog_recent
      WHERE latest=1 AND status != 'deleted' AND instr(search, '') > 0
      AND ('' = '' OR category = '') AND updated >= 0 ORDER BY updated DESC, name LIMIT 25`).all()
    assert.match(JSON.stringify(plan), /catalog_recent/)
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/)
  } finally { db.close() }
})

test('automatic startup, local pagination and cancellation while synchronizing', async () => {
  const servers = Array.from({ length: 26 }, (_, i) => entry(`io.test/search-${i}`, '1'))
  let began!: () => void
  const started = new Promise<void>(resolve => { began = resolve })
  let abort = false
  let mode = 'ready'
  const send: typeof fetch = async (_url, options) => {
    began()
    if (mode === 'ready') return page(servers)
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => { abort = true; reject(options.signal?.reason) }, { once: true })
    })
  }
  const catalog = new McpCatalog(':memory:', { send })
  const deadline = setTimeout(() => began(), 1000)
  try {
    catalog.start()
    await started
    await catalog.synchronize()
    assert.equal(catalog.status().count, 26)
    assert.equal(catalog.search('', '', 1, '').more, true)
    assert.equal(catalog.search('', '', 2, '').entries.length, 2)
    mode = 'pending'
    void catalog.synchronize()
  } finally {
    clearTimeout(deadline)
    await catalog.close()
  }
  assert.equal(abort, true)
})

test('an interrupted traversal resumes after restarting without publishing partial changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-catalog-resume-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const path = join(dir, 'catalog.sqlite3')
  let now = time
  const responses = [
    page([entry(alpha, '1')]),
    page([entry(alpha, '2', 'active', true, time + 60_000)], 'resume / opaque'),
    new Response(null, { status: 403 }),
    page([entry(beta, '1')]),
  ]
  const urls: URL[] = []
  const send: typeof fetch = async input => {
    urls.push(new URL(String(input)))
    const response = responses.shift()
    assert.ok(response)
    return response
  }
  const first = new McpCatalog(path, { send, now: () => now, pageDelay: 0 })
  try {
    await first.synchronize()
    now += 60_000
    await first.synchronize()
    assert.equal(first.status().pages, 1)
    assert.equal(first.status().lastSync, time)
    assert.equal(first.detail(alpha)?.version, '1')
  } finally { await first.close() }
  now += 60_000
  const reopened = new McpCatalog(path, { send, now: () => now, pageDelay: 0 })
  try {
    await reopened.synchronize()
    assert.equal(urls[3].searchParams.get('cursor'), 'resume / opaque')
    assert.equal(urls[3].searchParams.get('updated_since'), urls[1].searchParams.get('updated_since'))
    assert.equal(reopened.status().lastSync, now)
    assert.equal(reopened.status().pages, 0)
    assert.equal(reopened.status().count, 2)
    assert.equal(reopened.detail(alpha)?.version, '2')
  } finally { await reopened.close() }
})

test('the registry client retries transient failures and the icon proxy refuses a local address', async () => {
  const server = entry(alpha, '1')
  server.server.icons = [{ src: 'https://127.0.0.1/logo.png' }]
  let attempts = 0
  const catalog = new McpCatalog(':memory:', {
    send: async () => ++attempts === 1 ? new Response(null, { status: 503 }) : page([server]),
  })
  const icons = new CatalogIcons(catalog)
  try {
    await catalog.synchronize()
    assert.equal(attempts, 2)
    assert.equal(catalog.status().count, 1)
    assert.equal(await icons.get(alpha), undefined)
    assert.equal(catalog.getIcon(server.server.icons[0].src), undefined)
  } finally { icons.cancel(); await catalog.close() }
})

test('worker synchronization leaves the event loop and catalog reads responsive during a write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-catalog-worker-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'catalog.sqlite3')
  const fixture = join(dir, 'worker.mjs')
  writeFileSync(fixture, `
    import { parentPort, workerData } from 'node:worker_threads'
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(workerData.path)
    db.exec('BEGIN IMMEDIATE; UPDATE catalog SET updated=updated')
    parentPort.postMessage({ phase: 'publishing' })
    const end = Date.now() + 700
    while (Date.now() < end) {}
    db.exec('COMMIT')
    db.close()
    parentPort.postMessage({ error: '' })
  `)
  const catalog = new McpCatalog(path, { send: async () => page([entry(alpha, '1')]), workerUrl: pathToFileURL(fixture) })
  try {
    await catalog.synchronize()
    catalog.startInWorker()
    const pending = catalog.synchronize(true)
    await new Promise(resolve => setTimeout(resolve, 180))
    assert.equal(catalog.status().syncing, true)
    assert.equal(catalog.status().phase, 'publishing')
    assert.equal(catalog.search('database', '', 1, '').entries[0].name, alpha)
    await pending
    assert.equal(catalog.status().syncing, false)
    assert.equal(catalog.status().error, '')
  } finally { await catalog.close() }
})

test('clearing cancels a synchronization, shrinks the database, and keeps its interval', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'personal-ai-catalog-clear-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'catalog.sqlite3')
  let downloading = false
  let aborted = false
  const catalog = new McpCatalog(path, { send: async (_url, options) => {
    if (!downloading) return page([entry(alpha, '1')])
    return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => {
      aborted = true
      reject(options.signal?.reason)
    }, { once: true }))
  } })
  try {
    await catalog.synchronize()
    catalog.interval(17)
    catalog.putIcon('https://fixture.invalid/logo.png', 'image/png', new Uint8Array(256 * 1024))
    const before = catalog.status().bytes
    downloading = true
    void catalog.synchronize()
    const clearing = catalog.clear()
    assert.equal(catalog.status().phase, 'clearing')
    await clearing
    const after = catalog.status()
    assert.equal(aborted, true)
    assert.equal(after.count, 0)
    assert.equal(after.cacheBytes, 0)
    assert.equal(after.pages, 0)
    assert.equal(after.lastSync, null)
    assert.equal(after.interval, 17)
    assert.ok(after.bytes < before / 2)
    assert.equal(catalog.getIcon('https://fixture.invalid/logo.png'), undefined)
  } finally { await catalog.close() }
})
