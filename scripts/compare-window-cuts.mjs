/**
 * Speech-aware window cuts against the amplitude silence cuts the app uses.
 *
 * PERF-03 asks whether VAD-guided boundaries beat `silencedetect`. A fixed
 * 500 ms overlap was tried first and lost speech (see
 * docs/benchmarks/multispeaker-window-check.md), so this compares the cut
 * *positions* instead, holding everything else equal: same fixture, same
 * window count, same binary, same model.
 *
 * The speech-activity source is the pyannote segmentation model this app
 * already ships for diarization, so nothing new has to be downloaded. The
 * diarizer reports who speaks when; the union of its segments is speech and
 * the gaps between them are not.
 *
 * Example:
 *   node scripts/compare-window-cuts.mjs --fixture F.wav --references F.trans.txt \
 *     --model <ggml-parakeet> --backend cuda --exe <cuda>/parakeet-cli.exe \
 *     --out docs/benchmarks/window-cut-comparison.json
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { platform, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { planBoundaries } from '../src/main/services/audio-chunk-plan.ts'
import { parseTokenTable } from '../src/main/services/parakeet-parse.ts'
import { readWavHeader } from './lib/wav-header.mjs'

const exec = promisify(execFile)
const option = (flag, fallback) => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : fallback
const osDir = { win32: 'win', darwin: 'mac', linux: 'linux' }[platform()]
const exeName = (name) => platform() === 'win32' ? name + '.exe' : name

const fixture = option('--fixture') && resolve(option('--fixture'))
const references = option('--references') && resolve(option('--references'))
const model = option('--model') && resolve(option('--model'))
const out = option('--out') && resolve(option('--out'))
const backend = option('--backend', 'cpu')
const parakeetExe = resolve(option('--exe', join('resources/bin', osDir, exeName('parakeet-cli'))))
const targetMs = Number(option('--target-ms', 120_000))
const speakers = Number(option('--speakers', 3))
const threads = Number(option('--threads', 16))
// diarize.ts's DEFAULT_WINDOW_SHIFT_RATIO: the library default of 0.1 is ~2.2x more work
// for the same speaker counts, so the app does not use it and neither does this comparison.
const shiftRatio = Number(option('--shift-ratio', 0.25))
if (!fixture || !references || !model || !out || !['cpu', 'cuda', 'vulkan', 'metal'].includes(backend)) {
  throw new Error('Usage: compare-window-cuts --fixture WAV --references TRANS.TXT --model GGML --out REPORT.json [--exe parakeet-cli] [--backend cpu|cuda] [--target-ms 120000] [--speakers 3]')
}

const ffmpeg = resolve('resources/bin', osDir, exeName('ffmpeg'))
const diarizer = resolve('resources/bin', osDir, exeName('sherpa-onnx-offline-speaker-diarization'))
const segmentationModel = resolve('resources/models/segmentation.onnx')
const embeddingModel = resolve('resources/models/speaker-embedding.onnx')

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

const normalize = (text) => text.toUpperCase().replace(/[^A-Z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)

function editDistance(reference, hypothesis) {
  let previous = Array.from({ length: hypothesis.length + 1 }, (_, i) => i)
  for (let i = 1; i <= reference.length; i++) {
    const current = [i]
    for (let j = 1; j <= hypothesis.length; j++) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
        previous[j - 1] + Number(reference[i - 1] !== hypothesis[j - 1]))
    }
    previous = current
  }
  return previous[hypothesis.length]
}

/** Exactly the filter audio-chunks.ts uses, so set A is the app's real cuts. */
async function amplitudeSilences(path) {
  const { stderr } = await exec(ffmpeg, ['-hide_banner', '-nostdin', '-i', path,
    '-af', 'silencedetect=noise=-50dB:d=0.4', '-f', 'null', '-'], { maxBuffer: 1 << 26 })
  const silences = []
  let pending = null
  for (const line of stderr.split('\n')) {
    const start = /silence_start:\s*([\d.]+)/.exec(line)
    if (start) pending = Number(start[1]) * 1000
    const end = /silence_end:\s*([\d.]+)/.exec(line)
    if (end && pending != null) {
      silences.push({ startMs: pending, endMs: Number(end[1]) * 1000 })
      pending = null
    }
  }
  return silences
}

/** Speech activity from the bundled pyannote segmentation model. */
async function speechSegments(path) {
  const started = performance.now()
  const { stdout, stderr } = await exec(diarizer, [
    `--segmentation.pyannote-model=${segmentationModel}`,
    `--embedding.model=${embeddingModel}`,
    `--clustering.num-clusters=${speakers}`,
    `--segmentation.num-threads=${threads}`,
    `--embedding.num-threads=${threads}`,
    `--segmentation.pyannote-window-shift-ratio=${shiftRatio}`,
    path
  ], { cwd: dirname(diarizer), maxBuffer: 1 << 26 })
  const segments = []
  for (const line of (stdout + stderr).split('\n')) {
    const match = /^\s*([\d.]+)\s*--\s*([\d.]+)\s+speaker_(\d+)\s*$/.exec(line)
    if (match) segments.push({ startMs: Math.round(Number(match[1]) * 1000), endMs: Math.round(Number(match[2]) * 1000) })
  }
  if (segments.length === 0) throw new Error('the diarizer reported no speech segments')
  segments.sort((a, b) => a.startMs - b.startMs)
  // Merge overlapping speakers: the union is "somebody is talking".
  const merged = [{ ...segments[0] }]
  for (const segment of segments.slice(1)) {
    const last = merged[merged.length - 1]
    if (segment.startMs <= last.endMs) last.endMs = Math.max(last.endMs, segment.endMs)
    else merged.push({ ...segment })
  }
  return { merged, diarizeMs: Math.round(performance.now() - started) }
}

const gapsBetween = (speech, durationMs) => {
  const gaps = []
  let cursor = 0
  for (const segment of speech) {
    if (segment.startMs > cursor) gaps.push({ startMs: cursor, endMs: segment.startMs })
    cursor = Math.max(cursor, segment.endMs)
  }
  if (cursor < durationMs) gaps.push({ startMs: cursor, endMs: durationMs })
  return gaps
}

/** Does this cut fall inside speech, and how far is the nearest quiet moment? */
function cutQuality(boundaryMs, speech) {
  const inside = speech.find((segment) => boundaryMs > segment.startMs && boundaryMs < segment.endMs)
  let distance = Infinity
  for (const segment of speech) {
    distance = Math.min(distance, Math.abs(boundaryMs - segment.startMs), Math.abs(boundaryMs - segment.endMs))
  }
  return { insideSpeech: Boolean(inside), msFromSpeechEdge: Number.isFinite(distance) ? Math.round(distance) : null }
}

async function transcribeWindows(boundaries, durationMs, workDir, label) {
  const edges = [0, ...boundaries, durationMs]
  const words = []
  const windows = []
  let totalMs = 0
  for (let index = 0; index < edges.length - 1; index++) {
    const startMs = edges[index]
    const endMs = edges[index + 1]
    const clip = join(workDir, `${label}-${index}.wav`)
    await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(startMs / 1000),
      '-t', String((endMs - startMs) / 1000), '-i', fixture, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', clip],
      { maxBuffer: 1 << 24 })
    const started = performance.now()
    const { stdout, stderr } = await exec(parakeetExe,
      ['-m', model, '-f', clip, '-ps', '-t', String(threads), ...(backend === 'cpu' ? ['-ng'] : [])],
      { cwd: dirname(parakeetExe), maxBuffer: 1 << 28 })
    const elapsed = performance.now() - started
    totalMs += elapsed
    const output = stdout + stderr
    const parsed = parseTokenTable(output).map((word) => ({ ...word, startMs: word.startMs + startMs, endMs: word.endMs + startMs }))
    words.push(...parsed)
    windows.push({
      index, startMs, endMs, words: parsed.length, ms: Math.round(elapsed),
      lastWordEndMs: parsed.length > 0 ? parsed[parsed.length - 1].endMs : null,
      // A window whose last word stops well before its end lost audio.
      tailGapMs: parsed.length > 0 ? Math.round(endMs - parsed[parsed.length - 1].endMs) : null,
      usedGpu: /using (CUDA|Vulkan|Metal)\d* backend/i.test(output)
    })
  }
  const ordered = words.every((word, index) => index === 0 || word.startMs >= words[index - 1].startMs)
  return { words, windows, totalMs: Math.round(totalMs), timestampOrderValid: ordered }
}

const info = await readWavHeader(fixture)
const durationMs = info.durationMs
const referenceText = (await readFile(references, 'utf8')).trim().split(/\r?\n/)
  .map((line) => line.slice(line.indexOf(' ') + 1)).join(' ')
const referenceWords = normalize(referenceText)

const silences = await amplitudeSilences(fixture)
const { merged: speech, diarizeMs } = await speechSegments(fixture)
const vadGaps = gapsBetween(speech, durationMs)
console.log(`${silences.length} amplitude silences, ${speech.length} speech segments, ${vadGaps.length} VAD gaps (diarizer ${(diarizeMs / 1000).toFixed(1)} s)`)

// Identical parameters: only the silence source differs.
const maxMs = Math.max(targetMs * 2, 600_000)
const sets = {
  amplitude: planBoundaries(durationMs, silences, targetMs, maxMs),
  vad: planBoundaries(durationMs, vadGaps, targetMs, maxMs)
}
console.log('amplitude cuts:', sets.amplitude.map((ms) => (ms / 1000).toFixed(1)).join(', '))
console.log('vad cuts:      ', sets.vad.map((ms) => (ms / 1000).toFixed(1)).join(', '))

const workDir = await mkdtemp(join(tmpdir(), 'sonascribe-cuts-'))
const report = {
  createdAt: new Date().toISOString(),
  fixture: fixture.split(/[\\/]/).pop(),
  fixtureSha256: await sha256(fixture),
  model: model.split(/[\\/]/).pop(),
  modelSha256: await sha256(model),
  backend,
  durationMs,
  targetMs,
  threads,
  speechActivity: {
    source: 'resources/models/segmentation.onnx via sherpa-onnx-offline-speaker-diarization',
    diarizeMs,
    windowShiftRatio: shiftRatio,
    segments: speech.length,
    speechMs: speech.reduce((total, segment) => total + (segment.endMs - segment.startMs), 0),
    gaps: vadGaps.length
  },
  amplitudeSilences: silences.length,
  referenceWords: referenceWords.length,
  results: {}
}

try {
  for (const [label, boundaries] of Object.entries(sets)) {
    const run = await transcribeWindows(boundaries, durationMs, workDir, label)
    const hypothesis = normalize(run.words.map((word) => word.text).join(' '))
    const errors = editDistance(referenceWords, hypothesis)
    report.results[label] = {
      boundariesMs: boundaries,
      windows: run.windows.length,
      cutQuality: boundaries.map((boundaryMs) => ({ boundaryMs, ...cutQuality(boundaryMs, speech) })),
      cutsInsideSpeech: boundaries.filter((boundaryMs) => cutQuality(boundaryMs, speech).insideSpeech).length,
      wordCount: hypothesis.length,
      wordErrors: errors,
      wer: errors / referenceWords.length,
      inferenceMs: run.totalMs,
      timestampOrderValid: run.timestampOrderValid,
      gpuVerifiedWindows: run.windows.filter((window) => window.usedGpu).length,
      maxTailGapMs: Math.max(...run.windows.map((window) => window.tailGapMs ?? 0)),
      windowDetail: run.windows
    }
    const result = report.results[label]
    console.log(`${label}: ${result.windows} windows, ${result.cutsInsideSpeech} cuts inside speech, ` +
      `WER ${(100 * result.wer).toFixed(2)}%, ${result.wordCount} words, ${(result.inferenceMs / 1000).toFixed(1)} s`)
  }
} finally {
  await rm(workDir, { recursive: true, force: true })
}

await writeFile(out, JSON.stringify(report, null, 2) + '\n')
console.log('wrote ' + out)
