// Arranque fail-closed del visor: sin autenticación inicializada no se abre el puerto.
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'

import { PORT, bindHost } from '../src/agent-config.ts'
import { loadAuthConfig } from '../src/auth/config.ts'
import { AuthService } from '../src/auth/service.ts'
import { createApp } from './app.ts'

if (existsSync('.env')) process.loadEnvFile('.env')

function initializeAuth() {
  try {
    const config = loadAuthConfig()
    const authService = AuthService.open(config)
    authService.assertSingleAdminReady()
    return { config, authService }
  } catch (error) {
    console.error(`Authentication startup failed; the server will not start. ${error instanceof Error ? error.message : ''}`.trim())
    process.exit(1)
  }
}

const { config, authService } = initializeAuth()

if (!config.cookieSecure) {
  console.warn('Warning: AUTH_COOKIE_SECURE=false is enabled for provisional HTTP LAN access; session cookies are not marked Secure.')
}

const host = bindHost()
if (config.cookieSecure && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.warn('Warning: Secure cookies require HTTPS. For provisional HTTP LAN access set AUTH_COOKIE_SECURE=false explicitly.')
}
let app: ReturnType<typeof createApp> | undefined
const server = createServer({ requestTimeout: 15_000 }, (req, res) => {
  if (!app) return res.writeHead(503, { 'retry-after': '1' }).end()
  app.listener(req, res)
})
server.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
    console.error(`El puerto ${PORT} ya está ocupado en ${host}. Cierra la instancia existente antes de iniciar otra.`)
  } else console.error(`No se pudo iniciar el servidor: ${error.message}`)
  authService.close()
  process.exitCode = 1
})
server.listen(PORT, host, () => {
  const catalogPath = process.env.MCP_CATALOG_ENABLED === 'false' ? undefined : `${config.dbPath}.mcp-catalog.sqlite3`
  const modelLibraryPath = process.env.HF_CATALOG_ENABLED === 'false' ? undefined : `${config.dbPath}.hf-catalog.sqlite3`
  app = createApp({ authService, catalogPath, modelLibraryPath })
  console.log(host === '127.0.0.1' ? `http://localhost:${PORT}` : `http://${host}:${PORT}`)
})

let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  server.close()
  await app?.close()
  server.closeAllConnections()
  authService.close()
}
process.on('SIGINT', () => { void stop() })
process.on('SIGTERM', () => { void stop() })
