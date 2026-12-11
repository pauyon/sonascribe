import { createWriteStream } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'
import { MODELS, findModel, modelDownloadUrl, type ModelSpec, type ModelStatus } from '@shared/models'
import { modelsPath } from '../paths'
import { emit } from '../ipc/events'
import { verifyModelFile } from './model-integrity'
import { validateModelResponse } from './model-download-response'

/**
 * Download and inventory management for ASR models.
 *
 * Models are large (78 MB to 1.6 GB) and are therefore not bundled — the
 * installer stays small and the user picks what suits their machine.
 * Downloads are resumable, because a transfer that size having to restart
 * from zero after a dropped connection is not something a user will
 * tolerate twice.
 */

interface ActiveDownload {
  controller: AbortController
  receivedBytes: number
  totalBytes: number | null
}

const active = new Map<string, ActiveDownload>()

interface VerifiedModel {
  size: bigint
  dev: bigint
  ino: bigint
  mtimeNs: bigint
  ctimeNs: bigint
  sha256: string
}

// A full model hash costs hundreds of milliseconds (or seconds on a cold disk).
// Reuse a successful check only while this exact file is unchanged in this process.
const verifiedModels = new Map<string, VerifiedModel>()

async function fingerprint(path: string, sha256: string): Promise<VerifiedModel> {
  const file = await stat(path, { bigint: true })
  return {
    size: file.size, dev: file.dev, ino: file.ino,
    mtimeNs: file.mtimeNs, ctimeNs: file.ctimeNs, sha256
  }
}

function sameFingerprint(a: VerifiedModel, b: VerifiedModel): boolean {
  return a.size === b.size && a.dev === b.dev && a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.sha256 === b.sha256
}

function specFor(id: string): ModelSpec {
  const spec = findModel(id)
  if (!spec) throw new ModelDownloadError(`Unknown model: ${id}`)
  return spec
}

function finalPath(id: string): string {
  return join(modelsPath(), specFor(id).file)
}

/** Partial downloads live beside the target and are renamed into place on success. */
function partPath(id: string): string {
  return `${finalPath(id)}.part`
}

async function sizeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

export async function isModelInstalled(id: string): Promise<boolean> {
  const path = finalPath(id)
  const spec = specFor(id)
  let before: VerifiedModel
  try {
    before = await fingerprint(path, spec.sha256)
  } catch {
    verifiedModels.delete(path)
    return false
  }
  if (before.size !== BigInt(spec.sizeBytes)) {
    verifiedModels.delete(path)
    return false
  }
  const cached = verifiedModels.get(path)
  if (cached && sameFingerprint(before, cached)) return true

  const valid = await verifyModelFile(path, spec)
  if (!valid) {
    verifiedModels.delete(path)
    return false
  }
  // A concurrent write during hashing must not make its result cacheable.
  const after = await fingerprint(path, spec.sha256).catch(() => null)
  if (after && sameFingerprint(before, after)) verifiedModels.set(path, after)
  return after != null && sameFingerprint(before, after)
}

/** Absolute path to an installed model, or null if it is not present. */
export async function resolveModelPath(id: string): Promise<string | null> {
  return (await isModelInstalled(id)) ? finalPath(id) : null
}

export async function listModelStatuses(): Promise<ModelStatus[]> {
  return Promise.all(
    MODELS.map(async (spec) => {
      const download = active.get(spec.id)
      const installed = await isModelInstalled(spec.id)
      const bytesOnDisk = installed
        ? await sizeOf(finalPath(spec.id))
        : await sizeOf(partPath(spec.id))

      return {
        id: spec.id,
        installed,
        bytesOnDisk,
        downloading: download != null,
        fraction: download?.totalBytes ? download.receivedBytes / download.totalBytes : null,
        error: null
      }
    })
  )
}

/** Emits the current byte counts for an in-flight download. */
function publishProgress(modelId: string): void {
  const download = active.get(modelId)
  if (!download) return

  const { receivedBytes, totalBytes } = download
  emit('model:progress', {
    modelId,
    receivedBytes,
    totalBytes,
    fraction: totalBytes && totalBytes > 0 ? receivedBytes / totalBytes : null,
    done: false,
    error: null
  })
}

export class ModelDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ModelDownloadError'
  }
}

/**
 * Downloads a model, resuming a previous partial transfer when possible.
 *
 * Returns the final path. Concurrent calls for the same model share the
 * first download rather than racing each other onto the same file.
 */
export async function downloadModel(id: string): Promise<string> {
  const spec = findModel(id)
  if (!spec) throw new ModelDownloadError(`Unknown model: ${id}`)

  if (await isModelInstalled(id)) return finalPath(id)
  if (active.has(id)) throw new ModelDownloadError(`${spec.label} is already downloading`)

  const target = finalPath(id)
  const part = partPath(id)
  const controller = new AbortController()
  const state: ActiveDownload = { controller, receivedBytes: 0, totalBytes: spec.sizeBytes }
  active.set(id, state)

  try {
    let alreadyHave = await sizeOf(part)
    if (alreadyHave >= spec.sizeBytes) {
      await rm(part, { force: true })
      alreadyHave = 0
    }
    const headers: Record<string, string> = {}
    if (alreadyHave > 0) headers.Range = `bytes=${alreadyHave}-`

    const response = await fetch(modelDownloadUrl(spec), {
      headers,
      redirect: 'follow',
      signal: controller.signal
    })

    if (!response.ok) {
      throw new ModelDownloadError(`Download failed: ${response.status} ${response.statusText}`)
    }
    if (!response.body) throw new ModelDownloadError('Download returned an empty body')

    // 206 means the server honoured the resume; 200 means it ignored the
    // Range header and is sending the whole file, so any partial data must
    // be dropped.
    const resuming = validateModelResponse(
      response.status,
      response.headers.get('Content-Range'),
      response.headers.get('Content-Length'),
      alreadyHave,
      spec.sizeBytes
    )
    state.receivedBytes = resuming ? alreadyHave : 0
    state.totalBytes = spec.sizeBytes

    let sinceLastEmit = 0
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        state.receivedBytes += chunk.byteLength
        sinceLastEmit += chunk.byteLength
        // Emitting per chunk would flood the renderer; roughly every 2 MB is
        // enough to animate a progress bar smoothly.
        if (sinceLastEmit >= 2_000_000) {
          sinceLastEmit = 0
          publishProgress(id)
        }
        ctrl.enqueue(chunk)
      }
    })

    await pipeline(
      Readable.fromWeb(response.body.pipeThrough(counter) as never),
      createWriteStream(part, { flags: resuming ? 'a' : 'w' })
    )

    if (!(await verifyModelFile(part, spec))) {
      await rm(part, { force: true })
      throw new ModelDownloadError(
        'Downloaded file failed model integrity verification. Please try again.'
      )
    }

    await rename(part, target)
    verifiedModels.delete(target)
    const installed = await fingerprint(target, spec.sha256).catch(() => null)
    if (installed) verifiedModels.set(target, installed)
    active.delete(id)
    emit('model:progress', {
      modelId: id,
      receivedBytes: state.receivedBytes,
      totalBytes: state.totalBytes,
      fraction: 1,
      done: true,
      error: null
    })
    return target
  } catch (err) {
    active.delete(id)

    const aborted = controller.signal.aborted
    const message = aborted
      ? 'Download cancelled'
      : err instanceof Error
        ? err.message
        : String(err)

    // A cancelled or network-interrupted download keeps its .part file so
    // the next attempt can resume; only a corrupt payload is discarded
    // (above).
    emit('model:progress', {
      modelId: id,
      receivedBytes: state.receivedBytes,
      totalBytes: state.totalBytes,
      fraction: null,
      done: false,
      error: message
    })
    throw err instanceof Error ? err : new Error(message)
  }
}

export function cancelModelDownload(id: string): void {
  active.get(id)?.controller.abort()
}

/**
 * Removes a file, retrying briefly if it's still open.
 *
 * `cancelModelDownload` only requests the abort; it does not wait for
 * `downloadModel`'s write stream to actually finish closing. Deleting right
 * behind a cancel can therefore race that close — Windows refuses to remove
 * an open file rather than deferring it the way Unix does. This is a
 * user-requested delete, and silently leaving the model on disk while
 * claiming success would be worse than a delete the user can just retry.
 */
async function rmRetrying(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(path, { force: true })
      return
    } catch (err) {
      if (attempt >= 3) throw err
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

/** Removes an installed model and any partial download for it. */
export async function deleteModel(id: string): Promise<void> {
  cancelModelDownload(id)
  verifiedModels.delete(finalPath(id))
  await rmRetrying(finalPath(id))
  await rmRetrying(partPath(id))
}
