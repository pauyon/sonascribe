# Rewriting SonaScribe in Rust + Tauri

## Context

SonaScribe is a shipped Electron app (v1.3.1) of ~22,100 lines of TypeScript
across 131 files:

| Area | Files | Lines |
|---|---|---|
| `src/renderer/src` | 53 | 9,778 |
| `src/main/services` | 45 | 7,117 |
| `src/main/db` | 12 | 2,322 |
| `src/shared` | 8 | 1,626 |
| `src/main/ipc` | 2 | 503 |
| `src/main/windows` | 2 | 112 |
| `src/preload` | 2 | 65 |

This plan covers replacing the Electron shell and the whole main process with
Rust + Tauri 2, keeping the React renderer. It is a rewrite of a working app,
not a refactor, and the subsystem it puts most at risk — live capture and
mixing — is the one `README.md` and `CLAUDE.md` record as hardest-won. Read
the recommendation and Phase 0 before costing the rest.

### Why this might be worth doing

- **Bundle and memory.** Electron ships Chromium; Tauri uses the OS webview
  (WebView2 on Windows, WKWebView on macOS). Installers typically drop from
  well over 100 MB to tens of MB, with a lower idle footprint.
- **The backend is already doing systems work.** WAV writing with an RF64
  switch, crash repair, peak scanning, process supervision and a job queue are
  Rust's home ground, and they are currently spread across Node and a browser
  audio worklet.
- **One language for the parts that matter.** Today the capture graph lives in
  the renderer, the writer in main, and the contract between them in a third
  place.

### Why it might not be

- **Mixing is currently free, and would stop being free.** Mic and system audio
  are two `MediaStream`s connected to one `AudioWorkletNode`; connecting two
  sources to one node input sums them, and the shared `AudioContext` resamples
  both to a single rate. That hides a real problem: two physical devices run on
  independent clocks and drift. In Rust you own device enumeration, loopback,
  resampling, drift compensation, buffering, and the entire capture supervisor
  (stall detection, re-acquire, device-disappeared handling).
- **One rendering engine becomes two.** Chromium is Chromium on both platforms
  today. WKWebView and WebView2 differ, and those differences become app bugs.
- **A compile-time guarantee is lost by default.** The mapped `Handlers` type
  over `ApiSchema` makes a missing IPC handler a compile error. Nothing in Tauri
  gives that for free; it has to be rebuilt (see Phase 1).
- **It buys no new user-facing capability.** Every feature in the matrix below
  already works.

## Recommendation

Do **not** start Phases 1-10 on the strength of this document. Run **Phase 0**,
a standalone capture spike with no UI, and treat it as a go/no-go gate. It is
roughly 5% of the work and carries most of the risk. If Phase 0 fails on macOS,
the rewrite either ships a Swift helper process — which undercuts the "no second
runtime" argument — or does not ship on macOS.

If the driver is bundle size or memory specifically, say so in the PR: there are
cheaper interventions in the Electron app, and they should be priced against a
rewrite before the rewrite starts.

## Subsystem map

| Subsystem | Today | In Rust/Tauri | Risk |
|---|---|---|---|
| Mic capture | `getUserMedia` ladder in `capture.ts` | `cpal` input stream | Medium |
| System audio | Electron `desktopCapturer` + `getDisplayMedia` | Platform-split, see below | **High** |
| Mixing + resample | One `AudioWorkletNode` sums; `AudioContext` resamples | Hand-rolled sum + `rubato`, with drift compensation | **High** |
| Capture supervisor | `replaceSource`, stall polling, re-acquire | Rebuilt against `cpal` error callbacks | **High** |
| WAV write / RF64 / repair | `wav-writer.ts`, `wav.ts`, `wav-repair.ts` (417 lines) | Direct port; byte-for-byte format tests | Medium |
| Database | `node:sqlite`, 12 files, 16 migrations | `rusqlite` (bundled SQLite) | Low-Medium |
| Sidecars | ffmpeg, whisper-cli, parakeet-cli, sherpa-onnx | `tauri-plugin-shell` sidecars (target-triple names) | Medium |
| Media streaming | `sonascribe-media://` protocol handler | `register_asynchronous_uri_scheme_protocol` + Range | Medium |
| IPC contract | `ApiSchema`/`EventSchema` + preload allowlist | `tauri-specta` or `ts-rs` codegen | Medium |
| Renderer | React 19 + react-router 7 | Unchanged; `lib/api.ts` swapped, `capture.ts` deleted | Low |
| Ollama client | `fetch` + NDJSON | `reqwest` + NDJSON | Low |
| Logging | `electron-log` via `console` override | `tracing` + file appender; renderer forwards over a command | Low |
| Windows | main + mini recorder | Tauri multiwindow | Low |
| Packaging | electron-builder NSIS/DMG | Tauri bundler; rewrite `release.yml` | Medium |
| Peaks | `peaks.ts` in main | Rust | Low |

### System audio, concretely

This is the decision the rewrite turns on, and it is not symmetric across
platforms.

- **Windows.** `cpal` enables WASAPI loopback when you build an *input* stream
  on a *render* endpoint — it sets `AUDCLNT_STREAMFLAGS_LOOPBACK` for you. This
  is the straightforward path. It captures the default render device's whole
  output; per-application capture is not exposed.
- **macOS.** `getDisplayMedia` in WKWebView is unreliable under Tauri (field
  reports of `NotAllowedError`, permission-prompt bugs, and behaviour varying by
  OS and wry version), so the browser path that Electron uses is not available.
  Two native options:
  - **ScreenCaptureKit** (macOS 13+) via the `screencapturekit` crate — needs
    Screen Recording permission and shows the orange recording indicator; there
    is no entitlement that grants it.
  - **Core Audio process tap** (macOS 14.2+) — no Screen Recording permission
    and no orange dot, but the API is Swift-first; the Rust routes are
    `objc2-core-audio` bindings or a Swift helper that streams PCM to Rust.
  - `cpal`'s own CoreAudio loopback requires macOS 14.6+, which is a narrower
    floor than this app currently supports.

Pick one before Phase 0, and make the permission story explicit: the tap avoids
the recording indicator, which matters for an app whose pitch is that nothing
leaves the machine.

## Compatibility requirement

A v1.3.1 user who installs the Rust build must see their existing library. That
means the same SQLite schema and the same 16 migrations with the same numbering,
the same on-disk layout from `paths.ts`, and the same media file locations. The
migration runner is ported, not redesigned, and Phase 2 is not done until a copy
of a real profile database opens unchanged.

## Phases

### Phase 0 — capture spike (go/no-go gate)
- [ ] Standalone Rust binary, no UI: enumerate devices, open mic + system audio
- [ ] Windows: WASAPI loopback via `cpal` input stream on a render endpoint
- [ ] macOS: chosen path (ScreenCaptureKit or Core Audio tap) producing PCM
- [ ] Sum both sources to one stream, resampling to a single rate
- [ ] Write a WAV; confirm both sources are audible and in sync
- [ ] **60-minute take**: measure drift end-to-end, document the number
- [ ] Unplug the mic mid-take; confirm recovery without losing the file
- [ ] Silent-source case distinguishable per source (the level-meter guarantee)
- [ ] Write up results; decide go/no-go in the PR before Phase 1

### Phase 1 — skeleton and the IPC contract
- [ ] Tauri 2 app shell, main window, existing React renderer mounted
- [ ] `tauri-specta`/`ts-rs` generating TS types from Rust commands and events
- [ ] Prove the generated contract fails to compile when a handler is missing
- [ ] Port `lib/api.ts` to `invoke`/`listen`; one channel working end to end

### Phase 2 — data layer
- [ ] `rusqlite` with bundled SQLite, WAL mode
- [ ] Port the migration runner; migrations 1-16 unchanged in number and effect
- [ ] Port `db/` (recordings, transcript, speakers, chunks, settings, notes, …)
- [ ] Open a copy of a real v1.3.1 profile database and diff the schema
- [ ] Confirm `json_extract` works (the library summary join depends on it)

### Phase 3 — recording
- [ ] Capture subsystem from Phase 0, wired to commands and progress events
- [ ] Port the WAV writer: RF64 switch at 4 GiB, reserved `ds64` slot
- [ ] Port crash repair for an unfinished header
- [ ] Port the watchdog and the silent-take verification warning
- [ ] Mini recorder window, with pause state shared between windows

### Phase 4 — playback
- [ ] `sonascribe-media://` scheme with HTTP Range, so seeking works
- [ ] Peak computation in Rust, sent over IPC
- [ ] Waveform and player verified against a long file

### Phase 5 — import and ffmpeg
- [ ] ffmpeg as a Tauri sidecar; normalize to WAV; serial queue
- [ ] `resampleForAsr` as its own 16 kHz path, distinct from the 48 kHz format

### Phase 6 — transcription
- [ ] whisper-cli and parakeet-cli sidecars behind one options/result shape
- [ ] Silence-aware chunking and the worker pool for Parakeet
- [ ] Job queue with abort, progress, and mid-job page loads
- [ ] Model download/inventory with resume

### Phase 7 — speaker detection
- [ ] sherpa-onnx diarizer sidecar + the two bundled ONNX models
- [ ] Word-level merge against the transcript
- [ ] Speaker rows keyed by cluster index; rename survives re-running

### Phase 8 — knowledge base
- [ ] Ollama client over `reqwest`, including NDJSON streaming for Ask
- [ ] **Set `num_ctx` explicitly** — do not inherit Ollama's 2,048 default
- [ ] **Split oversized utterances when sectioning** so a section fits the window
- [ ] Chunking, embeddings, cosine search, notes, citations

### Phase 9 — packaging and release
- [ ] Tauri bundler: NSIS and DMG; signing
- [ ] Rewrite `.github/workflows/release.yml`; keep the draft-release behaviour
- [ ] Sidecar fetch script reworked for target-triple naming

### Phase 10 — parity and cutover
- [ ] Port `scripts/smoke.mjs` equivalents; every IPC-reachable behaviour covered
- [ ] Port the safety tests
- [ ] Side-by-side parity pass against v1.3.1 on both platforms
- [ ] Update `README.md` and `CLAUDE.md` to describe the Rust architecture

## Carry over, do not re-derive

- **Do not gate mic acceptance on a flaky readiness signal.** In Electron this
  was `track.muted`, which read `true` on devices that were capturing fine; the
  gate threw away working streams and silently switched to the default device.
  `cpal` has no `muted`, but the lesson transfers: accept the stream, supervise
  it from real samples.
- **Spawn-per-call sidecars stay run-to-completion.** Don't introduce a
  long-lived local server except deliberately, lazily started and kept.
- **Two truncation bugs found in the Electron app should be fixed in the port,
  not reproduced**: Ollama's default context window silently discards an
  oversized section (measured: 2,050 of 5,124 tokens), and the reduction pass is
  bounded by characters against a token ceiling.

## Sources for the capture claims

- cpal WASAPI loopback: <https://github.com/RustAudio/cpal>, <https://github.com/RustAudio/cpal/pull/339>
- `getDisplayMedia` under Tauri/WKWebView: <https://github.com/webrtc-rs/webrtc/discussions/233>
- ScreenCaptureKit bindings: <https://crates.io/crates/screencapturekit>
- Core Audio process taps and the cross-platform wrapper: <https://github.com/s0d3s/capture-system-or-process-audio>, <https://dgrlabs.co/blog/2026-04-25-capturing-system-audio-on-macos-in-2026.html>

These are crates, issues and blog posts rather than vendor documentation; verify
against current crate releases and WebKit notes at the start of Phase 0.
