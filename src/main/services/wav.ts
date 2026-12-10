import { open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'

async function readAt(handle: FileHandle, buffer: Buffer, length: number, position: number): Promise<number> {
  let bytesRead = 0
  while (bytesRead < length) {
    const result = await handle.read(buffer, bytesRead, length - bytesRead, position + bytesRead)
    if (result.bytesRead === 0) break
    bytesRead += result.bytesRead
  }
  return bytesRead
}

/**
 * Minimal RIFF/WAVE header reader.
 *
 * Duration is computed from the header rather than shelling out to ffprobe:
 * for uncompressed PCM it is exact (data bytes / byte rate), which drops an
 * entire second binary from the bundle, the signing surface and the fetch
 * script.
 */

export interface WavInfo {
  container: 'RIFF' | 'RF64'
  /** True for new recordings whose 28-byte JUNK chunk can become ds64. */
  rf64Reserved: boolean
  sampleRate: number
  channels: number
  bitsPerSample: number
  dataBytes: number
  durationMs: number
  /** Byte offset of the first audio sample, for callers that stream the PCM. */
  dataOffset: number
}

export class InvalidWavError extends Error {
  constructor(message: string) {
    super(`Invalid WAV: ${message}`)
    this.name = 'InvalidWavError'
  }
}

/**
 * Reads the fmt and data chunk headers.
 *
 * Chunks are walked rather than assumed at fixed offsets — ffmpeg emits a LIST
 * metadata chunk before `data`, so the naive "data starts at byte 36" shortcut
 * yields a wrong duration.
 */
export async function readWavInfo(path: string): Promise<WavInfo> {
  const handle = await open(path, 'r')
  try {
    const header = Buffer.alloc(12)
    const bytesRead = await readAt(handle, header, 12, 0)
    if (bytesRead < 12) throw new InvalidWavError('file shorter than RIFF header')
    const container = header.toString('ascii', 0, 4)
    if (container !== 'RIFF' && container !== 'RF64') throw new InvalidWavError('missing RIFF/RF64 tag')
    if (header.toString('ascii', 8, 12) !== 'WAVE') throw new InvalidWavError('not a WAVE file')

    let offset = 12
    let sampleRate = 0
    let channels = 0
    let bitsPerSample = 0
    let dataBytes = 0
    let dataOffset = 0
    let rf64Reserved = false
    let ds64DataBytes: bigint | null = null

    const chunkHeader = Buffer.alloc(8)
    for (;;) {
      if (await readAt(handle, chunkHeader, 8, offset) < 8) break

      const id = chunkHeader.toString('ascii', 0, 4)
      const size = chunkHeader.readUInt32LE(4)
      const body = offset + 8

      if (id === 'JUNK' && offset === 12 && size === 28) {
        rf64Reserved = true
      } else if (id === 'ds64') {
        if (size < 28) throw new InvalidWavError('truncated ds64 chunk')
        const ds64 = Buffer.alloc(28)
        if (await readAt(handle, ds64, 28, body) !== 28) {
          throw new InvalidWavError('truncated ds64 body')
        }
        ds64DataBytes = ds64.readBigUInt64LE(8)
        rf64Reserved = offset === 12 && size === 28
      } else if (id === 'fmt ') {
        const fmt = Buffer.alloc(Math.min(size, 16))
        if (fmt.length < 16 || await readAt(handle, fmt, 16, body) !== 16) {
          throw new InvalidWavError('truncated fmt chunk')
        }
        channels = fmt.readUInt16LE(2)
        sampleRate = fmt.readUInt32LE(4)
        bitsPerSample = fmt.readUInt16LE(14)
      } else if (id === 'data') {
        const declared = container === 'RF64' && size === 0xffffffff
          ? ds64DataBytes
          : BigInt(size)
        if (declared === null || declared > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new InvalidWavError('invalid RF64 data size')
        }
        dataBytes = Number(declared)
        dataOffset = body
        // Everything needed is known; the audio body itself is never read.
        break
      }

      // Chunks are word-aligned: an odd size is followed by a pad byte.
      offset = body + size + (size % 2)
    }

    if (!sampleRate || !channels || !bitsPerSample) {
      throw new InvalidWavError('missing or incomplete fmt chunk')
    }
    if (!dataOffset) throw new InvalidWavError('missing data chunk')
    if (container === 'RF64' && ds64DataBytes === null) {
      throw new InvalidWavError('missing ds64 chunk')
    }

    const byteRate = sampleRate * channels * (bitsPerSample / 8)
    const durationMs = byteRate > 0 ? Math.round((dataBytes / byteRate) * 1000) : 0

    return { container, rf64Reserved, sampleRate, channels, bitsPerSample, dataBytes, durationMs, dataOffset }
  } finally {
    await handle.close()
  }
}
