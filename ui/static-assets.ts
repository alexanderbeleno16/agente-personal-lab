// Lista blanca de recursos estáticos de la nueva shell. Evita traversal y deja
// explícito qué ficheros pueden servirse tras autenticar la sesión.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { BROWSER_ENGINE_ASSET_PATHS, loadBrowserEngineAssets } from './browser-engine-assets.ts'

type AssetDefinition = { path: string; contentType: string }

const DEFINITIONS: readonly AssetDefinition[] = [
  { path: '/assets/css/base.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/chat.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/components.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/layout.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/settings.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/mcp-library.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/model-library.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/css/tokens.css', contentType: 'text/css; charset=utf-8' },
  { path: '/assets/img/brand/favicon.svg', contentType: 'image/svg+xml' },
  { path: '/assets/js/core/api.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/core/dom.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/core/sse.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/core/store.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/chat/activity.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/chat/chat.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/chat/history.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/chat/message.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/chat/stream.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/composer/composer.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/composer/model-picker.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/shell/header.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/features/shell/sidebar.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/main.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/settings.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/mcp-editor.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/mcp-library.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/models.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/model-library.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/model-library-detail.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/model-management.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/gguf-role.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/browser-chat.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/browser-management.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/clipboard.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/focus.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/icons.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/markdown.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/scroll.js', contentType: 'text/javascript; charset=utf-8' },
  { path: '/assets/js/ui/toast.js', contentType: 'text/javascript; charset=utf-8' },
]

export type StaticAsset = {
  path: string
  contentType: string
  content: Buffer
  etag: string
  cacheControl: string
}

const ASSET_ROOT = new URL('./assets/', import.meta.url)
const BROWSER_LOCAL_PATHS = BROWSER_ENGINE_ASSET_PATHS.filter(path => !path.includes('/browser-engine-wllama-'))

// Inventory of the source-controlled shell files; pinned dependency assets are separately declared.
export const ASSET_PATHS = Object.freeze([...DEFINITIONS.map(({ path }) => path), ...BROWSER_LOCAL_PATHS])

export function loadStaticAssets(assetRoot: URL = ASSET_ROOT): Map<string, StaticAsset> {
  const assets = new Map<string, StaticAsset>()
  for (const definition of DEFINITIONS) {
    const relative = definition.path.slice('/assets/'.length)
    const content = readFileSync(new URL(relative, assetRoot))
    const digest = createHash('sha256').update(content).digest('base64url').slice(0, 22)
    assets.set(definition.path, {
      ...definition,
      content,
      etag: `"${digest}"`,
      // Privado por sesión y revalidado siempre contra el ETag: nunca mezcla versiones sin caché compartida.
      cacheControl: 'private, no-cache',
    })
  }
  if (assetRoot === ASSET_ROOT) {
    for (const [path, asset] of loadBrowserEngineAssets()) assets.set(path, asset)
  }
  return assets
}

export function etagMatches(header: string | string[] | undefined, etag: string) {
  if (!header) return false
  const value = Array.isArray(header) ? header.join(',') : header
  return value.split(',').some((candidate) => candidate.trim() === etag || candidate.trim() === '*')
}
