import { parentPort, workerData } from 'node:worker_threads'
import { McpCatalog } from './mcp-catalog.ts'

const { path, forceFull, clear } = workerData as { path: string; forceFull?: boolean; clear?: boolean }
let catalog: McpCatalog | undefined
try {
  catalog = new McpCatalog(path, { onPhase: phase => parentPort?.postMessage({ phase }) })
  if (clear) await catalog.clear()
  else await catalog.synchronize(forceFull)
  parentPort?.postMessage({ error: catalog.status().error })
} catch (error) {
  const message = clear && error instanceof RangeError ? error.message : clear
    ? 'No se pudo completar la limpieza de la caché MCP.'
    : 'No se pudo abrir o actualizar la caché MCP. Se conserva la última caché válida, si existe.'
  parentPort?.postMessage({ error: message })
} finally {
  await catalog?.close()
}
