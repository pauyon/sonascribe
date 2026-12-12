# Recording workspace UI rework — reviewed plan

## Intent and scope

Make a recording easy to understand, verify, and revisit. The player and transcript
remain the source of truth; saved notes give a useful first view. This is a focused
rework of the recording page, with small library and Knowledge Base settings changes
needed to make the experience consistent. Keep the existing app shell, player,
transcript editor, color tokens, and local Ollama integration. Do not add a new UI
framework or change the navigation structure.

This draft is based on the current Electron UI at 1280 px, plus the renderer code and
[recording notes plan](recording-notes-plan.md). It is a design and implementation
plan, not an implementation commit.

**Review status:** reviewed against the code on 2026-12-11. Every observation below
was checked against the files it names. Three changes came out of that review and are
folded in: Ask stays in the right rail (see
[Why Ask stays in the rail](#why-ask-stays-in-the-rail)), the long-recording
key-point coverage bug is promoted to step 0 because later steps depend on it, and
the delivery sequence is split so each step is revertable on its own.

## What the current UI is telling us

| Observation | Effect | Direction |
| --- | --- | --- |
| The page starts on Summary for every transcript over the word threshold, even when no notes exist. | Opening an unsummarized recording leads to a setup or Generate card instead of its transcript. | Start on Summary when saved notes exist; otherwise start on Transcript. |
| Transcript search is launched from the header and can remain hidden behind Summary. | A search action appears to do nothing: the input opens above the tab row while its results sit in a hidden panel. | Activating search switches to Transcript, then opens and focuses the input. |
| The source quote for a key point appears only as a button tooltip. | Touch and keyboard users cannot easily inspect the evidence; the link to the transcript is unclear. | Give each point a visible time and an expandable source excerpt. |
| Summary and Transcript are tabs in markup only: `aria-selected` without panel ids, arrow-key navigation, or a single tab stop. | Assistive technology does not announce the relationship, and keyboard users tab through every tab button. | Implement the full tab pattern. |
| Summary uses a prominent amber card and Key points a large purple card. | The generated material competes visually with the transcript and player. | Use one calm reading surface with clear hierarchy and restrained accents. |
| The running state says “Reading the transcript… 42%”. | The measured work is 88% output generation and about 10% prompt evaluation, so the label names the wrong activity. | Rename the label. The queued/running distinction itself is already correct — see the correction below. |
| Library cards preview the transcript's opening words, even when a saved summary exists. | The library is harder to scan by topic. | Show a current saved summary first, then a labeled transcript excerpt as fallback. |
| The header carries the title plus Trim audio, Search, Ask, speaker labels, rail collapse, and an overflow menu. | Transcript-only toggles sit in the page header, and the row is crowded before the title wraps. | Move the transcript-only controls into a Transcript toolbar; leave Trim audio in the overflow menu. |

### Correction to the first draft

The first draft said the generating state "does not distinguish waiting from Ollama
work." It does: `NotesPanel.tsx` renders "Queued — starts when other processing
finishes" when `progress === null`, and the percentage otherwise. That state machine
is correct and must not be rebuilt. The real defect is one string: "Reading the
transcript…" names an activity that the
[long-recording latency audit](benchmarks/notes-long-latency-audit.md) measured at
about 10% of the time. This is a copy change, not a state change.

### Supporting code

- `src/renderer/src/routes/Editor.tsx` owns the page header, content tabs, search,
  and the right rail. `contentTab` defaults to `'summary'` (line 53); eligibility is
  a ready transcript with at least `MIN_TRANSCRIPT_WORDS` (40) words.
- The rail already holds Markers, Speakers, and Ask as tabs, with `--rail-w` driving
  both its own width and the floating player's offset. See
  [Layout work this must not regress](#layout-work-this-must-not-regress).
- `src/renderer/src/components/NotesPanel.tsx` renders notes, states, and key-point
  links. The quote is passed only as `title={...}` on the seek button. The transcript
  panel is deliberately hidden rather than unmounted to preserve editing and filters;
  retain that behavior.
- `src/main/services/notes-jobs.ts` keeps `keyPoints.slice(0, 6)` — the first six
  points in section order, so later sections of a long recording are dropped.
- `src/renderer/src/components/RecordingCard.tsx` displays `transcriptPreview`.
  `Recording` in `src/shared/types.ts` has no summary preview field, so the library
  change needs a small list-query/IPC addition.
- `src/renderer/src/components/KnowledgeBaseSettings.tsx` owns the chat model and
  automatic summary controls. The stored default is enabled unless set to `0`; the UI
  should describe actual behavior, not assume it is opt-in.

## Design concept: one recording, two reading views and a rail

The recording page becomes a compact **workspace**. The header identifies the
recording; the player stays in the same place; a single tab row changes the main
reading area between Summary and Transcript. The right rail holds Markers, Speakers,
and Ask — the things you want *beside* what you are reading.

```text
← Library     Recording title                              [More ⋯]
              Date · duration · transcript/notes status

[ waveform / transport / speed / marker controls ]

  Summary       Transcript                     │ Markers Speakers Ask
  ──────────────────────────────────────────── │ ─────────────────────
  summary + key moments                        │ rail panel
  OR timed editable transcript                 │ (Ask widens the rail)
     with its own toolbar: search, filters,    │
     speaker labels, export                    │
```

Below the existing stacking breakpoint the rail moves under the main content
full-width, which is also how Ask gets the whole window at 940 px. The mini player
remains available during scrolling.

### Why Ask stays in the rail

The first draft proposed Ask as a third main tab, for consistency: three ways into one
recording should not use two navigation patterns. That is a tidiness argument, and it
loses more than it gains.

- The rail placement answered a concrete complaint — the Ask card used to open above
  the content and shove the player and transcript down the page. It shipped in v1.3.0
  for that reason.
- Ask's value is being *next to* the transcript: ask, read the answer, check the
  citation in the words beside it. The first draft conceded this ("Moving Ask out of
  the rail removes side-by-side comparison") and then proposed mitigations —
  preserving history across tab switches, returning to Transcript at the right
  moment — that are strictly worse than not switching views at all.
- Two of the arguments for the move are already satisfied: below the stacking
  breakpoint the rail sits under the content rather than squeezing it, and at 940 px
  Ask already occupies the full width.

If Ask as a main tab is still wanted, it should be built and judged as its own
change, separately revertable, not folded into this rework.

### Tab behavior

1. When saved notes exist, open Summary. If notes are stale, still show them with an
   explicit "Transcript changed" label and an Update action. When no notes exist, open
   Transcript. Below the 40-word threshold, hide the tab row entirely and show the
   transcript alone.
2. Keep the selected view stable while the page is open. A background notes job
   finishing must not pull someone away from transcript editing or Ask. On the next
   visit, saved notes may become the default.
3. **Notes that arrive while you are reading the transcript need an affordance.**
   Automatic summaries are on by default, so the common path is: open a fresh
   recording, land on Transcript, the job finishes, and rule 2 forbids stealing the
   view. Mark the Summary tab (a dot, with an accessible name that says a summary is
   ready) when notes land during the session, and clear it once the tab is opened.
   Without this, the default-to-Transcript rule hides the feature.
4. A key point's "View in transcript" switches to Transcript, seeks audio, and
   scrolls/focuses the relevant utterance. Preserve existing playback position on
   ordinary tab switches.
5. Search lives in the Transcript toolbar, next to the transcript view/filter
   controls. The existing header shortcut or icon may remain, but activating it must
   switch to Transcript, open search, and focus the input. Closing search leaves the
   current view alone.
6. Use the tab pattern fully: `id`/`aria-controls` on tabs and panels, one tab in the
   tab order (roving tabindex), Left/Right and Home/End navigation, visible focus, and
   selection announced to assistive technology. The rail's own tab strip needs the
   same treatment.

## Screen details

### Recording header and player

- Give the title up to two lines in a bounded region and keep actions aligned.
  Editing exposes the full value. **Keep the wrap rule** — see
  [Layout work this must not regress](#layout-work-this-must-not-regress); bounding
  the height must not reintroduce an unbreakable min-content width.
- Put date, duration, and concise status under the title. Status vocabulary:
  Transcribing, Transcript ready, Creating summary, Summary ready, and Summary needs
  update. Avoid using a success status for failed or canceled work.
- Move the transcript-only controls — search, speaker labels, transcript mode and
  filters — out of the page header into the Transcript toolbar. Trim audio belongs in
  the existing overflow menu. Preserve every existing command.
- Preserve waveform, transport, shortcuts, floating player, and marker controls.
  Reduce surrounding vertical spacing before considering any player redesign.

### Summary view

- Use one readable column (roughly 65–75 characters for paragraphs) within the main
  pane. Start with a small "At a glance" label, the saved summary, and a quiet
  metadata row for model and generation time when available.
- Show Key points as a chronological list, each with a time chip and concise point
  text. A secondary "Show source" disclosure reveals the stored quote; "View in
  transcript" is the primary verification action. Do not imply that a quote alone
  proves the point's interpretation.
- Replace the large saturated card fills with existing neutral surfaces and a
  restrained accent on time chips or the active tab. Keep light and dark themes
  aligned with current tokens. Provide a copy summary control; keep generated text
  visually distinct from editable transcript text.
- Empty state: one compact explanation and Generate button. If no chat model is
  selected, link directly to Settings → Knowledge Base — the current text names the
  destination but is not a link. Generation starts only from an explicit action or the
  existing automatic setting.
- Queued state: show that other processing must finish (already correct — keep it).
  Running state: keep the transcript accessible, show Cancel, and name the real work.
  A stage such as "Summarizing section 4 of 12" requires a typed progress event from
  the job; the audit's per-section logging makes that cheap, but until the event
  exists use a generic "Writing the summary…" label. On cancel/failure, retain any
  previous saved notes and show the error near Retry.
- Stale state: keep old notes readable, mark them "Transcript changed since this
  summary," and provide Update. Do not auto-regenerate after an edit.

### Transcript view

- Preserve timed utterances, editing, speaker reassignment, filters, export,
  current-time highlighting, and search. Give the transcript its own compact toolbar
  immediately below the tab row, and move the header's transcript-only controls into
  it.
- Markers and Speakers stay in the right rail at comfortable widths. Below the rail
  breakpoint they stack under the content, as they do today.
- When arriving from a key point, seek and bring the matched utterance into view with
  a brief, reduced-motion-aware highlight. The target remains keyboard reachable and
  does not overwrite an in-progress edit.

### Ask

- Unchanged in placement and behavior: the existing per-recording Ask component in the
  rail, with its own rail width. It keeps its conversation mounted, so a draft
  question and the answer history survive switching between Summary and Transcript.
- Keep the "Based on this recording" cue and source jumps the existing answer
  provides. A citation jump switches the main view to Transcript and seeks.
- Keep its model/setup state when Ollama or a chat model is unavailable.

### Library cards

- Prefer the first useful line of a **current** saved summary as the preview, labeled
  "Summary." Fall back to the existing transcript preview, labeled "Transcript
  excerpt." If notes are stale, show the transcript excerpt and a subdued "Summary
  needs update" indicator rather than presenting old generated text as current.
  Empty/processing cards keep their existing status behavior.
- Limit preview to two lines, with title, date, duration, and status easy to scan.
  Make the whole title/open action clear and keep Play and overflow independent. Avoid
  repeating a generated date title and identical date metadata.
- Add a bounded `summaryPreview` and freshness/status to the recordings list payload
  via a DB join or equivalent read path. Do not fetch full notes for every card from
  the renderer. Keep existing recordings without notes valid.

### Knowledge Base settings

- Group the chat model picker and automatic summary toggle under a "Recording
  summaries" explanation, while preserving the existing Ollama settings flow. State
  that the selected chat model runs locally unless the user configured a remote Ollama
  server; explain that longer recordings may take longer.
- The automatic setting defaults on in storage (`notes.auto`, enabled unless set to
  `0`). Show its real state, make the dependency on a selected chat model clear, and
  verify the intended product default before changing it. A UI wording change must not
  silently flip existing users' preference.
- Provide a direct route here from Summary's setup state and a route back to the
  recording. Keep the settings page width and layout changes modest.

## Data and quality boundaries

- The [long-recording latency audit](benchmarks/notes-long-latency-audit.md) found
  serial Ollama output generation to be the main measured cost for the 73.5-minute
  synthetic transcript: 119.5 s of 135.8 s. This UI should communicate progress and
  allow cancellation; it cannot promise a particular completion time.
- That audit also found a first-six key-point selection bias for long recordings.
  **This is step 0, not a caveat** — see the delivery sequence. Presenting a
  redesigned Key points list that silently drops the back half of an hour-long
  recording would make the rework dishonest. The UI label stays "Key points," not
  "All moments."
- The prior notes plan deliberately deferred decisions, suggested actions, and open
  questions because small local models can invent them. Do not add an empty Insights
  or To-dos tab, sample content, or auto-generated tasks in this pass. That feature
  needs its own grounding, verification, and interaction design.
- Existing saved summary/quote data should render without migration. Any new list
  payload fields must be nullable for older recordings and imported data.

## Layout work this must not regress

The recording page's responsive behavior was measured into place, not guessed, after a
reported bug where header buttons drew over the rail. The cause was an unbreakable
40-plus-character filename in the `h1` setting the header's min-content width and
starving `.page__actions`. These rules are the fix and must survive step 1:

- `.page__title-row h1` — `overflow-wrap: anywhere` and `min-width: 0`. **Wrapping is
  the fix, not a symptom.** A long title wrapping to two rows is intended behavior;
  bounding its height is fine, suppressing the wrap is not.
- `.page__actions` — `flex-wrap: wrap` and `min-width: 0` (not `flex-shrink: 0`).
- `.editor-rail` — `width: min(var(--rail-w, 300px), 40vw)`, with `margin-top: 38px`
  to line up with `.page`'s padding.
- The 1400 px clamp returning the rail to 300 px, and the 1040 px breakpoint that
  stacks it full-width and resets `.player--floating { right: 0 }`.

The main window is `minWidth: 940`, default `1280`. Any step that touches this must
re-measure with a long filename and Ask active — no overlap, no horizontal scroll,
and actions never collapsing to zero width.

Measured after step 4, on `germandeserterswarexperience_02_koettgen_128kb` (46
characters), Transcript tab active and Ask open:

```
width  overlap  h-scroll  rail           actions      title  toolbar
 1920  clear    no        380px @1530    1356-1474    32px   34px
 1600  clear    no        380px @1210    1036-1154    32px   34px
 1450  clear    no        380px @1060    893-1004     32px   34px
 1400  clear    no        300px @1090    918-1034     32px   34px
 1300  clear    no        300px @990     833-934      64px   34px
 1280  clear    no        300px @970     816-914      64px   34px
 1150  clear    no        300px @840     706-784      64px   34px
 1045  clear    no        300px @735     617-679      64px   34px
 1040  clear    no        810px @220     888-998      32px   34px   (stacked)
  980  clear    no        750px @220     837-938      64px   34px   (stacked)
  940  clear    no        710px @220     803-898      64px   34px   (stacked)
```

The actions row is far narrower than before the step — 118 px at 1920 against 294 px —
because search, the speaker toggle and Trim audio left the header. The title never
exceeds 64 px (two lines) now that it is clamped.

## Delivery sequence and file map

Each step is a separate commit that can be reverted on its own. Steps 0–2 fix what a
user actually hits; 3–5 are the visual and data work.

| Step | Work | Likely files | Reviewable result |
| --- | --- | --- | --- |
| 0. Key-point coverage | Spread kept key points across sections instead of taking the first six, and account for skipped malformed sections rather than dropping them silently. | `main/services/notes-jobs.ts` | An hour-long recording's key points span the recording. |
| 1. The three visible bugs | Search switches to Transcript before opening; default tab follows saved notes; key-point source becomes an expandable excerpt instead of a tooltip. | `routes/Editor.tsx`, `components/NotesPanel.tsx`, `styles.css` | Search always shows results; an unsummarized recording opens on its transcript; the evidence for a point is reachable by touch and keyboard. |
| 2. Tab semantics | `id`/`aria-controls`, roving tabindex, Left/Right and Home/End, visible focus, on both the content tabs and the rail strip. Add the "summary ready" marker from tab behavior rule 3. | `routes/Editor.tsx`, `styles.css` | Tabs are operable and announced; a summary that finishes in the background is discoverable. |
| 3. Notes presentation | Restyle summary and key points onto neutral surfaces; finish empty, queued, running, stale, error, and cancel states; correct the running label; link the setup state to settings. | `components/NotesPanel.tsx`, `styles.css`; `lib/useNotes.ts`, `shared/ipc.ts`, `main/services/notes-jobs.ts` only if adding stage data | Summary is readable and every state names the real work and a next action. |
| 4. Header and toolbar | Bound the title region, move transcript-only controls into a Transcript toolbar, keep Trim audio in the overflow menu, re-measure the breakpoints above. | `routes/Editor.tsx`, `styles.css` | A crowded header becomes a title block plus a scoped toolbar, with no lost commands and no layout regression. |
| 5. Library and settings | Add bounded notes preview/freshness to list data, update cards, group the model and auto-summary controls. | `main/db/recordings.ts`, `main/db/notes.ts`, `shared/types.ts`, `shared/ipc.ts`, `components/RecordingCard.tsx`, `components/KnowledgeBaseSettings.tsx`, `styles.css` | Saved notes help users find recordings; setup matches behavior. |

Deferred, to be planned separately: Ask as a main view, and any split view that shows
Ask and the transcript as peers.

### Progress

- [x] 0. Key-point coverage spans the whole recording
- [x] 1. Search switches to Transcript; default tab follows saved notes; key-point source is expandable
- [x] 2. Full tab semantics on both tab strips, plus the "summary ready" marker
- [x] 3. Notes presentation and truthful states
- [x] 4. Header title block and Transcript toolbar, breakpoints re-measured
- [x] 5. Library summary preview and Knowledge Base grouping

After each step: `npm run typecheck`, `npm run test:safety`, and for steps touching
the main process or IPC, `npm run build && npm run smoke`. Step 4 additionally needs
the breakpoint measurements.

## Verified

Contrast and focus, measured in the running app on both themes, with the
summary open and a key point’s source expanded. Backgrounds are composited
through semi-transparent layers, so a hovered row reports its real ratio.

| Element | Light | Dark | Size |
| --- | ---: | ---: | ---: |
| Summary prose | 17.76 | 15.31 | 16px |
| Summary metadata | 4.97 | 6.32 | 12px |
| Staleness pill and sentence | 5.28 | 7.52 | 12px |
| Key point text | 17.76 | 15.31 | 16px |
| Time chip | 4.55 | 4.80 | 12px |
| Show source | 4.97 | 6.32 | 12px |
| Content tab, idle | 4.68 | 6.90 | 12px |
| Content tab, selected | 16.71 | 16.72 | 12px |
| Header work status | 4.68 | 6.90 | 14px |

All clear of the 4.5 AA minimum for text this size. The time chip began at
3.32 / 3.82 using `--accent`, the button fill colour; it uses `--accent-text`
now. Focus rings are present on the content tabs, the rail tabs, the key-point
buttons, the source disclosures and the transcript toolbar buttons — a probe
that reports none for the toolbar or the rail is reading an element inside a
`hidden` panel, not a missing style.

Not done, deliberately: a route from Settings back to the recording. It needs
navigation state threaded through Settings for a trip most people make once,
while setting up a model, and the sidebar already returns to the library.

## Acceptance checklist

- A recording with notes opens Summary; one without notes opens Transcript.
  Completing a background job does not steal the active tab, and marks the Summary tab
  instead.
- Summary and Transcript are reachable with mouse and keyboard; tabs have correct
  accessible relationships and focus behavior. Transcript edits, search, filters, Ask
  draft/history, and playback survive view changes.
- A key point exposes its quote without a tooltip and can take the user to the right
  transcript moment. Key points span the whole recording, including an hour-long one.
- Search always reveals its results. Ask remains visible and usable at 940 px. Long
  titles do not displace the player, hide actions, or overlap the rail at any of the
  measured widths.
- Generation, queue, cancellation, failure, stale notes, missing model, and offline
  Ollama states each have a clear next action. Progress text never asserts a stage the
  backend has not reported, and never names an activity that is not where the time
  goes.
- Library previews distinguish summary from transcript and do not show stale summaries
  as current. List performance remains bounded for large libraries.
- Light and dark themes have readable contrast and visible focus; reduced motion is
  respected. Existing recording, transcript, export, speaker, marker, and playback
  functions remain available.

## Explicitly outside this pass

New Insights/To-dos generation, note editing, a new design system, a new app
navigation scheme, transcription or Ollama prompt optimization, Ask as a main view,
and an Ask/transcript split view. These can be planned separately after the core
workspace is reviewed in use.
