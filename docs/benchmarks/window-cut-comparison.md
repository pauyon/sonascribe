# Speech-aware window cuts versus amplitude cuts (Windows, 2026-12-10)

PERF-03 asks whether VAD-guided boundaries beat the `silencedetect` cuts
`audio-chunks.ts` uses. The earlier attempt at the same problem — a fixed
500 ms overlap on either side of each window — lost up to 34 s of speech and
was not adopted (see [multispeaker-window-check.md](multispeaker-window-check.md)).
This compares the cut *positions* instead, holding everything else equal:
same fixture, same window count, same binary, same model, CUDA verified on
every window.

`compare-window-cuts.mjs` runs both arms. The speech-activity source is the
pyannote `segmentation.onnx` the app **already ships** for diarization, so
nothing new is downloaded; the diarizer's segments are unioned into "somebody
is talking" and the gaps between them are the candidate cut points. Both arms
then go through the same `planBoundaries` with identical parameters, so the
silence source is the only variable.

| Fixture | Amplitude silences found | Speech | Amplitude WER | VAD WER | Words (ref 2424) |
| --- | ---: | ---: | ---: | ---: | --- |
| Clean three-speaker, 877.65 s | 93 | 93.6% | 8.13% | **5.86%** | 2280 → 2331 |
| Degraded, 824.25 s | **0** | 98.9% | 50.70% | **49.34%** | 1237 → 1278 |

Both arms produced ordered timestamps. Cut placement, judged against the VAD
segments: amplitude put 1 of 7 cuts inside speech on the clean fixture and
6 of 6 on the degraded one; VAD put none inside speech in either. That last
comparison is partly self-referential — VAD cuts are scored by the same model
that chose them — so the honest evidence is the WER and word counts, which
are measured against the ground-truth reference.

## What the numbers say

**Cut placement genuinely matters.** On the clean fixture five of the seven
cuts are within half a second of each other in both arms. Moving only the
other two is worth 2.3 WER points and 51 recovered words — a 28% relative
error reduction from changing one or two boundaries.

**On noisy audio the current detector finds nothing at all.** The degraded
fixture yields **zero** silences at `-50dB:d=0.4`, because continuous babble
never drops that quiet. Every cut is then the evenly-spaced arithmetic
fallback, and all six landed mid-speech. This is a real weakness that the
clean fixture could not reveal, and it is unmeasured in any earlier report.

**But bad cuts are not what makes the degraded fixture score ~50%.** Fixing
all six mid-speech cuts moved WER by only 1.4 points. The dominant error
source there is the engine under babble and overlap, not the boundaries —
which is what [hard-audio-check.md](hard-audio-check.md) concludes separately
from Whisper reaching 13% on the same audio.

## Why this is not adopted

The accuracy result is good and the mechanism is sound, but the source of the
speech activity is too expensive to put in front of every transcription:
pyannote segmentation took **38.8 s** and **40.7 s** for these two fixtures
at the app's own `windowShiftRatio` of 0.25. A whole CUDA transcription of
the same audio takes 14–18 s. Running it first would roughly triple a GPU job
and add about 60% to a CPU one, to buy 2.3 WER points. That is the wrong
trade, so **no default changed and nothing was enabled.**

The cheap follow-up is a purpose-built VAD rather than a diarization model.
The pinned whisper.cpp build already supports one: `whisper-cli` exposes
`--vad`, `--vad-model`, `--vad-threshold` and friends, and the release ships
`whisper-vad-speech-segments.exe`. A silero VAD model is a few MB against
`segmentation.onnx`'s 6 MB plus the 40 MB embedding model it drags in, and it
does no clustering. That needs a new pinned asset (size, SHA-256 and notices,
as `fetch-sidecars.mjs` does for everything else), so it is a separate change,
not a tweak to this one.

## Caveats

Neither arm includes `parakeet.ts`'s `sweepTail` recovery, because the point
was to see the cuts' own effect; **both columns therefore understate the app**,
and the app's end-to-end figures are in the other two reports. The
final VAD window on the clean fixture shows this directly: it stopped 22.5 s
before its own end (222 words against amplitude's 251), the same early-stop
behaviour the overlap trial hit, and precisely what `sweepTail` is there to
recover. On the degraded fixture both arms show tail gaps above 61 s.

One machine, one model, one language, two fixtures. Window count was fixed at
seven or eight by a 120 s target rather than by free memory, so these are not
the app's own window counts.
