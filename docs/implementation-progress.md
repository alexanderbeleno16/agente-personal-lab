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
