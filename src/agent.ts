import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { Agent, McpClient } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { readConfig, mcpFetch, type AgentConfig } from './agent-config.ts'

const config = readConfig()
const model = new OpenAIModel({
  api: 'chat',
  modelId: process.env.LOCAL_LLM_MODEL ?? 'local-lfm',
  apiKey: 'local',
  temperature: Number(process.env.LOCAL_LLM_TEMPERATURE ?? '0.1'),
  maxTokens: Number(process.env.LOCAL_LLM_MAX_TOKENS ?? '512'),
  clientConfig: { baseURL: 'http://127.0.0.1:8080/v1', timeout: 180000, maxRetries: 0, fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }) },
})

function mcpTools(assignments: AgentConfig['tools']) {
  return Object.entries(assignments).map(([id, allowed]) => {
    const url = config.endpoints[id]
    return new McpClient({
      transport: new StreamableHTTPClientTransport(new URL(url), { fetch: mcpFetch(url) }),
      toolFilters: { allowed },
    })
  })
}

const subagents = config.subagents.map(({ name, description, prompt, tools }) =>
  new Agent({ name, description, model, systemPrompt: prompt, tools: mcpTools(tools) }))

export const entrenadora = new Agent({ model, systemPrompt: config.prompt, tools: [...mcpTools(config.tools), ...subagents] })
