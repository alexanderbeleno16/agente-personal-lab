// Proceso hijo: importa tu fichero, coge la entrenadora y la ejecuta cuando el visor le manda una pregunta.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { Agent, AgentStreamEvent } from '@strands-agents/sdk'

const send = (evento: object) => process.send?.(evento)

const { entrenadora }: { entrenadora?: Agent } = await import(pathToFileURL(resolve(process.argv[2])).href)
const ok = typeof entrenadora?.stream === 'function'

// Qué piezas tiene ya la entrenadora, para que la UI marque los pasos del vídeo completados
const expertos = (entrenadora?.tools ?? []).filter((t) => t.constructor.name === 'AgentAsTool').length
const steps = {
  agente: ok,
  tool: ok && entrenadora.tools.length > expertos,
  mcp: ((entrenadora as unknown as { _mcpClients?: unknown[] })?._mcpClients?.length ?? 0) > 0,
  expertos: expertos > 0,
  memoria: Boolean(entrenadora?.memoryManager),
}
send({ type: 'ready', ok, steps })

// Traduce un evento del loop a lo que pinta la UI. `by` es el experto consultado, si el evento viene de él.
function forward(event: AgentStreamEvent, by?: string) {
  if (event.type === 'modelStreamUpdateEvent') {
    const { event: e } = event
    if (e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'textDelta') send({ type: 'text', by, text: e.delta.text })
  }
  if (event.type === 'beforeToolCallEvent') {
    const { toolUseId: id, name, input } = event.toolUse
    send({ type: 'tool', by, id, name, input: (input as { input?: string })?.input })
  }
  if (event.type === 'afterToolCallEvent') send({ type: 'toolEnd', by, id: event.toolUse.toolUseId, ok: event.result.status === 'success' })
}

process.on('message', async ({ prompt }: { prompt: string }) => {
  if (!entrenadora) return
  const desde = entrenadora.messages.length
  let stopReason = ''

  try {
    for await (const event of entrenadora.stream(prompt)) {
      forward(event)
      // Un agente usado como tool reenvía aquí sus propios eventos
      if (event.type === 'toolStreamUpdateEvent') {
        const inner = event.event.data as AgentStreamEvent | undefined
        const by = (inner?.agent as Agent | undefined)?.name
        if (inner && by) forward(inner, by)
      }
      if (event.type === 'agentResultEvent') stopReason = event.result.stopReason
    }

    // El loop por dentro: los mensajes que ha añadido esta pregunta
    const trace = entrenadora.messages.slice(desde).map((m) => ({ role: m.role, blocks: m.content.map((b) => b.type) }))
    send({ type: 'done', stopReason, trace })
  } catch (error) {
    send({ type: 'error', text: error instanceof Error ? error.message : String(error) })
  }
})
