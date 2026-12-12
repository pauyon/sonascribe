import type { AskCitation, AskResult } from '@shared/ollama'
import { getRagChatModel } from '../db/settings'
import { chat } from './ollama'
import { searchChunks } from './search'
import { buildAskMessages } from './ask-prompt'

/**
 * Retrieval-augmented answers: pull the chunks most relevant to a question
 * (reusing `searchChunks` — the same retrieval semantic search already
 * does), then have a local Ollama chat model write an answer grounded in
 * them. Scoped to one recording when `recordingId` is given, or the whole
 * library when it's omitted — the library-wide case is what backs the
 * top-level Ask screen, citing which recording(s) the answer drew from.
 */

/** How many retrieved excerpts to ground an answer in — matches what `searchChunks` already caps to. */
const MAX_EXCERPTS = 5

/**
 * Ceiling on the generated answer. Paired with the brevity instruction in
 * `ask-prompt.ts` — the cap alone would cut a long answer off mid-sentence,
 * so the prompt has to aim below it rather than be stopped at it.
 */
const ANSWER_MAX_TOKENS = 400

export class AskConfigError extends Error {}

/**
 * Answers a question, grounded in one recording's transcript (`recordingId`
 * given) or the whole library.
 *
 * `onToken`, when given, receives the answer as it is generated. It is
 * advisory: the returned result is still the whole answer with its
 * citations, which is what gets rendered and kept.
 */
export async function answerQuestion(
  question: string,
  recordingId?: string,
  signal?: AbortSignal,
  onToken?: (chunk: string) => void
): Promise<AskResult> {
  const trimmed = question.trim()
  if (!trimmed) return { answer: '', citations: [] }

  const chatModel = getRagChatModel()
  if (!chatModel) {
    throw new AskConfigError('Pick a chat model in Settings → Knowledge Base before asking a question.')
  }

  if (trimmed.length > 8_000) throw new AskConfigError('Question is too long')
  const excerpts = (await searchChunks(trimmed, recordingId, signal)).slice(0, MAX_EXCERPTS)
  if (excerpts.length === 0) {
    return {
      answer: recordingId
        ? "This recording hasn't been indexed yet, or has no transcript to search."
        : "Nothing in your library is indexed yet — transcribe a recording and set an embedding model in Settings first.",
      citations: []
    }
  }

  const messages = buildAskMessages(trimmed, excerpts)
  const answer = await chat(messages, chatModel, signal, {
    maxTokens: ANSWER_MAX_TOKENS,
    ...(onToken === undefined ? {} : { onToken })
  })

  const citations: AskCitation[] = excerpts.map((e) => ({
    recordingId: e.recordingId,
    recordingTitle: e.recordingTitle,
    text: e.text,
    startMs: e.startMs,
    endMs: e.endMs
  }))

  return { answer, citations }
}
