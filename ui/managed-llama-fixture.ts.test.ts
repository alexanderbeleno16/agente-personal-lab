import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ManagedLlama, type ManagedLlamaConfig } from '../src/managed-llama.ts'

const codes = (code: string) => ({ code })
const bind = (port: number) => new Promise<Server>((resolve, reject) => {
  const server = createServer(socket => socket.destroy())
  server.once('error', reject)
  server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(server))
})
const shut = (server: Server) => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
async function eventually(check: () => boolean) {
  const deadline = Date.now() + 3_000
  while (!check() && Date.now() < deadline) await delay(20)
  assert.ok(check())
}

// Real child, real TCP and fixed production port policy; every file is isolated in system temp.
const child = String.raw`
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const option = key => args[args.indexOf(key) + 1]
const model = option('--model')
if (Object.keys(process.env).sort().join(',') !== 'LLAMA_API_KEY,LLAMA_ARG_ALIAS' || option('--port') !== '8081' || option('--host') !== '127.0.0.1' || option('--parallel') !== '1') process.exit(23)
if (path.basename(model) === 'crash-start.gguf') process.exit(19)
const alias = process.env.LLAMA_ARG_ALIAS
const key = process.env.LLAMA_API_KEY
if (!alias || !key || alias === key || args.some(arg => arg.includes(alias) || arg.includes(key))) process.exit(24)
const server = http.createServer((req, res) => {
  const json = (status, body) => { res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(body)) }
  if (req.url === '/health') {
    if (path.basename(model) === 'hang.gguf') return
    return json(200, { status: 'ok' })
  }
  if (req.url === '/v1/models') return json(200, { data: [{id: path.basename(model) === 'wrong.gguf' ? 'foreign' : alias}] })
  if (req.headers.authorization !== 'Bearer ' + key && path.basename(model) !== 'open.gguf') return json(401, {})
  if (req.url === '/tokenize' && req.method === 'POST') return json(200, {tokens: [1]})
  if (req.url === '/crash') { res.end('bye'); setTimeout(() => process.exit(42), 30); return }
  json(200, { model: alias })
})
process.on('SIGTERM', () => {
  fs.appendFileSync(path.join(path.dirname(model), 'term.log'), path.basename(model) + '\n')
  if (path.basename(model) !== 'stubborn.gguf') process.exit(0)
})
server.listen(Number(option('--port')), option('--host'))
`

// Use one parent test so all child fixtures exercise 8081 serially.
test('managed llama public lifecycle', { timeout: 35_000 }, async t => {
  for (const port of [8080, 8081]) await shut(await bind(port))
  const root = await mkdtemp(join(tmpdir(), 'managed-llama-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const executable = join(root, 'fixture')
  await writeFile(executable, `#!${process.execPath}\n${child}`, { mode: 0o700 })
  const models: Record<string, string> = {}
  for (const id of ['a', 'b', 'wrong', 'open', 'hang', 'stubborn', 'crash-start', 'shard-00001-of-00002']) {
    models[id] = join(root, id === 'a' ? 'model with ; metacharacter.gguf' : `${id}.gguf`)
    await writeFile(models[id], 'GGUFfixture')
  }
  models.bad = join(root, 'bad.gguf')
  await writeFile(models.bad, 'not GGUF')
  models.link = join(root, 'link.gguf')
  await symlink(models.a, models.link)
  const config: ManagedLlamaConfig = { enabled: true, executable, models, startupTimeoutMs: 550, shutdownTimeoutMs: 150 }
  const manager = () => new ManagedLlama(config)

  await t.test('requires opt-in and rejects undeclared, invalid, indirect and split model files without starting a child', async () => {
    const disabled = new ManagedLlama()
    assert.deepEqual(disabled.status(), { state: 'disabled', modelId: null, leases: 0, error: null })
    await assert.rejects(disabled.load('a'), codes('disabled'))
    await disabled.close()
    const m = manager()
    try {
      for (const [id, code] of [[models.a, 'unknown-model'], ['bad', 'invalid-model'], ['link', 'invalid-model'], ['shard-00001-of-00002', 'invalid-model']]) {
        const before = m.status()
        await assert.rejects(m.load(id), codes(code))
        assert.deepEqual(m.status(), before)
        await shut(await bind(8081))
      }
    } finally { await m.close() }
  })

  await t.test('refuses either occupied port without disrupting the listener', async () => {
    const m = manager()
    try {
      for (const [port, code] of [[8080, 'external-active'], [8081, 'port-occupied']] as const) {
        const foreign = await bind(port)
        try {
          await assert.rejects(m.load('a'), codes(code))
          assert.deepEqual(m.status(), { state: 'idle', modelId: null, leases: 0, error: null })
          await assert.rejects(bind(port), { code: 'EADDRINUSE' })
        } finally { await shut(foreign) }
      }
      assert.equal((await m.load('a')).state, 'ready')
    } finally { await m.close() }
  })

  await t.test('serializes load and switch; leases pin the model until explicit release even after caller abort', async () => {
    const m = manager()
    try {
      const first = m.load('a')
      void first.catch(() => {})
      await assert.rejects(m.load('b'), codes('busy'))
      assert.deepEqual(await first, { state: 'ready', modelId: 'a', leases: 0, error: null })
      const abort = new AbortController()
      const lease = m.lease('a', { signal: abort.signal })
      assert.equal(lease.baseUrl, 'http://127.0.0.1:8081/v1')
      assert.equal(lease.modelId, 'a')
      assert.notEqual(lease.alias, lease.apiKey)
      assert.deepEqual(await m.load('a'), { state: 'ready', modelId: 'a', leases: 1, error: null })
      assert.throws(() => m.lease('b'), codes('not-ready'))
      const reason = new Error('request cancelled')
      abort.abort(reason)
      assert.equal(lease.signal.reason, reason)
      await assert.rejects(m.unload(), codes('busy'))
      await assert.rejects(m.load('b'), codes('busy'))
      assert.equal(m.status().leases, 1)
      lease.release()
      lease.release()
      await assert.rejects(m.load('b', { signal: abort.signal }), error => error === reason)
      assert.equal(m.status().modelId, 'a')
      const external = await bind(8080)
      try {
        await assert.rejects(m.load('b'), codes('external-active'))
        assert.equal(m.status().modelId, 'a')
      } finally { await shut(external) }
      assert.equal((await m.load('b')).modelId, 'b')
      const next = m.lease('b')
      assert.notEqual(next.alias, lease.alias)
      assert.notEqual(next.apiKey, lease.apiKey)
      assert.equal(await (await fetch(`${next.baseUrl}/test`, { headers: { Authorization: `Bearer ${next.apiKey}` } })).json().then(x => x.model), next.alias)
      next.release()
      assert.deepEqual(await m.unload(), { state: 'idle', modelId: null, leases: 0, error: null })
      await shut(await bind(8081))
    } finally { await m.close() }
  })

  await t.test('rejects unrelated identity, missing auth, startup crashes and hung probes; recovers on explicit load', async () => {
    const m = manager()
    try {
      for (const [id, code] of [['wrong', 'startup-timeout'], ['open', 'startup-timeout'], ['crash-start', 'child-exited'], ['hang', 'startup-timeout']]) {
        await assert.rejects(m.load(id), codes(code))
        assert.deepEqual(m.status(), { state: 'failed', modelId: null, leases: 0, error: code })
        await shut(await bind(8081))
      }
      const abort = new AbortController()
      const load = m.load('hang', { signal: abort.signal })
      await eventually(() => m.status().state === 'loading')
      abort.abort()
      await assert.rejects(load, { name: 'AbortError' })
      assert.equal(m.status().state, 'idle')
      await m.load('a')
      const lease = m.lease('a')
      await fetch('http://127.0.0.1:8081/crash', { headers: { Authorization: `Bearer ${lease.apiKey}` } })
      await eventually(() => m.status().state === 'failed')
      assert.equal(m.status().error, 'child-exited')
      assert.ok(lease.signal.aborted)
      assert.throws(() => m.lease('a'), codes('not-ready'))
      await m.load('b')
      const newLease = m.lease('b')
      lease.release()
      assert.equal(m.status().leases, 1)
      newLease.release()
    } finally { await m.close() }
  })

  await t.test('only signals its own child; close cancels leases, waits for release and is terminal', async () => {
    const m = manager()
    try {
      await m.load('stubborn')
      const lease = m.lease('stubborn')
      const closing = m.close()
      assert.ok(lease.signal.aborted)
      await assert.rejects(m.load('a'), codes('closed'))
      await assert.rejects(bind(8081), { code: 'EADDRINUSE' })
      lease.release()
      await closing
      await m.close()
      assert.deepEqual(m.status(), { state: 'closed', modelId: null, leases: 0, error: null })
      // Fixture ignores TERM; it must receive TERM and then exit despite ignoring it.
      assert.ok((await readFile(join(root, 'term.log'), 'utf8')).split('\n').includes('stubborn.gguf'))
      await shut(await bind(8081))
    } finally { await m.close() }
  })

  await t.test('close is bounded even if a cancelled generation never releases its lease', async () => {
    const m = manager()
    try {
      await m.load('a')
      const lease = m.lease('a')
      await m.close()
      assert.ok(lease.signal.aborted)
      assert.deepEqual(m.status(), { state: 'closed', modelId: null, leases: 0, error: null })
      await shut(await bind(8081))
    } finally { await m.close() }
  })

  await t.test('cancels in-flight startup on close and handles an executable spawn failure', async () => {
    const m = manager()
    const load = m.load('hang')
    const rejected = assert.rejects(load, codes('closed'))
    void rejected.catch(() => {})
    await eventually(() => m.status().state === 'loading')
    await m.close()
    await rejected
    await shut(await bind(8081))
    const invalid = join(root, 'not-executable')
    await writeFile(invalid, '#!/nonexistent-interpreter\n', { mode: 0o700 })
    const broken = new ManagedLlama({ ...config, executable: invalid })
    try {
      await assert.rejects(broken.load('a'), codes('spawn-failed'))
      assert.equal(broken.status().error, 'spawn-failed')
      await shut(await bind(8081))
    } finally { await broken.close() }
  })

  await t.test('stops only its own child when 8080 becomes active during startup', async () => {
    const m = manager()
    let foreign: Server | undefined
    try {
      const loading = m.load('hang')
      void loading.catch(() => {})
      for (;;) {
        if (m.status().state === 'failed') assert.fail('child failed before binding 8081')
        try { await shut(await bind(8081)) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
          break
        }
        await delay(15)
      }
      foreign = await bind(8080)
      await assert.rejects(loading, codes('external-active'))
      await assert.rejects(bind(8080), { code: 'EADDRINUSE' })
      await shut(await bind(8081))
    } finally {
      if (foreign) await shut(foreign)
      await m.close()
    }
  })
})
