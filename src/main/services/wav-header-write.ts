import type { FileHandle } from 'node:fs/promises'

/** FileHandle writes may complete only part of a header buffer. */
export async function writeAllAt(
  handle: Pick<FileHandle, 'write'>,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number
): Promise<void> {
  let written = 0
  while (written < length) {
    const result = await handle.write(buffer, offset + written, length - written, position + written)
    if (result.bytesWritten <= 0) throw new Error('WAV header write made no progress')
    written += result.bytesWritten
  }
}
