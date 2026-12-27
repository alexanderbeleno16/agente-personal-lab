import { Agent, FunctionTool, NullConversationManager } from '@strands-agents/sdk'
import { OpenAIModel } from '@strands-agents/sdk/models/openai'
import { readConfig, type AgentConfig } from './agent-config.ts'
import type { AgentMcpTool } from './mcp-manager.ts'
import { createProviderModelFetch, openAiBaseUrl, type RuntimeModel } from './provider-core.ts'

export function createInferenceModel(spec: RuntimeModel): OpenAIModel {
  const { temperature, maxTokens, topP } = spec.parameters
  const modelInfo = spec.capabilities.contextWindow !== null
    ? { limits: { contextWindow: spec.capabilities.contextWindow } }
    : undefined
  return new OpenAIModel({
    api: 'chat',
    modelId: spec.modelId,
    apiKey: spec.apiKey ?? 'local',
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(modelInfo ? { modelInfo } : {}),
    clientConfig: {
      baseURL: openAiBaseUrl(spec.providerKind, spec.baseUrl),
      timeout: 180_000,
      maxRetries: 0,
      fetch: createProviderModelFetch(spec),
    },
  })
}

type AgentOptions = NonNullable<ConstructorParameters<typeof Agent>[0]>
export type InvokeMcp = (tool: AgentMcpTool, input: unknown, target: string) => Promise<string>
export function createConversationAgent(
  messages: AgentOptions['messages'], definitions: AgentMcpTool[][], invoke: InvokeMcp, allowTools = true,
  config: Pick<AgentConfig, 'prompt' | 'subagents'> = readConfig(),
  modelSpec: RuntimeModel,
) {
  const model = createInferenceModel(modelSpec)
  const toolsEnabled = allowTools && modelSpec.capabilities.tools !== 'unsupported'
  const subagents = toolsEnabled ? config.subagents.map(({ name, description, prompt }) =>
    new Agent({ name, description, model, systemPrompt: prompt })) : []
  const agent = new Agent({ model, messages, conversationManager: new NullConversationManager(),
    systemPrompt: config.prompt, tools: subagents })
  if (!toolsEnabled) return agent
  for (const [index, target] of [agent, ...subagents].entries()) {
    for (const tool of definitions[index] ?? []) {
      try {
        target.toolRegistry.add(new FunctionTool({
          name: tool.modelName, description: tool.description || tool.name,
          inputSchema: tool.inputSchema as NonNullable<ConstructorParameters<typeof FunctionTool>[0]['inputSchema']>,
          callback: input => invoke(tool, input, config.subagents[index - 1]?.name ?? ''),
        }))
      } catch { /* A conflicting or incompatible tool is not exposed to the model. */ }
    }
  }
  return agent
}
