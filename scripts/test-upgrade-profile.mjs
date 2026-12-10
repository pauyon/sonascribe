/**
 * Drives an isolated old/new Electron app over CDP to create or verify a
 * disposable upgrade fixture. Start the desired app with port 9222 and a
 * scratch --user-data-dir first. Never point it at a real user profile.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

function flag(name) {
  const index = process.argv.indexOf(name)
  return index < 0 ? null : process.argv[index + 1]
}
const mode = flag('--mode')
const snapshotPath = flag('--snapshot')
const wavPath = flag('--wav')
if (!['create', 'verify'].includes(mode) || !snapshotPath || (mode === 'create' && !wavPath)) {
  throw new Error('Usage: test-upgrade-profile --mode create|verify --snapshot <json> [--wav <wav>]')
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

let target
for (let attempt = 0; attempt < 50; attempt++) {
  try {
    const pages = await fetch('http://127.0.0.1:9222/json/list').then((response) => response.json())
    target = pages.find((page) => page.type === 'page' && page.webSocketDebuggerUrl)
    if (target) break
  } catch { /* wait for Electron startup */ }
  await new Promise((resolveWait) => setTimeout(resolveWait, 200))
}
if (!target) throw new Error('No Electron page on CDP port 9222')

const socket = new WebSocket(target.webSocketDebuggerUrl)
const pending = new Map()
let nextId = 1
socket.addEventListener('message', (event) => {
  const result = JSON.parse(event.data)
  const request = pending.get(result.id)
  if (!request) return
  pending.delete(result.id)
  result.error ? request.reject(new Error(JSON.stringify(result.error))) : request.resolve(result.result)
})
await new Promise((resolveOpen, rejectOpen) => {
  socket.addEventListener('open', resolveOpen, { once: true })
  socket.addEventListener('error', rejectOpen, { once: true })
})
async function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolveSend, rejectSend) => {
    pending.set(id, { resolve: resolveSend, reject: rejectSend })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? 'Renderer evaluation failed')
  return response.result.value
}
const invoke = (channel, request) => evaluate(`window.api.invoke(${JSON.stringify(channel)}, ${JSON.stringify(request)})`)

try {
  await send('Runtime.enable')
  if (mode === 'create') {
    const imported = await invoke('recordings:import', { paths: [resolve(wavPath)] })
    if (imported.length !== 1) throw new Error(`Expected one import, got ${imported.length}`)
    const id = imported[0].id
    let recording
    for (let attempt = 0; attempt < 120; attempt++) {
      recording = await invoke('recordings:get', { id })
      if (recording?.status === 'ready') break
      if (recording?.status === 'failed') throw new Error(`Old app import failed: ${recording.error}`)
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    }
    if (recording?.status !== 'ready' || !recording.sourcePath) throw new Error('Old app import did not finish')
    const marker = { id: randomUUID(), timeMs: 100, label: 'Upgrade marker', color: '#e5a43b', notes: 'Retain this note' }
    recording = await invoke('recordings:setMarkers', { id, markers: [marker] })
    const snapshot = { id, title: recording.title, audioSha256: await sha256(recording.sourcePath), marker }
    await writeFile(resolve(snapshotPath), JSON.stringify(snapshot, null, 2) + '\n')
    console.log(`Created old-app fixture ${id}; WAV SHA-256 ${snapshot.audioSha256}`)
  } else {
    const snapshot = JSON.parse(await readFile(resolve(snapshotPath), 'utf8'))
    const recording = await invoke('recordings:get', { id: snapshot.id })
    if (!recording || recording.status !== 'ready' || !recording.sourcePath) throw new Error('Upgraded recording is unavailable')
    if (await sha256(recording.sourcePath) !== snapshot.audioSha256) throw new Error('Upgraded WAV hash changed')
    if (!recording.markers.some((marker) => marker.id === snapshot.marker.id && marker.notes === snapshot.marker.notes)) {
      throw new Error('Upgrade lost the marker note')
    }
    const utterances = await invoke('transcript:get', { recordingId: snapshot.id })
    console.log(`Verified upgraded WAV and marker for ${snapshot.id}; utterances=${utterances.length}`)
  }
} finally {
  socket.close()
}
