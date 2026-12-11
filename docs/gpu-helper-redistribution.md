# GPU helper redistribution review (Windows CUDA whisper.cpp build)

This is an engineering summary of published license terms, not legal advice.
Where the terms are ambiguous it says so and leaves the call to the project
owner. Nothing here has been reviewed by a lawyer.

## Question

May SonaScribe offer an in-app download of the prebuilt `whisper-cublas-12.4.0-bin-x64.zip`
from whisper.cpp release `b4938` (the tag `scripts/fetch-sidecars.mjs` pins as `WHISPER_TAG`),
and what would that carry?

## The asset

The local candidate in `.smoke-cache/cuda/` is byte-identical to the GitHub release asset. Sizes
and SHA-256 values below match `gh api repos/ggml-org/whisper.cpp/releases` for tag `b4938`
(GitHub reports the digest as `sha256:...`).

| Asset | Size (bytes) | SHA-256 |
| --- | --- | --- |
| whisper-cublas-12.4.0-bin-x64.zip | 671045732 | c1b17166e1e31a91cc8e9c1f910d3785e3ce757bb2958bf9dce13fdb4880005f |
| whisper-cublas-11.8.0-bin-x64.zip | 269896802 | 2510ae3fe25af5cd7fed55ff71a97a5b1bcc7ea27e88e98d1d53229761a0857d |

The zip contains `Release/` only. Neither extracted tree (`extracted/`, `extracted-12.4/`) holds
any license, EULA, README or notice file. Third-party notices would not arrive with the download.

## Contents of `extracted-12.4/Release`

| Group | Files (bytes) | Origin |
| --- | --- | --- |
| whisper.cpp / ggml build output | whisper-cli.exe 489984, parakeet-cli.exe 385536, whisper.dll 1310720, parakeet.dll 571904, ggml.dll 66560, ggml-base.dll 651776, ggml-cuda.dll 537670144, ggml-cpu-{alderlake,cannonlake,cascadelake,haswell,icelake,sandybridge,skylakex,sse42,x64}.dll (768000 to 850944 each) | whisper.cpp / ggml, MIT |
| Other whisper.cpp build outputs (unneeded) | llama.dll 2452480, bench/command/main/stream.exe, whisper-{bench,command,lsp,quantize,server,stream,talk-llama,vad-speech-segments}.exe, parakeet-quantize.exe, wchess.exe, test-*.exe | built from the whisper.cpp tree; `llama.dll` provenance and license are unverified |
| NVIDIA CUDA runtime redistributables | cudart64_12.dll 553984, cublas64_12.dll 100033536, cublasLt64_12.dll 473551360, nvblas64_12.dll 331776, nvrtc64_120_0.dll 44738048, nvrtc-builtins64_124.dll 5367808 | NVIDIA CUDA Toolkit 12.4 |
| Other third party | SDL2.dll 2500096 | SDL (zlib license); not verified from this archive |

`extracted/` (CUDA 11.8) has the same whisper/ggml/test set, plus `cudart64_110.dll 526848`,
`cudart32_110.dll 467456`, `nvrtc64_112_0.dll 40629248`, `nvrtc-builtins64_118.dll 7909888`,
`cuinj64_118.dll 1317376`, and `ggml-cuda.dll 537292800`. It has no cuBLAS DLLs, so cuBLAS appears to be
statically linked or absent in that variant (unverified). `cuinj64_118.dll` is not in the portion of
Attachment A that was fetched, and its redistributability is unverified. The 12.4 archive is the
natural candidate because every NVIDIA DLL in it matches a name in Attachment A.

## whisper.cpp and ggml (MIT)

`resources/notices/whisper-MIT.txt` is already shipped and reads "Copyright (c) 2023-2026 The ggml
authors". The upstream file at
`https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/LICENSE` carries the same copyright
line. MIT requires that the copyright and permission notice be included in all copies or
substantial portions. The existing notice file and `resources/notices/README.md` row for
"whisper.cpp CLI" already cover the CPU build; a CUDA build from the same source tree needs no
new MIT text, only an updated README row naming the CUDA variant.

## NVIDIA CUDA runtime libraries

Source: NVIDIA CUDA Toolkit EULA, `https://docs.nvidia.com/cuda/eula/index.html` (page header v13.5)
and the 12.4 archive copy `https://docs.nvidia.com/cuda/archive/12.4.0/eula/index.html`. Both were
read through a summarizing fetch tool, so the quotations below are as reported by that tool and
should be re-checked against the pages before relying on them. The two pages show conflicting
dates (top "Last updated: January 26, 2026", footer "Dec 03, 2026"), which the page does not explain.

Attachment A, Windows list (current page), relevant entries:

| Library | Listed file |
| --- | --- |
| CUDA Runtime | cudart.dll |
| CUDA BLAS | cublas.dll, cublasLt.dll |
| "Drop-in" BLAS | nvblas.dll |
| Runtime Compilation | nvrtc.dll, nvrtc-builtins.dll |

The 12.4 archive page lists the same six names as distributable. Attachment A is introduced with
"The following CUDA Toolkit files may be distributed with applications developed by you".

Conditions that matter, as reported:

- "Your application must have material additional functionality, beyond the included portions of the SDK."
- "The distributable portions of the SDK shall only be accessed by your application."
- "The terms under which you distribute your application must be consistent with the terms of this Agreement."
- "you may not distribute or sublicense the SDK as a stand-alone product."
- The license is described as non-transferable and without the right to sublicense (section 1.1.1).
- Section 1.2(7) has the developer defend and indemnify NVIDIA for critical-application use and use
  outside the agreement.
- The fetched text reportedly does not require the EULA text to accompany the DLLs and does not say
  its terms bind end users. This is an absence in a summarized read and is unverified.

The 12.4 DLL filenames carry a version suffix (`cublas64_12.dll`, `nvrtc64_120_0.dll`), while
Attachment A lists unversioned names. Treating them as the same files is a reasonable reading, but
it is an inference.

## Third-party prebuilt binary versus NVIDIA's own redistributables

The EULA grants the right to the developer who accepted it, to distribute the files "with
applications developed by you". The whisper.cpp project, not SonaScribe, bundled the DLLs into the
release zip. The fetched text does not address redistributing another developer's bundle, and the
non-transferable, non-sublicensable language cuts against assuming SonaScribe inherits that
project's grant. Whether SonaScribe can lean on the upstream project's compliance, or must instead
hold its own accepted EULA and source the DLLs from NVIDIA itself, is not settled by the text. It is
a judgement call below.

## What an in-app download would require (engineering)

1. Pin the immutable asset the way the script already does for other assets. Use the GitHub asset
   ID URL (as for the sherpa models: `https://api.github.com/repos/ggml-org/whisper.cpp/releases/assets/<id>`)
   plus size and SHA-256 from the table above. The asset ID for the 12.4 file is not recorded in
   this doc and must be fetched from the release API before pinning.
2. Download on user opt-in only into `<userData>`, verify size and SHA-256 before extracting, and
   extract only the needed members (whisper-cli.exe, parakeet-cli.exe, `ggml*.dll`, `whisper.dll`,
   `parakeet.dll`, and the CUDA DLLs). Skip the test and demo executables.
3. Add notices to `resources/notices/` (shipped by `electron-builder.config.cjs`, line 56):
   keep `whisper-MIT.txt`, add a row to `README.md` for the CUDA variant, and add the NVIDIA CUDA
   Toolkit EULA text or a link to it, naming the six DLLs. Because the zip ships no notices, the
   app must supply them itself. SDL2's zlib notice is needed if `SDL2.dll` is kept (not needed for
   `whisper-cli.exe`, which can be skipped).
4. Present the NVIDIA terms to the user before download if the owner decides acceptance is wanted.
5. Never ship the CUDA archive inside the installer. `resources/notices/README.md` currently states
   "No CUDA archive is bundled in the installer." That stays true under a runtime download model,
   but it would need rewording to describe the optional download.

## Judgement calls for the project owner (not settled legal fact)

- Whether SonaScribe has the right to redistribute NVIDIA DLLs it obtained from a third party's
  release asset, versus fetching them from NVIDIA's own distribution or having users install the
  CUDA runtime themselves. The EULA text read here does not answer this.
- Whether the "material additional functionality" and "only accessed by your application"
  conditions are met when the DLLs sit in a user-data folder next to a helper executable. This
  looks satisfiable but is an interpretation.
- Whether a runtime download (the app fetching, not shipping) changes the distribution analysis.
  Not addressed by the text read.
- Which EULA version governs a 12.4 DLL fetched in 2026: the 12.4 archive page or the current v13.5.
  The Attachment A names matched in both reads.
- Whether `cuinj64_118.dll`, `llama.dll` and `SDL2.dll` need separate treatment. All unverified.
- The summarizing fetch tool was the only reader of the NVIDIA pages. A human should read
  Attachment A and sections 1.1 and 1.2 directly before committing to this feature.

## Sources

- `scripts/fetch-sidecars.mjs` (`WHISPER_TAG = 'b4938'`, `LOCK` table, `lockedAsset`)
- `resources/notices/README.md`, `resources/notices/whisper-MIT.txt`
- `electron-builder.config.cjs` (notices packaged at line 56)
- `.smoke-cache/cuda/` listings and SHA-256 of the two zips
- GitHub release API for `ggml-org/whisper.cpp`, tag `b4938`
- https://raw.githubusercontent.com/ggml-org/whisper.cpp/master/LICENSE
- https://docs.nvidia.com/cuda/eula/index.html
- https://docs.nvidia.com/cuda/archive/12.4.0/eula/index.html
