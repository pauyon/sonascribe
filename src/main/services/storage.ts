import { existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { defaultMediaPath, within } from '../paths'
import {
  getLibraryId,
  getMediaRoot as getConfiguredMediaRoot,
  getMediaRootLayout,
  setMediaLocation
} from '../db/settings'
import { listRecordings, setRecordingSourcePath } from '../db/recordings'
import { canAdoptLegacyRoot, ensureOwnedMediaRoot, mediaRootsOverlap, MEDIA_MARKER, MEDIA_SUBDIR, RECORDING_ID } from './media-ownership'
import { moveVerifiedMediaDir } from './verified-media-move'

/**
 * Where recordings' audio files live on disk, and how that location is
 * changed.
 *
 * Defaults to `<userData>/media`, but a user can point this at any folder —
 * a bigger drive, a synced folder, wherever. The database itself always
 * stays under `<userData>`; only the audio moves. `db/settings.ts` holds just
 * the pointer (or null for the default); this module is what actually reads
 * it, and the only place allowed to move files and change it together.
 */

function ensure(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

export function getMediaRoot(): string {
  const configured = getConfiguredMediaRoot()
  if (!configured) return ensureOwnedMediaRoot(defaultMediaPath(), getLibraryId(), true)
  const layout = getMediaRootLayout()
  if (!layout) return ensure(configured) // legacy layout, until startup migration completes
  return ensureOwnedMediaRoot(
    layout === 'owned' ? join(configured, MEDIA_SUBDIR) : configured,
    getLibraryId()
  )
}

export function isDefaultMediaRoot(): boolean {
  return getConfiguredMediaRoot() == null
}

/** Per-recording media directory, holding its one audio file. */
export function recordingMediaDir(recordingId: string): string {
  if (!RECORDING_ID.test(recordingId)) throw new Error('Invalid recording ID for media storage')
  const root = getMediaRoot()
  const dir = ensure(within(root, recordingId))
  if (lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== join(realpathSync(root), recordingId)) {
    throw new Error('Recording media directory escaped the owned root')
  }
  return dir
}

export class RelocateError extends Error {}

/** Upgrade the old direct-folder setting before path repair or a new recording. */
export async function migrateConfiguredMediaRoot(): Promise<void> {
  const configured = getConfiguredMediaRoot()
  if (!configured) {
    ensureOwnedMediaRoot(defaultMediaPath(), getLibraryId(), true)
    return
  }
  if (getMediaRootLayout()) {
    getMediaRoot() // validate the marker on every startup
    return
  }
  const legacyRoot = resolve(configured)
  const recordings = listRecordings()
  const ids = new Set(recordings.map((recording) => recording.id))
  if (existsSync(join(legacyRoot, MEDIA_MARKER))) {
    ensureOwnedMediaRoot(legacyRoot, getLibraryId())
    setMediaLocation(legacyRoot, 'adopted')
    return
  }
  if (canAdoptLegacyRoot(legacyRoot, ids)) {
    ensureOwnedMediaRoot(legacyRoot, getLibraryId(), true)
    setMediaLocation(legacyRoot, 'adopted')
    return
  }

  const ownedRoot = join(legacyRoot, MEDIA_SUBDIR)
  ensureOwnedMediaRoot(ownedRoot, getLibraryId())
  for (const recording of recordings) {
    const oldDir = join(legacyRoot, recording.id)
    const newDir = join(ownedRoot, recording.id)
    if (existsSync(oldDir)) await moveVerifiedMediaDir(oldDir, newDir)
    if (recording.sourcePath && relative(oldDir, recording.sourcePath) === 'recording.wav') {
      const newPath = join(newDir, 'recording.wav')
      if (existsSync(newPath)) setRecordingSourcePath(recording.id, newPath)
    }
  }
  setMediaLocation(legacyRoot, 'owned')
}
/**
 * Moves every recording's media directory into `newRoot`, repoints each
 * moved recording's `source_path` there, then makes `newRoot` the configured
 * root.
 *
 * A recording with no file yet (still importing, or already lost) is skipped
 * rather than failing the whole move — nothing to move for it either way.
 * Each directory is moved with `rename` where possible (instant, same
 * volume) and falls back to copy-then-delete across volumes, the same
 * fallback `fetch-sidecars.mjs` uses for the same reason.
 */
export async function relocateMediaRoot(newRoot: string): Promise<string> {
  const resolvedNew = resolve(newRoot)
  const currentRoot = resolve(getMediaRoot())
  const defaultRoot = resolve(defaultMediaPath())
  const targetRoot = resolvedNew === defaultRoot ? defaultRoot : join(resolvedNew, MEDIA_SUBDIR)
  if (targetRoot === currentRoot) return currentRoot

  if (mediaRootsOverlap(currentRoot, targetRoot)) {
    throw new RelocateError(
      'Choose a folder that is not inside — or a parent of — the current recordings folder.'
    )
  }

  ensureOwnedMediaRoot(targetRoot, getLibraryId(), targetRoot === defaultRoot)

  for (const recording of listRecordings()) {
    const oldDir = join(currentRoot, recording.id)
    const newDir = join(targetRoot, recording.id)

    // Already moved (a previous attempt got partway through), or the file
    // lives somewhere repair-paths.ts hasn't reconciled yet — either way,
    // nothing here to move.
    if (existsSync(oldDir)) await moveVerifiedMediaDir(oldDir, newDir)
    if (recording.sourcePath && relative(oldDir, recording.sourcePath) === 'recording.wav') {
      const newPath = join(newDir, 'recording.wav')
      if (existsSync(newPath)) setRecordingSourcePath(recording.id, newPath)
    }
  }

  // Landing back on the default folder clears the override (stores null)
  // rather than pinning that same path explicitly — so isDefaultMediaRoot()
  // reads true again, and a future change to what "default" means (e.g. a
  // moved userData directory) is still tracked dynamically instead of frozen
  // at whatever it resolved to on this call.
  setMediaLocation(resolvedNew === defaultRoot ? null : resolvedNew, resolvedNew === defaultRoot ? 'adopted' : 'owned')
  return targetRoot
}
