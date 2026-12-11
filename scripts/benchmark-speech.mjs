/**
 * Reproducible, opt-in speech benchmark for LibriSpeech chapter transcripts.
 * Example: node scripts/benchmark-speech.mjs --engine whisper --model <ggml-model> \
 *   --references <chapter.trans.txt> --fixture <id.wav> --out <report.json>
 * Add --exe <whisper-cli> for a candidate binary and --expect-gpu to reject
 * silent CPU fallback. Fixtures and model are local; nothing is uploaded.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { readWavHeader } from './lib/wav-header.mjs'
import { sampleChildMemory } from './lib/child-memory.mjs'
import { parseTokenTable } from '../src/main/services/parakeet-parse.ts'
import { acceleratorWasUsed } from '../src/main/services/asr-backend.ts'

function argsFor(flag) {
  const result = []
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === flag) result.push(process.argv[i + 1])
  return result
}

const model = argsFor('--model')[0]
const engine = argsFor('--engine')[0] ?? 'whisper'
const references = argsFor('--references')[0]
const fixtures = argsFor('--fixture')
const out = argsFor('--out')[0]
const runs = Number(argsFor('--runs')[0] ?? 3)
const threads = Number(argsFor('--threads')[0] ?? Math.max(1, Math.min(8, cpus().length - 2)))
const expectGpu = process.argv.includes('--expect-gpu')
const binary = `${engine}-cli${platform() === 'win32' ? '.exe' : ''}`
const defaultExe = resolve('resources/bin', { win32: 'win', darwin: 'mac', linux: 'linux' }[platform()], binary)
const exe = resolve(argsFor('--exe')[0] ?? defaultExe)
if (!['whisper', 'parakeet'].includes(engine) || !model || !references || fixtures.length === 0 || !out || !Number.isInteger(runs) || runs < 1 ||
    !Number.isInteger(threads) || threads < 1) {
  throw new Error('Usage: benchmark-speech --engine whisper|parakeet --model PATH --references chapter.trans.txt --fixture ID.wav [--fixture ID.wav...] --out REPORT.json [--exe CLI] [--runs 3] [--threads N] [--expect-gpu]')
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const block of createReadStream(path)) hash.update(block)
  return hash.digest('hex')
}

function words(text) {
  return text.toUpperCase().replace(/[^A-Z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean)
}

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

const referenceMap = new Map((await readFile(resolve(references), 'utf8')).trim().split(/\r?\n/).map((line) => {
  const split = line.indexOf(' ')
  return [line.slice(0, split), line.slice(split + 1)]
}))
const temp = await mkdtemp(join(tmpdir(), 'sonascribe-speech-'))
const results = []
try {
  for (const fixturePath of fixtures) {
    const wav = resolve(fixturePath)
    const id = basename(wav, '.wav')
    const reference = referenceMap.get(id)
    if (!reference) throw new Error(`No reference transcript for ${id}`)
    const info = await readWavHeader(wav)
    const entry = { id, wavSha256: await sha256(wav), durationMs: info.durationMs,
      reference, runs: [] }
    for (let run = 0; run < runs; run++) {
      const outputBase = join(temp, `result-${results.length}-${run}`)
      let output = ''
      const start = performance.now()
      const args = engine === 'whisper'
        ? ['-m', resolve(model), '-f', wav, '-l', 'en', '-t', String(threads), '-ojf', '-of', outputBase, '-pp', '-sow']
        : ['-m', resolve(model), '-f', wav, '-t', String(threads), '-ps']
      const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const stopMemorySampling = sampleChildMemory(child)
      child.stdout.on('data', (block) => { output += block.toString() })
      child.stderr.on('data', (block) => { output += block.toString() })
      let code
      let peakRssBytes
      try {
        code = await new Promise((resolveCode, reject) => {
          child.once('error', reject)
          child.once('close', resolveCode)
        })
      } finally {
        peakRssBytes = await stopMemorySampling()
      }
      if (code !== 0) throw new Error(`${exe} exited ${code}: ${output.slice(-2000)}`)
      const wallMs = Math.round(performance.now() - start)
      const segments = engine === 'whisper'
        ? (JSON.parse(await readFile(`${outputBase}.json`, 'utf8')).transcription ?? [])
        : null
      const parakeetWords = engine === 'parakeet' ? parseTokenTable(output) : null
      const hypothesis = engine === 'whisper'
        ? segments.map((segment) => segment.text).join(' ').trim()
        : parakeetWords.map((word) => word.text).join(' ').trim()
      const refWords = words(reference)
      const hypothesisWords = words(hypothesis)
      const errors = editDistance(refWords, hypothesisWords)
      const timestampOrderValid = engine === 'whisper'
        ? segments.every((segment, index) =>
          segment.offsets?.from >= 0 && segment.offsets?.to >= segment.offsets.from &&
          (index === 0 || segment.offsets.from >= segments[index - 1].offsets.from))
        : parakeetWords.every((word, index) =>
          word.startMs >= 0 && word.endMs >= word.startMs &&
          (index === 0 || word.startMs >= parakeetWords[index - 1].startMs))
      const gpuBackend = ['cuda', 'vulkan', 'metal'].find((backend) => acceleratorWasUsed(output, backend)) ?? null
      const gpuDetected = gpuBackend !== null
      if (expectGpu && !gpuDetected) throw new Error('Candidate silently used CPU; GPU backend was not loaded')
      if (engine === 'parakeet' && parakeetWords.length === 0) throw new Error('Parakeet produced no parsed words')
      entry.runs.push({ run: run + 1, wallMs, rtf: wallMs / info.durationMs,
        gpuDetected, gpuBackend, peakRssBytes, hypothesis, referenceWords: refWords.length, wordErrors: errors,
        wer: errors / refWords.length, timestampOrderValid,
        modelLoadMs: Number(output.match(/load time\s*=\s*([\d.]+) ms/)?.[1] ?? NaN) || null })
    }
    const times = entry.runs.map((run) => run.wallMs).sort((a, b) => a - b)
    entry.medianWallMs = times[Math.floor(times.length / 2)]
    entry.medianRtf = entry.medianWallMs / info.durationMs
    results.push(entry)
    console.log(`${id}: median ${entry.medianWallMs} ms, WER ${entry.runs[0].wer.toFixed(3)}, GPU ${entry.runs[0].gpuDetected}`)
  }
  const report = { createdAt: new Date().toISOString(), corpus: 'LibriSpeech test-clean (CC BY 4.0)', engine,
    platform: platform(), osRelease: release(), cpu: cpus()[0]?.model ?? null,
    totalMemoryBytes: totalmem(), threads, exe: basename(exe), exeSha256: await sha256(exe),
    model: basename(model), modelSha256: await sha256(resolve(model)),
    memoryMethod: platform() === 'linux' ? 'Sampled /proc VmHWM' : platform() === 'win32' ? 'Sampled tasklist working set' : 'Sampled ps RSS',
    note: 'First process is not a guaranteed cold OS cache. VRAM and word timestamp error are not measured; short-lived RSS peaks may be missed.',
    fixtures: results }
  await writeFile(resolve(out), JSON.stringify(report, null, 2) + '\n')
  console.log(`Wrote ${out}`)
} finally {
  await rm(temp, { recursive: true, force: true })
}
