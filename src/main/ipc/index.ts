import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import type { Channel, Request, Response, RecordingSettings } from '@shared/ipc'
import { SUPPORTED_MEDIA_EXTENSIONS, type Platform } from '@shared/types'
import { ENGINES } from '@shared/models'
import { engineSidecar } from '../services/transcription'
import { backendReport } from '../services/asr-backend'
import { defaultMediaPath, userDataPath } from '../paths'
import { logFilePath } from '../log'
import { safeDiagnosticReport } from '../services/diagnostics'
import {
  getAutoPopOutOnMinimize,
  getCaptureSystemAudio,
  getEchoCancellation,
  getMicDeviceId,
  getNoiseSuppression,
  getRagSettings,
  getRagEmbeddingModel,
  getTranscriptionSettings,
  setAcceleratorDir,
  setHideFillerWords,
  setAsrResourceProfile,
  setAutoPopOutOnMinimize,
  setCaptureSystemAudio,
  setEchoCancellation,
  setMicDeviceId,
  setModelIdForEngine,
  setNoiseSuppression,
  setTranscriptionEngine,
  setTranscriptionLanguage,
  setTranscriptionBackend,
  setRagEmbeddingModel,
  setRagChatModel,
  setRagServerUrl
} from '../db/settings'
import { DEFAULT_BUCKETS, getPeaks } from '../services/peaks'
import {
  createRecording,
  deleteRecording,
  getRecording,
  listRecordings,
  renameRecording,
  setRecordingCuts,
  setRecordingMarkers
} from '../db/recordings'
import { getUtterances, splitUtterance, updateUtteranceText } from '../db/transcript'
import {
  createSpeaker,
  deleteSpeaker,
  deleteSpeakerKeepingLines,
  listSpeakers,
  mergeSpeakers,
  reassignUtterance,
  renameSpeaker,
  setSpeakerColor
} from '../db/speakers'
import { hasSidecar, resolveSidecar } from '../services/sidecars'
import { queueImport } from '../services/importer'
import { deleteRecordingMedia } from '../services/media-cleanup'
import { getMediaRoot, isDefaultMediaRoot, relocateMediaRoot } from '../services/storage'
import {
  acknowledgeRecordingFlush,
  addMarker,
  cancelRecording,
  getRecordingStatus,
  isRecording,
  removeMarker,
  setPaused,
  startRecording,
  stopRecording,
  updateMarker,
  writeChunk
} from '../services/recorder'
import { cancelModelDownload, deleteModel, downloadModel, listModelStatuses } from '../services/models'
import { cancelTranscription, listActiveTranscriptions, queueTranscription } from '../services/jobs'
import {
  cancelSpeakerDetection,
  listActiveSpeakerDetections,
  queueSpeakerDetection
} from '../services/speaker-jobs'
import { exportAudio, exportTranscript } from '../services/transcript-export'
import { exportLibraryBundle, exportRecordingBundle, importBundle } from '../services/bundle'
import { showOpenDialog } from '../services/dialogs'
import { openMiniRecorderWindow } from '../windows/mini-recorder'
import * as ollama from '../services/ollama'
import { getRagIndexStatus, reindexAllRecordings, triggerReindex } from '../services/search'
import { getNotes } from '../db/notes'
import { setAutoNotes } from '../db/settings'
import { cancelNotes, enqueueNotes, isGeneratingNotes } from '../services/notes-jobs'
import { answerQuestion } from '../services/answering'
import { emit } from './events'

/**
 * Main-process implementation of the IPC contract.
 *
 * `handlers` must implement every channel in ApiSchema — the mapped type makes a
 * missing or misnamed channel a compile error rather than a runtime "no handler
 * registered" rejection in the renderer.
 */

type Handlers = {
  [C in Channel]: (payload: Request<C>) => Response<C> | Promise<Response<C>>
}

/**
 * Narrow Node's wide `process.platform` to the three targets we build for.
 * Anything else is treated as linux, which is the closest behavioural match for
 * the remaining POSIX platforms.
 */
function currentPlatform(): Platform {
  switch (process.platform) {
    case 'darwin':
    case 'win32':
      return process.platform
    default:
      return 'linux'
  }
}

const handlers: Handlers = {
  'recordings:list': () => listRecordings(),

  'recordings:get': ({ id }) => getRecording(id),

  'recordings:create': (input) => createRecording(input),

  'recordings:rename': ({ id, title }) => {
    const trimmed = title.trim()
    if (!trimmed) throw new Error('Title cannot be empty')
    const updated = renameRecording(id, trimmed)
    emit('recording:updated', updated)
    return updated
  },

  'recordings:delete': async ({ id }) => {
    // A transcription/speaker-detection job left running against a deleted
    // recording doesn't error out — it just keeps occupying the serial
    // queue's one job slot until the sidecar naturally finishes, so the
    // next queued transcription sits at "Queued…" for however long that
    // takes instead of starting right away. Cancel first.
    cancelTranscription(id)
    cancelSpeakerDetection(id)
    deleteRecording(id)
    await deleteRecordingMedia(id)
  },

  'recordings:setCuts': ({ id, cuts }) => {
    const recording = getRecording(id)
    if (!recording) throw new Error(`Recording ${id} not found`)
    if (recording.durationMs == null) throw new Error('Recording has no known duration yet')
    const updated = setRecordingCuts(id, cuts, recording.durationMs)
    // So a second open window on the same recording (the common case being
    // Trim.tsx and Editor.tsx on the same id) picks up the edit live rather
    // than showing stale cuts/markers until something else happens to
    // trigger a refetch there.
    emit('recording:updated', updated)
    return updated
  },

  'recordings:setMarkers': ({ id, markers }) => {
    const recording = getRecording(id)
    if (!recording) throw new Error(`Recording ${id} not found`)
    if (recording.durationMs == null) throw new Error('Recording has no known duration yet')
    const updated = setRecordingMarkers(id, markers, recording.durationMs)
    emit('recording:updated', updated)
    return updated
  },

  'dialog:pickMediaFiles': async () => {
    const result = await showOpenDialog({
      title: 'Import audio or video',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Audio and video', extensions: [...SUPPORTED_MEDIA_EXTENSIONS] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    return result.canceled ? [] : result.filePaths
  },

  'recordings:import': ({ paths }) => {
    if (!Array.isArray(paths) || paths.length === 0) return []
    // Each call returns immediately with a row in 'normalizing'; the actual
    // transcode reports completion through the recording:updated event.
    return paths.map((path) => queueImport(path))
  },

  'app:info': () => ({
    version: app.getVersion(),
    platform: currentPlatform(),
    userDataPath: userDataPath(),
    mediaPath: getMediaRoot(),
    logPath: logFilePath(),
    ffmpegAvailable: hasSidecar('ffmpeg'),
    availableEngines: ENGINES.map((e) => e.id).filter((id) => hasSidecar(engineSidecar(id)))
  }),

  'storage:get': () => ({
    mediaRoot: getMediaRoot(),
    isDefault: isDefaultMediaRoot(),
    defaultMediaRoot: defaultMediaPath()
  }),

  'storage:pickFolder': async () => {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a folder for recordings',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  },

  'storage:relocate': async ({ folder }) => {
    // The recorder holds an open file handle under the current root; moving
    // the directory out from under it would corrupt or lose the recording.
    if (isRecording()) {
      throw new Error('Stop the current recording before moving where recordings are stored.')
    }
    const mediaRoot = await relocateMediaRoot(folder)
    return { mediaRoot }
  },

  'settings:get': () => currentSettings(),

  'settings:set': (patch) => {
    if (patch.noiseSuppression != null) setNoiseSuppression(patch.noiseSuppression)
    if (patch.echoCancellation != null) setEchoCancellation(patch.echoCancellation)
    // undefined means "not supplied"; null explicitly means "system default",
    // so the two cannot be collapsed.
    if (patch.micDeviceId !== undefined) setMicDeviceId(patch.micDeviceId)
    if (patch.captureSystemAudio != null) setCaptureSystemAudio(patch.captureSystemAudio)
    if (patch.autoPopOutOnMinimize != null) setAutoPopOutOnMinimize(patch.autoPopOutOnMinimize)
    return currentSettings()
  },

  'peaks:get': async ({ recordingId, buckets }) => {
    const recording = getRecording(recordingId)
    if (!recording?.sourcePath) throw new Error('Recording has no audio yet')
    return getPeaks(recording.sourcePath, buckets ?? DEFAULT_BUCKETS)
  },

  'recording:start': ({ title, hasSystemAudio, sampleRate }) =>
    startRecording({ title, hasSystemAudio, sampleRate }),

  'recording:chunk': ({ samples }) => {
    if (!(samples instanceof Uint8Array) || samples.byteLength === 0 ||
        samples.byteLength > 64 * 1024 || samples.byteLength % 2 !== 0) {
      throw new Error('Invalid audio block')
    }
    // Arrives as a Uint8Array view of the renderer's Int16Array. Buffer.from on
    // the view (not the ArrayBuffer) respects byteOffset/byteLength, and copies
    // rather than aliasing memory the structured clone owns.
    return writeChunk(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength))
  },

  'recording:pause': ({ paused }) => setPaused(paused),

  'recording:stop': () => stopRecording(),

  'recording:flushComplete': ({ recordingId }) => acknowledgeRecordingFlush(recordingId),

  'recording:cancel': () => cancelRecording(),

  'recording:openMiniControls': () => {
    openMiniRecorderWindow()
  },

  'recording:status': () => getRecordingStatus(),

  'recording:elapsed': ({ elapsedMs }) => {
    emit('recording:elapsedTick', { elapsedMs })
  },

  'recording:addMarker': ({ elapsedMs, color }) => addMarker(elapsedMs, color),

  'recording:updateMarker': ({ id, notes, label, color }) => updateMarker(id, { notes, label, color }),

  'recording:removeMarker': ({ id }) => removeMarker(id),

  'recording:reportCaptureState': ({ kind, state, message }) => {
    emit('recording:captureWarning', { kind, state, message })
  },

  'shell:showItemInFolder': ({ path }) => {
    shell.showItemInFolder(path)
  },

  'logs:read': () => readFile(logFilePath(), 'utf8').catch(() => ''),
  'diagnostics:get': () => safeDiagnosticReport(),

  'models:list': () => listModelStatuses(),

  'models:download': async ({ modelId }) => {
    await downloadModel(modelId)
  },

  'models:cancelDownload': ({ modelId }) => {
    cancelModelDownload(modelId)
  },

  'models:delete': ({ modelId }) => deleteModel(modelId),

  'transcription:getSettings': () => getTranscriptionSettings(),

  'transcription:getBackendStatus': ({ engine }) => {
    const binary = engine === 'whisper' ? 'whisper-cli' : 'parakeet-cli'
    // The bundled CPU helper is the pinned build, so it calibrates what a GPU helper must report.
    return backendReport(binary, getTranscriptionSettings(), hasSidecar(binary) ? resolveSidecar(binary) : undefined)
  },

  'transcription:setSettings': (patch) => {
    if (patch.engine) setTranscriptionEngine(patch.engine)
    if (patch.modelId) {
      for (const engine of ENGINES) {
        const modelId = patch.modelId[engine.id]
        if (modelId) setModelIdForEngine(engine.id, modelId)
      }
    }
    if (patch.language != null) setTranscriptionLanguage(patch.language)
    if (patch.acceleratorDir !== undefined) setAcceleratorDir(patch.acceleratorDir)
    if (patch.backend !== undefined) setTranscriptionBackend(patch.backend)
    if (patch.resourceProfile !== undefined) setAsrResourceProfile(patch.resourceProfile)
    if (patch.hideFillerWords !== undefined) setHideFillerWords(patch.hideFillerWords)
    return getTranscriptionSettings()
  },

  'transcription:pickAcceleratorFolder': async () => {
    const result = await showOpenDialog({ title: 'Choose GPU helper folder', properties: ['openDirectory'] })
    return result.canceled ? null : result.filePaths[0] ?? null
  },

  'transcript:start': ({ recordingId }) => {
    queueTranscription(recordingId)
  },

  'transcript:cancel': ({ recordingId }) => {
    cancelTranscription(recordingId)
  },

  'transcript:get': ({ recordingId }) => getUtterances(recordingId),

  'transcript:editUtterance': ({ utteranceId, text }) => {
    triggerReindex(updateUtteranceText(utteranceId, text))
  },

  'transcript:splitUtterance': ({ utteranceId, wordIndex }) => {
    triggerReindex(splitUtterance(utteranceId, wordIndex))
  },

  'transcript:listActive': () => listActiveTranscriptions(),

  'transcript:export': ({ recordingId, format }) => exportTranscript(recordingId, format),

  'audio:export': ({ recordingId }) => exportAudio(recordingId),

  'bundle:exportRecording': ({ recordingId }) => exportRecordingBundle(recordingId),

  'bundle:exportLibrary': () => exportLibraryBundle(),

  'bundle:import': () => importBundle(),

  'speakers:detect': ({ recordingId, numSpeakers, splitting }) => {
    queueSpeakerDetection(recordingId, { numSpeakers, splitting })
  },

  'speakers:cancel': ({ recordingId }) => {
    cancelSpeakerDetection(recordingId)
  },

  'speakers:list': ({ recordingId }) => listSpeakers(recordingId),

  'speakers:create': ({ recordingId }) => createSpeaker(recordingId),

  'speakers:rename': ({ id, displayName }) => {
    const trimmed = displayName.trim()
    if (!trimmed) throw new Error('Name cannot be empty')
    return renameSpeaker(id, trimmed)
  },

  'speakers:recolor': ({ recordingId, id, color }) => {
    setSpeakerColor(recordingId, id, color)
  },

  'speakers:merge': ({ recordingId, fromId, intoId }) => {
    mergeSpeakers(recordingId, fromId, intoId)
  },

  'speakers:reassignUtterance': ({ utteranceId, speakerId }) => {
    reassignUtterance(utteranceId, speakerId)
  },

  'speakers:delete': ({ id }) => {
    deleteSpeaker(id)
  },

  'speakers:deleteKeepingLines': ({ id }) => {
    deleteSpeakerKeepingLines(id)
  },

  'speakers:listActive': () => listActiveSpeakerDetections(),

  'ollama:status': () => ollama.getStatus(),

  'ollama:pullModel': ({ modelName }) => ollama.pullModel(modelName),

  'ollama:cancelPull': ({ modelName }) => {
    ollama.cancelPull(modelName)
  },

  'ollama:deleteModel': ({ modelName }) => ollama.deleteModel(modelName),

  'rag:getSettings': () => getRagSettings(),

  'rag:setSettings': (patch) => {
    if (patch.embeddingModel != null) {
      const changed = patch.embeddingModel !== getRagEmbeddingModel()
      setRagEmbeddingModel(patch.embeddingModel)
      if (changed) void reindexAllRecordings().catch((err) => console.error('[rag] reindex failed:', err))
    }
    if (patch.chatModel != null) setRagChatModel(patch.chatModel)
    if (patch.serverUrl != null) setRagServerUrl(patch.serverUrl)
    if (patch.autoNotes != null) setAutoNotes(patch.autoNotes)
    return getRagSettings()
  },

  'rag:getIndexStatus': () => getRagIndexStatus(),

  'rag:reindexAll': () => reindexAllRecordings(),

  'ask:ask': async ({ question, recordingId, requestId }) => {
    if (!requestId || requestId.length > 100 || activeAsks.has(requestId)) throw new Error('Invalid Ask request')
    const controller = new AbortController()
    activeAsks.set(requestId, controller)
    try {
      // Fragments are pushed as they arrive; the resolved value is still the
      // whole answer, so a window that missed an event loses nothing.
      return await answerQuestion(question, recordingId, controller.signal, (chunk) => {
        emit('ask:token', { requestId, chunk })
      })
    } finally {
      activeAsks.delete(requestId)
    }
  },
  'ask:cancel': ({ requestId }) => { activeAsks.get(requestId)?.abort() },

  'notes:get': ({ recordingId }) => {
    const state = getNotes(recordingId)
    // An in-flight job is the live truth; the row may still say what it said
    // before the job started, and a page opened mid-job must not see that.
    return isGeneratingNotes(recordingId) ? { ...state, status: 'generating' as const } : state
  },
  'notes:generate': ({ recordingId }) => { enqueueNotes(recordingId) },
  'notes:cancel': ({ recordingId }) => { cancelNotes(recordingId) }
}

const activeAsks = new Map<string, AbortController>()

function currentSettings(): RecordingSettings {
  return {
    noiseSuppression: getNoiseSuppression(),
    echoCancellation: getEchoCancellation(),
    micDeviceId: getMicDeviceId(),
    captureSystemAudio: getCaptureSystemAudio(),
    autoPopOutOnMinimize: getAutoPopOutOnMinimize()
  }
}

export function registerIpcHandlers(): void {
  for (const channel of Object.keys(handlers) as Channel[]) {
    ipcMain.handle(channel, async (_event, payload: unknown) => {
      const handler = handlers[channel] as (p: unknown) => unknown
      try {
        return await handler(payload)
      } catch (err) {
        // Electron serializes a thrown Error across IPC with the stack attached
        // and an "Error invoking remote method" prefix. Log the real one here so
        // the main-process console keeps the useful trace.
        console.error(`[ipc] ${channel} failed:`, err)
        throw err instanceof Error ? err : new Error(String(err))
      }
    })
  }
}
