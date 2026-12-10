import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'

const source = await readFile(new URL('../../src/renderer/public/recorder-worklet.js', import.meta.url), 'utf8')

function processor() {
  let Registered
  const sent = []
  class AudioWorkletProcessor {
    constructor() {
      this.port = { onmessage: null, postMessage: (message) => sent.push(message) }
    }
  }
  runInNewContext(source, {
    AudioWorkletProcessor,
    registerProcessor: (_name, type) => { Registered = type },
    Int16Array
  })
  return { instance: new Registered({ processorOptions: { mode: 'capture' } }), sent }
}

test('stop flushes the final non-4096 sample block exactly once', () => {
  const { instance, sent } = processor()
  instance.process([[new Float32Array(4096).fill(0.25)]])
  instance.process([[new Float32Array(123).fill(-0.25)]])
  instance.port.onmessage({ data: { type: 'stop' } })
  instance.port.onmessage({ data: { type: 'stop' } })
  assert.deepEqual(sent.map((message) => message.type), ['block', 'block', 'stopped'])
  assert.equal(sent[0].samples.length + sent[1].samples.length, 4219)
  assert.equal(sent[1].samples[0], -8192)
})

test('worklet bounds unacknowledged blocks and reports overflow', () => {
  const { instance, sent } = processor()
  for (let i = 0; i < 12; i++) instance.process([[new Float32Array(4096).fill(0.1)]])
  assert.equal(sent.filter((message) => message.type === 'block').length, 8)
  assert.equal(sent.filter((message) => message.type === 'overflow').length, 1)
})

test('stop waits for a delivery credit before flushing its final block', () => {
  const { instance, sent } = processor()
  for (let i = 0; i < 8; i++) instance.process([[new Float32Array(4096).fill(0.1)]])
  instance.process([[new Float32Array(17).fill(0.2)]])
  instance.port.onmessage({ data: { type: 'stop' } })
  assert.equal(sent.filter((message) => message.type === 'stopped').length, 0)
  instance.port.onmessage({ data: { type: 'credit' } })
  assert.equal(sent.filter((message) => message.type === 'block').length, 9)
  assert.equal(sent.at(-2).samples.length, 17)
  assert.equal(sent.at(-1).type, 'stopped')
  instance.port.onmessage({ data: { type: 'credit' } })
  assert.equal(sent.filter((message) => message.type === 'stopped').length, 1)
})
