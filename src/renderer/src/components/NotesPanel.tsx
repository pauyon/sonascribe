import type { NotesState } from '@shared/notes'
import { formatDuration } from '../lib/format'

/**
 * A recording's saved summary and key points.
 *
 * Read-only by design: notes are generated text, never a substitute for the
 * transcript, so every key point carries the quote it came from and seeks to
 * the moment it was said. Verification is always one click away.
 */
export default function NotesPanel({
  state,
  progress,
  generating,
  error,
  canGenerate,
  onGenerate,
  onCancel,
  onSeek
}: {
  state: NotesState | null
  progress: number | null
  generating: boolean
  error: string | null
  /** False when there is no chat model configured — the setup state, not a failure. */
  canGenerate: boolean
  onGenerate: () => void
  onCancel: () => void
  onSeek: (ms: number) => void
}): React.JSX.Element {
  const notes = state?.notes ?? null
  const stale = state?.stale ?? false

  if (generating) {
    return (
      <section className="notes-card notes-card--plain" aria-busy="true">
        <header className="notes-card__head">
          <h2 className="notes-card__title">Summary</h2>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onCancel}>
            Cancel
          </button>
        </header>
        <p className="settings-row__hint">
          {progress === null
            ? 'Queued — starts when other processing finishes.'
            : `Reading the transcript… ${Math.round(progress * 100)}%`}
        </p>
        {notes && <p className="notes-card__summary notes-card__summary--dim">{notes.summary}</p>}
      </section>
    )
  }

  if (!notes) {
    return (
      <section className="notes-card notes-card--plain">
        <header className="notes-card__head">
          <h2 className="notes-card__title">Summary</h2>
          {canGenerate && (
            <button type="button" className="btn btn--sm" onClick={onGenerate}>
              Generate
            </button>
          )}
        </header>
        <p className={error ? 'settings-row__hint settings-row__hint--warn' : 'settings-row__hint'}>
          {error ??
            (canGenerate
              ? 'No summary yet. Generating one reads the whole transcript with your Ollama chat model.'
              : 'Choose a chat model in Settings → Knowledge Base to generate a summary.')}
        </p>
      </section>
    )
  }

  return (
    <>
      <section className="notes-card">
        <header className="notes-card__head">
          <h2 className="notes-card__title">Summary</h2>
          {stale && (
            <span className="notes-card__stale" title="The transcript changed after these notes were written.">
              Out of date
            </span>
          )}
          {canGenerate && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onGenerate}>
              {stale ? 'Update' : 'Regenerate'}
            </button>
          )}
        </header>

        <p className="notes-card__summary">{notes.summary}</p>

        <p className="notes-card__meta">
          Written by {notes.model}. Generated text — the transcript is the record.
        </p>
        {error && <p className="settings-row__hint settings-row__hint--warn">{error}</p>}
      </section>

      {notes.keyPoints.length > 0 && (
        <section className="notes-card notes-card--points">
          <h3 className="notes-card__title">Key points</h3>
          <ul className="notes-card__points">
            {notes.keyPoints.map((point, i) => (
              <li key={i}>
                <button
                  type="button"
                  className="notes-card__point"
                  onClick={() => onSeek(point.startMs)}
                  title={`“${point.quote}”`}
                >
                  <span className="notes-card__point-text">{point.point}</span>
                  <span className="notes-card__point-time">{formatDuration(point.startMs)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
