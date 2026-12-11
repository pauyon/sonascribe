/**
 * Deterministic *degraded* LibriSpeech fixture: the clean fixture from
 * prepare-speech-fixture.mjs cannot support quality claims about meetings.
 *
 * Two degradations, each independently stated in the manifest:
 *   crosstalk — consecutive clips overlap, so two speakers talk at once at
 *               every clip boundary rather than taking clean turns.
 *   babble    — many further speakers summed at staggered offsets until no
 *               word is intelligible, scaled to a measured SNR.
 *
 * Babble speakers are chapters that contribute no reference text, so they add
 * noise without making the reference ambiguous. Mixing is done on samples
 * here rather than in an ffmpeg filtergraph so the SNR is exact and reported.
 *
 * Example:
 *   node scripts/prepare-hard-fixture.mjs \
 *     --chapter <...>/1320/122617 --chapter <...>/5639/40744 --chapter <...>/7729/102255 \
 *     --babble-chapter <...>/260/123286 --babble-chapter <...>/6930/75918 \
 *     --clips-per-chapter 30 --overlap-ms 600 --snr-db 15 \
 *     --out .smoke-cache/librispeech/hard-speaker-90.wav
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const values = (flag) => process.argv.flatMap((arg, index) => arg === flag ? [process.argv[index + 1]] : [])
const single = (flag, fallback) => values(flag)[0] ?? fallback

const chapters = values('--chapter').map((path) => resolve(path))
const babbleChapters = values('--babble-chapter').map((path) => resolve(path))
const out = values('--out')[0] && resolve(values('--out')[0])
const count = Number(single('--clips-per-chapter', 30))
const overlapMs = Number(single('--overlap-ms', 600))
const snrDb = Number(single('--snr-db', 15))
const babbleVoices = Number(single('--babble-voices', 6))

if (chapters.length < 2 || babbleChapters.length < 1 || !out?.endsWith('.wav') ||
    !Number.isInteger(count) || count < 1 || !Number.isFinite(overlapMs) || overlapMs < 0 ||
    !Number.isFinite(snrDb) || !Number.isInteger(babbleVoices) || babbleVoices < 1) {
  throw new Error('Usage: prepare-hard-fixture --chapter DIR --chapter DIR --babble-chapter DIR --out FILE.wav [--clips-per-chapter 30] [--overlap-ms 600] [--snr-db 15] [--babble-voices 6]')
}

const RATE = 16_000
const ffmpeg = resolve('resources', 'bin', { win32: 'win', darwin: 'mac', linux: 'linux' }[platform()],
  platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')

/** One clip as Float32 samples at 16 kHz mono, decoded by ffmpeg. */
async function decode(path) {
  const { stdout } = await exec(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', path,
    '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'],
    { maxBuffer: 1 << 28, encoding: 'buffer' })
  const pcm = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2))
  const samples = new Float32Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 32768
  return samples
}

async function clipsOf(chapter, withReferences) {
  const entries = await readdir(chapter)
  // Reference speakers must supply the exact count so the fixture stays comparable;
  // babble chapters only supply material, so every clip they have is used.
  const all = entries.filter((name) => name.endsWith('.flac')).sort()
  const files = withReferences ? all.slice(0, count) : all
  if (withReferences && files.length !== count) throw new Error(`${chapter} has only ${files.length} clips`)
  let references = new Map()
  if (withReferences) {
    const transcript = entries.find((name) => name.endsWith('.trans.txt'))
    if (!transcript) throw new Error(`Missing reference transcript in ${chapter}`)
    references = new Map((await readFile(join(chapter, transcript), 'utf8')).trim().split(/\r?\n/).map((line) => {
      const space = line.indexOf(' ')
      return [line.slice(0, space), line.slice(space + 1)]
    }))
  }
  return files.map((file) => {
    const id = file.slice(0, -5)
    if (withReferences && !references.get(id)) throw new Error(`No reference text for ${id}`)
    return { id, chapter: basename(chapter), path: join(chapter, file), reference: references.get(id) ?? null }
  })
}

const rms = (samples) => {
  let total = 0
  for (const sample of samples) total += sample * sample
  return Math.sqrt(total / Math.max(1, samples.length))
}

// Speakers alternate on every clip, matching the clean fixture's ordering rule.
const perChapter = await Promise.all(chapters.map((chapter) => clipsOf(chapter, true)))
const ordered = Array.from({ length: count }, (_, index) => perChapter.map((clips) => clips[index])).flat()

const overlap = Math.round((overlapMs / 1000) * RATE)
const decoded = []
for (const clip of ordered) decoded.push(await decode(clip.path))

// Overlap-add: each clip starts before the previous one ends, so turns collide.
const offsets = []
let cursor = 0
for (const samples of decoded) {
  offsets.push(cursor)
  cursor += Math.max(1, samples.length - overlap)
}
const length = offsets[offsets.length - 1] + decoded[decoded.length - 1].length
const speech = new Float32Array(length)
let overlappedSamples = 0
decoded.forEach((samples, index) => {
  const at = offsets[index]
  if (index > 0) overlappedSamples += Math.min(overlap, samples.length)
  for (let i = 0; i < samples.length; i++) speech[at + i] += samples[i]
})

// Babble: one long stream of non-reference speakers, summed at staggered
// offsets until the individual words are no longer recoverable.
const babbleClips = (await Promise.all(babbleChapters.map((chapter) => clipsOf(chapter, false)))).flat()
const babbleParts = []
for (const clip of babbleClips) babbleParts.push(await decode(clip.path))
const babbleLength = babbleParts.reduce((total, part) => total + part.length, 0)
const babbleSource = new Float32Array(babbleLength)
let babbleCursor = 0
for (const part of babbleParts) {
  babbleSource.set(part, babbleCursor)
  babbleCursor += part.length
}
const babble = new Float32Array(length)
for (let voice = 0; voice < babbleVoices; voice++) {
  const start = Math.floor((voice * babbleLength) / babbleVoices)
  for (let i = 0; i < length; i++) babble[i] += babbleSource[(start + i) % babbleLength]
}

const speechRms = rms(speech)
const babbleRms = rms(babble)
const gain = speechRms / (babbleRms * 10 ** (snrDb / 20))
const mix = new Float32Array(length)
for (let i = 0; i < length; i++) mix[i] = speech[i] + babble[i] * gain

// Scale once if the sum clips, so no sample is silently wrapped.
let peak = 0
for (const sample of mix) peak = Math.max(peak, Math.abs(sample))
const headroom = peak > 0.999 ? 0.999 / peak : 1
const pcm = Buffer.alloc(length * 2)
for (let i = 0; i < length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, mix[i] * headroom)) * 32767), i * 2)

const header = Buffer.alloc(44)
header.write('RIFF', 0)
header.writeUInt32LE(36 + pcm.length, 4)
header.write('WAVEfmt ', 8)
header.writeUInt32LE(16, 16)
header.writeUInt16LE(1, 20)
header.writeUInt16LE(1, 22)
header.writeUInt32LE(RATE, 24)
header.writeUInt32LE(RATE * 2, 28)
header.writeUInt16LE(2, 32)
header.writeUInt16LE(16, 34)
header.write('data', 36)
header.writeUInt32LE(pcm.length, 40)
const wav = Buffer.concat([header, pcm])
await writeFile(out, wav, { flag: 'wx' })

const id = basename(out, '.wav')
const measuredSnr = 20 * Math.log10(speechRms / (babbleRms * gain))
await writeFile(out.slice(0, -4) + '.trans.txt', `${id} ${ordered.map((clip) => clip.reference).join(' ')}\n`, { flag: 'wx' })
await writeFile(out.slice(0, -4) + '.sources.json', JSON.stringify({
  source: 'LibriSpeech test-clean (CC BY 4.0)',
  construction: 'overlap-add crosstalk plus summed multi-speaker babble, mixed on samples',
  durationSeconds: Number((length / RATE).toFixed(3)),
  sha256: createHash('sha256').update(wav).digest('hex'),
  crosstalk: {
    overlapMs,
    clipBoundaries: decoded.length - 1,
    overlappedSeconds: Number((overlappedSamples / RATE).toFixed(2)),
    overlappedFraction: Number((overlappedSamples / length).toFixed(4))
  },
  babble: {
    requestedSnrDb: snrDb,
    measuredSnrDb: Number(measuredSnr.toFixed(2)),
    voices: babbleVoices,
    appliedGain: Number(gain.toFixed(5)),
    chapters: babbleChapters.map((chapter) => basename(chapter)),
    clips: babbleClips.length
  },
  clippingHeadroomGain: Number(headroom.toFixed(5)),
  referenceClips: ordered.map(({ id, chapter }) => ({ id, chapter }))
}, null, 2) + '\n', { flag: 'wx' })

console.log(`Wrote ${out}`)
console.log(`  ${(length / RATE).toFixed(1)} s, ${decoded.length} reference clips from ${chapters.length} speakers`)
console.log(`  crosstalk ${overlapMs} ms on ${decoded.length - 1} boundaries (${(100 * overlappedSamples / length).toFixed(1)}% of the audio)`)
console.log(`  babble ${babbleVoices} voices from ${babbleChapters.length} chapters at ${measuredSnr.toFixed(2)} dB SNR`)
console.log(`  clipping headroom gain ${headroom.toFixed(5)}`)
