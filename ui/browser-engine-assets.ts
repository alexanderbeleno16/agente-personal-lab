import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { StaticAsset } from './static-assets.ts'

const require = createRequire(import.meta.url)
const JS = 'text/javascript; charset=utf-8'
const VERSION = '2.3.7'
const DEFINITIONS = [
  ['/assets/js/browser-engine.js', new URL('./assets/js/browser-engine.js', import.meta.url), JS],
  ['/assets/js/browser-engine-worker.js', new URL('./assets/js/browser-engine-worker.js', import.meta.url), JS],
  [`/assets/js/browser-engine-wllama-${VERSION}.js`, '@wllama/wllama/esm/index.js', JS],
  [`/assets/js/browser-engine-wllama-${VERSION}.wasm`, '@wllama/wllama/esm/single-thread/wllama.wasm', 'application/wasm'],
] as const

export const BROWSER_ENGINE_ASSET_PATHS = Object.freeze(DEFINITIONS.map(([path]) => path))

export function loadBrowserEngineAssets(): Map<string, StaticAsset> {
  const pkg = require('@wllama/wllama/package.json') as { version: string }
  if (pkg.version !== VERSION) throw new Error(`Expected @wllama/wllama ${VERSION}, got ${pkg.version}`)
  return new Map(DEFINITIONS.map(([path, source, contentType]) => {
    const content = readFileSync(typeof source === 'string' ? require.resolve(source) : source)
    const digest = createHash('sha256').update(content).digest('base64url').slice(0, 22)
    return [path, { path, contentType, content, etag: `"${digest}"`, cacheControl: 'private, no-cache' }]
  }))
}
