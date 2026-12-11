/** Parakeet memory grows with the duration handed to one CLI process. */
export const CHUNK_TARGET_MS = 5 * 60_000
export const CHUNK_THRESHOLD_MS = 10 * 60_000
const MIN_WINDOW_MS = 60_000
const MIN_FINAL_WINDOW_MS = 30_000
const BOUNDARY_SEARCH_MS = 90_000

/** Conservative bound based on about 0.8 GB/minute plus 1.5 GB per worker. */
export function planChunkSizing(freeBytes: number): { targetMs: number; maxMs: number } {
  const budgetGb = Math.max(0, freeBytes / 2 ** 30) * 0.6
  const maxMinutes = Math.max(1, (budgetGb - 1.5) / 0.8)
  const maxMs = Math.round(Math.min(CHUNK_THRESHOLD_MS, maxMinutes * 60_000))
  const targetMs = Math.max(MIN_WINDOW_MS, Math.min(CHUNK_TARGET_MS, maxMs - BOUNDARY_SEARCH_MS))
  return { targetMs, maxMs }
}

/** Balanced, ordered windows with silence cuts constrained by the memory cap. */
export function planBoundaries(
  durationMs: number,
  silences: Array<{ startMs: number; endMs: number }>,
  targetMs = CHUNK_TARGET_MS,
  maxMs = CHUNK_THRESHOLD_MS
): number[] {
  const boundaries: number[] = []
  const count = Math.ceil(durationMs / targetMs)
  if (count <= 1) return boundaries

  for (let index = 1; index < count; index++) {
    const at = Math.round((durationMs * index) / count)
    const previous = boundaries[boundaries.length - 1] ?? 0
    const remaining = count - index
    const lower = Math.max(previous + MIN_FINAL_WINDOW_MS, durationMs - remaining * maxMs)
    const upper = Math.min(previous + maxMs, durationMs - remaining * MIN_FINAL_WINDOW_MS)
    const fallback = Math.min(upper, Math.max(lower, at))
    let best: number | null = null
    let bestDistance = BOUNDARY_SEARCH_MS

    for (const silence of silences) {
      const middle = (silence.startMs + silence.endMs) / 2
      const distance = Math.abs(middle - at)
      if (distance < bestDistance && middle >= lower && middle <= upper) {
        bestDistance = distance
        best = middle
      }
    }
    boundaries.push(Math.round(best ?? fallback))
  }
  return boundaries
}
