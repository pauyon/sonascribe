/**
 * Catalogue of speech-recognition models the app offers.
 *
 * Shared between processes: the renderer renders the picker from this list and
 * the main process resolves downloads from it, so there is one definition of
 * what "small.en" means. Deliberately short — a handful of curated options
 * spanning low-end to high-end hardware, not the full upstream model zoo, so
 * picking one doesn't require already knowing what a quantized GGML file is.
 */

/** Which recognition engine runs a model. */
export type AsrEngine = 'whisper' | 'parakeet'

export interface EngineSpec {
  id: AsrEngine
  label: string
  blurb: string
  /** Which sidecar binary this engine needs — see `services/sidecars.ts`. */
  sidecar: 'whisper-cli' | 'parakeet-cli'
}

export const ENGINES: EngineSpec[] = [
  {
    id: 'whisper',
    label: 'Whisper',
    blurb:
      'OpenAI Whisper via whisper.cpp. Widest language coverage, and the only engine here that takes a language hint.',
    sidecar: 'whisper-cli'
  },
  {
    id: 'parakeet',
    label: 'Parakeet',
    blurb:
      'NVIDIA Parakeet TDT. Faster than Whisper at comparable size, with notably better punctuation. Auto-detects language; the language setting does not apply.',
    sidecar: 'parakeet-cli'
  }
]

export interface ModelSpec {
  id: string
  label: string
  engine: AsrEngine
  /** Hugging Face repository the weights come from. */
  repo: string
  /** File within that repository, and the name used on disk. */
  file: string
  /** Exact pinned file size, used for both display and integrity verification. */
  sizeBytes: number
  /** SHA-256 from the pinned Hugging Face LFS metadata. */
  sha256: string
  /** 1 (slowest) to 5 (fastest) — relative, for the picker only. */
  speed: number
  /** 1 (roughest) to 5 (best) — relative, for the picker only. */
  accuracy: number
  languages: 'english' | 'multilingual'
  note: string
}

const WHISPER_REPO = 'ggerganov/whisper.cpp'
const PARAKEET_REPO = 'ggml-org/parakeet-GGUF'
const WHISPER_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1'
const PARAKEET_REVISION = '35156454d1a39de06863303dd209fd2bed6ee079'

export const MODELS: ModelSpec[] = [
  {
    id: 'tiny.en',
    label: 'Whisper Tiny (English)',
    engine: 'whisper',
    repo: WHISPER_REPO,
    file: 'ggml-tiny.en.bin',
    sizeBytes: 77_704_715,
    sha256: '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
    speed: 5,
    accuracy: 1,
    languages: 'english',
    note: 'Fastest. Good for testing or rough notes, not for a transcript you will rely on.'
  },
  {
    id: 'base.en',
    label: 'Whisper Base (English)',
    engine: 'whisper',
    repo: WHISPER_REPO,
    file: 'ggml-base.en.bin',
    sizeBytes: 147_964_211,
    sha256: 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
    speed: 4,
    accuracy: 2,
    languages: 'english',
    note: 'Usable for clear single-speaker audio.'
  },
  {
    id: 'small.en',
    label: 'Whisper Small (English)',
    engine: 'whisper',
    repo: WHISPER_REPO,
    file: 'ggml-small.en.bin',
    sizeBytes: 487_614_201,
    sha256: 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
    speed: 3,
    accuracy: 3,
    languages: 'english',
    note: 'A solid middle ground on a machine without much CPU headroom.'
  },
  {
    id: 'large-v3-turbo-q5_0',
    label: 'Whisper Large v3 Turbo (compressed)',
    engine: 'whisper',
    repo: WHISPER_REPO,
    file: 'ggml-large-v3-turbo-q5_0.bin',
    sizeBytes: 574_041_195,
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    speed: 2,
    accuracy: 4,
    languages: 'multilingual',
    note: 'Quantized Turbo. Close to full Turbo accuracy at a third of the size.'
  },
  {
    id: 'large-v3-turbo',
    label: 'Whisper Large v3 Turbo',
    engine: 'whisper',
    repo: WHISPER_REPO,
    file: 'ggml-large-v3-turbo.bin',
    sizeBytes: 1_624_555_275,
    sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
    speed: 2,
    accuracy: 5,
    languages: 'multilingual',
    note: 'Near large-v3 quality at roughly eight times the speed. The best Whisper option here.'
  },
  {
    id: 'parakeet-tdt-0.6b-v3-q4_0',
    label: 'Parakeet TDT 0.6B (compressed)',
    engine: 'parakeet',
    repo: PARAKEET_REPO,
    file: 'ggml-parakeet-tdt-0.6b-v3-q4_0.bin',
    sizeBytes: 355_615_679,
    sha256: 'aa7fe2f5fb47d863ca23e8b1d490632d63a2599f515268b6d6bd656158dad45e',
    speed: 5,
    accuracy: 4,
    languages: 'multilingual',
    note: 'Very fast and punctuates well for its size. Worth picking over the default if you are tight on disk or want the fastest possible pass.'
  },
  {
    id: 'parakeet-tdt-0.6b-v3-q8_0',
    label: 'Parakeet TDT 0.6B',
    engine: 'parakeet',
    repo: PARAKEET_REPO,
    file: 'ggml-parakeet-tdt-0.6b-v3-q8_0.bin',
    sizeBytes: 668_757_119,
    sha256: '4d64e9e96c2792186d072fde0034df0ad670cf680a2f53069052ead827fd600e',
    speed: 4,
    accuracy: 5,
    languages: 'multilingual',
    note: 'Less aggressively quantized — the default here. Best accuracy-per-second on the list, and the extra decoding headroom is worth it on anything less than a clean, close mic.'
  }
]

export const DEFAULT_ENGINE: AsrEngine = 'parakeet'
export const DEFAULT_MODEL_ID = 'parakeet-tdt-0.6b-v3-q8_0'

/** Which model to suggest for an engine the user hasn't picked one for yet. */
export function defaultModelForEngine(engine: AsrEngine): string {
  return engine === 'parakeet' ? DEFAULT_MODEL_ID : 'small.en'
}

export function findModel(id: string): ModelSpec | undefined {
  return MODELS.find((m) => m.id === id)
}

export function modelsForEngine(engine: AsrEngine): ModelSpec[] {
  return MODELS.filter((m) => m.engine === engine)
}

export function findEngine(id: AsrEngine): EngineSpec {
  const spec = ENGINES.find((e) => e.id === id)
  if (!spec) throw new Error(`Unknown engine: ${id}`)
  return spec
}

export function modelDownloadUrl(spec: ModelSpec): string {
  const revision = spec.engine === 'whisper' ? WHISPER_REVISION : PARAKEET_REVISION
  return `https://huggingface.co/${spec.repo}/resolve/${revision}/${spec.file}?download=true`
}

/** Runtime state of a model on this machine. */
export interface ModelStatus {
  id: string
  installed: boolean
  /** Bytes already on disk, including a partial download. */
  bytesOnDisk: number
  downloading: boolean
  /** 0..1 while downloading, or null when the total size isn't known yet. */
  fraction: number | null
  error: string | null
}

export interface ModelDownloadProgress {
  modelId: string
  receivedBytes: number
  totalBytes: number | null
  fraction: number | null
  done: boolean
  error: string | null
}
