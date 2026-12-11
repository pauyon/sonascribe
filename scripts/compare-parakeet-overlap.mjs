/** Compare fixed Parakeet windows with and without overlap at the same cuts. */
import { spawn, execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { performance } from 'node:perf_hooks'
import { readWavHeader } from './lib/wav-header.mjs'
import { parseTokenTable } from '../src/main/services/parakeet-parse.ts'
import { planBoundaries } from '../src/main/services/audio-chunk-plan.ts'
import { acceleratorWasUsed } from '../src/main/services/asr-backend.ts'

const exec = promisify(execFile)
const option = (flag) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null
const fixture = option('--fixture') && resolve(option('--fixture'))
const references = option('--references') && resolve(option('--references'))
const model = option('--model') && resolve(option('--model'))
const exe = option('--exe') && resolve(option('--exe'))
const out = option('--out') && resolve(option('--out'))
const overlapMs = Number(option('--overlap-ms') ?? 500)
const threads = Number(option('--threads') ?? 8)
if (!fixture || !references || !model || !exe || !out || !Number.isInteger(overlapMs) || overlapMs < 0 || overlapMs > 2000 || !Number.isInteger(threads) || threads < 1) {
  throw new Error('Usage: compare-parakeet-overlap --fixture WAV --references TRANS.TXT --model GGML.bin --exe parakeet-cli --out REPORT.json [--overlap-ms 500]')
}
const ffmpeg = resolve('resources', 'bin', process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux',
  process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const info = await readWavHeader(fixture)
const referenceLine = (await readFile(references, 'utf8')).trim()
const fixtureId = basename(fixture, '.wav')
if (!referenceLine.startsWith(fixtureId + ' ')) throw new Error('Fixture and reference IDs differ')
const normalize = (text) => text.toUpperCase().replace(/[^A-Z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
const referenceWords = normalize(referenceLine.slice(fixtureId.length + 1))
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

const { stderr: silenceOutput } = await exec(ffmpeg,
  ['-hide_banner', '-i', fixture, '-af', 'silencedetect=noise=-50dB:d=0.4', '-f', 'null', '-'],
  { maxBuffer: 10_000_000 })
const silences = []
let pending = null
for (const line of silenceOutput.split(/\r?\n/)) {
  const start = /silence_start:\s*([\d.]+)/.exec(line)
  if (start) pending = Number(start[1]) * 1000
  const end = /silence_end:\s*([\d.]+)/.exec(line)
  if (end && pending != null) {
    silences.push({ startMs: pending, endMs: Number(end[1]) * 1000 })
    pending = null
  }
}
const edges = [0, ...planBoundaries(info.durationMs, silences, 2 * 60_000, 3 * 60_000), info.durationMs]
const scratch = await mkdtemp(join(tmpdir(), 'sonascribe-overlap-'))
async function runCli(wav) {
  const child = spawn(exe, ['-m', model, '-f', wav, '-t', String(threads), '-ps'], { windowsHide: true })
  let output = ''
  child.stdout.on('data', (block) => { output += block.toString() })
  child.stderr.on('data', (block) => { output += block.toString() })
  const code = await new Promise((done, reject) => {
    child.once('error', reject)
    child.once('close', done)
  })
  if (code !== 0) throw new Error('Parakeet exited ' + code + ': ' + output.slice(-1000))
  if (!acceleratorWasUsed(output, 'cuda')) throw new Error('CUDA did not initialize')
  return parseTokenTable(output)
}
async function evaluate(overlap) {
  const started = performance.now()
  const words = []
  const windowCounts = []
  const windowLastWordGapMs = []
  for (let index = 0; index < edges.length - 1; index++) {
    const coreStart = edges[index]
    const coreEnd = edges[index + 1]
    const start = Math.max(0, coreStart - overlap)
    const end = Math.min(info.durationMs, coreEnd + overlap)
    const chunk = join(scratch, 'chunk-' + overlap + '-' + index + '.wav')
    await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', (start / 1000).toFixed(3),
      '-t', ((end - start) / 1000).toFixed(3), '-i', fixture,
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-y', chunk], { maxBuffer: 1_000_000 })
    const parsed = await runCli(chunk)
    const selected = parsed.map((word) => ({ ...word, startMs: word.startMs + start, endMs: word.endMs + start }))
      .filter((word) => {
        const center = (word.startMs + word.endMs) / 2
        return center >= coreStart && (index === edges.length - 2 || center < coreEnd)
      })
    words.push(...selected)
    windowCounts.push(selected.length)
    windowLastWordGapMs.push(Math.round(coreEnd - (selected.at(-1)?.endMs ?? coreStart)))
  }
  const hypothesis = normalize(words.map((word) => word.text).join(' '))
  const wordErrors = distance(referenceWords, hypothesis)
  return {
    overlapMs: overlap, wallMs: Math.round(performance.now() - started),
    wordCount: words.length, wordErrors, wer: wordErrors / referenceWords.length,
    timestampOrderValid: words.every((word, index) => index === 0 || word.startMs >= words[index - 1].startMs),
    windowWordCounts: windowCounts, windowLastWordGapMs
  }
}
try {
  const baseline = await evaluate(0)
  const overlapped = await evaluate(overlapMs)
  const report = { createdAt: new Date().toISOString(), fixture: fixtureId, durationMs: info.durationMs, threads,
    boundariesMs: edges.slice(1, -1), referenceWords: referenceWords.length, baseline, overlapped,
    note: 'Direct CUDA CLI comparison at identical amplitude-silence cuts. This omits the app tail sweep and is not an end-to-end app timing.' }
  await writeFile(out, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' })
  console.log('No overlap WER ' + baseline.wer.toFixed(3) + '; ' + overlapMs + ' ms overlap WER ' + overlapped.wer.toFixed(3))
  console.log('Wrote ' + out)
} finally {
  if (!/^sonascribe-overlap-[^\\/]+$/.test(relative(resolve(tmpdir()), resolve(scratch)))) throw new Error('Unsafe scratch path')
  await rm(scratch, { recursive: true, force: true })
}
