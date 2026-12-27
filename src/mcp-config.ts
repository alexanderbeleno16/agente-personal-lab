import { isAbsolute } from 'node:path'
import { z } from 'zod'

export const integrationId = z.string().regex(/^[a-z][a-z0-9_]{0,23}$/)
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,79}$/)
const secret = z.string().regex(/^MCP_SECRET_[A-Z0-9_]{1,64}$/)
const headerName = z.string().regex(/^(authorization|x-[a-z0-9-]{1,60})$/)
const stdioConfig = {
  command: z.string().min(1).max(512),
  args: z.array(z.string().max(1024).regex(/^[^\x00\r\n]*$/)).max(32),
  env: z.record(envName, secret),
  cwd: z.string().max(512).refine(isAbsolute).optional(),
}
const shared = {
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400),
  enabled: z.boolean(),
  source: z.string().max(200).regex(/^[\w.-]+(?:\/[\w./-]+)?$/).optional(),
  sourceVersion: z.string().min(1).max(128).optional(),
}
export const serverSchema = z.discriminatedUnion('transport', [
  z.strictObject({ ...shared, transport: z.literal('http'), url: z.string().max(512), headers: z.record(headerName, secret) }),
  z.strictObject({ ...shared, transport: z.literal('stdio'), ...stdioConfig }),
])
const policySchema = z.strictObject(stdioConfig)
export type McpServer = z.infer<typeof serverSchema>
export type StdioServer = Extract<McpServer, { transport: 'stdio' }>

export function validateMcpUrl(raw: string, origins?: string[]) {
  const url = URL.parse(raw)
  if (!url || !raw.startsWith('https://') || /[?#\s\\]/.test(raw) || url.username || url.password || (origins && !origins.includes(url.origin))) {
    throw new Error('MCP URLs must use an explicitly trusted HTTPS origin, without userinfo, query or fragment')
  }
  return url.href
}

export function validateServer(server: McpServer, origins: string[]) {
  if (server.transport === 'http') {
    server.url = validateMcpUrl(server.url, server.enabled ? origins : undefined)
    if (Object.keys(server.headers).length > 12) throw new Error('Too many MCP headers')
  } else if (Object.keys(server.env).length > 12 || /[\x00\r\n]/.test(server.command + (server.cwd ?? ''))) {
    throw new Error('Invalid MCP process configuration')
  }
}

const sorted = (value: Record<string, string>) => JSON.stringify(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))

export function approvedStdio(id: string, server: StdioServer, env = process.env) {
  try {
    const policy = z.record(integrationId, policySchema).parse(JSON.parse(env.MCP_STDIO_POLICY ?? '{}'))
    const entry = Object.hasOwn(policy, id) ? policy[id] : undefined
    if (entry && isAbsolute(entry.command) && entry.command === server.command && entry.cwd === server.cwd &&
      JSON.stringify(entry.args) === JSON.stringify(server.args) && sorted(entry.env) === sorted(server.env)) return entry
  } catch { /* Fail closed without exposing the host policy. */ }
  throw new Error('El comando y su configuración no coinciden con la política STDIO del anfitrión.')
}

export function resolveMcpSecrets(refs: Record<string, string>, env = process.env) {
  return Object.fromEntries(Object.entries(refs).map(([key, ref]) => {
    const value = env[ref]
    if (!secret.safeParse(ref).success || !value || /[\x00\r\n]/.test(value)) {
      throw new Error('Falta una credencial MCP válida en el anfitrión.')
    }
    return [key, value]
  }))
}

export function approvedHttpHeaders(id: string, server: Extract<McpServer, { transport: 'http' }>, env = process.env) {
  if (!Object.keys(server.headers).length) return {}
  try {
    const policy = z.record(integrationId, z.strictObject({ url: z.string(), headers: z.record(headerName, secret) }))
      .parse(JSON.parse(env.MCP_HTTP_HEADER_POLICY ?? '{}'))
    const entry = Object.hasOwn(policy, id) ? policy[id] : undefined
    if (!entry || URL.parse(entry.url)?.href !== server.url || sorted(entry.headers) !== sorted(server.headers)) throw new Error()
  } catch {
    throw new Error('Las cabeceras no están autorizadas para esta URL e identificador en el anfitrión.')
  }
  return resolveMcpSecrets(server.headers, env)
}
