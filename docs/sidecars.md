# Sidecar provenance and release limits

`node scripts/fetch-sidecars.mjs --verify-lock` checks that every configured
platform asset has a size and SHA-256 entry. The fetch script verifies the
download before extraction and rejects archive traversal and link entries.
The lock is in `scripts/fetch-sidecars.mjs` so an installer never silently
changes binaries when an upstream `latest` tag advances.

| Family | Source/release | Platforms | License and distribution note |
| --- | --- | --- | --- |
| FFmpeg | [BtbN FFmpeg-Builds dated build](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-12-08-12-40) | Windows x64/arm64, Linux x64/arm64 | LGPL build variant; preserve bundled notices and corresponding source information. |
| FFmpeg | [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1) | macOS x64/arm64 | GPL binary build; review redistribution obligations before publishing. |
| whisper-cli and parakeet-cli | [whisper.cpp b4938](https://github.com/ggml-org/whisper.cpp/releases/tag/b4938) | Windows x64, Linux x64/arm64 | MIT engine; bundled third-party dependencies may carry their own notices. Windows arm64 and macOS require a local build or PATH installation. |
| sherpa-onnx diarization CLI | [sherpa-onnx v1.13.6](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.13.6) | Windows x64, Linux x64, macOS x64/arm64 | Apache-2.0 engine; verify notices for bundled ONNX Runtime. The fetch script omits this CLI on Linux arm64 and Windows arm64 instead of installing an incompatible x64 binary. |
| Segmentation ONNX | [speaker-segmentation-models release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models) | All | The archive includes an MIT LICENSE (Copyright 2022 CNRS), retained as `segmentation.LICENSE`. Fetching now uses immutable GitHub asset ID `197666131`, with a separately calculated size and SHA-256. |
| Speaker embedding ONNX | [speaker-recongition-models release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models) | All | [NVIDIA's TitaNet-S model card](https://catalog.ngc.nvidia.com/orgs/nvidia/nemo/models/titanet_small) says its license is the NeMo Toolkit license. The [NeMo r1.19.0 license](https://github.com/NVIDIA/NeMo/blob/r1.19.0/LICENSE) is Apache-2.0, fetched, hash-checked and shipped as `speaker-embedding.LICENSE`. Fetching uses immutable GitHub asset ID `198917204` and a separately calculated size and SHA-256. The ONNX conversion's attribution and redistribution still require final maintainer review. |

The two model downloads now address fixed GitHub release asset IDs rather than
moving tags. A removed asset would fail the fetch, so an authorized mirror is
still useful for long-term availability. The lock makes any byte change fail
closed. `resources/notices/` and the model license files are packaged for a
maintainer's final third-party notice review.
An unsigned Windows x64 installer was built locally for verification, with
`win.signAndEditExecutable=false` to avoid a Windows symlink privilege failure
while unpacking Electron Builder's signing helper. Its packaged sidecar files
matched the staged files by SHA-256. It was not installed, signed or published.
