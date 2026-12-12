/**
 * End-to-end smoke test.
 *
 * Drives the LIVE renderer over the Chrome DevTools Protocol, so every check
 * exercises the real preload -> ipcMain -> SQLite/ffmpeg path rather than a
 * mocked stand-in. Generates its own media fixtures with the bundled ffmpeg.
 *
 * The app must be started with Chromium's fake media device, or the live
 * capture checks have no audio to hear:
 *
 *   npx electron . --remote-debugging-port=9222 --use-fake-device-for-media-stream --use-fake-ui-for-media-stream
 *   npm run smoke
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { readWavHeader } from './lib/wav-header.mjs'

const exec = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PORT = 9222
// Only this generated child is removed. The app's isolated user-data profile
// must never be placed inside a directory this test recursively deletes.
const FIXTURES = join(ROOT, '.smoke-fixtures', 'generated')

/* ------------------------------------------------------------------ CDP --- */

async function waitForTarget(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
      const page = (await res.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch {
      // Electron not listening yet.
    }
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(
    `No debuggable page on port ${PORT}. Start the app with --remote-debugging-port=${PORT}.`
  )
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map()

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    msg.error ? entry.reject(new Error(JSON.stringify(msg.error))) : entry.resolve(msg.result)
  })

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('CDP socket error')), { once: true })
  })

  return {
    ready,
    close: () => ws.close(),
    async send(method, params = {}) {
      await ready
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        ws.send(JSON.stringify({ id, method, params }))
      })
    }
  }
}

async function evaluate(client, expression) {
  const result = await client.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails)
    )
  }
  return result.result.value
}

const json = (v) => JSON.stringify(v)

/* -------------------------------------------------------------- results --- */

const checks = []
function check(name, passed, detail = '') {
  checks.push({ name, passed })
  console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

// Not every machine can run every check: the ASR engines are optional
// sidecars and their models are a user-triggered download. A missing optional
// dependency is reported and excluded from the tally rather than failing the
// run — but it is never silent, so nobody mistakes "skipped" for "verified".
const skipped = []
function skip(name, why) {
  skipped.push({ name, why })
  console.log(`SKIP  ${name} — ${why}`)
}

function near(actual, expected, toleranceMs) {
  return typeof actual === 'number' && Math.abs(actual - expected) <= toleranceMs
}

/* ------------------------------------------------------------- fixtures --- */

function ffmpegPath() {
  const os = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform]
  return join(ROOT, 'resources', 'bin', os, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
}

/**
 * Any H.264-ish encoder will do: the fixture needs a real video stream only so
 * the importer's -vn path has something to strip. Which encoder exists depends
 * on the platform's ffmpeg build — the Windows/Linux LGPL builds carry
 * libopenh264, while the macOS GPL build (ffmpeg-static) carries libx264
 * instead, so neither name can be hardcoded.
 */
async function pickVideoEncoder(ff) {
  const { stdout } = await exec(ff, ['-hide_banner', '-encoders'])
  const found = ['libopenh264', 'libx264', 'h264_videotoolbox', 'mpeg4']
    .find((name) => stdout.includes(` ${name} `))
  if (!found) throw new Error('this ffmpeg build has no usable video encoder for the MP4 fixture')
  return found
}

/**
 * Builds two fixtures: a plain stereo MP3, and an MP4 that really does carry a
 * video stream — the latter is the only way to prove the importer's -vn path
 * strips video instead of failing on it.
 */
async function buildFixtures() {
  await rm(FIXTURES, { recursive: true, force: true })
  await mkdir(FIXTURES, { recursive: true })
  const ff = ffmpegPath()

  const mp3 = join(FIXTURES, 'tone.mp3')
  await exec(ff, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=44100:duration=5', '-ac', '2', '-y', mp3])

  const mp4 = join(FIXTURES, 'clip.mp4')
  await exec(ff, ['-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=3',
    '-c:v', await pickVideoEncoder(ff), '-c:a', 'aac', '-ac', '2', '-shortest', '-y', mp4])

  const rf64 = join(FIXTURES, 'rf64.wav')
  await exec(ff, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-ac', '1', '-c:a', 'pcm_s16le', '-rf64', 'always', '-y', rf64])

  return { mp3, mp4, rf64 }
}

/** What the speech fixture says, and so what a transcript of it must contain. */
const SPEECH_TEXT =
  'The quick brown fox jumps over the lazy dog. Local first audio recording keeps every byte on this machine.'

/**
 * Renders SPEECH_TEXT to audio with the OS's own speech synthesizer, so the
 * transcription checks have real words to recognize instead of a sine tone.
 * Returns null where no synthesizer is reachable (typically Linux), which
 * makes the content assertions skip while the rest of the ASR path still runs.
 */
async function buildSpeechFixture(ff) {
  const wav = join(FIXTURES, 'speech.wav')
  try {
    if (process.platform === 'darwin') {
      const aiff = join(FIXTURES, 'speech.aiff')
      await exec('say', ['-o', aiff, SPEECH_TEXT])
      await exec(ff, ['-hide_banner', '-loglevel', 'error', '-i', aiff,
        '-ac', '1', '-ar', '48000', '-c:a', 'pcm_s16le', '-y', wav])
      return wav
    }
    if (process.platform === 'win32') {
      await exec('powershell', ['-NoProfile', '-Command',
        'Add-Type -AssemblyName System.Speech;' +
        '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer;' +
        `$s.SetOutputToWaveFile(${JSON.stringify(wav)});` +
        `$s.Speak(${JSON.stringify(SPEECH_TEXT)});` +
        '$s.Dispose()'])
      return wav
    }
  } catch {
    return null
  }
  return null
}

/** Polls one recording until its speaker-detection job leaves the in-flight states. */
async function waitForSpeakers(client, id, timeoutMs = 600000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await evaluate(client, `window.api.invoke('recordings:get', { id: ${json(id)} })`)
    if (!['queued', 'detecting'].includes(row.speakerStatus)) return row
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`speaker detection for ${id} never settled`)
}

/** Polls one recording until its transcript job leaves the in-flight states. */
async function waitForTranscript(client, id, timeoutMs = 600000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await evaluate(client, `window.api.invoke('recordings:get', { id: ${json(id)} })`)
    if (!['queued', 'transcribing'].includes(row.transcriptStatus)) return row
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error(`transcript for ${id} never settled`)
}

/** Polls until every listed recording has left the in-flight states. */
async function waitForIngest(client, ids, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const rows = await evaluate(client, `window.api.invoke('recordings:list')`)
    const mine = rows.filter((r) => ids.includes(r.id))
    if (mine.length === ids.length && mine.every((r) => r.status !== 'normalizing')) return mine
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('Timed out waiting for ingest to finish')
}

/* ------------------------------------------------------------------ run --- */

const page = await waitForTarget()
const client = cdp(page.webSocketDebuggerUrl)
await client.ready
await client.send('Runtime.enable')

// The app may be sitting on any route from prior use. Drive it to a known
// starting point rather than asserting against wherever it happens to be.
await evaluate(client, `location.hash = '#/library'; true`)
// Wait for the route to actually commit rather than guessing at a delay: on a
// loaded machine a fixed sleep races React's render and fails for no reason.
for (let attempt = 0; attempt < 40; attempt++) {
  const heading = await evaluate(client, `document.querySelector('h1')?.textContent ?? null`)
  if (heading === 'Library') break
  await new Promise((r) => setTimeout(r, 150))
}

// ---- Phase 1: bridge, security boundaries, CRUD ----

const bridge = await evaluate(
  client,
  `({ invoke: typeof window.api?.invoke, on: typeof window.api?.on,
      getPath: typeof window.api?.getPathForFile,
      require: typeof window.require, process: typeof window.process })`
)
check('preload exposes invoke/on/getPathForFile',
  bridge.invoke === 'function' && bridge.on === 'function' && bridge.getPath === 'function',
  json(bridge))
check('renderer has no node require/process',
  bridge.require === 'undefined' && bridge.process === 'undefined')

const ui = await evaluate(
  client,
  `({ nav: [...document.querySelectorAll('.navlink')].map((a) => a.textContent),
      h1: document.querySelector('h1')?.textContent ?? null })`
)
check(
  'React mounted with the Library, Record and Settings routes',
  ui.h1 === 'Library' && ['Library', 'Record', 'Settings'].every((label) => ui.nav.includes(label)),
  json(ui)
)

const info = await evaluate(client, `window.api.invoke('app:info')`)

// The app was renamed from "Scribe"; user data must have come with it rather
// than the app silently starting empty and stranding gigabytes of data.
check('user data lives under the current product name',
  basename(info.userDataPath).toLowerCase() === 'sonascribe', json(info.userDataPath))
check('no data is left behind under the old product name',
  !existsSync(join(dirname(info.userDataPath), 'scribe')),
  join(dirname(info.userDataPath), 'scribe'))
check('app:info round-trips', typeof info?.version === 'string', `platform=${info?.platform}`)
const diagnostics = await evaluate(client, `window.api.invoke('diagnostics:get')`)
check('safe diagnostics contain versions and counts without media or transcript fields',
  typeof diagnostics === 'string' && diagnostics.includes('appVersion') &&
  diagnostics.includes('statusCounts') && !diagnostics.includes('source_path') &&
  !diagnostics.includes('sourcePath') && !diagnostics.includes(info.userDataPath))
check('ffmpeg sidecar resolves', info?.ffmpegAvailable === true)

const created = await evaluate(
  client,
  `window.api.invoke('recordings:create', { title: 'SMOKE TEST', source: 'imported' })`
)
check('recordings:create returns a row', typeof created?.id === 'string')

const renamed = await evaluate(
  client,
  `window.api.invoke('recordings:rename', { id: ${json(created.id)}, title: 'SMOKE RENAMED' })`
)
check('recordings:rename persists', renamed?.title === 'SMOKE RENAMED')

const emptyTitle = await evaluate(
  client,
  `window.api.invoke('recordings:rename', { id: ${json(created.id)}, title: '   ' })
     .then(() => 'RESOLVED').catch((e) => 'REJECTED: ' + e.message)`
)
check('empty title rejected by main', String(emptyTitle).startsWith('REJECTED'))

const blocked = await evaluate(
  client,
  `window.api.invoke('fs:readFile').then(() => 'R').catch((e) => 'REJECTED: ' + e.message)`
)
check('unknown channel blocked by preload', String(blocked).includes('Blocked unknown IPC channel'))

const blockedEvent = await evaluate(
  client,
  `(() => { try { window.api.on('internal:secret', () => {}); return 'ALLOWED' }
            catch (e) { return 'BLOCKED: ' + e.message } })()`
)
check('unknown event blocked by preload', String(blockedEvent).startsWith('BLOCKED'))

await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(created.id)} })`)
const afterDelete = await evaluate(client, `window.api.invoke('recordings:list')`)
check('recordings:delete removes the row', !afterDelete.some((r) => r.id === created.id))

// ---- Phase 2: import + normalize ----

console.log('\nbuilding fixtures…')
const { mp3, mp4, rf64 } = await buildFixtures()

// Prove events actually arrive, rather than inferring it from the final state.
await evaluate(client, `
  window.__smokeEvents = { progress: 0, updated: [] };
  window.api.on('import:progress', () => { window.__smokeEvents.progress++ });
  window.api.on('recording:updated', (r) => { window.__smokeEvents.updated.push(r.id) });
  true
`)

const imported = await evaluate(
  client,
  `window.api.invoke('recordings:import', { paths: [${json(mp3)}, ${json(mp4)}] })`
)
check('recordings:import returns rows immediately', imported?.length === 2,
  `statuses=${imported?.map((r) => r.status).join(',')}`)
check('imported rows start in normalizing',
  imported.every((r) => r.status === 'normalizing'))
check('title derived from filename without extension',
  imported.some((r) => r.title === 'tone') && imported.some((r) => r.title === 'clip'),
  imported.map((r) => r.title).join(', '))

const done = await waitForIngest(client, imported.map((r) => r.id))

const tone = done.find((r) => r.title === 'tone')
const clip = done.find((r) => r.title === 'clip')

check('mp3 ingest succeeded', tone?.status === 'ready', `status=${tone?.status} err=${tone?.error ?? ''}`)
check('mp4 (with video stream) ingest succeeded', clip?.status === 'ready',
  `status=${clip?.status} err=${clip?.error ?? ''}`)

check('mp3 duration detected ~5000ms', near(tone?.durationMs, 5000, 150), `${tone?.durationMs}ms`)
check('mp4 duration detected ~3000ms', near(clip?.durationMs, 3000, 150), `${clip?.durationMs}ms`)

const events = await evaluate(client, `window.__smokeEvents`)
check('import:progress events were pushed to renderer', events.progress > 0, `${events.progress} events`)
check('recording:updated pushed for both imports',
  imported.every((r) => events.updated.includes(r.id)))

// Inspect the produced WAV on disk.
const toneRow = await evaluate(client, `window.api.invoke('recordings:get', { id: ${json(tone.id)}})`)
check('normalized recording has a source file', typeof toneRow?.sourcePath === 'string')

const header = await readWavHeader(toneRow.sourcePath)
check('normalized WAV is mono', header.channels === 1, `${header.channels} ch`)
check('normalized WAV is 16-bit PCM', header.bitsPerSample === 16)
check('WAV header duration matches row', near(header.durationMs, tone.durationMs, 50),
  `${header.durationMs}ms vs ${tone.durationMs}ms`)

/**
 * Exercises the media protocol through a real <audio> element.
 *
 * Deliberately not fetch(): Chromium blocks cross-origin fetches to custom
 * schemes, and the renderer's origin is file://. Media elements are exempt, and
 * playback is the behaviour that actually has to work.
 */
const audioProbe = (url, seekSeconds = 3) => `
  (async () => {
    const a = new Audio(${json(url)});
    // Muted playback is exempt from Chromium's autoplay gesture requirement,
    // which the test harness has no way to satisfy.
    a.muted = true;

    const once = (target, event, timeoutMs) => new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      target.addEventListener(event, () => { clearTimeout(t); resolve(true) }, { once: true });
    });

    const loaded = await new Promise((resolve) => {
      const t = setTimeout(() => resolve({ ok: false, why: 'timeout' }), 10000);
      a.addEventListener('loadedmetadata', () => {
        clearTimeout(t); resolve({ ok: true, duration: a.duration });
      }, { once: true });
      a.addEventListener('error', () => {
        clearTimeout(t);
        resolve({ ok: false, why: 'code ' + (a.error && a.error.code) });
      }, { once: true });
      a.load();
    });
    if (!loaded.ok) return loaded;

    // Wait on real media events rather than wall-clock sleeps: a backgrounded
    // renderer has its timers throttled, which makes fixed delays flaky.
    let playErr = null;
    try { await a.play() } catch (e) { playErr = e.name + ': ' + e.message }
    const advanced = await once(a, 'timeupdate', 8000) && a.currentTime > 0;

    // A successful seek past the buffered head proves the handler honoured a
    // range request; without 206 support the element cannot seek at all.
    a.currentTime = ${seekSeconds};
    const seekFired = await once(a, 'seeked', 8000);
    const seeked = seekFired && a.currentTime >= ${seekSeconds - 0.1};

    a.pause();
    return { ...loaded, advanced, seeked, playErr, at: a.currentTime };
  })()
`

const playback = await evaluate(client, audioProbe(`sonascribe-media://source/${tone.id}`))
check('media protocol: <audio> loads recording metadata', playback.ok === true,
  playback.ok ? `duration=${playback.duration}s` : `why=${playback.why}`)
check('media protocol: playback actually advances', playback.advanced === true,
  `at=${playback.at} playErr=${playback.playErr ?? 'none'}`)
check('media protocol: seeking works (range requests)', playback.seeked === true,
  `at=${playback.at}`)

// RF64 is the one-file alternative to segment rollover. Prove the bundled
// Chromium media stack can decode and seek it before relying on that design.
const rf64Row = await evaluate(client,
  `window.api.invoke('recordings:create', { title: 'RF64 probe', source: 'imported' })`)
const rf64Db = new DatabaseSync(join(info.userDataPath, 'sonascribe.db'))
rf64Db.prepare("UPDATE recordings SET source_path = ?, status = 'ready', duration_ms = 2000 WHERE id = ?")
  .run(rf64, rf64Row.id)
rf64Db.close()
const rf64Playback = await evaluate(client,
  audioProbe(`sonascribe-media://source/${rf64Row.id}`, 1))
check('Chromium loads and seeks RF64 WAV through the media protocol',
  rf64Playback.ok === true && near(rf64Playback.duration * 1000, 2000, 100) &&
  rf64Playback.advanced === true && rf64Playback.seeked === true,
  json(rf64Playback))
const rf64Peaks = await evaluate(client,
  `window.api.invoke('peaks:get', { recordingId: ${json(rf64Row.id)}, buckets: 40 })`)
check('waveform extraction reads RF64 data size and samples',
  near(rf64Peaks.durationMs, 2000, 50) && rf64Peaks.max.some((peak) => peak > 0),
  `duration=${rf64Peaks.durationMs}ms`)
await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(rf64Row.id)} })`)

if (process.env.SONASCRIBE_RF64_LARGE_TEST === '1') {
  const largePath = join(ROOT, '.smoke-cache', 'rf64-large-sparse.wav')
  const largeRow = await evaluate(client,
    `window.api.invoke('recordings:create', { title: 'Large RF64 probe', source: 'imported' })`)
  const largeDb = new DatabaseSync(join(info.userDataPath, 'sonascribe.db'))
  largeDb.prepare("UPDATE recordings SET source_path = ?, status = 'ready', duration_ms = 44739243 WHERE id = ?")
    .run(largePath, largeRow.id)
  largeDb.close()
  const largePlayback = await evaluate(client,
    audioProbe(`sonascribe-media://source/${largeRow.id}`, 44730))
  check('Chromium seeks across the real 4 GiB RF64 boundary',
    largePlayback.ok === true && near(largePlayback.duration * 1000, 44739243, 100) &&
    largePlayback.advanced === true && largePlayback.seeked === true,
    json(largePlayback))
  await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(largeRow.id)} })`)
}

// An id that resolves to nothing must fail rather than serve something.
const badMedia = await evaluate(client, audioProbe('sonascribe-media://source/does-not-exist'))
check('media protocol refuses unknown ids', badMedia.ok === false, `why=${badMedia.why}`)

const traversal = await evaluate(
  client,
  audioProbe('sonascribe-media://source/..%2F..%2F..%2Fwindows%2Fwin.ini')
)
check('media protocol rejects path traversal', traversal.ok === false, `why=${traversal.why}`)

// ---- Phase 3: peaks ----

const peaks = await evaluate(
  client,
  `window.api.invoke('peaks:get', { recordingId: ${json(tone.id)}, buckets: 200 })`
)
check('peaks:get returns the requested resolution',
  peaks?.min?.length === 200 && peaks?.max?.length === 200,
  `${peaks?.min?.length}/${peaks?.max?.length} buckets`)
check('peaks are a signed min <= 0 <= max envelope',
  peaks.min.every((v, i) => typeof v === 'number' && v <= 0 && v <= peaks.max[i]) &&
    peaks.max.every((v) => typeof v === 'number' && v >= 0))
check('peaks duration matches the recording', near(peaks.durationMs, tone.durationMs, 100),
  `${peaks.durationMs}ms`)

// ---- Phase 4: settings ----

const settingsBefore = await evaluate(client, `window.api.invoke('settings:get')`)
check('settings:get returns the trimmed recording settings',
  typeof settingsBefore?.captureSystemAudio === 'boolean' &&
    typeof settingsBefore?.noiseSuppression === 'boolean' &&
    typeof settingsBefore?.echoCancellation === 'boolean',
  json(settingsBefore))

const settingsAfter = await evaluate(
  client,
  `window.api.invoke('settings:set', { noiseSuppression: true, echoCancellation: true })`
)
check('settings:set persists changes',
  settingsAfter.noiseSuppression === true && settingsAfter.echoCancellation === true,
  json(settingsAfter))
await evaluate(client, `window.api.invoke('settings:set', { noiseSuppression: false, echoCancellation: false })`)

const transcriptionBefore = await evaluate(client, `window.api.invoke('transcription:getSettings')`)
check('transcription defaults to automatic backend without a helper folder',
  transcriptionBefore?.backend === 'auto' && transcriptionBefore?.acceleratorDir === null && transcriptionBefore?.resourceProfile === 'balanced')
const transcriptionAfter = await evaluate(client,
  `window.api.invoke('transcription:setSettings', { backend: 'cpu', acceleratorDir: ${json(ROOT)}, resourceProfile: 'low-memory' })`)
const transcriptionReloaded = await evaluate(client, `window.api.invoke('transcription:getSettings')`)
check('transcription backend, helper folder and resource profile persist through IPC',
  transcriptionAfter?.backend === 'cpu' && transcriptionReloaded?.acceleratorDir === ROOT && transcriptionReloaded?.resourceProfile === 'low-memory')
const backendStatus = await evaluate(client, `window.api.invoke('transcription:getBackendStatus', { engine: 'parakeet' })`)
check('CPU backend status is explicit', backendStatus?.state === 'cpu' && backendStatus?.backend === 'cpu')
// The hardware/version probe must degrade to a usable report, never block Settings.
check('backend status reports probed adapters and the bundled helper version',
  Array.isArray(backendStatus?.adapters) &&
  (backendStatus?.bundledVersion === null || /^\d+\.\d+/.test(backendStatus.bundledVersion)) &&
  backendStatus?.helperVersion === null)
const badBackend = await evaluate(client,
  `window.api.invoke('transcription:setSettings', { backend: 'invalid' }).then(() => 'ACCEPTED').catch(() => 'REJECTED')`)
check('unsupported transcription backend is rejected', badBackend === 'REJECTED')
await evaluate(client, `window.api.invoke('transcription:setSettings', { backend: 'auto', acceleratorDir: null, resourceProfile: 'balanced' })`)

// ---- Phase 4b: storage relocation ----

const storageBefore = await evaluate(client, `window.api.invoke('storage:get')`)
check('storage:get reports the default location', storageBefore?.isDefault === true, json(storageBefore))
check('storage:get mediaRoot matches the default', storageBefore?.mediaRoot === storageBefore?.defaultMediaRoot)

const customMedia = join(FIXTURES, 'custom-media')
const relocated = await evaluate(
  client,
  `window.api.invoke('storage:relocate', { folder: ${json(customMedia)} })`
)
check('storage:relocate moves to the chosen folder',
  relocated?.mediaRoot === join(customMedia, 'SonaScribe Recordings'), json(relocated))

const storageAfterMove = await evaluate(client, `window.api.invoke('storage:get')`)
check('storage:get reflects the custom location', storageAfterMove?.isDefault === false, json(storageAfterMove))

const toneAfterMove = await evaluate(client, `window.api.invoke('recordings:get', { id: ${json(tone.id)} })`)
check('an existing recording\'s source_path was rewritten under the new root',
  toneAfterMove?.sourcePath?.startsWith(customMedia), toneAfterMove?.sourcePath)

const movedHeader = await readWavHeader(toneAfterMove.sourcePath)
check('the moved file is intact and still a valid WAV',
  movedHeader.dataBytes > 0 && near(movedHeader.durationMs, tone.durationMs, 100),
  `${movedHeader.durationMs}ms`)

const relocatedPlayback = await evaluate(client, audioProbe(`sonascribe-media://source/${tone.id}`))
check('the relocated recording still plays over the media protocol',
  relocatedPlayback.ok === true, relocatedPlayback.ok ? `duration=${relocatedPlayback.duration}s` : relocatedPlayback.why)

const nestedRejected = await evaluate(
  client,
  `window.api.invoke('storage:relocate', { folder: ${json(join(relocated.mediaRoot, 'nested'))} })
     .then(() => 'RESOLVED').catch((e) => 'REJECTED: ' + e.message)`
)
check('relocating into a nested subfolder is rejected', String(nestedRejected).startsWith('REJECTED'))

const movedBack = await evaluate(
  client,
  `window.api.invoke('storage:relocate', { folder: ${json(storageBefore.defaultMediaRoot)} })`
)
check('storage:relocate moves back to the default folder',
  movedBack?.mediaRoot === storageBefore.defaultMediaRoot, json(movedBack))

const storageAfterRestore = await evaluate(client, `window.api.invoke('storage:get')`)
check('isDefault is true again after moving back (no stale override)',
  storageAfterRestore?.isDefault === true, json(storageAfterRestore))

// toneRow.sourcePath is stale after the round trip; refresh it for later phases.
const toneAfterRestore = await evaluate(client, `window.api.invoke('recordings:get', { id: ${json(tone.id)} })`)
toneRow.sourcePath = toneAfterRestore.sourcePath

// ---- Phase 5: recording (mixed single-track capture) ----

/**
 * Streams a WAV's PCM payload through the recording IPC as if it had come
 * from the capture worklet's combined (already-mixed) node. This exercises
 * the real writer and duration bookkeeping without a physical microphone.
 */
async function streamWav(client, wavPath) {
  const { readFile } = await import('node:fs/promises')
  const raw = await readFile(wavPath)
  const header = await readWavHeader(wavPath)
  const dataOffset = raw.indexOf('data', 12, 'ascii') + 8
  const pcm = raw.subarray(dataOffset, dataOffset + header.dataBytes)

  const CHUNK = 32768
  for (let at = 0; at < pcm.length; at += CHUNK) {
    const slice = pcm.subarray(at, Math.min(at + CHUNK, pcm.length))
    await evaluate(client, `
      (async () => {
        const bin = atob(${json(slice.toString('base64'))});
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        await window.api.invoke('recording:chunk', { samples: bytes });
      })()
    `)
  }
  return header.durationMs
}

const beforeInvalidStart = await evaluate(client, `window.api.invoke('recordings:list').then(rows => rows.length)`)
const invalidStart = await evaluate(client, `(async () => {
  try {
    await window.api.invoke('recording:start', { hasSystemAudio: false, sampleRate: 0 })
    return 'accepted'
  } catch { return 'rejected' }
})()`)
const afterInvalidStart = await evaluate(client, `window.api.invoke('recordings:list').then(rows => rows.length)`)
check('invalid capture rate is rejected before creating a row',
  invalidStart === 'rejected' && afterInvalidStart === beforeInvalidStart)

const started = await evaluate(
  client,
  `window.api.invoke('recording:start', { title: 'SMOKE RECORDING', hasSystemAudio: true, sampleRate: ${header.sampleRate} })`
)
check('recording:start creates a row', typeof started?.id === 'string',
  `status=${started?.status}`)

const writtenMs = await streamWav(client, toneRow.sourcePath)

// Pausing must drop audio rather than buffer it.
await evaluate(client, `window.api.invoke('recording:pause', { paused: true })`)
await streamWav(client, toneRow.sourcePath)
await evaluate(client, `window.api.invoke('recording:pause', { paused: false })`)

const summary = await evaluate(client, `window.api.invoke('recording:stop')`)
check('recording:stop returns a duration', typeof summary?.durationMs === 'number')
check('recording is not flagged silent', summary?.silent === false, json(summary))
check('duration matches what was written (paused audio discarded)',
  near(summary.durationMs, writtenMs, 100),
  `${summary.durationMs}ms vs ${writtenMs}ms`)

const recRow = await evaluate(
  client,
  `window.api.invoke('recordings:get', { id: ${json(summary.recordingId)} })`
)
check('recording is ready with a source file',
  recRow.status === 'ready' && typeof recRow.sourcePath === 'string', recRow.status)

const recHeader = await readWavHeader(recRow.sourcePath)
check('recorded WAV matches the sample rate it was started with',
  recHeader.sampleRate === header.sampleRate, `${recHeader.sampleRate}Hz`)

await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(summary.recordingId)} })`)

// A silent capture is still the user's original media and must be retained.
await evaluate(
  client,
  `window.api.invoke('recording:start', { title: 'SMOKE SILENT', hasSystemAudio: false, sampleRate: 48000 })`
)
await evaluate(client, `
  (async () => {
    const bytes = new Uint8Array(48000); // digital silence
    await window.api.invoke('recording:chunk', { samples: bytes });
  })()
`)
const silentSummary = await evaluate(client, `window.api.invoke('recording:stop')`)
const silentRow = await evaluate(client,
  `window.api.invoke('recordings:get', { id: ${json(silentSummary.recordingId)} })`)
check('a digitally silent recording is saved with a warning',
  silentSummary.silent === true && silentRow.status === 'ready' &&
  typeof silentRow.sourcePath === 'string' && !!silentRow.error, json(silentSummary))
await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(silentSummary.recordingId)} })`)

// Cancelling must leave nothing behind.
const rowsBeforeCancel = (await evaluate(client, `window.api.invoke('recordings:list')`)).length
await evaluate(client, `window.api.invoke('recording:start', { hasSystemAudio: false, sampleRate: 48000 })`)
await evaluate(client, `window.api.invoke('recording:cancel')`)
const rowsAfterCancel = (await evaluate(client, `window.api.invoke('recordings:list')`)).length
check('cancelling a recording removes its row', rowsAfterCancel === rowsBeforeCancel)

// ---- Phase 6: live capture through the worklet ----

// Electron is launched with Chromium's fake media device, so getUserMedia and
// the AudioWorklet can be exercised for real rather than stubbed.
const live = await evaluate(client, `
  (async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      await ctx.audioWorklet.addModule('recorder-worklet.js');
      const src = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, 'recorder-processor', {
        numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1,
        channelCountMode: 'explicit', channelInterpretation: 'speakers'
      });
      let blocks = 0, samples = 0, peak = 0;
      node.port.onmessage = (e) => {
        if (e.data.type !== 'block') return;
        blocks++; samples += e.data.samples.length;
        if (e.data.peak > peak) peak = e.data.peak;
        node.port.postMessage({ type: 'credit' });
      };
      src.connect(node);
      await new Promise((r) => setTimeout(r, 2500));
      src.disconnect(); node.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      await ctx.close();
      return { ok: true, blocks, samples, peak, rate: ctx.sampleRate };
    } catch (e) {
      return { ok: false, why: e.name + ': ' + e.message };
    }
  })()
`)
check('getUserMedia + AudioWorklet capture works', live.ok === true,
  live.ok ? `${live.blocks} blocks, ${live.samples} samples` : live.why)
if (live.ok) {
  // Chromium's fake device emits a tone, so silence would mean the graph is
  // connected but not actually carrying audio.
  check('worklet received non-silent audio', live.peak > 0.01, `peak=${live.peak?.toFixed(3)}`)
  check('sample count is plausible for the elapsed time', live.samples > 0, `${live.samples} samples`)
}

/** Two sources connected to the same node input must sum, not overwrite. */
const mixing = await evaluate(client, `
  (async () => {
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule('recorder-worklet.js');
    const node = new AudioWorkletNode(ctx, 'recorder-processor', {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1,
      channelCountMode: 'explicit', channelInterpretation: 'speakers'
    });
    const oscA = new OscillatorNode(ctx, { frequency: 220 });
    const oscB = new OscillatorNode(ctx, { frequency: 330 });
    let peak = 0;
    node.port.onmessage = (e) => {
      if (e.data.type !== 'block') return;
      if (e.data.peak > peak) peak = e.data.peak;
      node.port.postMessage({ type: 'credit' });
    };
    oscA.connect(node); oscB.connect(node);
    oscA.start(); oscB.start();
    await new Promise((r) => setTimeout(r, 300));
    oscA.stop(); oscB.stop();
    await ctx.close();
    return { peak };
  })()
`)
check('two sources fed into one node sum into an audible signal',
  mixing.peak > 0.01, `peak=${mixing.peak?.toFixed(3)}`)

// Exercise the real Record screen's worklet -> IPC -> stop flush handshake.
await evaluate(client, `window.api.invoke('settings:set', { captureSystemAudio: false })`)
const savedMicId = await evaluate(client, `(async () => {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.find((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')?.deviceId ?? null;
})()`)
if (savedMicId) {
  await evaluate(client, `window.api.invoke('settings:set', { micDeviceId: ${json(savedMicId)} })`)
  await evaluate(client, `
    window.__micRequests = [];
    window.__originalGetUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      window.__micRequests.push(constraints);
      if (window.__micRequests.length === 1) await new Promise((resolve) => setTimeout(resolve, 500));
      return window.__originalGetUserMedia(constraints);
    };
    true
  `)
} else {
  skip('saved microphone startup', 'the fake media device exposed no non-default audio input id')
}
await evaluate(client, `location.hash = '#/record'; true`)
let recordReady = false
for (let i = 0; i < 50; i++) {
  recordReady = await evaluate(client,
    `[...document.querySelectorAll('button')].some((b) => b.textContent.includes('Start recording') && !b.disabled)`)
  if (recordReady) break
  await new Promise((r) => setTimeout(r, 200))
}
check('Record screen opens a capture device', recordReady)
if (savedMicId) {
  const micRequests = await evaluate(client, `window.__micRequests`)
  check('Record screen opens the saved microphone on its first attempt',
    micRequests[0]?.audio?.deviceId?.exact === savedMicId,
    json(micRequests.map((request) => request.audio?.deviceId ?? null)))
  await evaluate(client, `
    navigator.mediaDevices.getUserMedia = window.__originalGetUserMedia;
    delete window.__originalGetUserMedia;
    true
  `)
}
let uiRecordingId = null
if (recordReady) {
  await evaluate(client,
    `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Start recording'))?.click(); true`)
  for (let i = 0; i < 50; i++) {
    const status = await evaluate(client, `window.api.invoke('recording:status')`)
    if (status?.recordingId) { uiRecordingId = status.recordingId; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  check('Record screen starts a main-process recording', typeof uiRecordingId === 'string')
  if (uiRecordingId) {
    await new Promise((r) => setTimeout(r, 900))
    await evaluate(client,
      `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Stop and save'))?.click(); true`)
    const [uiRow] = await waitForIngest(client, [uiRecordingId], 15_000)
    check('Record screen stop flushes and saves playable audio',
      uiRow.status === 'ready' && uiRow.durationMs > 300 && existsSync(uiRow.sourcePath),
      `${uiRow.status}, ${uiRow.durationMs}ms`)
    await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(uiRecordingId)} })`)
  }
}

// ---- transcription (optional: engines and models are not always present) ----

// whisper-cli/parakeet-cli ship per platform and resolve from PATH on macOS
// (`brew install whisper-cpp` supplies both), while the models are a
// user-triggered runtime download into <userData>/models. None of that is
// guaranteed on a given machine, so this whole section skips rather than
// fails when a piece is missing. It never downloads a model itself: that is
// hundreds of megabytes and a deliberate user action.
//
// Every engine with a model on disk is exercised, not just the first: the two
// runners share nothing but their option/result shape, and Parakeet is the
// default engine, so testing whichever happened to be listed first would
// leave the other unverified. What this can't reach is Parakeet's chunked
// path, which needs over ten minutes of audio (see audio-chunks.ts's
// CHUNK_THRESHOLD_MS) — too slow to synthesize and transcribe here.
const asrInfo = await evaluate(client, `window.api.invoke('app:info')`)
const engines = asrInfo.availableEngines ?? []
const installedModels = engines.length
  ? (await evaluate(client, `window.api.invoke('models:list')`)).filter((m) => m.installed)
  : []
// src/shared/models.ts holds the id -> engine mapping, but this script can't
// import TypeScript; the catalogue prefixes every Parakeet id, so the name
// carries the engine.
const engineOfModel = (id) => (id.startsWith('parakeet') ? 'parakeet' : 'whisper')
const runnable = engines
  .map((engine) => ({
    engine,
    modelId: installedModels.find((m) => engineOfModel(m.id) === engine)?.id
  }))
  .filter((candidate) => candidate.modelId)

/**
 * Transcribes one fixture with one engine and checks the result. `speech` is
 * null where no OS synthesizer produced known words, in which case the
 * content assertion is skipped but the rest of the path still runs.
 */
async function checkTranscription({ engine, modelId }, fixture, speech) {
  const settings = await evaluate(client, `window.api.invoke('transcription:setSettings', ${
    json({ engine, modelId: { [engine]: modelId }, language: 'en' })
  })`)
  check(`transcription:setSettings selects ${engine}`,
    settings.engine === engine && settings.modelId?.[engine] === modelId,
    json({ engine: settings.engine, model: settings.modelId?.[engine] }))

  const [row] = await evaluate(client,
    `window.api.invoke('recordings:import', ${json({ paths: [fixture] })})`)
  const [ingested] = await waitForIngest(client, [row.id])
  check(`[${engine}] fixture imported`, ingested.status === 'ready',
    `status=${ingested.status} ${ingested.errorMessage ?? ''}`)

  await evaluate(client, `
    window.__asrProgress = [];
    window.api.on('transcript:progress', (e) => { window.__asrProgress.push(e.fraction) });
    true
  `)

  const active = await evaluate(client, `
    window.api.invoke('transcript:start', { recordingId: ${json(row.id)} })
      .then(() => window.api.invoke('transcript:listActive'))
  `)
  check(`[${engine}] transcript:listActive reports the job it just queued`,
    active.some((j) => j.recordingId === row.id), json(active))

  const transcribed = await waitForTranscript(client, row.id)
  check(`[${engine}] transcription reaches ready`, transcribed.transcriptStatus === 'ready',
    `status=${transcribed.transcriptStatus} err=${transcribed.transcriptError ?? ''}`)
  const completedSettings = await evaluate(client, `window.api.invoke('transcription:getSettings')`)
  check(`[${engine}] actual backend used is available in Settings`,
    completedSettings.lastRun?.engine === engine && completedSettings.lastRun.backends?.length > 0,
    json(completedSettings.lastRun))
  check(`[${engine}] the row records which model produced the transcript`,
    transcribed.modelId === modelId, `${transcribed.modelId} vs ${modelId}`)

  const utterances = await evaluate(client,
    `window.api.invoke('transcript:get', { recordingId: ${json(row.id)} })`)
  check(`[${engine}] transcript:get returns utterances`, utterances.length > 0,
    `${utterances.length} utterances`)

  const words = utterances.flatMap((u) => u.words ?? [])
  check(`[${engine}] utterances carry per-word timings`, words.length > 0, `${words.length} words`)
  check(`[${engine}] word timings run forward and stay inside the recording`,
    words.length > 0 &&
      words.every((w, i) => w.startMs <= w.endMs && (i === 0 || w.startMs >= words[i - 1].startMs)) &&
      words.every((w) => w.endMs <= (transcribed.durationMs ?? 0) + 1000),
    `0..${words.at(-1)?.endMs}ms of ${transcribed.durationMs}ms`)

  const progress = await evaluate(client, `window.__asrProgress`)
  check(`[${engine}] transcript:progress events were pushed to the renderer`,
    progress.length > 0, `${progress.length} events`)

  if (speech) {
    const text = utterances.map((u) => u.text).join(' ').toLowerCase()
    check(`[${engine}] the transcript contains the words that were spoken`,
      text.includes('quick brown fox') && text.includes('lazy dog'),
      json(text.slice(0, 120)))
  }

  return row.id
}

const asrRows = []
if (!engines.length) {
  skip('transcription', 'neither whisper-cli nor parakeet-cli resolves here')
} else if (!runnable.length) {
  skip('transcription', `${engines.join(' + ')} available, but no model is downloaded`)
} else {
  const speech = await buildSpeechFixture(ffmpegPath())
  if (!speech) skip('transcript content', 'no OS speech synthesizer to generate known words')
  for (const engine of engines) {
    if (!runnable.some((r) => r.engine === engine))
      skip(`transcription via ${engine}`, 'no model downloaded for this engine')
  }
  // The tone fixture stands in where no synthesizer exists: it still proves
  // resample -> spawn -> parse -> rows, just not recognition quality.
  for (const candidate of runnable) {
    asrRows.push(await checkTranscription(candidate, speech ?? mp3, speech))
  }
}

// ---- speaker detection (needs a transcript, and its own sidecar) ----

// Runs against the transcript the section above just produced, so it is
// skipped for the same reasons plus one of its own: the sherpa-onnx diarizer
// and its two bundled ONNX models come from `npm run sidecars`, and
// `speakers:detect` is what reports them missing. An invalid speaker count is
// rejected before any of that is consulted, so that check needs no sidecar.
const badCount = await evaluate(client, `
  window.api.invoke('speakers:detect', { recordingId: ${json(tone.id)}, numSpeakers: 0 })
    .then(() => 'ACCEPTED').catch((e) => 'REJECTED: ' + e.message)
`)
check('speakers:detect rejects a speaker count outside 1..24',
  String(badCount).startsWith('REJECTED') && /whole number/.test(String(badCount)),
  json(String(badCount).slice(0, 110)))

const inheritedPreset = await evaluate(client, `
  window.api.invoke('speakers:detect', { recordingId: ${json(tone.id)}, splitting: 'toString' })
    .then(() => 'ACCEPTED').catch((e) => 'REJECTED: ' + e.message)
`)
check('speakers:detect rejects an inherited object property as a preset',
  String(inheritedPreset).startsWith('REJECTED') && /Unknown splitting preset/.test(String(inheritedPreset)),
  json(String(inheritedPreset).slice(0, 110)))

if (!asrRows.length) {
  skip('speaker detection', 'no transcript to detect speakers in')
} else {
  const target = asrRows[0]
  const queued = await evaluate(client, `
    window.api.invoke('speakers:detect', { recordingId: ${json(target)}, numSpeakers: 2 })
      .then(() => 'QUEUED').catch((e) => 'REJECTED: ' + e.message)
  `)
  if (String(queued).startsWith('REJECTED')) {
    // "helper is missing" / "models are missing" is a machine without the
    // sidecar, not a failure; anything else is a real rejection.
    const missing = /missing/.test(String(queued))
    if (missing) skip('speaker detection', String(queued).replace('REJECTED: ', ''))
    else check('speakers:detect queues a job', false, json(String(queued).slice(0, 110)))
  } else {
    const detected = await waitForSpeakers(client, target)
    check('speaker detection reaches ready', detected.speakerStatus === 'ready',
      `status=${detected.speakerStatus} err=${detected.speakerError ?? ''}`)

    const speakerRows = await evaluate(client,
      `window.api.invoke('speakers:list', { recordingId: ${json(target)} })`)
    check('speakers:list returns the detected speakers', speakerRows.length > 0,
      json(speakerRows.map((s) => s.displayName)))

    const attributed = await evaluate(client,
      `window.api.invoke('transcript:get', { recordingId: ${json(target)} })`)
    check('detection attributes transcript lines to a speaker',
      attributed.some((u) => u.speaker?.id),
      `${attributed.filter((u) => u.speaker?.id).length}/${attributed.length} lines attributed`)

    // The rename survives re-detection claim in CLAUDE.md's core flow.
    const first = speakerRows[0]
    await evaluate(client,
      `window.api.invoke('speakers:rename', ${json({ id: first.id, displayName: 'Smoke Speaker' })})`)
    await evaluate(client,
      `window.api.invoke('speakers:detect', { recordingId: ${json(target)}, numSpeakers: 2 })`)
    await waitForSpeakers(client, target)
    const afterRerun = await evaluate(client,
      `window.api.invoke('speakers:list', { recordingId: ${json(target)} })`)
    check('a renamed speaker survives re-running detection',
      afterRerun.some((s) => s.displayName === 'Smoke Speaker'),
      json(afterRerun.map((s) => s.displayName)))
  }
}

// ---- Editor UI: driving the real controls ----

await evaluate(client, `location.hash = '#/recordings/${tone.id}'`)
await new Promise((r) => setTimeout(r, 800))

const editorUi = await evaluate(client, `
  ({
    title: document.querySelector('.page__title-row h1')?.textContent ?? null,
    pill: document.querySelector('.pill')?.textContent ?? null,
    buttons: [...document.querySelectorAll('.page__actions button, .page__footer button')].map((b) => b.textContent)
  })
`)
check('the editor shows the recording title', editorUi.title === 'tone', json(editorUi))
check('status reads Ready', editorUi.pill === 'Ready', json(editorUi.pill))
await evaluate(client, `document.querySelector('.page__actions .overflow-menu__trigger')?.click(); true`)
const editorMenu = await evaluate(client,
  `[...document.querySelectorAll('.page__actions [role="menuitem"]')].map((b) => b.textContent.trim())`)
check('reveal-in-folder and delete controls are present',
  editorMenu.includes('Reveal in folder') && editorMenu.includes('Delete recording'),
  json(editorMenu))

// ---- Knowledge Base: real main-process HTTP client against a loopback mock ----
let chatMode = 'valid'
let chatCalls = 0
/** What the notes mode returns as the model's JSON answer. */
let notesReply = ''
const ollamaMock = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json')
  if (request.url === '/api/embed') return response.end(json({ embeddings: [[1, 0]] }))
  if (request.url === '/api/chat') {
    chatCalls++
    if (chatMode === 'hang') return
    if (chatMode === 'notes') {
      return response.end(json({ message: { role: 'assistant', content: notesReply } }))
    }
    if (chatMode === 'stream') {
      // Ollama streams newline-delimited JSON, one object per fragment, the
      // last carrying done:true and the run timings.
      response.setHeader('Content-Type', 'application/x-ndjson')
      for (const chunk of ['The ', 'fixture ', 'says ', 'hello.']) {
        response.write(json({ message: { role: 'assistant', content: chunk } }) + '\n')
      }
      return response.end(json({ message: { role: 'assistant', content: '' }, done: true, eval_count: 4 }) + '\n')
    }
    return response.end(chatMode === 'malformed'
      ? json({ message: {} })
      : json({ message: { role: 'assistant', content: 'The fixture says hello.' } }))
  }
  response.end(json({ version: 'fixture', models: [] }))
})
await new Promise((resolve) => ollamaMock.listen(0, '127.0.0.1', resolve))
const mockPort = ollamaMock.address().port
await evaluate(client, `window.api.invoke('rag:setSettings', {
  embeddingModel: 'fixture-embed', chatModel: 'fixture-chat',
  serverUrl: 'http://127.0.0.1:${mockPort}'
})`)
const fixtureDb = new DatabaseSync(join(info.userDataPath, 'sonascribe.db'))
fixtureDb.exec('PRAGMA busy_timeout = 10000')
fixtureDb.prepare(`INSERT INTO chunk_embeddings
  (id, recording_id, start_ms, end_ms, text, embedding, model_id, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(), tone.id, 0, 1000, 'Fixture transcript says hello.',
    new Uint8Array(new Float32Array([1, 0]).buffer), 'chunk-v1-800-1500:fixture-embed', Date.now())
fixtureDb.close()

const normalAsk = await evaluate(client, `window.api.invoke('ask:ask', {
  requestId: 'smoke-normal', question: 'What does the fixture say?', recordingId: ${json(tone.id)}
})`)
check('Ask returns a cited answer through loopback Ollama',
  normalAsk?.answer === 'The fixture says hello.' && normalAsk.citations?.length === 1)

chatMode = 'hang'
await evaluate(client, `window.__smokeAsk = window.api.invoke('ask:ask', {
  requestId: 'smoke-cancel', question: 'Can this request be cancelled?', recordingId: ${json(tone.id)}
}).then(() => 'RESOLVED').catch((e) => 'REJECTED: ' + e.message); 'started'`)
await new Promise((resolve) => setTimeout(resolve, 300))
const cancelStarted = Date.now()
await evaluate(client, `window.api.invoke('ask:cancel', { requestId: 'smoke-cancel' })`)
const cancelledAsk = await evaluate(client, `window.__smokeAsk`)
check('Ask cancellation stops a hung HTTP request promptly',
  String(cancelledAsk).startsWith('REJECTED') && Date.now() - cancelStarted < 3000,
  String(cancelledAsk))

chatMode = 'malformed'
const malformedAsk = await evaluate(client, `window.api.invoke('ask:ask', {
  requestId: 'smoke-malformed', question: 'Malformed?', recordingId: ${json(tone.id)}
}).then(() => 'RESOLVED').catch((e) => 'REJECTED: ' + e.message)`)
check('Ask rejects a malformed Ollama chat response',
  String(malformedAsk).includes('invalid chat response'))

// Streaming: the answer should arrive in fragments over ask:token while the
// invoke is still pending, and still resolve with the whole thing.
chatMode = 'stream'
await evaluate(client, `
  window.__smokeTokens = []
  window.api.on('ask:token', (f) => window.__smokeTokens.push(f))
  window.__smokeStreamed = window.api.invoke('ask:ask', {
    requestId: 'smoke-stream', question: 'What does the fixture say?', recordingId: ${json(tone.id)}
  })
  'started'
`)
const streamedAsk = await evaluate(client, `window.__smokeStreamed`)
const streamedTokens = await evaluate(client, `window.__smokeTokens`)
check('a streamed answer resolves with the whole text',
  streamedAsk?.answer === 'The fixture says hello.', json(streamedAsk?.answer))
check('the answer arrives as fragments on ask:token, tagged with its request',
  streamedTokens.length === 4 &&
    streamedTokens.every((f) => f.requestId === 'smoke-stream') &&
    streamedTokens.map((f) => f.chunk).join('') === 'The fixture says hello.',
  json(streamedTokens.map((f) => f.chunk)))

const oversizedAsk = await evaluate(client, `window.api.invoke('ask:ask', {
  requestId: 'smoke-oversized', question: 'X'.repeat(8001), recordingId: ${json(tone.id)}
}).then(() => 'RESOLVED').catch((e) => 'REJECTED: ' + e.message)`)
check('Ask rejects oversized questions', String(oversizedAsk).includes('too long'))

// ---- Recording notes: the same loopback mock, standing in for the chat model ----
// A transcript long enough to clear MIN_TRANSCRIPT_WORDS, with a sentence the
// fixture can quote back verbatim so quote resolution has something real to find.
const QUOTED = 'the fixture transcript records a long and deliberate sentence'
const notesDb = new DatabaseSync(join(info.userDataPath, 'sonascribe.db'))
notesDb.exec('PRAGMA busy_timeout = 10000')
const insertUtterance = notesDb.prepare(
  `INSERT INTO utterances (id, recording_id, start_ms, end_ms, text, confidence) VALUES (?, ?, ?, ?, ?, ?)`)
insertUtterance.run(randomUUID(), tone.id, 0, 4000, QUOTED, 1)
for (let i = 0; i < 6; i++) {
  insertUtterance.run(randomUUID(), tone.id, 4000 + i * 1000, 5000 + i * 1000,
    `filler line number ${i} adding words to clear the summary floor`, 1)
}
notesDb.close()

const blankNotes = await evaluate(client,
  `window.api.invoke('notes:get', { recordingId: ${json(tone.id)} })`)
check('a recording with no notes reports none', blankNotes?.status === 'none' && blankNotes.notes === null,
  json(blankNotes))

// One real quote and one the transcript never contained: the fabricated point
// must be dropped rather than shown with no anchor.
chatMode = 'notes'
notesReply = json({
  summary: 'The fixture transcript was summarized.',
  keyPoints: [
    { point: 'A real quote resolves to a timestamp.', quote: QUOTED },
    { point: 'An invented quote is dropped.', quote: 'this sentence was never spoken anywhere at all' }
  ]
})
await evaluate(client, `window.api.invoke('notes:generate', { recordingId: ${json(tone.id)} })`)
let notesState = null
for (let attempt = 0; attempt < 60; attempt++) {
  notesState = await evaluate(client,
    `window.api.invoke('notes:get', { recordingId: ${json(tone.id)} })`)
  if (notesState?.status === 'ready' || notesState?.status === 'failed') break
  await new Promise((resolve) => setTimeout(resolve, 250))
}
check('notes:generate produces a saved summary',
  notesState?.status === 'ready' && notesState.notes?.summary === 'The fixture transcript was summarized.',
  json(notesState?.status === 'ready' ? notesState.notes?.summary : notesState))
check('a key point whose quote is not in the transcript is dropped',
  notesState?.notes?.keyPoints?.length === 1 &&
  notesState.notes.keyPoints[0].point === 'A real quote resolves to a timestamp.',
  json(notesState?.notes?.keyPoints))
check('a surviving key point carries a resolved time range',
  notesState?.notes?.keyPoints?.[0]?.startMs === 0 && notesState.notes.keyPoints[0].endMs === 4000,
  json(notesState?.notes?.keyPoints?.[0]))

// The point of storing them: reopening a recording must not re-run the model.
const callsBeforeReread = chatCalls
const reread = await evaluate(client,
  `window.api.invoke('notes:get', { recordingId: ${json(tone.id)} })`)
check('saved notes are returned without calling the model again',
  chatCalls === callsBeforeReread && reread?.notes?.summary === notesState?.notes?.summary,
  `chat calls ${callsBeforeReread} -> ${chatCalls}`)

chatMode = 'hang'
await evaluate(client, `window.api.invoke('notes:generate', { recordingId: ${json(tone.id)} })`)
await new Promise((resolve) => setTimeout(resolve, 400))
const cancelNotesStarted = Date.now()
await evaluate(client, `window.api.invoke('notes:cancel', { recordingId: ${json(tone.id)} })`)
let afterCancel = null
for (let attempt = 0; attempt < 40; attempt++) {
  afterCancel = await evaluate(client,
    `window.api.invoke('notes:get', { recordingId: ${json(tone.id)} })`)
  if (afterCancel?.status !== 'generating') break
  await new Promise((resolve) => setTimeout(resolve, 250))
}
check('notes:cancel stops a hung generation and keeps the saved notes',
  afterCancel?.status !== 'generating' && afterCancel?.notes?.summary === notesState?.notes?.summary &&
  Date.now() - cancelNotesStarted < 12000,
  json({ status: afterCancel?.status, ms: Date.now() - cancelNotesStarted }))

chatMode = 'valid'
await evaluate(client, `window.api.invoke('rag:setSettings', {
  embeddingModel: '', chatModel: '', serverUrl: 'http://127.0.0.1:11434'
})`)

// With no chat model configured there is nothing to generate with, and the
// failure has to say so rather than looking like a broken run.
await evaluate(client, `window.api.invoke('notes:generate', { recordingId: ${json(tone.id)} })`)
let noModel = null
for (let attempt = 0; attempt < 40; attempt++) {
  noModel = await evaluate(client,
    `window.api.invoke('notes:get', { recordingId: ${json(tone.id)} })`)
  if (noModel?.status === 'failed') break
  await new Promise((resolve) => setTimeout(resolve, 250))
}
check('generating with no chat model fails with a setup message',
  noModel?.status === 'failed' && String(noModel.error).includes('chat model'),
  json({ status: noModel?.status, error: noModel?.error }))

ollamaMock.close()

// Hand-correcting a word must keep its playback timing: the Editor's
// word-follow UI is driven entirely by the returned `words` array. Do this
// after the separate SQLite-backed Ask fixture closes its connection.
if (asrRows.length) {
  const lines = await evaluate(client,
    `window.api.invoke('transcript:get', { recordingId: ${json(asrRows[0])} })`)
  const line = lines.find((candidate) => candidate.words.length > 1)
  if (line) {
    const correctedWords = line.words.map((word) => word.text)
    correctedWords[1] = 'corrected'
    await evaluate(client, `window.api.invoke('transcript:editUtterance', ${json({
      utteranceId: line.id, text: correctedWords.join(' ')
    })})`)
    const edited = await evaluate(client,
      `window.api.invoke('transcript:get', { recordingId: ${json(asrRows[0])} })`)
    const updated = edited.find((candidate) => candidate.id === line.id)
    check('editing one transcript word preserves timed playback follow',
      updated?.words.length === line.words.length &&
      updated.words[1].text === 'corrected' &&
      updated.words.every((word, index) =>
        word.startMs === line.words[index].startMs && word.endMs === line.words[index].endMs),
      json({ old: line.words.length, updated: updated?.words.length }))
    await evaluate(client, `location.hash = '#/recordings/${asrRows[0]}'; true`)
    let highlighted = null
    for (let attempt = 0; attempt < 40; attempt++) {
      highlighted = await evaluate(client, `(async () => {
        const audio = document.querySelector('audio');
        const word = [...document.querySelectorAll('.word')].find((node) => node.textContent.trim() === 'corrected');
        if (!audio || !word || audio.readyState < 1) return null;
        audio.currentTime = ${updated?.words[1]?.startMs ?? 0} / 1000;
        audio.dispatchEvent(new Event('timeupdate'));
        return document.querySelector('.word--now')?.textContent.trim() ?? null;
      })()`)
      if (highlighted === 'corrected') break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    check('the corrected word is highlighted at its playback time', highlighted === 'corrected', json(highlighted))
  } else {
    skip('edited transcript word timing', 'no multi-word utterance was produced')
  }
}

await evaluate(client, `location.hash = '#/library'`)

// ---- cleanup ----

await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(tone.id)} })`)
await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(clip.id)} })`)
for (const id of asrRows)
  await evaluate(client, `window.api.invoke('recordings:delete', { id: ${json(id)} })`)
const finalList = await evaluate(client, `window.api.invoke('recordings:list')`)
check('cleanup left the library empty of test rows',
  !finalList.some((r) => done.some((d) => d.id === r.id)))

await rm(FIXTURES, { recursive: true, force: true })
client.close()

const failed = checks.filter((c) => !c.passed)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed` +
  (skipped.length ? `, ${skipped.length} skipped` : ''))
if (failed.length) console.log('failed:\n  ' + failed.map((f) => f.name).join('\n  '))
process.exit(failed.length === 0 ? 0 : 1)
