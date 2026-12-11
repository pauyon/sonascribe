# Remaining transcription-optimization acceptance work

## Context

The CPU/CUDA backend path, the Lower-memory Parakeet profile, the benchmark
harness and the app smoke checks all landed on `codex/transcription-speed`
(see `docs/implementation-progress.md`'s PERF rows). Five acceptance items
were left open. This file tracks them to completion.

Source of record for the originals: PERF-01–03 in
`docs/implementation-plan-rev2.md`, the "Remaining acceptance work" column in
`docs/implementation-progress.md`, and the measurements in
`docs/benchmarks/multispeaker-window-check.md`.

Hardware available for this work: Windows 11, Ryzen 7 5800U, RTX 3050 Ti
Laptop, 16 GB RAM. **No AMD GPU and no macOS host**, which bounds item 3.

## 1. Validate on harder audio

The existing 14.6-minute fixture is clean solo read speech, so its 5–8% WER
figures cannot support quality claims about meetings.

- [x] Extend the fixture generator with deterministic degradation: additive
      noise at a stated SNR and real speaker crosstalk at clip boundaries.
- [x] Build a hard fixture from the already-licensed LibriSpeech clips and
      record its hash and recipe.
- [x] Benchmark Parakeet q4 CPU and CUDA on it; report WER beside the clean
      baseline rather than replacing it.
- [x] Mark accented and non-English audio `Not run`, naming the corpus a
      future run needs — nothing suitable is cached and none may be invented.

## 2. Test speech-aware windowing

A fixed 500 ms overlap lost up to 34 s of speech per window and was set
aside. VAD-guided cuts are the untested alternative.

- [x] Use the bundled pyannote `segmentation.onnx` (already shipped for
      diarization) as the speech-activity source; no new model download.
- [x] Compare VAD-derived boundaries against the current amplitude silence
      cuts on the same fixture: cut positions, words at boundaries, WER.
- [x] Record the result either way. Adopt nothing that regresses quality;
      anything adopted stays opt-in per PERF-03.

## 3. Verify other GPUs

- [x] Add resolver coverage for Vulkan and Metal selection plus the CPU
      fallback guard — the part that needs no GPU.
- [x] Document the macOS Metal procedure beside the existing Radeon Vulkan
      one in `docs/release-validation.md`.
- [ ] **Blocked:** the RX 7900 XT Vulkan run and the macOS Metal run need
      that hardware. Keep them `Not run`; do not infer them from the NVIDIA
      result.

## 4. Finish GPU setup

- [x] Hardware probe: report the installed display adapters so a chosen
      backend can be matched against present hardware.
- [x] Helper-version check: `whisper-cli --version` prints its whisper.cpp
      version and both CLIs print the backend libraries they load. Reject or
      warn on a helper whose version does not match the pinned build.
- [x] Surface both in Settings, replacing today's bare file-existence check.
- [x] Review redistribution terms for the GPU helper and its runtime
      libraries before the app offers any download. Record the findings; the
      decision to redistribute is the owner's.

## 5. Decide whether persistent workers are worthwhile

Conditional in the plan, not committed: investigate only if model load is a
real bottleneck.

- [x] Measure the fixed per-process cost (startup plus model load) against
      total window inference time on the current fixture.
- [x] Record the decision with the measurement. If load is a small fraction,
      close the item as not worthwhile rather than implementing anything.
