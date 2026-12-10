import { app } from 'electron'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { initDb, closeDb } from '../src/main/db/index'
import {
  createRecording,
  getRecording,
  setRecordingDuration,
  setRecordingMarkers,
  setRecordingSourcePath,
  setRecordingStatus,
  setTranscriptComplete
} from '../src/main/db/recordings'
import { getUtterances, saveTranscript } from '../src/main/db/transcript'
import { recordingMediaDir } from '../src/main/services/storage'
import { WavWriter } from '../src/main/services/wav-writer'
import { importOneBundle, readManifest, writeBundle } from '../src/main/services/bundle'

const root = process.env.SONASCRIBE_BUNDLE_TEST_ROOT
if (!root) throw new Error('Missing isolated fixture root')
const sourceProfile = join(root, 'source')
const targetProfile = join(root, 'target')
const backup = join(root, 'backup')

async function digest(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

void (async () => {
try {
  await mkdir(sourceProfile, { recursive: true })
  await mkdir(targetProfile, { recursive: true })
  await mkdir(backup, { recursive: true })
  app.setPath('userData', sourceProfile)
  await app.whenReady()
  initDb()

  const recording = createRecording({ title: 'Restore fixture', source: 'recorded', sourcePath: null })
  const sourceAudio = join(recordingMediaDir(recording.id), 'recording.wav')
  const writer = new WavWriter(sourceAudio, 48000)
  await writer.write(Buffer.alloc(96000, 4))
  await writer.close()
  setRecordingSourcePath(recording.id, sourceAudio)
  setRecordingDuration(recording.id, 1000)
  setRecordingStatus(recording.id, 'ready')
  setRecordingMarkers(recording.id, [{
    id: randomUUID(), timeMs: 500, label: 'Review', color: '#e5a43b', notes: 'Keep this note'
  }], 1000)
  saveTranscript(recording.id, [{
    startMs: 100, endMs: 700, text: 'Restore this transcript', confidence: 1,
    words: [{ text: 'Restore', startMs: 100, endMs: 300, probability: 1 },
      { text: 'this', startMs: 300, endMs: 450, probability: 1 },
      { text: 'transcript', startMs: 450, endMs: 700, probability: 1 }]
  }])
  setTranscriptComplete(recording.id, 'tiny.en', 'en', 'Restore this transcript')

  const source = getRecording(recording.id)!
  const folder = await writeBundle(source, backup)
  const manifest = await readManifest(folder)
  assert.ok(manifest)
  assert.equal(manifest.formatVersion, 2)
  assert.equal(manifest.audio?.sha256, await digest(sourceAudio))
  closeDb()

  app.setPath('userData', targetProfile)
  initDb()
  const badHash = { ...manifest, audio: { ...manifest.audio!, sha256: '0'.repeat(64) } }
  await assert.rejects(importOneBundle(folder, badHash), /SHA-256/)
  assert.equal(getRecording(recording.id), null)

  // An interrupted prior restore may have copied audio but not committed its
  // database row. The next attempt must reuse identical audio safely.
  const targetAudio = join(recordingMediaDir(recording.id), 'recording.wav')
  await copyFile(join(folder, 'recording.wav'), targetAudio)
  const missingSpeaker = { ...manifest,
    utterances: manifest.utterances.map((utterance) => ({ ...utterance, speakerId: randomUUID() })) }
  await assert.rejects(importOneBundle(folder, missingSpeaker))
  assert.equal(getRecording(recording.id), null, 'recording row must roll back with transcript')
  assert.equal(await digest(targetAudio), await digest(sourceAudio))

  await importOneBundle(folder, manifest)
  const restored = getRecording(recording.id)
  assert.equal(restored?.status, 'ready')
  assert.equal(restored?.markers[0]?.notes, 'Keep this note')
  assert.equal(restored?.transcriptStatus, 'ready')
  assert.equal(getUtterances(recording.id)[0]?.text, 'Restore this transcript')
  assert.equal(await digest(targetAudio), await digest(sourceAudio))
  closeDb()
  console.log('PASS bundle v2 checksum, interrupted restore resume, atomic transcript and audio preservation')
  app.quit()
} catch (error) {
  console.error(error)
  closeDb()
  app.exit(1)
}
})()
