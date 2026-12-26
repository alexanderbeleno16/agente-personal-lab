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

const app = createApp({ authService })
const host = bindHost()
if (config.cookieSecure && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.warn('Warning: Secure cookies require HTTPS. For provisional HTTP LAN access set AUTH_COOKIE_SECURE=false explicitly.')
}
createServer({ requestTimeout: 15_000 }, app.listener).listen(PORT, host, () => {
  console.log(host === '127.0.0.1' ? `http://localhost:${PORT}` : `http://${host}:${PORT}`)
})

process.on('exit', () => {
  app.close()
  try { authService.close() } catch { /* la base ya podría estar cerrada */ }
})
process.on('SIGINT', () => process.exit())
process.on('SIGTERM', () => process.exit())
