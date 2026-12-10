/**
 * Reproducible, opt-in speech benchmark for LibriSpeech chapter transcripts.
 * Example: node scripts/benchmark-speech.mjs --model <ggml-model> \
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

function argsFor(flag) {
  const result = []
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === flag) result.push(process.argv[i + 1])
  return result
}

const model = argsFor('--model')[0]
const references = argsFor('--references')[0]
const fixtures = argsFor('--fixture')
const out = argsFor('--out')[0]
const runs = Number(argsFor('--runs')[0] ?? 3)
const threads = Number(argsFor('--threads')[0] ?? Math.max(1, Math.min(8, cpus().length - 2)))
const expectGpu = process.argv.includes('--expect-gpu')
const defaultExe = resolve('resources/bin', { win32: 'win/whisper-cli.exe', darwin: 'mac/whisper-cli', linux: 'linux/whisper-cli' }[platform()])
const exe = resolve(argsFor('--exe')[0] ?? defaultExe)
if (!model || !references || fixtures.length === 0 || !out || !Number.isInteger(runs) || runs < 1 ||
    !Number.isInteger(threads) || threads < 1) {
  throw new Error('Usage: benchmark-speech --model PATH --references chapter.trans.txt --fixture ID.wav [--fixture ID.wav...] --out REPORT.json [--exe whisper-cli] [--runs 3] [--threads N] [--expect-gpu]')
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
      let stderr = ''
      const start = performance.now()
      const child = spawn(exe, ['-m', resolve(model), '-f', wav, '-l', 'en', '-t', String(threads),
        '-ojf', '-of', outputBase, '-pp', '-sow'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr.on('data', (block) => { stderr = (stderr + block.toString()).slice(-40_000) })
      const code = await new Promise((resolveCode, reject) => {
        child.once('error', reject)
        child.once('close', resolveCode)
      })
      if (code !== 0) throw new Error(`${exe} exited ${code}: ${stderr.slice(-2000)}`)
      const wallMs = Math.round(performance.now() - start)
      const parsed = JSON.parse(await readFile(`${outputBase}.json`, 'utf8'))
      const segments = parsed.transcription ?? []
      const hypothesis = segments.map((segment) => segment.text).join(' ').trim()
      const refWords = words(reference)
      const hypothesisWords = words(hypothesis)
      const errors = editDistance(refWords, hypothesisWords)
      const timestampOrderValid = segments.every((segment, index) =>
        segment.offsets?.from >= 0 && segment.offsets?.to >= segment.offsets.from &&
        (index === 0 || segment.offsets.from >= segments[index - 1].offsets.from))
      const gpuDetected = /loaded (?:CUDA|Vulkan|Metal) backend|whisper_backend_init_gpu: device \d+: (?:CUDA|Vulkan|Metal)/i.test(stderr)
      if (expectGpu && !gpuDetected) throw new Error('Candidate silently used CPU; GPU backend was not loaded')
      entry.runs.push({ run: run + 1, wallMs, rtf: wallMs / info.durationMs,
        gpuDetected, hypothesis, referenceWords: refWords.length, wordErrors: errors,
        wer: errors / refWords.length, timestampOrderValid,
        modelLoadMs: Number(stderr.match(/load time\s*=\s*([\d.]+) ms/)?.[1] ?? NaN) || null })
    }
    const times = entry.runs.map((run) => run.wallMs).sort((a, b) => a - b)
    entry.medianWallMs = times[Math.floor(times.length / 2)]
    entry.medianRtf = entry.medianWallMs / info.durationMs
    results.push(entry)
    console.log(`${id}: median ${entry.medianWallMs} ms, WER ${entry.runs[0].wer.toFixed(3)}, GPU ${entry.runs[0].gpuDetected}`)
  }
  const report = { createdAt: new Date().toISOString(), corpus: 'LibriSpeech test-clean (CC BY 4.0)',
    platform: platform(), osRelease: release(), cpu: cpus()[0]?.model ?? null,
    totalMemoryBytes: totalmem(), threads, exe: basename(exe), exeSha256: await sha256(exe),
    model: basename(model), modelSha256: await sha256(resolve(model)),
    note: 'First process is not a guaranteed cold OS cache. Peak RSS, VRAM, and word timestamps are not measured.',
    fixtures: results }
  await writeFile(resolve(out), JSON.stringify(report, null, 2) + '\n')
  console.log(`Wrote ${out}`)
} finally {
  await rm(temp, { recursive: true, force: true })
}
