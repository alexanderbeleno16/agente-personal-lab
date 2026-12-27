import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { defaultConfig, parseConfig, readConfig, saveConfig } from '../src/agent-config.ts'
import { approvedHttpHeaders, approvedStdio, type StdioServer } from '../src/mcp-config.ts'
import { McpManager } from '../src/mcp-manager.ts'

const http = {
  name: 'Documentation', description: '', enabled: true, transport: 'http',
  url: 'https://fixture.example.invalid/mcp', headers: { authorization: 'MCP_SECRET_DOCS' },
} as const
const origins = ['https://fixture.example.invalid']

function fixtureReply(request: { id?: number; method: string; params?: { protocolVersion?: string } }) {
  if (request.id === undefined) return undefined
  const answers = {
    initialize: {
      protocolVersion: request.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' },
    },
    'tools/list': { tools: [{ name: 'lookup', description: 'Look up a test value', inputSchema: { type: 'object', properties: {} } }] },
    'tools/call': { content: [{ type: 'text', text: String(process.pid) }] },
  }
  return { jsonrpc: '2.0', id: request.id, result: answers[request.method as keyof typeof answers] }
}

test('old endpoints and new server configurations persist without writing credential values', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-ai-mcp-'))
  const previous = process.cwd()
  process.chdir(root)
  t.after(() => { process.chdir(previous); rmSync(root, { recursive: true, force: true }) })
  const config = parseConfig({
    ...defaultConfig(), endpoints: { legacy: 'https://fixture.example.invalid/legacy' },
    tools: { legacy: ['lookup'], new_docs: ['lookup'] }, mcpServers: { new_docs: { ...http, enabled: false } },
  }, origins)
  const oldOrigins = process.env.MCP_TRUSTED_ORIGINS
  process.env.MCP_TRUSTED_ORIGINS = origins[0]
  t.after(() => {
    if (oldOrigins === undefined) delete process.env.MCP_TRUSTED_ORIGINS
    else process.env.MCP_TRUSTED_ORIGINS = oldOrigins
  })
  saveConfig(config)
  assert.deepEqual(readConfig(), config)
  assert.match(readFileSync('.agent-settings.json', 'utf8'), /MCP_SECRET_DOCS/)
  assert.throws(() => parseConfig({ ...config, mcpServers: { new_docs: { ...http, url: 'http://127.0.0.1/mcp' } } }, origins), /trusted HTTPS/)
  assert.throws(() => parseConfig({ ...config, mcpServers: { new_docs: { ...http, headers: { authorization: 'synthetic-secret-value' } } } }, origins))
})

test('credential references are bound to the exact HTTP endpoint and STDIO policy includes all arguments', () => {
  const env = {
    MCP_SECRET_DOCS: 'synthetic-header',
    MCP_HTTP_HEADER_POLICY: JSON.stringify({ docs: { url: http.url, headers: http.headers } }),
  }
  assert.deepEqual(approvedHttpHeaders('docs', http, env), { authorization: 'synthetic-header' })
  assert.throws(() => approvedHttpHeaders('docs', { ...http, url: `${http.url}/other` }, env), /autorizadas/)
  const stdio: StdioServer = { name: 'Fixture', description: '', enabled: true, transport: 'stdio', command: process.execPath, args: ['fixture.mjs'], env: {} }
  const policy = { MCP_STDIO_POLICY: JSON.stringify({ fixture: { command: stdio.command, args: stdio.args, env: {} } }) }
  assert.deepEqual(approvedStdio('fixture', stdio, policy).args, stdio.args)
  assert.throws(() => approvedStdio('fixture', { ...stdio, args: ['other.mjs'] }, policy), /política/)
  assert.throws(() => approvedStdio('fixture', { ...stdio, cwd: '/tmp' }, policy), /política/)
})

test('HTTP uses real MCP discovery and calls; toggling enabled revokes the connection', async (t) => {
  let toolCalls = 0
  let ended = 0
  const listener = createServer(async (request, response) => {
    if (request.method === 'DELETE') {
      assert.equal(request.headers['mcp-session-id'], 'test-session')
      ended++
      return response.writeHead(204).end()
    }
    if (request.method !== 'POST') return response.writeHead(405).end()
    let body = ''
    for await (const chunk of request) body += chunk
    const rpc = JSON.parse(body)
    if (rpc.method === 'tools/call') toolCalls++
    const result = fixtureReply(rpc)
    if (!result) return response.writeHead(202).end()
    return response.writeHead(200, {
      'content-type': 'application/json',
      ...(rpc.method === 'initialize' ? { 'mcp-session-id': 'test-session' } : {}),
    }).end(JSON.stringify(result))
  })
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => { listener.closeAllConnections(); listener.close() })
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const manager = new McpManager(() => new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)))
  t.after(() => manager.close())
  const config = parseConfig({ ...defaultConfig(), mcpServers: { docs: http } }, origins)
  manager.configure(config)
  assert.equal(manager.status().docs.state, 'configured')
  assert.deepEqual(await manager.forAgent({ docs: ['lookup'] }), [])
  await manager.action('docs', 'test', manager.status().docs.revision)
  assert.equal(manager.status().docs.state, 'disconnected')
  assert.equal(ended, 1)
  await manager.action('docs', 'connect', manager.status().docs.revision)
  assert.equal(manager.status().docs.state, 'connected')
  assert.deepEqual(await manager.forAgent({}), [])
  const tools = await manager.forAgent({ docs: ['lookup'] })
  assert.equal(tools[0].name, 'lookup')
  assert.match(tools[0].modelName, /^docs_lookup_/)
  assert.equal(toolCalls, 0)
  await manager.call('docs', 'lookup', {})
  assert.equal(toolCalls, 1)
  manager.configure(parseConfig({ ...config, mcpServers: { docs: { ...http, enabled: false } } }, origins))
  assert.equal(manager.status().docs.state, 'disabled')
  await assert.rejects(manager.call('docs', 'lookup', {}), /no está disponible/)
  await manager.close()
  assert.equal(ended, 2)
})

test('STDIO starts a controlled child only on approval, shares a connection and terminates the process', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-ai-stdio-'))
  const script = join(root, 'fixture.mjs')
  writeFileSync(script, `
    import readline from 'node:readline'
    const reply = ${fixtureReply.toString()}
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const result = reply(JSON.parse(line))
      if (result) process.stdout.write(JSON.stringify(result) + '\\n')
    })
  `)
  const oldPolicy = process.env.MCP_STDIO_POLICY
  process.env.MCP_STDIO_POLICY = JSON.stringify({ fixture: { command: process.execPath, args: [script], env: {}, cwd: root } })
  const manager = new McpManager()
  t.after(async () => {
    await manager.close()
    if (oldPolicy === undefined) delete process.env.MCP_STDIO_POLICY
    else process.env.MCP_STDIO_POLICY = oldPolicy
    rmSync(root, { recursive: true, force: true })
  })
  const config = parseConfig({
    ...defaultConfig(), mcpServers: { fixture: {
      enabled: true, name: 'Fixture', description: '', transport: 'stdio', command: process.execPath, args: [script], env: {}, cwd: root,
    } },
  })
  manager.configure(config)
  const rev = manager.status().fixture.revision
  await assert.rejects(manager.action('fixture', 'connect', rev), /Confirma/)
  await assert.rejects(manager.action('fixture', 'connect', 'stale', true), /actualiza/)
  await Promise.all([manager.action('fixture', 'connect', rev, true), manager.action('fixture', 'connect', rev, true)])
  const output = JSON.parse(await manager.call('fixture', 'lookup', {}))
  const pid = Number(output[0].text)
  assert.ok(pid > 0 && pid !== process.pid)
  assert.equal(Number(JSON.parse(await manager.call('fixture', 'lookup', {}))[0].text), pid)
  await manager.action('fixture', 'disconnect')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(manager.status().fixture.state, 'disconnected')
})

test('disconnect cancels MCP initialization with a controlled HTTP transport', async t => {
  let received!: () => void
  const started = new Promise<void>(resolve => { received = resolve })
  const listener = createServer(() => received())
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => { listener.closeAllConnections(); listener.close() })
  const address = listener.address()
  assert.ok(address && typeof address !== 'string')
  const manager = new McpManager(() => new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)))
  t.after(() => manager.close())
  manager.configure(parseConfig({ ...defaultConfig(), mcpServers: { fixture: http } }, origins))
  const joining = assert.rejects(manager.action('fixture', 'connect', manager.status().fixture.revision), /cancelada/)
  await started
  assert.equal(manager.status().fixture.state, 'connecting')
  await manager.action('fixture', 'disconnect')
  await joining
  assert.equal(manager.status().fixture.state, 'disconnected')
})

test('the Strands agent exposes only the supplied MCP definitions for each turn', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'personal-ai-agent-mcp-'))
  const previous = process.cwd()
  process.chdir(root)
  t.after(() => { process.chdir(previous); rmSync(root, { recursive: true, force: true }) })
  const { createConversationAgent } = await import('../src/agent.ts')
  const model = {
    providerId: 'fixture', modelId: 'fixture-model', providerName: 'Fixture', providerKind: 'llamacpp' as const,
    modelDisplayName: 'Fixture model', parameters: {}, baseUrl: 'http://127.0.0.1:1/v1', externalAuthorized: false,
    apiKeyEnv: null, hasApiKey: false,
    capabilities: { status: 'unknown' as const, tools: 'unknown' as const, vision: 'unknown' as const, contextWindow: null },
  }
  const allowed = { serverId: 'fixture', name: 'lookup', modelName: 'fixture_lookup', description: 'Fixture lookup',
    inputSchema: { type: 'object', properties: {} } }
  const first = createConversationAgent([{ role: 'user', content: [{ text: 'First chat' }] }], [[allowed]], async () => 'fixture result', true, undefined, model)
  assert.ok(first.toolRegistry.get(allowed.modelName))
  assert.equal(first.toolRegistry.get('unassigned'), undefined)
  assert.equal(first.messages.length, 1)
  const isolated = createConversationAgent([], [], async () => 'unreachable', true, undefined, model)
  assert.equal(isolated.messages.length, 0)
  assert.equal(isolated.toolRegistry.get(allowed.modelName), undefined)
  const branch = createConversationAgent([], [[allowed]], async () => 'unreachable', false, undefined, model)
  assert.equal(branch.toolRegistry.get(allowed.modelName), undefined)
})
