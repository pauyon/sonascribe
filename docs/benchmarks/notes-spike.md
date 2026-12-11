# Step 0 spike — can a local model write summary + key points?

Gate for `docs/plans/recording-notes-plan.md`. Run with
`node scripts/spike-notes.mjs --text <transcript> --model <model> --runs N`;
raw numbers in `notes-spike.json`.

## Verdict: passes, with one design change

| Measure | Result | Bar |
| --- | --- | --- |
| Valid structured JSON | **100%** (4/4 requests × 2 runs) | ~95% |
| Quotes that are real transcript text | **8/8, zero invented** | the feature's premise |
| Wall clock, 13.7 min of speech | **41 s** warm (109 s first run, cold load) | background-job scale |
| Peak Ollama RSS | **4.5 GB** | must be gated |

Model `llama3.2:3b`, CPU, Ollama 's `format` JSON-schema parameter,
`temperature: 0`. Source: `hard-speaker-90.trans.txt`, 2,425 words / 13,506
characters / 122 utterances / 3 sections.

## The finding that changes the design

**The model quotes accurately but cites the wrong utterance.** Every key point
carried a long verbatim passage from the transcript — nothing was fabricated —
but the `sourceRef` it attached rarely matched, because quotes routinely span
several utterances:

```
[wrongRef] ref=u15
  "RESOLVE ON RAVISHING LEOCADIA AND TO CARRY THAT DESIGN INTO EFFECT WAS THE
   WORK OF A MOMENT ... THE NUMERICAL STRENGTH OF THE FACTIONS WAS ABOUT EQUAL"
```

That passage is real and continuous in the source; it simply covers u15 through
u18, so no single reference is correct. One response even emitted ` / ` where it
had crossed an utterance boundary.

So **do not trust `sourceRef`.** Resolve the location by searching for the
quote across utterances and derive the time range from the first and last
utterance it touches. That is deterministic, app-side, and takes the model's
weakest skill — bookkeeping — off the critical path. Keep "drop the key point
if the quote cannot be found at all" as the grounding check: it still catches
real fabrication, which is the thing that matters.

## Two measurement bugs found first, worth not repeating

The first two runs reported **0% quote match**, which was the harness, not the
model:

1. The fixture holds its whole transcript on one line, so it loaded as a single
   122-sentence "utterance" and the model had no real references to cite. Fixed
   by splitting long lines into ~20-word utterances, as an ASR engine emits
   them.
2. The scorer searched the *rendered* section, which interleaves `[uN]`
   markers, so the marker text broke any quote spanning two utterances. Every
   such quote scored as "invented". Fixed by searching the joined utterance text
   and adding a partial-credit band.

Both bugs pointed the same way — toward "the model fabricates" — and both were
wrong. The corrected numbers invert the conclusion.

## What this does not measure

LibriSpeech is read audiobook prose, not conversation. The mechanics —
structured output, map-reduce, quote groundedness, timing, memory — transfer.
**Whether a summary of a real meeting is actually useful does not.** That needs
a real recording and a human reading it, and remains open.

## Consequences for the build

- Resolve quotes by search; ignore the model's `sourceRef`.
- 4.5 GB peak means notes must not run beside transcription — gate on
  `job-resources.ts`, as planned, and treat automatic generation as unsafe to
  default on for low-memory machines.
- ~3 s per minute of audio warm, so a 60-minute recording lands near 3 minutes.
  Background-job scale, not interactive: the UI must never block on it.
