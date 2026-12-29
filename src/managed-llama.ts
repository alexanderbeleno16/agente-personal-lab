import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ggufAuxiliaryRole } from '../ui/assets/js/gguf-role.js'

const HOST = '127.0.0.1'
const PORT = 8081
const BASE_URL = `http://${HOST}:${PORT}/v1`
const PROBE_TIMEOUT = 500

/** Server-owned configuration only. The binary, models and their directories must not be writable by untrusted users. */
export type ManagedLlamaConfig = Readonly<{
  enabled: true
  executable: string
  models: Readonly<Record<string, string>>
  startupTimeoutMs?: number
  shutdownTimeoutMs?: number
}>
export type ManagedLlamaOptions = { signal?: AbortSignal }
const errors = {
  disabled: 'Managed llama is not enabled.',
  closed: 'Managed llama is closing or closed.',
  busy: 'Managed llama has an operation or active generation in progress.',
  'unknown-model': 'The model is not authorized.',
  'invalid-model': 'The authorized model is not an available direct GGUF file.',
  'auxiliary-model': 'An auxiliary GGUF cannot be loaded as a stand-alone model.',
  'external-active': 'Port 8080 is active or could not be verified free.',
  'port-occupied': 'Port 8081 is occupied or could not be verified free.',
  'spawn-failed': 'The approved executable could not be started.',
  'startup-timeout': 'Managed llama did not prove readiness before the deadline.',
  'shutdown-timeout': 'The owned child did not exit before the shutdown deadline.',
  'child-exited': 'The owned child exited unexpectedly.',
  'not-ready': 'The requested model is not ready.',
} as const
export type ManagedLlamaErrorCode = keyof typeof errors
export class ManagedLlamaError extends Error {
  readonly code: ManagedLlamaErrorCode

  constructor(code: ManagedLlamaErrorCode) {
    super(errors[code])
    this.name = 'ManagedLlamaError'
    this.code = code
  }
}
export type ManagedLlamaStatus = Readonly<{
  state: 'disabled' | 'idle' | 'loading' | 'ready' | 'stopping' | 'failed' | 'closed'
  modelId: string | null
  leases: number
  error: ManagedLlamaErrorCode | null
}>
export type ManagedLlamaLease = Readonly<{
  modelId: string
  baseUrl: typeof BASE_URL
  alias: string
  /** Server-only bearer credential. Never log it or forward it through a redirect. */
  apiKey: string
  signal: AbortSignal
  /** Call in finally, after streaming/request cancellation and cleanup finish. */
  release: () => void
}>

type Owned = {
  child: ChildProcess
  modelId: string
  alias: string
  apiKey: string
  exited: AbortController
  leases: Set<AbortController>
  drained: AbortController
  stopping: boolean
}

function timeout(value: number | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError('Invalid managed llama timeout.')
  return value
}

async function directModel(path: string) {
  if (ggufAuxiliaryRole(path)) throw new ManagedLlamaError('auxiliary-model')
  try {
    if (!isAbsolute(path) || !/\.gguf$/i.test(path) || /-\d+-of-\d+\.gguf$/i.test(path) || await realpath(path) !== path) throw new Error()
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const magic = Buffer.alloc(4)
      if (!(await file.stat()).isFile() || (await file.read(magic, 0, 4, 0)).bytesRead !== 4 || magic.toString('utf8') !== 'GGUF') throw new Error()
    } finally { await file.close() }
  } catch { throw new ManagedLlamaError('invalid-model') }
}

/** A bind check also detects services bound to a non-loopback address or using SO_REUSEPORT. */
function checkBind(port: number, host: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const server = createServer(socket => socket.destroy())
    const abort = () => finish(signal.reason)
    const finish = (error?: unknown) => {
      signal.removeEventListener('abort', abort)
      if (error !== undefined) reject(error)
      else resolve()
    }
    server.once('error', finish)
    signal.addEventListener('abort', abort, { once: true })
    server.listen({ port, host, ipv6Only: host === '::', exclusive: true, signal }, () => server.close(finish))
  })
}

async function requireFree(port: 8080 | 8081, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT)])
  try {
    await checkBind(port, '0.0.0.0', deadline)
    try { await checkBind(port, '::', deadline) }
    catch (error) {
      // Linux/Android may have IPv6 disabled entirely.
      if ((error as NodeJS.ErrnoException)?.code !== 'EAFNOSUPPORT') throw error
    }
    deadline.throwIfAborted()
  } catch {
    signal.throwIfAborted()
    throw new ManagedLlamaError(port === 8080 ? 'external-active' : 'port-occupied')
  }
}

type Probe = { status: number | undefined; body: unknown }
function probe(path: string, lifetime: AbortSignal, key?: string): Promise<Probe | null> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(PROBE_TIMEOUT)])
  return new Promise(resolve => {
    const body = key === undefined ? undefined : '{"content":"ready"}'
    const req = request({ host: HOST, port: PORT, path, agent: false, signal,
      method: body ? 'POST' : 'GET', headers: body ? {
        Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      } : undefined,
    }, response => {
      let size = 0
      const chunks: Buffer[] = []
      response.once('error', () => resolve(null))
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 64 * 1024) { resolve(null); req.destroy() }
        else chunks.push(chunk)
      })
      response.once('end', () => {
        let parsed: unknown
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* status may suffice */ }
        resolve({ status: response.statusCode, body: parsed })
      })
    })
    req.once('error', () => resolve(null))
    req.end(body)
  })
}

async function ready(owned: Owned, signal: AbortSignal) {
  while (!signal.aborted) {
    const health = await probe('/health', signal)
    if (health?.status === 200 && (health.body as { status?: unknown } | null)?.status === 'ok') {
      const models = await probe('/v1/models', signal)
      const data = (models?.body as { data?: unknown } | null)?.data
      if (models?.status === 200 && Array.isArray(data) && data.length === 1 && data[0]?.id === owned.alias) {
        // Health and model index alone are not proof. Verify this child-specific alias and
        // that its authenticated API rejects a wrong key before sending the real key.
        const denied = await probe('/tokenize', signal, randomBytes(32).toString('hex'))
        if (denied?.status === 401) {
          const authenticated = await probe('/tokenize', signal, owned.apiKey)
          if (authenticated?.status === 200 && Array.isArray((authenticated.body as { tokens?: unknown } | null)?.tokens)) {
            signal.throwIfAborted()
            return
          }
        }
      }
    }
    await delay(40, undefined, { signal }).catch(() => signal.throwIfAborted())
  }
  signal.throwIfAborted()
}

async function readyWithoutExternalServer(owned: Owned, signal: AbortSignal) {
  const external = new AbortController()
  const finished = new AbortController()
  const startup = AbortSignal.any([signal, external.signal])
  const interval = AbortSignal.any([startup, finished.signal])
  const checking = (async () => {
    try {
      while (!interval.aborted) {
        // Do not interrupt a bind check on normal readiness; let it release its socket.
        await requireFree(8080, signal)
        await delay(50, undefined, { signal: interval }).catch(() => interval.throwIfAborted())
      }
    } catch (error) {
      if (!signal.aborted && error instanceof ManagedLlamaError) external.abort(error)
    }
  })()
  try { await ready(owned, startup) }
  finally {
    finished.abort()
    await checking
    startup.throwIfAborted()
  }
}

async function boundedWait(signal: AbortSignal, ms: number) {
  if (signal.aborted) return
  await delay(ms, undefined, { signal }).catch((error: unknown) => {
    if (!signal.aborted) throw error
  })
}

/** One server-owned instance per application process. Never construct from a request body. */
export class ManagedLlama {
  #executable?: string
  #models = new Map<string, string>()
  #startupMs: number
  #shutdownMs: number
  #lifetime = new AbortController()
  #owned?: Owned
  #operation?: Promise<ManagedLlamaStatus>
  #closing?: Promise<void>
  #state: ManagedLlamaStatus['state'] = 'disabled'
  #error: ManagedLlamaErrorCode | null = null

  constructor(config?: ManagedLlamaConfig | { enabled: false }) {
    const enabled = config?.enabled === true ? config : undefined
    this.#startupMs = timeout(enabled?.startupTimeoutMs, 60_000, 300_000)
    this.#shutdownMs = timeout(enabled?.shutdownTimeoutMs, 3_000, 30_000)
    if (enabled) {
      this.#executable = enabled.executable
      this.#models = new Map(Object.entries(enabled.models))
      this.#state = 'idle'
    }
  }

  status(): ManagedLlamaStatus {
    return { state: this.#state, modelId: this.#owned?.modelId ?? null, leases: this.#owned?.leases.size ?? 0, error: this.#error }
  }

  /** Replace the server-owned inventory without changing any loaded child or lease. */
  replaceModels(models: ReadonlyMap<string, string>): void {
    this.#available()
    this.#models = new Map(models)
  }

  load(modelId: string, options: ManagedLlamaOptions = {}): Promise<ManagedLlamaStatus> {
    return this.#run(options, async signal => {
      const model = this.#models.get(modelId)
      if (model === undefined) throw new ManagedLlamaError('unknown-model')
      const current = this.#owned
      if (current && this.#state !== 'ready') throw new ManagedLlamaError('busy')
      if (current && current.modelId !== modelId && current.leases.size) throw new ManagedLlamaError('busy')
      await directModel(model)
      signal.throwIfAborted()
      await requireFree(8080, signal)
      if (current && current === this.#owned && current.modelId === modelId) return this.status()

      const executable = await this.#approvedExecutable()
      signal.throwIfAborted()
      if (current && current === this.#owned) await this.#stop(current)
      await requireFree(8080, signal)
      await requireFree(8081, signal)
      signal.throwIfAborted()

      this.#error = null
      this.#state = 'loading'
      let owned: Owned | undefined
      try {
        owned = this.#spawn(executable, modelId, model)
        const deadline = AbortSignal.timeout(this.#startupMs)
        const startup = AbortSignal.any([signal, deadline, owned.exited.signal])
        await readyWithoutExternalServer(owned, startup)
        await requireFree(8080, startup)
        signal.throwIfAborted()
        owned.exited.signal.throwIfAborted()
        this.#state = 'ready'
        return this.status()
      } catch (error) {
        const reason = signal.aborted ? signal.reason : owned?.exited.signal.reason ??
          (error instanceof ManagedLlamaError ? error : new ManagedLlamaError('startup-timeout'))
        if (owned && this.#owned === owned) await this.#stop(owned)
        this.#error = signal.aborted ? null : reason.code
        this.#state = this.#error ? 'failed' : 'idle'
        throw reason
      }
    })
  }

  unload(options: ManagedLlamaOptions = {}): Promise<ManagedLlamaStatus> {
    return this.#run(options, async signal => {
      const current = this.#owned
      if (current?.leases.size) throw new ManagedLlamaError('busy')
      if (current) await this.#stop(current)
      this.#error = null
      this.#state = 'idle'
      signal.throwIfAborted()
      return this.status()
    })
  }

  lease(modelId: string, { signal }: ManagedLlamaOptions = {}): ManagedLlamaLease {
    this.#available()
    signal?.throwIfAborted()
    const owned = this.#owned
    if (this.#state !== 'ready' || owned?.modelId !== modelId) throw new ManagedLlamaError('not-ready')
    if (this.#operation) throw new ManagedLlamaError('busy')
    if (!owned.leases.size) owned.drained = new AbortController()
    const controller = new AbortController()
    owned.leases.add(controller)
    return {
      modelId, baseUrl: BASE_URL, alias: owned.alias, apiKey: owned.apiKey,
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      release: () => {
        if (!owned.leases.delete(controller)) return
        controller.abort()
        if (!owned.leases.size) owned.drained.abort()
      },
    }
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing
    const reason = new ManagedLlamaError('closed')
    this.#closing = Promise.resolve().then(async () => {
      await this.#operation?.catch(() => {})
      const owned = this.#owned
      if (owned) {
        if (owned.leases.size) await boundedWait(owned.drained.signal, this.#shutdownMs)
        await this.#stop(owned)
      }
      this.#state = 'closed'
      this.#error = null
    })
    this.#lifetime.abort(reason)
    for (const controller of this.#owned?.leases ?? []) controller.abort(reason)
    return this.#closing
  }

  #available() {
    if (this.#closing) throw new ManagedLlamaError('closed')
    if (this.#state === 'disabled') throw new ManagedLlamaError('disabled')
  }

  #run({ signal }: ManagedLlamaOptions, action: (signal: AbortSignal) => Promise<ManagedLlamaStatus>) {
    try {
      this.#available()
      signal?.throwIfAborted()
      if (this.#operation) throw new ManagedLlamaError('busy')
    } catch (error) { return Promise.reject(error) }
    const lifetime = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal
    const operation = Promise.resolve().then(() => {
      lifetime.throwIfAborted()
      return action(lifetime)
    }).finally(() => { this.#operation = undefined })
    this.#operation = operation
    return operation
  }

  async #approvedExecutable() {
    try {
      if (!this.#executable || !isAbsolute(this.#executable)) throw new Error()
      const path = await realpath(this.#executable)
      if (!(await stat(path)).isFile()) throw new Error()
      return path
    } catch { throw new ManagedLlamaError('spawn-failed') }
  }

  #spawn(executable: string, modelId: string, model: string): Owned {
    const alias = `managed-${randomBytes(16).toString('hex')}`
    const apiKey = randomBytes(32).toString('hex')
    let child: ChildProcess
    try {
      child = spawn(executable, ['--model', model, '--host', HOST, '--port', String(PORT), '--parallel', '1'], {
        // Don't inherit server secrets or put readiness credentials in process arguments.
        shell: false, detached: false, stdio: 'ignore', env: { LLAMA_ARG_ALIAS: alias, LLAMA_API_KEY: apiKey },
      })
    } catch { throw new ManagedLlamaError('spawn-failed') }
    const owned: Owned = { child, modelId, alias, apiKey, exited: new AbortController(), leases: new Set(), drained: new AbortController(), stopping: false }
    this.#owned = owned
    const finish = (code: 'spawn-failed' | 'child-exited') => {
      if (this.#owned !== owned) return
      this.#owned = undefined
      const reason = new ManagedLlamaError(code)
      if (!owned.stopping) {
        this.#state = 'failed'
        this.#error = code
      }
      for (const controller of owned.leases) controller.abort(reason)
      owned.leases.clear()
      owned.drained.abort()
      owned.exited.abort(reason)
    }
    child.on('error', () => { if (child.pid === undefined) finish('spawn-failed') })
    child.once('exit', () => finish('child-exited'))
    return owned
  }

  async #stop(owned: Owned) {
    if (this.#owned !== owned) return
    this.#state = 'stopping'
    owned.stopping = true
    // Signal only the live object we spawned; never signal a discovered PID or a process group.
    owned.child.kill('SIGTERM')
    await boundedWait(owned.exited.signal, this.#shutdownMs)
    if (this.#owned === owned) {
      owned.child.kill('SIGKILL')
      await boundedWait(owned.exited.signal, this.#shutdownMs)
    }
    if (this.#owned === owned) {
      this.#state = 'failed'
      this.#error = 'shutdown-timeout'
      throw new ManagedLlamaError('shutdown-timeout')
    }
    this.#state = 'idle'
    this.#error = null
  }
}
