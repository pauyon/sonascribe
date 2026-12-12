import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { sourceMediaUrl } from '@shared/ipc'
import { EXPORT_FORMATS } from '@shared/export'
import { withoutFillerText } from '@shared/fillers'
import { DEFAULT_MARKER_COLOR } from '@shared/types'
import { api, useEvent, useQuery } from '../lib/api'
import { tabIndexFor, tabStripKeyDown } from '../lib/tabStrip'
import { useAudio } from '../lib/useAudio'
import { useCutAwarePlayback } from '../lib/useCutAwarePlayback'
import { useMarkers } from '../lib/useMarkers'
import { useTranscript } from '../lib/useTranscript'
import { useSpeakers } from '../lib/useSpeakers'
import { useSpeakerDeleteUndo } from '../lib/useSpeakerDeleteUndo'
import { useAsyncAction } from '../lib/useAsyncAction'
import { usePersistedBoolean } from '../lib/usePersistedBoolean'
import { copyPlainText, copyWithSpeakers, copyWithTimestamps } from '../lib/transcriptCopy'
import { cutAt, realToVirtual } from '../lib/cuts'
import { formatDate, formatDuration } from '../lib/format'
import StatusPill from '../components/StatusPill'
import PlayerBar from '../components/PlayerBar'
import MarkerChips from '../components/MarkerChips'
import SpeakerChips from '../components/SpeakerChips'
import TranscriptPanel from '../components/TranscriptPanel'
import AskPanel from '../components/AskPanel'
import NotesPanel from '../components/NotesPanel'
import { countTranscriptWords, MIN_TRANSCRIPT_WORDS } from '@shared/notes'
import { useNotes } from '../lib/useNotes'
import OverflowMenu, { type OverflowMenuItem } from '../components/OverflowMenu'
import ProgressBar from '../components/ProgressBar'
import ConfirmDialog from '../components/ConfirmDialog'
import IconButton from '../components/IconButton'
import Icon from '../components/Icon'

/**
 * Headcounts offered in the detect submenu.
 *
 * Offered only as exact counts, because that is how the diarizer treats
 * them. Two covers an interview, which is the common case; past six a
 * personal recording is better served by letting the clusterer decide than
 * by the user counting heads in a menu.
 */
const SPEAKER_COUNT_CHOICES = [2, 3, 4, 5, 6]

/** Content tabs in rendered order — `tabStripKeyDown` focuses by index. */
const CONTENT_TABS = ['summary', 'transcript'] as const

/** A single recording: playback (respecting any cuts), rename, delete, reveal-in-folder. */
export default function Editor(): React.JSX.Element {
  const { id = '' } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const { data: recording, error, loading, refetch } = useQuery('recordings:get', { id })
  const { data: transcriptionSettings } = useQuery('transcription:getSettings')
  const { data: ragSettings } = useQuery('rag:getSettings')
  const notes = useNotes(id)
  /** Null until the saved-notes read decides which view this visit opens on. */
  const [contentTab, setContentTab] = useState<'summary' | 'transcript' | null>(null)
  /** A summary finished while the user was reading something else. */
  const [summaryUnseen, setSummaryUnseen] = useState(false)

  const [draftTitle, setDraftTitle] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [transcriptMode, setTranscriptMode] = useState<'speakers' | 'timestamps'>('speakers')
  /** The color the next marker will use — sticky across adds until the user picks a different one, so a run of moments can be tagged the same color in one pass. */
  const [markerColor, setMarkerColor] = useState(DEFAULT_MARKER_COLOR)
  /** Speaker id the transcript below is narrowed to, or null to show every speaker. */
  const [speakerFilter, setSpeakerFilter] = useState<string | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [askOpen, setAskOpen] = useState(false)
  const [railCollapsed, setRailCollapsed] = usePersistedBoolean('sonascribe.editorRailCollapsed', false)
  /** Which rail panel is active when both markers and speakers exist — a tab
      switcher rather than showing both at once, which meant two independent
      scroll regions (each with its own scrollbar) crammed into one narrow
      column. Not persisted — a low-stakes per-visit choice. */
  const [railTab, setRailTab] = useState<'markers' | 'speakers' | 'ask'>('markers')
  /** Shared error surface for the clipboard-copy/export actions below. */
  const { error: actionAsyncError, run: runAction } = useAsyncAction()

  /**
   * Whether the in-flow player card has scrolled above the top of the window.
   *
   * The player sits at the top of the page, so — unlike a sticky-top bar,
   * which only has to catch itself before leaving through the same edge it's
   * pinned to — there is no scroll edge it naturally approaches on the way to
   * the bottom. A floating bottom copy is swapped in via this flag instead,
   * once the real one has scrolled out of view above the fold.
   */
  const [playerFloating, setPlayerFloating] = useState(false)
  const playerSentinelRef = useRef<HTMLDivElement>(null)

  const playbackSrc = recording?.sourcePath ? sourceMediaUrl(recording.id) : null
  const audio = useAudio(playbackSrc)

  /**
   * A citation from the library-wide Ask screen navigates here with a
   * target timestamp in router state (`Ask.tsx`) rather than a query
   * param, since it's a one-shot "jump once loaded" rather than a
   * shareable URL. Waits for `durationMs` — metadata loaded — since a
   * seek issued before that can be silently dropped by the media element.
   * Clears the state afterward so revisiting this page normally (back
   * button, sidebar) doesn't reseek.
   */
  useEffect(() => {
    const seekMs = (location.state as { seekMs?: number } | null)?.seekMs
    if (seekMs == null || audio.durationMs == null) return
    audio.seek(seekMs)
    navigate(location.pathname, { replace: true, state: null })
  }, [audio.durationMs, audio.seek, location.state, location.pathname, navigate])
  const { compressed, virtualDur, virtualPosition, seekVirtual } = useCutAwarePlayback(recording, audio)
  const {
    markers,
    addMarkerAt,
    rename: renameMarker,
    recolor: recolorMarker,
    setNotes: setMarkerNotes,
    remove: removeMarker,
    clearAll: clearAllMarkers
  } = useMarkers(recording, refetch)
  const transcript = useTranscript(id)
  const speakers = useSpeakers(id, transcript.refetch)
  const speakerDeleteUndo = useSpeakerDeleteUndo({
    speakers: speakers.speakers,
    utterances: transcript.utterances,
    speakerFilter,
    setSpeakerFilter,
    remove: speakers.remove,
    removeKeepLines: speakers.removeKeepLines
  })

  const durationMs = recording?.durationMs ?? 0
  const cuts = useMemo(() => recording?.cuts ?? [], [recording?.cuts])

  // Pins on the waveform: only the ones a cut hasn't since swallowed, mapped
  // into the same compressed/virtual space the waveform itself is drawn in.
  const markerPins = useMemo(
    () =>
      markers
        .filter((m) => !cutAt(m.timeMs, cuts))
        .map((m) => ({ positionMs: realToVirtual(m.timeMs, durationMs, cuts), color: m.color })),
    [markers, durationMs, cuts]
  )
  const annotatedMarkers = useMemo(
    () => markers.map((m) => ({ ...m, jumpable: !cutAt(m.timeMs, cuts) })),
    [markers, cuts]
  )

  useEffect(() => {
    const sentinel = playerSentinelRef.current
    if (!sentinel) return
    const observer = new IntersectionObserver(
      ([entry]) => {
        // Not intersecting *and above* the viewport — as opposed to not yet
        // scrolled to — is what "scrolled past" means here.
        setPlayerFloating(!entry.isIntersecting && entry.boundingClientRect.top < 0)
      },
      { threshold: 0 }
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [playbackSrc])

  useEvent('recording:updated', (updated) => {
    if (updated.id !== id) return
    refetch()
  })

  // Space to play/pause, matching the dedicated editor page. Ignored while a
  // text field has focus (renaming the title, editing a marker label) so it
  // types a literal space instead of hijacking playback.
  useEffect(() => {
    if (!playbackSrc) return

    function isTypingTarget(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLElement)) return false
      return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
    }

    function onKeyDown(e: KeyboardEvent): void {
      if (e.key !== ' ' || e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
      e.preventDefault()
      audio.toggle()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [playbackSrc, audio])

  useEffect(() => {
    if (!confirmingDelete) return
    function onKeyDown(e: KeyboardEvent): void {
      if (e.key === 'Escape') setConfirmingDelete(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [confirmingDelete])

  /**
   * Summaries only exist for a transcript long enough to be worth one.
   *
   * This also waits on the saved-notes read, so the tab row appears already
   * showing the right tab instead of flicking from one to the other. Until
   * then the transcript stands alone, which is what it does for a recording
   * with no summary anyway.
   */
  const summaryAvailable =
    recording?.transcriptStatus === 'ready' &&
    Boolean(transcript.utterances) &&
    !notes.loading &&
    countTranscriptWords(transcript.utterances ?? []) >= MIN_TRANSCRIPT_WORDS

  /**
   * Which view this visit opens on, decided once.
   *
   * Saved notes are the better first read. Without them the Summary tab is
   * just a Generate button, and the transcript is what the user came for.
   * Decided in an effect because both reads are asynchronous, and only while
   * the choice is still unmade — a notes job finishing in the background must
   * not pull somebody out of a transcript they are editing.
   *
   * Above the early returns below on purpose: a hook that runs only once the
   * recording has loaded changes the hook count between renders, which React
   * treats as a fatal error and which blanks the whole page.
   */
  useEffect(() => {
    if (contentTab !== null || !summaryAvailable) return
    setContentTab(notes.state?.notes ? 'summary' : 'transcript')
  }, [contentTab, summaryAvailable, notes.state])

  const activeContentTab = contentTab ?? 'transcript'

  /**
   * Marks the Summary tab when notes arrive mid-visit.
   *
   * The rule above says a finishing job must not steal the view, and
   * automatic summaries are on by default — so without a marker the common
   * path is to open a fresh recording, land on the transcript, and never
   * learn that a summary appeared. The marker is the whole of the
   * notification: it clears as soon as the tab is opened.
   */
  const hadNotesBefore = useRef(false)
  useEffect(() => {
    const hasNotes = Boolean(notes.state?.notes)
    if (hasNotes && !hadNotesBefore.current && contentTab !== null && contentTab !== 'summary') {
      setSummaryUnseen(true)
    }
    hadNotesBefore.current = hasNotes
  }, [notes.state, contentTab])

  useEffect(() => {
    if (activeContentTab === 'summary') setSummaryUnseen(false)
  }, [activeContentTab])

  if (loading) return <div className="page">Loading…</div>
  if (error) return <div className="page banner banner--error">{error}</div>
  if (!recording) {
    return (
      <div className="page">
        <div className="empty">
          <h2>Recording not found</h2>
          <Link className="btn" to="/library">
            Back to library
          </Link>
        </div>
      </div>
    )
  }

  async function commitTitle(): Promise<void> {
    const next = draftTitle?.trim()
    setDraftTitle(null)
    if (!next || !recording || next === recording.title) return
    await api.invoke('recordings:rename', { id: recording.id, title: next })
    refetch()
  }

  function deleteRecording(): void {
    if (!recording) return
    setActionError(null)
    api
      .invoke('recordings:delete', { id: recording.id })
      .then(() => navigate('/library'))
      .catch((err: unknown) => {
        setActionError(err instanceof Error ? err.message : String(err))
        setConfirmingDelete(false)
      })
  }

  async function copy(text: string): Promise<void> {
    await runAction(() => navigator.clipboard.writeText(text))
  }

  async function exportTranscript(format: (typeof EXPORT_FORMATS)[number]['id']): Promise<void> {
    await runAction(() => api.invoke('transcript:export', { recordingId: id, format }))
  }

  async function exportAudio(): Promise<void> {
    await runAction(() => api.invoke('audio:export', { recordingId: id }))
  }

  async function exportBundle(): Promise<void> {
    await runAction(() => api.invoke('bundle:exportRecording', { recordingId: id }))
  }

  const hasTranscript = recording.transcriptStatus === 'ready' && (transcript.utterances?.length ?? 0) > 0
  const hasSpeakers = speakers.speakers.length > 0
  const visibleSpeakers = speakers.speakers.filter((s) => !speakerDeleteUndo.hiddenSpeakerIds.has(s.id))
  const showMarkerChips = annotatedMarkers.length > 0
  const showSpeakerChips = transcriptMode === 'speakers' && visibleSpeakers.length > 0
  const showAskPanel = askOpen && hasTranscript
  const railTabs = (
    [
      showMarkerChips ? 'markers' : null,
      showSpeakerChips ? 'speakers' : null,
      showAskPanel ? 'ask' : null
    ] as const
  ).filter((t): t is 'markers' | 'speakers' | 'ask' => t !== null)
  /** Tabs only make sense when there's an actual choice — one section alone
      just fills the rail directly, no switcher needed. */
  const showRailTabs = railTabs.length > 1
  /** The selected tab, or the first that exists — closing Ask or losing the
      last speaker must not leave the rail showing nothing at all. */
  const activeRailTab = railTabs.includes(railTab) ? railTab : railTabs[0]
  const hideFillerWords = transcriptionSettings?.hideFillerWords ?? false
  const normalizedSearch = searchQuery.trim().toLowerCase()
  const visibleUtterances = (transcript.utterances ?? []).filter(
    (u) =>
      !speakerDeleteUndo.hiddenUtteranceIds.has(u.id) &&
      (!speakerFilter || u.speaker?.id === speakerFilter) &&
      (!normalizedSearch || u.text.toLowerCase().includes(normalizedSearch)) &&
      // A line that was nothing but "um" has nothing left to show.
      (!hideFillerWords || withoutFillerText(u.text).length > 0)
  )
  const speakerBusy = recording.speakerStatus === 'queued' || recording.speakerStatus === 'detecting'

  const overflowGroups: OverflowMenuItem[][] = [
    // Processing: (re-)transcribe, then detect speakers off that transcript.
    [
      ...(recording.sourcePath && (recording.transcriptStatus === 'none' || recording.transcriptStatus === 'failed')
        ? ([
            {
              icon: 'transcribe',
              label: recording.transcriptStatus === 'failed' ? 'Retry transcription' : 'Transcribe',
              onClick: () => void transcript.start()
            }
          ] satisfies OverflowMenuItem[])
        : []),
      ...(recording.sourcePath && recording.transcriptStatus === 'ready'
        ? ([{ icon: 'transcribe', label: 'Re-transcribe', onClick: () => void transcript.start() }] satisfies OverflowMenuItem[])
        : []),
      // The header button (see .page__actions) runs a plain one-click
      // detection; the choices live here, both for a first run and for
      // re-running once a result has split or merged people wrongly. A
      // headcount is information only the user has, and it overrides the
      // thresholds entirely — but it is an exact target, not a ceiling, so
      // the labels name a number rather than a limit: asking for more
      // people than are present splits somebody in two.
      ...(hasTranscript
        ? ([
            {
              icon: 'speakers',
              label: hasSpeakers ? 'Re-run Speaker Detection' : 'Detect Speakers',
              disabled: speakerBusy,
              children: [
                { label: 'Automatic', onClick: () => void speakers.detect() },
                {
                  label: 'Automatic, splitting more',
                  onClick: () => void speakers.detect({ splitting: 'split' })
                },
                {
                  label: 'Automatic, merging more',
                  onClick: () => void speakers.detect({ splitting: 'merge' })
                },
                ...SPEAKER_COUNT_CHOICES.map((count) => ({
                  label: `${count} speakers`,
                  onClick: () => void speakers.detect({ numSpeakers: count })
                }))
              ]
            }
          ] satisfies OverflowMenuItem[])
        : [])
    ],
    // Copy: quick clipboard variants of the transcript already in view — collapsed
    // into one flyout so the three variants don't each cost a row of their own.
    hasTranscript
      ? [
          {
            icon: 'copy',
            label: 'Copy Transcript',
            children: [
              { label: 'Copy Text', onClick: () => void copy(copyPlainText(transcript.utterances!, hideFillerWords)) },
              { label: 'Copy with Timestamps', onClick: () => void copy(copyWithTimestamps(transcript.utterances!, hideFillerWords)) },
              ...(hasSpeakers
                ? [{ label: 'Copy with Speakers', onClick: () => void copy(copyWithSpeakers(transcript.utterances!, hideFillerWords)) }]
                : [])
            ]
          }
        ]
      : [],
    // File actions: trim, reveal on disk, export audio and transcript to a
    // file — the five transcript formats collapse into one flyout.
    [
      ...(recording.sourcePath
        ? ([
            {
              icon: 'edit',
              label: 'Trim audio',
              onClick: () => navigate(`/recordings/${recording.id}/edit`)
            },
            {
              icon: 'folder',
              label: 'Reveal in folder',
              onClick: () => void api.invoke('shell:showItemInFolder', { path: recording.sourcePath! })
            },
            { icon: 'volume', label: 'Export Audio', onClick: () => void exportAudio() },
            {
              icon: 'download',
              label: 'Export Recording Bundle',
              onClick: () => void exportBundle()
            }
          ] satisfies OverflowMenuItem[])
        : []),
      ...(hasTranscript
        ? ([
            {
              icon: 'download',
              label: 'Export Transcript',
              children: EXPORT_FORMATS.map((spec) => ({
                label: spec.label,
                onClick: () => void exportTranscript(spec.id)
              }))
            }
          ] satisfies OverflowMenuItem[])
        : [])
    ],
    // Delete — destructive, so it trails on its own.
    [{ icon: 'trash', label: 'Delete recording', danger: true, onClick: () => setConfirmingDelete(true) }]
  ]

  // Shared props between the in-flow and floating `PlayerBar` — they differ
  // only in the `floating` flag applied at each call site.
  const playerProps = {
    audio,
    peaks: compressed,
    durationMs: recording.durationMs ?? 0,
    virtualDurationMs: virtualDur,
    positionMs: virtualPosition,
    onSeek: seekVirtual,
    seams: compressed.seams,
    markers: markerPins,
    onAddMarker: () => addMarkerAt(audio.currentMs, markerColor),
    markerColor,
    onMarkerColorChange: setMarkerColor
  }

  /**
   * One phrase for where the generated material has got to.
   *
   * `RecordingStatus` (the pill beside it) is about the audio file;
   * `TranscriptStatus` and the notes lifecycle are independent of it and of
   * each other, so without this the header could say "Ready" while a summary
   * was still being written. Ordered most specific first, and no success
   * wording for work that failed or was cancelled — a failure that reads as
   * "ready" is worse than no status at all.
   */
  const workStatus = ((): string | null => {
    if (recording.transcriptStatus === 'queued' || recording.transcriptStatus === 'transcribing') {
      return 'Transcribing'
    }
    if (recording.transcriptStatus === 'failed') return 'Transcription failed'
    if (recording.transcriptStatus !== 'ready') return null
    if (notes.generating) return 'Creating summary'
    if (notes.state?.status === 'failed') return 'Summary failed'
    if (notes.state?.notes) return notes.state.stale ? 'Summary needs update' : 'Summary ready'
    return 'Transcript ready'
  })()
  const railOpen = (playbackSrc && (showMarkerChips || showSpeakerChips)) || showAskPanel
  return (
    <div
      className="editor-shell"
      style={
        {
          '--rail-w': !railOpen || railCollapsed ? '0px' : activeRailTab === 'ask' ? '380px' : '300px'
        } as React.CSSProperties
      }
    >
      <div className={playbackSrc ? 'page page--has-player' : 'page'}>
        <div className="editor-sticky-top">
          <header className="page__header">
            <div>
              <Link className="page__back" to="/library">
                ← Library
              </Link>
              {draftTitle === null ? (
                <div className="page__title-row">
                  <h1 title={recording.title}>{recording.title}</h1>
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDraftTitle(recording.title)} aria-label="Rename recording">
                    Rename
                  </button>
                </div>
              ) : (
                <input
                  className="input input--title"
                  aria-label="Recording title"
                  value={draftTitle}
                  autoFocus
                  onChange={(e) => setDraftTitle(e.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void commitTitle()
                    if (e.key === 'Escape') setDraftTitle(null)
                  }}
                />
              )}
              <p className="page__subtitle">
                <StatusPill status={recording.status} />
                <span className="page__meta">{formatDate(recording.createdAt)}</span>
                <span className="page__meta">{formatDuration(recording.durationMs)}</span>
                {workStatus && <span className="page__meta">{workStatus}</span>}
              </p>
            </div>

            {/* What is left here acts on the recording as a whole. The
                transcript-only controls moved into the transcript toolbar:
                this row sets the header’s width, and crowding it is what
                pushed the buttons onto the rail. */}
            <div className="page__actions">
              {hasTranscript && (
                <IconButton
                  icon="chat"
                  active={askOpen}
                  aria-pressed={askOpen}
                  aria-label={askOpen ? 'Close Ask panel' : 'Ask about this recording'}
                  title="Ask about this recording"
                  onClick={() => {
                    const next = !askOpen
                    setAskOpen(next)
                    // Opening it is a request to see it: pick its tab and
                    // make sure the rail isn't collapsed out of view.
                    if (next) {
                      setRailTab('ask')
                      setRailCollapsed(false)
                    }
                  }}
                />
              )}
              {(showMarkerChips || showSpeakerChips) && (
                <IconButton
                  icon="sidebarToggle"
                  active={!railCollapsed}
                  aria-pressed={!railCollapsed}
                  aria-label={railCollapsed ? 'Show markers & speakers' : 'Hide markers & speakers'}
                  title={railCollapsed ? 'Show markers & speakers' : 'Hide markers & speakers'}
                  onClick={() => setRailCollapsed(!railCollapsed)}
                />
              )}
              <OverflowMenu groups={overflowGroups} ariaLabel="More actions" />
            </div>
          </header>


        </div>

        {confirmingDelete && (
          <ConfirmDialog
            title="Delete recording?"
            message={
              <>
                This can&rsquo;t be undone — the audio file, and any cuts or markers on it, will
                be permanently removed.
              </>
            }
            confirmLabel="Delete permanently"
            onConfirm={deleteRecording}
            onCancel={() => setConfirmingDelete(false)}
          />
        )}

        {recording.error && <div className={`banner banner--${recording.status === 'ready' ? 'warning' : 'error'}`}>{recording.error}</div>}
        {actionError && <div className="banner banner--error">{actionError}</div>}
        {actionAsyncError && <div className="banner banner--error">{actionAsyncError}</div>}
        {transcript.startError && <div className="banner banner--error">{transcript.startError}</div>}
        {recording.transcriptStatus === 'failed' && recording.transcriptError && (
          <div className="banner banner--error">{recording.transcriptError}</div>
        )}
        {speakers.detectError && <div className="banner banner--error">{speakers.detectError}</div>}
        {recording.speakerStatus === 'failed' && recording.speakerError && (
          <div className="banner banner--error">{recording.speakerError}</div>
        )}

        {(recording.speakerStatus === 'queued' || recording.speakerStatus === 'detecting') && (
          <div className="toolbar">
            <div style={{ flex: 1 }}>
              <ProgressBar
                fraction={speakers.progress}
                label={
                  recording.speakerStatus === 'queued'
                    ? 'Queued…'
                    : speakers.progress == null
                      ? 'Detecting speakers…'
                      : `Detecting speakers… ${Math.round(speakers.progress * 100)}%`
                }
              />
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={speakers.cancel}>
              Cancel
            </button>
          </div>
        )}

        {(recording.transcriptStatus === 'queued' || recording.transcriptStatus === 'transcribing') && (
          <div className="toolbar">
            <div style={{ flex: 1 }}>
              <ProgressBar
                fraction={transcript.progress}
                label={
                  recording.transcriptStatus === 'queued'
                    ? 'Queued…'
                    : transcript.progress == null
                      ? 'Transcribing…'
                      : `Transcribing… ${Math.round(transcript.progress * 100)}%`
                }
              />
            </div>
            <button type="button" className="btn btn--ghost btn--sm" onClick={transcript.cancel}>
              Cancel
            </button>
          </div>
        )}

        {playbackSrc && (
          <>
            <audio ref={audio.ref} src={playbackSrc} preload="metadata" {...audio.bind} />
            <div ref={playerSentinelRef}>
              <PlayerBar {...playerProps} />
            </div>
            {playerFloating && <PlayerBar {...playerProps} floating />}

            {speakerDeleteUndo.pendingDelete && (
              <div className="toast">
                <span>{speakerDeleteUndo.pendingDelete.label}</span>
                <button type="button" className="toast__action" onClick={speakerDeleteUndo.undo}>
                  Undo
                </button>
              </div>
            )}

            {summaryAvailable && (
              <div
                className="content-tabs"
                role="tablist"
                aria-label="Recording content"
                onKeyDown={tabStripKeyDown(CONTENT_TABS, activeContentTab, setContentTab)}
              >
                <button
                  type="button"
                  role="tab"
                  id="content-tab-summary"
                  aria-controls="content-panel-summary"
                  className="content-tab"
                  aria-selected={activeContentTab === 'summary'}
                  tabIndex={tabIndexFor(activeContentTab === 'summary')}
                  onClick={() => setContentTab('summary')}
                >
                  Summary
                  {summaryUnseen && (
                    <>
                      <span className="content-tab__dot" aria-hidden="true" />
                      <span className="sr-only"> — a new summary is ready</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  id="content-tab-transcript"
                  aria-controls="content-panel-transcript"
                  className="content-tab"
                  aria-selected={activeContentTab === 'transcript'}
                  tabIndex={tabIndexFor(activeContentTab === 'transcript')}
                  onClick={() => setContentTab('transcript')}
                >
                  Transcript
                </button>
              </div>
            )}

            {summaryAvailable && (
              <div
                role="tabpanel"
                id="content-panel-summary"
                aria-labelledby="content-tab-summary"
                hidden={activeContentTab !== 'summary'}
              >
                <NotesPanel
                  state={notes.state}
                  progress={notes.progress}
                  generating={notes.generating}
                  error={notes.error}
                  canGenerate={Boolean(ragSettings?.chatModel)}
                  onGenerate={() => void notes.generate()}
                  onCancel={() => void notes.cancel()}
                  onSeek={(ms) => {
                    // Jumping from a key point is a request to hear it, so take
                    // the user to the words as well as the moment.
                    setContentTab('transcript')
                    audio.seek(ms)
                  }}
                />
              </div>
            )}

            {/* Hidden rather than unmounted: switching tabs must not discard a
                half-finished transcript edit, a speaker filter or a search. */}
            {recording.transcriptStatus === 'ready' && transcript.utterances && (
              <div
                role="tabpanel"
                id="content-panel-transcript"
                aria-labelledby={summaryAvailable ? 'content-tab-transcript' : undefined}
                hidden={summaryAvailable && activeContentTab !== 'transcript'}
              >
              {/* Transcript-scoped controls, beside the transcript they act
                  on rather than in the page header. Not sticky on purpose:
                  search filters the list down to its matches instead of
                  jumping between them, so there is nothing to scroll back
                  up to the input for. */}
              <div className="transcript-toolbar">
                {hasTranscript && (
                  <IconButton
                    icon="search"
                    active={searchOpen}
                    aria-pressed={searchOpen}
                    aria-label={searchOpen ? 'Close transcript search' : 'Search transcript'}
                    title="Search transcript"
                    onClick={() =>
                      setSearchOpen((open) => {
                        if (open) setSearchQuery('')
                        return !open
                      })
                    }
                  />
                )}
                {hasTranscript && (
                  <IconButton
                    icon="speakers"
                    active={hasSpeakers && transcriptMode === 'speakers'}
                    disabled={speakerBusy}
                    aria-pressed={hasSpeakers && transcriptMode === 'speakers'}
                    aria-label={
                      !hasSpeakers
                        ? 'Detect speakers'
                        : transcriptMode === 'speakers'
                          ? 'Hide speaker labels'
                          : 'Show speaker labels'
                    }
                    title={
                      speakerBusy
                        ? 'Detecting speakers…'
                        : !hasSpeakers
                          ? 'Detect speakers'
                          : transcriptMode === 'speakers'
                            ? 'Showing speakers & timestamps'
                            : 'Showing timestamps only'
                    }
                    onClick={() =>
                      hasSpeakers
                        ? setTranscriptMode((m) => (m === 'speakers' ? 'timestamps' : 'speakers'))
                        : void speakers.detect()
                    }
                  />
                )}
              </div>
              {searchOpen && (
                <div className="search-bar">
                  <Icon name="search" className="search-bar__icon" />
                  <input
                    type="text"
                    aria-label="Search transcript"
                    className="input search-bar__input"
                    value={searchQuery}
                    autoFocus
                    onFocus={(e) => e.currentTarget.select()}
                    placeholder="Search transcript…"
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault()
                        setSearchOpen(false)
                        setSearchQuery('')
                      }
                    }}
                  />
                  {normalizedSearch && (
                    <span className="search-bar__count">
                      {visibleUtterances.length} {visibleUtterances.length === 1 ? 'match' : 'matches'}
                    </span>
                  )}
                  <button
                    type="button"
                    className="search-bar__close"
                    onClick={() => {
                      setSearchOpen(false)
                      setSearchQuery('')
                    }}
                    aria-label="Close search"
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}

              <TranscriptPanel
                utterances={visibleUtterances}
                currentMs={audio.currentMs}
                onSeek={audio.seek}
                mode={transcriptMode}
                speakers={visibleSpeakers}
                onReassignSpeaker={speakers.reassignUtterance}
                onEditText={transcript.editText}
                onSplitUtterance={transcript.splitUtterance}
                markers={markers}
                highlightQuery={normalizedSearch || undefined}
                hideFillerWords={hideFillerWords}
                isolatedSpeakerName={speakerFilter ? (speakers.speakers.find((s) => s.id === speakerFilter)?.displayName ?? null) : null}
              />
              </div>
            )}
          </>
        )}

        {!playbackSrc && (
          <div className="empty">
            <h2>{recording.status === 'normalizing' ? 'Preparing…' : 'No audio'}</h2>
            <p>
              {recording.status === 'normalizing'
                ? 'This recording is still being prepared.'
                : 'This recording has no audio file.'}
            </p>
          </div>
        )}
      </div>

      {railOpen && (
        <aside className={railCollapsed ? 'editor-rail editor-rail--collapsed' : 'editor-rail'}>
          {showRailTabs && (
            <div
              className="editor-rail__tabs"
              role="tablist"
              aria-label="Recording structure"
              onKeyDown={tabStripKeyDown(railTabs, activeRailTab, setRailTab)}
            >
              {showMarkerChips && (
              <button
                type="button"
                role="tab"
                id="rail-tab-markers"
                aria-controls="rail-panel-markers"
                aria-selected={activeRailTab === 'markers'}
                tabIndex={tabIndexFor(activeRailTab === 'markers')}
                className={activeRailTab === 'markers' ? 'editor-rail__tab editor-rail__tab--active' : 'editor-rail__tab'}
                onClick={() => setRailTab('markers')}
              >
                Markers · {annotatedMarkers.length}
              </button>
              )}
              {showSpeakerChips && (
              <button
                type="button"
                role="tab"
                id="rail-tab-speakers"
                aria-controls="rail-panel-speakers"
                aria-selected={activeRailTab === 'speakers'}
                tabIndex={tabIndexFor(activeRailTab === 'speakers')}
                className={activeRailTab === 'speakers' ? 'editor-rail__tab editor-rail__tab--active' : 'editor-rail__tab'}
                onClick={() => setRailTab('speakers')}
              >
                Speakers · {visibleSpeakers.length}
              </button>
              )}
              {showAskPanel && (
              <button
                type="button"
                role="tab"
                id="rail-tab-ask"
                aria-controls="rail-panel-ask"
                aria-selected={activeRailTab === 'ask'}
                tabIndex={tabIndexFor(activeRailTab === 'ask')}
                className={activeRailTab === 'ask' ? 'editor-rail__tab editor-rail__tab--active' : 'editor-rail__tab'}
                onClick={() => setRailTab('ask')}
              >
                Ask
              </button>
              )}
            </div>
          )}

          {/* Both panels stay mounted whenever both exist — even the
              inactive tab — hidden via the `hidden` attribute rather than
              unmounted, so switching tabs doesn't lose an open note editor
              or a merge in progress. Same reasoning as staying mounted
              while the whole rail is collapsed, below. */}
          {showMarkerChips && (
            <div
              className="editor-rail__panel"
              id="rail-panel-markers"
              aria-labelledby={showRailTabs ? 'rail-tab-markers' : undefined}
              hidden={activeRailTab !== 'markers'}
            >
              <MarkerChips
                markers={annotatedMarkers}
                onJump={(marker) => audio.seek(marker.timeMs)}
                onRename={renameMarker}
                onRecolor={recolorMarker}
                onNote={setMarkerNotes}
                onRemove={removeMarker}
                onClearAll={clearAllMarkers}
              />
            </div>
          )}

          {showSpeakerChips && (
            <div
              className="editor-rail__panel"
              id="rail-panel-speakers"
              aria-labelledby={showRailTabs ? 'rail-tab-speakers' : undefined}
              hidden={activeRailTab !== 'speakers'}
            >
              <SpeakerChips
                speakers={visibleSpeakers}
                utterances={transcript.utterances ?? []}
                filter={speakerFilter}
                onFilterChange={setSpeakerFilter}
                onRename={speakers.rename}
                onRecolor={speakers.recolor}
                onMerge={speakers.merge}
                onRemove={speakerDeleteUndo.removePending}
                onCreate={speakers.create}
              />
            </div>
          )}

          {showAskPanel && (
            <div
              className="editor-rail__panel"
              id="rail-panel-ask"
              aria-labelledby={showRailTabs ? 'rail-tab-ask' : undefined}
              hidden={activeRailTab !== 'ask'}
            >
              <AskPanel
                recordingId={recording.id}
                onSeek={(ms) => {
                  // Same reasoning as a key point: following a citation is a
                  // request to check it against the transcript, not just to
                  // move the playhead behind whatever is on screen.
                  setContentTab('transcript')
                  audio.seek(ms)
                }}
                onNavigateToRecording={(targetId, ms) =>
                  navigate(`/recordings/${targetId}`, { state: { seekMs: ms } })
                }
              />
            </div>
          )}
        </aside>
      )}
    </div>
  )
}
