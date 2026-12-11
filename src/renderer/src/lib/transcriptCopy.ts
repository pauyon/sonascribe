import type { Utterance } from '@shared/types'
import { withoutFillerText } from '@shared/fillers'
import { formatDuration } from './format'

/**
 * Plain-text renderings for the clipboard — cheap enough (utterances are
 * already loaded for the page) that these skip an IPC round-trip entirely,
 * unlike `transcript:export`'s file-writing formats.
 */

/**
 * What a copy should contain is what the panel is showing, so each of these
 * takes the filler-word setting and drops the lines it empties.
 */
function lines(utterances: Utterance[], hideFillerWords: boolean): Array<{ u: Utterance; text: string }> {
  return utterances
    .map((u) => ({ u, text: hideFillerWords ? withoutFillerText(u.text) : u.text }))
    .filter((line) => line.text.length > 0)
}

export function copyPlainText(utterances: Utterance[], hideFillerWords = false): string {
  return lines(utterances, hideFillerWords).map((line) => line.text).join('\n\n')
}

export function copyWithTimestamps(utterances: Utterance[], hideFillerWords = false): string {
  return lines(utterances, hideFillerWords).map((line) => `[${formatDuration(line.u.startMs)}] ${line.text}`).join('\n')
}

export function copyWithSpeakers(utterances: Utterance[], hideFillerWords = false): string {
  return lines(utterances, hideFillerWords)
    .map((line) => (line.u.speaker ? `${line.u.speaker.name}: ${line.text}` : line.text))
    .join('\n\n')
}
