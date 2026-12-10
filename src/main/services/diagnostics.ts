import { app } from 'electron'
import { cpus, freemem, platform, release, totalmem } from 'node:os'
import { getDiagnosticCounts } from '../db/diagnostics'
import { hasSidecar } from './sidecars'

/** Excludes titles, paths, transcript text, audio and log contents. */
export function safeDiagnosticReport(): string {
  return JSON.stringify({
    schema: 1,
    appVersion: app.getVersion(),
    platform: platform(),
    osRelease: release(),
    runtime: { electron: process.versions.electron, node: process.versions.node },
    cpu: { model: cpus()[0]?.model ?? null, cores: cpus().length },
    resources: { totalMemoryBytes: totalmem(), freeMemoryBytes: freemem(), appRssBytes: process.memoryUsage().rss },
    sidecars: Object.fromEntries((['ffmpeg', 'whisper-cli', 'parakeet-cli', 'sherpa-onnx-offline-speaker-diarization'] as const)
      .map((name) => [name, hasSidecar(name)])),
    statusCounts: getDiagnosticCounts()
  }, null, 2)
}
