/**
 * Saved summary and key points for a recording — one row per recording.
 *
 * Staleness and race safety both ride on `transcript_revisions` (migration
 * 15): notes record the revision they were generated from, so an edit or a
 * re-transcription marks them stale by comparison, and a result that arrives
 * after the transcript moved on cannot overwrite newer notes. That check and
 * the write happen in one transaction, the same discipline `db/chunks.ts`
 * uses for embeddings.
 */
import type { NotesState, NotesStatus, RecordingNotes } from '@shared/notes'
import { getDb } from './index'

interface NotesRow {
  recording_id: string
  notes: string
  model: string
  prompt_version: number
  source_revision: number
  generated_at: string
  status: string
  error: string | null
}

/** The transcript revision a recording is on now, or null if it has never had a transcript. */
export function getTranscriptRevision(recordingId: string): number | null {
  const row = getDb()
    .prepare('SELECT revision FROM transcript_revisions WHERE recording_id = ?')
    .get(recordingId) as { revision: number } | undefined
  return row?.revision ?? null
}

function toState(row: NotesRow | undefined, currentRevision: number | null): NotesState {
  if (!row) {
    return { recordingId: '', status: 'none', notes: null, stale: false, error: null }
  }

  // An empty `notes` column is a status marker written by markGenerating or
  // markFailed — there is nothing to parse and nothing wrong. Only a row that
  // actually holds text we cannot read is corruption, and conflating the two
  // replaced real error messages with "could not be read".
  const hasStoredNotes = row.notes !== ''
  let parsed: { summary: string; keyPoints: RecordingNotes['keyPoints'] } | null = null
  let unreadable = false
  if (hasStoredNotes) {
    try {
      parsed = JSON.parse(row.notes)
    } catch {
      unreadable = true
    }
  }

  const notes: RecordingNotes | null = parsed
    ? {
        recordingId: row.recording_id,
        summary: parsed.summary,
        keyPoints: parsed.keyPoints ?? [],
        model: row.model,
        promptVersion: row.prompt_version,
        transcriptRevision: row.source_revision,
        generatedAt: row.generated_at
      }
    : null

  return {
    recordingId: row.recording_id,
    status: (unreadable ? 'failed' : (row.status as NotesStatus)) satisfies NotesStatus,
    notes,
    stale: notes !== null && currentRevision !== null && currentRevision !== row.source_revision,
    error: unreadable ? 'Saved notes could not be read. Regenerate them.' : row.error
  }
}

/** A recording's notes and whether the transcript has moved on since. Never generates. */
export function getNotes(recordingId: string): NotesState {
  const row = getDb()
    .prepare('SELECT * FROM recording_notes WHERE recording_id = ?')
    .get(recordingId) as NotesRow | undefined
  const state = toState(row, getTranscriptRevision(recordingId))
  return row ? state : { ...state, recordingId }
}

/** Marks a recording as generating, so a reopened page shows the right state. */
export function markGenerating(recordingId: string): void {
  getDb()
    .prepare(
      `INSERT INTO recording_notes (recording_id, notes, model, prompt_version, source_revision, generated_at, status, error)
       VALUES (?, '', '', 0, -1, '', 'generating', NULL)
       ON CONFLICT(recording_id) DO UPDATE SET status = 'generating', error = NULL`
    )
    .run(recordingId)
}

/** Records a failure without touching any notes already saved. */
export function markFailed(recordingId: string, error: string): void {
  getDb()
    .prepare(
      `INSERT INTO recording_notes (recording_id, notes, model, prompt_version, source_revision, generated_at, status, error)
       VALUES (?, '', '', 0, -1, '', 'failed', ?)
       ON CONFLICT(recording_id) DO UPDATE SET status = 'failed', error = excluded.error`
    )
    .run(recordingId, error)
}

/**
 * Saves notes, but only if the transcript is still the one they describe.
 *
 * Returns false when the revision moved while the model was working — the
 * caller's result is stale and must be discarded, not written.
 */
export function saveNotes(
  recordingId: string,
  summary: string,
  keyPoints: RecordingNotes['keyPoints'],
  model: string,
  promptVersion: number,
  expectedRevision: number
): boolean {
  const db = getDb()
  db.exec('BEGIN')
  try {
    if (getTranscriptRevision(recordingId) !== expectedRevision) {
      db.exec('ROLLBACK')
      return false
    }
    db.prepare(
      `INSERT INTO recording_notes (recording_id, notes, model, prompt_version, source_revision, generated_at, status, error)
       VALUES (?, ?, ?, ?, ?, ?, 'ready', NULL)
       ON CONFLICT(recording_id) DO UPDATE SET
         notes = excluded.notes, model = excluded.model, prompt_version = excluded.prompt_version,
         source_revision = excluded.source_revision, generated_at = excluded.generated_at,
         status = 'ready', error = NULL`
    ).run(
      recordingId,
      JSON.stringify({ summary, keyPoints }),
      model,
      promptVersion,
      expectedRevision,
      new Date().toISOString()
    )
    db.exec('COMMIT')
    return true
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Clears a generating/failed marker that holds no notes — used on cancel and at startup. */
/**
 * Puts one recording's row back to a resting state after a run that never
 * finished — cancelled, aborted, or discarded because the transcript moved.
 *
 * A row with no notes yet is only a status marker, so it goes. A row that
 * still holds previously saved notes keeps them and returns to 'ready':
 * `markGenerating` left those notes in place and only flipped the status, so
 * deleting nothing and clearing nothing would strand it on 'generating'
 * until the next startup sweep. Same two statements as
 * `resolveInterruptedNotes`, scoped to one recording.
 */
export function settleUnfinished(recordingId: string): void {
  const db = getDb()
  db.prepare("DELETE FROM recording_notes WHERE recording_id = ? AND notes = ''").run(recordingId)
  db.prepare(
    "UPDATE recording_notes SET status = 'ready', error = NULL WHERE recording_id = ? AND status = 'generating'"
  ).run(recordingId)
}

/**
 * Startup recovery: a `generating` row means the app died mid-job. Reset it to
 * something retryable rather than resuming — never start a long generation
 * just because the app reopened.
 */
export function resolveInterruptedNotes(): number {
  const db = getDb()
  db.prepare("DELETE FROM recording_notes WHERE status = 'generating' AND notes = ''").run()
  const res = db
    .prepare("UPDATE recording_notes SET status = 'ready', error = NULL WHERE status = 'generating'")
    .run()
  return Number(res.changes ?? 0)
}
