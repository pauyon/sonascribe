# Degraded three-speaker check (Windows, 2026-12-10)

The clean fixture behind [multispeaker-window-check.md](multispeaker-window-check.md)
is read speech with clean turns, and both engines scored 6–8% WER on it. That
is not evidence about a meeting. This fixture adds the two degradations a
meeting actually has, each applied deterministically and measured.

`prepare-hard-fixture.mjs` builds it from the same licensed LibriSpeech
test-clean material, mixing on samples rather than in an ffmpeg filtergraph so
the SNR is exact:

- **Crosstalk.** Consecutive clips overlap by 600 ms, so two speakers talk at
  once across all 89 clip boundaries — 6.5% of the audio.
- **Babble.** Two further chapters (260/123440 and 6930/75918), which
  contribute no reference text, are summed at six staggered offsets until no
  word is intelligible, scaled to a measured **15.00 dB SNR**.

The result is 824.250 s; SHA-256
`64A2B3C72B57A682D1B8F1F4013CFF94E3D15108B6025DB932F224D3FE11C6FC` is recorded in its `.sources.json` beside the WAV, together with the
overlap, voice count, applied gain and clipping headroom. Reference text is the
90 reference clips in order, exactly as the clean fixture, so the two WER
figures are comparable. Accents and non-English speech are **not** covered:
LibriSpeech test-clean is all English read speech and nothing else is cached.

Hardware and binaries are the same as the clean check: Ryzen 7 5800U, RTX
3050 Ti Laptop GPU, 16 GB RAM, pinned BLAS helper for CPU and the local pinned
CUDA 12.4 candidate for GPU.

## Engine comparison

| Engine/path | Clean WER | Degraded WER | Words (of 2424) | Time |
| --- | ---: | ---: | ---: | ---: |
| Whisper tiny.en, CPU CLI | 6.39% | **13.0%** | — | 39.6 s |
| Whisper tiny.en, CUDA CLI | 6.31% | **15.2%** | — | 19.6 s |
| Parakeet q4, CPU app | 6.23% | **44.2%** | 1403 | 64.6 s |
| Parakeet q4, CUDA app | 7.92% | **48.8%** | 1284 | 18.4 s |

Single runs on the degraded fixture; the clean column is the median from the
earlier check. Whisper figures are the CLI alone, Parakeet's are the complete
app path including resampling, windowing and saving, as before.

**The clean fixture ranked these engines as near-equals and that ranking does
not survive.** Whisper tiny.en roughly doubles its error rate, which is the
expected shape of a noise penalty. Parakeet q4 goes to 44–49%, and its word
counts show why: it returns 1284–1403 of 2424 reference words, so most of the
loss is **deleted** speech rather than misrecognized speech. On the same audio
Whisper, running unwindowed, reached 13%, so the audio is transcribable.

Two causes were possible, and they have different fixes:

- the Parakeet model's own robustness under babble and overlap, or
- the windowing: `silencedetect=-50dB:d=0.4` cannot find a silence in
  continuous babble, so cuts may land mid-speech.

The tail-recovery sweep supports the second being at least partly involved:
`tailMs` rose from 2–4 ms on the clean fixture to 2912–3252 ms here, meaning
`sweepTail` repeatedly found windows whose audio ran past the transcript.
[window-cut-comparison.md](window-cut-comparison.md) separates the two,
and the answer is mostly the first: this fixture yields **zero** amplitude
silences, so every cut lands mid-speech, yet placing all of them in real
speech gaps instead recovers only 1.4 WER points. The engine, not the
windowing, is what fails here.

No default was changed on these numbers.
