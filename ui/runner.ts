import type { AgentStreamEvent, MessageData } from '@strands-agents/sdk'
import { createConversationAgent } from '../src/agent.ts'
import type { AgentConfig } from '../src/agent-config.ts'
import type { AgentMcpTool } from '../src/mcp-manager.ts'
import { ProviderError, type RuntimeModel } from '../src/provider-core.ts'

type Start = {
  type: 'start'
  prompt: string
  context: MessageData[]
  definitions: AgentMcpTool[][]
  config: Pick<AgentConfig, 'prompt' | 'subagents'>
  allowTools: boolean
  model: RuntimeModel
}

const send = (message: object) => process.send?.(message)
const controller = new AbortController()
const calls = new Map<number, (result?: string) => void>()
let nextCall = 0
let observedUsage: Record<string, number> | undefined

function invoke(tool: AgentMcpTool, input: unknown, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const id = ++nextCall
    const finish = (result?: string) => {
      clearTimeout(timer)
      calls.delete(id)
      if (result === undefined) reject(new Error('No se pudo ejecutar la herramienta MCP.'))
      else resolve(result)
    }
    const timer = setTimeout(finish, 30_000)
    timer.unref()
    calls.set(id, finish)
    send({ type: 'mcp-call', id, serverId: tool.serverId, name: tool.name, target, input })
  })
}

function cleanUsage(value: unknown): Record<string, number> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const keys = ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadInputTokens', 'cacheWriteInputTokens'] as const
  const result: Record<string, number> = {}
  for (const key of keys) {
    const count = raw[key]
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0) result[key] = count
  }
  if (!('inputTokens' in result) && !('outputTokens' in result) && !('totalTokens' in result)) return undefined
  if (!Object.values(result).some((count) => count > 0)) return undefined
  return result
}

function captureUsage(event: AgentStreamEvent) {
  if (event.type === 'modelStreamUpdateEvent' && event.event.type === 'modelMetadataEvent' && event.event.usage) {
    observedUsage = cleanUsage(event.event.usage) ?? observedUsage
  }
}

function forward(event: AgentStreamEvent, by?: string) {
  if (event.type === 'modelStreamUpdateEvent' && event.event.type === 'modelContentBlockDeltaEvent' && event.event.delta.type === 'textDelta') {
    send({ type: 'text', by, text: event.event.delta.text })
  }
  if (event.type === 'beforeToolCallEvent') {
    const { toolUseId: id, name, input } = event.toolUse
    send({ type: 'tool', by, id, name, input })
  }
  if (event.type === 'afterToolCallEvent') {
    const { toolUseId: id, status, content } = event.result
    send({ type: 'toolEnd', by, id, ok: status === 'success', result: content })
  }
}

function resultMetadata(result: {
  metrics?: {
    accumulatedUsage?: unknown
    accumulatedMetrics?: { latencyMs?: unknown }
  }
  contextSize?: number
  projectedContextSize?: number
}) {
  const metadata: Record<string, unknown> = {}
  const usage = cleanUsage(result.metrics?.accumulatedUsage) ?? observedUsage
  if (usage) metadata.usage = usage
  if (typeof result.contextSize === 'number' && Number.isInteger(result.contextSize) && result.contextSize >= 0) {
    metadata.contextTokens = result.contextSize
  }
  if (typeof result.projectedContextSize === 'number' && Number.isInteger(result.projectedContextSize) && result.projectedContextSize >= 0) {
    metadata.projectedContextTokens = result.projectedContextSize
  }
  const latency = result.metrics?.accumulatedMetrics?.latencyMs
  if (typeof latency === 'number' && Number.isFinite(latency) && latency >= 0) metadata.latencyMs = Math.round(latency)
  return metadata
}

async function run(message: Start) {
  try {
    const agent = createConversationAgent(message.context, message.definitions, invoke, message.allowTools, message.config, message.model)
    const generator = agent.stream(message.prompt, { cancelSignal: controller.signal })
    let next = await generator.next()
    while (!next.done) {
      const event = next.value
      captureUsage(event)
      forward(event)
      if (event.type === 'toolStreamUpdateEvent') {
        const inner = event.event.data as AgentStreamEvent | undefined
        const name = (inner?.agent as { name?: string } | undefined)?.name
        if (inner) {
          captureUsage(inner)
          if (name) forward(inner, name)
        }
      }
      next = await generator.next()
    }
    const context = agent.messages.slice(message.context.length).flatMap(item => {
      const data = item.toJSON()
      // Keep the stable public text/tool interchange format without private reasoning blocks.
      const content = data.content.filter(block => 'text' in block || 'toolUse' in block || 'toolResult' in block)
      return content.length ? [{ role: data.role, content }] : []
    })
    send({
      type: 'result',
      stopReason: next.value.stopReason,
      context,
      metadata: resultMetadata(next.value),
      ...(typeof next.value.contextSize === 'number' ? { contextSize: next.value.contextSize } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    send({
      type: 'failure',
      contextLimit: /context.{0,24}(length|window|limit)|too many tokens|exceed.{0,30}context/i.test(message),
      ...(error instanceof ProviderError ? { message: error.message } : {}),
    })
  } finally {
    for (const finish of calls.values()) finish()
    process.disconnect?.()
  }
}

let started = false
process.on('message', (message: Start | { type: 'cancel' } | { type: 'mcp-result'; id: number; result?: string }) => {
  if (message.type === 'cancel') {
    controller.abort()
    for (const finish of calls.values()) finish()
  } else if (message.type === 'mcp-result') calls.get(message.id)?.(message.result)
  else if (!started) { started = true; void run(message) }
})
