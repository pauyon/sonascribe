import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verifyModelFile } from '../../src/main/services/model-integrity.ts'

test('requires exact model size and digest, not just GGML magic', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sonascribe-model-test-'))
  try {
    const path = join(dir, 'model.bin')
    const good = Buffer.from('6c6d676701020304', 'hex')
    await writeFile(path, good)
    const spec = { sizeBytes: good.length, sha256: createHash('sha256').update(good).digest('hex') }
    assert.equal(await verifyModelFile(path, spec), true)
    assert.equal(await verifyModelFile(path, { ...spec, sha256: '0'.repeat(64) }), false)
    assert.equal(await verifyModelFile(path, { ...spec, sizeBytes: good.length + 1 }), false)
    await writeFile(path, good.subarray(0, 4))
    assert.equal(await verifyModelFile(path, spec), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
