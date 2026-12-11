import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp } from 'node:fs/promises'
import { resolveSidecar } from './sidecars'
import {
  type TranscribeOptions,
  type TranscriptionResult,
  type TranscriptSegment,
  type TranscriptWord
} from './transcription'
import { runManagedProcess, defaultThreads, SidecarProcessError } from './process'
import { acceleratorCandidate, acceleratorWasUsed, disableAcceleratorCandidate, type AcceleratorCandidate } from './asr-backend'

/**
 * Runs the whisper.cpp CLI and returns its structured output.
 *
 * The CLI writes JSON to a file rather than stdout, so a temporary directory
 * is used per run and cleaned up afterwards. Progress is parsed from stderr.
 * Unlike Parakeet, whisper.cpp windows long audio internally and reports
 * real incremental progress, so it needs none of the chunking in
 * `audio-chunks.ts` — it is simply handed the whole file.
 */

/** Shape of the `-ojf` (output-json-full) file, narrowed to what we consume. */
interface WhisperJson {
  result?: { language?: string }
  transcription?: Array<{
    offsets: { from: number; to: number }
    text: string
    tokens?: Array<{
      text: string
      offsets: { from: number; to: number }
      /** Token probability, 0..1. */
      p?: number
      id?: number
    }>
  }>
}

/** `whisper_print_progress_callback: progress =  42%` */
const PROGRESS_RE = /progress\s*=\s*(\d+)%/

/**
 * Whisper emits sub-word tokens (" fell", "ow"), plus bracketed control
 * tokens such as `[_BEG_]`. A new word starts at a token beginning with
 * whitespace; everything else attaches to the token before it, which is what
 * keeps contractions and trailing punctuation intact.
 */
function tokensToWords(
  tokens: NonNullable<NonNullable<WhisperJson['transcription']>[number]['tokens']>
): TranscriptWord[] {
  const words: TranscriptWord[] = []

  for (const token of tokens) {
    const raw = token.text ?? ''
    // Control tokens carry no transcript text. They come in two shapes —
    // [_BEG_], [_EOT_], [_SOT_] and the like, but also timestamp tokens such
    // as [_TT_480], which have no trailing underscore. Matching only the
    // first shape leaks timestamps into the transcript wherever text is
    // rebuilt from words rather than taken from whisper's own segment text.
    if (/^\[_.*\]$/.test(raw)) continue
    if (raw.trim() === '') continue

    const startsWord = raw.startsWith(' ')
    const text = raw.trim()
    const probability = typeof token.p === 'number' ? token.p : 1

    if (startsWord || words.length === 0) {
      words.push({
        text,
        startMs: token.offsets.from,
        endMs: token.offsets.to,
        probability
      })
      continue
    }

    // Continuation: extend the current word.
    const current = words[words.length - 1]
    current.text += text
    current.endMs = token.offsets.to
    // Keep the weakest token's probability — a word is only as trustworthy
    // as its least certain piece.
    current.probability = Math.min(current.probability, probability)
  }

  return words
}

function parseWhisperJson(json: WhisperJson): TranscriptionResult {
  const segments: TranscriptSegment[] = []

  for (const raw of json.transcription ?? []) {
    const words = raw.tokens ? tokensToWords(raw.tokens) : []
    const text = raw.text.trim()
    if (!text) continue
    // Whisper annotates non-speech as a bracketed placeholder —
    // [BLANK_AUDIO], [ Silence ], (upbeat music). These are not things
    // anyone said, and they read as a real utterance once rendered.
    if (/^[[(][^)\]]*[)\]]$/.test(text)) continue

    const confidence =
      words.length > 0
        ? words.reduce((sum, w) => sum + w.probability, 0) / words.length
        : null

    segments.push({
      startMs: raw.offsets.from,
      endMs: raw.offsets.to,
      text,
      words,
      confidence
    })
  }

  return { language: json.result?.language ?? null, segments }
}

export async function transcribeWithWhisper(
  options: TranscribeOptions
): Promise<TranscriptionResult> {
  const { wavPath, modelPath, language, onProgress, signal } = options
  const threads = options.threads ?? defaultThreads()

  const workDir = await mkdtemp(join(tmpdir(), 'sonascribe-whisper-'))
  const outputBase = join(workDir, 'result')

  try {
    const run = async (exe: string, candidate: AcceleratorCandidate | null): Promise<TranscriptionResult> => {
      await rm(`${outputBase}.json`, { force: true })
      const usedGpu = await runCli({ exe, wavPath, modelPath, language, threads, outputBase, onProgress, signal, noGpu: candidate === null, candidate })
      if (candidate && !usedGpu) throw new Error('GPU backend was not initialized')
      const raw = await readFile(`${outputBase}.json`, 'utf8')
      return parseWhisperJson(JSON.parse(raw) as WhisperJson)
    }

    const candidate = acceleratorCandidate('whisper-cli', options)
    if (candidate) {
      try {
        const result = await run(candidate.exe, candidate)
        options.onBackendUsed?.(candidate.backend)
        console.info('[asr] whisper backend: ' + candidate.backend)
        return result
      } catch (err) {
        if (signal?.aborted) throw err
        disableAcceleratorCandidate('whisper-cli', candidate, err)
      }
    }
    const result = await run(resolveSidecar('whisper-cli'), null)
    options.onBackendUsed?.('cpu')
    console.info('[asr] whisper backend: CPU')
    return result
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

async function runCli(opts: {
  exe: string
  wavPath: string
  modelPath: string
  language: string
  threads: number
  outputBase: string
  onProgress?: (fraction: number | null) => void
  signal?: AbortSignal
  noGpu: boolean
  candidate: AcceleratorCandidate | null
}): Promise<boolean> {
  const args = [
    '-m', opts.modelPath,
    '-f', opts.wavPath,
    '-l', opts.language,
    '-t', String(opts.threads),
    // Full JSON carries per-token offsets and probabilities, which segment
    // level output does not — and word timings are what paragraph
    // splitting and click-to-seek both need.
    '-ojf',
    '-of', opts.outputBase,
    '-pp',
    // Split segments at word boundaries so a segment never ends mid-word.
    '-sow'
  ]
  if (opts.noGpu) args.push('-ng')

  let lastPercent = -1
  let backendOutput = ''
  let usedGpu = false
  let gpuInitializationFailed = false

  const readStream = (text: string): void => {
    backendOutput = (backendOutput + text).slice(-10_000)
    if (opts.candidate) {
      usedGpu ||= acceleratorWasUsed(backendOutput, opts.candidate.backend)
      gpuInitializationFailed ||= /failed to initialize (?:CUDA|Vulkan|Metal)\d* backend/i.test(backendOutput)
    }
    const match = PROGRESS_RE.exec(text)
    if (match) {
      const percent = Number(match[1])
      // The CLI repeats the same percentage many times; only forward changes.
      if (percent !== lastPercent) {
        lastPercent = percent
        opts.onProgress?.(Math.min(1, percent / 100))
      }
    }
  }

  const { code, signalName, stderrTail } = await runManagedProcess({
    exe: opts.exe,
    args,
    signal: opts.signal,
    combinedTail: true,
    // Progress goes to stderr, but the transcript preview goes to stdout;
    // watch both so a build that routes them differently still reports
    // progress.
    onStderr: readStream,
    onStdout: readStream
  })

  if (code === 0) {
    opts.onProgress?.(1)
    return usedGpu && !gpuInitializationFailed
  }

  throw new SidecarProcessError(
    `whisper-cli exited with ${signalName ? `signal ${signalName}` : `code ${code}`}`,
    stderrTail.trim().split('\n').slice(-8).join('\n')
  )
}
