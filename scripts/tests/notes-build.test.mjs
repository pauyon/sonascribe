import test from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveQuote,
  sectionize,
  verifyKeyPoints
} from '../../src/main/services/notes-build.ts'

/** Three lines, each a second apart, as the transcript stores them. */
const utterances = [
  { startMs: 0, endMs: 1000, text: 'We agreed to ship the installer on Friday.' },
  { startMs: 1000, endMs: 2000, text: 'Dana raised a concern about the signing certificate.' },
  { startMs: 2000, endMs: 3000, text: 'Nobody has renewed it yet.' }
]

test('a quote inside one utterance resolves to that utterance', () => {
  const span = resolveQuote('ship the installer on Friday', utterances)
  assert.deepEqual(span, { startMs: 0, endMs: 1000 })
})

test('a quote spanning utterances covers the whole range it touches', () => {
  // This is the case the Step 0 spike found models get wrong: the passage is
  // real and continuous, but no single utterance contains it.
  const span = resolveQuote(
    'concern about the signing certificate. Nobody has renewed it yet',
    utterances
  )
  assert.deepEqual(span, { startMs: 1000, endMs: 3000 })
})

test('punctuation and casing never decide whether a quote matches', () => {
  assert.ok(resolveQuote('WE AGREED, TO SHIP THE INSTALLER!!', utterances))
})

test('a quote that is not in the transcript resolves to nothing', () => {
  // The fabrication check. Plausible, on topic, and never said.
  assert.equal(resolveQuote('We agreed to delay the release until March', utterances), null)
})

test('a quote too short to be evidence is rejected', () => {
  assert.equal(resolveQuote('yet', utterances), null)
  assert.equal(resolveQuote('', utterances), null)
})

test('unverifiable key points are dropped, not shown with a guessed time', () => {
  const kept = verifyKeyPoints(
    [
      { point: 'Installer ships Friday', quote: 'ship the installer on Friday' },
      { point: 'Budget was approved', quote: 'the budget was approved unanimously' },
      { point: 'Missing quote', quote: '' },
      { point: '', quote: 'ship the installer on Friday' }
    ],
    utterances
  )
  assert.equal(kept.length, 1)
  assert.equal(kept[0].point, 'Installer ships Friday')
  assert.equal(kept[0].startMs, 0)
})

test('the model’s own source reference is ignored entirely', () => {
  // Even an explicitly wrong reference cannot move the resolved time, because
  // the app searches for the quote rather than trusting the citation.
  const kept = verifyKeyPoints(
    [{ point: 'Certificate lapsed', quote: 'Nobody has renewed it yet', sourceRef: 'u1' }],
    utterances
  )
  assert.equal(kept[0].startMs, 2000)
})

test('sectioning keeps the tail and never splits mid-utterance', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({
    startMs: i * 1000,
    endMs: (i + 1) * 1000,
    text: `Line ${i} ${'word '.repeat(20)}`
  }))
  const sections = sectionize(many, 500)
  assert.ok(sections.length > 1)
  assert.equal(sections.flat().length, many.length, 'every utterance survives sectioning')
  assert.equal(sections.flat()[many.length - 1].startMs, many[many.length - 1].startMs)
})

test('an utterance longer than the limit becomes its own section rather than being cut', () => {
  const sections = sectionize(
    [{ startMs: 0, endMs: 1000, text: 'x'.repeat(9000) }, { startMs: 1000, endMs: 2000, text: 'short' }],
    6000
  )
  assert.equal(sections.flat().length, 2)
  assert.equal(sections[0][0].text.length, 9000)
})
