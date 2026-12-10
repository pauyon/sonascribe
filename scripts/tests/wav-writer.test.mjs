import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { WavWriter } from '../../src/main/services/wav-writer.ts'
import { readWavInfo } from '../../src/main/services/wav.ts'
import { repairWavHeader } from '../../src/main/services/wav-repair.ts'
import { writeAllAt } from '../../src/main/services/wav-header-write.ts'

test('header writes retry short writes and reject zero progress', async () => {
  const output = Buffer.alloc(8)
  const handle = { async write(buffer, offset, length, position) {
    const bytesWritten = Math.min(length, 2)
    buffer.copy(output, position, offset, offset + bytesWritten)
    return { bytesWritten, buffer }
  } }
  await writeAllAt(handle, Buffer.from([1, 2, 3, 4]), 0, 4, 3)
  assert.deepEqual([...output], [0, 0, 0, 1, 2, 3, 4, 0])
  await assert.rejects(writeAllAt({ async write() { return { bytesWritten: 0 } } }, Buffer.alloc(1), 0, 1, 0),
    /no progress/)
})

test('WAV reader rejects a truncated fmt body', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-short-fmt-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'short.wav')
  const header = Buffer.alloc(24)
  header.write('RIFF', 0)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  await writeFile(path, header)
  await assert.rejects(readWavInfo(path), /truncated fmt chunk/)
})

test('writer patches a complete WAV after all PCM writes finish', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-writer-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'recording.wav')
  const writer = new WavWriter(path, 48000)
  await writer.write(Buffer.alloc(96000))
  assert.deepEqual(await writer.close(), { durationMs: 1000, bytes: 96000 })
  assert.deepEqual(await writer.close(), { durationMs: 1000, bytes: 96000 })
  const wav = await readFile(path)
  assert.equal(wav.readUInt32LE(4), wav.length - 8)
  assert.equal(wav.toString('ascii', 12, 16), 'JUNK')
  assert.equal(wav.readUInt32LE(76), 96000)
  assert.equal((await readWavInfo(path)).durationMs, 1000)
})

test('writer waits for slow stream drain before acknowledging a block', async () => {
  const slow = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) { setTimeout(callback, 20) }
  })
  const writer = new WavWriter('unused.wav', 48000, 1, undefined, () => slow)
  const started = Date.now()
  await writer.write(Buffer.alloc(8192))
  assert.ok(Date.now() - started >= 30)
  await writer.abort()
})

test('injected disk error is handled and rejects writes without crashing', async () => {
  const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  const broken = new Writable({
    write(_chunk, _encoding, callback) { setImmediate(() => callback(failure)) }
  })
  const reported = []
  const writer = new WavWriter('unused.wav', 48000, 1, (error) => reported.push(error), () => broken)
  await assert.rejects(writer.write(Buffer.alloc(8192)), /disk full/)
  assert.equal(reported[0]?.code, 'ENOSPC')
  await assert.rejects(writer.close(), /disk full/)
  await writer.abort()
})

test('RIFF limit rejects the next block while retaining a valid partial WAV', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-riff-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'recording.wav')
  const writer = new WavWriter(path, 48000, 1, undefined, undefined, 8)
  await writer.write(Buffer.alloc(8))
  await assert.rejects(writer.write(Buffer.alloc(2)), /WAV size limit/)
  assert.equal((await writer.close()).bytes, 8)
  const bytes = await readFile(path)
  assert.equal(bytes.readUInt32LE(76), 8)
})

test('RF64 conversion preserves all samples with a reduced threshold', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-rf64-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'recording.wav')
  const writer = new WavWriter(path, 8000, 1, undefined, undefined, undefined, 8)
  await writer.write(Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]))
  await writer.write(Buffer.from([5, 0, 6, 0]))
  assert.equal((await writer.close()).bytes, 12)
  const wav = await readFile(path)
  assert.equal(wav.toString('ascii', 0, 4), 'RF64')
  assert.equal(wav.toString('ascii', 12, 16), 'ds64')
  assert.equal(wav.readBigUInt64LE(28), 12n)
  assert.equal(wav.readBigUInt64LE(36), 6n)
  assert.equal(wav.readUInt32LE(76), 0xffffffff)
  assert.deepEqual([...wav.subarray(80)], [1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0])
  const info = await readWavInfo(path)
  assert.equal(info.container, 'RF64')
  assert.equal(info.dataBytes, 12)
  assert.equal(info.dataOffset, 80)
})

test('repair restores an interrupted RIFF take and an incomplete RF64 header', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sonascribe-rf64-repair-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'recording.wav')
  const writer = new WavWriter(path, 8000)
  await writer.write(Buffer.alloc(16000, 1))
  await writer.abort() // simulates a process disappearing before close()
  assert.equal((await readWavInfo(path)).dataBytes, 0)
  assert.equal(await repairWavHeader(path), 1000)
  assert.equal((await readWavInfo(path)).dataBytes, 16000)

  const second = join(root, 'rf64.wav')
  const rf64Writer = new WavWriter(second, 8000, 1, undefined, undefined, undefined, 8)
  await rf64Writer.write(Buffer.alloc(16000, 2))
  await rf64Writer.close()
  const file = await open(second, 'r+')
  try {
    await file.write(Buffer.alloc(8), 0, 8, 28) // simulate interrupted ds64 update
  } finally {
    await file.close()
  }
  assert.equal((await readWavInfo(second)).dataBytes, 0)
  assert.equal(await repairWavHeader(second), 1000)
  assert.equal((await readWavInfo(second)).dataBytes, 16000)
})
