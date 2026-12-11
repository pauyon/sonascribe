# SonaScribe — map for AI-assisted work

Local-first Electron audio recorder (Windows/macOS). Record microphone and
system audio — mixed together into one file, in real time — or import an
existing file, and play it back. Optionally transcribe a recording on-device
with a locally-run Whisper or Parakeet model. Entirely on-device, nothing
leaves the machine. **`README.md` is the primary architecture reference**
("Decisions worth knowing") — read it first. This file adds what a human
README wouldn't: exact module boundaries, an AI-testing recipe, and a
maintenance instruction.

## Stack

- **Electron 42** + **electron-vite 4** (three builds: main/preload/renderer,
  see `electron.vite.config.ts`) + **electron-builder** for NSIS/DMG packaging.
- **React 19** + **react-router-dom 7**, no state library — data comes from
  `useQuery`/`useEvent` hooks (`src/renderer/src/lib/api.ts`) wrapping the IPC
  bridge, not from a store.
- **TypeScript 5**, strict, `noUnusedLocals`/`noUnusedParameters` on in both
  `tsconfig.node.json` (main+preload+shared) and `tsconfig.web.json`
  (renderer+shared) — an unused import is a compile error, not a lint warning.
- **`node:sqlite`** (Node's built-in, not better-sqlite3) — zero native
  deps, confined to `src/main/db/`.
- **Focused Node safety tests** use `npm run test:safety`. Broader verification is
  `npm run typecheck`, `npm run smoke` (`scripts/smoke.mjs`, a hand-rolled CDP
  driver — see Testing below), and manual runs.
- **ffmpeg** normalizes an *imported* file to WAV and resamples a recording's
  own WAV down to 16 kHz for the ASR engines (`services/ffmpeg.ts`'s
  `resampleForAsr` — never the recording's own file). A live recording never
  touches it; mic and system audio are mixed by the browser's own Web Audio
  graph.
- **whisper.cpp** (`whisper-cli`) and **Parakeet TDT** (`parakeet-cli`, same
  whisper.cpp project) are the transcription sidecars, and
  **sherpa-onnx** (`sherpa-onnx-offline-speaker-diarization`) is the speaker
  detection one — no Python anywhere. All three, plus ffmpeg, are fetched by
  `npm run sidecars` into `resources/bin/<platform>/` (git-ignored);
  whisper.cpp publishes no macOS binary of its own, so mac takes the two ASR
  CLIs from PATH instead — Homebrew's `whisper.cpp` bottle carries both, or
  build them (see `scripts/fetch-sidecars.mjs`'s mac guidance). ASR *models*
  (GGML, 78 MB–1.6 GB) are a separate, user-triggered runtime download to
  `<userData>/models/` — never bundled, see `shared/models.ts` for the
  catalogue and `services/models.ts` for the resumable downloader.
  Diarization's two ONNX models are the opposite call: ~47 MB total, so
  `npm run sidecars` fetches them into `resources/models/` and they ship
  with the app (`services/sidecars.ts`'s `resolveBundledModel`).
- **`electron-log`** — the only logging dependency. `src/main/log.ts` calls
  `Object.assign(console, log.functions)` once at startup, so every existing
  `console.*` call writes to `<userData>/logs/main.log` for free; nothing
  should ever call `log.*` directly instead of `console.*`.
- **Ollama**, for the opt-in Knowledge Base (transcript embedding + Q&A) —
  the one exception to "every model this app uses is bundled or downloaded
  by it directly." Ollama is a separate program the user installs and runs
  themselves; `services/ollama.ts` is only ever an HTTP client against it
  (`http://127.0.0.1:11434` by default, editable), never a spawned/managed
  process. "Not running" is treated as a normal state throughout, not an
  error — see the Knowledge Base step below.

## Directory map

```
src/
  main/
    index.ts, protocol.ts, paths.ts        entry point, sonascribe-media:// scheme, on-disk layout
    log.ts                                  electron-log init — console override, log file path, crash handlers
    display-media.ts                        desktopCapturer plumbing for system audio
    db/                                      ALL SQL lives here
      index.ts            getDb()/initDb(), WAL mode, migration runner
      migrations.ts        forward-only, numbered — NEVER edit a shipped one, append.
                            `tracks`/`voice_profiles`/`screenshots` are historical
                            (multi-track recording, voice enrollment, screenshot
                            capture) and still unreferenced; `utterances`/`words` are in use for
                            transcription — see db/transcript.ts; `speakers` for
                            diarization — see db/speakers.ts; `chunk_embeddings` for
                            the knowledge base — see db/chunks.ts.
      recordings.ts         CRUD + status/duration/source-path/transcript-status setters
      transcript.ts          utterances/words CRUD — a recording's transcript
      edited-words.ts        preserve or estimate word timings after a text edit
      speakers.ts            speaker rows keyed by the diarizer's cluster index, so a
                              rename is one row and survives re-running detection
      chunks.ts               chunk_embeddings CRUD for the knowledge base — one recording's
                              chunks, or every recording's for a library-wide Ask
      repair-paths.ts       startup repair: repoint stale paths, resolve interrupted
                            recordings/transcriptions
      bundle-import.ts      one transaction for restored recording, speakers and words
      settings.ts            typed key/value accessors — recording settings + chosen
                            transcription engine/model/language + Ollama server URL/models
    services/                               everything that isn't SQL or IPC wiring
      recorder.ts             owns the in-progress WavWriter; start/chunk/pause/stop/cancel;
                               retains silent recordings and reports verification warnings
      importer.ts              ffmpeg-normalize an imported file to WAV, serially queued
      ffmpeg.ts, wav.ts, wav-writer.ts, wav-repair.ts, wav-header-write.ts, peaks.ts
                              audio normalize/extract/waveform/ASR-resample; RF64 close and crash repair
      bundle.ts, bundle-validation.ts   portable audio plus transcript export/import;
                              v2 size/SHA-256 manifests and exclusive restore
      media-cleanup.ts        removes recognized media after explicit deletion; no startup orphan sweep
      media-ownership.ts      library marker and legacy-root adoption checks
      verified-media-move.ts  hashed relocation before source removal
      storage.ts               where recordings' media lives (default or user-chosen) and the
                                only place allowed to move it — see "Decisions worth knowing"
      sidecars.ts               resolves ffmpeg/whisper-cli/parakeet-cli/the sherpa-onnx
                                diarizer (packaged / dev / PATH), plus the bundled ONNX models
      process.ts                shared spawn plumbing for whisper.ts/parakeet.ts/diarize.ts:
                                abort wiring, single-settle guards, rolling stderr tail
      transcription.ts          engine-neutral ASR types + word→segment grouping
      whisper.ts, parakeet.ts   one runner per engine, same TranscribeOptions/TranscriptionResult
                                shape; parakeet.ts alone needs audio-chunks.ts + parakeet-parse.ts
      asr-backend.ts            optional GPU helper resolver and CPU fallback guard; probes the
                                display adapters and the helper's own reported whisper.cpp
                                version and ggml backends, so Settings can reject a helper that
                                cannot serve the chosen device before a job runs
      audio-chunks.ts           silence-aware splitting for Parakeet's per-file memory ceiling —
                                also what gives long transcriptions real (not indeterminate) progress
      audio-chunk-plan.ts       resource-aware window sizing and bounded silence cut planning;
                                the Settings memory profile further caps Parakeet windows
      parakeet-parse.ts         parses parakeet-cli's `--print-segments` token table
      models.ts                 resumable ASR model download/inventory (`<userData>/models/`)
      jobs.ts                   serial transcription queue: one job at a time, AbortController
                                per recording, in-memory progress for a page opened mid-job
      job-queue.ts              the FIFO/abort/progress plumbing jobs.ts and speaker-jobs.ts
                                share — the pipelines themselves stay separate
      speaker-jobs.ts           serial speaker-detection queue, its own pipeline rather than a
                                second job kind: runs against an *existing* transcript
      diarize.ts                runs the sherpa-onnx diarizer — pyannote segmentation decides
                                *when* somebody speaks, an embedding net clusters *who*
      merge.ts                  aligns transcript words against diarizer segments at the word
                                level, since the two disagree about where boundaries fall
      ollama.ts                 HTTP client for a locally-installed Ollama server — never
                                bundled or spawned by this app, unlike every ASR sidecar;
                                "not running" is a normal, handled state, not an error
      chunking.ts                groups a transcript's utterances into ~800-char embedding
                                chunks, splitting long ones at sentence boundaries
      search.ts                   reindexes a recording's chunks via ollama.ts's embed call;
                                brute-force cosine similarity search, one recording's chunks
                                or every recording's — see "Knowledge Base" below
      answering.ts                retrieval-augmented answers: searchChunks's top excerpts
                                grounding an Ollama chat model's response
    ipc/index.ts, ipc/events.ts             handler registry (must implement every ApiSchema channel) + event emitter
    windows/                                 BrowserWindow setup (main window, mini recorder)
  preload/            the only renderer↔main bridge; allowlists channels from shared/ipc.ts
  shared/                                    compiled into BOTH main and renderer — keep Electron-free
    ipc.ts       ApiSchema (request/response) + EventSchema (push) — the one IPC contract, see below
    types.ts     domain types mirroring the SQLite schema — `Recording`, `Utterance` and friends
    colors.ts    speaker chip palette — picked in main, rendered in the renderer, so neither
                 owns it
    models.ts    the ASR model catalogue (curated, not the full upstream zoo) + engine specs
    ollama.ts     recommended-model catalogue + types for the Ollama-backed knowledge base —
                 no download URLs here, unlike models.ts, since Ollama manages its own models
  renderer/src/
    routes/       Library, Record, Settings (recordings-folder location, transcription models,
                  Knowledge Base, logs), Editor (recording detail — playback, transcribe
                  action, transcript, Ask), Ask (library-wide question answering),
                  Trim (dedicated cut/marker editor), MiniRecorder
    components/    RecordingCard, PlayerBar, Waveform, StatusPill, Select, HelpTip, LogViewer,
                  ModelPicker (Settings' engine/model download UI), TranscriptPanel,
                  AskPanel (question/answer + citations, mounted scoped-to-one-recording on
                  Editor and library-wide on Ask), KnowledgeBaseSettings (Settings' Ollama
                  status/model picker/reindex card), SpeakerChips (the surface for speakers
                  already detected — rename, recolor, merge, reassign a line)
    lib/           api.ts (useQuery/useEvent/api.invoke), capture.ts (Web Audio capture + mixing),
                   useAudio.ts, useTranscript.ts, useSpeakers.ts (every speakers:* channel,
                   including detect), format.ts
resources/bin/<platform>/    ffmpeg/whisper-cli/parakeet-cli/the sherpa-onnx diarizer,
                              git-ignored, fetched by scripts/fetch-sidecars.mjs
resources/models/            diarization's segmentation + speaker-embedding ONNX models,
                              git-ignored, fetched once (platform-independent) and shipped
scripts/          fetch-sidecars.mjs, smoke.mjs (CDP e2e), make-icon.mjs
```

## Core flow (what a recording goes through)

1. **Capture** (`lib/capture.ts`, driven by `routes/Record.tsx`) — mic and
   system audio opened as separate `MediaStream`s, then wired into **three**
   Web Audio nodes on one `AudioContext`: a combined `AudioWorkletNode` that
   both sources feed (this is what gets written to disk — connecting two
   sources to the same node input sums them, which is the entire mixing
   mechanism, no DSP code needed) plus one monitoring-only node per source,
   used only to drive the level meters and "test your mic" feature so a
   silent microphone can still be told apart from silent system audio even
   though the recorded file is already mixed. Runs at the hardware's own
   sample rate. `public/recorder-worklet.js` is source-count-agnostic — it
   just sums whatever reaches `inputs[0][0]`. Mic acquisition
   (`requestMicStream`) is a fallback ladder, not one call, but only a
   **thrown** `getUserMedia` error (`OverconstrainedError` from a stale saved
   device id, `NotReadableError` from a device held exclusively) advances a
   rung — never `track.muted` on a stream that resolved. That was tried once
   and reverted: `.muted` can read `true` well past acquisition on a device
   that's actually capturing fine, so rejecting on it threw away working
   streams, including — on the last rung — silently switching to the system
   default device, different physical hardware than the user was speaking
   into. **Do not resurrect a `track.muted` gate in `tryAcquireMic`.**
   `CaptureSession.replaceSource` lets a source be swapped without tearing
   down the context, which is what a capture supervisor in `Record.tsx` uses
   for as long as the session is open: a source's track firing `ended`/
   `mute` (the *event*, still a legitimate live-session trigger — this is not
   the same thing as gating initial acceptance on the `.muted` property), or
   staying silent past its grace period as measured from real audio samples,
   re-acquires just that source; a stalled `AudioContext` (its bound output
   device disappearing — an interface usually supplies both directions) is
   caught by polling the combined node's own block cadence, `resume()`d, or
   as a last resort rebuilt pinned to the original sample rate.
2. **Recording** (`services/recorder.ts`) — the renderer streams 16-bit PCM
   blocks from the combined node over `recording:chunk`; main owns the
   `WavWriter`. `writeChunk` pads a late-arriving block with silence first
   when wall-clock has pulled ahead of audio-time-written, so a recovery's
   gap doesn't shift everything after it out of position, and a separate
   bounded write queue and worklet credits prevent an unlimited IPC backlog.
   Stop requests flush the final partial worklet block before WAV finalization.
   A write error retains recoverable partial audio. A separate
   watchdog notices chunks stopping altogether (`recording:captureWarning`,
   relayed to every window including the mini controls one, which has no
   `getUserMedia` access of its own to detect this directly). `stopRecording`
   reads back the file's peak level and warns if it is silent or cannot be
   verified. The WAV remains available in either case; system-audio loopback
   with nothing playing can produce a full-length file of digital zeroes.
3. **Import** (`services/importer.ts`) — a picked or dropped file is
   normalized straight to WAV via ffmpeg (mono, 48 kHz, 16-bit PCM); the
   normalized file *is* `source_path`, there's no separate "original" kept
   alongside it. Queued serially — ffmpeg already saturates available cores
   on one transcode.
4. **Playback** (`routes/Editor.tsx`, `components/PlayerBar.tsx`,
   `Waveform.tsx`) — streamed over `sonascribe-media://source/<id>`; waveform
   peaks are computed in the main process (`services/peaks.ts`) and sent over
   IPC, since the renderer can't `fetch()` a custom scheme and wouldn't want
   to decode hundreds of megabytes of PCM anyway.
5. **Transcription** (opt-in, `services/jobs.ts`) — a recording's `sourcePath`
   is resampled to 16 kHz mono (ASR engines' requirement, distinct from this
   app's own 48 kHz playback format), then handed to whichever engine is
   selected (`whisper.ts` or `parakeet.ts`, both behind the same
   `TranscribeOptions`/`TranscriptionResult` shape from `transcription.ts`).
   Parakeet's memory use scales with file length and it reports no progress
   of its own, so long files are split into silence-aware windows
   (`audio-chunks.ts`) and run through a small worker pool — real progress
   and a speedup on multi-core machines, in one mechanism. Whisper handles
   arbitrary length internally and reports its own progress, so it skips all
   of that. Either way the result becomes `utterances`/`words` rows
   (`db/transcript.ts`); `components/TranscriptPanel.tsx` groups a long
   utterance's words into paragraphs for display without touching the
   stored row.
6. **Speaker detection** (opt-in, on demand, `services/speaker-jobs.ts`) —
   runs against a transcript that already exists, never as part of producing
   one, which is why it's a separate queue rather than another job kind on
   `jobs.ts` (both share only the plumbing in `job-queue.ts`). The 16 kHz
   resample is handed to the sherpa-onnx diarizer (`diarize.ts`): pyannote
   segmentation finds *when* somebody is speaking, an embedding network
   clusters *who*, either into a speaker count the user supplied or by a
   distance threshold (`SPLITTING_PRESETS`, defaulting to `balanced`). Both
   come in on `speakers:detect` as `SpeakerDetectOptions`, since the count is
   the one input only the user has; it's an exact target rather than a
   ceiling, so asking for more people than are talking splits one of them. `merge.ts` then aligns the result against
   the transcript at the **word** level — assigning whole engine segments to a
   speaker would put each switch wherever the ASR engine happened to break a
   sentence, visibly crediting the start of one person's reply to the previous
   speaker. The merged lines go back through `saveSpeakerMergedTranscript`,
   and identity lives in `speakers` rows (`db/speakers.ts`) keyed by cluster
   index, so renaming "Speaker 2" to "Dana" is one row and survives re-running
   detection. `SpeakerStatus` is its own lifecycle, independent of
   `TranscriptStatus`.
7. **Knowledge Base** (opt-in, needs a locally-installed and running
   [Ollama](https://ollama.com) — never bundled the way the ASR sidecars
   are) — every text-changing write to a recording's transcript
   (`saveTranscript`, `saveSpeakerMergedTranscript`,
   `updateUtteranceText`, `splitUtterance`) fires a best-effort, fire-
   and-forget reindex (`services/search.ts`'s `triggerReindex`): chunk
   the transcript (`chunking.ts`), embed each chunk via Ollama
   (`ollama.ts`'s `embedChunks`), store the vectors (`db/chunks.ts`).
   Asking a question (`components/AskPanel.tsx`, mounted scoped to one
   recording on `Editor.tsx` or library-wide on `routes/Ask.tsx`) embeds
   the question, ranks every stored chunk by cosine similarity in plain
   JS (`search.ts`'s `searchChunks` — no vector database; personal-scale
   transcript data doesn't need one), and hands the top excerpts to an
   Ollama chat model as grounding context (`answering.ts`). A citation
   for a recording other than the one currently open navigates there and
   seeks once its audio metadata loads (`Editor.tsx`'s `location.state`
   effect) rather than a query-param deep link, since it's a one-shot
   jump, not a shareable URL.
   Search filters by embedding model and chunk version; migration 15 and a
   transactional revision check prevent stale asynchronous embeddings from
   replacing a newer transcript. Ask requests carry a cancellation ID over
   IPC. `ollama.ts` bounds HTTP requests and never treats a configured LAN
   URL as local-only; Settings warns when that URL is off-machine.

## Patterns to follow

- **The IPC contract is one file, both directions.** Add a channel to
  `ApiSchema` in `src/shared/ipc.ts` **and** to the `CHANNELS` array (runtime
  preload allowlist) **and** to `handlers` in `src/main/ipc/index.ts`. The
  mapped `Handlers` type makes a missing handler a compile error — trust the
  compiler, don't grep for it.
- **Migrations are append-only.** Never edit a `MIGRATIONS` entry once it
  might have run anywhere (including your own dev/test databases) — add a new
  numbered one. Current head: see `src/main/db/migrations.ts`. `tracks`,
  `tracks`, `voice_profiles`, and `screenshots` remain from the older app and
  are currently unused. `utterances`, `words`, `speakers`, and
  `chunk_embeddings` are active. `speaker_id` is populated by the sherpa-onnx
  diarization pipeline (`diarize.ts`, `speaker-jobs.ts`, `merge.ts`);
  `track_id` stays NULL because recording uses one mixed WAV. Migration 15
  adds `transcript_revisions` so late embedding results cannot replace a
  newer transcript index.
- **Background native jobs share one inference slot.** `job-resources.ts`
  gates the existing transcription and diarization queues, holds new jobs
  while capture is active, and reduces new process thread counts during
  recording. `db/diagnostics.ts` exposes aggregate status counts only;
  `services/diagnostics.ts` builds a report without paths or content.
- **`db/` does the SQL, `services/` does everything else.** A service that
  needs a row should call into `db/`, not `getDb()` directly.
- **All audio the app touches is 16-bit PCM WAV** — never assume otherwise
  when adding an ffmpeg step. A live recording is written at the hardware's
  own sample rate; an imported file is normalized to 48 kHz mono; the copy
  handed to an ASR engine is a separate 16 kHz resample
  (`services/ffmpeg.ts`'s `resampleForAsr`) — never conflate this with
  `TARGET_SAMPLE_RATE`, which is this app's own 48 kHz format. New live takes
  reserve a `ds64` header slot and switch from RIFF to RF64 after 4 GiB.
  `wav.ts` reads both; startup repair can finish either header after a crash.
- **`shared/` must stay Electron-free** — it's compiled into the renderer too.
- **Spawn-per-call sidecars stay fine as long as they're run-to-completion.**
  ffmpeg, whisper-cli, parakeet-cli and the sherpa-onnx diarizer are all
  this: one process per normalize/resample/transcribe/diarize call, no shared
  state between calls — `services/process.ts` holds the spawn plumbing they
  have in common. If a
  future feature needs a long-lived local server the way the old RAG
  feature's `llama-server` did, don't spawn it per call — start it lazily and
  keep it running (see git history / README for how that pattern looked
  before it was removed).

## Testing

1. `npm run test:safety` — focused Node tests for recording, storage, model
   integrity, sidecar metadata, and retrieval invariants.
2. `npm run typecheck` — catches most wiring mistakes given the compile-time
   guarantees above.
3. `npm run build && npm run smoke` — the closest thing to an e2e suite;
   extend `scripts/smoke.mjs` for new IPC-reachable behavior.
4. **Ad-hoc manual verification via CDP** (what this session used to verify
   the mixed-recording rewrite without a human at the keyboard):

   ```bash
   npm run build
   npx electron . --remote-debugging-port=9222 \
     --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
     --user-data-dir="<some scratch dir>"
   ```

   Then drive it exactly like `scripts/smoke.mjs` does: `fetch
   http://127.0.0.1:9222/json/list` for the page's `webSocketDebuggerUrl`,
   open it with Node's built-in `WebSocket`, and call
   `Runtime.evaluate({ expression: "window.api.invoke(...)", awaitPromise:
   true, returnByValue: true })` — the full renderer API is reachable this
   way, including importing a real audio file, starting a recording via the
   real UI (click the same buttons a user would), and polling
   `recordings:get` until `status` settles.

   **Always pass `--user-data-dir` pointed at a scratch directory.** Without
   it the app opens the developer's real `%APPDATA%/sonascribe` — real
   recordings, a real database. Fake-media flags give silent/tone audio
   only, which is enough to prove the capture graph and mixing work (two
   fake oscillators summed into one node is a good direct test — see the
   smoke test's "two sources fed into one node" check) but not to judge
   real-world audio quality.

   `window.api.invoke('logs:read')` returns the current log file as a string
   — often faster than re-reading `<userData>/logs/main.log` from disk when
   verifying that something actually logged what you expected.

## Release

`v*.*.*` tag push → `.github/workflows/release.yml` builds Windows+macOS,
opens a **draft** GitHub Release (nothing goes public until published by
hand). Version lives only in `package.json`/`package-lock.json` — bump with
`npm version <x.y.z> --no-git-tag-version` (working tree isn't clean during a
feature commit, so let the normal `npm version` git integration stay off),
then commit, `git tag -a vX.Y.Z -m vX.Y.Z`, push the commit, push the tag.

## Keeping this file current

This file and README's "Decisions worth knowing" are the map — update both
when you change architecture (new module boundary, new external dependency,
a decision that reverses an existing "why" in README). Don't let either
drift into a changelog: describe what's true now, not what changed and when
— git history already has that.
