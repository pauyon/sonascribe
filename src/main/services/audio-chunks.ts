import { readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { freemem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runFfmpegCapture, baseArgs, ASR_CHANNELS, ASR_SAMPLE_RATE } from './ffmpeg'
import { readWavInfo } from './wav'
import { planBoundaries, planChunkSizing } from './audio-chunk-plan'
import type { AsrResourceProfile } from '@shared/ipc'

/**
 * Splits long audio into windows a speech engine can actually hold.
 *
 * parakeet-cli decodes a whole file in one pass and its memory grows with the
 * length of that file: measured on a 2 h 25 m recording it reached 20.8 GB
 * resident and 66 GB of commit, which no ordinary machine can satisfy. The
 * process does not fail loudly when it cannot — it exits successfully having
 * printed no tokens, which reads downstream as "this audio has no speech in
 * it". A recording full of conversation would otherwise be reported silent.
 *
 * Memory tracks the length of the file handed over, at roughly 800 MB per
 * minute of audio once the model itself is loaded. Ten-minute windows
 * measured 10.1 GB resident, where the whole file wanted 66 GB and got
 * nothing done. whisper.cpp windows audio internally and needs none of this;
 * only the Parakeet path uses this module.
 */

/** Marks a directory as ours, so the startup sweep can recognise one. */
const CHUNK_DIR_PREFIX = 'sonascribe-chunks-'
const MAX_SPLIT_WORKERS = 3

export interface AudioChunk {
  /** Offset of this window in the original recording, for rebasing timestamps. */
  startMs: number
  endMs: number
  path: string
}

/** `[silencedetect @ ...] silence_start: 123.456` */
const SILENCE_START_RE = /silence_start:\s*([\d.]+)/
/** `[silencedetect @ ...] silence_end: 125.1 | silence_duration: 1.6` */
const SILENCE_END_RE = /silence_end:\s*([\d.]+)/

/**
 * Finds the quiet stretches, so windows can be cut where nobody is talking.
 *
 * Cutting at a fixed ten minutes lands mid-word roughly whenever ten minutes
 * lands mid-word, and both halves of that word are then mistranscribed. One
 * cheap non-ML pass over the audio buys boundaries that fall in the gaps
 * instead.
 *
 * -50 dB over 0.4 s is a pause between sentences, not the gap between two
 * words — the aim is a handful of good boundaries, not every hesitation.
 */
async function findSilences(
  wavPath: string,
  signal?: AbortSignal
): Promise<Array<{ startMs: number; endMs: number }>> {
  const output = await runFfmpegCapture(
    [...baseArgs(), '-i', wavPath, '-af', 'silencedetect=noise=-50dB:d=0.4', '-f', 'null', '-'],
    { signal }
  )

  const silences: Array<{ startMs: number; endMs: number }> = []
  let pendingStart: number | null = null

  for (const line of output.split('\n')) {
    const start = SILENCE_START_RE.exec(line)
    if (start) {
      pendingStart = Number(start[1]) * 1000
      continue
    }
    const end = SILENCE_END_RE.exec(line)
    if (end && pendingStart != null) {
      silences.push({ startMs: pendingStart, endMs: Number(end[1]) * 1000 })
      pendingStart = null
    }
  }

  return silences
}

/**
 * Cuts the audio into windows on disk.
 *
 * The pieces are written to the system temp directory, not beside the
 * recording: they are scratch, and a crash mid-transcription must not leave
 * fragments in the user's media folder that later look like real files.
 */
export async function splitAudio(
  wavPath: string,
  options: { targetMs?: number; maxMs?: number; resourceProfile?: AsrResourceProfile; signal?: AbortSignal } = {}
): Promise<AudioChunk[]> {
  const info = await readWavInfo(wavPath)
  const sizing = planChunkSizing(freemem())
  const maxMs = options.maxMs ?? (options.resourceProfile === 'low-memory'
    ? Math.min(sizing.maxMs, 3 * 60_000) : sizing.maxMs)
  const targetMs = options.targetMs ?? (options.resourceProfile === 'low-memory'
    ? Math.min(sizing.targetMs, 2 * 60_000, maxMs) : sizing.targetMs)

  if (info.durationMs <= maxMs) {
    return [{ startMs: 0, endMs: info.durationMs, path: wavPath }]
  }

  const silences = await findSilences(wavPath, options.signal)
  const boundaries = planBoundaries(info.durationMs, silences, targetMs, maxMs)
  const edges = [0, ...boundaries, info.durationMs]

  const dir = join(tmpdir(), `${CHUNK_DIR_PREFIX}${randomUUID()}`)

  // Bound parallel disk reads and ffmpeg processes on long recordings.
  const chunks: AudioChunk[] = new Array(edges.length - 1)
  let next = 0
  let failure: unknown = null
  const worker = async (): Promise<void> => {
    while (next < chunks.length && !failure && !options.signal?.aborted) {
      const i = next++
      const startMs = edges[i]
      const endMs = edges[i + 1]
      const path = join(dir, `chunk-${String(i).padStart(3, '0')}.wav`)
      try {
        await runFfmpegCapture([
          ...baseArgs(),
          // PCM input seeks precisely, preserving the original timestamps.
          '-ss', (startMs / 1000).toFixed(3),
          '-t', ((endMs - startMs) / 1000).toFixed(3),
          '-i', wavPath,
          '-ac', String(ASR_CHANNELS),
          '-ar', String(ASR_SAMPLE_RATE),
          '-c:a', 'pcm_s16le',
          '-y', path
        ], { signal: options.signal, ensureDir: dir })
        chunks[i] = { startMs, endMs, path }
      } catch (err) {
        failure ??= err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_SPLIT_WORKERS, chunks.length) }, () => worker()))
  if (failure || options.signal?.aborted) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw failure ?? new Error('Aborted')
  }
  return chunks
}

/** Removes the scratch directory a split produced. Never throws. */
export async function discardChunks(chunks: AudioChunk[], originalPath: string): Promise<void> {
  const dirs = new Set(
    chunks.filter((c) => c.path !== originalPath).map((c) => join(c.path, '..'))
  )
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Removes chunk directories left by an interrupted transcription.
 *
 * The split files are deleted in a `finally` when a job ends, but a job
 * killed with the app never reaches it: quitting mid-transcription strands a
 * few hundred megabytes of scratch WAVs in the temp directory. Jobs do not
 * survive a restart, so anything found here at startup belongs to a run
 * that is already over and is safe to remove.
 */
export async function sweepOrphanedChunks(): Promise<number> {
  let entries: string[]
  try {
    entries = readdirSync(tmpdir())
  } catch {
    return 0
  }

  let removed = 0
  for (const entry of entries) {
    if (!entry.startsWith(CHUNK_DIR_PREFIX)) continue
    try {
      await rm(join(tmpdir(), entry), { recursive: true, force: true })
      removed++
    } catch (err) {
      console.warn(`[chunks] could not remove ${entry}:`, err)
    }
  }

  if (removed > 0) console.log(`[chunks] removed ${removed} stranded chunk director(ies)`)
  return removed
}
