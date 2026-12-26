import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindHost, defaultConfig, parseConfig, PORT, requestAllowed, mcpFetch } from '../src/agent-config.ts'

const origin = 'https://tools.example.invalid'
const sample = () => ({ ...defaultConfig(), endpoints: { docs: `${origin}/mcp` },
  tools: { docs: ['search'] }, subagents: [{ name: 'editor', description: 'Edits', prompt: 'Edit text', tools: { docs: ['lookup'] } }] })

function withEnv(values: Record<string, string | undefined>, fn: () => void) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { fn() } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('default has no endpoints; explicit assignments remain isolated', () => {
  assert.deepEqual(defaultConfig().endpoints, {})
  const config = parseConfig(sample(), [origin])
  assert.deepEqual(config.tools, { docs: ['search'] })
  assert.deepEqual(config.subagents[0].tools, { docs: ['lookup'] })
})

test('rejects untrusted URLs, URL credentials, unknown fields and implicit tools', () => {
  assert.throws(() => parseConfig(sample(), []))
  for (const url of ['http://tools.example.invalid/mcp', `${origin}/mcp?token=secret`, 'https://user@tools.example.invalid/mcp', `${origin}/mcp#token`]) {
    assert.throws(() => parseConfig({ ...sample(), endpoints: { docs: url } }, [origin]))
  }
  for (const tools of [{ missing: ['search'] }, { docs: [] }, { docs: ['*'] }, { docs: ['search', 'search'] }, { docs: ['editor'] }]) {
    assert.throws(() => parseConfig({ ...sample(), tools }, [origin]))
  }
  assert.throws(() => parseConfig({ ...sample(), headers: { Authorization: 'secret' } }, [origin]))
})

test('requires exact loopback Host and matching Origin for POST', () => {
  assert.equal(requestAllowed('localhost:4321', undefined, 'GET'), true)
  assert.equal(requestAllowed('127.0.0.1:4321', 'http://127.0.0.1:4321', 'POST'), true)
  for (const host of ['attacker.invalid:4321', 'localhost', 'localhost:4321, localhost:4321', undefined]) {
    assert.equal(requestAllowed(host, undefined, 'GET'), false)
  }
  for (const origin of [undefined, 'null', 'http://127.0.0.1:4321', 'https://localhost:4321']) {
    assert.equal(requestAllowed('localhost:4321', origin, 'POST'), false)
  }
})

test('uses port 4321 and loopback host by default', () => {
  withEnv({ HOST: undefined }, () => {
    assert.equal(PORT, 4321)
    assert.equal(bindHost(), '127.0.0.1')
    assert.equal(requestAllowed('192.168.10.20:4321', undefined, 'GET'), false)
    assert.equal(requestAllowed('localhost:4321', undefined, 'GET'), true)
  })
})

test('LAN mode accepts private IPv4 hosts with matching same-origin POST', () => {
  withEnv({ HOST: '0.0.0.0', ALLOWED_HOSTS: undefined }, () => {
    assert.equal(bindHost(), '0.0.0.0')
    assert.equal(requestAllowed('192.168.10.20:4321', undefined, 'GET'), true)
    assert.equal(requestAllowed('192.168.10.21:4321', 'http://192.168.10.21:4321', 'POST'), true)
    assert.equal(requestAllowed('10.0.0.20:4321', 'http://10.0.0.20:4321', 'POST'), true)
    assert.equal(requestAllowed('172.16.5.4:4321', 'http://172.16.5.4:4321', 'POST'), true)
    assert.equal(requestAllowed('172.31.255.254:4321', undefined, 'GET'), true)
    for (const host of ['8.8.8.8:4321', '172.32.0.1:4321', '192.168.10.20:8080', '192.168.10.20', 'moto.local:4321', 'attacker.invalid:4321', undefined]) {
      assert.equal(requestAllowed(host, undefined, 'GET'), false)
    }
    for (const origin of [undefined, 'null', 'http://localhost:4321', 'http://192.168.10.21:8080', 'https://192.168.10.21:4321']) {
      assert.equal(requestAllowed('192.168.10.21:4321', origin, 'POST'), false)
    }
  })
})

test('ALLOWED_HOSTS adds exact extra hostnames only in LAN mode', () => {
  withEnv({ HOST: '0.0.0.0', ALLOWED_HOSTS: 'moto.local:4321, Mi-Moto.local:4321' }, () => {
    assert.equal(requestAllowed('moto.local:4321', 'http://moto.local:4321', 'POST'), true)
    assert.equal(requestAllowed('mi-moto.local:4321', undefined, 'GET'), true)
    assert.equal(requestAllowed('otro.local:4321', undefined, 'GET'), false)
  })
  withEnv({ HOST: undefined, ALLOWED_HOSTS: 'moto.local:4321' }, () => {
    assert.equal(requestAllowed('moto.local:4321', undefined, 'GET'), false)
  })
})

test('generic transport refuses redirects and does not forward authorization or cookies', async () => {
  let calls = 0
  const fetch = mcpFetch(`${origin}/mcp`, async (_input, init) => {
    calls++
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.credentials, 'omit')
    const headers = new Headers(init?.headers)
    assert.equal(headers.has('authorization'), false)
    assert.equal(headers.has('cookie'), false)
    assert.equal(headers.get('mcp-session-id'), 'synthetic')
    return new Response(null, { status: 204 })
  })
  await fetch(`${origin}/mcp`, { headers: { authorization: 'synthetic', cookie: 'synthetic', 'mcp-session-id': 'synthetic' } })
  await assert.rejects(fetch('https://other.example.invalid/mcp'))
  assert.equal(calls, 1)
})
