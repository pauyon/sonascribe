import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const MEDIA_SUBDIR = 'SonaScribe Recordings'
export const MEDIA_MARKER = '.sonascribe-media-root.json'
export const RECORDING_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Resolve existing ancestors before comparing a target that may not exist yet. */
function canonicalPlannedPath(path: string): string {
  const absolute = resolve(path)
  if (existsSync(absolute)) return realpathSync(absolute)
  const parent = dirname(absolute)
  if (parent === absolute) return absolute
  return join(canonicalPlannedPath(parent), basename(absolute))
}

/** Reject moves into ourselves, including through a symlink or junction. */
export function mediaRootsOverlap(first: string, second: string): boolean {
  const comparable = (path: string): string => {
    const value = canonicalPlannedPath(path)
    return process.platform === 'win32' ? value.toLowerCase() : value
  }
  const a = comparable(first)
  const b = comparable(second)
  return a === b || a.startsWith(b + sep) || b.startsWith(a + sep)
}

/** A clean legacy root can be adopted without moving its recording files. */
export function canAdoptLegacyRoot(root: string, liveIds: ReadonlySet<string>): boolean {
  if (!existsSync(root)) return true
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false
  return readdirSync(root, { withFileTypes: true }).every(
    (entry) => entry.isDirectory() && RECORDING_ID.test(entry.name) && liveIds.has(entry.name)
  )
}

/** Create or verify the marker before a path is treated as app-owned storage. */
export function ensureOwnedMediaRoot(root: string, libraryId: string, adoptExisting = false): string {
  const resolved = resolve(root)
  mkdirSync(resolved, { recursive: true })
  const stat = lstatSync(resolved)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Media root must be a real directory')
  const marker = join(resolved, MEDIA_MARKER)
  if (existsSync(marker)) {
    const markerStat = lstatSync(marker)
    if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new Error('Invalid media ownership marker')
    const parsed: unknown = JSON.parse(readFileSync(marker, 'utf8'))
    if (
      typeof parsed !== 'object' || parsed === null ||
      (parsed as { app?: unknown }).app !== 'sonascribe' ||
      (parsed as { libraryId?: unknown }).libraryId !== libraryId
    ) throw new Error('Media root belongs to another library')
    return resolved
  }
  if (!adoptExisting && readdirSync(resolved).length > 0) {
    throw new Error('Media root has files but no ownership marker')
  }
  writeFileSync(marker, JSON.stringify({ app: 'sonascribe', libraryId, version: 1 }), { flag: 'wx' })
  return resolved
}
