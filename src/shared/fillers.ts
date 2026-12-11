/**
 * Filler-word hiding, shared because every surface that renders transcript
 * prose needs the same answer: the reading view, the clipboard copies and the
 * prose exports in `services/transcript-export.ts`.
 *
 * This hides, it does not re-transcribe. The stored `utterances`/`words` rows
 * keep every word the engine produced, so the setting is reversible and the
 * per-word timings that drive playback highlighting stay correct. Neither
 * engine could do it at recognition time anyway — whisper.cpp has
 * `--suppress-regex` but `parakeet-cli` has no equivalent, and a suppressed
 * word would be gone for good.
 *
 * The list is deliberately conservative. A filter that eats a meaningful word
 * is worse than one that leaves a few fillers behind, so backchannels that
 * *answer* a question ("uh-huh", "mm-hmm") are never dropped, and neither are
 * interjections that carry attitude ("ah", "oh", "wow").
 */

const FILLERS = new Set([
  'um', 'umm', 'ummm', 'uhm', 'uhmm',
  'uh', 'uhh', 'uhhh',
  'er', 'err', 'erm', 'ermm',
  'hm', 'hmm', 'hmmm',
  'mm', 'mmm'
])

/**
 * Agreement and refusal, not hesitation — these are answers. Checked before
 * FILLERS so a hyphen lost to some other normalization cannot turn
 * "mm-hmm" into a dropped "mm".
 */
const BACKCHANNELS = new Set([
  'uh-huh', 'uhhuh', 'uh-uh', 'uhuh',
  'mm-hmm', 'mmhmm', 'mhm', 'mmhm',
  'huh'
])

/** Punctuation around a word, but not inside it: `mm-hmm` and `don't` stay whole. */
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu

const SENTENCE_END = /[.!?]$/

export function isFillerWord(token: string): boolean {
  const core = token.replace(EDGE_PUNCTUATION, '').toLowerCase()
  if (!core) return false
  if (BACKCHANNELS.has(core)) return false
  return FILLERS.has(core)
}

/** Drops filler entries from a word list, keeping every other word untouched. */
export function withoutFillerWords<T extends { text: string }>(words: T[]): T[] {
  return words.filter((word) => !isFillerWord(word.text))
}

/**
 * Removes filler words from a line of prose, repairing the punctuation they
 * leave behind: a dropped "um." hands its full stop back to the word before
 * it, a doubled comma collapses, and a sentence that lost its first word is
 * capitalized again.
 *
 * Returns an empty string when the line was nothing but fillers; callers skip
 * those rather than render a blank line.
 */
export function withoutFillerText(text: string): string {
  const tokens = text.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return ''

  const kept: string[] = []
  let pendingEnd: string | null = null
  let firstWasDropped = false

  for (const token of tokens) {
    if (!isFillerWord(token)) {
      kept.push(token)
      continue
    }
    if (kept.length === 0) firstWasDropped = true
    // A dropped word must not take the sentence's end with it.
    const end = SENTENCE_END.exec(token.replace(/["')\]]+$/, ''))
    if (end) pendingEnd = end[0]
  }

  if (kept.length === 0) return ''

  if (pendingEnd) {
    const last = kept[kept.length - 1]
    if (!SENTENCE_END.test(last.replace(/["')\]]+$/, ''))) {
      kept[kept.length - 1] = last.replace(/[,;:]+$/, '') + pendingEnd
    }
  }

  let result = kept.join(' ')
  // "I think , um" style leftovers, and a comma that now opens the line.
  result = result.replace(/\s+([,.;:!?])/g, '$1').replace(/([,;:])\1+/g, '$1').replace(/^[,;:]\s*/, '')
  if (firstWasDropped) result = result.charAt(0).toUpperCase() + result.slice(1)
  return result.trim()
}
