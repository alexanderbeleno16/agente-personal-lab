import type { CatalogFormat } from './hugging-face-catalog.ts'
import { ggufAuxiliaryRole } from '../ui/assets/js/gguf-role.js'

export type ModelArtifact = {
  path: string
  bytes: number | null
  format: CatalogFormat | 'safetensors' | null
  kind: 'weights' | 'configuration' | 'tokenizer' | 'auxiliary'
  quantization: string | null
  shard: { part: number; count: number } | null
  gitOid: string | null
  lfsSha256: string | null
}

export function artifactKind(path: string, kind: ModelArtifact['kind']): ModelArtifact['kind'] {
  return ggufAuxiliaryRole(path) ? 'auxiliary' : kind
}

export type ArtifactReference = { source: 'hugging-face'; repoId: string; revision: string; file: ModelArtifact }

export type ExecutionTarget = 'moto-g54' | 'inference-server' | 'client-pc' | 'client-phone' | 'client-tablet'
export type HardwareProfile = {
  target: ExecutionTarget
  ramBytes: number | null
  gpuMemoryBytes: number | null
  freeStorageBytes: number | null
  webgpu: boolean | null
  wasm: boolean | null
}

type HardwareRequirements = {
  ramBytes: number | null
  gpuMemoryBytes: number | null
  downloadBytes: number | null
  additionalRuntimeBytes: number | null
  contextWindow: number | null
  contextSource: 'gguf-hub-metadata' | null
}

const ENGINES = [
  { id: 'llamacpp', name: 'llama.cpp', format: 'gguf', integration: 'provider',
    checks: ['gguf-build', 'resources'], targets: ['moto-g54', 'inference-server'], webgpu: false, wasm: false },
  { id: 'webllm', name: 'WebLLM', format: 'mlc', integration: 'pending',
    checks: ['mlc-library', 'resources'], targets: ['client-pc', 'client-phone', 'client-tablet'], webgpu: true, wasm: true },
  { id: 'transformers', name: 'Transformers.js', format: 'onnx', integration: 'pending',
    checks: ['transformers-layout', 'onnx-runtime', 'resources'], targets: ['client-pc', 'client-phone', 'client-tablet'], webgpu: false, wasm: false },
  { id: 'onnxruntime', name: 'ONNX Runtime Web', format: 'onnx', integration: 'pending',
    checks: ['onnx-runtime', 'resources'], targets: ['client-pc', 'client-phone', 'client-tablet'], webgpu: false, wasm: false },
  { id: 'wllama', name: 'wllama', format: 'gguf', integration: 'pending',
    checks: ['gguf-build', 'resources'], targets: ['client-pc', 'client-phone', 'client-tablet'], webgpu: false, wasm: true },
] as const satisfies readonly {
  id: string
  name: string
  format: CatalogFormat
  integration: 'provider' | 'pending'
  checks: string[]
  targets: ExecutionTarget[]
  webgpu: boolean
  wasm: boolean
}[]

export type CompatibilityStatus = 'compatible' | 'potential' | 'incompatible' | 'unknown'

type Evidence = {
  declaredFormats: readonly CatalogFormat[]
  artifactFormats?: readonly CatalogFormat[]
  architectures: readonly string[]
  completeTree?: boolean
  contextWindow: number | null
}

export function evaluateCompatibility(evidence: Evidence) {
  return ENGINES.map(engine => {
    const formatSource = evidence.artifactFormats?.includes(engine.format) ? 'file'
      : evidence.declaredFormats.includes(engine.format) ? 'tag' : null
    const status: CompatibilityStatus = formatSource ? 'potential' : evidence.completeTree ? 'incompatible' : 'unknown'
    const contextWindow = engine.format === 'gguf' ? evidence.contextWindow : null
    const requirements: HardwareRequirements = {
      ramBytes: null, gpuMemoryBytes: null, downloadBytes: null, additionalRuntimeBytes: null,
      contextWindow, contextSource: contextWindow === null ? null : 'gguf-hub-metadata',
    }
    return {
      ...engine,
      status,
      formatSource,
      architectures: evidence.architectures,
      architectureVerified: false,
      tested: false,
      hardware: { targets: engine.targets, status: 'unknown', requirements },
    }
  })
}
