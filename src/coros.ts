// Fontanería de OAuth: el MCP de COROS pide login con tu cuenta. No es Strands.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

import type {
  OAuthClientMetadata,
  OAuthClientProvider,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client'

export const COROS_MCP_URL = 'https://mcp.coros.com/mcp'
const FICHERO = '.coros-auth.json'

interface Guardado {
  cliente?: StoredOAuthClientInformation
  tokens?: StoredOAuthTokens
  verifier?: string
}

export class CorosAuth implements OAuthClientProvider {
  private datos: Guardado = existsSync(FICHERO) ? JSON.parse(readFileSync(FICHERO, 'utf8')) : {}
  onRedirect?: (url: URL) => void

  private guardar() {
    writeFileSync(FICHERO, JSON.stringify(this.datos, null, 2))
  }

  get redirectUrl() {
    return 'http://localhost:4321/callback'
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'strands-desde-cero',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'openid mcp.tools offline_access',
    }
  }

  clientInformation() { return this.datos.cliente }
  saveClientInformation(info: StoredOAuthClientInformation) { this.datos.cliente = info; this.guardar() }
  tokens() { return this.datos.tokens }
  saveTokens(tokens: StoredOAuthTokens) { this.datos.tokens = tokens; this.guardar() }
  saveCodeVerifier(verifier: string) { this.datos.verifier = verifier; this.guardar() }
  codeVerifier() { return this.datos.verifier ?? '' }

  redirectToAuthorization(url: URL) {
    if (!this.onRedirect) throw new Error('No hay sesión de COROS')
    this.onRedirect(url)
  }

  // mcp.coros.com reenvía a un servidor regional (p. ej. mcpeu.coros.com): lo aceptamos
  async validateResourceURL(serverUrl: string | URL, resource?: string) {
    const destino = new URL(resource ?? serverUrl)
    if (destino.hostname.endsWith('.coros.com')) return destino
    throw new Error(`Recurso inesperado: ${resource}`)
  }
}
