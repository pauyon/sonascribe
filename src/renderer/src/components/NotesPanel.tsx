import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import type { NoteKeyPoint, NotesState } from '@shared/notes'
import { formatDate, formatDuration } from '../lib/format'

const NO_SUMMARY_HINT =
  'No summary yet. Generating one reads the whole transcript with your Ollama chat model.'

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
  const [copied, setCopied] = useState(false)
  /** Where the setup link below should return to — see routes/Settings.tsx. */
  const { pathname } = useLocation()

  /**
   * Key points in recording order.
   *
   * Generation sorts them now, but notes saved before it did are stored in
   * whatever order the model returned them within each section. Sorting
   * here means the list reads chronologically whatever wrote it, with no
   * migration — every point already carries a time resolved against the
   * transcript itself.
   */
  const keyPoints = [...(notes?.keyPoints ?? [])].sort((a, b) => a.startMs - b.startMs)

  /**
   * Puts the summary and its key points on the clipboard.
   *
   * Key points go along with it: a summary pasted into notes somewhere else
   * is more use with its timestamps than without them. Failure is silent on
   * purpose — a refused clipboard is not worth an error banner over text the
   * user can still select by hand.
   */
  async function copySummary(): Promise<void> {
    if (!notes) return
    const lines = [notes.summary]
    if (keyPoints.length > 0) {
      lines.push('', ...keyPoints.map((p) => `${formatDuration(p.startMs)}  ${p.point}`))
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Nothing to say: the text is on screen and selectable.
    }
  }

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
            : // Not "reading the transcript": the long-recording audit
              // measured output generation at 88% of the time and prompt
              // evaluation at about 10%. Reading is the fast part.
              `Writing the summary… ${Math.round(progress * 100)}%`}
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
          {error ?? (canGenerate ? NO_SUMMARY_HINT : null)}
          {!error && !canGenerate && (
            <>
              A summary needs a chat model.{' '}
              <Link to="/settings" state={{ from: pathname }}>
                Choose one in Settings → Knowledge Base
              </Link>
              , and come straight back.
            </>
          )}
        </p>
      </section>
    )
  }

  return (
    <>
      <section className="notes-card">
        <header className="notes-card__head">
          <h2 className="notes-card__title">At a glance</h2>
          {stale && (
            <span className="notes-card__stale">Out of date</span>
          )}
          <div className="notes-card__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => void copySummary()}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
            {canGenerate && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={onGenerate}>
                {stale ? 'Update' : 'Regenerate'}
              </button>
            )}
          </div>
        </header>

        <p className="notes-card__summary">{notes.summary}</p>

        {stale && (
          // Said out loud rather than hidden in the pill’s tooltip, which no
          // touch or keyboard user could reach.
          <p className="notes-card__stale-note">
            The transcript changed after this summary was written. Update it when you want the
            newer text summarized.
          </p>
        )}

        <p className="notes-card__meta">
          Written by {notes.model} · {formatDate(Date.parse(notes.generatedAt))}. Generated text —
          the transcript is the record.
        </p>
        {error && <p className="settings-row__hint settings-row__hint--warn">{error}</p>}
      </section>

      {keyPoints.length > 0 && (
        <section className="notes-card notes-card--points">
          <h3 className="notes-card__title">Key points</h3>
          <ul className="notes-card__points">
            {keyPoints.map((point, i) => (
              <KeyPointRow key={i} point={point} onSeek={onSeek} />
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

/**
 * One key point, with its evidence reachable rather than hovered.
 *
 * The quote used to be the seek button's `title`, which meant the only way
 * to see what a point was based on was a mouse hover — no use on a touch
 * screen, and nothing a screen reader offers up. It is a disclosure now: the
 * point and its time stay the primary action, the passage opens underneath.
 */
function KeyPointRow({
  point,
  onSeek
}: {
  point: NoteKeyPoint
  onSeek: (ms: number) => void
}): React.JSX.Element {
  const [showSource, setShowSource] = useState(false)

  return (
    <li className="notes-card__point-row">
      <button type="button" className="notes-card__point" onClick={() => onSeek(point.startMs)}>
        <span className="notes-card__point-text">{point.point}</span>
        <span className="notes-card__point-time">{formatDuration(point.startMs)}</span>
      </button>
      <button
        type="button"
        className="notes-card__source-toggle"
        aria-expanded={showSource}
        onClick={() => setShowSource((open) => !open)}
      >
        {showSource ? 'Hide source' : 'Show source'}
      </button>
      {showSource && (
        <blockquote className="notes-card__source">
          “{point.quote}”
          <span className="notes-card__source-note">
            Quoted from the transcript. It shows where the point came from, not that the reading of it is right.
          </span>
        </blockquote>
      )}
    </li>
  )
}
