import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'

export interface ModelIntegritySpec {
  sizeBytes: number
  sha256: string
}

export async function verifyModelFile(path: string, spec: ModelIntegritySpec): Promise<boolean> {
  try {
    if ((await stat(path)).size !== spec.sizeBytes) return false
    const handle = await open(path, 'r')
    try {
      const magic = Buffer.alloc(4)
      const { bytesRead } = await handle.read(magic, 0, 4, 0)
      if (bytesRead !== 4 || magic.readUInt32LE(0) !== 0x67676d6c) return false
    } finally {
      await handle.close()
    }
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex') === spec.sha256
  } catch {
    return false
  }
}
