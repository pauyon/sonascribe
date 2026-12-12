import { useState } from 'react'
import { RECOMMENDED_OLLAMA_MODELS, type OllamaPullProgress } from '@shared/ollama'
import { api, useEvent, useQuery } from '../lib/api'
import { formatBytes } from '../lib/format'
import { useAsyncAction } from '../lib/useAsyncAction'
import Select from './Select'
import Icon from './Icon'
import IconButton from './IconButton'
import ProgressBar from './ProgressBar'

/**
 * "Knowledge Base" Settings card: Ollama status, its installed models, a
 * curated Pull list for the two roles this app needs (one embedding model,
 * one chat model), and the semantic-memory index (chunk count + a manual
 * reindex). Ollama itself is never bundled or managed by this app the way
 * the ASR sidecars are — this card only ever talks to whatever the user
 * already has running, and degrades to a plain "not detected" state when
 * they don't.
 */
export default function KnowledgeBaseSettings(): React.JSX.Element {
  const { data: status, refetch: refetchStatus } = useQuery('ollama:status')
  const { data: settings, refetch: refetchSettings } = useQuery('rag:getSettings')
  const { data: indexStatus, refetch: refetchIndex } = useQuery('rag:getIndexStatus')

  const [pulls, setPulls] = useState<Record<string, OllamaPullProgress>>({})
  const [reindexing, setReindexing] = useState(false)
  const [serverUrlDraft, setServerUrlDraft] = useState<string | null>(null)
  const [pullError, setPullError] = useState<string | null>(null)

  useEvent('ollama:pullProgress', (payload) => {
    setPulls((prev) => ({ ...prev, [payload.modelName]: payload }))
    if (payload.error) setPullError(`${payload.modelName}: ${payload.error}`)
    if (payload.done) {
      setPulls((prev) => {
        const next = { ...prev }
        delete next[payload.modelName]
        return next
      })
      refetchStatus()
    }
  })

  useEvent('rag:indexProgress', (payload) => {
    setReindexing(!payload.done)
    if (payload.done) {
      refetchIndex()
    }
  })

  const { error: actError, run: act } = useAsyncAction()
  const error = pullError ?? actError

  const serverUrl = serverUrlDraft ?? settings?.serverUrl ?? ''
  const remoteServer = (() => {
    try {
      return !['localhost', '127.0.0.1', '[::1]'].includes(new URL(serverUrl).hostname)
    } catch { return false }
  })()

  async function commitServerUrl(): Promise<void> {
    const trimmed = serverUrlDraft?.trim()
    setServerUrlDraft(null)
    if (!trimmed || trimmed === settings?.serverUrl) return
    try {
      const host = new URL(trimmed).hostname
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host) &&
          !window.confirm('This Ollama server is outside your computer. Search questions and transcript excerpts will be sent to it. Use this server?')) return
    } catch {
      // Main validates malformed URLs and reports an actionable error.
    }
    await act(async () => {
      await api.invoke('rag:setSettings', { serverUrl: trimmed })
      refetchSettings()
      refetchStatus()
    })
  }

  // Ollama's own model listing doesn't reliably expose which models can
  // embed vs. chat, so this only guards against our own curated catalogue —
  // e.g. picking nomic-embed-text (embedding-only) as the chat model fails
  // every question with a 400 from Ollama, which is what prompted this.
  // An installed model outside the catalogue is left selectable in both,
  // since its role genuinely isn't known.
  const knownEmbeddingNames = new Set(
    RECOMMENDED_OLLAMA_MODELS.filter((m) => m.role === 'embedding').map((m) => m.name)
  )
  const knownChatNames = new Set(RECOMMENDED_OLLAMA_MODELS.filter((m) => m.role === 'chat').map((m) => m.name))
  const embeddingOptions = (status?.models ?? [])
    .filter((m) => !knownChatNames.has(m.name))
    .map((m) => ({ value: m.name, label: m.name }))
  const chatOptions = (status?.models ?? [])
    .filter((m) => !knownEmbeddingNames.has(m.name))
    .map((m) => ({ value: m.name, label: m.name }))

  return (
    <div>
      {error && <div className="banner banner--error">{error}</div>}

      <div className="settings-card">
        <div className="settings-card__row">
          <span className={status?.running ? 'kb-dot kb-dot--on' : 'kb-dot'} aria-hidden="true" />
          <span className="settings-card__row-label">
            {status?.running
              ? `Running${status.version ? ` — v${status.version}` : ''} at ${settings?.serverUrl ?? ''}`
              : 'Ollama not detected'}
          </span>
          {!status?.running && (
            <a
              className="btn btn--sm kb-download-link"
              href="https://ollama.com/download"
              target="_blank"
              rel="noreferrer"
            >
              <Icon name="download" />
              Download Ollama
            </a>
          )}
          <IconButton
            icon="refresh"
            size="sm"
            onClick={() => refetchStatus()}
            aria-label="Refresh"
            title="Refresh"
          />
        </div>

        <div className="settings-card__row">
          <label className="kb-field-label" htmlFor="kb-server-url">Server URL</label>
          <input
            id="kb-server-url"
            type="text"
            className="input settings-card__row-input"
            value={serverUrl}
            onChange={(e) => setServerUrlDraft(e.target.value)}
            onBlur={() => void commitServerUrl()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            }}
          />
        </div>
        {remoteServer && <p className="settings-card__hint">This server is outside your computer. Search questions and transcript excerpts will be sent to it.</p>}
      </div>

      {status?.running && (
        <>
          {/* Two jobs, two groups: one model turns transcripts into something
              searchable, the other writes text about them. */}
          <div className="settings-section__title kb-subtitle">Search and Ask</div>
          <div className="settings-card kb-models">
            <div className="settings-card__row">
              <span className="settings-card__row-label">Embedding model</span>
              <Select
                value={settings?.embeddingModel ?? ''}
                options={embeddingOptions}
                placeholder="Not set"
                onChange={(value) =>
                  void act(async () => {
                    await api.invoke('rag:setSettings', { embeddingModel: value })
                    refetchSettings()
                  })
                }
                ariaLabel="Embedding model"
                align="end"
              />
            </div>
          </div>

          <div className="settings-section__title kb-subtitle">Recording summaries</div>
          <div className="settings-card kb-models">
            <p className="settings-card__hint">
              A summary and its key points are written by the chat model below, from the
              recording’s own transcript.{' '}
              {remoteServer
                ? 'It runs on the Ollama server set above, which is not this computer.'
                : 'It runs locally, on this computer.'}{' '}
              A long recording takes proportionally longer — an hour of audio is many requests,
              not one.
            </p>
            <div className="settings-card__row">
              <span className="settings-card__row-label">Chat model</span>
              <Select
                value={settings?.chatModel ?? ''}
                options={chatOptions}
                placeholder="Not set"
                onChange={(value) =>
                  void act(async () => {
                    await api.invoke('rag:setSettings', { chatModel: value })
                    refetchSettings()
                  })
                }
                ariaLabel="Chat model"
                align="end"
              />
            </div>
            <div className="settings-card__row">
              <label className="toolbar__toggle">
                <input
                  type="checkbox"
                  checked={settings?.autoNotes ?? true}
                  disabled={!settings?.chatModel}
                  onChange={(event) =>
                    void act(async () => {
                      await api.invoke('rag:setSettings', { autoNotes: event.target.checked })
                      refetchSettings()
                    })
                  }
                />
                Summarize a recording when its transcript finishes
              </label>
            </div>
            {/* The stored default is on. Saying so matters: somebody reading this
                page for the first time is being told what already happens, not
                offered something to switch on. */}
            <p className="settings-card__hint">
              {!settings?.chatModel
                ? 'Choose a chat model to turn this on.'
                : settings?.autoNotes
                  ? 'On by default. New transcripts are summarized without being asked.'
                  : 'Off. You can still summarize a recording from its own page.'}
            </p>
          </div>

          <div className="settings-section__title kb-subtitle">Recommended</div>
          <div className="settings-card">
            {RECOMMENDED_OLLAMA_MODELS.map((rec) => {
              const installed = (status.models ?? []).some((m) => m.name === rec.name)
              const pull = pulls[rec.name]
              return (
                <div key={rec.name} className="settings-card__row kb-recommend-row">
                  <div className="kb-recommend-main">
                    <div className="kb-recommend-head">
                      <span className="settings-card__row-label">{rec.label}</span>
                      <span className="pill">{rec.role === 'embedding' ? 'Embeddings' : 'Chat'}</span>
                    </div>
                    <p className="kb-recommend-blurb">{rec.blurb}</p>
                    {pull && (
                      <ProgressBar
                        fraction={pull.fraction ?? null}
                        label={
                          pull.totalBytes
                            ? `${formatBytes(pull.receivedBytes)} of ${formatBytes(pull.totalBytes)}`
                            : 'Starting…'
                        }
                      />
                    )}
                  </div>
                  {installed ? (
                    <span className="pill">Installed</span>
                  ) : pull ? (
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={() => void act(() => api.invoke('ollama:cancelPull', { modelName: rec.name }))}
                    >
                      Cancel
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => void act(() => api.invoke('ollama:pullModel', { modelName: rec.name }))}
                    >
                      Pull
                    </button>
                  )}
                </div>
              )
            })}
          </div>

          <div className="settings-section__title kb-subtitle">Semantic memory</div>
          <div className="settings-card">
            <div className="settings-card__row">
              <span className="settings-card__row-label">
                {indexStatus
                  ? `${indexStatus.chunkCount} chunk${indexStatus.chunkCount === 1 ? '' : 's'} indexed across ${indexStatus.indexedRecordings} of ${indexStatus.totalRecordings} recording${indexStatus.totalRecordings === 1 ? '' : 's'}`
                  : 'Loading…'}
              </span>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={reindexing || !settings?.embeddingModel}
                title={settings?.embeddingModel ? undefined : 'Pick an embedding model first'}
                onClick={() => void act(() => api.invoke('rag:reindexAll'))}
              >
                {reindexing ? 'Reindexing…' : 'Reindex now'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
