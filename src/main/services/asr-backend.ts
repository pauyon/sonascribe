import { accessSync, constants } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Explicit CUDA candidate for local performance trials; the release CPU CLI stays available. */
const cudaDir = process.env.SONASCRIBE_EXPERIMENTAL_CUDA_DIR
let cudaDisabled = false

export function cudaCandidate(name: 'whisper-cli' | 'parakeet-cli'): string | null {
  if (cudaDisabled || process.platform !== 'win32' || !cudaDir || !isAbsolute(cudaDir)) return null
  const exe = join(cudaDir, `${name}.exe`)
  try {
    accessSync(exe, constants.F_OK)
    return exe
  } catch {
    return null
  }
}

/** whisper.cpp reports the backend it actually initialized, even if a CUDA build falls back. */
export function cudaWasUsed(output: string): boolean {
  return /using CUDA\d* backend|loaded CUDA backend|whisper_backend_init_gpu: device \d+: CUDA/i.test(output)
}

export function disableCudaCandidate(name: string, reason: unknown): void {
  cudaDisabled = true
  // Native stderr can include transcript text and local paths; log only the failure class.
  const message = reason instanceof Error
    ? (reason.message === 'CUDA backend was not initialized' ? reason.message : reason.name)
    : 'unknown error'
  console.warn(`[asr] ${name} CUDA candidate failed; retrying with CPU: ${message}`)
}
