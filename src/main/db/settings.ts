import { type AsrEngine, DEFAULT_ENGINE, defaultModelForEngine } from '@shared/models'
import { DEFAULT_OLLAMA_SERVER_URL, type RagSettings } from '@shared/ollama'
import type { ActiveAsrBackend, AsrBackend, AsrResourceProfile, TranscriptionSettings } from '@shared/ipc'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { getDb } from './index'

/** Typed accessors over the settings key/value table. */

const KEYS = {
  noiseSuppression: 'recording.noiseSuppression',
  echoCancellation: 'recording.echoCancellation',
  micDeviceId: 'recording.micDeviceId',
  captureSystemAudio: 'recording.captureSystemAudio',
  autoPopOutOnMinimize: 'recording.autoPopOutOnMinimize',
  mediaRoot: 'recording.mediaRoot',
  mediaRootLayout: 'recording.mediaRootLayout',
  libraryId: 'recording.libraryId',
  transcriptionEngine: 'transcription.engine',
  transcriptionLanguage: 'transcription.language',
  transcriptionBackend: 'transcription.backend',
  acceleratorDir: 'transcription.acceleratorDir',
  lastRun: 'transcription.lastRun',
  resourceProfile: 'transcription.resourceProfile',
  hideFillerWords: 'transcription.hideFillerWords',
  modelIdForEngine: (engine: AsrEngine): string => `transcription.modelId.${engine}`,
  ragEmbeddingModel: 'rag.embeddingModel',
  ragChatModel: 'rag.chatModel',
  ragServerUrl: 'rag.serverUrl',
  autoNotes: 'notes.auto'
} as const

function get(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as unknown as
    | { value: string }
    | undefined
  return row?.value ?? null
}

function set(key: string, value: string): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'
    )
    .run(key, value)
}

/**
 * Whether to apply WebRTC noise suppression to the microphone.
 *
 * Off by default: on a decent microphone it still trades a little fidelity for
 * the noise floor. Unlike echo cancellation below, it does not carry an
 * "on a call" character, so it is safe to turn on generally.
 */
export function getNoiseSuppression(): boolean {
  return get(KEYS.noiseSuppression) === 'true'
}

export function setNoiseSuppression(enabled: boolean): void {
  set(KEYS.noiseSuppression, enabled ? 'true' : 'false')
}

/**
 * Whether to route the microphone through WebRTC echo cancellation.
 *
 * Off by default. It's the adaptive filtering here that gives processed
 * audio its "on a call" character; it earns its keep only when the mic can
 * hear the app's own speaker output.
 *
 * Automatic gain control is not a matching setting here — the renderer's
 * Record screen turns it on unconditionally. Unlike this, plain gain
 * adjustment carries no "on a call" character, and there's no real case for
 * wanting it off: going without it just leaves a quiet input device with
 * nothing compensating, which can lose a recording's audio outright rather
 * than merely costing a little fidelity.
 */
export function getEchoCancellation(): boolean {
  return get(KEYS.echoCancellation) === 'true'
}

export function setEchoCancellation(enabled: boolean): void {
  set(KEYS.echoCancellation, enabled ? 'true' : 'false')
}

/**
 * Device id of the last microphone picked on the Record screen, or null for
 * the system default.
 *
 * A device that has since been unplugged simply will not appear in the next
 * enumeration, so the caller falls back to the default rather than this
 * needing to validate the id itself.
 */
export function getMicDeviceId(): string | null {
  return get(KEYS.micDeviceId)
}

export function setMicDeviceId(deviceId: string | null): void {
  set(KEYS.micDeviceId, deviceId ?? '')
}

/**
 * Whether the last recording also captured system audio.
 *
 * Defaults to true — most recordings are of calls or meetings, where the
 * other side only arrives through system audio.
 */
export function getCaptureSystemAudio(): boolean {
  return get(KEYS.captureSystemAudio) !== 'false'
}

export function setCaptureSystemAudio(enabled: boolean): void {
  set(KEYS.captureSystemAudio, enabled ? 'true' : 'false')
}

/**
 * Whether minimizing the main window during a recording should open the mini
 * controls window on its own, rather than waiting for "Pop out controls" to
 * be clicked. Off by default — an app deciding to open a new window on its
 * own is the kind of thing that should be opted into, not sprung on someone.
 */
export function getAutoPopOutOnMinimize(): boolean {
  return get(KEYS.autoPopOutOnMinimize) === 'true'
}

export function setAutoPopOutOnMinimize(enabled: boolean): void {
  set(KEYS.autoPopOutOnMinimize, enabled ? 'true' : 'false')
}

/**
 * A user-chosen folder for recordings' audio files, or null to use the
 * default `<userData>/media`.
 *
 * This is only the persisted pointer — changing it does not move anything by
 * itself. `services/storage.ts::relocateMediaRoot` is the one place that both
 * moves the files and updates this value; nothing else should call
 * `setMediaRoot` directly.
 */
export function getMediaRoot(): string | null {
  return get(KEYS.mediaRoot) || null
}

export function setMediaRoot(path: string | null): void {
  set(KEYS.mediaRoot, path ?? '')
}

export type MediaRootLayout = 'owned' | 'adopted'

export function getMediaRootLayout(): MediaRootLayout | null {
  const layout = get(KEYS.mediaRootLayout)
  return layout === 'owned' || layout === 'adopted' ? layout : null
}

/** Persist the folder and its interpretation together, including during upgrades. */
export function setMediaLocation(path: string | null, layout: MediaRootLayout): void {
  const db = getDb()
  db.exec('BEGIN')
  try {
    setMediaRoot(path)
    set(KEYS.mediaRootLayout, layout)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Stable identity for ownership markers; old libraries receive one on upgrade. */
export function getLibraryId(): string {
  const existing = get(KEYS.libraryId)
  if (existing) return existing
  const id = randomUUID()
  set(KEYS.libraryId, id)
  return id
}

/** Which ASR engine is currently selected, or null if none has been chosen yet. */
export function getTranscriptionEngine(): AsrEngine | null {
  return get(KEYS.transcriptionEngine) as AsrEngine | null
}

export function setTranscriptionEngine(engine: AsrEngine): void {
  set(KEYS.transcriptionEngine, engine)
}

/** Last-picked model id for one engine, so switching engines remembers each one's own choice. */
export function getModelIdForEngine(engine: AsrEngine): string | null {
  return get(KEYS.modelIdForEngine(engine))
}

export function setModelIdForEngine(engine: AsrEngine, modelId: string): void {
  set(KEYS.modelIdForEngine(engine), modelId)
}

/** Language hint for Whisper. Defaults to auto-detect. Ignored by Parakeet. */
export function getTranscriptionLanguage(): string {
  return get(KEYS.transcriptionLanguage) || 'auto'
}

export function setTranscriptionLanguage(language: string): void {
  set(KEYS.transcriptionLanguage, language)
}

const BACKENDS: AsrBackend[] = ['auto', 'cpu', 'cuda', 'vulkan', 'metal']

function backendSupported(backend: AsrBackend): boolean {
  if (backend === 'metal') return process.platform === 'darwin'
  if (backend === 'cuda' || backend === 'vulkan') return process.platform !== 'darwin'
  return true
}

export function getTranscriptionBackend(): AsrBackend {
  const value = get(KEYS.transcriptionBackend)
  return BACKENDS.find((backend) => backend === value && backendSupported(backend)) ?? 'auto'
}

export function setTranscriptionBackend(backend: AsrBackend): void {
  if (!BACKENDS.includes(backend)) throw new Error('Unsupported transcription backend')
  if (!backendSupported(backend)) throw new Error(`${backend} is unavailable on this platform`)
  set(KEYS.transcriptionBackend, backend)
}

export function getAcceleratorDir(): string | null {
  return get(KEYS.acceleratorDir) || null
}

export function setAcceleratorDir(folder: string | null): void {
  if (folder === null) {
    set(KEYS.acceleratorDir, '')
    return
  }
  if (!isAbsolute(folder) || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Choose an existing accelerator folder')
  }
  set(KEYS.acceleratorDir, resolve(folder))
}

const ACTIVE_BACKENDS: ActiveAsrBackend[] = ['cpu', 'cuda', 'vulkan', 'metal']

export function getLastTranscriptionRun(): TranscriptionSettings['lastRun'] {
  try {
    const value: unknown = JSON.parse(get(KEYS.lastRun) ?? 'null')
    if (!value || typeof value !== 'object') return null
    const run = value as { engine?: unknown; backends?: unknown }
    if ((run.engine !== 'whisper' && run.engine !== 'parakeet') || !Array.isArray(run.backends)) return null
    const backends = run.backends.filter((backend): backend is ActiveAsrBackend =>
      typeof backend === 'string' && ACTIVE_BACKENDS.includes(backend as ActiveAsrBackend))
    return backends.length > 0 ? { engine: run.engine, backends } : null
  } catch {
    return null
  }
}

export function setLastTranscriptionRun(engine: AsrEngine, backends: ActiveAsrBackend[]): void {
  set(KEYS.lastRun, JSON.stringify({ engine, backends: [...new Set(backends)] }))
}

export function getAsrResourceProfile(): AsrResourceProfile {
  return get(KEYS.resourceProfile) === 'low-memory' ? 'low-memory' : 'balanced'
}

export function setAsrResourceProfile(profile: AsrResourceProfile): void {
  if (profile !== 'balanced' && profile !== 'low-memory') throw new Error('Unsupported transcription resource profile')
  set(KEYS.resourceProfile, profile)
}

/** Ollama model used to embed transcript chunks, or null until the user picks one in Settings. */
export function getRagEmbeddingModel(): string | null {
  return get(KEYS.ragEmbeddingModel)
}

export function setRagEmbeddingModel(model: string): void {
  set(KEYS.ragEmbeddingModel, model)
}

/** Ollama model used to answer questions grounded in retrieved chunks. */
export function getRagChatModel(): string | null {
  return get(KEYS.ragChatModel)
}

export function setRagChatModel(model: string): void {
  set(KEYS.ragChatModel, model)
}

/**
 * Defaults to on: a summary nobody asked for is the point of the feature, and
 * it costs nothing when no chat model is configured, because generation is
 * skipped entirely in that case.
 */
export function getAutoNotes(): boolean {
  return get(KEYS.autoNotes) !== '0'
}

export function setAutoNotes(enabled: boolean): void {
  set(KEYS.autoNotes, enabled ? '1' : '0')
}

/** Base URL of the Ollama server. Editable so a Docker/LAN Ollama install works too, not just localhost. */
export function getRagServerUrl(): string {
  return get(KEYS.ragServerUrl) || DEFAULT_OLLAMA_SERVER_URL
}

export function setRagServerUrl(url: string): void {
  const parsed = new URL(url)
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
    throw new Error('Ollama server must be an HTTP or HTTPS URL without credentials')
  }
  set(KEYS.ragServerUrl, url)
}

/** Effective transcription settings, applying defaults for anything not yet chosen. */
/** Off by default: an upgrade must not silently change what a transcript reads like. */
export function getHideFillerWords(): boolean {
  return get(KEYS.hideFillerWords) === 'true'
}

export function setHideFillerWords(enabled: boolean): void {
  set(KEYS.hideFillerWords, enabled ? 'true' : 'false')
}

export function getTranscriptionSettings(): TranscriptionSettings {
  const engine = getTranscriptionEngine() ?? DEFAULT_ENGINE
  return {
    engine,
    modelId: {
      whisper: getModelIdForEngine('whisper') ?? defaultModelForEngine('whisper'),
      parakeet: getModelIdForEngine('parakeet') ?? defaultModelForEngine('parakeet')
    },
    language: getTranscriptionLanguage(),
    backend: getTranscriptionBackend(),
    acceleratorDir: getAcceleratorDir(),
    lastRun: getLastTranscriptionRun(),
    resourceProfile: getAsrResourceProfile(),
    hideFillerWords: getHideFillerWords()
  }
}

/** Effective RAG settings, applying the default server URL when none is set. */
export function getRagSettings(): RagSettings {
  return {
    embeddingModel: getRagEmbeddingModel(),
    chatModel: getRagChatModel(),
    serverUrl: getRagServerUrl() || DEFAULT_OLLAMA_SERVER_URL,
    autoNotes: getAutoNotes()
  }
}
