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
import type { NoteKeyPoint } from '@shared/notes'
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
  batchByChars,
  sectionize,
  spreadKeyPoints,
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

/**
 * Temperature for a second attempt at a section the model mangled.
 *
 * Sections run at temperature 0 so the same transcript summarizes the same
 * way twice. That determinism is exactly why a retry cannot also be 0: it
 * would return the same unparseable body. Low enough to stay close to the
 * original, non-zero so the attempt is actually a new one.
 */
const RETRY_TEMPERATURE = 0.3

async function ask(
  prompt: string,
  model: string,
  signal: AbortSignal,
  stage: string,
  temperature = 0
): Promise<string> {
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
        temperature,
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

/**
 * Combines section summaries into one, in as many passes as it takes.
 *
 * A single request holding every section summary is what the audit flagged:
 * fine at 73 minutes, but `ollama.ts` rejects a message over 100,000
 * characters, so a long enough recording would have failed at the last step
 * with every section already paid for. Reducing in batches and then reducing
 * the results bounds each request instead.
 *
 * Every failure here falls back to joining rather than throwing: a clumsy
 * summary beats losing a whole run of model work.
 */
async function reduce(summaries: string[], model: string, signal: AbortSignal): Promise<string> {
  let level = summaries
  let pass = 0

  while (level.length > 1) {
    const batches = batchByChars(level)
    const next: string[] = []

    for (const [index, batch] of batches.entries()) {
      signal.throwIfAborted()
      // A batch of one is already as reduced as it can get — and asking the
      // model to combine a single part just paraphrases it.
      if (batch.length === 1) {
        next.push(batch[0])
        continue
      }
      const stage = `reduce ${pass + 1}.${index + 1}/${batches.length}`
      const parsed = parseResponse(await ask(reducePrompt(batch), model, signal, stage))
      next.push(parsed?.summary ?? batch.join(' '))
    }

    // No progress means every batch held one oversized summary, so another
    // pass would loop forever. Join what is left and be done.
    if (next.length >= level.length) return next.join(' ')
    level = next
    pass += 1
  }

  return level[0]
}

async function generate(recordingId: string, signal: AbortSignal): Promise<void> {
  const model = getRagChatModel()
  if (!model) throw new NotesConfigError('Pick a chat model in Settings → Knowledge Base first.')

  const utterances: NoteUtterance[] = getUtterances(recordingId).map((u) => ({
    startMs: u.startMs,
    endMs: u.endMs,
    text: u.text,
    // Carried for quote placement only; the prompts are built from `text`.
    words: u.words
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
    // One bucket per section, so the kept points can be spread across the
    // recording rather than taken from its opening. A section that produced
    // no verifiable point still gets an (empty) bucket, so the arithmetic
    // matches the section count.
    const keyPointsBySection: NoteKeyPoint[][] = []
    let skippedSections = 0

    for (const [index, section] of sections.entries()) {
      signal.throwIfAborted()
      progress(recordingId, index / (sections.length + 1))
      const label = `section ${index + 1}/${sections.length}`
      let parsed = parseResponse(await ask(sectionPrompt(section), model, signal, label))
      if (!parsed) {
        // Retried warm, because the whole section is otherwise missing from
        // the summary. The retry nudges temperature off zero on purpose: at
        // zero the model would reproduce the same malformed body.
        console.warn(`[notes] ${label} returned an unusable response; retrying once`)
        signal.throwIfAborted()
        parsed = parseResponse(await ask(sectionPrompt(section), model, signal, `${label} retry`, RETRY_TEMPERATURE))
      }
      if (!parsed) {
        console.warn(`[notes] ${label} failed twice; it is not represented in this summary`)
        skippedSections += 1
        keyPointsBySection.push([])
        continue
      }
      summaries.push(parsed.summary)
      keyPointsBySection.push(verifyKeyPoints(parsed.keyPoints, section))
    }

    if (summaries.length === 0) throw new Error('The model returned nothing usable for any section.')

    signal.throwIfAborted()
    progress(recordingId, sections.length / (sections.length + 1))

    // One section needs no reduction; its own summary is the recording's.
    const summary =
      summaries.length > 1 ? await reduce(summaries, model, signal) : summaries[0]

    // Key points keep the section-level quotes, which are verified against the
    // transcript itself. The reduction pass quotes *summaries*, not the
    // recording, so its key points would resolve to nothing.
    const top = spreadKeyPoints(keyPointsBySection)

    if (!saveNotes(recordingId, summary, top, model, NOTES_PROMPT_VERSION, revision)) {
      console.warn(`[notes] discarded a result for ${recordingId}: the transcript changed while it was generating`)
      settleUnfinished(recordingId)
      return
    }
    console.log(
      `[notes] saved {"sections":${sections.length},"skippedSections":${skippedSections},"keyPoints":${top.length},"model":"${model}"}`
    )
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
