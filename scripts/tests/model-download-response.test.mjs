import test from 'node:test'
import assert from 'node:assert/strict'
import { validateModelResponse } from '../../src/main/services/model-download-response.ts'

test('model resume requires exact 206 byte range and pinned total', () => {
  assert.equal(validateModelResponse(206, 'bytes 4-9/10', '6', 4, 10), true)
  assert.equal(validateModelResponse(200, null, '10', 4, 10), false)
  assert.throws(() => validateModelResponse(206, 'bytes 3-9/10', '7', 4, 10), /invalid byte range/)
  assert.throws(() => validateModelResponse(206, null, '6', 4, 10), /invalid byte range/)
  assert.throws(() => validateModelResponse(200, null, '8', 4, 10), /size differs/)
  assert.throws(() => validateModelResponse(206, 'bytes 4-9/10', '5', 4, 10), /size differs/)
})
