import { createWriteStream } from 'node:fs'
import { open } from 'node:fs/promises'
import type { Writable } from 'node:stream'
import { writeAllAt } from './wav-header-write.ts'


/**
 * Streams 16-bit PCM to a WAV file as it arrives.
 *
 * The format is whatever the caller captured — recordings are kept at the
 * hardware's own rate, and the 16 kHz mono copy the ML sidecars need is derived
 * from them later. Hard-coding 16 kHz here would silently cap every recording
 * at telephone bandwidth.
 *
 * A RIFF header declares the payload size up front, which is unknowable while
 * still recording. The usual fix is used here: write a header with placeholder
 * sizes, append samples as they stream in, then patch the two length fields on
 * close. That keeps memory flat regardless of recording length — an hour of
 * 16 kHz mono is ~115 MB that never needs to be held at once.
 */

// Keep a 28-byte JUNK reservation in every new WAV. On a long take it becomes
// RF64's ds64 chunk in place, without moving gigabytes of already-written PCM.
const HEADER_BYTES = 80
const BITS_PER_SAMPLE = 16
const MAX_STREAM_BUFFER = 256 * 1024
export const MAX_RIFF_DATA_BYTES = 0xffffffff - (HEADER_BYTES - 8)

function buildHeader(dataBytes: number, sampleRate: number, channels: number, rf64: boolean): Buffer {
  const header = Buffer.alloc(HEADER_BYTES)
  const byteRate = sampleRate * channels * (BITS_PER_SAMPLE / 8)
  const blockAlign = channels * (BITS_PER_SAMPLE / 8)

  header.write(rf64 ? 'RF64' : 'RIFF', 0, 'ascii')
  header.writeUInt32LE(rf64 ? 0xffffffff : HEADER_BYTES - 8 + dataBytes, 4)
  header.write('WAVE', 8, 'ascii')

  header.write(rf64 ? 'ds64' : 'JUNK', 12, 'ascii')
  header.writeUInt32LE(28, 16)
  if (rf64) {
    header.writeBigUInt64LE(BigInt(HEADER_BYTES - 8 + dataBytes), 20)
    header.writeBigUInt64LE(BigInt(dataBytes), 28)
    header.writeBigUInt64LE(BigInt(dataBytes / blockAlign), 36)
    header.writeUInt32LE(0, 44)
  }

  header.write('fmt ', 48, 'ascii')
  header.writeUInt32LE(16, 52) // PCM fmt chunk length
  header.writeUInt16LE(1, 56) // format 1 = uncompressed PCM
  header.writeUInt16LE(channels, 58)
  header.writeUInt32LE(sampleRate, 60)
  header.writeUInt32LE(byteRate, 64)
  header.writeUInt16LE(blockAlign, 68)
  header.writeUInt16LE(BITS_PER_SAMPLE, 70)

  header.write('data', 72, 'ascii')
  header.writeUInt32LE(rf64 ? 0xffffffff : dataBytes, 76)

  return header
}

export class WavWriter {
  readonly path: string
  readonly sampleRate: number
  readonly channels: number
  private stream: Writable
  private dataBytes = 0
  private closed = false
  private failure: Error | null = null
  private closePromise: Promise<{ durationMs: number; bytes: number }> | null = null
  private readonly maxDataBytes: number
  private readonly rf64Threshold: number

  constructor(
    path: string,
    sampleRate: number,
    channels = 1,
    onFailure?: (error: Error) => void,
    streamFactory: (path: string) => Writable = createWriteStream,
    maxDataBytes = Number.MAX_SAFE_INTEGER - HEADER_BYTES,
    rf64Threshold = MAX_RIFF_DATA_BYTES
  ) {
    this.path = path
    this.sampleRate = sampleRate
    this.channels = channels
    this.maxDataBytes = maxDataBytes
    this.rf64Threshold = rf64Threshold
    this.stream = streamFactory(path)
    // The permanent listener is essential: ENOSPC/EIO otherwise becomes an
    // uncaught exception in Electron's main process.
    this.stream.on('error', (error: Error) => {
      this.failure = error
      onFailure?.(error)
    })
    this.stream.on('close', () => {
      if (!this.closed && !this.failure) {
        const error = new Error('Recording stream closed before finalization')
        this.failure = error
        onFailure?.(error)
      }
    })
    // Placeholder sizes; patched in close().
    this.stream.write(buildHeader(0, sampleRate, channels, false))
  }

  /** Appends one block of little-endian 16-bit samples. */
  async write(samples: Buffer): Promise<void> {
    if (this.closed) throw new Error('Cannot write to a closed WavWriter')
    if (this.failure) throw this.failure
    if (samples.byteLength % (this.channels * (BITS_PER_SAMPLE / 8)) !== 0) {
      throw new Error('PCM block is not aligned to a complete audio frame')
    }
    if (this.dataBytes + samples.byteLength > this.maxDataBytes) {
      throw new Error('WAV size limit reached; recording stopped with existing audio preserved')
    }
    if (this.stream.writableLength + samples.byteLength > MAX_STREAM_BUFFER) {
      throw new Error('Recording write buffer limit exceeded')
    }
    await new Promise<void>((resolve, reject) => {
      let callbackDone = false
      let drained = true
      let settled = false
      const timer = setTimeout(() => {
        const error = new Error('Recording write timed out')
        fail(error)
        this.stream.destroy(error)
      }, 10_000)
      const cleanup = (): void => {
        clearTimeout(timer)
        this.stream.off('error', fail)
        this.stream.off('drain', onDrain)
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
      const complete = (): void => {
        if (settled || !callbackDone || !drained) return
        settled = true
        cleanup()
        resolve()
      }
      const onDrain = (): void => {
        drained = true
        complete()
      }
      this.stream.on('error', fail)
      try {
        drained = this.stream.write(samples, (error?: Error | null) => {
          if (error) return fail(error)
          callbackDone = true
          complete()
        })
        if (!drained) this.stream.on('drain', onDrain)
        complete()
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)))
      }
    })
    this.dataBytes += samples.byteLength
  }

  get durationMs(): number {
    const byteRate = this.sampleRate * this.channels * (BITS_PER_SAMPLE / 8)
    return Math.round((this.dataBytes / byteRate) * 1000)
  }

  get bytesWritten(): number {
    return this.dataBytes
  }

  /** Flushes, then rewrites the two length fields now that the total is known. */
  async close(): Promise<{ durationMs: number; bytes: number }> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    this.closePromise = this.finish()
    return this.closePromise
  }

  /** Release a failed stream before attempting to repair bytes already on disk. */
  async abort(): Promise<void> {
    if (this.stream.closed) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000)
      this.stream.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      this.stream.destroy()
    })
  }

  private async finish(): Promise<{ durationMs: number; bytes: number }> {
    if (this.failure) throw this.failure
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error('Recording finalization timed out')
        this.stream.destroy(error)
        onError(error)
      }, 10_000)
      const onError = (error: Error): void => {
        cleanup()
        reject(error)
      }
      const onFinish = (): void => {
        cleanup()
        resolve()
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        this.stream.off('error', onError)
        this.stream.off('finish', onFinish)
      }
      this.stream.on('error', onError)
      this.stream.on('finish', onFinish)
      try {
        this.stream.end()
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)))
      }
    })
    const rf64 = this.dataBytes > this.rf64Threshold || this.dataBytes > MAX_RIFF_DATA_BYTES
    const handle = await open(this.path, 'r+')
    try {
      const header = buildHeader(this.dataBytes, this.sampleRate, this.channels, rf64)
      if (rf64) {
        // Publish the RF64 tag last. Until then crash repair can still treat
        // this as a RIFF file with a reserved ds64 slot and recover its size.
        await writeAllAt(handle, header, 20, 28, 20)
        await writeAllAt(handle, header, 12, 4, 12)
        await writeAllAt(handle, header, 76, 4, 76)
        await writeAllAt(handle, header, 4, 4, 4)
        await writeAllAt(handle, header, 0, 4, 0)
      } else {
        await writeAllAt(handle, header, 76, 4, 76)
        await writeAllAt(handle, header, 4, 4, 4)
      }
      // One durability barrier at stop, not one per block. An unexpected
      // shutdown during capture still relies on startup header repair.
      await handle.sync()
    } finally {
      await handle.close()
    }
    return { durationMs: this.durationMs, bytes: this.dataBytes }
  }
}
