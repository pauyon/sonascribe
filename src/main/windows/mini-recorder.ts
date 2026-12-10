import { BrowserWindow, shell } from 'electron'
import { isAllowedExternalUrl } from '../external-url'
import { is } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { focusMainWindow } from './main-window'

/**
 * The mini recording-controls window: a small always-on-top pause/resume and
 * status panel, so those stay reachable with the main window minimized.
 *
 * Loads the same renderer bundle as the main window, at the `#/mini-recorder`
 * hash route — `App.tsx` recognises that path and renders the mini UI in
 * place of the normal sidebar/content shell. `HashRouter` makes this free, no
 * separate HTML entry point needed. electron-vite bundles the whole main
 * process into one `out/main/index.js`, so `__dirname` here resolves exactly
 * as it does in `main/index.ts` regardless of this file's own nesting.
 */

let miniWindow: BrowserWindow | null = null

const WIDTH = 300
const HEIGHT = 180

/** Opens the window, or focuses it if one is already open. */
export function openMiniRecorderWindow(): void {
  if (miniWindow) {
    miniWindow.show()
    miniWindow.focus()
    return
  }

  miniWindow = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    backgroundColor: '#f7f8fa',
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Matches the main window: this is exactly the window meant to stay
      // live while backgrounded or minimized.
      backgroundThrottling: false
    }
  })

  miniWindow.on('ready-to-show', () => miniWindow?.show())
  miniWindow.on('closed', () => {
    miniWindow = null
    // This is now the only route to the mini window (the manual "Pop out
    // controls" button is gone), so losing it should read as "back to the
    // main window" rather than leaving the user looking at whatever else was
    // on screen. Harmless no-op if the main window is already visible, or
    // gone too (e.g. the app is quitting).
    focusMainWindow()
  })
  miniWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url).catch((err: unknown) => console.warn('[url] open failed:', err))
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void miniWindow.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#/mini-recorder`)
  } else {
    // Electron's `hash` option doesn't prepend a leading slash on its own —
    // HashRouter needs one for this to resolve to the /mini-recorder route
    // rather than an unmatched relative path.
    void miniWindow.loadFile(join(__dirname, '../renderer/index.html'), {
      hash: '/mini-recorder'
    })
  }
}

/** Closes the window if open — a no-op otherwise. */
export function closeMiniRecorderWindow(): void {
  miniWindow?.close()
}
