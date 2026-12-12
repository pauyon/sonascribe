# Long recording summary latency audit — 2026-12-11

## What the current code does

`notes-jobs.ts` reads the saved transcript, divides it into approximately
6,000-character sections, and sends each section to Ollama **one after the
other**. For multiple sections, it makes one more request to combine the
section summaries. It waits for a complete JSON response from each request.
The model is asked for a summary, 2–4 key points, and verbatim supporting
quotes per section. The JSON schema does not constrain response length. A
single slow response can take up to the per-request 10-minute timeout.

Notes also use the shared background inference slot. An automatic notes job
waits behind transcription or speaker detection, and active capture blocks new
background jobs from starting. That queue time is separate from Ollama
generation time. Before this
audit, product logs recorded only the final section count, so a slow real job
could not be attributed to queue wait, model loading, prompt processing, or
output generation.

## Controlled measurement

The public 13.7-minute LibriSpeech reference used in the earlier notes spike
was repeated five times to make a **73.5-minute, 67,570-character synthetic
transcript**. This tests code-path scaling, not meeting-summary quality. The
benchmark used the production sectioning, prompts, schema, and `keep_alive`
setting, with `llama3.2:3b` on Windows. Ollama 0.40.21 reported the model as
20% CPU / 80% GPU on an RTX 3050 Ti Laptop GPU with 4 GB VRAM. The model was
already loaded. Raw response timings and token counts are in
[notes-production-73m.json](notes-production-73m.json); no transcript or model
output is stored in that report.

| Stage | Result |
| --- | ---: |
| Sections | 12, plus one final reduction call |
| Total elapsed | **135.8 s** |
| Ollama prompt processing | 14.2 s |
| Ollama output generation | **119.5 s** |
| Ollama model loading | 0.1 s, warm model |
| Prompt tokens across calls | 23,147 |
| Output tokens across calls | 4,748 |
| Slowest completed call | 12.5 s |

Output generation was about **88% of wall time**. The first twelve section
calls finished in 8.1–12.5 seconds each; the final reduction took 11.6
seconds. This is why latency grows with recording length: longer transcripts
produce more sequential requests, and each request generates hundreds of
tokens. The earlier [notes spike](notes-spike.md) measured approximately 41
seconds warm versus 109 seconds on its first 13.7-minute run, indicating that
a cold model load can add substantially more time. Its prompt and fixture
differed, so that cold delta is not an exact adjustment to this run.

A separate run of the older spike request had one section exceed 2½ minutes
and was stopped. The production prompt completed the corresponding section in
11.8 seconds during the full run. The cause of that outlier is unproven; it
does show why per-call metrics and a cancelable request matter.

## Findings and next changes

1. **Primary latency:** serial model output generation. Prompt evaluation was
   about 10% of the measured time. More transcript characters mean more calls;
   a larger or mostly CPU-resident model may be much slower. Running these
   calls concurrently on a 4 GB GPU has no measured benefit and could raise
   memory pressure.
2. **Cold start and queue wait:** the first request may load the model, and
   automatic notes wait for the shared background slot. Both are now logged
   separately from per-call model timings. The app still needs a real slow
   recording trace before assigning its delay to one of them.
3. **Output size is controllable:** a single-section trial requesting a
   40-word summary, two short key points, and short quotes returned 176
   tokens in 5.7 seconds with 2/2 quotes verified. The existing prompt's
   corresponding section returned 333 tokens in 9.8 seconds. This is a
   promising latency change, but one synthetic section does not establish
   summary quality. Test on a real meeting before changing the product prompt.
4. **Long-recording coverage bug:** `keyPoints.slice(0, 6)` keeps points from
   the earliest sections, potentially excluding the rest of an hour-long
   recording. A malformed section response is also skipped, leaving that
   section out of the final summary. Fix coverage and failure behavior before
   claiming that long summaries represent the entire recording.
5. **Very long recordings:** the reduction request joins all section
   summaries once and is not recursively bounded. This was safe at 73.5
   minutes but can eventually exceed `chat()`'s 100,000-character limit.

The product now logs queue wait, each section's wall time and Ollama load,
prompt, output, and token metrics, plus total notes-job time. These logs contain
no transcript or generated text. The next diagnostic step is to compare those
numbers from an actual slow recording with this controlled baseline.
