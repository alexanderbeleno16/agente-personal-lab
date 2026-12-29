# Browser-local inference (T4 / S6–S7)

## Engine and deployment

| Engine | Model format | Browser execution | Why / limits |
| --- | --- | --- | --- |
| WebLLM | MLC-compiled models | WebGPU | GPU acceleration on supported devices, but no GGUF and WebGPU support/limits vary. |
| Transformers.js | ONNX | WASM CPU or WebGPU, depending on setup | More formats/tasks than this chat slice needs; cannot use the catalog's GGUF artifacts. |
| `@wllama/wllama@2.3.7` | GGUF / llama.cpp | WASM SIMD and exception handling, CPU single-thread | Reuses public catalog GGUF files; no WebGPU or cross-origin isolation required. Pin includes prebuilt ESM and WASM. Start with small instruct/chat Q4 models; storage fit is not a guarantee of RAM fit, speed, architecture or chat-template compatibility. |

Open on trusted HTTPS (including a trusted certificate on the phone) or loopback HTTP (`localhost`, `*.localhost`, `127.0.0.1`, `[::1]`). `http://<LAN-IP>` is refused; localhost on the phone is not the host computer. No deployment or global header changes here. The browser feature needs the following **additions to the existing policies only on its participating document/worker responses**:

- Document: permit same-origin module scripts and workers, and `connect-src https://huggingface.co https://cdn-lfs.huggingface.co https://cdn-lfs-us-1.huggingface.co https://cdn-lfs-eu-1.huggingface.co https://cdn-lfs.hf.co https://cdn-lfs-us-1.hf.co https://cdn-lfs-eu-1.hf.co https://cas-bridge.xethub.hf.co https://us.aws.cdn.hf.co` in addition to existing destinations. No remote scripts. Keep redirects within those origins.
- `/assets/js/browser-engine-worker.js` response: `script-src 'self' 'wasm-unsafe-eval'`; `worker-src 'self' blob:` for wllama's nested blob module worker; `connect-src 'self'` for WASM. Blob workers inherit their creator's policy. Update the effective route-level policy rather than appending a second, looser CSP header. No `'unsafe-eval'`, COOP/COEP, public asset proxy, or change to global CSP is required by design. Test the scoped policy in the deployment browser before release.

## Server integration

Import `BROWSER_ENGINE_ASSET_PATHS` and `loadBrowserEngineAssets()` from `ui/browser-engine-assets.ts`. Merge the returned `Map<string, StaticAsset>` into the existing authenticated static serving flow, including conditional ETags. Entries are fixed paths, not request-derived filesystem names:

- `/assets/js/browser-engine.js`
- `/assets/js/browser-engine-worker.js`
- `/assets/js/browser-engine-wllama-2.3.7.js`
- `/assets/js/browser-engine-wllama-2.3.7.wasm`

The package install must be present server-side; weights are never server assets. Do not use JS MIME for WASM.

## Client integration

Import `browserEngine`, `probeBrowserEngine()` and `browserModelSource(detail, filePage, file)` from `/assets/js/browser-engine.js`. Use `browserModelSource` with catalog model detail and pinned file-page responses; pass a file entry from that page. It returns an immutable `{ id, url, repoId, revision, path, bytes }` descriptor. `id` is the canonical pinned download URL; use it as an opaque key. Pass the descriptor to `download`; it is revalidated. Raw URLs, gated/private/unconfirmed models, multi-shard GGUF, non-weight files, unknown sizes and single files of 2 GiB or above are unsupported.

- `await probeBrowserEngine()` → `{ available, reason, backend: 'wasm-cpu', threads: 1, quota, usage, availableBytes, persisted, canRequestPersistence }`. `reason` is `null` or a stable failure code. Quota values are origin-wide estimates, not a memory measurement. Requires Web Locks, writable OPFS streams and modern cancellation APIs. This probe does not prove that CSP or RAM will permit a particular model to load.
- `await browserEngine.requestPersistence()` → boolean; call from a user action. Denial keeps best-effort storage rather than blocking use.
- `await browserEngine.download(source, { signal, onProgress } = {})` → descriptor. `onProgress({ loaded, total })` reports streamed bytes written. Repeat of a valid cached download does not fetch again. Exact byte count and the GGUF signature are checked; no digest, background transfer, or resume in this slice. Explicitly cancelled/failed transfers are discarded; interrupted tabs can leave unlisted data that a retry replaces.
- `await browserEngine.list()` → downloaded descriptors (not partials); `await browserEngine.remove(id)` → boolean; unload before removing the active model. This is origin/profile-local OPFS and does not modify chat history or settings.
- `await browserEngine.load(id)` → descriptor; `browserEngine.loadedModel` → descriptor or `null`; `browserEngine.unload()` → terminates inference and frees the worker, returning `void`. Only one runtime per origin across cooperating tabs. Loading another model first releases the previous one; failure never selects another provider. Loads are local-only; download explicitly first.
- `await browserEngine.chat(messages, { signal, maxTokens = 256, onDelta } = {})` → generated string. The token limit must be 1–2048; history and output share a 2048-token context. Send complete `{ role: 'system' | 'user' | 'assistant', content: string }[]` history. `onDelta(string)` receives text increments; chat is text-only and sends no prompts or weights off-device. Chat abort rejects and unloads the worker; reload before sending again. `unload()` aborts active inference too. Concurrent load/chat calls reject; use the same singleton for browser chat and settings. Surface errors; never silently fall back. Session history/UI and API-provider selection remain separate integration work.

Capability failures have `error.code` equal to the probe reason. Other engine codes include `invalid-source`, `invalid-download`, `quota`, `storage-cleanup-failed`, `runtime-in-use`, `not-downloaded`, `model-loaded`, `model-not-loaded`, `busy`, `invalid-chat`, `load-failed`, `chat-failed`, `worker-error` and `worker-timeout`. Abort normally rejects with `AbortError` (or the caller's signal reason); browser storage/network exceptions may also propagate. A worker error or timeout unloads it. Browser storage and inference are separate: unload does not delete the file.
