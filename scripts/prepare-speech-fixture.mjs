/** Deterministic multi-speaker LibriSpeech fixture for ASR window and throughput checks. */
import { execFile } from 'node:child_process'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const values = (flag) => process.argv.flatMap((arg, index) => arg === flag ? [process.argv[index + 1]] : [])
const chapters = values('--chapter').map((path) => resolve(path))
const out = values('--out')[0] && resolve(values('--out')[0])
const count = Number(values('--clips-per-chapter')[0] ?? 21)
if (chapters.length < 2 || !out?.endsWith('.wav') || !Number.isInteger(count) || count < 1) {
  throw new Error('Usage: prepare-speech-fixture --chapter LIBRISPEECH_CHAPTER --chapter LIBRISPEECH_CHAPTER --out FILE.wav [--clips-per-chapter 21]')
}

const selected = []
for (const chapter of chapters) {
  const prefix = basename(chapter)
  const files = (await readdir(chapter)).filter((name) => name.endsWith('.flac')).sort().slice(0, count)
  if (files.length !== count) throw new Error(`${chapter} has only ${files.length} clips`)
  const transcriptFile = (await readdir(chapter)).find((name) => name.endsWith('.trans.txt'))
  if (!transcriptFile) throw new Error(`Missing reference transcript in ${chapter}`)
  const references = new Map((await readFile(join(chapter, transcriptFile), 'utf8')).trim().split(/\r?\n/).map((line) => {
    const space = line.indexOf(' ')
    return [line.slice(0, space), line.slice(space + 1)]
  }))
  selected.push(files.map((file) => {
    const id = file.slice(0, -5)
    const reference = references.get(id)
    if (!reference) throw new Error(`No reference text for ${id}`)
    return { id, chapter: prefix, path: join(chapter, file), reference }
  }))
}

// Switch speakers on every clip. All chosen clips and the order are recorded beside the WAV.
const ordered = Array.from({ length: count }, (_, index) => selected.map((chapter) => chapter[index])).flat()
const playlist = out + '.ffconcat'
const wavReference = out.slice(0, -4) + '.trans.txt'
const manifest = out.slice(0, -4) + '.sources.json'
const id = basename(out, '.wav')
const ffmpeg = resolve('resources', 'bin', { win32: 'win', darwin: 'mac', linux: 'linux' }[platform()], platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
const escapedPath = (path) => resolve(path).replaceAll('\\', '/').replaceAll("'", "'\\''")
await writeFile(playlist, ordered.map((clip) => `file '${escapedPath(clip.path)}'`).join('\n') + '\n', { flag: 'wx' })
try {
  await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', playlist,
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-n', out], { maxBuffer: 10_000_000 })
  await writeFile(wavReference, `${id} ${ordered.map((clip) => clip.reference).join(' ')}\n`, { flag: 'wx' })
  await writeFile(manifest, JSON.stringify({ source: 'LibriSpeech test-clean (CC BY 4.0)', clips: ordered.map(({ id, chapter }) => ({ id, chapter })) }, null, 2) + '\n', { flag: 'wx' })
  console.log(`Wrote ${out} with ${ordered.length} clips from ${chapters.length} speakers`)
} finally {
  await rm(playlist, { force: true })
}
