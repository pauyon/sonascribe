import { execFile } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { ActiveAsrBackend, AsrBackend } from '@shared/ipc'
import type { TranscribeOptions } from './transcription'

type EngineBinary = 'whisper-cli' | 'parakeet-cli'
type GpuBackend = Exclude<AsrBackend, 'auto' | 'cpu'>

const disabledCandidates = new Set<string>()

export interface AcceleratorCandidate {
  exe: string
  backend: GpuBackend
}

/** An explicit GPU build lives beside its libraries. Missing builds use the CPU helper. */
export function acceleratorCandidate(name: EngineBinary, options: Pick<TranscribeOptions, 'backend' | 'acceleratorDir'>): AcceleratorCandidate | null {
  const { backend, acceleratorDir } = options
  // Keep the original environment-variable trial working for local benchmarks.
  const legacyDir = backend === 'auto' && !acceleratorDir && process.platform === 'win32'
    ? process.env.SONASCRIBE_EXPERIMENTAL_CUDA_DIR
    : null
  const autoBackend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'cuda' : 'vulkan'
  const selectedBackend = backend === 'auto' ? (acceleratorDir || legacyDir ? autoBackend : null) : backend
  const folder = backend === 'auto' ? acceleratorDir || legacyDir : acceleratorDir
  if (!selectedBackend || selectedBackend === 'cpu' || !folder || !isAbsolute(folder)) return null

  const exe = join(folder, process.platform === 'win32' ? name + '.exe' : name)
  if (disabledCandidates.has(selectedBackend + ':' + exe)) return null
  try {
    accessSync(exe, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return { exe, backend: selectedBackend }
  } catch {
    return null
  }
}

/** A file check for Settings; runtime GPU initialization is verified by the runner. */
export function acceleratorStatus(
  name: EngineBinary,
  options: Pick<TranscribeOptions, 'backend' | 'acceleratorDir'>
): { backend: ActiveAsrBackend; state: 'cpu' | 'ready' | 'unavailable'; message: string } {
  const autoBackend: ActiveAsrBackend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'cuda' : 'vulkan'
  const backend = options.backend === 'auto' ? autoBackend : options.backend
  const configured = options.acceleratorDir || (options.backend === 'auto' && process.platform === 'win32'
    ? process.env.SONASCRIBE_EXPERIMENTAL_CUDA_DIR : null)
  if (backend === 'cpu' || (options.backend === 'auto' && !configured)) {
    return { backend: 'cpu', state: 'cpu', message: 'The standard CPU helper will be used.' }
  }
  if (acceleratorCandidate(name, options)) {
    return { backend, state: 'ready', message: `${name} was found. GPU initialization is checked when transcription runs.` }
  }
  return { backend, state: 'unavailable', message: `${name} is unavailable in the chosen folder or was disabled after a failed run. CPU will be used.` }
}

/** A GPU-capable CLI can still initialize CPU, so verify its runtime report. */
export function acceleratorWasUsed(output: string, backend: GpuBackend): boolean {
  const name = backend === 'cuda' ? 'CUDA\\d*' : backend === 'vulkan' ? 'Vulkan\\d*' : 'Metal\\d*'
  return new RegExp('using ' + name + ' backend', 'i').test(output)
    && !new RegExp('failed to initialize ' + name + ' backend', 'i').test(output)
}

export function disableAcceleratorCandidate(name: EngineBinary, candidate: AcceleratorCandidate, reason: unknown): void {
  disabledCandidates.add(candidate.backend + ':' + candidate.exe)
  // Native output may contain local paths or transcript text; log only the failure class.
  const message = reason instanceof Error
    ? (reason.message === 'GPU backend was not initialized' ? reason.message : reason.name)
    : 'unknown error'
  console.warn('[asr] ' + name + ' ' + candidate.backend + ' candidate failed; retrying with CPU: ' + message)
}

const execFileAsync = promisify(execFile)
const PROBE_TIMEOUT_MS = 8_000

/** Display adapters, probed once: a backend choice is only sensible against present hardware. */
let adapterProbe: Promise<string[]> | null = null

async function probeAdapters(): Promise<string[]> {
  try {
    if (process.platform === 'win32') {
      const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const { stdout } = await execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance -ClassName Win32_VideoController | Select-Object -ExpandProperty Name'],
        { timeout: PROBE_TIMEOUT_MS, windowsHide: true })
      return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    }
    if (process.platform === 'darwin') {
      const { stdout } = await execFileAsync('/usr/sbin/system_profiler', ['-json', 'SPDisplaysDataType'],
        { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 << 20 })
      const parsed: unknown = JSON.parse(stdout)
      const items = (parsed as { SPDisplaysDataType?: Array<Record<string, unknown>> }).SPDisplaysDataType ?? []
      return items.map((item) => String(item._name ?? '').trim()).filter(Boolean)
    }
    const { stdout } = await execFileAsync('lspci', [], { timeout: PROBE_TIMEOUT_MS })
    return stdout.split(/\r?\n/).filter((line) => /vga|3d controller|display/i.test(line))
      .map((line) => line.replace(/^\S+\s+/, '').trim()).filter(Boolean)
  } catch {
    // A probe failure is not a backend failure; the runner still verifies GPU initialization.
    return []
  }
}

export function gpuAdapters(): Promise<string[]> {
  adapterProbe ??= probeAdapters()
  return adapterProbe
}

/** Does any present adapter plausibly serve this backend? `unknown` when the probe found nothing. */
export function backendHardwareSupport(backend: ActiveAsrBackend, adapters: string[]): 'supported' | 'absent' | 'unknown' {
  if (backend === 'cpu') return 'supported'
  if (backend === 'metal') return process.platform === 'darwin' ? 'supported' : 'absent'
  if (adapters.length === 0) return 'unknown'
  if (backend === 'cuda') return adapters.some((name) => /nvidia|geforce|quadro|tesla|rtx|gtx/i.test(name)) ? 'supported' : 'absent'
  // Vulkan is served by any modern discrete or integrated adapter.
  return 'supported'
}

export interface HelperBuild {
  version: string | null
  libraries: string[]
}

const helperBuilds = new Map<string, Promise<HelperBuild>>()

/** whisper-cli reports its whisper.cpp version; both CLIs print the ggml libraries they load. */
async function probeHelperBuild(exe: string): Promise<HelperBuild> {
  try {
    const { stdout, stderr } = await execFileAsync(exe, ['--version'],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20, cwd: dirname(exe) })
    const output = stdout + stderr
    return {
      version: /whisper\.cpp version:\s*(\S+)/i.exec(output)?.[1] ?? null,
      libraries: [...output.matchAll(/loaded (\S+) backend/gi)].map((match) => match[1])
    }
  } catch {
    return { version: null, libraries: [] }
  }
}

export function helperBuild(exe: string): Promise<HelperBuild> {
  const existing = helperBuilds.get(exe)
  if (existing) return existing
  const probe = probeHelperBuild(exe)
  helperBuilds.set(exe, probe)
  return probe
}

/** A GPU helper built from a different whisper.cpp release can disagree with the bundled model handling. */
export function helperVersionMatch(helper: string | null, bundled: string | null): 'match' | 'mismatch' | 'unknown' {
  if (!helper || !bundled) return 'unknown'
  return helper === bundled ? 'match' : 'mismatch'
}

export interface BackendReport {
  backend: ActiveAsrBackend
  state: 'cpu' | 'ready' | 'unavailable' | 'mismatch'
  message: string
  adapters: string[]
  helperVersion: string | null
  bundledVersion: string | null
}

/**
 * The full Settings report: file presence, present hardware and helper version.
 * A mismatch still allows the run — the runner verifies GPU initialization and falls back to CPU.
 */
export async function backendReport(
  name: EngineBinary,
  options: Pick<TranscribeOptions, 'backend' | 'acceleratorDir'>,
  bundledExe?: string
): Promise<BackendReport> {
  const basic = acceleratorStatus(name, options)
  const [adapters, bundled] = await Promise.all([
    gpuAdapters(),
    bundledExe ? helperBuild(bundledExe) : Promise.resolve<HelperBuild>({ version: null, libraries: [] })
  ])
  const report: BackendReport = {
    ...basic, adapters, helperVersion: null, bundledVersion: bundled.version
  }
  if (basic.state !== 'ready') {
    if (basic.state === 'cpu' && adapters.length > 0) {
      report.message = `${basic.message} Detected: ${adapters.join(', ')}.`
    }
    return report
  }

  const candidate = acceleratorCandidate(name, options)
  // whisper.cpp releases carry both CLIs, so its whisper-cli dates the whole folder.
  const versionExe = candidate && name === 'parakeet-cli'
    ? join(dirname(candidate.exe), process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')
    : candidate?.exe
  const build = versionExe ? await helperBuild(versionExe) : { version: null, libraries: [] }
  report.helperVersion = build.version

  const support = backendHardwareSupport(report.backend, adapters)
  const label = report.backend.toUpperCase()
  const notes: string[] = []
  if (support === 'absent') {
    report.state = 'mismatch'
    notes.push(adapters.length > 0
      ? `No ${label}-capable device was detected (found ${adapters.join(', ')}). CPU will be used.`
      : `No ${label}-capable device was detected. CPU will be used.`)
  }
  // The helper lists the ggml backends it loaded, so a build without this one can never initialize it.
  if (build.libraries.length > 0 && !build.libraries.some((library) => library.toLowerCase() === report.backend)) {
    report.state = 'mismatch'
    notes.push(`This helper provides ${build.libraries.join(', ')}, not ${label}. CPU will be used.`)
  }
  if (helperVersionMatch(build.version, bundled.version) === 'mismatch') {
    report.state = 'mismatch'
    notes.push(`The helper reports whisper.cpp ${build.version} but this app is built against ${bundled.version}. Install the matching build.`)
  }
  if (notes.length === 0) {
    const version = build.version ? ` (whisper.cpp ${build.version})` : ''
    const device = adapters.length > 0 ? ` Detected: ${adapters.join(', ')}.` : ''
    report.message = `${name} was found${version}. GPU initialization is checked when transcription runs.${device}`
  } else {
    report.message = notes.join(' ')
  }
  return report
}
