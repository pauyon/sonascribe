import test from 'node:test'
import assert from 'node:assert/strict'
import { isFillerWord, withoutFillerText, withoutFillerWords } from '../../src/shared/fillers.ts'

test('a filler is matched whole, never as part of a real word', () => {
  assert.equal(isFillerWord('um'), true)
  assert.equal(isFillerWord('Um,'), true)
  assert.equal(isFillerWord('uh'), true)
  assert.equal(isFillerWord('"Er..."'), true)
  // The whole point of matching on the token: these are ordinary words.
  assert.equal(isFillerWord('umbrella'), false)
  assert.equal(isFillerWord('summary'), false)
  assert.equal(isFillerWord('summer'), false)
  assert.equal(isFillerWord('her'), false)
  assert.equal(isFillerWord(''), false)
})

test('backchannels are answers, not hesitation, and are never hidden', () => {
  for (const word of ['uh-huh', 'Uh-huh,', 'mm-hmm', 'mhm', 'uh-uh', 'huh']) {
    assert.equal(isFillerWord(word), false, `${word} should survive`)
  }
  assert.equal(withoutFillerText('Uh-huh, that works for me.'), 'Uh-huh, that works for me.')
  assert.equal(withoutFillerText('Mm-hmm.'), 'Mm-hmm.')
})

test('removing a filler repairs the punctuation it leaves behind', () => {
  assert.equal(withoutFillerText('Um, I think we should ship it.'), 'I think we should ship it.')
  assert.equal(withoutFillerText('So uh the thing is, um, we need more time.'), 'So the thing is, we need more time.')
  // The dropped word carried the full stop; the line keeps it.
  assert.equal(withoutFillerText('I think, um.'), 'I think.')
  assert.equal(withoutFillerText('Er... maybe?'), 'Maybe?')
})

test('a line that was nothing but fillers comes back empty for the caller to drop', () => {
  assert.equal(withoutFillerText('Um. Uh. Um.'), '')
  assert.equal(withoutFillerText('uh'), '')
  assert.equal(withoutFillerText(''), '')
  assert.equal(withoutFillerText('   '), '')
})

test('ordinary text is returned unchanged, apostrophes and all', () => {
  const text = "Don't worry about the umbrella in the summary."
  assert.equal(withoutFillerText(text), text)
  assert.equal(withoutFillerText("Don't uh worry about it."), "Don't worry about it.")
})

test('interjections that carry meaning are left alone', () => {
  assert.equal(withoutFillerText('Ah, I see what you mean.'), 'Ah, I see what you mean.')
  assert.equal(withoutFillerText('Oh! That explains it.'), 'Oh! That explains it.')
})

test('word lists keep every non-filler entry and its timings', () => {
  const words = [
    { text: 'Um,', startMs: 0, endMs: 100 },
    { text: 'hello', startMs: 100, endMs: 400 },
    { text: 'uh', startMs: 400, endMs: 450 },
    { text: 'world', startMs: 450, endMs: 800 },
    { text: 'uh-huh', startMs: 800, endMs: 900 }
  ]
  const kept = withoutFillerWords(words)
  assert.deepEqual(kept.map((w) => w.text), ['hello', 'world', 'uh-huh'])
  // Timings must survive untouched: they drive playback highlighting.
  assert.equal(kept[0].startMs, 100)
  assert.equal(kept[1].endMs, 800)
})
