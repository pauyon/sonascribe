import test from 'node:test'
import assert from 'node:assert/strict'
import { acquireBackgroundSlot, setCaptureActive } from '../../src/main/services/job-resources.ts'

test('recording blocks new inference, cancellation does not consume a slot', async () => {
  setCaptureActive(true)
  const cancelled = new AbortController()
  const next = new AbortController()
  const firstWait = acquireBackgroundSlot(cancelled.signal)
  const secondWait = acquireBackgroundSlot(next.signal)
  cancelled.abort()
  await assert.rejects(firstWait, /Aborted/)
  setCaptureActive(false)
  const release = await secondWait
  release()
})

test('only one background inference slot is granted at a time', async () => {
  const first = await acquireBackgroundSlot(new AbortController().signal)
  let secondStarted = false
  const second = acquireBackgroundSlot(new AbortController().signal).then((release) => {
    secondStarted = true
    return release
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(secondStarted, false)
  first()
  const releaseSecond = await second
  assert.equal(secondStarted, true)
  releaseSecond()
})
