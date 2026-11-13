import { McpClient } from '@strands-agents/sdk'

import { CorosAuth } from './coros.ts'

// Un cliente del MCP de COROS con solo las tools que le toquen a cada agente
export const coros = (tools: string[]) =>
  new McpClient({
    url: 'https://mcp.coros.com/mcp',
    authProvider: new CorosAuth(),
    toolFilters: { allowed: tools },
  })
