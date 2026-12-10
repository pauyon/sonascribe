# Long Parakeet window check (Windows, 2026-12-10)

The fixture is 14 exact repeats of the licensed LibriSpeech `repeat-0001.wav` clip. It lasts 625.450 seconds and its SHA-256 is `4521e6ed17e2229785418e9d296b17d84e8c30245cc0c0f54f456d399a32fdc7`. The reference is the 129-word clip transcript repeated 14 times. This checks window seams and throughput on continuous known speech, but repetition is much easier than a real meeting.

Hardware: Windows 11 build 26200, Ryzen 7 5800U, RTX 3050 Ti Laptop GPU, 16 GB RAM. Model: pinned Parakeet TDT 0.6B q4. Each run used a fresh isolated app profile and the complete import → model check → resample → split → inference → save pipeline. The CUDA run used the explicitly selected CUDA 12.4 candidate. The CPU run used the bundled BLAS binary after an intentionally failing candidate triggered fallback.

| Run | Windows | Inference | Total app job | Words | Word errors | Timestamp order |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| CPU, 16 threads | 10 | 58.1 s | 60.8 s | 1,806 | 0 | valid |
| CUDA, one worker | 11 | 19.3 s | 22.5 s | 1,806 | 0 | valid |

The number of windows changed with free memory at job start. A trial capping CPU work at eight threads completed in 90.9 seconds with the same 1,806 words, so that cap was reverted. These are single runs, not three-run medians; OS file caches and available memory varied. Peak RAM and VRAM were not captured. The result supports bounded chunking and an optional CUDA path on this machine. It does not prove 30–60 minute jobs will finish in seconds or establish behavior on AMD, macOS, Linux, varied speakers, or other languages.
