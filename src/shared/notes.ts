/**
 * Recording notes — a saved summary and key points, so returning to a
 * recording does not mean re-reading its transcript.
 *
 * Generated once from the whole transcript by the user's own Ollama chat
 * model, then stored with the recording and shown instantly on every later
 * visit. Compiled into both main and renderer, so nothing Electron-specific
 * belongs here.
 */

/**
 * One key point, already resolved to a time range.
 *
 * The time range is derived by searching the transcript for `quote`, not from
 * anything the model said about where it came from: the Step 0 spike found
 * local models quote accurately but misattribute, because a quote routinely
 * spans several utterances. See `docs/benchmarks/notes-spike.md`.
 */
export interface NoteKeyPoint {
  /** The point itself, in the model's words. */
  point: string
  /** The verbatim transcript passage supporting it — proof of source, not of interpretation. */
  quote: string
  /** Start of the first utterance the quote touches. */
  startMs: number
  /** End of the last utterance the quote touches. */
  endMs: number
}

/** A recording's saved notes. */
export interface RecordingNotes {
  recordingId: string
  summary: string
  keyPoints: NoteKeyPoint[]
  /** Which chat model wrote these, shown alongside them. */
  model: string
  /** Bumped when the prompt changes, so old notes can be told apart from new. */
  promptVersion: number
  /** The `transcript_revisions` value these were generated from — the basis for staleness. */
  transcriptRevision: number
  /** ISO timestamp. */
  generatedAt: string
}

/**
 * Where a recording's notes are in their own lifecycle — independent of
 * `TranscriptStatus` and `SpeakerStatus`, the same way those are independent
 * of each other.
 */
export type NotesStatus = 'none' | 'generating' | 'ready' | 'failed'

/** Everything the Summary tab needs in one read. */
export interface NotesState {
  recordingId: string
  status: NotesStatus
  /** Present whenever notes have ever been saved, including while regenerating and when stale. */
  notes: RecordingNotes | null
  /**
   * The transcript has changed since `notes` were generated. They stay
   * readable — the user decides when to spend the time regenerating.
   */
  stale: boolean
  /** Why the last attempt failed, for the retry state. Never carries transcript text. */
  error: string | null
}

/**
 * Below this, a summary is noise — there is nothing to condense and the tab
 * should stay hidden rather than offer to generate one.
 */
export const MIN_TRANSCRIPT_WORDS = 40

/**
 * How many words a transcript holds, for the floor above.
 *
 * Shared so the renderer's "is this worth summarizing" check and the main
 * process's guard cannot drift apart and disagree about whether a recording
 * qualifies.
 */
export function countTranscriptWords(utterances: ReadonlyArray<{ text: string }>): number {
  let words = 0
  for (const utterance of utterances) {
    words += utterance.text.split(/\s+/).filter(Boolean).length
  }
  return words
}

/** Bumped whenever the prompt or the expected response shape changes. */
export const NOTES_PROMPT_VERSION = 1
