import { Wllama } from './browser-engine-wllama-2.3.7.js'

// wllama 2.3.7 resolves WASM against document.baseURI even for absolute URLs.
// Supply only that property, in this disposable worker (never on the page).
globalThis.document ??= { baseURI: import.meta.url }

let runtime
self.onmessage = async ({ data: { id, type, file, messages, maxTokens } }) => {
  try {
    if (type === 'load') {
      const wasm = new URL('./browser-engine-wllama-2.3.7.wasm', import.meta.url)
      runtime = new Wllama({ 'single-thread/wllama.wasm': wasm.href }, { suppressNativeLog: true })
      await runtime.loadModel([file], { n_threads: 1, n_ctx: 2048, n_batch: 128 })
    } else if (type === 'chat') {
      const decoder = new TextDecoder()
      function delta(text) { if (text) self.postMessage({ id, type: 'delta', text }) }
      await runtime.createChatCompletion(messages, {
        nPredict: maxTokens,
        onNewToken(_token, bytes) { delta(decoder.decode(bytes, { stream: true })) },
      })
      delta(decoder.decode())
    } else {
      throw new Error('Unknown browser engine request')
    }
    self.postMessage({ id, type: 'done' })
  } catch (error) {
    self.postMessage({ id, type: 'error', message: error instanceof Error ? error.message : String(error) })
  }
}
