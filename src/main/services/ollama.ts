import type { OllamaModelInfo, OllamaStatus } from '@shared/ollama'
import { getRagServerUrl } from '../db/settings'
import { emit } from '../ipc/events'

/**
 * Thin HTTP client for a locally-installed Ollama server.
 *
 * Unlike every ASR sidecar this app spawns and manages itself, Ollama is a
 * separate program the user installs and runs on their own — this file only
 * ever talks to it over HTTP (default `http://127.0.0.1:11434`, editable in
 * Settings for a Docker/LAN install). "Not running" is an expected, common
 * state, not an error: every function here treats a connection failure as
 * "not available" rather than throwing, so the rest of the app can degrade
 * to an empty/disabled state instead of surfacing a stack trace.
 */

export class OllamaError extends Error {}

const STATUS_TIMEOUT_MS = 5_000
const REQUEST_TIMEOUT_MS = 120_000

function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
}

interface OllamaTagsResponse {
  models: Array<{
    name: string
    size: number
    details?: { parameter_size?: string; quantization_level?: string }
  }>
}

interface OllamaVersionResponse {
  version: string
}

interface OllamaEmbedResponse {
  embeddings: number[][]
}

interface OllamaChatResponse {
  message: { role?: string; content: string }
  /** Only on a streamed response: marks the object carrying the run’s timings. */
  done?: boolean
  total_duration?: number
  load_duration?: number
  prompt_eval_duration?: number
  eval_duration?: number
  prompt_eval_count?: number
  eval_count?: number
}

async function isReachable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/version`, { signal: requestSignal(STATUS_TIMEOUT_MS) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Ollama's own error responses are `{"error": "..."}` with a specific,
 * actionable message (e.g. which model doesn't support the requested
 * operation) — far more useful than the generic HTTP status text, so every
 * failing request tries to surface it instead.
 */
async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string }
    if (body.error) return body.error
  } catch {
    // Not JSON, or no `error` field — fall through to the generic message.
  }
  return `${fallback}: ${res.status} ${res.statusText}`
}

/** Ollama's own status plus its installed model list, for the Settings "Knowledge Base" card. */
export async function getStatus(): Promise<OllamaStatus> {
  const baseUrl = getRagServerUrl()
  if (!(await isReachable(baseUrl))) {
    return { running: false, version: null, models: [] }
  }

  try {
    const [versionRes, tagsRes] = await Promise.all([
      fetch(`${baseUrl}/api/version`, { signal: requestSignal(STATUS_TIMEOUT_MS) }),
      fetch(`${baseUrl}/api/tags`, { signal: requestSignal(STATUS_TIMEOUT_MS) })
    ])
    const version = versionRes.ok ? ((await versionRes.json()) as OllamaVersionResponse).version : null
    const tags = tagsRes.ok ? ((await tagsRes.json()) as OllamaTagsResponse) : { models: [] }

    const models: OllamaModelInfo[] = tags.models.map((m) => ({
      name: m.name,
      sizeBytes: m.size,
      parameterSize: m.details?.parameter_size ?? '',
      quantization: m.details?.quantization_level ?? ''
    }))

    return { running: true, version, models }
  } catch {
    return { running: false, version: null, models: [] }
  }
}

/** Splits a `/api/pull` streaming body into its newline-delimited JSON objects, one status update at a time. */
async function* ndjsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let newlineIndex: number
      while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIndex).trim()
        buffer = buffer.slice(newlineIndex + 1)
        if (line) yield line
      }
    }
    if (buffer.trim()) yield buffer.trim()
  } finally {
    reader.releaseLock()
  }
}

interface OllamaPullStreamChunk {
  status: string
  digest?: string
  total?: number
  completed?: number
  error?: string
}

const activePulls = new Map<string, AbortController>()

/** True while a pull for this model is in flight — same "already downloading" guard `services/models.ts` uses. */
export function isPulling(modelName: string): boolean {
  return activePulls.has(modelName)
}

/**
 * Downloads a model via `/api/pull`, emitting `ollama:pullProgress` from its
 * streamed status lines — same event-per-chunk shape `services/models.ts`
 * uses for ASR model downloads, so the renderer can reuse that progress-bar
 * rendering. Concurrent calls for the same model share the first pull.
 */
export async function pullModel(modelName: string): Promise<void> {
  if (activePulls.has(modelName)) return

  const baseUrl = getRagServerUrl()
  const controller = new AbortController()
  activePulls.set(modelName, controller)

  try {
    const res = await fetch(`${baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelName, stream: true }),
      signal: requestSignal(30 * 60_000, controller.signal)
    })
    if (!res.ok || !res.body) {
      throw new OllamaError(`Pull request failed: ${res.status} ${res.statusText}`)
    }

    let succeeded = false
    for await (const line of ndjsonLines(res.body)) {
      const chunk = JSON.parse(line) as OllamaPullStreamChunk
      if (chunk.error) throw new OllamaError(chunk.error)
      if (chunk.status === 'success') succeeded = true

      emit('ollama:pullProgress', {
        modelName,
        receivedBytes: chunk.completed ?? 0,
        totalBytes: chunk.total ?? null,
        fraction: chunk.total && chunk.total > 0 ? (chunk.completed ?? 0) / chunk.total : null,
        done: chunk.status === 'success',
        error: null
      })
    }

    if (!succeeded) throw new OllamaError('Pull ended without confirming success')
  } catch (err) {
    const message = controller.signal.aborted
      ? 'Pull cancelled'
      : err instanceof Error
        ? err.message
        : String(err)
    emit('ollama:pullProgress', {
      modelName,
      receivedBytes: 0,
      totalBytes: null,
      fraction: null,
      done: true,
      error: message
    })
    if (!controller.signal.aborted) throw err
  } finally {
    activePulls.delete(modelName)
  }
}

export function cancelPull(modelName: string): void {
  activePulls.get(modelName)?.abort()
}

export async function deleteModel(modelName: string, signal?: AbortSignal): Promise<void> {
  const baseUrl = getRagServerUrl()
  const res = await fetch(`${baseUrl}/api/delete`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelName }),
    signal: requestSignal(REQUEST_TIMEOUT_MS, signal)
  })
  if (!res.ok) {
    throw new OllamaError(await errorMessage(res, 'Delete request failed'))
  }
}

/**
 * Embeds a batch of texts in one request.
 *
 * nomic-embed-text (the recommended embedding model) is trained with task
 * prefixes and expects one on every input — "search_document: " for what
 * gets indexed, "search_query: " for what searches it — for the asymmetric
 * retrieval case this app always uses (a short question finding a longer
 * passage). Omitting them still produces valid vectors, just not ones that
 * reflect the model's own training setup.
 */
async function embed(texts: string[], model: string, prefix: string, signal?: AbortSignal): Promise<Float32Array[]> {
  if (texts.length === 0) return []
  if (texts.length > 32 || texts.some((text) => text.length > 16_000)) {
    throw new OllamaError('Embedding batch is too large')
  }

  const baseUrl = getRagServerUrl()
  const res = await fetch(`${baseUrl}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: texts.map((text) => prefix + text), keep_alive: KEEP_ALIVE }),
    signal: requestSignal(REQUEST_TIMEOUT_MS, signal)
  })
  if (!res.ok) {
    throw new OllamaError(await errorMessage(res, 'Embedding request failed'))
  }

  const body = (await res.json()) as OllamaEmbedResponse
  if (!Array.isArray(body.embeddings) || body.embeddings.length !== texts.length ||
      body.embeddings.some((vector) => !Array.isArray(vector) || vector.length === 0 ||
        vector.some((value) => typeof value !== 'number' || !Number.isFinite(value)))) {
    throw new OllamaError('Embedding response did not match the number of inputs')
  }
  return body.embeddings.map((vector) => new Float32Array(vector))
}

export async function embedChunks(texts: string[], model: string): Promise<Float32Array[]> {
  const vectors: Float32Array[] = []
  for (let start = 0; start < texts.length; start += 32) {
    vectors.push(...await embed(texts.slice(start, start + 32), model, 'search_document: '))
  }
  return vectors
}

export async function embedQuery(text: string, model: string, signal?: AbortSignal): Promise<Float32Array> {
  const [vector] = await embed([text], model, 'search_query: ', signal)
  return vector
}

export interface ChatMessage {
  role: 'system' | 'user'
  content: string
}

/**
 * The largest single message this client will send. Ollama has no documented
 * ceiling, but an unbounded request is a hang waiting to happen; notes split
 * a long transcript into sections precisely to stay under this.
 */
export const MAX_MESSAGE_CHARS = 100_000

export interface ChatOptions {
  /**
   * A JSON schema Ollama constrains the response to. Notes rely on this;
   * Ask deliberately does not pass it, so its free-text contract is unchanged.
   */
  format?: unknown
  /** Omitted by Ask; notes pin it to 0 so repeat generations are comparable. */
  temperature?: number
  /**
   * Hard ceiling on tokens generated. Generation time scales with tokens
   * produced, so this is the most direct latency control — but it truncates
   * rather than shortens, so only set it alongside a prompt asking for a
   * brief answer. Never set it on a request using `format`: a cut-off
   * response is invalid JSON.
   */
  maxTokens?: number
  /**
   * Overrides `REQUEST_TIMEOUT_MS` for this call. That default is sized for
   * Ask, where somebody is watching a spinner. A background job that already
   * has its own cancellation wants a far longer budget — see
   * `notes-jobs.ts`.
   */
  timeoutMs?: number
  /** Model timings and token counts only; never includes prompt or response text. */
  onMetrics?: (metrics: ChatMetrics) => void
  /**
   * Called with each fragment of the answer as it is generated.
   *
   * Passing this is what switches the request to streaming, so a caller that
   * wants the whole string and nothing else is unaffected. The full answer is
   * still returned at the end either way — a sink is an addition, not a
   * replacement, so cancellation and error handling stay in one place.
   *
   * Not for use with `format`: a JSON response is only valid once complete,
   * and nothing can be done with a third of it.
   */
  onToken?: (chunk: string) => void
}

export interface ChatMetrics {
  wallMs: number
  totalMs: number | null
  loadMs: number | null
  promptEvalMs: number | null
  outputEvalMs: number | null
  promptTokens: number | null
  outputTokens: number | null
}

function durationMs(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value / 1e6) : null
}

/**
 * How long Ollama keeps a model in memory after a request. Its own default
 * is 5 minutes — shorter than the gap between two questions in a normal
 * session, and reloading the chat model was measured at ~68s in
 * docs/benchmarks/notes-spike.md, far more than answering itself costs.
 *
 * The tradeoff is real: this holds several GB resident for the duration.
 * Fifteen minutes covers a working session without pinning memory all day.
 */
const KEEP_ALIVE = '15m'

/**
 * A chat completion, streamed to `options.onToken` when one is given.
 *
 * Streaming does not make the answer arrive sooner; it makes it arrive
 * visibly, which is the part people experience as speed. A 400-token answer
 * on a 3B model is several seconds of nothing otherwise.
 */
export async function chat(
  messages: ChatMessage[],
  model: string,
  signal?: AbortSignal,
  options?: ChatOptions
): Promise<string> {
  if (messages.some((message) => message.content.length > MAX_MESSAGE_CHARS)) {
    throw new OllamaError(`Request is too large — over ${MAX_MESSAGE_CHARS} characters in one message`)
  }
  const baseUrl = getRagServerUrl()
  const startedAt = performance.now()
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      stream: options?.onToken !== undefined,
      keep_alive: KEEP_ALIVE,
      ...(options?.format === undefined ? {} : { format: options.format }),
      ...(options?.temperature === undefined && options?.maxTokens === undefined
        ? {}
        : {
            options: {
              ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
              ...(options.maxTokens === undefined ? {} : { num_predict: options.maxTokens })
            }
          })
    }),
    signal: requestSignal(options?.timeoutMs ?? REQUEST_TIMEOUT_MS, signal)
  }).catch((err: unknown) => {
    // A timeout surfaces as a bare "operation was aborted" otherwise, which
    // tells the user nothing about what to do. A caller's own abort keeps its
    // original error so cancellation still reads as cancellation.
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new OllamaError(
        `${model} did not answer within ${Math.round((options?.timeoutMs ?? REQUEST_TIMEOUT_MS) / 1000)}s. ` +
          'It may be loading, or too large for this machine — try a smaller model in Settings → Knowledge Base.'
      )
    }
    throw err
  })
  if (!res.ok) {
    throw new OllamaError(await errorMessage(res, 'Chat request failed'))
  }

  const body =
    options?.onToken === undefined
      ? ((await res.json()) as OllamaChatResponse)
      : await readStream(res, options.onToken)
  if (typeof body?.message?.content !== 'string') throw new OllamaError('Ollama returned an invalid chat response')
  options?.onMetrics?.({
    wallMs: Math.round(performance.now() - startedAt),
    totalMs: durationMs(body.total_duration),
    loadMs: durationMs(body.load_duration),
    promptEvalMs: durationMs(body.prompt_eval_duration),
    outputEvalMs: durationMs(body.eval_duration),
    promptTokens: body.prompt_eval_count ?? null,
    outputTokens: body.eval_count ?? null
  })
  return body.message.content.trim()
}

/**
 * Reads a streamed /api/chat response into the same shape as a one-shot one.
 *
 * Ollama streams newline-delimited JSON: one object per fragment, the last
 * carrying `done: true` and the run’s timings. Fragments are accumulated here
 * so the caller still gets a whole answer, and the final object’s metrics are
 * preserved — the point of streaming is what the user sees, not a different
 * contract for callers.
 *
 * A line that does not parse is skipped rather than fatal: losing one
 * fragment of a visible answer is better than discarding the whole run.
 */
async function readStream(
  res: Response,
  onToken: (chunk: string) => void
): Promise<OllamaChatResponse> {
  if (!res.body) throw new OllamaError('Ollama returned an empty chat stream')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  let answer = ''
  let last: OllamaChatResponse | null = null
  /**
   * Whether any object actually carried a `message.content` field.
   *
   * The non-streaming path rejects a response whose content is not a string,
   * and this has to reject the same bodies: without it, `{"message": {}}`
   * accumulates to an empty answer and is returned as a successful one. The
   * test is the field's presence, not its length — a real stream’s final
   * object legitimately carries an empty string.
   */
  let sawContent = false

  const consume = (line: string): void => {
    const text = line.trim()
    if (!text) return
    let parsed: OllamaChatResponse
    try {
      parsed = JSON.parse(text) as OllamaChatResponse
    } catch {
      return
    }
    const chunk = parsed?.message?.content
    if (typeof chunk === 'string') {
      sawContent = true
      if (chunk.length > 0) {
        answer += chunk
        onToken(chunk)
      }
    }
    if (parsed?.done) last = parsed
  }

  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffered += decoder.decode(value, { stream: true })
    let newline = buffered.indexOf('\n')
    while (newline !== -1) {
      consume(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf('\n')
    }
  }
  consume(buffered)
  if (!sawContent) throw new OllamaError('Ollama returned an invalid chat response')

  // The terminating object carries no content of its own, so the answer has
  // to come from what was accumulated.
  return { ...(last ?? {}), message: { content: answer } } as OllamaChatResponse
}
