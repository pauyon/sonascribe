import test from 'node:test'
import assert from 'node:assert/strict'
import { planBoundaries, planChunkSizing } from '../../src/main/services/audio-chunk-plan.ts'

const GB = 2 ** 30

test('low free memory shortens the maximum Parakeet input', () => {
  const low = planChunkSizing(5 * GB)
  const high = planChunkSizing(24 * GB)
  assert.ok(low.maxMs < 3 * 60_000)
  assert.ok(low.targetMs <= low.maxMs)
  assert.deepEqual(high, { targetMs: 5 * 60_000, maxMs: 10 * 60_000 })
})

test('uninterrupted speech is split into balanced ordered windows', () => {
  const duration = 12 * 60_000 + 20_000
  const maxMs = 3 * 60_000
  const edges = [0, ...planBoundaries(duration, [], 2 * 60_000, maxMs), duration]
  assert.ok(edges.length > 2)
  for (let i = 1; i < edges.length; i++) {
    assert.ok(edges[i] > edges[i - 1])
    assert.ok(edges[i] - edges[i - 1] <= maxMs)
  }
})

test('silence cuts stay inside memory and final-window bounds', () => {
  const duration = 8 * 60_000
  const silences = [
    { startMs: 110_000, endMs: 112_000 },
    { startMs: 176_000, endMs: 178_000 },
    { startMs: 249_000, endMs: 251_000 },
    { startMs: 359_000, endMs: 361_000 }
  ]
  const edges = [0, ...planBoundaries(duration, silences, 2 * 60_000, 150_000), duration]
  assert.equal(edges[1], 111_000)
  for (let i = 1; i < edges.length; i++) {
    assert.ok(edges[i] > edges[i - 1])
    assert.ok(edges[i] - edges[i - 1] <= 150_000)
    assert.ok(edges[i] - edges[i - 1] >= 30_000)
  }
})
