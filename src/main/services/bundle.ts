import { createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Recording } from '@shared/types'
import { getRecording, listRecordings } from '../db/recordings'
import { insertBundleAtomically } from '../db/bundle-import'
import { listSpeakers } from '../db/speakers'
import { getUtterances } from '../db/transcript'
import { recordingMediaDir } from './storage'
import { safeFileName } from './transcript-export'
import { emit } from '../ipc/events'
import { showOpenDialog } from './dialogs'
import { readWavInfo } from './wav'
import { BUNDLE_FORMAT_VERSION, parseBundleManifest, type BundleManifest } from './bundle-validation'

/**
 * Export/import of a full recording — audio plus everything the app knows
 * about it (markers and their notes, cuts, the complete transcript down to
 * per-word timing, and speakers) — as a plain folder, for moving a
 * recording (or the whole library) to another machine.
 *
 * A folder rather than a zip: this app has a deliberate zero-new-dependency
 * stance (`node:sqlite` over better-sqlite3, sidecars over linked libraries,
 * see CLAUDE.md), and Node has no built-in ZIP writer — a folder gets the
 * same "one thing to copy/cloud-sync" result without pulling in a library
 * just for this. `exportAudio`/`exportTranscript` in transcript-export.ts
 * remain the "just the audio" / "just readable text" escape hatches; this is
 * the "everything, round-trippable" one.
 *
 * IDs (recording, speaker, utterance) are preserved on import rather than
 * regenerated — they're UUIDs, so a collision is effectively impossible, and
 * preserving them is what makes re-importing the same bundle idempotent
 * (recognized as already present) instead of silently duplicating rows.
 */

const MANIFEST_FILE = 'manifest.json'
const AUDIO_FILE = 'recording.wav'
const FORMAT_VERSION = BUNDLE_FORMAT_VERSION
function buildManifest(recording: Recording, audio: { bytes: number; sha256: string }): BundleManifest {
  const speakers = listSpeakers(recording.id)
  const utterances = getUtterances(recording.id)
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: Date.now(),
    audio,
    recording: {
      id: recording.id,
      title: recording.title,
      createdAt: recording.createdAt,
      durationMs: recording.durationMs,
      source: recording.source,
      cuts: recording.cuts,
      markers: recording.markers,
      modelId: recording.modelId,
      language: recording.language,
      transcriptPreview: recording.transcriptPreview,
      transcriptStatus: recording.transcriptStatus === 'ready' ? 'ready' : 'none',
      speakerStatus: recording.speakerStatus === 'ready' ? 'ready' : 'none'
    },
    speakers: speakers.map((s) => ({
      id: s.id,
      clusterId: s.clusterId,
      displayName: s.displayName,
      color: s.color
    })),
    utterances: utterances.map((u) => ({
      id: u.id,
      startMs: u.startMs,
      endMs: u.endMs,
      text: u.text,
      confidence: u.confidence,
      speakerId: u.speaker?.id ?? null,
      words: u.words
    }))
  }
}

async function hashAudio(path: string): Promise<{ bytes: number; sha256: string }> {
  const info = await stat(path)
  if (!info.isFile() || info.size === 0) throw new Error('Bundle audio is missing or empty')
  const hash = createHash('sha256')
  let bytes = 0
  for await (const block of createReadStream(path)) {
    hash.update(block)
    bytes += block.length
  }
  if (bytes !== info.size) throw new Error('Bundle audio changed while it was being read')
  return { bytes, sha256: hash.digest('hex') }
}

/** Writes one recording's bundle folder inside `destFolder`, returning the bundle folder's own path. */
export async function writeBundle(recording: Recording, destFolder: string): Promise<string> {
  if (!recording.sourcePath) throw new Error(`"${recording.title}" has no audio to export yet`)
  const folder = join(destFolder, `${safeFileName(recording.title, 'recording')}-${recording.id}`)
  // Refuse to overwrite an older backup. The manifest is written last, so an
  // interrupted export cannot masquerade as a complete bundle.
  await mkdir(folder)
  const sourceIntegrity = await hashAudio(recording.sourcePath)
  const audioDest = join(folder, AUDIO_FILE)
  await copyFile(recording.sourcePath, audioDest, constants.COPYFILE_EXCL)
  const copiedIntegrity = await hashAudio(audioDest)
  if (copiedIntegrity.sha256 !== sourceIntegrity.sha256 || copiedIntegrity.bytes !== sourceIntegrity.bytes) {
    throw new Error('Exported audio did not match its source; the incomplete folder was retained')
  }
  await writeFile(join(folder, MANIFEST_FILE), JSON.stringify(buildManifest(recording, copiedIntegrity), null, 2), {
    encoding: 'utf8', flag: 'wx'
  })
  return folder
}

/** Prompts for a destination, then writes one recording's bundle there. Returns null if the dialog was cancelled. */
export async function exportRecordingBundle(recordingId: string): Promise<{ path: string } | null> {
  const recording = getRecording(recordingId)
  if (!recording) throw new Error('Recording not found')
  if (!recording.sourcePath) throw new Error('This recording has no audio yet')

  const result = await showOpenDialog({
    title: 'Choose a folder to export into',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return null

  const path = await writeBundle(recording, result.filePaths[0])
  return { path }
}

/**
 * Prompts for a destination, then writes every recording that has audio as
 * its own bundle folder inside it, plus a purely informational summary file
 * import never reads — import auto-detects a library export by shape (a
 * folder of subfolders that each have their own manifest), not by this file.
 */
export async function exportLibraryBundle(): Promise<{ path: string; count: number } | null> {
  const result = await showOpenDialog({
    title: 'Choose a folder to export your library into',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const destFolder = result.filePaths[0]

  const recordings = listRecordings().filter((r) => r.sourcePath)
  for (const recording of recordings) {
    await writeBundle(recording, destFolder)
  }
  await writeFile(
    join(destFolder, 'sonascribe-library-export.json'),
    JSON.stringify(
      { exportedAt: Date.now(), count: recordings.length, titles: recordings.map((r) => r.title) },
      null,
      2
    ),
    'utf8'
  )

  return { path: destFolder, count: recordings.length }
}

export async function readManifest(folder: string): Promise<BundleManifest | null> {
  try {
    const manifestPath = join(folder, MANIFEST_FILE)
    if ((await stat(manifestPath)).size > 50_000_000) return null
    const raw = await readFile(manifestPath, 'utf8')
    return parseBundleManifest(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

/** Copies the bundle's audio into place and recreates its DB rows. Assumes the id isn't already present — callers check that first. */
export async function importOneBundle(folder: string, manifest: BundleManifest): Promise<void> {
  const audioSource = join(folder, AUDIO_FILE)
  const sourceIntegrity = await hashAudio(audioSource)
  if (manifest.formatVersion === 2 &&
      (manifest.audio?.sha256 !== sourceIntegrity.sha256 || manifest.audio.bytes !== sourceIntegrity.bytes)) {
    throw new Error('Bundle audio failed its SHA-256 or size check')
  }
  const wav = await readWavInfo(audioSource)
  if (wav.dataBytes === 0 || wav.bitsPerSample !== 16) throw new Error('Bundle audio is not a usable PCM WAV')
  if ((await stat(audioSource)).size < wav.dataOffset + wav.dataBytes) {
    throw new Error('Bundle WAV is truncated')
  }
  if (manifest.recording.durationMs !== null &&
      Math.abs(manifest.recording.durationMs - wav.durationMs) > 1000) {
    throw new Error('Bundle duration does not match its audio')
  }
  const dir = recordingMediaDir(manifest.recording.id)
  const audioDest = join(dir, AUDIO_FILE)
  const staging = join(dir, `.incoming-${randomUUID()}.wav`)
  try {
    await copyFile(audioSource, staging, constants.COPYFILE_EXCL)
    const copied = await hashAudio(staging)
    if (copied.sha256 !== sourceIntegrity.sha256 || copied.bytes !== sourceIntegrity.bytes) {
      throw new Error('Restored audio did not match its bundle')
    }
    try {
      // Hard-link creation is atomic and exclusive; an existing destination
      // is never replaced. Both names live on the same volume.
      await link(staging, audioDest)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const destInfo = await lstat(audioDest)
        if (!destInfo.isFile() || destInfo.isSymbolicLink()) {
          throw new Error('Existing destination is not a regular audio file')
        }
        const existing = await hashAudio(audioDest)
        if (existing.sha256 !== sourceIntegrity.sha256 || existing.bytes !== sourceIntegrity.bytes) {
          throw new Error('A different audio file already exists for this recording ID')
        }
      } else if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        // Some removable and cloud-backed filesystems do not support hard
        // links. Exclusive copy is slower but still refuses overwrites.
        await copyFile(staging, audioDest, constants.COPYFILE_EXCL)
        const copiedDest = await hashAudio(audioDest)
        if (copiedDest.sha256 !== sourceIntegrity.sha256 || copiedDest.bytes !== sourceIntegrity.bytes) {
          throw new Error('Restored audio did not match after copying to its final location')
        }
      } else {
        throw error
      }
    }
  } finally {
    await unlink(staging).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') console.warn('[bundle] could not remove staging audio:', error)
    })
  }

  insertBundleAtomically({
    id: manifest.recording.id,
    title: manifest.recording.title,
    createdAt: manifest.recording.createdAt,
    durationMs: manifest.recording.durationMs,
    source: manifest.recording.source,
    sourcePath: audioDest,
    cuts: manifest.recording.cuts,
    markers: manifest.recording.markers,
    transcriptStatus: manifest.recording.transcriptStatus,
    modelId: manifest.recording.modelId,
    language: manifest.recording.language,
    transcriptPreview: manifest.recording.transcriptPreview,
    speakerStatus: manifest.recording.speakerStatus
  }, manifest.speakers, manifest.utterances)

  const updated = getRecording(manifest.recording.id)
  if (updated) emit('recording:updated', updated)
}

export interface ImportBundleResult {
  imported: number
  skipped: number
  errors: string[]
}

/**
 * Prompts for a folder, then imports whatever's there — a single bundle
 * (manifest.json directly inside) or a library export (a folder of
 * subfolders that each look like one), detected by shape rather than
 * requiring the caller to say which. A subfolder without a valid manifest is
 * silently ignored (an arbitrary folder can contain anything); one bundle
 * failing partway through is recorded in `errors` rather than aborting the
 * rest of a batch.
 */
export async function importBundle(): Promise<ImportBundleResult | null> {
  const result = await showOpenDialog({
    title: 'Choose a recording (or library export) folder',
    properties: ['openDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const sourceFolder = result.filePaths[0]

  const summary: ImportBundleResult = { imported: 0, skipped: 0, errors: [] }
  const direct = await readManifest(sourceFolder)
  const candidates: Array<{ folder: string; manifest: BundleManifest }> = []
  if (direct) {
    candidates.push({ folder: sourceFolder, manifest: direct })
  } else {
    const entries = await readdir(sourceFolder, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const folder = join(sourceFolder, entry.name)
      const manifest = await readManifest(folder)
      if (manifest) candidates.push({ folder, manifest })
    }
  }
  if (candidates.length === 0) {
    summary.errors.push('No recording bundle was found in that folder.')
    return summary
  }

  for (const { folder, manifest } of candidates) {
    if (getRecording(manifest.recording.id)) {
      summary.skipped++
      continue
    }
    try {
      await importOneBundle(folder, manifest)
      summary.imported++
    } catch (err) {
      summary.errors.push(`${manifest.recording.title || folder}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return summary
}
