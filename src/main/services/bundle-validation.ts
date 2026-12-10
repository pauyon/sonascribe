import type { Cut, Marker, Recording } from '@shared/types'
import type { BundleSpeakerInput, BundleUtteranceInput } from '../db/transcript'

export const BUNDLE_FORMAT_VERSION = 2
const RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const validMs = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

export interface BundleManifest {
  formatVersion: 1 | 2
  exportedAt: number
  audio?: { bytes: number; sha256: string }
  recording: {
    id: string
    title: string
    createdAt: number
    durationMs: number | null
    source: Recording['source']
    cuts: Cut[]
    markers: Marker[]
    modelId: string | null
    language: string | null
    transcriptPreview: string | null
    transcriptStatus: 'ready' | 'none'
    speakerStatus: 'ready' | 'none'
  }
  speakers: BundleSpeakerInput[]
  utterances: BundleUtteranceInput[]
}

/** A bundle is user-selected but remains untrusted input until every field is checked. */
export function parseBundleManifest(value: unknown): BundleManifest | null {
  if (typeof value !== 'object' || value === null) return null
  const parsed = value as BundleManifest
  const recording = parsed.recording
  if ((parsed.formatVersion !== 1 && parsed.formatVersion !== 2) ||
      !validMs(parsed.exportedAt) ||
      !recording || !RECORDING_ID.test(recording.id ?? '') ||
      typeof recording.title !== 'string' ||
      !Array.isArray(recording.cuts) || !Array.isArray(recording.markers) ||
      !Array.isArray(parsed.speakers) || !Array.isArray(parsed.utterances)) return null
  if (!['recorded', 'imported'].includes(recording.source) ||
      !validMs(recording.createdAt) ||
      (recording.durationMs !== null && !validMs(recording.durationMs)) ||
      (recording.modelId !== null && typeof recording.modelId !== 'string') ||
      (recording.language !== null && typeof recording.language !== 'string') ||
      (recording.transcriptPreview !== null && typeof recording.transcriptPreview !== 'string') ||
      !['ready', 'none'].includes(recording.transcriptStatus) ||
      !['ready', 'none'].includes(recording.speakerStatus)) return null
  if (!recording.cuts.every((cut) => validMs(cut?.startMs) && validMs(cut?.endMs) && cut.endMs > cut.startMs) ||
      !recording.markers.every((marker) => RECORDING_ID.test(marker?.id ?? '') &&
        validMs(marker?.timeMs) && typeof marker?.label === 'string' &&
        typeof marker?.color === 'string' &&
        (marker.notes === undefined || typeof marker.notes === 'string')) ||
      !parsed.speakers.every((speaker) => RECORDING_ID.test(speaker?.id ?? '') &&
        Number.isSafeInteger(speaker?.clusterId) && typeof speaker?.displayName === 'string' &&
        typeof speaker?.color === 'string') ||
      !parsed.utterances.every((utterance) => RECORDING_ID.test(utterance?.id ?? '') &&
        validMs(utterance?.startMs) && validMs(utterance?.endMs) && utterance.endMs >= utterance.startMs &&
        typeof utterance?.text === 'string' &&
        (utterance.confidence === null || (typeof utterance.confidence === 'number' &&
          Number.isFinite(utterance.confidence) && utterance.confidence >= 0 && utterance.confidence <= 1)) &&
        (utterance.speakerId === null || RECORDING_ID.test(utterance.speakerId ?? '')) &&
        Array.isArray(utterance.words) && utterance.words.every((word) =>
          typeof word?.text === 'string' && validMs(word?.startMs) && validMs(word?.endMs) &&
          word.endMs >= word.startMs && typeof word?.probability === 'number' &&
          Number.isFinite(word.probability) && word.probability >= 0 && word.probability <= 1))) return null
  if (parsed.formatVersion === 2 &&
      (!parsed.audio || !Number.isSafeInteger(parsed.audio.bytes) || parsed.audio.bytes <= 0 ||
       !/^[0-9a-f]{64}$/.test(parsed.audio.sha256))) return null
  return parsed
}
