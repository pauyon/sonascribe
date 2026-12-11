# Release validation handoff

Use a disposable app profile and test recordings. The dedicated macOS runner,
manual checklist, and explanation of how to report results are in
`docs/macos-release-test.md`; the equivalent Windows runner is in
`docs/windows-release-test.md`. Capture command output, OS/CPU/GPU details,
artifact SHA-256 hashes, and any failed screen or console message.

## Current local evidence

| Target | Status |
| --- | --- |
| Windows x64 (this host) | `npm ci`, build, 33 safety tests, 73 live smoke checks, isolated bundle restore, and a 4 GiB RF64 seek passed. The final installer build is tracked in `docs/implementation-progress.md`. |
| NVIDIA RTX 3050 Ti | Pinned CUDA 12.4 CLI loaded the GPU. Three short LibriSpeech clips had identical WER to CPU; a 44.7 s repeated speech fixture took 1.40 s median on CUDA versus 2.15 s on CPU/BLAS, with 3/129 errors and ordered segment timestamps on each. A synthetic 10-minute fixture took 27.4 s median versus 71.5 s for CPU/BLAS. This does not justify a default for other models or hardware. |
| macOS arm64 / x64 | Owner reports the automated macOS runner passed with no errors on one unspecified Mac. No result bundle, tested commit, architecture or DMG hash was provided; manual install, capture, ASR and upgrade checks were not run. Both architectures still need traceable evidence. ASR CLI requires an independently installed compatible binary on PATH. |
| Linux x64 | Not run. The release workflow has a Linux AppImage job. |
| Radeon RX 7900 XT | Not run. The pinned whisper.cpp release has no prebuilt Vulkan CLI. |

## macOS and Linux test commands

Run in this source checkout on each machine. Node 22 or newer and npm are
required. Use the native architecture; do not copy sidecars between arm64 and
x64 builds.

```sh
npm ci
npm run test:safety
npm run sidecars
npm run build
node scripts/fetch-sidecars.mjs --verify-lock
```

For macOS, run `npm run dist:mac -- --publish never`; for Linux x64, run
`npm run dist:linux -- --publish never`. Record `shasum -a 256 dist/*.dmg`
or `sha256sum dist/*.AppImage` and check the packaged sidecars' architecture
and executable bits. The unsigned macOS DMG is a build artifact for local
inspection; distribution needs signing and notarization credentials.

Start a development app with a fresh disposable profile, then run the smoke
command in a second terminal:

```sh
mkdir -p .smoke-cache/platform-qa/sonascribe
./node_modules/.bin/electron . --remote-debugging-port=9222 \
  --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
  --user-data-dir="$PWD/.smoke-cache/platform-qa/sonascribe"
```

```sh
npm run smoke
```

The smoke suite uses generated media and fake capture. Also exercise a real
microphone and system audio source with consent, import one ordinary audio
file, transcribe it, restart the app, and verify playback and transcript.
For upgrade testing, back up a disposable 1.0.5 or 1.0.6 profile while the
old app is closed, then launch the candidate against the copy. Verify the
source WAV's SHA-256 and the transcript/marker count before and after.
Never point these commands at a primary library.

## Radeon RX 7900 XT benchmark

Build the pinned [whisper.cpp b4938](https://github.com/ggml-org/whisper.cpp/releases/tag/b4938)
source with the Vulkan SDK and Radeon driver installed. The upstream
[Vulkan build instructions](https://github.com/ggml-org/whisper.cpp#vulkan-gpu-support)
use `GGML_VULKAN=ON`:

```sh
git clone https://github.com/ggml-org/whisper.cpp.git .smoke-cache/whisper-vulkan
cd .smoke-cache/whisper-vulkan
git checkout b4938
cmake -B build -DGGML_VULKAN=ON -DGGML_BACKEND_DL=ON
cmake --build build --config Release -j 8
```

Use `scripts/benchmark-speech.mjs` with the candidate `whisper-cli` path,
the exact same tiny.en model and public LibriSpeech WAVs as the Windows
report, and `--expect-gpu`. That flag fails if the CLI silently uses CPU.
Run `scripts/benchmark-asr.mjs` with `--expect-gpu` on the long fixture for
throughput. Save CLI backend logs, wall times, WER, and memory/VRAM readings.
Any GPU package intended for release needs its own locked archive or source
commit, architecture check, notices, and CPU fallback verification.

The speech sample is [LibriSpeech test-clean](https://www.openslr.org/12/),
licensed CC BY 4.0. Its official archive MD5 is
`32fa31d27d2e1cad72775fee3f4849a9`; this checkout uses the first three
clips of chapter `6930/75918` and its `*.trans.txt` reference. Local WAVs
and models are kept under ignored `.smoke-cache/`, never in git.

## macOS Metal benchmark

whisper.cpp publishes no macOS binary, so the Mac ASR helpers come from PATH
(Homebrew's `whisper.cpp` bottle carries both CLIs) or from a local build.
Metal is on by default in an Apple Silicon build, which means the ordinary
Homebrew helper is already the GPU helper — there is no separate folder to
choose, and `Automatic` resolves to Metal once that folder is selected.

Build the pinned [whisper.cpp b4938](https://github.com/ggml-org/whisper.cpp/releases/tag/b4938)
with Metal explicitly on:

```sh
git clone https://github.com/ggml-org/whisper.cpp.git .smoke-cache/whisper-metal
cd .smoke-cache/whisper-metal
git checkout b4938
cmake -B build -DGGML_METAL=ON -DGGML_BACKEND_DL=ON
cmake --build build --config Release -j 8
```

Confirm the build reports the pinned version and the Metal backend, which is
what Settings checks against the bundled helper:

```sh
./build/bin/whisper-cli --version
```

Then run `scripts/benchmark-speech.mjs` with `--exe` pointing at that
`whisper-cli`, `--expect-gpu`, and the same tiny.en model and LibriSpeech
fixture as the Windows report, so the numbers are comparable. Repeat with
`--backend cpu` in Settings (or an unset helper folder) to confirm the
CPU-only path still works, and record both. Save the CLI backend logs, wall
times, WER and memory readings.

GPU out-of-memory and Metal on an Intel Mac are separate cases; mark them
`Not run` unless actually reproduced.

## Sign-off still needed

- Hardware capture and real install/upgrade on each supported platform.
- macOS signing/notarization and Windows publisher signing, if public release
  is intended. The repository has no release credentials.
- Sidecar license/provenance review, especially macOS GPL FFmpeg and the
  speaker embedding model; see `docs/sidecars.md`.
- A verified, redistributable Vulkan build and Radeon result before claiming
  AMD GPU acceleration or changing Auto's CPU default.
