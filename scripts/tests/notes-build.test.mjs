import test from 'node:test'
import assert from 'node:assert/strict'
import {
  batchByChars,
  MAX_KEY_POINTS,
  resolveQuote,
  sectionize,
  spreadKeyPoints,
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

/** One verified key point, as the section loop would have produced it. */
const point = (section, n) => ({
  point: `Point ${n} of section ${section}`,
  quote: `quote ${section}-${n}`,
  startMs: section * 100_000 + n * 1000,
  endMs: section * 100_000 + n * 1000 + 500
})

test('key points from more sections than slots span the whole recording', () => {
  // The bug this guards: twelve sections of an hour-long recording used to
  // contribute only their first six, so the back half was never represented.
  const bySection = Array.from({ length: 12 }, (_, s) => [point(s, 0), point(s, 1)])
  const kept = spreadKeyPoints(bySection)

  assert.equal(kept.length, MAX_KEY_POINTS)
  const sections = kept.map((k) => Math.floor(k.startMs / 100_000))
  assert.equal(sections[0], 0, 'the opening section is represented')
  assert.equal(sections.at(-1), 11, 'so is the closing one')
  assert.equal(new Set(sections).size, MAX_KEY_POINTS, 'no section is used twice')
})

test('fewer sections than slots keeps more than one point from each', () => {
  const bySection = [
    [point(0, 0), point(0, 1), point(0, 2)],
    [point(1, 0), point(1, 1), point(1, 2)]
  ]
  const kept = spreadKeyPoints(bySection)

  assert.equal(kept.length, MAX_KEY_POINTS)
  const perSection = kept.filter((k) => k.startMs < 100_000).length
  assert.equal(perSection, 3, 'both sections contribute equally')
})

test('a section that produced nothing does not cost a slot', () => {
  // A section whose response was unusable, or whose quotes did not verify,
  // arrives as an empty bucket. It must not silently shrink the list.
  const bySection = [[point(0, 0)], [], [point(2, 0)], [], [point(4, 0), point(4, 1)]]
  const kept = spreadKeyPoints(bySection)

  assert.equal(kept.length, 4, 'every available point is kept')
})

test('kept key points come back in recording order', () => {
  const kept = spreadKeyPoints([[point(5, 0)], [point(1, 0)], [point(3, 0)]])
  const times = kept.map((k) => k.startMs)
  assert.deepEqual(times, [...times].sort((a, b) => a - b))
})

test('no key points at all is not an error', () => {
  assert.deepEqual(spreadKeyPoints([]), [])
  assert.deepEqual(spreadKeyPoints([[], []]), [])
})

test('reduction batches stay under the per-request limit', () => {
  // What the audit flagged: one request holding every section summary.
  const summaries = Array.from({ length: 40 }, (_, i) => `Part ${i} ` + 'x'.repeat(2000))
  const batches = batchByChars(summaries, 24_000)

  assert.ok(batches.length > 1, 'forty summaries do not fit in one request')
  assert.equal(batches.flat().length, summaries.length, 'every summary survives batching')
  for (const batch of batches) {
    const chars = batch.reduce((n, s) => n + s.length, 0)
    assert.ok(chars <= 24_000 || batch.length === 1, 'only a lone oversized summary may exceed the limit')
  }
})

test('a summary longer than the limit gets a batch of its own rather than being dropped', () => {
  const batches = batchByChars(['short', 'y'.repeat(30_000), 'also short'], 24_000)
  assert.equal(batches.flat().length, 3)
  assert.ok(batches.some((b) => b.length === 1 && b[0].length === 30_000))
})

test('batching keeps order, so the summary still reads front to back', () => {
  const items = ['a', 'b', 'c', 'd']
  assert.deepEqual(batchByChars(items, 2).flat(), items)
})

/** A single long utterance with per-word timings — a real imported recording
    came back from the engine exactly like this, one row for 24 minutes. */
const oneLongUtterance = [
  {
    startMs: 480,
    endMs: 600_000,
    text: 'We opened with the budget, then Dana raised the signing certificate, and we closed on hiring.',
    words: [
      ['We', 480], ['opened', 900], ['with', 1200], ['the', 1500], ['budget,', 1800],
      ['then', 300_000], ['Dana', 300_400], ['raised', 300_900], ['the', 301_200],
      ['signing', 301_600], ['certificate,', 302_000],
      ['and', 590_000], ['we', 590_300], ['closed', 590_700], ['on', 591_000], ['hiring.', 591_400]
    ].map(([text, startMs]) => ({ text, startMs, endMs: startMs + 300 }))
  }
]

test('a quote inside a long utterance resolves to when it was said, not the line start', () => {
  const span = resolveQuote('Dana raised the signing certificate', oneLongUtterance)

  // The utterance starts at 480ms. Without word timings every key point in a
  // 24-minute recording resolved there, so they all jumped to 0:00.
  assert.ok(span, 'the quote is really in the transcript')
  assert.equal(span.startMs, 300_400)
  assert.equal(span.endMs, 302_300)
})

test('a quote at the end of a long utterance does not resolve to its beginning', () => {
  const span = resolveQuote('we closed on hiring', oneLongUtterance)
  assert.equal(span.startMs, 590_300)
})

test('a quote still resolves when the transcript has no word timings', () => {
  // Older transcripts, and any engine that returns none: the line span is
  // coarse but correct, and must keep working.
  const withoutWords = oneLongUtterance.map(({ words, ...rest }) => rest)
  const span = resolveQuote('Dana raised the signing certificate', withoutWords)
  assert.deepEqual(span, { startMs: 480, endMs: 600_000 })
})

test('a real quote survives words that do not reassemble into the line text', () => {
  // The model quotes the utterance text it was shown. If the word list is
  // incomplete, falling back to the line is what stops a genuine quote being
  // dropped as a fabrication.
  const gappy = [
    {
      ...oneLongUtterance[0],
      words: [{ text: 'We', startMs: 480, endMs: 780 }]
    }
  ]
  const span = resolveQuote('Dana raised the signing certificate', gappy)
  assert.deepEqual(span, { startMs: 480, endMs: 600_000 }, 'falls back to the line')
})

test('a fabricated quote is still rejected when word timings exist', () => {
  assert.equal(resolveQuote('Dana approved the entire budget personally', oneLongUtterance), null)
})
