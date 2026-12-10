# macOS release test handoff

This document is for the person or coding agent running SonaScribe on a Mac.
The owner can run commands in another environment and return results, but this
Windows development host cannot verify macOS behavior. The goal is to decide
which macOS release claims are supported by evidence, find platform failures,
and give the implementing agent enough detail to reproduce and fix them. **A
passing build alone does not close the release gate.**

## Context to read first

SonaScribe 1.0.6 is a local Electron 42 app for recording, importing, playing,
transcribing, and searching audio. Its source and architecture are described
in `README.md` and `CLAUDE.md`. The requested work follows
`docs/implementation-plan-rev2.md`; `docs/implementation-progress.md` records
what has been implemented and what remains unverified. The cross-platform
matrix and Radeon instructions are in `docs/release-validation.md`.

The Windows candidate has passed the focused safety tests, build, isolated
bundle restore, live Electron smoke checks, an RF64 seek, and an unsigned
installer build. Those checks do not establish macOS support. The plan's
**REL-02** release gate needs native architecture packaging, sidecar integrity,
clean install and upgrade behavior, real capture, and a review of signing and
third-party redistribution. Other still-open checks include real device and
low-disk behavior, Radeon/Vulkan, Linux, and final notices review. Record each
unrun check as **Not run**; do not infer a pass from Windows results.

The macOS package includes FFmpeg and sherpa-onnx diarization tools plus two
ONNX models. Upstream provides no prebuilt macOS Whisper or Parakeet CLI at
the pinned version, so these transcription engines require a compatible
`whisper-cli` or `parakeet-cli` on `PATH`. A missing CLI is an expected
availability limit, not an installation failure. The macOS FFmpeg binary is
GPL licensed; its redistribution and the other bundled notices still need
maintainer review. The test script deliberately builds an **unsigned,
unnotarized** DMG. Do not distribute it or mark signing complete.

Homebrew's current [`whisper.cpp` formula](https://formulae.brew.sh/formula/whisper.cpp)
provides both CLIs via `brew install whisper.cpp`. Check their versions in
your test report; the Homebrew version may differ from the pinned Windows and
Linux CLI revision.

## Run the automated checks

Use a clean clone of the candidate branch on **each** Mac architecture being
tested (Apple silicon and Intel need separate results). Use native Node 22 or
newer and npm; check `uname -m` and `node -p process.arch` agree. Run as a
normal logged-in desktop user with network access for the pinned sidecar
downloads, enough free space for Electron and models, and Xcode Command Line
Tools. Keep any personal SonaScribe library closed. The runner creates a fresh
app profile under ignored `.smoke-cache/`; it never points at the normal
profile. It will replace `node_modules` in this clone with `npm ci`.

This candidate branch is local until its owner approves a push. If it is
transferred as a Git bundle, copy the bundle to the Mac, start from a clone
containing `main`, then fetch and switch to the candidate:

```sh
git fetch /path/to/sonascribe-rev2-release-candidate.bundle \
  refs/heads/codex/sonascribe-rev2-release-candidate:refs/heads/codex/sonascribe-rev2-release-candidate
git switch codex/sonascribe-rev2-release-candidate
```

```sh
bash scripts/test-macos-release.sh
```

The runner writes `.smoke-cache/macos-release-qa.XXXXXX/RESULTS.md`,
`environment.txt`, `electron.log`, and one log per command. It checks `npm
ci`, 33 focused safety tests, the sidecar lock and downloads, the build, an
isolated backup/restore run, fake-device Electron smoke, and a local DMG. It
records the source commit, Mac version and architecture, Node/npm versions,
available ASR CLIs, and DMG SHA-256. Its exit code is nonzero if an automated
step fails; later steps may still run so multiple problems can be reported.
The smoke suite now reports **SKIP** for each ASR engine without a downloaded
model and for speaker detection without a transcript; a passing total with
skips is not evidence those paths work on the Mac. Include those SKIP lines
when returning results.
The live smoke uses CDP port 9222 and stops only the Electron process it
started. If that port is in use, close the other listener and rerun. Logs and
generated media remain in `.smoke-cache/` and are not committed.

| Result | Why the implementing agent needs it |
| --- | --- |
| Commit, macOS version, chip, Node architecture | Reproduce the exact source and detect Rosetta or architecture mismatch. |
| `npm-ci`, lock and `sidecars` logs | Separate dependency/download failures from app defects; verify pinned bytes and native binary selection. |
| Safety, build, restore and live-smoke logs | Identify a regression or failed acceptance check and its precise error. |
| DMG hash and install behavior | Tie manual observations to one artifact and detect packaging or permission problems. |
| CLIs on `PATH` and transcription outcome | Distinguish an absent optional ASR engine from a broken engine or bad speech output. |
| Real mic/system capture and permission state | Validate Electron/macOS audio behavior that fake-device smoke cannot test. |
| Crash, low-disk and upgrade observations | Decide whether recording preservation and migration gates are safe on macOS. |

## Manual checks on the same Mac

Use a **new disposable library**. Tick the checklist appended to `RESULTS.md`
and add the observed result, exact action, expected result, actual result, and
relevant log line for every failure. Write **Not run** if hardware, OS
permissions, a model, or an older installer is unavailable.

1. Open the locally built DMG and copy the app to a test Applications location.
   Record whether Gatekeeper blocks launch, whether the app opens, and whether
   `ffmpeg`, `sherpa-onnx` and the ONNX files exist in the package with the
   host architecture and executable bits. An unsigned local DMG can be blocked
   by Gatekeeper, so record the block separately from app behavior. Do not
   change system security settings solely for this test.
2. Grant the prompted microphone and Screen/System Audio permissions where
   available. Record a short consented mic sample, stop, play, restart, and
   compare its WAV SHA-256. Repeat for system audio if the Mac supports it.
   Check a partial final block, pause/resume, mini recorder stop, and cancel
   confirmation. For disk-full or forced-crash tests use only a disposable
   volume/profile; retain and hash any partial WAV.
3. Import an MP3 and MP4, add a marker, restart, and verify playback and
   marker retention. Test backup and restore with disposable data and compare
   source WAV hashes. If an older 1.0.5/1.0.6 test installation is available,
   make a closed-app copy of its disposable profile, upgrade the copy, and
   compare recording/marker counts and hashes before and after.
4. If a compatible Whisper or Parakeet CLI and local model are installed,
   transcribe **public licensed speech**, not private audio. The shared
   benchmark uses [LibriSpeech test-clean](https://www.openslr.org/12/) under
   CC BY 4.0; see `docs/release-validation.md` for its archive checksum.
   Record the model/CLI version, output words, segment order, duration and
   any backend log. Do not upload the model or WAV into this repository.
   Also try speaker detection with two consenting speakers or a licensed
   fixture and report whether speaker labels are plausible.
5. Copy the app's diagnostic report and check that it contains versions,
   resource figures and failure counts, but no audio, transcript text or
   local paths. Report the result without sending private library content.

## Return the evidence

Send the filled `RESULTS.md`, `environment.txt`, all failed-step logs, and the
DMG SHA-256. For a passing smoke run, include its last summary line. Include
screenshots only where they clarify a permission or UI failure. Remove tokens,
user names, private paths and personal audio before sharing logs. State which
manual checks passed, failed, were blocked, or were not run. The implementing
agent should add these results to `docs/implementation-progress.md`, fix any
reproducible defect, rerun the affected checks, and leave other release gates
open until their own target environments supply evidence.
