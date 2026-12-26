// Renderizado escapado de la pantalla de login a partir de la plantilla estática.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export type LoginPageParams = {
  username?: string
  error?: string
  next: string
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
}

const LOGIN_TEMPLATE = readFileSync(new URL('../../ui/login.html', import.meta.url), 'utf8')

function inlineHash(tag: 'style' | 'script') {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(LOGIN_TEMPLATE)
  if (!match) throw new Error(`Login template is missing its inline ${tag}`)
  const digest = createHash('sha256').update(match[1]).digest('base64')
  return `'sha256-${digest}'`
}

// La plantilla de login no se modifica: se autoriza su CSS/JS inline por hash exacto, sin unsafe-inline.
export const LOGIN_PAGE_CSP = [
  "default-src 'none'",
  `style-src ${inlineHash('style')}`,
  `script-src ${inlineHash('script')}`,
  "img-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

export function renderLoginPage(params: LoginPageParams) {
  return LOGIN_TEMPLATE
    .replaceAll('{{ERROR_ATTR}}', params.error ? '' : ' hidden')
    .replaceAll('{{ERROR}}', escapeHtml(params.error ?? ''))
    .replaceAll('{{USERNAME}}', escapeHtml(params.username ?? ''))
    .replaceAll('{{NEXT}}', escapeHtml(params.next))
}
