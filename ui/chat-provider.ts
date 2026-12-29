import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { configuredServers, readConfig } from '../src/agent-config.ts'
import type { ChatEvent, ContextMessage } from '../src/conversations.ts'
import { MANAGED_CHAT_PROVIDER_ID } from '../src/managed-chat.ts'
import type { AgentMcpTool, McpManager } from '../src/mcp-manager.ts'
import type { RuntimeModel } from '../src/provider-core.ts'

export type Generate = (input: {
  prompt: string
  context: ContextMessage[]
  allowTools: boolean
  model: RuntimeModel
  signal: AbortSignal
  emit: (event: ChatEvent) => void
}) => Promise<{ context: ContextMessage[]; stopReason: string; metadata?: Record<string, unknown> }>

export function localProvider(mcp: McpManager): Generate {
  return async ({ prompt, context, allowTools, model, signal, emit }) => {
    const config = readConfig()
    const targets = ['', ...config.subagents.map(agent => agent.name)]
    mcp.configure(config)
    const definitions = allowTools
      ? await Promise.all([config.tools, ...config.subagents.map(agent => agent.tools)].map(tools => mcp.forAgent(tools)))
      : []
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const proc = fork(fileURLToPath(new URL('./runner.ts', import.meta.url)), [], {
        execArgv: [],
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          !key.startsWith('MCP_SECRET_') && !key.startsWith('MODEL_SECRET_') &&
          !['MCP_HTTP_HEADER_POLICY', 'MCP_STDIO_POLICY'].includes(key))),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
      let output: Awaited<ReturnType<Generate>> | undefined
      let failure: Error | undefined
      let killTimer: ReturnType<typeof setTimeout> | undefined
      const managedCleanup = model.providerId === MANAGED_CHAT_PROVIDER_ID ? new AbortController() : undefined
      const toolSignal = managedCleanup ? AbortSignal.any([signal, managedCleanup.signal]) : signal
      const pendingTools = new Set<Promise<void>>()

      function cancel() {
        if (proc.connected) proc.send({ type: 'cancel' }, () => {})
        killTimer = setTimeout(() => proc.kill('SIGKILL'), 2000)
        killTimer.unref()
      }

      async function callTool(event: ChatEvent) {
        const { id, target, serverId, name, input } = event
        let result: string | undefined
        try {
          if (toolSignal.aborted || typeof id !== 'number' || typeof serverId !== 'string' || typeof name !== 'string' ||
            typeof target !== 'string' || (input != null && (typeof input !== 'object' || Array.isArray(input)))) return
          const authorized = definitions[targets.indexOf(target)]?.some((tool: AgentMcpTool) => tool.serverId === serverId && tool.name === name)
          if (!authorized) return
          const live = readConfig()
          const assigned = target ? live.subagents.find(agent => agent.name === target)?.tools : live.tools
          const original = configuredServers(config).get(serverId)
          const current = configuredServers(live).get(serverId)
          if (!assigned?.[serverId]?.includes(name) || JSON.stringify(original) !== JSON.stringify(current)) return
          const args = (input ?? {}) as Record<string, unknown>
          if (managedCleanup && model.apiKey && JSON.stringify(args).includes(model.apiKey)) return
          result = await mcp.call(serverId, name, args, toolSignal)
        } catch { /* The child receives a tool failure without internal details. */ }
        finally { if (proc.connected) proc.send({ type: 'mcp-result', id, result }, () => {}) }
      }

      signal.addEventListener('abort', cancel, { once: true })
      proc.on('message', (event: ChatEvent) => {
        if (event.type === 'mcp-call') {
          const task = callTool(event)
          if (managedCleanup) {
            pendingTools.add(task)
            void task.then(() => pendingTools.delete(task), () => pendingTools.delete(task))
          }
        } else if (event.type === 'result' && Array.isArray(event.context) && typeof event.stopReason === 'string') {
          const metadata = event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata)
            ? event.metadata as Record<string, unknown> : {}
          output = { context: event.context, stopReason: event.stopReason, metadata }
        } else if (event.type === 'failure') {
          failure = new Error(event.contextLimit
            ? 'El modelo rechazó el tamaño del contexto. El historial sigue guardado.'
            : typeof event.message === 'string' && event.message
              ? event.message
              : 'El modelo no pudo completar la respuesta.')
        } else if (['text', 'tool', 'toolEnd'].includes(event.type)) emit(event)
      })
      proc.once('error', () => { failure = new Error('No se pudo iniciar el modelo.') })
      proc.once('close', async () => {
        clearTimeout(killTimer)
        signal.removeEventListener('abort', cancel)
        if (managedCleanup) {
          managedCleanup.abort()
          await Promise.allSettled(pendingTools)
        }
        if (signal.aborted) reject(signal.reason)
        else if (output) resolve(output)
        else reject(failure ?? new Error('El modelo se detuvo antes de terminar.'))
      })
      proc.send({ type: 'start', prompt, context, definitions, allowTools, config: { prompt: config.prompt, subagents: config.subagents }, model },
        error => { if (error) { failure = new Error('No se pudo iniciar la generación.'); proc.kill() } })
    })
  }
}
