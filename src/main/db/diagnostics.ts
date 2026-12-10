import { getDb } from './index'

/** Only aggregate status counts leave the database for diagnostics. */
export function getDiagnosticCounts(): Record<string, number> {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS recordings,
      COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS recording_failures,
      COALESCE(SUM(CASE WHEN transcript_status = 'failed' THEN 1 ELSE 0 END), 0) AS transcription_failures,
      COALESCE(SUM(CASE WHEN speaker_status = 'failed' THEN 1 ELSE 0 END), 0) AS speaker_failures
    FROM recordings
  `).get() as { recordings: number; recording_failures: number; transcription_failures: number; speaker_failures: number }
  return {
    recordings: row.recordings,
    recordingFailures: row.recording_failures,
    transcriptionFailures: row.transcription_failures,
    speakerFailures: row.speaker_failures
  }
}
