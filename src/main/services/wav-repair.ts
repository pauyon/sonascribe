import { open, stat } from 'node:fs/promises'
import { readWavInfo } from './wav.ts'
import { writeAllAt } from './wav-header-write.ts'

/** Patch the sizes in an interrupted RIFF/RF64 recording without touching its PCM. */
export async function repairWavHeader(path: string): Promise<number> {
  const info = await readWavInfo(path)
  const { size: fileSize } = await stat(path)
  const realDataBytes = Math.max(0, fileSize - info.dataOffset)
  const rf64 = info.container === 'RF64' || fileSize - 8 > 0xffffffff
  if (rf64 && !info.rf64Reserved) {
    throw new Error('WAV needs an RF64 header but has no ds64 reservation; original bytes retained')
  }
  const byteRate = info.sampleRate * info.channels * (info.bitsPerSample / 8)
  const durationMs = byteRate > 0 ? Math.round((realDataBytes / byteRate) * 1000) : 0

  const handle = await open(path, 'r+')
  try {
    const sizes = Buffer.alloc(4)
    if (rf64) {
      const ds64 = Buffer.alloc(28)
      ds64.writeBigUInt64LE(BigInt(fileSize - 8), 0)
      ds64.writeBigUInt64LE(BigInt(realDataBytes), 8)
      ds64.writeBigUInt64LE(BigInt(Math.floor(realDataBytes / (info.channels * info.bitsPerSample / 8))), 16)
      await writeAllAt(handle, ds64, 0, ds64.length, 20)
      await writeAllAt(handle, Buffer.from('ds64'), 0, 4, 12)
      sizes.writeUInt32LE(0xffffffff, 0)
      await writeAllAt(handle, sizes, 0, 4, info.dataOffset - 4)
      await writeAllAt(handle, sizes, 0, 4, 4)
      await writeAllAt(handle, Buffer.from('RF64'), 0, 4, 0)
    } else {
      sizes.writeUInt32LE(fileSize - 8, 0)
      await writeAllAt(handle, sizes, 0, 4, 4)
      sizes.writeUInt32LE(realDataBytes, 0)
      await writeAllAt(handle, sizes, 0, 4, info.dataOffset - 4)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
  return durationMs
}
