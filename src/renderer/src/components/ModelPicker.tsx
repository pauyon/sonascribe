import { useState } from 'react'
import { MODELS, type AsrEngine, type ModelDownloadProgress, type ModelStatus } from '@shared/models'
import type { AsrBackend, AsrResourceProfile } from '@shared/ipc'
import type { Platform } from '@shared/types'
import { api, useEvent, useQuery } from '../lib/api'
import { formatBytes } from '../lib/format'
import { useAsyncAction } from '../lib/useAsyncAction'
import Select from './Select'
import Icon from './Icon'
import ProgressBar from './ProgressBar'
import HelpTip from './HelpTip'

/** Languages Whisper's `-l` flag accepts, in the order the picker shows them. Parakeet ignores this entirely. */
const LANGUAGES = [
  { value: 'auto', label: 'Detect automatically' },
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Spanish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'it', label: 'Italian' },
  { value: 'nl', label: 'Dutch' },
  { value: 'ja', label: 'Japanese' },
  { value: 'zh', label: 'Chinese' }
]

/** Five dots showing a relative speed/accuracy rating. */
export function Rating({ value, label }: { value: number; label: string }): React.JSX.Element {
  return (
    <span className="rating" title={`${label}: ${value} of 5`}>
      <span className="rating__label">{label}</span>
      {[1, 2, 3, 4, 5].map((n) => (
        <span key={n} className={n <= value ? 'dot dot--on' : 'dot'} />
      ))}
    </span>
  )
}

/**
 * One unified "Transcription Models" list — engine and model are chosen
 * together, one radio button per model, rather than picking an engine first
 * and then a model within it. `availableEngines` (from `app:info`) hides
 * any engine whose sidecar binary doesn't actually resolve on this
 * platform, rather than offering a choice that can only fail.
 */
export default function ModelPicker({
  availableEngines, platform
}: {
  availableEngines: AsrEngine[]
  platform: Platform
}): React.JSX.Element {
  const { data: settings, refetch: refetchSettings } = useQuery('transcription:getSettings')
  const backendEngine = settings && availableEngines.includes(settings.engine) ? settings.engine : availableEngines[0] ?? 'whisper'
  const { data: backendStatus, refetch: refetchBackendStatus } = useQuery('transcription:getBackendStatus', { engine: backendEngine })
  const { data: statuses, refetch: refetchModels } = useQuery('models:list')
  const [progress, setProgress] = useState<Record<string, ModelDownloadProgress>>({})
  const [downloadError, setDownloadError] = useState<string | null>(null)

  useEvent('model:progress', (payload) => {
    setProgress((prev) => ({ ...prev, [payload.modelId]: payload }))
    if (payload.error) setDownloadError(`${payload.modelId}: ${payload.error}`)
    if (payload.done || payload.error) {
      setProgress((prev) => {
        const next = { ...prev }
        delete next[payload.modelId]
        return next
      })
      refetchModels()
    }
  })
  useEvent('recording:updated', (recording) => {
    if (recording.transcriptStatus === 'ready') {
      refetchSettings()
      refetchBackendStatus()
    }
  })

  const { error: modelsError, run: actModels } = useAsyncAction(refetchModels)
  const { error: settingsError, run: actSettings } = useAsyncAction(() => {
    refetchSettings()
    refetchBackendStatus()
  })
  const error = downloadError ?? modelsError ?? settingsError

  if (availableEngines.length === 0) {
    return (
      <div className="banner banner--warn">
        No transcription helper is installed, so nothing can be transcribed. Run{' '}
        <code>npm run sidecars</code> — on macOS it prints install instructions, since upstream
        publishes no macOS binary.
      </div>
    )
  }

  const byId = new Map<string, ModelStatus>((statuses ?? []).map((s) => [s.id, s]))
  const engine = settings && availableEngines.includes(settings.engine) ? settings.engine : availableEngines[0]
  const available = MODELS.filter((m) => availableEngines.includes(m.engine))
  const installedCount = available.filter((m) => byId.get(m.id)?.installed).length
  const selectedInstalled = available.some((m) =>
    settings?.engine === m.engine && settings.modelId[m.engine] === m.id && byId.get(m.id)?.installed
  )
  const backendOptions: Array<{ value: AsrBackend; label: string }> = [
    { value: 'auto', label: 'Automatic' },
    { value: 'cpu', label: 'CPU only' },
    ...(platform === 'darwin' ? [{ value: 'metal' as const, label: 'Metal' }] : [
      { value: 'cuda' as const, label: 'CUDA' },
      { value: 'vulkan' as const, label: 'Vulkan' }
    ])
  ]

  async function pickAcceleratorFolder(): Promise<void> {
    const folder = await api.invoke('transcription:pickAcceleratorFolder')
    if (folder) await api.invoke('transcription:setSettings', { acceleratorDir: folder })
  }

  return (
    <div>
      {error && <div className="banner banner--error">{error}</div>}
      {statuses && installedCount === 0 && <p className="settings-card__hint">Download a transcription model, then choose Use. Start with a smaller model for a quicker setup.</p>}
      {statuses && settings && installedCount > 0 && !selectedInstalled && <p className="settings-card__hint">Choose Use on a downloaded model to enable transcription.</p>}

      <div className="models">
        {available.map((spec) => {
          const status = byId.get(spec.id)
          const job = progress[spec.id]
          const isSelected = engine === spec.engine && settings?.modelId[spec.engine] === spec.id
          const downloading = job != null || status?.downloading === true
          const partial = !status?.installed && (status?.bytesOnDisk ?? 0) > 0

          return (
            <div key={spec.id} className={isSelected && status?.installed ? 'model model--selected' : 'model'}>
              <div className="model__main">
                <div className="model__head">
                  <span className="model__name">{spec.label}</span>
                  {status?.installed && <span className="pill">{isSelected ? 'In use' : 'Downloaded'}</span>}
                  <span className="model__size">{formatBytes(spec.sizeBytes)}</span>
                </div>
                <p className="model__note">{spec.note}</p>
                <div className="model__ratings">
                  <Rating value={spec.speed} label="Speed" />
                  <Rating value={spec.accuracy} label="Accuracy" />
                  <span className="model__lang">
                    {spec.languages === 'english' ? 'English only' : 'All languages'}
                  </span>
                </div>

                {downloading && (
                  <ProgressBar
                    fraction={job?.fraction ?? null}
                    label={
                      job
                        ? `${formatBytes(job.receivedBytes)} of ${formatBytes(job.totalBytes ?? spec.sizeBytes)}`
                        : 'Starting…'
                    }
                  />
                )}

                {partial && !downloading && (
                  <p className="model__partial">
                    {formatBytes(status?.bytesOnDisk ?? 0)} downloaded — will resume where it stopped.
                  </p>
                )}
              </div>

              <div className="model__actions">
                {status?.installed ? (
                  <>
                    {!isSelected && (
                      <button type="button" className="btn btn--sm" aria-label={`Use ${spec.label} for transcription`} onClick={() => void actSettings(() => api.invoke('transcription:setSettings', {
                        engine: spec.engine,
                        modelId: { [spec.engine]: spec.id }
                      }))}>Use</button>
                    )}
                    <button
                      type="button"
                      className="model__trash"
                      onClick={() => void actModels(() => api.invoke('models:delete', { modelId: spec.id }))}
                      aria-label={`Remove ${spec.label}`}
                      title="Remove this model"
                    >
                      <Icon name="trash" />
                    </button>
                  </>
                ) : downloading ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => void actModels(() => api.invoke('models:cancelDownload', { modelId: spec.id }))}
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => void actModels(() => api.invoke('models:download', { modelId: spec.id }))}
                  >
                    {partial ? 'Resume' : 'Download'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {engine === 'whisper' && (
        <section className="settings-row">
          <label htmlFor="transcription-language">Spoken language</label>
          <Select
            id="transcription-language"
            value={settings?.language ?? 'auto'}
            options={LANGUAGES}
            onChange={(language) => void actSettings(() => api.invoke('transcription:setSettings', { language }))}
          />
          <p className="settings-row__hint">
            Applies to Whisper only — Parakeet always auto-detects. Naming the language is faster
            than detection and usually more accurate.
          </p>
        </section>
      )}

      <section className="settings-row">
        <div className="toolbar__toggle-row">
          <label className="toolbar__toggle">
            <input
              type="checkbox"
              checked={settings?.hideFillerWords ?? false}
              onChange={(e) =>
                void actSettings(() => api.invoke('transcription:setSettings', { hideFillerWords: e.target.checked }))
              }
            />
            Hide filler words ("um", "uh", "er")
          </label>
          <HelpTip text={'Hides them from the transcript, the clipboard copies and the text, Markdown and subtitle exports. Nothing is re-transcribed and no words are deleted, so you can turn this back off at any time. Editing a line still shows its real text, and the JSON export and portable bundle stay complete. Answers like "uh-huh" and "mm-hmm" are never hidden.'} />
        </div>
      </section>

      <section className="settings-row">
        <label htmlFor="transcription-backend">Processing device</label>
        <Select
          id="transcription-backend"
          value={settings?.backend ?? 'auto'}
          options={backendOptions}
          onChange={(backend) => void actSettings(() => api.invoke('transcription:setSettings', { backend: backend as AsrBackend }))}
        />
        <p className="settings-row__hint">
          Automatic uses a GPU helper from the folder below when available, then falls back to CPU.
          GPU modes need a compatible whisper.cpp build. A failed GPU run is retried on CPU.
        </p>
        {backendStatus && (
          <p
            className={backendStatus.state === 'ready' || backendStatus.state === 'cpu'
              ? 'settings-row__hint' : 'settings-row__hint settings-row__hint--warn'}
            role="status"
          >
            {backendStatus.message}
          </p>
        )}
        <button type="button" className="settings-card__hint-action" onClick={() => void actSettings(pickAcceleratorFolder)}>
          {settings?.acceleratorDir ? 'Change GPU helper folder' : 'Choose GPU helper folder'}
        </button>
        {settings?.acceleratorDir && (
          <>
            <p className="settings-row__hint settings-row__path" title={settings.acceleratorDir}>{settings.acceleratorDir}</p>
            <button type="button" className="settings-card__hint-action" onClick={() => void actSettings(() => api.invoke('transcription:setSettings', { acceleratorDir: null }))}>
              Clear folder
            </button>
          </>
        )}
        {settings?.lastRun && (
          <p className="settings-row__hint" role="status">
            Last {settings.lastRun.engine === 'whisper' ? 'Whisper' : 'Parakeet'} transcription used {settings.lastRun.backends.map((backend) => backend.toUpperCase()).join(' + ')}.
          </p>
        )}
      </section>

      <section className="settings-row">
        <label htmlFor="transcription-memory">Memory use</label>
        <Select
          id="transcription-memory"
          value={settings?.resourceProfile ?? 'balanced'}
          options={[{ value: 'balanced', label: 'Balanced' }, { value: 'low-memory', label: 'Lower memory' }]}
          onChange={(resourceProfile) => void actSettings(() => api.invoke('transcription:setSettings', { resourceProfile: resourceProfile as AsrResourceProfile }))}
        />
        <p className="settings-row__hint">
          Lower memory uses shorter Parakeet windows. It can take longer and may affect words near window boundaries. Whisper handles its own windows.
        </p>
      </section>
    </div>
  )
}
