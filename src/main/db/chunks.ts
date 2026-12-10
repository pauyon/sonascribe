import { randomUUID } from 'node:crypto'
import { getDb } from './index'

/**
 * Chunk embedding rows, for offline semantic search over transcripts.
 *
 * Replaced wholesale per recording (see `replaceChunksForRecording`) rather
 * than patched incrementally — `saveTranscript`/`saveSpeakerMergedTranscript`
 * already delete and re-insert every utterance with fresh ids on each run, so
 * there is nothing stable to patch against.
 */

export interface ChunkForSearch {
  id: string
  recordingId: string
  recordingTitle: string
  startMs: number
  endMs: number
  text: string
  // node:sqlite represents a BLOB column as a Uint8Array, not a Node Buffer.
  embedding: Uint8Array
  modelId: string
}

interface ChunkForSearchRow {
  id: string
  recording_id: string
  recording_title: string
  start_ms: number
  end_ms: number
  text: string
  embedding: Uint8Array
  model_id: string
}

function toChunk(row: ChunkForSearchRow): ChunkForSearch {
  return {
    id: row.id,
    recordingId: row.recording_id,
    recordingTitle: row.recording_title,
    startMs: row.start_ms,
    endMs: row.end_ms,
    text: row.text,
    embedding: row.embedding,
    modelId: row.model_id
  }
}

/** Chunks to search against — one recording's, or every recording's when `recordingId` is omitted. */
export function listChunksForSearch(recordingId?: string): ChunkForSearch[] {
  const db = getDb()
  const base = `SELECT c.id, c.recording_id, r.title AS recording_title, c.start_ms, c.end_ms,
                       c.text, c.embedding, c.model_id
                  FROM chunk_embeddings c
                  JOIN recordings r ON r.id = c.recording_id`
  const rows = (
    recordingId
      ? db.prepare(`${base} WHERE c.recording_id = ?`).all(recordingId)
      : db.prepare(base).all()
  ) as unknown as ChunkForSearchRow[]
  return rows.map(toChunk)
}

export function getTranscriptRevision(recordingId: string): number | null {
  const row = getDb().prepare('SELECT revision FROM transcript_revisions WHERE recording_id = ?')
    .get(recordingId) as { revision: number } | undefined
  return row?.revision ?? null
}

/** Replaces every chunk for a recording in one transaction — old rows gone, new ones in. */
export function replaceChunksForRecording(
  recordingId: string,
  chunks: Array<{ startMs: number; endMs: number; text: string; embedding: Uint8Array; modelId: string }>,
  expectedRevision?: number
): boolean {
  const db = getDb()
  db.exec('BEGIN')
  try {
    if (expectedRevision !== undefined && getTranscriptRevision(recordingId) !== expectedRevision) {
      db.exec('ROLLBACK')
      return false
    }
    db.prepare('DELETE FROM chunk_embeddings WHERE recording_id = ?').run(recordingId)

    const insert = db.prepare(
      `INSERT INTO chunk_embeddings (id, recording_id, start_ms, end_ms, text, embedding, model_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    const now = Date.now()
    for (const chunk of chunks) {
      insert.run(
        randomUUID(),
        recordingId,
        chunk.startMs,
        chunk.endMs,
        chunk.text,
        chunk.embedding,
        chunk.modelId,
        now
      )
    }

    db.exec('COMMIT')
    return true
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Chunk count and how many distinct recordings have at least one — drives the Settings "N chunks indexed" line. */
export function getChunkIndexStats(modelId: string, legacyModelId: string): { chunkCount: number; indexedRecordings: number } {
  const db = getDb()
  const row = db
    .prepare(
      'SELECT COUNT(*) AS chunk_count, COUNT(DISTINCT recording_id) AS indexed_recordings FROM chunk_embeddings WHERE model_id IN (?, ?)'
    )
    .get(modelId, legacyModelId) as unknown as { chunk_count: number; indexed_recordings: number }
  return { chunkCount: row.chunk_count, indexedRecordings: row.indexed_recordings }
}
