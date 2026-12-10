/** One native inference slot shared by transcription and speaker detection. */
let captureActive = false
let occupied = false
const waiters: Array<{ grant: () => void; reject: (error: Error) => void; signal: AbortSignal }> = []

export function isCaptureActive(): boolean { return captureActive }

export function setCaptureActive(active: boolean): void {
  captureActive = active
  wake()
}

function wake(): void {
  if (captureActive || occupied) return
  while (waiters.length > 0) {
    const next = waiters.shift()!
    if (next.signal.aborted) continue
    occupied = true
    next.grant()
    return
  }
}

export function acquireBackgroundSlot(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      const index = waiters.findIndex((entry) => entry.signal === signal)
      if (index >= 0) waiters.splice(index, 1)
      reject(new Error('Aborted'))
    }
    const entry = {
      signal,
      reject,
      grant: () => {
        signal.removeEventListener('abort', onAbort)
        resolve(() => { occupied = false; wake() })
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    waiters.push(entry)
    wake()
  })
}
