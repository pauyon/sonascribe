/** A read failure is unknown audio, never evidence of silence. */
export async function assessAudioPeak(
  readPeak: () => Promise<number>,
  silenceThreshold: number
): Promise<'audible' | 'silent' | 'unknown'> {
  try {
    const peak = await readPeak()
    if (!Number.isFinite(peak) || peak < 0) return 'unknown'
    return peak < silenceThreshold ? 'silent' : 'audible'
  } catch {
    return 'unknown'
  }
}
