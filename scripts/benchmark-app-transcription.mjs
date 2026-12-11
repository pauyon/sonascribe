/** One Parakeet job through the real Electron import and windowed ASR pipeline. */
import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const option = (flag) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null
const fixture = option('--fixture') && resolve(option('--fixture'))
const references = option('--references') && resolve(option('--references'))
const model = option('--model') && resolve(option('--model'))
const profile = option('--profile') && resolve(option('--profile'))
const out = option('--out') && resolve(option('--out'))
const backend = option('--backend') ?? 'cpu'
const resourceProfile = option('--resource-profile') ?? 'balanced'
const acceleratorDir = option('--accelerator-dir') && resolve(option('--accelerator-dir'))
const relativeProfile = profile && relative(join(ROOT, '.smoke-cache'), profile)
if (!fixture || !references || !model || !profile || !out ||
    !relativeProfile || isAbsolute(relativeProfile) || relativeProfile.startsWith('..') ||
    !['cpu', 'cuda', 'vulkan', 'metal'].includes(backend) ||
    !['balanced', 'low-memory'].includes(resourceProfile) ||
    (backend !== 'cpu' && !acceleratorDir)) {
  throw new Error('Usage: benchmark-app-transcription --fixture WAV --references TRANS.TXT --model GGML.bin --profile .smoke-cache/NAME/sonascribe --backend cpu|cuda|vulkan|metal [--accelerator-dir FOLDER] --out REPORT.json')
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const port = await new Promise((done) => {
  const server = createServer()
  server.listen(0, '127.0.0.1', () => {
    const number = server.address().port
    server.close(() => done(number))
  })
})
const electron = join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
await mkdir(join(profile, 'models'), { recursive: true })
const installedModel = join(profile, 'models', basename(model))
if (!(await stat(installedModel).catch(() => null))) await copyFile(model, installedModel)
const app = spawn(electron, ['.', '--remote-debugging-port=' + port, '--user-data-dir=' + profile],
  { cwd: ROOT, windowsHide: true, stdio: 'ignore' })

async function pageUrl() {
  for (let attempt = 0; attempt < 75; attempt++) {
    try {
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()
      const page = pages.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
      if (page) return page.webSocketDebuggerUrl
    } catch { /* Electron is still starting. */ }
    await sleep(400)
  }
  throw new Error('Electron did not expose a CDP page')
}
function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    const reply = pending.get(message.id)
    if (!reply) return
    pending.delete(message.id)
    message.error ? reply.reject(new Error(JSON.stringify(message.error))) : reply.resolve(message.result)
  })
  const ready = new Promise((done, reject) => {
    ws.addEventListener('open', done, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  return {
    close: () => ws.close(),
    async evaluate(expression) {
      await ready
      const result = await new Promise((done, reject) => {
        const next = ++id
        pending.set(next, { resolve: done, reject })
        ws.send(JSON.stringify({ id: next, method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true } }))
      })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? 'Renderer error')
      return result.result.value
    }
  }
}
function normalize(text) {
  return text.toUpperCase().replace(/[^A-Z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
}
function distance(reference, hypothesis) {
  let previous = Array.from({ length: hypothesis.length + 1 }, (_, i) => i)
  for (let i = 1; i <= reference.length; i++) {
    const row = [i]
    for (let j = 1; j <= hypothesis.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, previous[j] + 1,
        previous[j - 1] + Number(reference[i - 1] !== hypothesis[j - 1]))
    }
    previous = row
  }
  return previous[hypothesis.length]
}
async function waitForRow(client, recordingId, field, wanted, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const row = await client.evaluate("window.api.invoke('recordings:get', { id: " + JSON.stringify(recordingId) + ' })')
    if (row[field] === wanted) return row
    if (row[field] === 'failed') throw new Error(field + ' failed: ' + (row.transcriptError ?? row.error))
    await sleep(500)
  }
  throw new Error('Timed out waiting for ' + field + '=' + wanted)
}

let client
try {
  client = connect(await pageUrl())
  const info = await client.evaluate("window.api.invoke('app:info')")
  const models = await client.evaluate("window.api.invoke('models:list')")
  const modelId = 'parakeet-tdt-0.6b-v3-q4_0'
  if (!models.find((entry) => entry.id === modelId)?.installed) throw new Error('Pinned Parakeet model did not verify in isolated profile')
  await client.evaluate("window.api.invoke('transcription:setSettings', " + JSON.stringify({
    engine: 'parakeet', modelId: { parakeet: modelId }, backend, acceleratorDir, resourceProfile
  }) + ')')
  const [imported] = await client.evaluate("window.api.invoke('recordings:import', { paths: [" + JSON.stringify(fixture) + '] })')
  const ready = await waitForRow(client, imported.id, 'status', 'ready', 60_000)
  const logOffset = (await stat(info.logPath)).size
  await client.evaluate("window.api.invoke('transcript:start', { recordingId: " + JSON.stringify(imported.id) + ' })')
  const done = await waitForRow(client, imported.id, 'transcriptStatus', 'ready', 600_000)
  const utterances = await client.evaluate("window.api.invoke('transcript:get', { recordingId: " + JSON.stringify(imported.id) + ' })')
  const words = utterances.flatMap((line) => line.words ?? [])
  const ordered = words.every((word, index) => word.startMs >= 0 && word.endMs >= word.startMs &&
    (index === 0 || word.startMs >= words[index - 1].startMs))
  const fixtureId = basename(fixture, '.wav')
  const referenceLine = (await readFile(references, 'utf8')).trim()
  if (!referenceLine.startsWith(fixtureId + ' ')) throw new Error('Reference ID does not match fixture')
  const referenceWords = normalize(referenceLine.slice(fixtureId.length + 1))
  const hypothesisWords = normalize(words.map((word) => word.text).join(' '))
  const wordErrors = distance(referenceWords, hypothesisWords)
  let logs = ''
  for (let attempt = 0; attempt < 30; attempt++) {
    logs = (await readFile(info.logPath)).subarray(logOffset).toString('utf8')
    if (logs.includes('[transcription] timing')) break
    await sleep(100)
  }
  if (!logs.includes('[transcription] timing')) throw new Error('No timing record for completed job')
  const parseLastTiming = (label) => {
    const line = logs.split(/\r?\n/).filter((entry) => entry.includes(label)).at(-1)
    return line ? JSON.parse(line.slice(line.indexOf(label) + label.length).trim()) : null
  }
  const actualBackends = [...new Set(logs.split(/\r?\n/).flatMap((line) => {
    const match = /\[asr\] parakeet backend: (cpu|cuda|vulkan|metal)/i.exec(line)
    return match ? [match[1].toLowerCase()] : []
  }))]
  const completedSettings = await client.evaluate("window.api.invoke('transcription:getSettings')")
  const report = {
    createdAt: new Date().toISOString(), fixture: fixtureId, fixtureSha256: await sha256(fixture),
    model: basename(model), modelSha256: await sha256(model), backendRequested: backend, resourceProfile,
    backendsUsed: actualBackends, settingsLastRun: completedSettings.lastRun,
    appVersion: info.version, platform: info.platform,
    durationMs: ready.durationMs, wordCount: words.length, referenceWords: referenceWords.length,
    wordErrors, wer: wordErrors / referenceWords.length, timestampOrderValid: ordered,
    lastWordEndMs: words.at(-1)?.endMs ?? null, appTiming: parseLastTiming('[transcription] timing'),
    parakeetTiming: parseLastTiming('[parakeet] timing')
  }
  if (!ordered || words.length === 0 || done.transcriptStatus !== 'ready') throw new Error('Invalid completed transcript')
  if (!actualBackends.includes(backend) || !completedSettings.lastRun?.backends.includes(backend)) {
    throw new Error('Requested backend did not complete inference: ' + actualBackends.join('+'))
  }
  await writeFile(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log(backend + ': ' + words.length + ' words, WER ' + report.wer.toFixed(3) +
    ', app job ' + report.appTiming?.totalMs + ' ms, used ' + actualBackends.join('+'))
  console.log('Wrote ' + out)
} finally {
  client?.close()
  if (process.platform === 'win32') await exec('taskkill', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true }).catch(() => undefined)
  else app.kill()
}
