# Three-speaker transcription check (Windows, 2026-12-10)

The fixture alternates 30 clips from each of three LibriSpeech test-clean speakers
(chapters 1320/122617, 5639/40744 and 7729/102255). It lasts 877.650 seconds;
SHA-256: CC905F8F0DB3163B01B76484553AFEE14BA624096CA7BF765ED1F159A3D7B090.
The clip list is retained beside the local WAV as a source manifest. The source
archive is LibriSpeech test-clean, CC BY 4.0. This is more varied than repeating
one sentence, but the readers are still clean solo voices, not a meeting with
crosstalk, noise, or a language switch.

Hardware: Windows 11 build 26200, Ryzen 7 5800U, RTX 3050 Ti Laptop GPU,
16 GB RAM. CPU uses the pinned BLAS helper; CUDA uses the local pinned 12.4
candidate. The reports hash the model, executable or fixture as applicable.

| Engine/path | Runs | Median or single app job | WER | Peak child working set | Windows |
| --- | ---: | ---: | ---: | ---: | ---: |
| Whisper tiny.en, CPU CLI | 3 | 40.9 s median | 6.39% | 522 MiB sampled | internal |
| Whisper tiny.en, CUDA CLI | 3 | 20.8 s median | 6.31% | 717 MiB sampled | internal |
| Parakeet q4, CPU app, Balanced | 1 | 76.6 s | 6.23% | Not measured | 6 |
| Parakeet q4, CUDA app, Balanced | 1 | 16.9 s | 7.92% | Not measured | 7 |
| Parakeet q4, CPU app, Lower memory | 3 | 78.3 s median | 6.11% | Not measured | 8 each |
| Parakeet q4, CUDA app, Lower memory | 3 | 18.4 s median | 5.07% | Not measured | 8 each |

Every Parakeet run produced ordered word timestamps. The two Balanced jobs
chose different window counts as free memory varied; their WER values do not
isolate a CPU/CUDA decoding difference. Lower memory capped windows at three
minutes. All six Lower memory jobs used eight windows and each backend returned
the same transcript on its three runs. CPU job times were 68.4, 78.8 and
78.3 seconds; CUDA times were 18.2, 18.5 and 18.4 seconds. A matching count
does not prove identical silence cuts, and the lower CUDA WER on this fixture
cannot justify changing the default for other audio. Peak working set is
sampled using Windows tasklist; short-lived peaks can be missed. VRAM was not
captured. The Whisper CLI timings exclude app import, resampling, and saving;
the Parakeet app timings include model verification, resampling, splitting,
inference, and saving but exclude import.

An offline overlap trial kept the same eight amplitude-silence cuts and CUDA
binary, then added 500 ms on either side of each window and assigned words by
their center time to one core window. With no overlap the direct CLI produced
2,280 words at 8.1% WER. With overlap it produced 1,969 words at 20.5% WER.
Several overlapping windows ended 10–34 seconds before their core boundary,
despite a successful CLI exit. A repeat at eight and 16 threads had the same
word counts. This direct trial omits the app's final tail sweep, so its WER
cannot be compared directly with the app rows above, but the early stops are
enough reason not to adopt this overlap rule. The JSON report retains the
fixed cuts and per-window word counts and tail gaps. A VAD-guided comparison
still needs a suitable speech-activity model and a noisier fixture.

To rebuild the same fixture after extracting the named chapters from the
licensed archive into the local scratch cache:

~~~
node scripts/prepare-speech-fixture.mjs --chapter .smoke-cache/librispeech/multi/LibriSpeech/test-clean/1320/122617 --chapter .smoke-cache/librispeech/multi/LibriSpeech/test-clean/5639/40744 --chapter .smoke-cache/librispeech/multi/LibriSpeech/test-clean/7729/102255 --clips-per-chapter 30 --out .smoke-cache/librispeech/multi-speaker-90.wav
~~~

Run scripts/benchmark-speech.mjs with the generated WAV and .trans.txt
reference for three CLI runs. For the complete Parakeet path, use
scripts/benchmark-app-transcription.mjs with an isolated
.smoke-cache/NAME/sonascribe profile, the pinned q4 model, and either CPU
or CUDA plus the candidate directory. It launches Electron itself and
leaves the scratch profile available for inspection. The JSON reports
beside this note contain the exact run times, WER, stage timings, hashes and
backend verification.
