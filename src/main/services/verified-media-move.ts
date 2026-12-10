import { createReadStream, existsSync } from 'node:fs'
import { cp, lstat, readdir, rename, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'

export class MediaMoveError extends Error {}

/** Move one recording directory, verifying every byte before deleting the source. */
export async function moveVerifiedMediaDir(
  from: string,
  to: string,
  renameFile: typeof rename = rename
): Promise<void> {
  const before = await fingerprintDirectory(from)
  if (existsSync(to)) {
    if (!sameFiles(before, await fingerprintDirectory(to))) {
      throw new MediaMoveError(`Destination already contains different files: ${to}`)
    }
    await rm(from, { recursive: true })
    return
  }
  try {
    await renameFile(from, to)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err
    await cp(from, to, { recursive: true })
    if (!sameFiles(before, await fingerprintDirectory(to))) {
      throw new MediaMoveError(`Copied media did not verify: ${to}`)
    }
    await rm(from, { recursive: true })
    return
  }
  if (!sameFiles(before, await fingerprintDirectory(to))) {
    throw new MediaMoveError(`Moved media did not verify: ${to}`)
  }
}

async function fingerprintDirectory(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  async function walk(dir: string): Promise<void> {
    const stat = await lstat(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new MediaMoveError(`Linked media directory: ${dir}`)
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(path)
      } else if (entry.isFile()) {
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
        result.set(relative(root, path), hash.digest('hex'))
      } else {
        throw new MediaMoveError(`Unexpected media entry: ${path}`)
      }
    }
  }
  await walk(root)
  return result
}

function sameFiles(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([path, digest]) => b.get(path) === digest)
}
