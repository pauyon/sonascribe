import { posix } from 'node:path'

/** Validate tar listings before extraction. Only opted-in, in-archive file links are allowed. */
export function validateArchiveListing(namesOutput, detailsOutput, allowLocalLinks = false) {
  const names = namesOutput.split(/\r?\n/).filter(Boolean).map((name) => name.replaceAll('\\', '/'))
  const nameSet = new Set(names)
  if (names.length !== nameSet.size) throw new Error('Archive contains duplicate paths')
  for (const name of names) {
    if (name.startsWith('/') || name.includes(':') || name.split('/').includes('..') || name.includes('\0')) {
      throw new Error(`Unsafe archive path: ${name}`)
    }
  }

  // tar's verbose listing includes ownership and size before the path. Match
  // the path against the plain listing instead of relying on column widths.
  const longestNames = [...names].sort((a, b) => b.length - a.length)
  const entries = new Map()
  for (const line of detailsOutput.split(/\r?\n/).filter(Boolean)) {
    const arrow = line.lastIndexOf(' -> ')
    const prefix = arrow < 0 ? line : line.slice(0, arrow)
    const name = longestNames.find((candidate) => prefix.endsWith(candidate))
    if (!name || entries.has(name)) throw new Error('Archive listing does not match its paths')
    const kind = line[0]
    if (kind === '-' || kind === 'd') {
      entries.set(name, { kind })
      continue
    }
    if (kind !== 'l' || !allowLocalLinks || arrow < 0) {
      throw new Error('Archive contains a link or special file')
    }
    const target = line.slice(arrow + 4)
    // The pinned Linux whisper.cpp archives use only same-directory library
    // aliases. Keep that narrow rule so extraction cannot escape its temp dir.
    if (!/^[A-Za-z0-9._+-]+$/.test(target) || target === '.' || target === '..') {
      throw new Error(`Unsafe archive link: ${name}`)
    }
    const targetName = posix.join(posix.dirname(name), target)
    if (!nameSet.has(targetName)) throw new Error(`Archive link target is missing: ${name}`)
    entries.set(name, { kind, targetName })
  }
  if (entries.size !== names.length) throw new Error('Archive listing is incomplete')

  for (const [name, entry] of entries) {
    if (entry.kind !== 'l') continue
    const visited = new Set([name])
    let current = entry
    while (current.kind === 'l') {
      if (visited.has(current.targetName)) throw new Error(`Archive link cycle: ${name}`)
      visited.add(current.targetName)
      current = entries.get(current.targetName)
    }
    if (current.kind !== '-') throw new Error(`Archive link is not a file: ${name}`)
  }
}
