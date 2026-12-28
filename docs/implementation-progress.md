# Implementation progress: configurable models and providers

This document tracks the incremental delivery of configurable inference for Personal AI.
Each phase is implemented and verified before moving to the next one. Items that are only
prepared or documented are marked as pending; they are not presented as working features.

## Phase 1 — Persistent configuration and migration

Status: complete

- [x] Versioned migration 3 in the shared authentication/history SQLite database.
- [x] Providers table, per-provider models and default selection preferences.
- [x] Import legacy `LOCAL_LLM_MODEL`, `LOCAL_LLM_TEMPERATURE` and `LOCAL_LLM_MAX_TOKENS`
      values once, without overwriting user changes on later starts.
- [x] Provider/model validation, CRUD and secret-reference handling.
- [x] Verify migration from an existing version 2 database and idempotent restarts.

## Phase 2 — Provider adapters and network security

Status: complete

- [x] Adapter contract for llama.cpp, OpenAI-compatible and Ollama.
- [x] llama.cpp discovery through `/v1/models`, `/props` and `/health`.
- [x] Ollama native discovery through `/api/tags`, `/api/show` and `/api/version`;
      inference through its OpenAI-compatible `/v1/chat/completions` endpoint.
- [x] SSRF validation with explicit loopback/private-network support and
      fail-closed handling of link-local/metadata targets.
- [x] Explicit authorization required for public external destinations; redirects and
      credentials in URLs are refused.
- [x] Connection test and model discovery with bounded timeouts and concurrency.

## Phase 3 — Inference integration and history metadata

Status: complete

- [x] Provider-driven model factory in the agent runner (no hardcoded model instance).
- [x] Per-conversation model selection without losing history.
- [x] Persist actual provider, model, parameters, usage, context size and completion reason
      for every response; never invent unknown values.
- [x] Retain historical response metadata after provider/model deletion.
- [x] Never switch providers silently; unavailable selections fail explicitly.
- [x] Capability gating for tool use and context limits; secrets stay out of browser
      responses, logs, streamed events and stored history.

## Phase 4 — Administration and chat interface

Status: complete

- [x] Models/providers view with connection test, discovery, manual model IDs, enable/
      disable, default selection and deletion.
- [x] Compact add/edit dialogs for providers and model parameters/capabilities.
- [x] Searchable model picker in the chat composer.
- [x] Per-response metadata display.
- [x] Honest pending status for browser WebGPU/WASM and Hugging Face inference.

## Phase 5 — Tests and documentation

Status: complete

- [x] Backend/store tests using local fixture servers for all three provider kinds.
- [x] SSRF, secret reference, migration and historical metadata tests.
- [x] HTTP authorization tests for user and administrator routes.
- [x] Frontend state and static asset contract tests.
- [x] README, architecture notes and roadmap updates.

## Phase 6 — Verification and device checks

Status: implementation verified locally; browser/device checks pending

- [x] Full `node --test ui/*.test.ts`.
- [x] Strict production TypeScript check.
- [ ] Chromium responsive checks at 390, 768 and 1440 px.
- [x] Document pending Moto G54/Termux and real llama.cpp/Ollama checks.

### Verification evidence

Run from the repository root with Node 24:

```bash
TMPDIR=/tmp/opencode node --test ui/*.test.ts
# 70 tests, 69 pass, 0 fail, 1 skipped (occupied port 4321)

node node_modules/typescript/bin/tsc --ignoreConfig --noEmit --strict \
  --target ES2022 --module NodeNext --moduleResolution NodeNext \
  --allowImportingTsExtensions --erasableSyntaxOnly --types node --skipLibCheck \
  src/*.ts src/auth/*.ts ui/app.ts ui/server.ts ui/static-assets.ts \
  ui/chat-runtime.ts ui/chat-provider.ts ui/runner.ts
# exit code 0

git diff --check
# no output
```

The skipped test is the existing occupied-port startup check because another `node
ui/server.ts` process was listening on port 4321 during verification. It is not a failure of
the provider work.

Responsive checks at 390, 768 and 1440 px were **not** completed: this environment has no
Chromium/Playwright executable, and the in-app browser cannot emulate those viewport
widths. No screenshot or responsive pass is claimed for this stage. Real `llama-server`
and Ollama inference, and Moto G54/Termux behavior, were likewise not executed here.

## Future preparation (not implemented in this stage)

- Browser WebGPU/WASM inference runs client-side in a later phase; it must not proxy
  browser requests through the server or receive API keys.
- Hugging Face model download/execution requires separate storage quotas, download
  integrity, license metadata and explicit user consent; no model is downloaded now.
- Context compaction, token-budget policy and full storage management remain pending.
- Per-agent model choices can build on the provider/model identifiers stored here; the
  current stage stores a conversation-level selection and the default pair.

## Hugging Face library — Phase 1: Hub API

Complete. `src/hugging-face-catalog.ts` uses the public REST API through native `fetch`.
The official JS client was used as a contract reference; REST gives the app explicit
control of cursor validation, timeouts, response size, ETags and rate-limit recovery
without adding a Termux dependency. Hub sorting, tags, author, pipeline and parameter
count filters are remote. An engine filter is a format hint.

- `node --test ui/model-library.test.ts`: 3 passed. Focused strict TypeScript check passed.
- Live anonymous probes returned HTTP 200 for filtered GGUF, ONNX and MLC lists, author
  and parameter filters, model metadata at `HEAD`, and a paginated file tree. The Hub
  provided `Link` cursors and an `api` rate-limit bucket. No artifacts were downloaded.
- Pending error: none. Next: persist and revalidate bounded pages.

## Hugging Face library — Phase 2: Cache and HTTP

Complete. `src/model-library.ts` owns an independent bounded SQLite cache. The
default TTL is 60 minutes. Stale pages return immediately and revalidate in the
background; the scheduler revisits recently opened first pages. Manual refresh
uses POST, and identical concurrent requests share one upstream operation.
The HTTP adapter (`ui/app.ts`, `ui/server.ts`, `src/auth/http.ts`) requires an
administrator and does not pass request cookies, auth headers or chat data to the Hub.

- Catalog tests: 5 passed (persistence, conditional/manual/scheduled refresh, offline
  fallback, deduplication, cancellation and eviction). Focused HTTP/auth tests:
  6 passed. Strict production TypeScript check passed.
- Pending error: none. Next: wire Explorar into the existing Models view.

## Hugging Face library — Phase 3: Browse interface

Complete. Models now has three tabs: Mis modelos, Proveedores and Explorar.
The list uses compact rows, neutral segmented filters, a secondary filter dialog,
same-shell links, debounced/cancellable requests and cursor navigation.
Only local functional SVG glyphs are rendered; the Hub list API does not provide
author avatar URLs, and the page does not load third-party imagery.

- `ui/settings.html`, `ui/assets/js/{model-library,models,settings,main}.js`,
  `ui/assets/css/model-library.css` and the static assets manifest.
- Focused frontend and catalog suite: 22 passed. Brave/Chromium with a temporary
  authenticated localhost instance verified live results, GGUF, both page
  directions, repository search, tab switching and 1440 px layout.
- Pending error: none. Next: complete repository pages with commit-pinned file
  metadata and compatibility evidence.

## Hugging Face library — Phase 4: Repository details

Complete. The detail route opens inside Models and loads metadata, files and
compatibility independently from inference. `src/hugging-face-catalog.ts` enriches
the detail only on demand, pins the file tree to the returned commit, bounds
the optional public README excerpt and retrieves only official raster avatars
on the detail screen. `src/model-compatibility.ts` separates candidate format,
architecture, integration and unmeasured hardware requirements.
`ui/assets/js/model-library-detail.js` presents the three visible sections.

- Focused catalog, model and frontend tests: 22 passed. Strict production
  TypeScript check passed. Brave/Chromium opened the real GPT-2 detail, file
  list and compatibility; the official API also returned manual gating on a
  separately probed repository. No request resolved or downloaded model weights.
- Pending error: none. Next: run the complete regression suite, finish operating
  notes and capture the browser validation.

## Hugging Face library — Phase 5: Validation and roadmap

Complete in Kubuntu. `README.md`, `TERMUX_SERVICE.md` and
[`hugging-face-library.md`](hugging-face-library.md) document setup, filter
coverage, cache limits, browser-engine evidence and the remaining device checks.

| Check | Result |
|---|---|
| `TMPDIR=/tmp/opencode node --test ui/*.test.ts` | 83 passed, 0 failed, 0 skipped; includes auth and deep links, cache/retries/offline reads, file metadata, avatar validation, provider administration, chat and MCP regressions. |
| Strict production TypeScript and `git diff --check` | Passed. The production command is recorded above; the `src/*.ts` glob includes the new backend modules. |
| Official Hub API and local Brave/Chromium | Live anonymous queries from the backend, format/license filters, likes sorting, debounced repository search, both cursor directions, manual refresh, detail, avatar, file tree, compatibility and return navigation. The browser network log contained no direct requests to the Hub or its CDN. |
| Responsive layout | Explorar and Compatibilidad at 390, 768 and 1440 CSS pixels without horizontal overflow. General detail captured at 1440 px and Files at 768 px. Captures: `/tmp/opencode/personal-ai-hf-captures/`. |

No implementation blocker remains in Kubuntu. The next verification is on a
Moto G54 with Termux: open with the existing database, populate the catalog,
restart the service, open a cached query offline and measure memory and chat
responsiveness. Model downloads and storage management, browser engines,
hardware detection and runtime compatibility tests remain separate roadmap items.
