import { getDb } from './index'
import { insertRecordingFromBundle, type BundleRecordingInput } from './recordings'
import {
  insertTranscriptFromBundle,
  type BundleSpeakerInput,
  type BundleUtteranceInput
} from './transcript'

/** Commit a restored recording and its transcript together, or neither. */
export function insertBundleAtomically(
  recording: BundleRecordingInput,
  speakers: BundleSpeakerInput[],
  utterances: BundleUtteranceInput[]
): void {
  const db = getDb()
  db.exec('BEGIN')
  try {
    insertRecordingFromBundle(recording)
    if (speakers.length || utterances.length) {
      insertTranscriptFromBundle(recording.id, speakers, utterances)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
