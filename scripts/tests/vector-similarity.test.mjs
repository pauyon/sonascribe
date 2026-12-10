import test from 'node:test'
import assert from 'node:assert/strict'
import { bytesToFloat32, cosineSimilarity } from '../../src/main/services/vector-similarity.ts'

test('reads unaligned SQLite blob views', () => {
  const bytes = new Uint8Array(9)
  new DataView(bytes.buffer).setFloat32(1, 1, true)
  new DataView(bytes.buffer).setFloat32(5, 2, true)
  assert.deepEqual(Array.from(bytesToFloat32(bytes.subarray(1))), [1, 2])
})

test('rejects malformed and incompatible vectors', () => {
  assert.equal(bytesToFloat32(new Uint8Array(3)), null)
  assert.equal(cosineSimilarity(new Float32Array([1, 2]), new Float32Array([1])), null)
  assert.equal(cosineSimilarity(new Float32Array([1]), new Float32Array([Number.NaN])), null)
  assert.equal(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0])), 1)
})
