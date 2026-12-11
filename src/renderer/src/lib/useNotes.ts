import { useCallback, useState } from 'react'
import type { NotesState } from '@shared/notes'
import { api, useEvent, useQuery } from './api'

/**
 * A recording's saved summary and key points, plus the controls to (re)generate
 * them — the same shape as `useTranscript`/`useSpeakers`: one query for the
 * stored state, live events layered on top so a page opened mid-job sees
 * progress that lives in the main process, not in this component.
 */
export function useNotes(recordingId: string): {
  state: NotesState | null
  loading: boolean
  /** 0..1, or null when queued with no known fraction or nothing is running. */
  progress: number | null
  generating: boolean
  generate: () => Promise<void>
  cancel: () => Promise<void>
  error: string | null
} {
  const { data, loading, refetch } = useQuery('notes:get', { recordingId })
  const [live, setLive] = useState<NotesState | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEvent('notes:updated', (next) => {
    if (next.recordingId !== recordingId) return
    setLive(next)
    // The row is the source of truth once a job settles; refetch keeps this
    // hook honest if anything else wrote in the meantime.
    if (next.status !== 'generating') void refetch()
  })

  useEvent('notes:progress', (p) => {
    if (p.recordingId === recordingId) setProgress(p.fraction)
  })

  const state = live ?? data

  const generate = useCallback(async () => {
    setActionError(null)
    try {
      await api.invoke('notes:generate', { recordingId })
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not start note generation.')
    }
  }, [recordingId])

  const cancel = useCallback(async () => {
    await api.invoke('notes:cancel', { recordingId })
    setProgress(null)
  }, [recordingId])

  return {
    state,
    loading,
    progress,
    generating: state?.status === 'generating',
    generate,
    cancel,
    error: actionError ?? state?.error ?? null
  }
}
