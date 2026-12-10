import test from 'node:test'
import assert from 'node:assert/strict'
import { alignEditedWords } from '../../src/main/db/edited-words.ts'

const previous = [
  { text: 'Alpha', startMs: 0, endMs: 100, probability: 0.7 },
  { text: 'beta', startMs: 150, endMs: 250, probability: 0.8 },
  { text: 'gamma.', startMs: 300, endMs: 400, probability: 0.9 }
]

test('a corrected word keeps the original per-word playback spans', () => {
  const edited = alignEditedWords(previous, 'Alpha better gamma.', 0, 400)
  assert.deepEqual(edited.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })), [
    { text: 'Alpha', startMs: 0, endMs: 100 },
    { text: 'better', startMs: 150, endMs: 250 },
    { text: 'gamma.', startMs: 300, endMs: 400 }
  ])
})

test('insertions and deletions keep unchanged words anchored to their audio', () => {
  const inserted = alignEditedWords(previous, 'Alpha new beta gamma.', 0, 400)
  assert.deepEqual(inserted.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })), [
    { text: 'Alpha', startMs: 0, endMs: 100 },
    { text: 'new', startMs: 100, endMs: 150 },
    { text: 'beta', startMs: 150, endMs: 250 },
    { text: 'gamma.', startMs: 300, endMs: 400 }
  ])
  const deleted = alignEditedWords(previous, 'Alpha gamma.', 0, 400)
  assert.deepEqual(deleted.map((word) => [word.text, word.startMs, word.endMs]), [
    ['Alpha', 0, 100], ['gamma.', 300, 400]
  ])
})

test('older edits without word rows get approximate follow-along spans', () => {
  const edited = alignEditedWords([], 'corrected text', 100, 500)
  assert.deepEqual(edited.map((word) => [word.text, word.startMs, word.endMs]), [
    ['corrected', 100, 300], ['text', 300, 500]
  ])
})

test('an insertion between touching spans uses whole-line timing instead of a zero-length word', () => {
  const touching = [
    { text: 'one', startMs: 0, endMs: 100, probability: 1 },
    { text: 'two', startMs: 100, endMs: 200, probability: 1 }
  ]
  const edited = alignEditedWords(touching, 'one new two', 0, 200)
  assert.ok(edited.every((word) => word.endMs > word.startMs))
  assert.equal(edited[1].text, 'new')
})
