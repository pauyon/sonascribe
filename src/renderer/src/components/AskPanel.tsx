import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import type { AskCitation, AskResult } from '@shared/ollama'
import { api, useEvent, useQuery } from '../lib/api'
import { formatDuration } from '../lib/format'
import { useCopyToClipboard } from '../lib/useCopyToClipboard'
import Icon from './Icon'
import IconButton from './IconButton'

/**
 * Question + answer, grounded in retrieved transcript chunks. Mounted two
 * ways: scoped to one recording (`Editor.tsx` passes `recordingId` and
 * `onSeek`, its player's own seek function) or across the whole library
 * (`Ask.tsx` passes neither, and instead `onNavigateToRecording` for
 * jumping to a citation that isn't the currently-open recording).
 */
export default function AskPanel({
  recordingId,
  onSeek,
  onNavigateToRecording
}: {
  recordingId?: string
  /** Jumps the currently-open recording's playback — only used for a citation that belongs to it. */
  onSeek?: (ms: number) => void
  /** Navigates to a different recording and seeks there once it loads. */
  onNavigateToRecording?: (recordingId: string, ms: number) => void
}): React.JSX.Element {
  /** Where the setup link below should return to — see routes/Settings.tsx. */
  const { pathname } = useLocation()
  const [question, setQuestion] = useState('')
  const [result, setResult] = useState<AskResult | null>(null)
  const [loading, setLoading] = useState(false)
  /** The answer so far, while it is still being generated. */
  const [streaming, setStreaming] = useState('')
  const [error, setError] = useState<string | null>(null)
  const activeRequest = useRef<string | null>(null)
  const { copyState, copy, reset } = useCopyToClipboard()
  const { data: ollamaStatus, error: ollamaError } = useQuery('ollama:status')
  const { data: ragSettings, error: settingsError } = useQuery('rag:getSettings')
  const { data: indexStatus, error: indexError } = useQuery('rag:getIndexStatus')
  useEffect(() => () => {
    if (activeRequest.current) void api.invoke('ask:cancel', { requestId: activeRequest.current })
    activeRequest.current = null
  }, [])

  // Every window hears every event, and this panel is mounted twice in the
  // app — once per recording, once library-wide — so the request id is what
  // decides whether a fragment belongs here.
  useEvent('ask:token', (fragment) => {
    if (fragment.requestId !== activeRequest.current) return
    setStreaming((soFar) => soFar + fragment.chunk)
  })

  async function ask(): Promise<void> {
    const trimmed = question.trim()
    if (!trimmed || loading) return
    setLoading(true)
    const requestId = crypto.randomUUID()
    activeRequest.current = requestId
    setError(null)
    setStreaming('')
    reset()
    try {
      const response = await api.invoke('ask:ask', { question: trimmed, recordingId, requestId })
      // The resolved answer replaces the streamed text rather than appending
      // to it: this is the whole answer, trimmed, and it carries the citations.
      if (activeRequest.current === requestId) setResult(response)
    } catch (err) {
      if (activeRequest.current === requestId) {
        setError(err instanceof Error ? err.message : String(err))
        setResult(null)
      }
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null
        setLoading(false)
      }
    }
  }

  function jump(citation: AskCitation): void {
    if (citation.recordingId === recordingId && onSeek) onSeek(citation.startMs)
    else onNavigateToRecording?.(citation.recordingId, citation.startMs)
  }

  if (ollamaError || settingsError || indexError) {
    return <div className="banner banner--error">Could not check Knowledge Base settings. {ollamaError ?? settingsError ?? indexError}</div>
  }

  if (!ollamaStatus || !ragSettings || !indexStatus) {
    return <p className="recorder__fine" role="status">Checking knowledge base…</p>
  }

  const modelNames = new Set(ollamaStatus.models.map((model) => model.name))
  const embeddingReady = ragSettings.embeddingModel && modelNames.has(ragSettings.embeddingModel)
  const chatReady = ragSettings.chatModel && modelNames.has(ragSettings.chatModel)
  const setupMessage = !ollamaStatus.running
    ? 'Start Ollama, then return here to ask your recordings.'
    : !embeddingReady || !chatReady
      ? 'Choose an embedding model and a chat model in Settings.'
      : indexStatus.chunkCount === 0
        ? 'Transcribe a recording and build its knowledge base before asking.'
        : null

  if (setupMessage) {
    return (
      <div className="empty ask__setup">
        <h2>Set up Ask</h2>
        <p>{setupMessage}</p>
        <div className="empty__actions">
          <Link className="btn btn--primary" to="/settings" state={{ from: pathname }}>
            Knowledge Base settings
          </Link>
          {indexStatus.chunkCount === 0 && <Link className="btn" to="/library">Go to Library</Link>}
        </div>
      </div>
    )
  }

  return (
    <div className="ask">
      <form
        className="ask__form"
        onSubmit={(e) => {
          e.preventDefault()
          void ask()
        }}
      >
        <input
          type="text"
          aria-label={recordingId ? 'Question about this recording' : 'Question about your recordings'}
          className="input ask__input"
          value={question}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={recordingId ? 'Ask about this recording…' : 'Ask about your recordings…'}
        />
        <button
          type="submit"
          className="btn ask__submit"
          disabled={!question.trim() || loading}
          aria-label="Ask"
        >
          <Icon name="send" />
        </button>
      </form>

      {error && <div className="banner banner--error">{error}</div>}

      {loading && (
        <>
          <p className="ask__loading">
            {streaming ? 'Answering…' : 'Thinking…'}{' '}
            <button
              type="button"
              className="btn"
              onClick={() => {
                if (activeRequest.current) void api.invoke('ask:cancel', { requestId: activeRequest.current })
                activeRequest.current = null
                setLoading(false)
                setResult(null)
                setStreaming('')
                setError('Question cancelled')
              }}
            >
              Cancel
            </button>
          </p>
          {/* The answer as it is written. `aria-live="polite"` rather than
              assertive: a screen reader should not have every fragment
              interrupt it, and the finished answer is announced below. */}
          {streaming && (
            <p className="ask__answer ask__answer--streaming" aria-live="polite">
              {streaming}
            </p>
          )}
        </>
      )}

      {result && !loading && (
        <div className="ask__result">
          <div className="ask__answer-row">
            <p className="ask__answer">{result.answer}</p>
            <IconButton
              size="sm"
              icon={copyState === 'copied' ? 'check' : 'copy'}
              onClick={() => void copy(result?.answer ?? '')}
              aria-label={copyState === 'copied' ? 'Copied' : 'Copy answer'}
              title={copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy answer'}
            />
          </div>
          {result.citations.length > 0 && (
            <div className="ask__sources">
              <span className="ask__sources-label">Sources</span>
              <div className="ask__citations">
                {result.citations.map((c, i) => (
                  <button
                    type="button"
                    key={i}
                    className="ask__citation"
                    onClick={() => jump(c)}
                    title={c.text}
                  >
                    {!recordingId && <span className="ask__citation-title">{c.recordingTitle}</span>}
                    <span className="ask__citation-time">{formatDuration(c.startMs)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
