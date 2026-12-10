# SonaScribe — Reliability, Performance & Extensibility Implementation Plan

**Status:** Revision 2 — re-verified against source, in progress
**Supersedes:** `SONASCRIBE_IMPLEMENTATION_PLAN.md` (revision 1, same date). Revision 1 is retained for reference only; where the two disagree, this file is correct and says why.
**Repository:** https://github.com/pauyon/sonascribe
**Baseline:** branch `main`, commit `2d7b80e`, package version 1.0.6, **plus uncommitted REC-01 / REC-04a / BASE-02 work in the working tree** (see §3).
**Plan date:** 2026-12-09 (revision 2 the same day, after a line-by-line verification pass against the actual checkout)
**Audience:** SonaScribe maintainer and AI coding agents (Codex, Claude Code, or equivalent)
**Task ledger:** `docs/implementation-progress.md` in the repo. That file, not this one, is the record of what has landed; this document is the design and the queue.

## 1. Objective

Evolve SonaScribe into a reliable, hardware-agnostic, local-first audio knowledge base with excellent transcription performance. Preserve the existing Electron/React/TypeScript architecture, SQLite storage, native transcription and diarization sidecars, existing user workflows, and offline-first operation.

The order of work is intentional: **protect recordings first, establish measurements and tests, improve performance — then stop and reassess before adding product surface.** No feature or optimization is worth losing a user's original audio.

### Product requirements

- Record microphone and system audio reliably, recover interrupted sessions, and preserve original recordings on errors.
- Import audio from ordinary recorders without requiring proprietary hardware or a subscription.
- Transcribe locally with Whisper and Parakeet; select compatible compute backends and gracefully fall back to CPU.
- Maintain accurate, editable, timestamped transcripts with speaker attribution from the existing sherpa-onnx diarization pipeline.
- Keep recordings, notes, and indexes local by default; never silently transmit content to remote services.
- Keep existing recordings, settings, and transcripts compatible across updates.

### Non-goals

- No framework rewrite, new mandatory account, hosted backend, subscription, or dedicated vector database.
- No requirement for a particular external recorder; hardware-specific integration is optional.
- No wholesale dependency upgrade or formatting-only churn mixed into functional changes.
- No unverified promise of faster transcription, improved word error rate, or support for all GPU backends.
- No automatic posting, deletion, external tool execution, or cloud upload of conversation data.
- **New in revision 2:** no cloud AI providers, MCP server or client, hardware device adapters, FTS5 hybrid retrieval, structured-notes schema, independent mic/system tracks, or alternate storage codecs *in this plan*. Revision 1 scheduled all of those across phases 3–4. They now sit in §11, unscheduled, because none of them is a defect and the defect list is still open.

## 2. Instructions for the implementing agent

1. Read the repository's own instructions: **`CLAUDE.md` and `README.md`**. There is no `AGENTS.md` — revision 1's first instruction told you to read a file that does not exist. `README.md`'s "Decisions worth knowing" is the primary architecture reference; `CLAUDE.md` adds module boundaries and a CDP testing recipe. Inspect `git status`, the current branch and commit, and the actual source tree. Do not overwrite user changes, reset history, or discard untracked files.
2. **The working tree is not the last commit.** At revision 2 there is substantial uncommitted work in progress (§3). Check `git status` before assuming a finding is unfixed, and read `docs/implementation-progress.md` for what has already been verified.
3. Verify every finding against the current implementation. The anchors below were re-checked against commit `2d7b80e` and are accurate as of revision 2, but they drift with every edit. If a finding is already fixed, add or verify a regression test and mark it `Not applicable / already fixed` with evidence.
4. Identify existing abstractions and reusable utilities. Extend them rather than creating duplicate services or unnecessarily changing public IPC contracts. §3's "already built" list exists specifically so you do not design something this repo already contains.
5. Implement one coherent task or tightly related group at a time, in dependency order. Keep diffs small and reviewable. Use feature flags or opt-in settings for experimental features.
6. Add regression tests before or alongside each fix, in `scripts/tests/*.test.mjs` (`npm run test:safety`). Run the repository's actual typecheck, test, build and smoke commands; do not invent scripts or claim to have run unavailable checks.
7. For schema changes, append a new numbered migration in `db/migrations.ts` — never edit a shipped one. Test upgrading an existing database. Back up data before destructive migrations; avoid them where possible. Never run fault-injection tests against real user data.
8. Record changed files, design decisions, verification results, remaining risks and benchmark results in `docs/implementation-progress.md`. Stop an individual task if it would require an unexpected destructive migration, external data transmission, unlicensed dependency or breaking user-facing contract; report it rather than silently expanding scope.
9. Do not commit secrets, personal recordings, raw transcripts, model binaries or large generated artifacts. Do not push, publish, sign releases or modify remote repository settings without the maintainer's approval.
10. Mark a task complete only when its acceptance criteria pass; never mark unexecuted tests as passed. If hardware or an OS is unavailable, label those checks `Not run` and say why.
11. At the end of each phase, produce a short implementation report and leave the project buildable.

### Priorities

| Priority | Meaning |
|---|---|
| P0 | Potential data loss, unsafe filesystem behavior, or critical privacy/security failure; fix before expanding functionality. |
| P1 | Correctness, reliability, significant performance opportunity, or foundation needed by later phases. |
| P2 | Product enhancement, optimization, or optional integration requiring evidence or additional platform testing. |

## 3. Verified baseline (revision 2)

Revision 1 was written from a source-level audit that was never re-checked against the tree. This section is the correction. Everything here was confirmed by reading the files named.

### Already landed, or landing now

| Item | State |
|---|---|
| **BASE-01** inventory and baseline | **Done.** Commit SHA, Node/npm/Electron versions, module map, 14-migration schema and the pre-existing-failure record are in `docs/implementation-progress.md`. |
| **BASE-02** test runner | **Done, minimally and correctly.** `npm run test:safety` → `node --experimental-strip-types --test scripts/tests/*.test.mjs`. No Vitest, no Playwright, no new production dependency. Three tests pass. Revision 1's full matrix is de-scoped — see §5. |
| **REC-01** preserve recordings on failed validation | **Done in the working tree.** `services/audio-validation.ts`'s `assessAudioPeak` returns `audible \| silent \| unknown`; `recorder.ts`'s `stopRecording` now persists duration, path and markers in all three cases, sets a user-visible warning, and skips auto-transcribe unless `audible`. Electron smoke verification pending. |
| **REC-04a** unsafe automatic deletion | **Hazard removed; hardening partial.** `sweepOrphanedMedia` and its startup call are gone. `services/safe-media-delete.ts` gates explicit deletion on a UUID-shaped directory name, an `OWNED_FILE` allowlist (`recording.wav`, `*.peaks.json`), `lstat` symlink rejection, a `realpath` containment check, and an `rmdir` that tolerates only `ENOTEMPTY` so unknown files survive. |
| **REC-05** crash recovery | **Already existed before the audit.** `db/repair-paths.ts`'s `resetInterruptedRecordings` reconstructs the deterministic `<mediaRoot>/<id>/recording.wav` path, calls `repairWavHeader`, recovers duration and marks the row `ready` — exactly revision 1's REC-05 bullet 2. Only the 4 GiB rollover remains. |

### Already built — do not design these again

- **`services/job-queue.ts`** is the serial, cancellable, per-recording queue: an `AbortController` per recording, a main-process progress map that survives renderer remounts, and cancel semantics that drop a not-yet-started job via `onDropped`. `jobs.ts` (transcription) and `speaker-jobs.ts` (diarization) already share it. PERF-04 is therefore a narrow addition, not a new subsystem.
- **`services/audio-chunks.ts`** already implements the app-owned-directory-marker pattern REC-04 prescribes (line 36: "Marks a directory as ours, so the startup sweep can recognise one") and owns the one orphan sweep that *does* run at startup (`sweepOrphanedChunks`, called from `main/index.ts:168`). Reuse it; do not invent a second marker scheme.
- **Electron hardening is largely in place.** `contextIsolation: true` and `nodeIntegration: false` on both windows; CSP is `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; media-src 'self' sonascribe-media:; connect-src 'self'`; `services/process.ts:87` spawns sidecars as `spawn(exe, argsArray, { windowsHide: true })` with no shell. SEC-01 is a narrow fix, not a review.
- **Speaker diarization is a shipped feature.** Revision 1 did not know this and was wrong in five places as a result. `services/diarize.ts` runs `sherpa-onnx-offline-speaker-diarization` with two bundled ONNX models (pyannote-segmentation-3.0 for *when* somebody speaks, titanet for *who*); `services/speaker-jobs.ts` drives it, `services/merge.ts` merges results, `db/speakers.ts` persists them, and `repair-paths.ts` has `resetInterruptedSpeakerDetections`. This is a **third sidecar family** with its own download path and its own, worse, pinning problem (SEC-02).

### Severity corrections

- **REC-04 was overstated as a live risk and understated as a design flaw.** The `rm -rf`-every-unrecognized-entry function was *exported but never called from anywhere in `src/`* — dead code. No startup sweep ever ran. But the underlying design flaw is worse than revision 1 described and is still present: `services/storage.ts:34` makes the **user-picked folder itself** the media root, with no app-owned subdirectory beneath it. Point the recordings folder at `D:\Music` and the app's media root *is* `D:\Music`. That is what made the dead function catastrophic rather than merely wrong, and it is what REC-04b must fix.
- **RAG-01 is worse than "does not isolate embedding models."** Two further concrete failures: `search.ts:94`'s `cosineSimilarity` iterates to `a.length` (the query vector) over a possibly shorter `b`, so a dimension mismatch yields `NaN` scores and a meaningless sort rather than merely poor ranking; and `search.ts:87`'s `bytesToFloat32` passes `bytes.byteOffset` into a `Float32Array` view, which throws `RangeError` on a non-4-byte-aligned BLOB.
- **REC-02 includes a crash path revision 1 did not name.** `wav-writer.ts` never attaches an `'error'` listener to its `WriteStream`. An `ENOSPC`/`EIO` mid-recording emits `'error'` with no listener, which is an uncaught exception in the main process — the recording is lost *and* the app goes down.

### Corrected source anchors

Verified against commit `2d7b80e`. Revision 1's anchors were off by 5–40 lines in most rows.

| Finding | Revision 1 said | Actually |
|---|---|---|
| Peak failure treated as silence | `recorder.ts` 294–306 | `recorder.ts` ~317 (now fixed) |
| Stream writes ignore backpressure | `wav-writer.ts` 53–62 | `wav-writer.ts` 64–68, plus the missing `'error'` listener at 58 |
| WAV size fields overflow | `wav-writer.ts` 20–39, 82–86 | `wav-writer.ts` 23–46 (`buildHeader`), 88–94 (`close`) |
| Orphan cleanup over-deletes | `media-cleanup.ts` 45–68 | was 49–70; function now deleted |
| Stale reindex | `search.ts` 48–71 | `search.ts` 50–80 |

## 4. Finding-to-task traceability

| Finding | Verified anchor | Task | Status |
|---|---|---|---|
| Failed peak analysis treated as silence, recording deleted | `services/recorder.ts`, `audio-validation.ts` | REC-01 | **Done (tree)** |
| Automatic orphan sweep could delete unrelated entries | `services/media-cleanup.ts`, `safe-media-delete.ts` | REC-04a | **Done (tree)** |
| Media root is the user's own folder, not an app-owned subroot | `services/storage.ts:34` | REC-04b | Open |
| Stream writes ignore backpressure; no `'error'` listener | `services/wav-writer.ts:58,64–68` | REC-02 | Open |
| Partial AudioWorklet block lost at stop | `recorder-worklet.js` (`flush()` uncalled on stop), `lib/capture.ts:297–301` | REC-03 | Open |
| Standard WAV size fields overflow past 4 GiB | `services/wav-writer.ts:30,43,91,93` | REC-05 | Open |
| `cancelRecording` destroys the take with no confirmation | `services/recorder.ts` `cancelRecording` | REC-06 | Open (new) |
| `setWindowOpenHandler` has no scheme allowlist | `main/index.ts:133`, `windows/mini-recorder.ts:62` | SEC-01 | Open (narrowed) |
| FFmpeg sidecar uses a floating `latest` release | `scripts/fetch-sidecars.mjs:39` | SEC-02 | Open |
| Diarization ONNX models use moving model-zoo tags | `scripts/fetch-sidecars.mjs:49–50` | SEC-02 | Open (new) |
| Download validation checks magic bytes only, no size or digest | `services/models.ts:66–79,201` | SEC-02 | Open |
| Windows Whisper distribution is CPU/BLAS-oriented | `scripts/fetch-sidecars.mjs:116` | PERF-02 | Open |
| Retrieval ignores `model_id`; `NaN` on dimension mismatch; BLOB alignment | `services/search.ts:87,94,109`, `db/chunks.ts:50` | RAG-01 | Open |
| Asynchronous reindexing can commit stale revisions | `services/search.ts:50–80` | RAG-02 | Open |
| Ollama calls lack timeouts and cancellation | `services/ollama.ts`, every `fetch` call site but `pullModel` | AI-01 | Open |
| Transcript excerpts in the instruction portion of the prompt | `services/answering.ts:55` | SEC-03 | Open |
| No unit test framework | — | BASE-02 | **Done** |

## 5. Phase 0 — Baseline and test harness

### [x] BASE-01 — Inventory and baseline (P0)

Complete. See `docs/implementation-progress.md`.

### [x] BASE-02 — Minimal test harness (P1)

Complete, and deliberately smaller than revision 1 proposed. `npm run test:safety` runs `node --test` over `scripts/tests/*.test.mjs` with no new dependency. Tests use fresh OS temp directories and synthetic bytes; no real recording or live database is touched.

**What revision 1 got wrong here:** it put a full Vitest + Playwright + CI-matrix + fake-clock + mocked-sidecar programme in Phase 0 as a *prerequisite*, then sequenced it as PR 05 — after four PRs whose own acceptance criteria demanded regression tests. That was self-contradictory, and for a single-maintainer project it was the wrong size. `node --test` over pure functions (peak assessment, path containment, header arithmetic, vector validation) covers the P0 surface, and the existing CDP driver (`scripts/smoke.mjs`) already covers end-to-end.

**Remaining, optional, unscheduled:** a CI workflow running `typecheck` + `test:safety` on PRs, and an opt-in native benchmark job. Playwright is not planned — it would duplicate `smoke.mjs`.

## 6. Phase 1 — Recording integrity and filesystem safety

**Gate:** zero known P0 recording or file-deletion defects before any Phase 2 work.

### [x] REC-01 — Preserve recordings on failed validation (P0)

Done in the working tree; see §3. The four injected cases (read failure, zero amplitude, quiet speech, ordinary speech) are covered by `scripts/tests/safety.test.mjs`. Electron smoke verification pending a built sidecar set.

**Fix before committing.** Revision 2's verification found two defects in the in-flight edit: `const silent` is computed and then unreferenced in `stopRecording` (`noUnusedLocals` is on in `tsconfig.node.json`, so this is a compile error, not a warning), and `RecordingSummary.silent` is set to a literal `false`, so the silent-take signal no longer reaches the renderer.

### [x] REC-04a — Remove the unsafe automatic deletion (P0)

Done in the working tree; see §3. Covered by three safety tests: unrelated root files, nested files and unknown files survive; invalid IDs and linked directories are rejected.

### [ ] REC-04b — App-owned media subroot (P0)

The remaining half, and the one that matters. Scope cut from revision 1's five bullets.

- `services/storage.ts` must treat a user-selected folder as a *container*, not as the media root: resolve the real root to an app-owned subdirectory inside it (e.g. `<chosen>/SonaScribe Recordings/`) holding an ownership marker, following the pattern `services/audio-chunks.ts` already uses for ASR chunk directories.
- Migrate an existing configured root conservatively: if the current root holds only UUID-named recording directories, adopt it in place rather than moving anything. Never reinterpret a shared user folder as app-owned.
- Keep `relocateMediaRoot`'s existing `isNested` guard and its rename-with-copy-fallback, but verify each directory arrived before repointing `source_path` — it currently repoints immediately after `moveDir` returns.

**Dropped from revision 1:** the quarantine store, retention policy, explicit-purge UI and restore flow. With no automatic deletion left anywhere in the app, there is nothing to quarantine *from*. Reconsider only if an automatic sweep is ever reintroduced.

**Acceptance:** tests cover an unrelated file in the chosen folder, a nested directory, a symlinked recording directory, a missing marker, an unknown recording ID, and adoption of an existing in-place library. Files outside the owned subroot are never touched. Fresh install and 1.0.6 upgrade both resolve to a valid root.

### [ ] REC-02 — Bounded capture buffering and write errors (P0)

- Attach an `'error'` listener to `WavWriter`'s stream. **This is the P0 half:** without it an `ENOSPC`/`EIO` mid-recording is an uncaught main-process exception — the take is lost and the app exits. Surface it as a recording-failed state, preserve the bytes already on disk, and let `resetInterruptedRecordings` recover the file on next launch.
- Honor `stream.write()`'s return value and `'drain'`; cap queued bytes. Account for buffering across the worklet, the renderer, IPC and the writer — fixing only `write()` is insufficient, and `routes/Record.tsx` does not await the chunk IPC today.
- Capture callbacks must not block the audio thread. Define an explicit overflow policy: warn and finalize recoverable partial audio rather than silently dropping samples or allocating without bound.
- Keep cleanup idempotent; no unhandled rejection, no permanently stuck `normalizing` row.

**Acceptance:** slow disk, stream `'error'`, rapid start/stop and oversized-queue tests pass. Queue memory stays bounded; any audio loss is surfaced, not hidden. Disk-full is tested by injecting the error event, not by filling a volume — mark a real disk-full run `Not run` if it is not performed.

### [ ] REC-03 — Stop-and-flush protocol (P1)

Scope reduced. The worklet already *has* a `flush()`; nothing calls it on stop, so up to 4,095 samples (~85 ms at 48 kHz) are discarded, and `capture.ts:298` nulls `onmessage` before draining in-flight messages.

- Post a `stop` message to the worklet, have it `flush()` once, and await that final block's delivery before `combined.disconnect()` and `context.close()`.
- Bound the wait; on timeout, finalize with what arrived and log the shortfall.
- Always release media streams, the AudioContext, listeners and file handles.

**Dropped from revision 1:** the full `idle → starting → recording → stopping → finalized` state machine and per-block sequence numbering. An 85 ms tail does not justify a new state machine, and the recorder already has a single-`session` invariant, a stall watchdog and a `recording:sessionEnded` broadcast that stops late senders. Revisit if sequence gaps are ever actually observed.

**Acceptance:** a deterministic input of a non-multiple of 4,096 samples produces the exact expected sample count, final block included. Duplicate stop and renderer shutdown do not corrupt the next session.

### [ ] REC-05 — Long-recording rollover (P1)

Crash recovery already exists (§3); this task is the 4 GiB limit only.

- `wav-writer.ts`'s `writeUInt32LE(36 + dataBytes)` throws `ERR_OUT_OF_RANGE` past 4 GiB, so `close()` fails and the header is never patched — reachable at roughly 6.2 h of 48 kHz mono 16-bit, half that in stereo.
- Roll over to a new segment at a conservative threshold below 4 GiB. Preserve one logical recording ID and a continuous timeline across segments, and keep `repairWavHeader` working per segment.
- Consider RF64 only after verifying that ffmpeg, both ASR sidecars and `services/wav.ts` all decode it.
- Define the durability tradeoff for periodic flush explicitly. There is no `fsync` today, which is precisely what `repairWavHeader` compensates for.

**Acceptance:** a reduced test threshold exercises multiple segments with exact sample accounting and timestamp continuity, without multi-gigabyte fixtures. A simulated crash mid-segment still recovers.

### [ ] REC-06 — Confirm destructive cancel (P1, new)

Not in revision 1, and a larger real-world loss path than REC-03's 85 ms. `cancelRecording` deletes the WAV, the database row and the media directory with no confirmation and no undo — one mis-click two hours into a recording is unrecoverable.

- Require explicit confirmation in both the main Record view and the mini recorder, stating the elapsed duration.
- Prefer finalizing then deleting over discarding in place, so the take stays recoverable until the user confirms.

**Acceptance:** cancel requires a second deliberate action in both windows; an unconfirmed cancel leaves the recording running and intact.

### Phase 1 release gate

- [ ] All P0 recording and file-deletion fixes pass `npm run test:safety`.
- [ ] `npm run typecheck` and `npm run build` pass.
- [ ] Recording, import, playback, restart and crash recovery verified in an isolated `--user-data-dir` library.
- [ ] No automatic deletion anywhere; recording warnings and errors are visible to the user.
- [ ] Media root resolves to an app-owned subroot on both a fresh install and a 1.0.6 upgrade.

## 7. Phase 2 — Dependency integrity and performance

**Dependencies:** Phase 1 gate. PERF-01 establishes the baseline before any optimization. SEC-01/02 may proceed earlier; they do not touch capture.

### [ ] SEC-01 — External URL handling (P1, narrowed)

Revision 1 scheduled a broad Electron security review. Most of what it asked for is already true (§3): context isolation on, Node integration off, a tight CSP, argv-array sidecar spawning with no shell. One concrete hole remains:

- `main/index.ts:133` and `windows/mini-recorder.ts:62` pass **any** URL straight to `shell.openExternal`. Add a scheme allowlist (`https:` only, plus `mailto:` if genuinely needed) and reject everything else.
- Audit logs for accidental transcript or audio disclosure: `log.ts` routes every `console.*` into `main.log`, and the `logs:read` channel exposes that file to the renderer. Confirm no transcript text reaches it.
- Do not introduce telemetry without explicit opt-in.

**Acceptance:** a non-`https` target originating from page content never reaches `openExternal`. Malformed IPC payloads are rejected by the existing preload allowlist and handler types. No blanket security relaxation to make a test pass.

### [ ] SEC-02 — Reproducible sidecars and model downloads (P1)

Scope widened: revision 1 named only Whisper, Parakeet and FFmpeg, and so missed the diarization sidecar entirely.

- **FFmpeg.** `fetch-sidecars.mjs:39` sets `FFMPEG_BTBN_TAG = 'latest'`, directly beneath the comment *"Pinned so a rebuild months from now produces the same binaries."* The asset filename is `ffmpeg-n8.1-latest-<slug>` too. Pin to a dated BtbN release.
- **Diarization models (new).** Lines 49–50 pin `SHERPA_SEG_TAG = 'speaker-segmentation-models'` and `SHERPA_EMB_TAG = 'speaker-recongition-models'` — **moving model-zoo tags, not version tags**. These are a strictly worse pinning problem than the FFmpeg one, because the artifacts behind them can change with no filename change at all. `SHERPA_TAG = 'v1.13.6'` (the CLI) and `WHISPER_TAG = 'b4938'` are correctly pinned.
- Maintain a manifest for all four binary families — ffmpeg, whisper-cli, parakeet-cli, sherpa-onnx-offline-speaker-diarization — plus the two ONNX models, each with trusted URL, SHA-256, expected size, license and supported platform. Note that macOS ffmpeg comes from a GPL build (`ffmpeg-static`) while Windows and Linux are LGPL, and that sherpa-onnx is the only sidecar publishing macOS binaries.
- **`services/models.ts`.** Verify SHA-256 *and* expected size, not just GGML magic: today a truncated download with four valid leading bytes installs clean (`models.ts:201`), and `spec.sizeBytes` is used only for the progress bar. Keep validating 206-vs-200 range responses on resume (`models.ts:173` already does) and publishing atomically by `rename` from `.part`.
- Validate archive extraction paths; reject traversal and unexpected executable locations.

**Acceptance:** wrong digest, truncated file with valid magic bytes, bad range response and corrupted archive all fail to install. The manifest reproduces a byte-identical sidecar set. Licenses and provenance are documented.

### [ ] PERF-01 — Benchmark harness (P1, reduced)

Revision 1 specified a research programme: WER, DER, VRAM, accents, Spanish, three repeats, cold/warm separation, concurrent-recording variants. For one maintainer that is the wrong size. The useful core:

- One fixture set, synthetic or consented: a short clean clip, a 10–20 minute meeting, one long recording. Record each fixture's hash.
- Measure wall time, real-time factor (processing ÷ audio duration) and peak RSS. Record engine, model, quantization, backend, thread/worker count, hardware and OS. Median of three runs.
- Emit machine-readable JSON into a retained baseline file, plus a readable summary.
- Separate cold model load from warm inference — that distinction is what decides whether PERF-03's persistent-worker idea is worth anything.

**Optional, mark `Not run` if skipped:** WER, DER, timestamp error, VRAM, accented and non-English fixtures, benchmarking concurrent with an active recording. Do not publish fabricated measurements.

**Acceptance:** one documented command produces the JSON and the summary. A pre-change baseline exists before PERF-02/03 land. Unavailable metrics are explicitly marked.

### [ ] PERF-02 — Hardware-aware transcription backends (P1)

- `fetch-sidecars.mjs:116` fetches `whisper-blas-bin-x64.zip` on Windows — a CPU/BLAS build. whisper.cpp publishes Vulkan and CUDA variants in the same release.
- Add a capability probe and backend resolver per engine, platform and binary version: Vulkan on AMD/Intel, CUDA on NVIDIA, Metal/Core ML on Apple Silicon, CPU/BLAS fallback. These are candidates, not guaranteed equivalents across both ASR engines, and they do not apply to the sherpa-onnx diarization CLI unless separately verified.
- Keep a known-good CPU backend installed. On startup or inference failure, retry on CPU when safe, preserve job inputs, and surface the backend actually used.
- Settings: Auto / specific backend / CPU, plus a resource profile. Hide or disable unsupported choices with an explanation.
- On the maintainer's Radeon RX 7900 XT, benchmark Vulkan against the PERF-01 CPU baseline before changing any default.
- Keep large GPU-specific sidecars optional downloads rather than bloating every installer.

**Acceptance:** the probe selects supported binaries; a missing GPU runtime or incompatible model falls back to CPU or fails cleanly. A real-hardware benchmark shows benefit before defaults change. The CPU-only offline workflow still works. GPU out-of-memory is marked `Not run` unless actually reproduced.

### [ ] PERF-03 — Adaptive chunking and transcription quality (P1)

- Read the existing implementation first: `services/audio-chunks.ts` (silence-aware splitting plus a worker pool, which is also what gives Parakeet real rather than indeterminate progress) and `services/parakeet.ts`'s `sweepTail` multi-pass recovery. Both encode measured decisions; do not replace either without evidence.
- Base chunk duration and concurrency on available resources and per-engine memory behavior. Evaluate VAD-guided boundaries against the current amplitude-based split.
- Evaluate small overlapping regions with timestamp-aware deduplication; preserve absolute offsets and do not drop words at boundaries.
- Investigate persistent inference workers only if PERF-01 shows model load is a real bottleneck and the native engines support it. Preserve cancellation and process isolation — `CLAUDE.md`'s rule is that spawn-per-call is fine while run-to-completion, and a long-lived server must be started lazily and kept, not spawned per call.

**Acceptance:** boundary tests cover uninterrupted speech, silence, overlap and timestamp ordering. Benchmarks compare throughput and RAM against the PERF-01 baseline. Anything that regresses quality or stability stays opt-in.

### [ ] PERF-04 — Resource limits on the existing job queue (P1, reduced)

`services/job-queue.ts` already provides stable per-recording IDs, an `AbortController` each, queued/running states, a progress map surviving renderer remounts, and drop-before-start cancel semantics, shared by `jobs.ts` and `speaker-jobs.ts`. What is actually missing:

- Resource-aware concurrency limits by CPU and RAM, and prioritizing an active recording over background transcription or diarization. Avoid nested thread oversubscription between the queue and `audio-chunks.ts`'s worker pool.
- Confirm cancellation terminates child processes — `services/process.ts` wires abort to `child.kill()`; verify on Windows, where killing a process tree differs — and cleans only app-owned temporary artifacts.
- Retry transient failures only; never deterministic corruption or a user cancellation.
- Persistence is largely covered by `repair-paths.ts`'s three `resetInterrupted*` functions. Verify, do not rebuild.

**Dropped from revision 1:** folding "indexing, compression and AI requests" into the same scheduler. Indexing is intentionally fire-and-forget (RAG-02 fixes its correctness, not its scheduling); compression and AI requests are unscheduled (§11).

**Acceptance:** concurrent jobs stay bounded; cancelling one does not cancel another; an active recording stays reliable under transcription load; restart recovers or clearly marks interrupted jobs. Tests cover child exit, timeout, cancellation and retry.

## 8. Phase 3 — Knowledge-base correctness

**Dependencies:** Phase 1 gate. Independent of Phase 2 — these fixes touch no capture or sidecar code and can ship in parallel.

### [ ] AI-01 — Cancelable, bounded Ollama requests (P1)

`services/ollama.ts` has no timeout and no `AbortSignal` on `isReachable`, `getStatus`, `embed`, `chat` or `deleteModel`. Only `pullModel` has a controller. `chat()` against a hung server leaves the Ask UI spinning indefinitely.

- Add explicit connect and request timeouts, and propagate an `AbortSignal` through every call site. Bounded retries for transient idempotent operations only. Actionable error messages — `errorMessage()` already surfaces Ollama's own `{"error": …}` text, so keep that.
- Give the Ask UI a cancel control and a clear partial/cancelled state. Streaming chat is optional; the current non-streaming `chat()` is adequate once it is bounded.
- Treat a configured non-loopback Ollama host as a remote destination, not an automatically trusted local service — `getRagServerUrl()` is user-editable for Docker and LAN installs.

**Acceptance:** slow server, absent server, malformed response, cancellation and oversized input all terminate predictably. Background reindexing never waits indefinitely. Existing Ollama configuration and the offline workflow are unchanged.

### [ ] RAG-01 — Embedding model isolation and vector validation (P1)

Three distinct defects, not one:

- `db/chunks.ts:50`'s `listChunksForSearch` never filters on `model_id`, although `replaceChunksForRecording` faithfully stores it. Filter retrieval by embedding model identity, dimension and normalization assumption. Include the chunking configuration in index versioning, since `chunking.ts`'s ~800-character grouping is part of what a vector means.
- `search.ts:94`'s `cosineSimilarity` loops to `a.length` over a possibly shorter `b`, yielding `NaN` on a dimension mismatch and a meaningless sort. Validate shape, finite values and norms before scoring, and never compare across embedding spaces even at equal dimension.
- `search.ts:87`'s `bytesToFloat32` passes `bytes.byteOffset` into a `Float32Array` view, which throws `RangeError` on a non-4-byte-aligned BLOB. Copy rather than view, or guarantee alignment on write.
- On a model change, mark prior index revisions stale and rebuild asynchronously — `reindexAllRecordings` already exists and is already guarded against re-entry. Keep old rows until the new index is ready, but never query them with the new model.

**Acceptance:** switching between equal-dimension-but-different models, and between mismatched-dimension models, never returns cross-space results and never produces `NaN`. Missing, misaligned or invalid vectors are skipped without crashing.

### [ ] RAG-02 — Revision-safe incremental indexing (P1)

`search.ts:50–80` reads utterances, awaits `embedChunks`, then calls `replaceChunksForRecording` with no guard. `triggerReindex` is fire-and-forget from four write paths, so two overlapping edits race and the slower embedding wins.

- Add a monotonic transcript revision (append a migration; never edit a shipped one). Tag every indexing job with that revision plus the model identity.
- Debounce rapid edits and serialize or coalesce per recording. Commit transactionally only if the revision still matches — `replaceChunksForRecording` already runs inside `BEGIN`/`COMMIT`, so the guard belongs there.
- Handle deletion during indexing without resurrecting rows for a deleted recording.

**Acceptance:** out-of-order completions, rapid edits, a model change mid-index, deletion during indexing and an app restart never expose stale results or orphan rows. The Settings chunk count stays accurate.

### [ ] SEC-03 — Untrusted transcript boundaries (P1)

`answering.ts:55` interpolates retrieved excerpts into the `system` message. The app currently exposes no tools and takes no model-directed actions, so today's realistic risk is answer manipulation rather than unauthorized action — but the boundary should be right before anything can act on a transcript.

- Move excerpts into a `user`-role or explicitly delimited data block, separate from instructions. Treat transcripts, imported files and any future tool output as untrusted data.
- Never let transcript text authorize an action, change a permission or reveal a secret. Enforce in code, not in prompt wording.
- Sanitize rendered Markdown and external links in `AskPanel` and `TranscriptPanel` per the app's CSP model; pair this with SEC-01's `openExternal` allowlist.

**Acceptance:** adversarial fixture transcripts instructing the model to exfiltrate, disclose or call tools cannot trigger any action. Retrieved text stays searchable and quotable verbatim.

## 9. Phase 4 — Release readiness

### [ ] REL-01 — Library backup and restore (P1)

- Provide a documented or built-in consistent backup of the database plus media. Use SQLite's own backup/snapshot mechanism or a coordinated shutdown — not a naïve copy of a live WAL database.
- Account for `recordings.source_path` holding **absolute** paths; `db/repair-paths.ts` exists precisely to repoint them after a move. A restore into a different user profile or media root must run through that same repair, or store relative paths going forward.
- Validate backup format and version, restore into a staging area, verify media references, and never overwrite without explicit confirmation and a recoverable copy.
- Test upgrade from 1.0.5 and 1.0.6 and interruption at a migration boundary. Document downgrade limits — migrations are forward-only and the head is 14.

**Acceptance:** a fixture library backs up, restores and opens with matching media and transcripts. An interrupted restore leaves existing data intact. Indexes may be rebuilt; source audio and notes are preserved.

### [ ] REL-02 — Distribution and platform compatibility (P1)

- Build and test each advertised OS and architecture; verify bundled sidecars, executable permissions and first-run model setup.
- **macOS.** whisper.cpp publishes no prebuilt macOS CLI, so whisper and parakeet fall back to PATH (Homebrew or a source build), while sherpa-onnx *does* publish macOS binaries — so diarization is the one engine that ships cleanly there. Revision 1 missed this split. Do not advertise an engine that has not been verified on the target.
- Review licenses (note the GPL macOS ffmpeg build), dependency advisories, installer behavior and third-party notices. Use the existing `v*.*.*`-tag → draft-release workflow; publish only by hand.

**Acceptance:** clean-install smoke tests pass on available targets. Unverified combinations are documented as such. Artifact integrity and license notices are verified. User data survives upgrade per documented policy.

### [ ] REL-03 — Documentation and diagnostics (P2)

- Update `README.md`'s "Decisions worth knowing" and `CLAUDE.md` together whenever a module boundary or external dependency changes. Both are the architecture map, and revision 1's diarization blind spot came from `CLAUDE.md` having drifted: it described diarization as removed while `diarize.ts`, `speaker-jobs.ts` and `db/speakers.ts` were live, and its directory map omitted nine service files. Keeping those two files current is the single habit that prevents this class of planning error.
- Document offline setup, Ollama configuration, supported backends, privacy boundaries and troubleshooting. Clarify which features need a model download or a separate Ollama install.
- Add a local redacted diagnostic export (app and sidecar versions, backend, job errors, resource statistics) that excludes audio, transcripts and paths unless explicitly selected. `logs:read` already exposes the log file to the renderer — scope the export accordingly.
- Keep recording state visible and surface consent reminders for recording others. No covert recording features.

**Acceptance:** a new user can install, record or import, transcribe, search and configure Ollama from the documentation. Diagnostic output is safe by default.

## 10. Architecture as it actually is

Corrected from revision 1, which omitted diarization entirely and drew four components that do not exist.

```mermaid
flowchart TD
    Mic[Microphone + system audio] --> Capture[capture.ts: Web Audio mix]
    Capture --> Rec[recorder.ts + wav-writer.ts]
    File[Picked / dropped file] --> Import[importer.ts: ffmpeg normalize]
    Rec --> Media[App-owned media root: storage.ts]
    Import --> Media
    Media --> Queue[job-queue.ts: serial, cancellable]
    Queue --> ASR[jobs.ts: whisper.ts / parakeet.ts]
    Queue --> Diar[speaker-jobs.ts: diarize.ts / sherpa-onnx]
    ASR --> Store[(SQLite: utterances, words)]
    Diar --> Merge[merge.ts]
    Merge --> Speakers[(SQLite: speakers)]
    Store --> Index[search.ts + chunking.ts, embeddings via ollama.ts]
    Index --> Chunks[(SQLite: chunk_embeddings)]
    Chunks --> Retrieval[searchChunks: cosine, in-process]
    Retrieval --> Answer[answering.ts: Ollama chat]
    Repair[repair-paths.ts: startup recovery] --> Store
    Repair --> Media
```

Everything in this diagram exists today. There is no provider-abstraction layer, no MCP surface, no cloud adapter and no FTS5 index; revision 1's diagram showed all four as though they were the plan's near-term shape.

## 11. Deferred — not scheduled

Revision 1 scheduled all of the following across phases 3–4, in a 14-PR sequence, for a single-maintainer app at 1.0.6 with an open P0 list. None of them is a defect. They are recorded here so the intent is not lost, and so no agent treats them as queued work.

| Item | Revision 1 ID | Why deferred |
|---|---|---|
| Provider abstractions for STT / LLM / embeddings | AI-02 | One implementation each today. An interface with a single implementor is speculative generality; extract it when a second provider actually arrives. |
| Anthropic Claude and OpenAI-compatible adapters | AI-03 | Contradicts the product's "entirely on-device" premise. Needs a deliberate product decision, OS-keychain secret storage, cost controls and consent UX — not a plan item sitting beside bug fixes. |
| Hybrid FTS5 plus semantic retrieval, reranking | RAG-03 | Fix RAG-01/02 correctness first and measure whether retrieval is actually the weak link. `node:sqlite` has no extension loading, so FTS5 availability in the packaged runtime needs verifying before any design. |
| Structured notes, summaries, action items | NOTE-01 | New schema, new UI, new validation surface. `transcript-export.ts` already covers export. |
| Read-only MCP server | MCP-01 | Blocked on SEC-03 and on packaging a second entry point against Electron's bundled Node. Its proposed tool contract also assumed a `get_action_items` source that does not exist. |
| MCP client with tool permissions | MCP-02 | The largest new attack surface in the whole document, for a feature nobody has asked for. |
| Generic ingestion service, watch folders | ING-01 | `importer.ts` already handles picked and dropped files with serial ffmpeg normalization. Watch folders and content-hash dedup are a product feature, not a fix. |
| Hardware recorder adapters (reSpeaker, Omi) | ING-02 | Requires real devices and current SDKs to evaluate honestly. |
| Independent mic and system tracks | PERF-05 | Directly reverses the mixed-capture design that `README.md` and `CLAUDE.md` both document as deliberate. Needs its own decision record, not a plan bullet. |
| FLAC and Opus storage profiles | PERF-06 | "All audio the app touches is 16-bit PCM WAV" is a load-bearing invariant across every ffmpeg step, `wav.ts`, `peaks.ts` and `repairWavHeader`. Changing it is a project, and WAV storage is not currently a complaint. |

If any of these becomes real work, give it its own plan document with its own verified baseline. Do not graft it back onto this one.

## 12. Cross-cutting verification matrix

| Area | Mandatory scenarios |
|---|---|
| Recording | start/stop, final partial block, device loss, stream error, slow disk, quiet and silent audio, crash/restart, segment rollover, confirmed cancel |
| Filesystem | app-owned subroot, unrelated files in the chosen folder, path traversal, symlinks and junctions, interrupted relocation, in-place library adoption |
| Transcription | CPU baseline, GPU fallback, cancellation, timestamps, chunk boundaries, long audio, child-process kill on Windows |
| Diarization | sherpa-onnx CLI present and absent, interrupted detection recovery, merge against an edited transcript |
| Database | forward-only migrations, edit and index revision races, interrupted jobs, model switch, backup/restore, absolute-path repair |
| AI | offline mode, timeout, cancellation, malformed response, non-loopback host treated as remote |
| Retrieval | incompatible embeddings, dimension mismatch, misaligned BLOB, stale index, deleted recordings, citation resolution |
| Packaging | clean install, upgrade from 1.0.6, sidecar integrity for all four binary families, macOS PATH fallback, offline workflow |

### Benchmark acceptance policy

- Do not set a speedup target before measuring the baseline. Prefer a reproducible improvement in throughput or memory with no meaningful regression in recording integrity or transcription quality.
- Report before/after metrics on the same fixtures and configuration for every optimization. Declare tolerated timestamp and quality changes before evaluating a candidate; if exceeded, revert the default or keep the feature experimental.
- Confirm bounded memory and no silent data loss under stress, independently of throughput.
- Tests with mocks do not establish real microphone, GPU or OS compatibility. Record actual device and OS coverage separately.

## 13. Implementation sequence

Rewritten from revision 1's 14 PRs. Phase 1 is the commitment; everything after it is reassessed at the gate.

| PR | Scope | Depends on |
|---|---|---|
| 01 | REC-01 + REC-04a + BASE-01/02 — **already in the working tree**; fix the `noUnusedLocals` and `summary.silent` defects, then commit | — |
| 02 | REC-02 stream `'error'` listener and bounded buffering | PR 01 |
| 03 | REC-04b app-owned media subroot and in-place adoption | PR 01 |
| 04 | REC-03 stop-and-flush, REC-06 cancel confirmation | PR 01 |
| 05 | REC-05 segment rollover — **Phase 1 gate** | PR 02–04 |
| 06 | SEC-01 URL allowlist, SEC-02 pinning and digests across all four sidecar families | PR 01 |
| 07 | RAG-01 + RAG-02 + SEC-03 — independent of Phase 2, parallel with PR 06 | PR 01 |
| 08 | AI-01 Ollama timeouts and cancellation | PR 07 |
| 09 | PERF-01 benchmark baseline | Phase 1 gate |
| 10 | PERF-02 backend probe, PERF-03 chunking, PERF-04 resource limits | PR 09 |
| 11 | REL-01 backup and restore, REL-02 platform verification, REL-03 documentation | Relevant prior PRs |

Small P0/P1 corrections may ship earlier. PRs 06 and 07 touch disjoint files and parallelize safely. Do not parallelize overlapping edits to capture, schema or job lifecycle without coordination.

## 14. Definition of done for every task

- [ ] Current source behavior verified and linked to the task ID — not assumed from this document.
- [ ] Minimal coherent implementation with backward compatibility considered.
- [ ] Focused regression tests added to `scripts/tests/`, or verified as already covering it.
- [ ] `npm run typecheck`, `npm run test:safety` and `npm run build` run, results recorded. `npm run smoke` run when sidecars are present, otherwise marked `Not run` with the reason.
- [ ] Platform-specific or hardware checks either executed or explicitly marked unverified.
- [ ] Recording integrity, offline operation, cancellation, privacy and filesystem containment reviewed as relevant.
- [ ] Migration appended (never edited) and recovery tested if the schema changed.
- [ ] `README.md` and `CLAUDE.md` updated together when a module boundary, dependency or documented decision changes.
- [ ] No unrelated edits, secrets, real private data, or unexpected dependency or license changes.
- [ ] `docs/implementation-progress.md` updated with status and evidence.

### Implementation report template

```markdown
## Task: <ID> — <title>
- Status: Complete | Partial | Blocked | Not applicable
- Baseline commit / branch:
- Verified finding and source locations:
- Changes made (files and rationale):
- Tests added:
- Commands run and results:
- Benchmark before/after (if applicable):
- Migration / privacy / compatibility effects:
- Unverified scenarios and remaining risks:
- Follow-up tasks:
```

## 15. Coding-agent kickoff prompt

> Read `SONASCRIBE_IMPLEMENTATION_PLAN_REV2.md`, then `CLAUDE.md`, `README.md` and `docs/implementation-progress.md`. Ignore revision 1 — this file supersedes it. Check `git status` first: there is uncommitted work, and §3 lists what has already landed and what the previous revision got wrong. Treat findings as hypotheses to verify against the current source, and treat §3's "already built" list as authoritative — do not redesign `job-queue.ts`, the `audio-chunks.ts` ownership marker, Electron's existing hardening, or the crash recovery in `repair-paths.ts`. Start at PR 01 and work the §13 sequence. Add focused tests to `scripts/tests/`, preserve existing user data and IPC contracts, and run `npm run typecheck`, `npm run test:safety` and `npm run build`. Never delete the sole original recording. Nothing in §11 is scheduled — do not start it. Update `docs/implementation-progress.md` with evidence per task, and stop at the Phase 1 gate for review. Do not push or publish without explicit authorization.

---

**Revision 2 note.** Revision 1 was written from a static audit that was never re-checked against the tree. Eleven of its thirteen findings were real. It also missed the entire diarization subsystem and its third sidecar family; missed that `job-queue.ts`, the ownership-marker pattern, the crash-recovery path and most Electron hardening already existed; overstated REC-04's live risk (the dangerous function was dead code) while understating its design flaw (the user's own folder is the media root); understated RAG-01 (`NaN` scores and a `RangeError`, not just cross-space comparison) and REC-02 (an uncaught main-process exception, not just ignored backpressure); and scheduled roughly four times the work the defect list justifies. This revision corrects all of that. It remains a proposal validated against source, not against running hardware: capture behavior, GPU backends, disk-full, macOS support and migration from a real library are still unverified.
