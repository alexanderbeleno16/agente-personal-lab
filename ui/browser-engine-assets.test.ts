import assert from 'node:assert/strict'
import test from 'node:test'
import { BROWSER_ENGINE_ASSET_PATHS, loadBrowserEngineAssets } from './browser-engine-assets.ts'

test('browser runtime serves only the four self-hosted assets with correct MIME types', () => {
  const assets = loadBrowserEngineAssets()
  assert.deepEqual([...assets.keys()], [
    '/assets/js/browser-engine.js', '/assets/js/browser-engine-worker.js',
    '/assets/js/browser-engine-wllama-2.3.7.js', '/assets/js/browser-engine-wllama-2.3.7.wasm',
  ])
  assert.deepEqual(BROWSER_ENGINE_ASSET_PATHS, [...assets.keys()])
  assert.equal(assets.has('/assets/js/../../package.json'), false)
  for (const [path, asset] of assets) {
    assert.equal(asset.path, path)
    assert.equal(asset.contentType, path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8')
    assert.match(asset.etag, /^"[\w-]+"$/u)
    assert.equal(asset.cacheControl, 'private, no-cache')
    assert.ok(asset.content.length > 0)
  }
  const wasm = assets.get('/assets/js/browser-engine-wllama-2.3.7.wasm')!.content
  assert.equal(wasm.subarray(0, 8).toString('hex'), '0061736d01000000')
  assert.equal(WebAssembly.validate(Uint8Array.from(wasm)), true)
})
