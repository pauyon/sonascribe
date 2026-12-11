# SonaScribe

Local-first audio recorder for Windows and macOS. Record microphone and
system audio — mixed together into one file — or import an existing file, and
play it back. Optionally transcribe a recording with a locally-run Whisper or
Parakeet model. Recording, import, playback, and transcription run on device.
The optional Knowledge Base uses a user-installed Ollama server; its default
address is local, and a custom network address sends questions and excerpts
to that server.

To get started, install the app, record from the Record screen or import an
audio file, then choose and download a transcription model in Settings. Open a
recording to play it, edit its timestamped transcript, and detect speakers.
For search and Ask, install and run Ollama separately, choose embedding and
chat models in Settings, then index the library. Model downloads need internet;
the configured models work offline afterward when Ollama is local.

## Commands

```bash
npm run sidecars   # download ffmpeg + whisper-cli/parakeet-cli into resources/bin/ (run once after clone)
npm run dev        # dev server with HMR
npm run build      # typecheck + production build
npm run typecheck  # both tsconfig projects
npm run test:safety # focused recording/storage/integrity/retrieval tests
npm run start      # run the production build
npm run smoke      # end-to-end test against a running app (see below)
npm run dist:win   # NSIS installer
npm run dist:mac   # DMG
```

Repeatable release and development checks are in
[`docs/windows-release-test.md`](docs/windows-release-test.md) and
[`docs/macos-release-test.md`](docs/macos-release-test.md). Each runner uses
a disposable app profile and writes a result bundle for another tester or
agent to review.

### Smoke test

`scripts/smoke.mjs` drives the **live renderer** over the Chrome DevTools
Protocol and exercises the real preload → ipcMain → SQLite/ffmpeg path,
including the security boundaries. It needs the app running with a debugging
port:

```bash
npx electron . --remote-debugging-port=9222 --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --user-data-dir="<scratch dir>"
npm run smoke
```

## Packaging

```bash
npm run icon        # regenerate build/icon.png
npm run sidecars    # fetch ffmpeg for the CURRENT platform
npm run dist:win    # NSIS installer  -> dist/SonaScribe-<version>-setup.exe
npm run dist:mac    # DMG (host architecture) -> dist/SonaScribe-<version>-<arch>.dmg
npm run dist:linux  # AppImage
```

For a local unsigned Windows package, use
`npm run dist:win -- --publish never` after `npm run sidecars`. The build keeps
icon and version editing and skips signing when no certificate is configured.

Each platform must be built **on** that platform, and `npm run sidecars` must
be run there first — ffmpeg is native and is not cross-fetched by default
(`--os mac` can stage it, but signing still requires a Mac).

### CI release

`.github/workflows/release.yml` builds Windows, macOS arm64/x64, and Linux x64 on a pushed `v*.*.*`
tag (or manually, via workflow_dispatch against an existing tag) and attaches
the installers to a **draft** GitHub Release — nothing goes public until it's
reviewed and published by hand. No Authenticode or Apple notarization
credentials are wired in yet, so both builds are unsigned: Windows shows a
SmartScreen warning, and macOS Gatekeeper blocks the app outright, the same
tradeoff described in the macOS section below. Add `CSC_LINK` /
`CSC_KEY_PASSWORD` (Windows) or `APPLE_ID` / `APPLE_APP_SPECIFIC_PASSWORD` /
`APPLE_TEAM_ID` (macOS) as repo secrets and wire them into the workflow's env
when signing is ready — `electron-builder.config.cjs` already switches on
their presence.

### macOS — read before releasing

This has been configured but **never built or run** — development was on
Windows. Expect to debug it.

1. **Notarization is mandatory, not cosmetic.** The app requests microphone and
   audio-capture permission; without notarization Gatekeeper blocks it, and the
   failure is silent at the permission layer rather than a visible error. Set
   `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` — the build
   config enables notarization only when all three are present, and warns
   loudly when they are not.
2. **Verify the three usage-description keys survive into Info.plist**:
   `NSMicrophoneUsageDescription`, `NSAudioCaptureUsageDescription` and
   `NSScreenCaptureUsageDescription`. Missing the audio-capture key breaks
   system audio with no fallback.
3. ffmpeg has no LGPL macOS build published, so `fetch-sidecars.mjs` uses the
   GPL build from ffmpeg-static there. Review that obligation before shipping
   the macOS build commercially.

Auto-update is deliberately not configured: it needs a release server and an
update channel, which is a distribution decision rather than a build one.

## Architecture

```
src/
  main/       Node side: window, SQLite, IPC handlers, the recorder, importer, transcription
    db/       all SQL lives here — migrations + repositories
    services/ recorder.ts (WAV writer), importer.ts (ffmpeg normalize),
              peaks.ts, media-cleanup.ts, storage.ts (where recordings live, and relocating them),
              whisper.ts/parakeet.ts (transcription engines), models.ts (ASR model downloads),
              jobs.ts (transcription queue), ollama.ts/chunking.ts/search.ts/answering.ts
              (knowledge base: embed, chunk, retrieve, answer via a user-installed Ollama)
  preload/    the only renderer↔main bridge; allowlists channels
  shared/     types + the IPC contract both processes compile against
  renderer/   React UI — Library, Record, Settings (incl. transcription models and the
              knowledge base), the recording detail view (playback + transcript + Ask),
              the library-wide Ask screen, the dedicated trim editor
resources/bin/<platform>/   ffmpeg/whisper-cli/parakeet-cli binaries (git-ignored)
```

See `CLAUDE.md` for a fuller module map and the AI-assisted testing recipe.

### Decisions worth knowing

**Mic and system audio are mixed in real time by the Web Audio graph itself,
not by ffmpeg.** Connecting two `MediaStreamAudioSourceNode`s to the same
`AudioWorkletNode` input sums them automatically — standard Web Audio fan-in
— so the worklet that writes PCM to disk needs no idea how many sources feed
it. `lib/capture.ts` opens **three** nodes per recording: a combined one
(what actually gets written) plus one monitoring-only node per source, purely
so the level meters and "test your mic" feature can still tell a silent
microphone apart from silent system audio even though the file on disk is
already mixed.

**Recording writes raw PCM, never MediaRecorder.** An AudioWorklet
(`public/recorder-worklet.js`) reads the graph directly at the hardware's own
sample rate and streams 16-bit PCM blocks to the main process, which owns the
`WavWriter`. No WebM/Opus encode-and-decode round trip losing quality on the
way, and capturing at the hardware rate rather than downsampling means a good
microphone is never thrown away at the door. The worklet is served from
`public/` rather than a blob: URL because the renderer's CSP is
`script-src 'self'`, which applies to worklet modules too.

**SQLite is Node's built-in `node:sqlite`,** not better-sqlite3 — zero native
dependencies, no `electron-rebuild`. The driver surface used is deliberately
tiny and confined to `src/main/db/`.

**The IPC contract is one interface.** `src/shared/ipc.ts` defines every
channel; the preload allowlist, the main-process handler map and the
renderer's typing are all derived from it. Adding a channel on one side
without the other fails to compile.

**Audio reaches the renderer over a custom `sonascribe-media://` scheme, keyed
by recording id** — never a filesystem path. `sonascribe-media://source/<id>`
is the only route; the main process looks the id up in SQLite. Path traversal
is removed as a category rather than sanitised, and `webSecurity` stays on.
The handler implements HTTP range requests itself; `net.fetch` on a `file://`
URL ignores `Range` and always answers 200, which makes Chromium treat the
stream as non-seekable.

That scheme works from `<audio src>` but **not** from `fetch()` — Chromium
blocks cross-origin fetches to custom schemes outright. Waveform peaks
therefore get computed in the main process and sent over IPC, which is the
better design anyway: a two-hour recording is ~230 MB of PCM.

**Sidecar binaries are fetched, not committed.** `npm run sidecars` downloads
ffmpeg (normalizing an imported file to WAV; a live recording never touches
it — mixing happens in the browser's own audio graph, straight to disk) plus
whisper-cli/parakeet-cli (transcription) per platform. Windows and Linux use
BtbN's LGPL ffmpeg builds and whisper.cpp's own prebuilt CLI releases (which
bundle both whisper-cli and parakeet-cli together); no LGPL macOS ffmpeg
build is published, so macOS uses the GPL build from ffmpeg-static, and
whisper.cpp publishes no macOS CLI at all — `fetch-sidecars.mjs` prints
Homebrew/build-from-source instructions there instead, and the sidecar
resolver's PATH fallback is what actually picks either up. Every sidecar is
invoked as a separate process and never linked, but review the ffmpeg
licensing note before shipping macOS commercially.

**Automatic gain control is always on for the primary mic request; echo
cancellation and noise suppression are off by default and each independently
toggleable.** All three route the microphone through Chromium's WebRTC audio
processing module, and it's echo cancellation specifically that gives a
recording its "on a call" character — worth enabling only for a laptop mic
with sound coming from its own speakers, where it stops the far end being
recorded twice. AGC has no such downside on its own and no off switch there:
a quiet input device with nothing compensating can lose a recording's audio
outright, which costs far more than the fidelity AGC trades away. But the APM
pipeline AGC pulls in is also the more fragile path when a device is shared
with a conferencing app — see the fallback ladder below.

**A rejected mic request gets three tries, not one — but a *resolved* stream
is never second-guessed.** `lib/capture.ts`'s `requestMicStream` is a ladder:
the requested device with normal processing, then the same device with
everything (including AGC) stripped, then the system default device likewise
stripped — advanced only by a **thrown** error (`OverconstrainedError` from a
saved device id that's gone, `NotReadableError` from a device another app
holds exclusively). `track.muted` on a stream that *did* resolve is
deliberately not treated as failure, even though a conferencing app (Teams,
Zoom, …) already holding the device is the classic way to end up with a
resolved-but-silent track — an earlier version of this ladder rejected on
`track.muted` too, and it was a real regression: that flag can read `true`
for longer than expected on a device that's actually capturing fine (shared
with another app or not), so gating acceptance on it threw away working
streams — on the last rung, silently switching to the system default
device, a different piece of physical hardware than the user was speaking
into. **Never gate mic acceptance on `track.muted` at acquisition time.** A
track that resolves live but is genuinely silent is instead caught from real
measured audio over real time — see the next paragraph — evidence, not a
flag. Each acquisition attempt is still logged (`console.info`, so it lands
in `logs:read`) with the track's `readyState`/`muted`/`getSettings()`, since
that's what actually confirms which failure mode a real call hit.

**The capture graph is supervised for as long as it's open, not just opened
once.** Previously `lib/capture.ts` wired sources into the combined
`AudioWorkletNode` exactly once at mount and never looked at them again — a
device that disappeared mid-recording (an interface being unplugged, most
concretely) killed the take silently, with no code path able to notice or
recover before Stop. `CaptureSession` now exposes `replaceSource`, and
`routes/Record.tsx` runs a supervisor for the life of the session: a
source's track firing `ended`/`mute`, or staying silent through its full
grace period, re-acquires just that source in place. Separately, a stalled
`AudioContext` — the signature of its bound output device disappearing,
since an audio interface usually supplies both input and output — is caught
by polling the combined node's own block cadence (the one heartbeat that
reflects the graph's audio thread actually running) rather than
`context.state`, which doesn't reliably reflect a stalled render thread.
`context.resume()` is tried first; if that doesn't restore the heartbeat,
the whole graph is rebuilt and pinned to the original context's sample rate
(`new AudioContext({ sampleRate })`), since the WAV header was already
written at that rate and an unpinned rebuild falling back to a different
output device could shift playback speed for everything recorded after the
gap. `services/recorder.ts::writeChunk` pads a late-arriving chunk with
silence first, so a recovery's gap moves nothing after it out of position —
without that, a dropout would silently desync every marker and transcript
timestamp past it, the same way `stopRecording`'s already-derives-duration-
from-bytes-written would otherwise mask it.

**Where recordings' media lives is user-configurable, but the database never
moves.** `db/settings.ts` stores just a pointer (a folder path, or null for
the default `<userData>/media`); a newly chosen folder gets a dedicated
`SonaScribe Recordings` subfolder with a library ownership marker. A clean
existing 1.0.6 folder can be adopted in place. `services/storage.ts` is the only module
that reads it and the only one allowed to change it, since changing it means
physically moving every recording's file, verifying the copy, and rewriting its `source_path` —
not just flipping a setting. Landing back on the default folder clears the
pointer to null rather than storing that path explicitly, so a future change
to what "default" means (e.g. a moved `userData` directory) keeps tracking
dynamically instead of freezing at whatever it resolved to on the day it was
set. Relocating rejects a folder nested inside (or a parent of) the current
one, and refuses outright while a recording is in progress — the recorder
holds an open file handle under the current root, and moving the directory
out from under it would corrupt or lose that recording.

**A recording that captured no sound is retained with a warning.**
`services/recorder.ts::stopRecording` reads back the peak level of the
written file before finalizing; system-audio loopback with nothing playing
produces a full-length file of digital zeroes, which byte count alone would
not catch. If the read-back check fails, the file is also retained for review.
Startup leaves media without a database row in place for manual recovery.

**Long live recordings stay one playable WAV.** The writer reserves an RF64
header slot when it starts and converts a RIFF WAV to RF64 if the PCM passes
the 4 GiB RIFF limit. The same recording ID and timeline continue; playback,
waveform peaks, export and transcription keep using the one file. Startup
repairs an interrupted RIFF or RF64 header from the bytes on disk. A single
sync when recording stops makes the final header durable without syncing
every audio block during capture.

**Transcription, speakers, and the knowledge base all came back, reusing the
original schema.** This app used to transcribe, diarize speakers, answer
questions about a transcript (offline RAG via a bundled llama.cpp), and
capture screenshots during a recording, before all of that was stripped down
to a plain recorder. Transcription, speaker diarization, and RAG (now against
a user-installed Ollama instead of a bundled model — see below) have all
since been added back on top of the stripped-down recorder, reusing the
schema that stripping left behind rather than re-deriving it: `utterances`/
`words` (`db/transcript.ts`), `speakers` (`db/speakers.ts`), and
`chunk_embeddings` (`db/chunks.ts`) are all active again. `tracks`,
`voice_profiles`, and `screenshots` remain unreferenced — the multi-track
recording and screenshot-capture features they supported haven't come back.
See `db/migrations.ts` for the full history.

**Transcription runs two possible engines, both native CLI sidecars —
whisper.cpp for Whisper models, `parakeet-cli` (same whisper.cpp project) for
NVIDIA's Parakeet TDT.** No Python anywhere, matching how ffmpeg is the only
other sidecar. Models are GGML files, 78 MB to 1.6 GB, downloaded on demand
(never bundled) to `<userData>/models/` with resumable HTTP downloads and a
size, SHA-256, and magic-byte checks — `shared/models.ts` is a
short, curated catalogue rather than the full upstream model zoo, so picking
one doesn't require already knowing what a quantized GGML file is.
An unchanged model's successful integrity check is cached for the app session
using its file identity, size and change times; a changed file is hashed again.
whisper.cpp handles arbitrarily long audio internally and reports real
progress; Parakeet's CLI does neither — its memory grows with input length
(a 2h25m file measured 20.8 GB resident) and it prints no progress at all —
so `services/audio-chunks.ts` splits long audio into silence-aware windows
whose size is capped by available memory (`audio-chunk-plan.ts`). The splitter
limits concurrent FFmpeg processes, and `parakeet.ts` runs a small worker pool
over the windows, which is also what
turns "no progress" into a real, incrementally-climbing percentage.
GPU builds can be chosen in Settings by selecting a processing device and a
folder containing the corresponding `whisper-cli` and/or `parakeet-cli` plus
their native libraries. Automatic tries the platform's default accelerator
(CUDA on Windows, Metal on macOS, Vulkan on Linux) when a folder is set;
otherwise it uses CPU. The earlier Windows
`SONASCRIBE_EXPERIMENTAL_CUDA_DIR` trial remains available when no folder is
chosen. `services/asr-backend.ts` checks the selected accelerator actually
initialized; either engine retries the standard CPU helper if it fails. Before a
job runs it also asks the helper what it is: `whisper-cli --version` reports the
whisper.cpp version, and both CLIs print the ggml backends they load, so a helper
built from a different release or without the chosen backend is reported as a
mismatch rather than failing mid-job. The display adapters are probed too, so
choosing CUDA on a machine with no NVIDIA device says so instead of silently
falling back. A failed probe is not read as absent hardware. Settings shows that
report, the helper's version and which backend completed the last
transcription. A Lower memory profile caps Parakeet windows at three minutes;
Balanced remains the default. CPU only passes the CLIs' `--no-gpu` flag. Normal installs use the pinned CPU
build on Windows and Linux. Pipeline stage timings are logged without
audio paths or transcript text; see `docs/benchmarks/README.md` for the
reproducible speech comparison, including a three-speaker 14.6-minute fixture. A
transcript is stored as `utterances`/`words`; `TranscriptPanel.tsx` groups a
long utterance's words into ~160-character paragraphs for display (split
only at sentence ends) without touching the stored row, so one five-minute
monologue doesn't render as an unbroken wall of text under a single
timestamp.

Correcting a transcript word keeps its original playback timing when the
word count stays the same. Added or removed words receive estimated timing
between unchanged words, so word-by-word follow-along remains available.
Lines edited in older versions regain approximate highlighting from their
utterance time range without rewriting the saved transcript.

**Speaker detection takes its options per run and remembers nothing.** How
many people are on a recording is the one input the diarizer cannot work out
and the user can, so `speakers:detect` accepts a count (or a
`SpeakerSplitting` preset to lean on when the count is unknown) and the
Editor's overflow menu offers both; omitting them runs the `balanced` preset,
which is what the header button's one-click detection does. The count is an
exact target rather than a ceiling — asking for more people than are talking
splits one of them across the surplus clusters — so the menu names plain
counts and nothing infers a count on the user's behalf.

None of it is persisted, deliberately. A *global* "last used count" would be
wrong by construction: a headcount belongs to a recording, not to the app, so
detecting a two-person interview and then opening a five-person meeting would
silently merge three people into one. Per-recording storage would be
defensible as provenance, mirroring the `model_id`/`language` columns that
already record what produced a transcript, but nothing yet reads it: startup
repair marks an interrupted detection `failed` for the user to act on rather
than re-queueing it (`db/repair-paths.ts`), and no other path re-runs
detection on its own, so a column added today would be dead schema of exactly
the kind `tracks`/`voice_profiles`/`screenshots` already are. Two changes
would reverse this: a library-wide "re-detect everything" like the knowledge
base's reindex, or re-detection triggered by transcript edits. Either makes
the options an input the *app* supplies rather than the user, at which point
they have to be stored per recording, and that is the time to add the column
— together with the affordance that displays it.

**The knowledge base talks to a user-installed Ollama, never a bundled
model.** Every other model this app uses (Whisper, Parakeet) is fetched and
managed by the app itself, to a resumable download in `<userData>/models/`.
Ollama is the one exception: `services/ollama.ts` is only ever an HTTP client
against whatever the user already has running (`http://127.0.0.1:11434` by
default, editable in Settings), the same way the earlier, since-removed RAG
feature ran its own bundled `llama-server` — except here there's no process
to spawn or manage, since Ollama runs on its own. "Not running" is a normal,
common state throughout, not an error condition: Settings shows "not
detected," and indexing/answering both no-op or degrade cleanly rather than
throwing. A non-loopback Ollama URL sends questions and transcript excerpts to
that host; Settings makes this boundary visible. Retrieval itself uses —
transcripts are chunked (`services/chunking.ts`, ~800 characters, split at
sentence boundaries using real word timings) and embedded once at index time
(triggered after every write that changes a recording's utterances — a fresh
transcription, a speaker-merge rewrite, or a hand edit — via
`services/search.ts`'s `triggerReindex`); a question is embedded the same
way and ranked against every stored chunk by cosine similarity in plain JS,
no vector database, since personal-scale transcript data doesn't need one.
Index writes check the transcript revision and model before committing; search
only compares vectors from the selected model and chunk version. Ask requests
have a cancel action and a bounded timeout. Retrieved transcript excerpts are
untrusted data in the user message, never instructions in the system message.
The one real difference from before: retrieval can now span every indexed
recording, not just the one currently open, which is what backs the
library-wide Ask screen (`routes/Ask.tsx`) alongside the per-recording panel
on `Editor.tsx`.

**Logging persists to a file, because a packaged build has no terminal.**
`src/main/log.ts` calls `electron-log`'s `Object.assign(console, log.functions)`
once at startup, so every existing `console.log`/`warn`/`error` call — no
rewriting needed — writes to `<userData>/logs/main.log` as well as the
terminal. An uncaught exception or unhandled rejection is logged the same way
and then exits the process, preserving the crash-on-fatal-error behavior Node
had by default rather than quietly limping on in an untested state. The
Record screen's "View logs" link (`LogViewer.tsx`) reads the file over IPC
(`logs:read`) into a read-only textarea with a copy-to-clipboard button, so a
user hitting a problem can hand over diagnostics without being asked to go
find a file path themselves.
Settings also offers "Copy safe diagnostics": a structured report of versions,
sidecar availability, resource statistics and aggregate failure counts. It
contains no recording paths, titles, audio, transcript text or raw logs.

## Backup and restore

For a portable in-app backup, open Library → Export Library Bundle and choose
an empty destination folder. The export writes one folder per recording with
its WAV, transcript, markers, cuts and speaker labels; its v2 manifest includes
the audio size and SHA-256. Library → Import Bundle accepts a single recording
folder or the exported library folder. It verifies audio before import,
preserves matching existing IDs without overwriting them, and commits each
recording with its transcript as one transaction. An interrupted import can
resume when the copied audio matches. Older v1 bundles remain importable.
Bundles do not include app settings, downloaded ASR models, or search vectors.

Close SonaScribe completely before copying a library. Copy the full app user
data directory, including its SQLite database and `media` folder, and copy
the configured `SonaScribe Recordings` media root too if it lives elsewhere.
Record the original path and keep both copies together. This cold backup avoids
copying an active SQLite WAL or a WAV while it is being written. Restore only
while the app is closed, to a new profile or a safely staged location; keep
the previous library until the restored recordings play and their transcripts
appear. On startup, `repairMediaPaths` prefers matching recording IDs beneath
the selected media root, even if the original absolute path still exists.
Migrations
run forward only; do not open a newer library with an older app version.

The app has no automatic scheduled backup or one-click cold-profile restore UI.
See
[`docs/sidecars.md`](docs/sidecars.md) for binary provenance and license review
status. Recording and transcription work offline after a model has been
downloaded. The Knowledge Base additionally requires a running Ollama server;
the default is loopback.
