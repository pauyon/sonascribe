import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assessAudioPeak } from '../../src/main/services/audio-validation.ts'
import { removeKnownRecordingMedia } from '../../src/main/services/safe-media-delete.ts'
import { canAdoptLegacyRoot, ensureOwnedMediaRoot, mediaRootsOverlap, MEDIA_SUBDIR } from '../../src/main/services/media-ownership.ts'
import { moveVerifiedMediaDir } from '../../src/main/services/verified-media-move.ts'

const ID = 'e447a847-5e52-4df5-aaf2-2a916d4d5399'
const LIBRARY_ID = 'library-test-1'

test('peak validation distinguishes silence, quiet speech, speech, and read errors', async () => {
  assert.equal(await assessAudioPeak(async () => 0, 0.001), 'silent')
  assert.equal(await assessAudioPeak(async () => 0.0011, 0.001), 'audible')
  assert.equal(await assessAudioPeak(async () => 0.4, 0.001), 'audible')
  assert.equal(await assessAudioPeak(async () => { throw new Error('read failed') }, 0.001), 'unknown')
  assert.equal(await assessAudioPeak(async () => NaN, 0.001), 'unknown')
})

test('explicit media deletion preserves unrecognized and nested files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-safety-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  ensureOwnedMediaRoot(root, LIBRARY_ID)
  const dir = join(root, ID)
  await mkdir(join(dir, 'user-folder'), { recursive: true })
  await writeFile(join(dir, 'recording.wav'), 'audio')
  await writeFile(join(dir, 'recording.wav.2000.peaks.json'), '{}')
  await writeFile(join(dir, 'notes.txt'), 'keep me')
  await writeFile(join(dir, 'user-folder', 'nested.txt'), 'also keep')
  await writeFile(join(root, 'unrelated.txt'), 'outside')

  await removeKnownRecordingMedia(root, ID, LIBRARY_ID)
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'keep me')
  assert.equal(await readFile(join(dir, 'user-folder', 'nested.txt'), 'utf8'), 'also keep')
  assert.equal(await readFile(join(root, 'unrelated.txt'), 'utf8'), 'outside')
  await assert.rejects(readFile(join(dir, 'recording.wav')))
  await assert.rejects(readFile(join(dir, 'recording.wav.2000.peaks.json')))
})

test('media deletion rejects invalid IDs and linked directories', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-safety-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  const outside = await mkdtemp(join(tmpdir(), 'sonascribe-outside-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(outside, { recursive: true, force: true }) })
  await writeFile(join(outside, 'recording.wav'), 'precious')
  await assert.rejects(removeKnownRecordingMedia(root, '../outside', LIBRARY_ID), /Invalid recording ID/)
  await assert.rejects(removeKnownRecordingMedia(root, ID, LIBRARY_ID), /ownership marker is missing/)
  ensureOwnedMediaRoot(root, LIBRARY_ID)
  try {
    await symlink(outside, join(root, ID), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('directory links require privileges on this host')
    throw err
  }
  await assert.rejects(removeKnownRecordingMedia(root, ID, LIBRARY_ID), /linked recording directory/)
  assert.equal(await readFile(join(outside, 'recording.wav'), 'utf8'), 'precious')
})

test('a chosen container remains untouched outside the owned subroot', async (t) => {
  const container = await mkdtemp(join(tmpdir(), 'sonascribe-container-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(container, { recursive: true, force: true }) })
  await writeFile(join(container, 'family.wav'), 'keep')
  const root = ensureOwnedMediaRoot(join(container, MEDIA_SUBDIR), LIBRARY_ID)
  await mkdir(join(root, ID))
  await writeFile(join(root, ID, 'recording.wav'), 'app data')
  await removeKnownRecordingMedia(root, ID, LIBRARY_ID)
  assert.equal(await readFile(join(container, 'family.wav'), 'utf8'), 'keep')
  assert.throws(() => ensureOwnedMediaRoot(container, LIBRARY_ID), /no ownership marker/)
})

test('clean legacy root adopts in place; shared roots and unknown IDs do not', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-legacy-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  await mkdir(join(root, ID))
  assert.equal(canAdoptLegacyRoot(root, new Set([ID])), true)
  assert.equal(canAdoptLegacyRoot(root, new Set()), false)
  ensureOwnedMediaRoot(root, LIBRARY_ID, true)
  assert.equal(ensureOwnedMediaRoot(root, LIBRARY_ID), root)
  assert.throws(() => ensureOwnedMediaRoot(root, 'another-library'), /another library/)
  await writeFile(join(root, 'unrelated.txt'), 'keep')
  assert.equal(canAdoptLegacyRoot(root, new Set([ID])), false)
})

test('relocation rejects a target nested through a linked ancestor', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-linked-root-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  const current = join(root, 'current')
  await mkdir(current)
  assert.equal(mediaRootsOverlap(current, join(root, 'other', MEDIA_SUBDIR)), false)
  assert.equal(mediaRootsOverlap(current, join(current, 'nested')), true)
  try {
    await symlink(current, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('directory links require privileges on this host')
    throw err
  }
  assert.equal(mediaRootsOverlap(current, join(root, 'alias', 'nested')), true)
})

test('cross-volume fallback verifies copied bytes before removing the source', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-move-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  const from = join(root, 'old', ID)
  const to = join(root, 'new', ID)
  await mkdir(from, { recursive: true })
  await mkdir(join(root, 'new'))
  await writeFile(join(from, 'recording.wav'), 'known bytes')
  const crossVolume = async () => { const err = new Error('cross volume'); err.code = 'EXDEV'; throw err }
  await moveVerifiedMediaDir(from, to, crossVolume)
  assert.equal(await readFile(join(to, 'recording.wav'), 'utf8'), 'known bytes')
  await assert.rejects(readFile(join(from, 'recording.wav')))
})

test('interrupted relocation with different destination preserves both copies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-move-'))
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }) })
  const from = join(root, 'old', ID)
  const to = join(root, 'new', ID)
  await mkdir(from, { recursive: true })
  await mkdir(to, { recursive: true })
  await writeFile(join(from, 'recording.wav'), 'original')
  await writeFile(join(to, 'recording.wav'), 'partial')
  await assert.rejects(moveVerifiedMediaDir(from, to), /different files/)
  assert.equal(await readFile(join(from, 'recording.wav'), 'utf8'), 'original')
  assert.equal(await readFile(join(to, 'recording.wav'), 'utf8'), 'partial')
})
