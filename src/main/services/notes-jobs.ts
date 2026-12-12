/**
 * Serial queue for note generation — its own pipeline, like `speaker-jobs.ts`,
 * sharing only `job-queue.ts`'s queue/abort/progress plumbing.
 *
 * Notes run against an *existing* transcript and talk to Ollama rather than a
 * bundled sidecar, so they are neither a transcription job nor a diarization
 * one. The spike measured ~4.5 GB peak RSS for a 3B model
 * (`docs/benchmarks/notes-spike.md`), which is why this runs through the
 * shared queue at all: `job-queue.ts` holds the one background inference
 * slot for the whole of each `run()`, so notes never overlap capture or
 * native transcription. Do not acquire that slot again in here — doing so
 * deadlocks the job against the slot it is already inside.
 */
import { countTranscriptWords, MIN_TRANSCRIPT_WORDS, NOTES_PROMPT_VERSION } from '@shared/notes'
import { getAutoNotes, getRagChatModel } from '../db/settings'
import { getUtterances } from '../db/transcript'
import { getNotes, getTranscriptRevision, markFailed, markGenerating, saveNotes, settleUnfinished } from '../db/notes'
import { emit } from '../ipc/events'
import { createJobQueue } from './job-queue'
import { chat } from './ollama'
import {
  NOTES_SCHEMA,
  NOTES_SYSTEM,
  reducePrompt,
  sectionPrompt,
  sectionize,
  verifyKeyPoints,
  type NoteUtterance
} from './notes-build'

export class NotesConfigError extends Error {}

const jobQueue = createJobQueue({
  logLabel: '[notes]',
  onDropped: (recordingId) => {
    settleUnfinished(recordingId)
    publish(recordingId)
  }
})

function publish(recordingId: string): void {
  emit('notes:updated', getNotes(recordingId))
}

function progress(recordingId: string, fraction: number | null): void {
  jobQueue.setProgress(recordingId, fraction)
  emit('notes:progress', { recordingId, fraction })
}

/** Parses one constrained response. A malformed body is a failed section, not a crashed job. */
function parseResponse(raw: string): { summary: string; keyPoints: Array<{ point?: unknown; quote?: unknown }> } | null {
  try {
    const body = JSON.parse(raw)
    if (typeof body?.summary !== 'string' || !Array.isArray(body?.keyPoints)) return null
    return body
  } catch {
    return null
  }
}

/**
 * Per-request budget for a notes call.
 *
 * The shared default is two minutes, sized for Ask with somebody waiting on
 * it. That is far too tight here: a section can be 6,000 characters, the
 * first call of a run also pays the model load (~68s in
 * docs/benchmarks/notes-spike.md), and an hour of audio is roughly ten calls
 * — so a long recording reliably timed out on the default. This is a
 * background job with a Cancel button and its own AbortController, so a
 * generous ceiling costs nothing: it exists to catch a wedged server, not to
 * keep anybody waiting.
 */
const NOTES_REQUEST_TIMEOUT_MS = 10 * 60_000

async function ask(prompt: string, model: string, signal: AbortSignal, stage: string): Promise<string> {
  const startedAt = performance.now()
  let reported = false
  try {
    return await chat(
      [
        { role: 'system', content: NOTES_SYSTEM },
        { role: 'user', content: prompt }
      ],
      model,
      signal,
      {
        format: NOTES_SCHEMA,
        temperature: 0,
        timeoutMs: NOTES_REQUEST_TIMEOUT_MS,
        onMetrics: (metrics) => {
          reported = true
          console.info(`[notes] timing ${JSON.stringify({ stage, ...metrics })}`)
        }
      }
    )
  } finally {
    if (!reported) {
      console.info(`[notes] timing ${JSON.stringify({
        stage, wallMs: Math.round(performance.now() - startedAt),
        outcome: signal.aborted ? 'cancelled' : 'failed'
      })}`)
    }
  }
}

async function generate(recordingId: string, signal: AbortSignal): Promise<void> {
  const model = getRagChatModel()
  if (!model) throw new NotesConfigError('Pick a chat model in Settings → Knowledge Base first.')

  const utterances: NoteUtterance[] = getUtterances(recordingId).map((u) => ({
    startMs: u.startMs,
    endMs: u.endMs,
    text: u.text
  }))
  // The UI hides the card below this floor, so reaching here means something
  // bypassed it. Kept as a guard, not as the primary gate.
  if (countTranscriptWords(utterances) < MIN_TRANSCRIPT_WORDS) {
    throw new NotesConfigError('This recording is too short to summarize.')
  }

  // Read the revision before any model work, so a transcript edited mid-run is
  // detected at save time rather than silently overwritten.
  const revision = getTranscriptRevision(recordingId)
  if (revision === null) throw new NotesConfigError('This recording has no transcript yet.')

  // No background slot is taken here on purpose: job-queue.ts already holds
  // one for the whole of run(). Acquiring a second deadlocked the job against
  // the slot it was already inside.
  const sections = sectionize(utterances)
  console.info(`[notes] processing ${sections.length} section(s)`)
  {
    const summaries: string[] = []
    const keyPoints = []

    for (const [index, section] of sections.entries()) {
      signal.throwIfAborted()
      progress(recordingId, index / (sections.length + 1))
      const parsed = parseResponse(await ask(sectionPrompt(section), model, signal, `section ${index + 1}/${sections.length}`))
      if (!parsed) {
        console.warn(`[notes] section ${index + 1}/${sections.length} returned an unusable response; skipping it`)
        continue
      }
      summaries.push(parsed.summary)
      keyPoints.push(...verifyKeyPoints(parsed.keyPoints, section))
    }

    if (summaries.length === 0) throw new Error('The model returned nothing usable for any section.')

    signal.throwIfAborted()
    progress(recordingId, sections.length / (sections.length + 1))

    // One section needs no reduction; its own summary is the recording's.
    let summary = summaries[0]
    if (summaries.length > 1) {
      const reduced = parseResponse(await ask(reducePrompt(summaries), model, signal, 'reduce'))
      // A failed reduction still beats no notes: fall back to the joined parts.
      summary = reduced?.summary ?? summaries.join(' ')
    }

    // Key points keep the section-level quotes, which are verified against the
    // transcript itself. The reduction pass quotes *summaries*, not the
    // recording, so its key points would resolve to nothing.
    const top = keyPoints.slice(0, 6)

    if (!saveNotes(recordingId, summary, top, model, NOTES_PROMPT_VERSION, revision)) {
      console.warn(`[notes] discarded a result for ${recordingId}: the transcript changed while it was generating`)
      settleUnfinished(recordingId)
      return
    }
    console.log(`[notes] saved {"sections":${sections.length},"keyPoints":${top.length},"model":"${model}"}`)
  }
}

/** True when a job for this recording is queued or running. */
export function isGeneratingNotes(recordingId: string): boolean {
  return jobQueue.isActive(recordingId)
}

/** Latest progress for an in-flight job — what a page opened mid-job reads. */
export function notesProgress(recordingId: string): number | null | undefined {
  return jobQueue.getProgress(recordingId)
}

/** Queues generation. Safe to call twice; the second call is ignored. */
export function enqueueNotes(recordingId: string): void {
  if (jobQueue.isActive(recordingId)) return

  const controller = new AbortController()
  const queuedAt = performance.now()
  markGenerating(recordingId)
  publish(recordingId)

  jobQueue.enqueue({
    recordingId,
    controller,
    run: async () => {
      const startedAt = performance.now()
      console.info(`[notes] queue wait ${Math.round(startedAt - queuedAt)}ms`)
      try {
        await generate(recordingId, controller.signal)
      } catch (err) {
        if (controller.signal.aborted) {
          settleUnfinished(recordingId)
        } else {
          const message = err instanceof Error ? err.message : 'Note generation failed.'
          console.error(`[notes] ${recordingId}: ${message}`)
          markFailed(recordingId, message)
        }
      } finally {
        console.info(`[notes] job elapsed ${Math.round(performance.now() - startedAt)}ms`)
        progress(recordingId, null)
        publish(recordingId)
      }
    }
  })
}

/**
 * Queues notes for a freshly transcribed recording, if the user wants them.
 *
 * Fire-and-forget by design, like `search.ts`'s `triggerReindex`: a summary
 * is a convenience, and nothing here may turn a successful transcription into
 * a failed one. Silently does nothing when summaries are switched off, no chat
 * model is configured, or the transcript is too short to be worth one.
 */
export function triggerAutoNotes(recordingId: string): void {
  try {
    if (!getAutoNotes() || !getRagChatModel()) return
    if (countTranscriptWords(getUtterances(recordingId)) < MIN_TRANSCRIPT_WORDS) return
    enqueueNotes(recordingId)
  } catch (err) {
    console.warn('[notes] could not queue automatic notes:', err)
  }
}

/** Aborts a queued or running job. Previously saved notes survive. */
export function cancelNotes(recordingId: string): void {
  jobQueue.cancel(recordingId)
}

/** Cancels every job, for shutdown. */
export function cancelAllNotes(): number {
  return jobQueue.cancelAll()
}
