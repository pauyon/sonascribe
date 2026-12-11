# Model load cost and the persistent-worker question (Windows, 2026-12-10)

PERF-03 makes persistent inference workers **conditional**: investigate them
only if model load proves to be a real bottleneck. This is that measurement.

Hardware and binaries as in the other reports: Ryzen 7 5800U, RTX 3050 Ti
Laptop GPU, 16 GB RAM, Parakeet q4 (`ggml-parakeet-tdt-0.6b-v3-q4_0.bin`),
pinned BLAS helper for CPU and the local pinned CUDA 12.4 candidate for GPU.

## The fixed cost per process

Clips of 5, 15, 30, 60 and 120 s were cut from the three-speaker fixture and
transcribed three times each, taking the median, so startup can be separated
from inference rather than guessed at.

| Clip | CPU median | CUDA median |
| ---: | ---: | ---: |
| 5 s | 683 ms | 851 ms |
| 15 s | 1119 ms | 913 ms |
| 30 s | 1854 ms | 1023 ms |
| 60 s | 3952 ms | 1337 ms |
| 120 s | 9423 ms | 2135 ms |

CPU cost per audio second is **not** constant — about 44 ms/s between the 5 s
and 15 s clips but 91 ms/s between 60 s and 120 s — so a single straight-line
fit understates the intercept. Taken from the short end, the fixed cost is
roughly **0.45 s on CPU** and **0.75–0.82 s on CUDA**. The CLI's own
`parakeet_print_timings: load time = 382.54 ms` on CPU agrees.

## What it costs a real job

The 14.6-minute fixture was cut into the eight windows the Lower-memory
profile chose, then run two ways: one invocation per window, as
`parakeet.ts` does today, and one invocation over all eight.

| Backend | Per window | One invocation | Saved |
| --- | ---: | ---: | ---: |
| CPU | 65.3 s | 62.3 s | 3.0 s (4.6%) |
| CUDA | 16.1 s | 10.6 s | 5.6 s (34.6%) |

CUDA initialization was verified on all eight separate windows and on the
batched run, so the GPU figures are not a silent CPU fallback.

## Decision: not worthwhile as persistent workers

Model load is ~5% of a CPU job — not a bottleneck. It is ~35% of a CUDA job,
but the absolute saving is about 5.6 s on a 14.6-minute recording, and the
whole of it is reachable **without** a persistent worker: `parakeet-cli`
accepts `file0 file1 ...` and loads the model once for all of them, staying a
single run-to-completion process. `CLAUDE.md`'s rule that spawn-per-call is
fine while run-to-completion therefore keeps holding, and no long-lived
server has to be started, supervised or torn down.

So the conditional investigation closes: **persistent workers are not
implemented and are not recommended.** A batched invocation is the cheaper
way to the same gain if it is ever wanted. It is not free either, and was not
adopted here:

- Output stays attributable — each file's results follow a
  `Processing file: <path>` line — but `parakeet.ts` would have to split on
  that marker instead of parsing one token table per process.
- Per-window progress would have to come from those markers as they arrive,
  rather than from process exits.
- It serializes the windows into one process, so the CPU worker pool's
  parallelism would be lost. On the GPU path that costs nothing today,
  because `parakeet.ts` already forces `workers = 1` when an accelerator is
  in use — which is also why the CUDA saving is this large.

Measured on one machine, one model and one fixture; a bigger model or a
cold file cache would move the fixed cost.
