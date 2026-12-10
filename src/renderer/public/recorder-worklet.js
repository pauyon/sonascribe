/**
 * Captures raw PCM from an audio graph.
 *
 * Used instead of MediaRecorder so the audio never goes through a WebM/Opus
 * encode-decode round trip on its way to disk. The AudioContext runs at the
 * hardware's own sample rate (see lib/capture.ts), and this processor is
 * agnostic to how many sources feed it — connecting more than one source to
 * the same node input sums them, which is how mic and system audio get mixed
 * into one recording with no DSP code of its own.
 *
 * Served from public/ rather than a blob: URL because the renderer's CSP is
 * script-src 'self', and worklet modules are subject to it.
 */

// ~85 ms at 48 kHz. Small enough that the level meter stays responsive, large
// enough that IPC is not woken hundreds of times a second.
const BLOCK_SIZE = 4096

class RecorderProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    this.buffer = new Int16Array(BLOCK_SIZE)
    this.offset = 0
    this.peak = 0
    this.mode = options.processorOptions?.mode ?? 'capture'
    this.credits = this.mode === 'capture' ? 8 : 2
    this.stopping = false
    this.stopAcknowledged = false
    this.overflowed = false
    this.port.onmessage = (event) => {
      if (event.data?.type === 'credit') {
        this.credits++
        if (this.stopping) this.finishStop()
      }
      if (event.data?.type === 'stop' && !this.stopping) {
        this.stopping = true
        this.finishStop()
      }
    }
  }

  finishStop() {
    if (this.stopAcknowledged) return
    if (this.offset > 0 && this.credits === 0) return
    this.flush()
    this.stopAcknowledged = true
    this.port.postMessage({ type: 'stopped' })
  }

  flush() {
    if (this.offset === 0) return
    if (this.credits === 0) {
      if (this.mode === 'capture' && !this.overflowed) {
        this.overflowed = true
        this.port.postMessage({ type: 'overflow' })
      }
      this.offset = 0
      this.peak = 0
      return
    }
    this.credits--
    // Copy: the underlying buffer is reused, and a transfer would detach it.
    const chunk = this.buffer.slice(0, this.offset)
    this.port.postMessage({ type: 'block', samples: chunk, peak: this.peak }, [chunk.buffer])
    this.offset = 0
    this.peak = 0
  }

  process(inputs) {
    if (this.stopping || this.overflowed) return true
    const channel = inputs[0]?.[0]
    // No input connected yet, or the source ended. Returning true keeps the
    // node alive so recording survives a momentary gap.
    if (!channel) return true

    for (let i = 0; i < channel.length; i++) {
      const sample = channel[i]
      const magnitude = sample < 0 ? -sample : sample
      if (magnitude > this.peak) this.peak = magnitude

      // Clamp before scaling: values outside [-1, 1] are legal in Web Audio and
      // would wrap around when written as 16-bit.
      const clamped = sample > 1 ? 1 : sample < -1 ? -1 : sample
      // Asymmetric scaling matches the 16-bit range, whose negative side
      // reaches one step further than its positive side.
      this.buffer[this.offset++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff

      if (this.offset === BLOCK_SIZE) this.flush()
    }

    return true
  }
}

registerProcessor('recorder-processor', RecorderProcessor)
