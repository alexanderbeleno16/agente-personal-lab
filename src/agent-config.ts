import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

export const PORT = 4321
export const MAX_BODY = 64 * 1024
const FILE = '.agent-settings.json'
const name = z.string().regex(/^[a-z][a-z0-9_]{0,23}$/)
const toolName = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/)
const prompt = z.string().trim().min(1).max(8000)
const assignments = z.record(name, z.array(toolName).min(1).max(32))
const schema = z.strictObject({
  prompt,
  endpoints: z.record(name, z.string().max(512)),
  tools: assignments,
  subagents: z.array(z.strictObject({ name, description: z.string().trim().min(1).max(500), prompt, tools: assignments })).max(8),
})
export type AgentConfig = z.infer<typeof schema>
export const defaultConfig = (): AgentConfig => ({
  prompt: 'You are a helpful personal assistant. Answer clearly in the user’s language.',
  endpoints: {}, tools: {}, subagents: [],
})

export const trustedOrigins = () => (process.env.MCP_TRUSTED_ORIGINS ?? '').split(',').map((origin) => origin.trim()).filter(Boolean)

export function parseConfig(value: unknown, origins = trustedOrigins()): AgentConfig {
  const result = schema.safeParse(value)
  if (!result.success) throw new Error('Invalid settings shape, name or length')
  const config = result.data
  const endpoints = Object.entries(config.endpoints)
  if (endpoints.length > 8) throw new Error('At most eight MCP endpoints are supported')
  for (const [id, raw] of endpoints) {
    const url = URL.parse(raw)
    if (!url || !raw.startsWith('https://') || /[?#\s\\]/.test(raw) || url.username || url.password || !origins.includes(url.origin)) {
      throw new Error('MCP URLs must use an explicitly trusted HTTPS origin, without userinfo, query or fragment')
    }
    config.endpoints[id] = url.href
  }
  const names = new Set(config.subagents.map((agent) => agent.name))
  if (names.size !== config.subagents.length) throw new Error('Subagent names must be unique')
  for (const target of [config, ...config.subagents]) {
    const used = new Set(target === config ? names : [])
    for (const [id, tools] of Object.entries(target.tools)) {
      if (!Object.hasOwn(config.endpoints, id)) throw new Error('Tool assignment references an unknown endpoint')
      for (const tool of tools) {
        if (used.has(tool)) throw new Error('Tool names must be unique within each agent, including subagent names')
        used.add(tool)
      }
    }
  }
  return config
}

export function readConfig(): AgentConfig {
  try { return parseConfig(JSON.parse(readFileSync(FILE, 'utf8'))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultConfig()
    throw error
  }
}

export function saveConfig(config: AgentConfig) {
  const content = JSON.stringify(config, null, 2) + '\n'
  if (Buffer.byteLength(content) > MAX_BODY) throw new Error('Settings are too large')
  const temporary = `${FILE}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' })
    renameSync(temporary, FILE)
  } finally { rmSync(temporary, { force: true }) }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])
const LOOPBACK_BINDS = new Set(['localhost', '127.0.0.1', '::1'])

export const bindHost = () => process.env.HOST?.trim() || '127.0.0.1'

const extraAllowedHosts = () =>
  (process.env.ALLOWED_HOSTS ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)

function isPrivateIPv4(hostname: string) {
  const parts = hostname.split('.')
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return false
  const [a, b, c, d] = parts.map(Number)
  if ([a, b, c, d].some((n) => n > 255)) return false
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
}

function hostAllowed(host: string | undefined) {
  if (!host) return false
  const normalized = host.toLowerCase()
  const match = /^([^:/]+):(\d+)$/.exec(normalized)
  if (!match || Number(match[2]) !== PORT) return false
  const hostname = match[1]
  if (LOOPBACK_HOSTS.has(hostname)) return true
  if (LOOPBACK_BINDS.has(bindHost().toLowerCase())) return false
  return isPrivateIPv4(hostname) || extraAllowedHosts().includes(normalized)
}

export function requestAllowed(host: string | undefined, origin: string | undefined, method: string | undefined) {
  if (!hostAllowed(host)) return false
  return method === 'GET' || (method === 'POST' && origin?.toLowerCase() === `http://${host!.toLowerCase()}`)
}

export function mcpFetch(endpoint: string, send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== endpoint) throw new Error('Unexpected MCP destination')
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    for (const header of ['authorization', 'proxy-authorization', 'cookie']) headers.delete(header)
    return send(input, { ...init, headers, credentials: 'omit', redirect: 'error' })
  }
}
