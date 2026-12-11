import { app, BrowserWindow, dialog, shell } from 'electron'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { initLogging } from './log'
import { closeDb, initDb } from './db'
import { registerIpcHandlers } from './ipc'
import { registerMediaProtocolHandler, registerMediaProtocolScheme } from './protocol'
import { registerDisplayMediaHandler } from './display-media'
import { migrateLegacyUserData } from './migrate-legacy-data'
import {
  repairMediaPaths,
  resetInterruptedRecordings,
  resetInterruptedSpeakerDetections,
  resetInterruptedTranscriptions
} from './db/repair-paths'
import { resolveInterruptedNotes } from './db/notes'
import { sweepOrphanedChunks } from './services/audio-chunks'
import { cancelAllTranscriptions } from './services/jobs'
import { cancelAllSpeakerDetections } from './services/speaker-jobs'
import { cancelRecording, getRecordingElapsedMs, isRecording, stopRecording } from './services/recorder'
import { migrateConfiguredMediaRoot } from './services/storage'
import { isAllowedExternalUrl } from './external-url'
import { getAutoPopOutOnMinimize } from './db/settings'
import { closeMiniRecorderWindow, openMiniRecorderWindow } from './windows/mini-recorder'
import { setMainWindow } from './windows/main-window'

// First, so nothing logged during the setup below is lost.
initLogging()

/**
 * A second launch — a stale shortcut, a double-click while the app is still
 * starting, a crash-recovery relaunch racing a still-running instance — must
 * not become a second process. SQLite's WAL mode tolerates concurrent
 * processes without corrupting the file, but nothing else here does: two
 * recorder.ts sessions could both try to claim the mic, and two importer.ts
 * queues could both normalize the same file.
 *
 * Everything below — scheme registration, `app.whenReady`, the window itself
 * — sits inside this guard rather than after a bare `app.quit()`: quitting is
 * asynchronous, so a script that kept running past it would still do all of
 * that setup before the process actually exited, which is exactly the
 * two-process race this exists to prevent.
 */
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let mainWindow: BrowserWindow | null = null

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  // Must run at module load: registerSchemesAsPrivileged is only honoured
  // before the app 'ready' event fires.
  registerMediaProtocolScheme()

  function createWindow(): void {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 840,
      minWidth: 940,
      minHeight: 600,
      show: false,
      autoHideMenuBar: true,
      // Matches the light theme the app now opens in; the old dark value flashed
      // a near-black window for a frame before the first paint.
      backgroundColor: '#f7f8fa',
      // Packaged builds take their icon from electron-builder, but a dev run has
      // none and shows Electron's own — this points both at the same artwork.
      icon: join(__dirname, '../../build/icon.png'),
      // Match the dark chrome on macOS so the traffic lights sit on our own header.
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' as const }
        : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.mjs'),
        // Non-negotiable: the renderer gets no Node access. Everything privileged
        // goes through the typed IPC bridge in src/preload.
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        // A recording continues while the window is not in front; Chromium's
        // background throttling would otherwise stall timers and pause media
        // in a minimized window.
        backgroundThrottling: false
      }
    })

    setMainWindow(mainWindow)

    // Avoid the white flash before React paints.
    mainWindow.on('ready-to-show', () => mainWindow?.show())

    mainWindow.on('closed', () => {
      mainWindow = null
      setMainWindow(null)
      // A satellite of the main window — it must not be able to keep the app
      // alive on its own once that window is gone.
      closeMiniRecorderWindow()
    })

    // In-app navigation is locked while recording (see App.tsx), but closing
    // the window entirely is a separate escape hatch from that — and one
    // where hoping a renderer-side async IPC call finishes during teardown
    // isn't reliable. Handled natively here instead: block the close, ask,
    // then actually finish the recording (in main, no renderer round trip)
    // before closing for real.
    mainWindow.on('close', (event) => {
      if (!isRecording()) return
      event.preventDefault()
      const choice = dialog.showMessageBoxSync(mainWindow!, {
        type: 'warning',
        buttons: ['Stop && Save', 'Discard Recording', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        message: 'A recording is in progress',
        detail: `${Math.round(getRecordingElapsedMs() / 1000)} seconds have been recorded. Discard permanently deletes this audio.`,
      })
      if (choice === 2) return
      void (choice === 0 ? stopRecording() : cancelRecording())
        .then(() => mainWindow?.destroy())
        .catch((err: unknown) => console.error('[recorder] could not close recording:', err))
    })

    // Opt-in convenience: only while a recording is actually running, and only
    // for users who have asked for it — see getAutoPopOutOnMinimize's own doc
    // for why this defaults off.
    mainWindow.on('minimize', () => {
      if (isRecording() && getAutoPopOutOnMinimize()) openMiniRecorderWindow()
    })

    // Any target="_blank" or external link opens in the user's browser, never in
    // an app window with our preload attached.
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) void shell.openExternal(url).catch((err: unknown) => console.warn('[url] open failed:', err))
      return { action: 'deny' }
    })

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
    } else {
      void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
    }
  }

  app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.sonascribe.app')

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    // Must run before the database is opened: it may be moving that database in
    // from the directory the previous product name used.
    migrateLegacyUserData()

    initDb()
    await migrateConfiguredMediaRoot()
    // Media rows hold absolute paths; a moved user-data directory invalidates
    // them, so repoint anything that no longer resolves.
    repairMediaPaths()
    // Awaited (unlike the orphan sweeps below) so a recording recovered from
    // a crash mid-recording is already 'ready' by the time the renderer's
    // first recordings:list call can possibly arrive — that race would
    // otherwise show it 'failed' until something happened to trigger a
    // refetch, since this repair has no event of its own to correct it.
    await resetInterruptedRecordings()
    resetInterruptedTranscriptions()
    resetInterruptedSpeakerDetections()
    // A 'generating' notes row means the app died mid-job. Reset it to
    // something retryable; never resume, because reopening the app is not a
    // reason to start a multi-minute local inference.
    resolveInterruptedNotes()
    // Reclaim scratch chunk WAVs left by a transcription killed mid-run.
    void sweepOrphanedChunks()
    registerMediaProtocolHandler()
    registerDisplayMediaHandler()
    registerIpcHandlers()
    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('will-quit', () => {
    cancelAllTranscriptions()
    cancelAllSpeakerDetections()
    closeDb()
  })
}
