# SonaScribe implementation progress

## Recording notes

[Recording notes](recording-notes-plan.md) now have a first version: Ollama
generates a saved summary and verified key points beside the transcript.
Suggested actions and broader Insights remain deferred. The
[long-recording latency audit](benchmarks/notes-long-latency-audit.md) measures
the current serial generation path and records remaining performance and
coverage work.

## Follow-up fixes — 2026-12-10

- **Transcript playback follow:** Reproduced by editing a timed word through IPC: the old handler deleted all 19 timed words. The edit now keeps exact spans for one-for-one word corrections, estimates spans around insertions/deletions, and supplies approximate timing for older edited lines with no stored words. The returned words still follow playback, and speaker detection sees the corrected text. Four focused alignment tests pass.
- **Saved microphone on Windows:** Reproduced with a delayed first `getUserMedia` call: the Record screen displayed the saved named mic but first requested the system default, and an in-flight open dropped the saved-device retry. Monitoring now waits for saved settings and retries a choice made during an open. The live smoke check confirms the first request carries the saved device ID.
- Verification on a disposable Windows profile with pinned Whisper and Parakeet models: `npm run test:safety` **37/37**, `npm run build`, and Electron smoke **102/102**, including a playback highlight assertion for the corrected word. Physical microphone behavior still needs a real-device check on the affected Windows setup.

## Revision 2 implementation report — 2026-12-09 (current)

Baseline: `main` at `2d7b80e` with the pre-existing modified `package-lock.json` preserved. The tables below supersede the historical checkpoints later in this file. No package was published, no real user library was opened, and no model or recording binary was added to git.

## macOS report — 2026-12-10

The owner reports that `scripts/test-macos-release.sh` finished successfully with no errors. They confirmed this covers the **automated script only**; its manual checklist was not run. The ignored `RESULTS.md` and `environment.txt` were not provided, so the tested commit, macOS version/architecture, individual smoke check and skip counts, and DMG SHA-256 are unknown. Treat this as a user-reported automated pass, not an audited result or release sign-off. A rerun on the current candidate with the result bundle supplied is needed for traceable platform evidence.

| Task | Result and evidence | Remaining acceptance work |
| --- | --- | --- |
| BASE-01/02 | Inventory and Node safety runner added. `npm run test:safety`: 33 passing focused tests. | None for the runner. |
| REC-01 | Quiet, silent and unreadable-peak recordings retain their WAV and show a warning. Silent live IPC case passed smoke. | Real device variety. |
| REC-02 | WAV errors are observed, writes await drain with bounded queues and deadlines, and recoverable partial audio is retained. Injected `ENOSPC` and slow stream tests pass. | Real disk-full and EIO hardware test not run. |
| REC-03 | Worklet flushes the final block with credit-based delivery and stop acknowledgment. Main's 3.5 s acknowledgment deadline covers the renderer's bounded 3 s flush/drain path. Final partial block and saturated-credit tests pass. Real Record screen start/stop saved playable audio in Electron smoke. | Renderer crash during handshake still needs fault injection. |
| REC-04a/b | Automatic media orphan deletion removed. Explicit delete checks a library marker and known filenames. Custom media uses an owned subroot; clean old roots can be adopted, shared old roots migrate known ID directories with verified copies. A 14-migration legacy fixture upgraded to 15, moved its WAV, rewrote its path, and left an unrelated file untouched. Canonical overlap checks reject a relocation target nested through a junction/symlink; fixture passes. | Large interrupted relocation on physical storage. |
| REC-05 | RF64 is used as the compatible one-file alternative after verifying FFmpeg, Whisper, Parakeet, Chromium playback/seek and waveform parsing. New WAVs reserve `ds64`, convert at 4 GiB, and sync once at stop. Header updates retry partial writes. A reduced-threshold test checked exact sample bytes; interrupted RIFF/RF64 repair and truncated-fmt tests passed. A sparse 4 GiB fixture converted and sought near its end in Chromium (74/74 smoke with optional large fixture). | Real uninterrupted recording across 4 GiB on physical storage remains untested. |
| REC-06 | Main Record, mini recorder and native close paths require a deliberate discard action with elapsed time. | Manual mini-window and native-dialog visual check. |
| SEC-01 | Only credential-free HTTPS URLs reach `shell.openExternal`; security tests pass. Search of current logging call sites found no explicit transcript content logging. | Runtime malicious-link probe. |
| SEC-02 | ASR downloads use pinned repository revisions, exact sizes, SHA-256 and strict resume ranges. FFmpeg uses a dated build. All 16 configured assets have locked sizes/digests; extraction rejects path traversal and links, and installed files get integrity markers. The two ONNX downloads now use immutable GitHub asset IDs and fresh GETs matched their pinned SHA-256. NeMo's Apache-2.0 license and the segmentation license are packaged with models; a third-party notices folder ships with each installer. | **Partial:** final redistribution/notice review for ONNX conversion and bundled library dependencies; Mac/Linux archives not fetched here. |
| RAG-01 | Model and chunk-version isolation, aligned BLOB copy, vector shape/finite/norm checks, selected-model index counts. Existing 1.0.6 chunks remain readable under the same algorithm. | Live Ollama model-switch fixture. |
| RAG-02 | Append-only migration 15 adds monotonic transcript revisions. Index replacement checks the revision inside its transaction. Rapid edits debounce and per-recording jobs serialize. Upgrade/revision test passes. | Live out-of-order Ollama fixture. |
| SEC-03 | Retrieved excerpts are JSON data in a user turn, never part of the system instruction. JSX renders answer and transcript as text; adversarial prompt fixture test passes. | Model-output adversarial behavior cannot be guaranteed by prompt text. No model-directed tools exist. |
| AI-01 | Ask has cancel IPC/UI and bounded HTTP requests; embedding batches are capped and malformed responses rejected. Non-loopback Ollama Settings URL warns and asks for confirmation. Loopback mock smoke covered successful cited Ask, cancellation of a hung request, malformed response and oversized input. | Remote URL manual UI review. |
| PERF-01 | The benchmark harness now records validated GPU initialization, word error, ordered timestamps, model-load time, and sampled child RSS. A deterministic 14.6-minute fixture alternates 90 licensed LibriSpeech clips from three speakers. Three-run Whisper tiny.en medians on this Windows RTX 3050 Ti machine were 40.9 s CPU and 20.8 s CUDA, with 6.39% and 6.31% WER; see docs/benchmarks/multispeaker-window-check.md and its JSON reports. | VRAM was not captured. Crosstalk and noise are now covered by a second, degraded fixture (`prepare-hard-fixture.mjs`, 600 ms overlap on every clip boundary plus multi-speaker babble at a measured 15.00 dB SNR); see docs/benchmarks/hard-audio-check.md. **Accented and non-English audio remain Not run** — LibriSpeech test-clean is all English read speech and no other corpus is available here. |
| PERF-02/03 | Settings now accepts CPU, CUDA, Vulkan or Metal helper folders, reports whether the selected helper exists and which backend completed the last job, and offers Balanced or Lower memory Parakeet windows. Runtime verification rejects a merely loaded GPU library and retries CPU. In the 14.6-minute three-speaker app check, Parakeet q4 finished in 76.6 s CPU and 16.9 s CUDA with Balanced windows; In three runs per backend, Lower memory had 78.3 s CPU and 18.4 s CUDA medians; all six jobs used eight windows and retained ordered timestamps. Full Electron smoke passed 108/108 with both ASR models installed. | Partial: no app-managed GPU helper download, full hardware and binary-version probe, RX 7900 XT Vulkan result, macOS Metal result, or VAD comparison. A fixed-cut 500 ms overlap trial stopped up to 34 s early in several windows and was not enabled. Balanced Parakeet app figures are single runs, and equal window counts do not prove equal cuts; no default changed. Since then: Settings probes the display adapters and the helper's own reported whisper.cpp version and ggml backends, so a helper that cannot serve the chosen device is reported before a job runs rather than falling back mid-job; a CUDA-only folder selected as Vulkan is now a stated mismatch. The VAD comparison ran — docs/benchmarks/window-cut-comparison.md — and was **not adopted**: better cut placement is worth 2.3 WER points on the clean fixture and the degraded fixture yields zero amplitude silences at all, but the pyannote pass costs 38.8–40.7 s against a 14–18 s CUDA job. A silero VAD via whisper.cpp's existing `--vad` support is the named follow-up and needs a new pinned asset. Persistent workers are closed as not worthwhile (docs/benchmarks/model-load-cost.md): model load is 4.6% of a CPU job and 34.6% of a CUDA one, and a batched multi-file invocation recovers that without a long-lived process. **Still open:** no app-managed GPU helper download — docs/gpu-helper-redistribution.md finds the NVIDIA redistribution question unsettled and it needs an owner decision — plus the RX 7900 XT Vulkan and macOS Metal runs, which need that hardware. |
| PERF-04 | Shared one-slot native inference gate across transcription/diarization queues; new jobs wait while recording, and thread counts shrink for jobs starting during capture. Cancellation and slot tests pass. | Active already-running process priority and Windows process-tree kill under fault injection. |
| REL-01 | Documented closed-app profile backup/restore. Startup path repair prefers the selected owned root even when an original absolute path still exists; a copied fixture restored with matching WAV hashes and transcript. Portable Library Bundle export now writes v2 checksum manifests last and refuses overwrite; import validates the manifest and WAV, uses exclusive audio placement, resumes matching orphan audio, and commits metadata and transcript together. Isolated Electron fixture verified corrupt hash rejection, interrupted import resume, transaction rollback, matching WAV hash, marker note and transcript. Legacy v1 bundles remain accepted. | Cold-profile restore remains a documented closed-app operation; no scheduled backup or one-click profile overwrite UI. |
| REL-02 | Windows development build, live smoke and an unsigned local x64 NSIS installer built successfully. The package resolves the `win` sidecar directory; 40 packaged binaries, models and notice files matched staged SHA-256 hashes. A macOS automated runner pass was reported by the owner without logs, commit or architecture. Release workflow now has separate Mac arm64/x64 jobs and a Linux x64 AppImage job, with safety tests. Electron, React Router and Undici were patched; production `npm audit --omit=dev` reports zero findings. | Traceable macOS result bundle, manual Mac install/capture/upgrade checks, Linux build and install, signing/notarization and final license notices require those targets and release review. The full development audit still reports 11 moderate transitive packaging findings. |
| REL-03 | README and CLAUDE architecture maps updated. Settings provides a redacted diagnostic report with versions, resource figures and aggregate failure counts, excluding audio, paths and transcript text. Live smoke checked redaction. | Manual clipboard and first-run documentation review. |

Verification: a clean `npm ci`, `npm run typecheck`, `npm run test:safety` (33 tests), `npm run build`, `git diff --check`, `node scripts/fetch-sidecars.mjs --verify-lock` (16 assets), isolated Electron bundle restore, and Windows `npm run smoke` (73/73 after the Electron/React Router updates) passed. The smoke run used `.smoke-cache/post-upgrade/sonascribe` with Chromium's fake media device, never the real user profile. The extra smoke checks cover RF64 playback/seek and invalid capture rate. The ordinary `npm run dist:win -- --publish never` produced an unsigned x64 NSIS installer with icon/metadata editing retained and signing skipped when no certificate is configured. The local installer is `dist/SonaScribe-1.0.6-setup.exe` (SHA-256 `11B421FA1755365EB30841E336BC47CB4CE1C1C9F7EA6650CAD6C88E4E7555FF`). Forty packaged sidecar, model and notice files matched staged SHA-256 hashes. A sparse 4 GiB RF64 fixture was also played and sought near its end in Chromium in an optional 74/74 smoke run before the dependency update. The upgrade, crash and restore fixtures used separate `.smoke-cache` profiles. At the time of this Windows checkpoint, Windows real-device capture, low-disk failure, macOS and Linux were not tested. The pinned CUDA 12.4 CLI was verified locally on RTX 3050 Ti outside the app; see the speech and synthetic benchmark JSON files.

The release gate remains open because real device and failure testing, Radeon/Vulkan verification, macOS/Linux installation, a clean install and installer upgrade, signing/notarization and final third-party redistribution review are incomplete. The remaining tasks are listed as partial rather than marked complete.

The new `scripts/test-windows-release.ps1` full run passed `npm ci`, all 33 safety tests, sidecar lock and fetch, build, isolated bundle restore, 73/73 live smoke checks, and an unsigned NSIS installer. Its result bundle is under ignored `.smoke-cache/windows-release-qa.53a00a07/`; the installer hash above is from that run. A packaged candidate also opened a disposable profile created by the genuine 1.0.5 app and preserved its imported WAV SHA-256 and marker note. This checks profile migration, but not running the installer over an older installation. `scripts/test-macos-release.sh` and the platform handoff guides are committed for external testing, but the macOS script has only passed a Bash syntax check on this Windows host. See `docs/windows-release-test.md` and `docs/macos-release-test.md` for what each result is for and how to report it.

The `smoke-macos-portability` branch was merged into the candidate on 2026-12-10. It adds optional Whisper/Parakeet and speaker-detection smoke checks, a user-selectable speaker count/preset, and a macOS-compatible video fixture. Its commit notes report 87/87 checks with sidecars/models installed and 83/83 with one skip when ONNX models were hidden, but no standalone macOS result bundle was committed; those claims concern the older branch before this merge. On Windows, the combined development runner passed 74/74 with two explicit ASR/speaker skips in a fresh profile. A separate disposable profile with pinned, SHA-256-matching tiny.en and Parakeet q4 models passed **99/99** checks, including both engine transcriptions, speaker detection, a re-detection preserving the speaker name, and rejection of an inherited object property as a speaker preset. The combined candidate still needs a traceable macOS result bundle and manual platform checks.

## Revision 2 checkpoint — 2026-12-09

The active specification is `SONASCRIBE_IMPLEMENTATION_PLAN_REV2.md`. Its deferred cloud AI, MCP, device adapter, extra codec, and structured-notes features are outside this work. Two factual corrections: the old `sweepOrphanedMedia` **was called** by `main/index.ts` before REC-04a removed it, and `audio-chunks.ts` uses a name prefix for temporary directories, not a library-specific ownership marker. The revision's note that REC-01 left `silent` unused was already fixed before this checkpoint.

| Task | Current result | Verification still required |
| --- | --- | --- |
| REC-04b | Custom folders now contain an app-owned `SonaScribe Recordings` subroot with a library-specific marker. Clean legacy roots are adopted in place; shared roots migrate known recording directories. Directory copies are SHA-256 verified before source removal or database path updates. | Electron upgrade from a real 1.0.6 fixture, fresh install, and linked-parent edge cases. |
| REC-02 | The WAV stream now handles `error`, waits for `drain`, caps its internal buffer, and times out stalled writes. Main serializes a bounded capture queue, reports overflow, and retains partial audio on finalization failure. The renderer caps pending IPC deliveries. | Electron slow-disk and disk-full runs; real disk-full is Not run. |
| REC-03 | The worklet uses eight delivery credits, flushes its final partial block on `stop`, and sends an acknowledgment. Main requests flush from the capture window before closing the writer, including stops initiated by the mini window. | Electron capture/stop and renderer-shutdown smoke runs. |
| REC-06 | Record view uses a destructive-action dialog, mini controls use `window.confirm`, and the native close dialog states elapsed time. | Visual/manual verification in both windows. |

Focused checks: `npm run test:safety` passes 12 tests, including ownership, relocation, slow write, injected `ENOSPC`, exact final worklet block, and worklet overflow. `npm run build` passes. The full Electron smoke suite remains Not run because this checkout lacks the Electron executable and FFmpeg sidecar. Phase 1 release gate remains open; REC-05 rollover is next.

## Baseline — 2026-12-09

- Commit `2d7b80ebb45cfcc3e73f0190a70d255d035a10f4`, branch `main`, app `1.0.6`.
- Windows host, Node `24.16.0`, npm `11.13.0`. Installed `electron` package: `42.9.3`. The Electron executable and bundled sidecars are absent from this checkout; installed sidecar versions could not be measured.
- Existing user change at start: `package-lock.json` modified. It was left untouched. No real user library was opened.
- Available scripts: `typecheck`, `build`, `smoke`, `sidecars`, platform packaging scripts. No preexisting unit runner or lint script. The smoke script requires a running Electron app, an isolated `--user-data-dir`, and bundled FFmpeg.
- Architecture: `src/renderer/src/lib/capture.ts` and `routes/Record.tsx` capture PCM; `src/preload/index.ts` bridges typed IPC; `src/main/ipc/index.ts` calls `services/recorder.ts`, `services/importer.ts`, and `db/recordings.ts`; `services/storage.ts` selects the media root. SQLite schema is migrated in `db/index.ts` with 14 migrations in `db/migrations.ts`. Startup repair is in `db/repair-paths.ts`; storage relocation is in `services/storage.ts`.
- Baseline `npm run typecheck`: pass. Baseline Electron smoke: not run because the Electron executable and FFmpeg sidecar are absent.

## Verified audit findings

| Finding | Evidence at baseline | Status |
| --- | --- | --- |
| REC-01 peak-read failure deletes original | `services/recorder.ts` caught a `measurePeak` rejection as zero, then removed the WAV | Fixed in source; smoke pending |
| REC-04 startup orphan sweep deletes unrelated entries | `services/media-cleanup.ts` recursively removed every root entry not in `listRecordingIds`; `main/index.ts` called it at startup | Automatic sweep removed; full ownership and recovery design pending |
| REC-02 stream backpressure | `services/wav-writer.ts` ignored the result of `stream.write`; `routes/Record.tsx` did not await chunk IPC | Confirmed, pending |
| REC-03 partial worklet block | `recorder-worklet.js` flushes only at 4,096 samples; `capture.ts` closes without a flush acknowledgment | Confirmed, pending |
| REC-05 RIFF size limit | `wav-writer.ts` writes 32-bit sizes with no rollover | Confirmed, pending |
| RAG-01 model isolation | `db/chunks.ts` stores model IDs; retrieval isolation needs a focused trace | Pending verification |
| RAG-02 stale reindex | `services/search.ts` asynchronously embeds then replaces chunks with no revision guard | Confirmed, pending |
| AI-01 Ollama timeouts | `services/ollama.ts` uses `fetch` without explicit timeout on several paths | Confirmed, pending |
| SEC-02 floating FFmpeg release | `scripts/fetch-sidecars.mjs` uses `FFMPEG_BTBN_TAG = 'latest'` | Confirmed, pending |
| SEC-02 model integrity | `services/models.ts` checks GGML magic and nonzero size | Confirmed, pending |
| SEC-03 prompt boundaries | `services/answering.ts` places excerpts in a system message | Confirmed, pending |

## REC-01 — preserve recordings on failed validation

- Status: source fix complete; acceptance pending Electron smoke.
- `services/recorder.ts` now stores the WAV, duration, path, and markers for silent or unverifiable takes. It persists a visible warning and skips automatic transcription for those cases. A successful peak check still follows the existing path.
- `services/audio-validation.ts` separates audible, silent, and unknown results. `Record.tsx` opens the saved take, and the library/editor/trim views display the warning.
- `scripts/tests/safety.test.mjs` covers zero amplitude, quiet audio, ordinary audio, read failure, and invalid peak values. The smoke suite now expects a retained silent WAV and warning.
- No schema migration or remote data transfer. Existing recordings and IPC response fields remain compatible.

## REC-04 — stop unsafe automatic deletion

- Status: partial. The startup orphan sweep is disabled. Explicit deletion now removes only `recording.wav` and its peak caches in a UUID directory, after rejecting linked directories. Unknown files and nested folders remain.
- `scripts/tests/safety.test.mjs` covers unrelated root files, nested files, unknown files, invalid IDs, and a linked recording directory.
- Remaining: app ownership marker, quarantine/restore UI and retention policy, conservative relocation with verification and resume, race-resistant canonical containment, representative legacy library fixtures. Existing `storage.ts` relocation still uses copy-then-delete on cross-volume moves.

## Verification

| Command | Result |
| --- | --- |
| Baseline `npm run typecheck` | Pass |
| `npm run test:safety` | 3 tests pass |
| `npm run build` | Pass; includes both TypeScript checks |
| `git diff --check` | Pass after whitespace cleanup |
| `npm run smoke` | Not run: Electron executable and FFmpeg sidecar absent |

The safety tests use fresh OS temporary directories and synthetic bytes. No real recording or live database was used. Hardware capture, disk-full behavior, restart recovery, and migration remain unverified. Phase 1 release gate remains open; next work is REC-02/03 and the remaining REC-04 recovery and relocation work.
