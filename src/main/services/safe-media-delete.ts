import { lstat, readFile, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const OWNED_FILE = /^recording\.wav(?:\.\d+\.peaks\.json)?$/

/** Remove only recognized files in one recording directory; leave unknown data in place. */
export async function removeKnownRecordingMedia(root: string, recordingId: string, libraryId: string): Promise<void> {
  if (!UUID.test(recordingId)) throw new Error('Invalid recording ID for media deletion')
  const resolvedRoot = resolve(root)
  const rootStat = await lstat(resolvedRoot)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Refusing to delete media through a linked root')
  }
  const marker = join(resolvedRoot, '.sonascribe-media-root.json')
  const markerStat = await lstat(marker).catch(() => null)
  if (!markerStat?.isFile() || markerStat.isSymbolicLink()) {
    throw new Error('Media ownership marker is missing')
  }
  let ownership: unknown
  try {
    ownership = JSON.parse(await readFile(marker, 'utf8'))
  } catch {
    throw new Error('Media ownership marker is invalid')
  }
  if (typeof ownership !== 'object' || ownership === null ||
      (ownership as { libraryId?: unknown }).libraryId !== libraryId ||
      (ownership as { app?: unknown }).app !== 'sonascribe') {
    throw new Error('Media root belongs to another library')
  }

  const dir = join(resolvedRoot, recordingId)
  const dirStat = await lstat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null
    throw err
  })
  if (!dirStat) return
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Refusing to delete media through a linked recording directory')
  }
  const canonicalRoot = await realpath(resolvedRoot)
  if (await realpath(dir) !== join(canonicalRoot, recordingId)) {
    throw new Error('Recording directory escaped the media root')
  }

  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !OWNED_FILE.test(entry.name)) continue
    await unlink(join(dir, entry.name))
  }
  // rmdir succeeds only if no unrecognized files or nested directories remain.
  try {
    await rmdir(dir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw err
  }
}
