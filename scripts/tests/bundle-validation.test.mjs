import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBundleManifest } from '../../src/main/services/bundle-validation.ts'

const id = '12aa1111-2222-4333-8444-555555555555'
const sha256 = 'a'.repeat(64)
const valid = () => ({
  formatVersion: 2,
  exportedAt: 1,
  audio: { bytes: 82, sha256 },
  recording: {
    id, title: 'Fixture', createdAt: 1, durationMs: 1, source: 'recorded',
    cuts: [], markers: [], modelId: null, language: null, transcriptPreview: null,
    transcriptStatus: 'ready', speakerStatus: 'none'
  },
  speakers: [],
  utterances: [{
    id: '12aa1111-2222-4333-8444-555555555556', startMs: 0, endMs: 1,
    text: 'one', confidence: 1, speakerId: null,
    words: [{ text: 'one', startMs: 0, endMs: 1, probability: 1 }]
  }]
})

test('bundle manifest accepts legacy v1 and checks v2 audio integrity fields', () => {
  assert.ok(parseBundleManifest(valid()))
  const legacy = valid()
  legacy.formatVersion = 1
  delete legacy.audio
  assert.ok(parseBundleManifest(legacy))
  const badHash = valid()
  badHash.audio.sha256 = '0'
  assert.equal(parseBundleManifest(badHash), null)
  const badSize = valid()
  badSize.audio.bytes = -1
  assert.equal(parseBundleManifest(badSize), null)
})

test('bundle manifest rejects path-like ids, malformed times and transcript data', () => {
  const badId = valid()
  badId.recording.id = '../../outside'
  assert.equal(parseBundleManifest(badId), null)
  const badTime = valid()
  badTime.utterances[0].words[0].endMs = -1
  assert.equal(parseBundleManifest(badTime), null)
  const badWord = valid()
  badWord.utterances[0].words[0].text = null
  assert.equal(parseBundleManifest(badWord), null)
  const badMetadata = valid()
  badMetadata.recording.modelId = { unexpected: true }
  assert.equal(parseBundleManifest(badMetadata), null)
  const badExportTime = valid()
  badExportTime.exportedAt = -1
  assert.equal(parseBundleManifest(badExportTime), null)
})
