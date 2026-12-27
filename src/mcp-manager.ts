import { createHash } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { realpathSync, statSync } from 'node:fs'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { configuredServers, mcpFetch, trustedOrigins, type AgentConfig } from './agent-config.ts'
import { approvedHttpHeaders, approvedStdio, resolveMcpSecrets, validateMcpUrl, type McpServer } from './mcp-config.ts'

const timeout = 8_000
const maxTools = 96
type Server = McpServer & { legacy?: true }
type Transport = Parameters<Client['connect']>[0]
export type DiscoveredTool = { name: string; description: string; inputSchema: Record<string, unknown> | null }
export type AgentMcpTool = DiscoveredTool & { serverId: string; modelName: string }
type Connection = {
  client: Client
  transport: Transport
  promise: Promise<void>
  abort: AbortController
  tools: DiscoveredTool[]
  state: 'connecting' | 'connected'
  calls: number
  secretValues: string[]
  idle?: ReturnType<typeof setTimeout>
}

function defaultTransport(id: string, server: Server): Transport {
  if (server.transport === 'http') {
    validateMcpUrl(server.url, trustedOrigins())
    return new StreamableHTTPClientTransport(new URL(server.url), {
      fetch: mcpFetch(server.url, fetch, approvedHttpHeaders(id, server)),
    })
  }
  const entry = approvedStdio(id, server)
  if (!isAbsolute(entry.command) || !statSync(realpathSync(entry.command)).isFile() ||
    (entry.cwd && !statSync(realpathSync(entry.cwd)).isDirectory())) {
    throw new Error('El ejecutable o directorio aprobado no está disponible.')
  }
  return new StdioClientTransport({
    command: entry.command, args: entry.args, cwd: entry.cwd,
    env: resolveMcpSecrets(entry.env), stderr: 'ignore',
  })
}

function revision(server: Server) {
  return createHash('sha256').update(JSON.stringify(server)).digest('hex').slice(0, 24)
}

function secretValues(server: Server) {
  const refs = server.transport === 'stdio' ? server.env : server.headers
  return Object.values(refs).flatMap(ref => process.env[ref] ? [process.env[ref]!] : [])
}

function redact(text: string, values: string[], serialized = false) {
  for (const value of values) {
    const token = serialized ? JSON.stringify(value).slice(1, -1) : value
    text = text.replaceAll(token, '[credencial oculta]')
  }
  return text
}

export class McpManager {
  private servers = new Map<string, Server>()
  private connections = new Map<string, Connection>()
  private closing = new Map<string, Promise<void>>()
  private errors = new Map<string, string>()
  private paused = new Set<string>()
  private closed = false
  private createTransport: typeof defaultTransport
  private idleMs: number

  constructor(createTransport = defaultTransport, idleMs = 5 * 60_000) {
    this.createTransport = createTransport
    this.idleMs = idleMs
  }

  configure(config: AgentConfig) {
    const next = configuredServers(config)
    for (const [id, previous] of this.servers) {
      const updated = next.get(id)
      if (updated && revision(updated) === revision(previous)) {
        next.set(id, previous)
        continue
      }
      void this.disconnect(id, false)
      this.errors.delete(id)
      this.paused.delete(id)
    }
    this.servers = next
  }

  status() {
    return Object.fromEntries([...this.servers].map(([id, server]) => {
      const connection = this.connections.get(id)
      const error = this.errors.get(id)
      return [id, {
        revision: revision(server),
        transport: server.transport,
        state: !server.enabled ? 'disabled' : connection?.state ?? (error ? 'error' : this.paused.has(id) ? 'disconnected' : 'configured'),
        error,
        tools: connection?.tools ?? [],
      }]
    }))
  }

  private armIdle(id: string, connection: Connection) {
    clearTimeout(connection.idle)
    if (connection.calls || this.connections.get(id) !== connection) return
    connection.idle = setTimeout(() => {
      if (!connection.calls) void this.disconnect(id, false)
    }, this.idleMs)
    connection.idle.unref()
  }

  private async discover(connection: Connection) {
    const result = await connection.client.listTools(undefined, {
      timeout, signal: connection.abort.signal, cacheMode: 'refresh',
    })
    const names = new Set<string>()
    let budget = 128_000
    connection.tools = result.tools.flatMap(tool => {
      if (names.size >= maxTools || !/^[A-Za-z0-9_.-]{1,64}$/.test(tool.name) || names.has(tool.name)) return []
      if (redact(tool.name, connection.secretValues) !== tool.name) return []
      names.add(tool.name)
      const serialized = JSON.stringify(tool.inputSchema)
      const size = serialized.length
      const inputSchema = size <= 8192 && size <= budget &&
        redact(serialized, connection.secretValues, true) === serialized ? tool.inputSchema : null
      if (inputSchema) budget -= size
      return [{
        name: tool.name,
        description: redact(tool.description ?? '', connection.secretValues).slice(0, 600),
        inputSchema,
      }]
    })
  }

  private async connect(id: string, server: Server) {
    if (this.closed || !server.enabled || this.servers.get(id) !== server) throw new Error('El servidor no está disponible.')
    const current = this.connections.get(id)
    if (current) return current.promise
    if (this.closing.has(id)) throw new Error('La conexión se está cerrando. Inténtalo de nuevo.')
    if (this.connections.size + this.closing.size >= 4) throw new Error('Se alcanzó el límite de conexiones MCP.')
    try {
      const transport = this.createTransport(id, server)
      const client = new Client({ name: 'Personal AI', version: '1.0' }, { listMaxPages: 8 })
      const abort = new AbortController()
      const connection: Connection = {
        client, transport, abort, tools: [], state: 'connecting', calls: 0, promise: Promise.resolve(), secretValues: secretValues(server),
      }
      this.connections.set(id, connection)
      client.onclose = () => {
        if (this.connections.get(id) !== connection || connection.state !== 'connected') return
        void this.disconnect(id, false)
        this.errors.set(id, 'El servidor MCP cerró la conexión.')
      }
      connection.promise = (async () => {
        const guard = setTimeout(() => { void this.disconnect(id, false) }, 2 * timeout)
        try {
          await client.connect(transport, { timeout, signal: abort.signal })
          await this.discover(connection)
          if (this.connections.get(id) !== connection) throw new Error()
          connection.state = 'connected'
          this.armIdle(id, connection)
        } finally { clearTimeout(guard) }
      })()
      await connection.promise
    } catch {
      // Never expose remote bodies, subprocess stderr, or credential values.
      const connection = this.connections.get(id)
      if (connection?.state === 'connecting') await this.disconnect(id, false)
      if (this.servers.get(id) === server && !this.paused.has(id) && !this.connections.has(id)) {
        this.errors.set(id, 'No se pudo iniciar o descubrir el servidor MCP. Revisa el endpoint, las credenciales y la política local.')
      }
      throw new Error(this.errors.get(id) ?? 'La conexión MCP fue cancelada.')
    }
  }

  async disconnect(id: string, explicit = true) {
    if (explicit) {
      this.paused.add(id)
      this.errors.delete(id)
    }
    const connection = this.connections.get(id)
    if (!connection) return this.closing.get(id)
    this.connections.delete(id)
    clearTimeout(connection.idle)
    connection.abort.abort()
    const closing = Promise.resolve().then(async () => {
      // Close the transport directly even when initialization did not finish.
      try {
        if (connection.transport instanceof StreamableHTTPClientTransport && connection.transport.sessionId) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              connection.transport.terminateSession(),
              new Promise<void>(resolve => { timer = setTimeout(resolve, 1_500) }),
            ])
          } catch { /* Some HTTP servers do not support remote session deletion. */ }
          finally { clearTimeout(timer) }
        }
        await connection.transport.close()
      }
      finally { await connection.client.close() }
    }).catch(() => {})
    this.closing.set(id, closing)
    await closing
    if (this.closing.get(id) === closing) this.closing.delete(id)
  }

  async action(id: string, action: string, expected?: string, confirmed = false) {
    const server = this.servers.get(id)
    if (!server) throw new Error('Servidor MCP no encontrado.')
    if (action === 'disconnect') return this.disconnect(id)
    if (!server.enabled || revision(server) !== expected) throw new Error('Habilita el servidor y actualiza su configuración antes de continuar.')
    if (action === 'discover') {
      const connection = this.connections.get(id)
      if (connection?.state !== 'connected') throw new Error('Conecta el servidor antes de descubrir herramientas.')
      connection.calls++
      try { await this.discover(connection) }
      catch { throw new Error('No se pudieron actualizar las herramientas MCP.') }
      finally { connection.calls--; this.armIdle(id, connection) }
      return
    }
    if (!['connect', 'test', 'reconnect'].includes(action)) throw new Error('Acción MCP no válida.')
    if (server.transport === 'stdio' && !confirmed) throw new Error('Confirma la ejecución de la configuración STDIO guardada.')
    if (server.transport === 'stdio') approvedStdio(id, server)
    this.paused.delete(id)
    if (action === 'reconnect') {
      await this.disconnect(id, false)
      if (this.paused.has(id)) throw new Error('La conexión MCP fue cancelada.')
    }
    const existing = this.connections.has(id)
    this.errors.delete(id)
    await this.connect(id, server)
    if (action === 'test' && !existing) await this.disconnect(id)
  }

  async forAgent(assignments: AgentConfig['tools']): Promise<AgentMcpTool[]> {
    const results = await Promise.all(Object.entries(assignments).map(async ([id, allowed]) => {
      const server = this.servers.get(id)
      if (!server?.enabled) return []
      if (server.legacy && !this.paused.has(id) && !this.errors.has(id)) {
        try { await this.connect(id, server) } catch { return [] }
      }
      const connection = this.connections.get(id)
      if (connection?.state !== 'connected') return []
      return connection.tools.filter(tool => tool.inputSchema && allowed.includes(tool.name)).map(tool => ({
        ...tool, serverId: id, modelName: server.legacy ? tool.name : `${id}_${tool.name}`.replaceAll('.', '_').slice(0, 46) +
          '_' + createHash('sha256').update(`${id}/${tool.name}`).digest('hex').slice(0, 12),
      }))
    }))
    return results.flat()
  }

  async call(id: string, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const connection = this.connections.get(id)
    if (connection?.state !== 'connected' || !connection.tools.some(tool => tool.name === name)) {
      throw new Error('La herramienta MCP no está disponible.')
    }
    if (connection.calls >= 2) throw new Error('El servidor MCP está ocupado.')
    if (JSON.stringify(args).length > 32_000) throw new Error('Los argumentos de la herramienta son demasiado grandes.')
    connection.calls++
    try {
      const cancel = signal ? AbortSignal.any([signal, connection.abort.signal]) : connection.abort.signal
      const result = await connection.client.callTool({ name, arguments: args }, { timeout: 25_000, signal: cancel })
      if (result.isError) throw new Error()
      const content = redact(JSON.stringify(result.structuredContent ?? result.content ?? result), connection.secretValues, true)
      return content.length > 32_000 ? `${content.slice(0, 32_000)}\n[Resultado MCP truncado]` : content
    } catch { throw new Error('La herramienta MCP falló o agotó el tiempo de espera.') }
    finally { connection.calls--; this.armIdle(id, connection) }
  }

  async close() {
    this.closed = true
    await Promise.all([...this.connections.keys()].map(id => this.disconnect(id, false)))
    await Promise.all(this.closing.values())
  }
}
