import type { TranscriptWord } from '@shared/types'

/** Edited text has no new ASR timestamps. Reuse known spans and estimate only where needed. */
export function alignEditedWords(
  previous: readonly TranscriptWord[],
  text: string,
  utteranceStartMs: number,
  utteranceEndMs: number
): TranscriptWord[] {
  const tokens = text.match(/\S+/gu) ?? []
  if (tokens.length === 0) return []

  const estimate = (from: number, to: number, index: number, count: number): TranscriptWord => ({
    text: tokens[index],
    startMs: Math.round(from + ((to - from) * index) / count),
    endMs: Math.round(from + ((to - from) * (index + 1)) / count),
    // The existing word contract uses 1 when a model probability is unknown.
    probability: 1
  })
  const uniform = (): TranscriptWord[] => tokens.map((_, index) =>
    estimate(utteranceStartMs, utteranceEndMs, index, tokens.length))

  if (previous.length === 0) return uniform()
  // The common typo correction keeps every original span exactly, including
  // pauses between words. A corrected word uses the old word's audio slot.
  if (previous.length === tokens.length) {
    return previous.map((word, index) => ({ ...word, text: tokens[index] }))
  }

  // Anchor unchanged words so an insertion or deletion does not shift the
  // timing of the rest of the line. Long edits fall back to bounded work.
  const oldKeys = previous.map((word) => matchKey(word.text))
  const newKeys = tokens.map(matchKey)
  if (previous.length * tokens.length > 2_000_000) return uniform()
  const lengths = Array.from({ length: previous.length + 1 }, () => new Uint32Array(tokens.length + 1))
  for (let oldIndex = previous.length - 1; oldIndex >= 0; oldIndex--) {
    for (let newIndex = tokens.length - 1; newIndex >= 0; newIndex--) {
      lengths[oldIndex][newIndex] = oldKeys[oldIndex] === newKeys[newIndex]
        ? 1 + lengths[oldIndex + 1][newIndex + 1]
        : Math.max(lengths[oldIndex + 1][newIndex], lengths[oldIndex][newIndex + 1])
    }
  }

  const anchors: Array<{ oldIndex: number; newIndex: number }> = []
  let oldIndex = 0
  let newIndex = 0
  while (oldIndex < previous.length && newIndex < tokens.length) {
    if (oldKeys[oldIndex] === newKeys[newIndex]) {
      anchors.push({ oldIndex, newIndex })
      oldIndex++
      newIndex++
    } else if (lengths[oldIndex + 1][newIndex] >= lengths[oldIndex][newIndex + 1]) {
      oldIndex++
    } else {
      newIndex++
    }
  }

  const aligned: TranscriptWord[] = new Array(tokens.length)
  let lastOld = -1
  let lastNew = -1
  for (const anchor of [...anchors, { oldIndex: previous.length, newIndex: tokens.length }]) {
    const newFrom = lastNew + 1
    const newCount = anchor.newIndex - newFrom
    if (newCount > 0) {
      const oldFrom = lastOld + 1
      const hasReplacedWords = oldFrom < anchor.oldIndex
      const from = hasReplacedWords
        ? previous[oldFrom].startMs
        : lastOld >= 0 ? previous[lastOld].endMs : utteranceStartMs
      const to = hasReplacedWords
        ? previous[anchor.oldIndex - 1].endMs
        : anchor.oldIndex < previous.length ? previous[anchor.oldIndex].startMs : utteranceEndMs
      // Insertion between touching spans has no independent audio interval.
      // Approximate the whole line rather than make an unhighlightable 0 ms word.
      if (to <= from && utteranceEndMs > utteranceStartMs) return uniform()
      for (let offset = 0; offset < newCount; offset++) {
        aligned[newFrom + offset] = {
          text: tokens[newFrom + offset],
          startMs: Math.round(from + ((to - from) * offset) / newCount),
          endMs: Math.round(from + ((to - from) * (offset + 1)) / newCount),
          probability: 1
        }
      }
    }
    if (anchor.oldIndex < previous.length) {
      aligned[anchor.newIndex] = { ...previous[anchor.oldIndex], text: tokens[anchor.newIndex] }
    }
    lastOld = anchor.oldIndex
    lastNew = anchor.newIndex
  }
  return aligned
}

function matchKey(token: string): string {
  const lower = token.toLowerCase()
  return lower.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '') || lower
}
