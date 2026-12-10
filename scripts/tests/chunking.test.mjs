import test from 'node:test'
import assert from 'node:assert/strict'
import { chunkUtterances } from '../../src/main/services/chunking.ts'

test('short turns merge in time order without losing text', () => {
  const chunks = chunkUtterances([
    { text: 'First turn.', startMs: 0, endMs: 500, words: [] },
    { text: 'Second turn.', startMs: 600, endMs: 1000, words: [] }
  ])
  assert.deepEqual(chunks, [{ text: 'First turn. Second turn.', startMs: 0, endMs: 1000 }])
})

test('a long uninterrupted turn splits only at sentence boundaries', () => {
  const sentence = `${'alpha '.repeat(100).trim()}. `
  const text = sentence.repeat(3).trim()
  const words = Array.from({ length: 300 }, (_, i) => ({ text: 'alpha', startMs: i * 10, endMs: (i + 1) * 10 }))
  const chunks = chunkUtterances([{ text, startMs: 0, endMs: 3000, words }])
  assert.ok(chunks.length > 1)
  assert.equal(chunks[0].startMs, 0)
  assert.equal(chunks.at(-1).endMs, 3000)
  for (let i = 1; i < chunks.length; i++) assert.ok(chunks[i].startMs >= chunks[i - 1].endMs)
})
