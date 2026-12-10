# Local ASR benchmark

Run `node scripts/benchmark-asr.mjs --model <GGML file> --fixture <16 kHz mono WAV> --fixture <another WAV> --out <report.json> --threads 4`. The command runs each fixture three times through the bundled Whisper CLI, hashes model and fixture bytes, and writes wall time, real time factor and median to JSON. Use the same fixtures and thread count for a candidate backend. The first run is a fresh process, but may still benefit from the OS file cache.

`cpu-baseline.json` is a 2026-12-09 Windows CPU/BLAS baseline with a pinned tiny English model and synthetic tones of 5 seconds, 10 minutes and 35 minutes. The long tone produced likely hallucinated segments and its real time factor differs sharply from the 10 minute tone. **This is a harness smoke baseline, not evidence that a GPU backend, adaptive chunking, or a persistent worker would help real speech.** Peak child RSS, VRAM, WER, DER and timestamp error were not measured. Do not change the default backend or chunking from these numbers.

## Real speech comparison

`benchmark-speech.mjs` accepts `--engine whisper` or `--engine parakeet`. It uses a LibriSpeech reference transcript, checks word error rate and timestamp order, and records each process run separately. The `--expect-gpu` flag rejects a candidate that silently initializes CPU. The fixture, model and executable are hashed in each JSON report. This still measures the CLI, not the complete app pipeline; the main process logs `[transcription] timing` and `[parakeet] timing` for that comparison.

The Parakeet q4 reports use a 44.675 second repeated LibriSpeech test-clean clip on Windows with a Ryzen 7 5800U, RTX 3050 Ti Laptop GPU, eight threads and the same pinned model. CPU runs took 3602, 3417 and 3492 ms (median 3492 ms); CUDA runs took 2514, 1388 and 1388 ms (median 1388 ms). Both had 0/129 word errors in this one English fixture. The first CUDA run was slower than its warm runs. Repeating one clean sentence is not a realistic meeting or long-form quality test; the reports do not establish performance on macOS, Linux, AMD hardware, other languages or a 30–60 minute recording.

To reproduce with a licensed local LibriSpeech fixture and reference file, run:

```powershell
node scripts/benchmark-speech.mjs --engine parakeet --model <model.bin> --references <reference.trans.txt> --fixture <clip.wav> --out <report.json> --runs 3 --threads 8
```

For a local Windows CUDA trial, add `--exe <path-to-CUDA-build/parakeet-cli.exe> --expect-gpu`. Set `SONASCRIBE_EXPERIMENTAL_CUDA_DIR` to the absolute directory containing both CUDA CLIs and their DLLs before starting the app to try those binaries in the real pipeline. The app checks that CUDA actually initialized and retries with its bundled CPU CLI if the candidate fails. A failure disables the CUDA candidate for the rest of that app session. This is an explicit experiment; the installer and default CPU behavior are unchanged while longer, varied speech and hardware checks remain to be measured.

In an isolated app profile using that same 44.675 second clip and model, Parakeet CUDA completed the first transcription in 4641 ms (2077 ms model verification, 2436 ms inference) and a second in 1610 ms (2 ms verification, 1504 ms inference). In a separate CPU fallback profile, the corresponding totals were 6044 ms and 3850 ms. A deliberately failing CUDA executable produced a complete 129-word CPU transcript for both jobs; only the first attempted the candidate. Modifying the model in place after a successful job made the next integrity check fail, so the cache did not accept the changed file. These are local integration checks, not an estimate for a long recording; new profiles and OS caches make their first runs especially variable.

The 10.4-minute repeated-speech app check, including window counts, throughput and seam accuracy, is in [long-parakeet-windows.md](long-parakeet-windows.md).
