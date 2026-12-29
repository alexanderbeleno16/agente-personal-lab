import assert from 'node:assert/strict'
import test from 'node:test'
import { ManagedLlama } from '../src/managed-llama.ts'
import { ggufAuxiliaryRole } from './assets/js/gguf-role.js'

test('GGUF roles require a complete, case-insensitive token in the basename', () => {
  for (const [path, expected] of [
    ['nested/mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf', 'mtp'],
    ['nested/model_MmPrOj.GGUF', 'mmproj'],
    ['C:\\weights\\model.mTp.gguf', 'mtp'],
    ['model (mmproj).gguf', 'mmproj'],
    ['MTP.gguf', 'mtp'],
    ['mmproj/model.gguf', null],
    ['model-mtproxy.gguf', null],
    ['model-xxmmproj.gguf', null],
    ['model-mmproj2.gguf', null],
    ['model-mmproj.safetensors', null],
    ['model-mtp.gguf.zip', null],
    ['nested/model-Q4_K_M.gguf', null],
  ] as const) assert.equal(ggufAuxiliaryRole(path), expected, path)
})

test('direct managed load rejects configured auxiliary models before checking files or starting a runtime', async () => {
  const manager = new ManagedLlama({ enabled: true, executable: '/fixture/not-an-executable',
    models: { mtp: '/fixture/model.mtp.gguf', ordinary: '/fixture/model.gguf' } })
  const before = manager.status()
  try {
    await assert.rejects(manager.load('mtp'), { code: 'auxiliary-model' })
    await assert.rejects(manager.load('ordinary'), { code: 'invalid-model' })
    manager.replaceModels(new Map([['projector', '/fixture/mmproj-model.GGUF']]))
    await assert.rejects(manager.load('projector'), { code: 'auxiliary-model' })
    assert.deepEqual(manager.status(), before)
  } finally { await manager.close() }
})
