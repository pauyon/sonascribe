/**
 * Local, opt-in Whisper CLI baseline. Example:
 * node scripts/benchmark-asr.mjs --model .smoke-cache/benchmark/ggml-tiny.en.bin \
 *   --fixture .smoke-cache/benchmark/short.wav --out docs/benchmark-local.json
 *
 * Pass --fixture more than once for the short, meeting and long fixture set.
 * The first run measures a cold process (not necessarily a cold OS file cache);
 * runs two and three are warm-cache repeats. No recording leaves this machine.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { cpus, freemem, platform, release, tmpdir, totalmem } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { readWavHeader } from './lib/wav-header.mjs'
import { sampleChildMemory } from './lib/child-memory.mjs'
import { acceleratorWasUsed } from '../src/main/services/asr-backend.ts'

function values(flag) {
  const result = []
  for (let i = 2; i < process.argv.length; i++) if (process.argv[i] === flag) result.push(process.argv[i + 1])
  return result
}

const model = values('--model')[0]
const fixtures = values('--fixture')
const out = values('--out')[0]
const threads = Number(values('--threads')[0] ?? Math.max(1, Math.min(8, cpus().length - 2)))
if (!model || fixtures.length === 0 || !out || !Number.isSafeInteger(threads) || threads < 1) {
  throw new Error('Usage: benchmark-asr --model <path> --fixture <wav> [--fixture <wav>...] --out <json> [--threads N]')
}

async function sha256(path) {
  const hash = createHash('sha256')
  for await (const data of createReadStream(path)) hash.update(data)
  return hash.digest('hex')
}

const exe = resolve(values('--exe')[0] ?? join('resources/bin', { win32: 'win/whisper-cli.exe', darwin: 'mac/whisper-cli', linux: 'linux/whisper-cli' }[platform()]))
const expectGpu = process.argv.includes('--expect-gpu')
const work = await mkdtemp(join(tmpdir(), 'sonascribe-benchmark-'))
const results = []
try {
  for (const fixturePath of fixtures) {
    const wav = resolve(fixturePath)
    const info = await readWavHeader(wav)
    const fixture = { name: basename(wav), sha256: await sha256(wav), durationMs: info.durationMs, runs: [] }
    for (let run = 0; run < 3; run++) {
      const outputBase = join(work, `result-${results.length}-${run}`)
      const started = performance.now()
      let stderr = ''
      const child = spawn(exe, ['-m', resolve(model), '-f', wav, '-l', 'auto', '-t', String(threads), '-ojf', '-of', outputBase, '-pp', '-sow'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
      const stopMemorySampling = sampleChildMemory(child)
      child.stderr.on('data', (block) => { stderr = (stderr + block.toString()).slice(-40_000) })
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
      if (code !== 0) throw new Error(`Whisper exited ${code} for ${fixture.name}`)
      const gpuDetected = ['cuda', 'vulkan', 'metal'].some((backend) => acceleratorWasUsed(stderr, backend))
      if (expectGpu && !gpuDetected) throw new Error('Candidate silently used CPU; GPU backend was not loaded')
      const wallMs = Math.round(performance.now() - started)
      const parsed = JSON.parse(await readFile(`${outputBase}.json`, 'utf8'))
      fixture.runs.push({ run: run + 1, cache: run === 0 ? 'first process' : 'warm OS cache', wallMs, rtf: wallMs / info.durationMs, segmentCount: parsed.transcription?.length ?? 0, gpuDetected, peakRssBytes })
    }
    const times = fixture.runs.map((run) => run.wallMs).sort((a, b) => a - b)
    fixture.medianWallMs = times[1]
    fixture.medianRtf = times[1] / info.durationMs
    results.push(fixture)
    console.log(`${fixture.name}: median ${times[1]} ms, RTF ${fixture.medianRtf.toFixed(3)}`)
  }
  const report = {
    createdAt: new Date().toISOString(),
    engine: 'whisper.cpp',
    model: { name: basename(model), sha256: await sha256(resolve(model)) },
    platform: platform(), osRelease: release(), cpu: cpus()[0]?.model ?? null,
    cores: cpus().length, totalMemoryBytes: totalmem(), freeMemoryBeforeReportBytes: freemem(),
    threads, backend: expectGpu ? 'GPU candidate (verified per run)' : 'detected per run',
    memoryMethod: platform() === 'linux' ? 'Sampled /proc VmHWM' : platform() === 'win32' ? 'Sampled tasklist working set' : 'Sampled ps RSS',
    note: 'RSS is sampled and may miss short-lived peaks. Quality/timestamp metrics were not measured. First process does not guarantee a cold OS file cache.',
    fixtures: results
  }
  await writeFile(resolve(out), JSON.stringify(report, null, 2) + '\n')
  console.log(`Wrote ${out}`)
} finally {
  await rm(work, { recursive: true, force: true })
}
