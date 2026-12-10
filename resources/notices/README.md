# Third-party components bundled with SonaScribe

The app ships executable helpers and two ONNX models outside `app.asar`.
This file and the license texts beside it are included in each installer at
`resources/notices/`. Model-specific licenses are at `resources/models/`.

| Component | Origin | Bundled notice |
| --- | --- | --- |
| FFmpeg, Windows/Linux LGPL variant | [BtbN dated build](https://github.com/BtbN/FFmpeg-Builds/releases/tag/autobuild-2026-12-08-12-40), upstream [FFmpeg sources](https://github.com/FFmpeg/FFmpeg/tree/2b5f17425f) | `FFmpeg-LGPL-3.0.txt` and `FFmpeg-GPL-3.0.txt` (LGPLv3 incorporates GPLv3 terms) |
| FFmpeg, macOS GPL build | [ffmpeg-static b6.1.1](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1), upstream [FFmpeg sources](https://ffmpeg.org/download.html#get-sources) | `FFmpeg-GPL-3.0.txt`; verify the binary's `ffmpeg -L` output on the Mac build before distribution |
| whisper.cpp CLI, including Parakeet CLI | [whisper.cpp b4938](https://github.com/ggml-org/whisper.cpp/releases/tag/b4938) | `whisper-MIT.txt` |
| sherpa-onnx diarization CLI | [sherpa-onnx v1.13.6](https://github.com/k2-fsa/sherpa-onnx/releases/tag/v1.13.6) | `sherpa-Apache-2.0.txt` |
| Speaker segmentation ONNX | [sherpa-onnx model release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-segmentation-models) | `resources/models/segmentation.LICENSE` |
| Speaker embedding ONNX | [sherpa-onnx ONNX conversion](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models), originating from [NVIDIA TitaNet-S](https://catalog.ngc.nvidia.com/orgs/nvidia/nemo/models/titanet_small) | `resources/models/speaker-embedding.LICENSE` (NeMo Toolkit Apache-2.0) |

The Windows CLI archives also carry OpenBLAS, SDL2, and ONNX Runtime shared
libraries. Their upstream notices and the macOS FFmpeg redistribution terms
need final maintainer review before a public release; see `docs/sidecars.md`
in the source repository. No CUDA archive is bundled in the installer.
