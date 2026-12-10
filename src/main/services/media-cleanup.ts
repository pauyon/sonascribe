import { getMediaRoot } from './storage'
import { getLibraryId } from '../db/settings'
import { removeKnownRecordingMedia } from './safe-media-delete'

/**
 * Removes known audio files after an explicit recording deletion.
 *
 * Retried briefly because a sidecar cancelled a moment earlier may still hold
 * the file open, and Windows refuses to delete an open file rather than
 * deferring it the way Unix does. A few hundred milliseconds is enough for a
 * killed process to release its handles.
 *
 * Unknown files and directories are retained for recovery.
 */
export async function deleteRecordingMedia(recordingId: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await removeKnownRecordingMedia(getMediaRoot(), recordingId, getLibraryId())
      return
    } catch (err) {
      if (attempt === 3) {
        console.warn(`[media] could not safely remove ${recordingId}:`, err)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}
