/**
 * Engine-neutral transcription types.
 *
 * Two ASR engines are supported — whisper.cpp and Parakeet — and everything
 * downstream (segment grouping, persistence) works on this shape rather than
 * on either engine's native output. Adding a third engine means writing one
 * runner, not touching the pipeline.
 */

import type { AsrEngine } from '@shared/models'
import type { ActiveAsrBackend, AsrBackend, AsrResourceProfile } from '@shared/ipc'
import { SidecarProcessError } from './process'

/** A word with timings, assembled from whichever sub-word units the engine emits. */
export interface TranscriptWord {
  text: string
  startMs: number
  endMs: number
  /** Model confidence 0..1 for this word. */
  probability: number
}

export interface TranscriptSegment {
  startMs: number
  endMs: number
  text: string
  words: TranscriptWord[]
  /** Mean word probability across the segment. */
  confidence: number | null
}

export interface TranscriptionResult {
  /** Detected language, or null when the engine does not report one. */
  language: string | null
  segments: TranscriptSegment[]
}

export interface TranscribeOptions {
  wavPath: string
  modelPath: string
  /** Language hint. Ignored by engines that always auto-detect. */
  language: string
  backend: AsrBackend
  acceleratorDir: string | null
  resourceProfile: AsrResourceProfile
  onBackendUsed?: (backend: ActiveAsrBackend) => void
  threads?: number
  /**
   * Fractional progress 0..1, or null when the engine reports none. Parakeet's
   * CLI prints no progress, so its jobs are indeterminate per-window; the
   * caller that splits a long file into windows derives an overall fraction
   * from how many windows have finished instead.
   */
  onProgress?: (fraction: number | null) => void
  signal?: AbortSignal
}

/**
 * Thrown by any engine runner; carries the tail of the child's stderr.
 *
 * Alias of the shared `SidecarProcessError` (see `process.ts`) — kept under
 * this name because `jobs.ts` does `err instanceof TranscriptionError`.
 */
export { SidecarProcessError as TranscriptionError }

/**
 * Groups engine words into segments on pauses.
 *
 * Parakeet emits one flat token stream with no segmentation of its own.
 * Rather than hand the rest of the app a single enormous segment, split on
 * silence — this is what turns into paragraphs for display
 * (`TranscriptPanel.tsx`'s `paragraphize`) and into separately-timestamped
 * rows in the `utterances` table.
 */
export function groupWordsIntoSegments(
  words: TranscriptWord[],
  maxGapMs = 800
): TranscriptSegment[] {
  const segments: TranscriptSegment[] = []
  let current: TranscriptWord[] = []

  const flush = (): void => {
    if (current.length === 0) return
    const text = current
      .map((w) => w.text)
      .join(' ')
      // Punctuation arrives as its own token; pull it back onto the word before.
      .replace(/\s+([,.!?;:])/g, '$1')
      .trim()
    segments.push({
      startMs: current[0].startMs,
      endMs: current[current.length - 1].endMs,
      text,
      words: current,
      confidence: current.reduce((sum, w) => sum + w.probability, 0) / current.length
    })
    current = []
  }

  for (const word of words) {
    const previous = current[current.length - 1]
    if (previous && word.startMs - previous.endMs > maxGapMs) flush()
    current.push(word)
  }
  flush()

  return segments
}

/** Which sidecar binary an engine runs. */
export function engineSidecar(engine: AsrEngine): 'whisper-cli' | 'parakeet-cli' {
  return engine === 'parakeet' ? 'parakeet-cli' : 'whisper-cli'
}
