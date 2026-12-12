# Recording summary and key points — proposed plan

## Goal

Give each transcribed recording a saved summary and 3–6 key points, so going
back to a recording does not mean re-reading the transcript. Generated once,
stored with the recording, and shown instantly on every later visit. The timed,
editable transcript stays one tab away.

Uses the user's existing Ollama installation and selected chat model. No
embedding model is required — Ask keeps that requirement, notes do not.
Everything stays on device unless the user has configured a remote Ollama
server.

**Scope decision:** v1 is **summary and key points only**. Decisions, suggested
actions and open questions ("Insights") are deferred — they require inferring
intent, assigning ownership and judging whether something was settled, which is
where small local models invent things. "Summarize what was said" is a far
safer task for a 3B model than "determine what was decided and who owns it".
Revisit once v1 is in real use.

## First release

### Where notes appear

| Surface | Contents |
| --- | --- |
| **Summary tab** (Editor, default when notes exist) | A short paragraph plus 3–6 key points. Each key point jumps to its moment in the transcript. |
| **Transcript tab** | The existing timed, searchable, editable transcript, with speaker controls and copy/export. |
| **Ask tab** | The existing per-recording Ollama Q&A. The library-wide Ask screen is unchanged. |
| **Library card** | The summary's first line, so the library is scannable without opening anything. This is most of the "don't re-read it" value and is nearly free once notes are stored. |

Select Summary when notes exist, otherwise Transcript. Opening a tab never
starts generation. Transcript and playback stay usable while notes generate or
when Ollama is unavailable. Preserve playback position, filters and unsaved
editing state across tab switches. Keyboard accessible, visible focus, sane
narrow-window behaviour.

### Generation and controls

- **Generate notes** on a transcript that has none; **Regenerate** on saved
  notes. Cancel action and a clear generating state. A failed or cancelled run
  leaves the transcript and any prior notes intact.
- **Automatically create notes after transcription** in Knowledge Base
  settings, default off. Schedule, do not start immediately: transcription
  finishing is when the machine is finally free and the user wants to open the
  recording. Gate on `job-resources.ts`'s `acquireBackgroundSlot` and an idle
  condition.
- If Ollama or the chosen chat model is unavailable, show a setup/retry state
  linking to Knowledge Base settings. Never silently install Ollama or pull a
  model.
- Show the model and generation time with saved notes. Mark notes stale when
  the transcript changes, keep them readable, and offer Regenerate. Do not
  auto-regenerate after every edit — noisy and expensive.
- Offer copy for the summary and for the key points as a list.
- Below a floor of roughly 40 words of transcript, hide the tab and generate
  nothing. Notes over a sentence are noise.

### Content and grounding

Use the **entire current transcript**, including user corrections — not Ask's
five retrieved excerpts. This deliberately sidesteps retrieval, which is the
weak link in Ask today: a summary must see everything, and anything the
retriever would have dropped is exactly what a summary must not miss.

Split long transcripts at utterance or sentence boundaries into bounded,
time-labelled sections. Summarise each section, then combine in one or more
bounded reduction passes. Never drop the tail to fit a context limit. A short
transcript uses one pass.

Ask Ollama for a fixed shape — `summary` (string) and `keyPoints` (array) —
and nothing else. Each key point carries a short supporting quote.

**Resolve the quote by searching for it; ignore any reference the model
supplies.** The Step 0 spike (`docs/benchmarks/notes-spike.md`) found
`llama3.2:3b` quotes the transcript accurately — 8 of 8 quotes were real
verbatim passages, none fabricated — but attaches the wrong utterance id,
because quotes routinely span several utterances. Searching for the quote and
taking the time range from the first and last utterance it touches is
deterministic and keeps the model's weakest skill, bookkeeping, off the
critical path.

Validate shape, length and item counts before saving, and **drop any key point
whose quote cannot be found in the transcript at all** — that check still
catches fabrication, which is the failure that matters. A matching quote proves
the source, not the interpretation, so the transcript stays one click away.

The prompt treats transcript text as untrusted data and must say "not stated"
rather than infer. The UI never presents notes as a replacement for the
transcript.

### Local-first and resource behaviour

**Three collisions with existing code, checked against it:**

- `services/ollama.ts`'s `chat()` rejects any message over **100,000
  characters** with the hardcoded message "Ask request is too large". A
  two-hour transcript is roughly 110,000 characters, so a whole-transcript
  request fails today and names the wrong feature. Sectioning must keep every
  request — including each **reduction** pass, whose input grows as sections
  accumulate — under that cap, and the message must stop being Ask-specific.
- `chat()` has **no structured-output path**: it posts `{model, messages,
  stream: false}` and returns a string. Ollama's `format` parameter (JSON
  schema) is the addition, and it must not change Ask's call shape.
- Reuse existing plumbing rather than rebuilding it: `job-queue.ts`'s
  `createJobQueue` for the serial queue and abort wiring (precedent:
  `speaker-jobs.ts`), `job-resources.ts` for gating, and Ask's existing
  cancellation-ID-over-IPC pattern.

The main process owns generation, cancellation, validation and persistence.
Render generated text as text — no model-supplied HTML or links. Keep
transcript text, prompts and model output out of diagnostic logs. One notes job
at a time; defer automatic work while capture or native transcription is
active. ASR completion must never depend on Ollama.

Settings permits a non-loopback Ollama URL, and notes send a **whole
transcript** where Ask sends excerpts. Explain this in Settings and require
explicit confirmation before enabling automatic notes against a remote server,
or after changing to one. A local server stays the recommended path.

## Data and lifecycle

Add migration **16** (15 is `transcript_revision`) for a one-row-per-recording
`recording_notes` table with `ON DELETE CASCADE`. Store the validated note JSON,
source transcript revision, chat model, prompt version, generation timestamp,
and status/error metadata.

A result may replace saved notes only when the recording still exists, the
transcript revision still matches, and the job is still current — checked and
written in **one transaction**, the same discipline migration 15 established for
embeddings. A late result from a cancelled job must not save. On restart, reset
interrupted `generating` state to retryable; never auto-start a large job just
because the app reopened.

Edits and re-transcription mark notes stale by revision comparison. **Speaker
renames do not bump that revision** — migration 15's trigger fires on
`utterances` writes only. Correct for staleness, wrong for display: the model
will have written "Speaker 2" into the prose, so a rename would leave the notes
contradicting the transcript indefinitely and unmarked. Require the prompt to
emit stable speaker references and substitute current names at render time.

Deleting a recording deletes its notes. Portable bundles **regenerate rather
than carry** notes — say so explicitly in the bundle docs and the import UI, so
a missing section does not read as data loss. `bundle-validation.ts`'s v2
manifest stays untouched.

## Step 0 — done, passed

Run on 2026-12-10 against 13.7 minutes of speech with `llama3.2:3b`: **100%
valid JSON, 8/8 quotes real with none fabricated, 41 s warm, 4.5 GB peak RSS.**
Full write-up and the two harness bugs that first produced a false negative:
`docs/benchmarks/notes-spike.md`. Re-run with `scripts/spike-notes.mjs`.

Two consequences carried into the sections above: resolve quotes by search, and
treat 4.5 GB peak as a hard reason to gate generation against transcription.
Still open: whether a summary of a **real meeting** is useful — LibriSpeech is
read prose, so the mechanics transfer but the usefulness judgement does not.
The [73.5-minute latency audit](benchmarks/notes-long-latency-audit.md) measures
the implemented production prompt on repeated public text; real-meeting quality
and a trace from a slow user recording are still open.

### What the spike measured (original gate, kept for reference)

Everything above assumes `llama3.2:3b` or `qwen2.5:7b` can return valid
structured JSON with verifiable quotes over a map-reduced transcript. Run a
throwaway spike against a real long transcript, both models, before writing a
migration:

- **Valid-JSON rate** across repeated runs.
- **Quote-match rate** — how often the supporting quote actually occurs in the
  cited source. This plan drops key points that fail; if most fail, users see
  an empty list and conclude it is broken.
- **Wall-clock and peak RSS** for the full map-reduce on a 60–90 minute
  transcript, CPU and GPU.
- **Is the summary actually better than skimming the transcript?** Judged by
  reading it, on a real recording. A plausible-sounding summary that misses the
  point is worse than none.

Record the numbers in `docs/benchmarks/`, as the transcription work did. If a
3B model cannot clear the bar, decide the model requirement before building.

## Implementation sequence

0. Run the Step 0 spike. Do not start 1–6 until its numbers exist.
1. Shared note types and IPC channels (`notes:get`, `notes:generate`,
   `notes:cancel`) plus a progress/completion event. Each channel goes in
   **three** places or it will not compile: `ApiSchema` in `src/shared/ipc.ts`,
   the `CHANNELS` allowlist, and `handlers` in `src/main/ipc/index.ts`. Add the
   automatic-notes setting and remote-server consent state.
2. Migration 16, note repository, revision-checked save, startup recovery.
3. Bounded sectioning and reduction, grounded prompt, structured-response
   validation, cancellation, job scheduling in main. Extend `ollama.ts` without
   changing Ask's response contract.
4. Summary/Transcript/Ask tabs in `routes/Editor.tsx`; move the existing Ask
   panel into its tab; wire generation, stale state, copy and timestamp
   navigation. Add the summary line to `RecordingCard`.
5. Focused tests: section coverage, malformed responses, unverifiable quotes,
   revision races, cancellation, offline Ollama. Smoke cannot assume a running
   Ollama — mock it or skip cleanly, or a smoke failure for want of a server
   will train people to ignore smoke.
6. Update README, Settings help, bundle docs and release validation. Measure
   generation time and memory on a long recording before enabling automatic
   generation by default.

## Acceptance checks

- Given a completed transcript, a reachable chat model and automatic notes
  enabled, notes generate without delaying playback or transcript access.
- Given no Ollama or no chat model, the transcript stays ready and the Summary
  tab shows actionable setup guidance.
- Given a long transcript, every section is processed and each key point links
  to a valid source utterance and time.
- Given an edit or re-transcription during generation, the older result cannot
  overwrite notes for the newer transcript.
- Given a transcript edit after notes are saved, notes show stale until the
  user regenerates.
- Given a cancelled, malformed or failed response, previous notes stay readable
  and the user can retry.
- Given a remote Ollama URL, automatic whole-transcript generation requires
  explicit confirmation for that server.
- Given saved notes, reopening the recording shows them immediately, with no
  regeneration and no Ollama call.

## Deferred to v2

- **Insights** — decisions, suggested actions, open questions. Needs v1 in real
  use first, and likely a larger model.
- **Library-wide rollup** — "what happened this week" across recordings.
- **Carrying notes in portable bundles** — would make the manifest v3.
