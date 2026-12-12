# Local ASR benchmark

Run `node scripts/benchmark-asr.mjs --model <GGML file> --fixture <16 kHz mono WAV> --fixture <another WAV> --out <report.json> --threads 4`. The command runs each fixture three times through the bundled Whisper CLI, hashes model and fixture bytes, and writes wall time, real time factor and median to JSON. Use the same fixtures and thread count for a candidate backend. The first run is a fresh process, but may still benefit from the OS file cache.

`cpu-baseline.json` is a 2026-12-09 Windows CPU/BLAS baseline with a pinned tiny English model and synthetic tones of 5 seconds, 10 minutes and 35 minutes. The long tone produced likely hallucinated segments and its real time factor differs sharply from the 10 minute tone. **This is a harness smoke baseline, not evidence that a GPU backend, adaptive chunking, or a persistent worker would help real speech.** Peak child RSS, VRAM, WER, DER and timestamp error were not measured. Do not change the default backend or chunking from these numbers.

## Real speech comparison

`benchmark-speech.mjs` accepts `--engine whisper` or `--engine parakeet`. It uses a LibriSpeech reference transcript, checks word error rate and timestamp order, and records each process run separately. The `--expect-gpu` flag rejects a candidate that silently initializes CPU; a loaded GPU library alone is insufficient. The fixture, model and executable are hashed in each JSON report. Peak child RSS is sampled (Windows working set, Linux VmHWM, macOS RSS), so short peaks may be missed. This still measures the CLI, not the complete app pipeline; the main process logs `[transcription] timing` and `[parakeet] timing` for that comparison.

The Parakeet q4 reports use a 44.675 second repeated LibriSpeech test-clean clip on Windows with a Ryzen 7 5800U, RTX 3050 Ti Laptop GPU, eight threads and the same pinned model. CPU runs took 3602, 3417 and 3492 ms (median 3492 ms); CUDA runs took 2514, 1388 and 1388 ms (median 1388 ms). Both had 0/129 word errors in this one English fixture. The first CUDA run was slower than its warm runs. Repeating one clean sentence is not a realistic meeting or long-form quality test; the reports do not establish performance on macOS, Linux, AMD hardware, other languages or a 30–60 minute recording.

To reproduce with a licensed local LibriSpeech fixture and reference file, run:

```powershell
node scripts/benchmark-speech.mjs --engine parakeet --model <model.bin> --references <reference.trans.txt> --fixture <clip.wav> --out <report.json> --runs 3 --threads 8
```

For a local Windows CUDA trial, add `--exe <path-to-CUDA-build/parakeet-cli.exe> --expect-gpu`. In the app, select CUDA and its helper folder in Settings, or set the legacy `SONASCRIBE_EXPERIMENTAL_CUDA_DIR` before launch. The app checks that CUDA actually initialized and retries with its bundled CPU CLI if the candidate fails. A failure disables that candidate for the rest of the app session. The standard installer still ships the CPU helper; GPU binaries are supplied separately.

In an isolated app profile using that same 44.675 second clip and model, Parakeet CUDA completed the first transcription in 4641 ms (2077 ms model verification, 2436 ms inference) and a second in 1610 ms (2 ms verification, 1504 ms inference). In a separate CPU fallback profile, the corresponding totals were 6044 ms and 3850 ms. A deliberately failing CUDA executable produced a complete 129-word CPU transcript for both jobs; only the first attempted the candidate. Modifying the model in place after a successful job made the next integrity check fail, so the cache did not accept the changed file. These are local integration checks, not an estimate for a long recording; new profiles and OS caches make their first runs especially variable.

The 10.4-minute repeated-speech app check, including window counts, throughput and seam accuracy, is in [long-parakeet-windows.md](long-parakeet-windows.md).

The 14.6-minute three-speaker check is in [multispeaker-window-check.md](multispeaker-window-check.md). `prepare-speech-fixture.mjs` builds its deterministic source WAV and transcript; `benchmark-app-transcription.mjs` runs Parakeet through the complete app pipeline in an isolated scratch profile and saves timing and WER. The Lower memory profile has three runs per backend; the Balanced checks have one each. These comparisons do not establish a default quality improvement for other audio.
`compare-parakeet-overlap.mjs` uses fixed silence cuts for a direct CLI overlap comparison; the 500 ms trial lost substantial tail speech, so overlap was not enabled.

That clean fixture is solo read speech, so it cannot support a quality claim about meetings. [hard-audio-check.md](hard-audio-check.md) repeats the comparison on a deliberately degraded version of the same licensed material — 600 ms crosstalk on every clip boundary plus multi-speaker babble at a measured 15 dB SNR, built by `prepare-hard-fixture.mjs`. The two engines are not near-equals there. Accented and non-English speech remain **Not run**; nothing suitable is cached.

[model-load-cost.md](model-load-cost.md) separates per-process startup from inference, which is what PERF-03 makes the persistent-worker question conditional on. It closes that question as not worthwhile.

[window-cut-comparison.md](window-cut-comparison.md) answers PERF-03's other open question with `compare-window-cuts.mjs`: VAD-guided boundaries against the current amplitude cuts, using the pyannote model already shipped for diarization. Better placement is worth 2.3 WER points on the clean fixture, and the degraded one exposes that `silencedetect` finds no silence at all in continuous babble. Neither result was adopted — the segmentation pass costs more than a whole CUDA transcription.

[notes-long-latency-audit.md](notes-long-latency-audit.md) measures the current Ollama notes path on a synthetic 73.5-minute transcript and separates queue, model load, prompt, and output-generation costs. Its raw token and timing data are in `notes-production-73m.json`.
