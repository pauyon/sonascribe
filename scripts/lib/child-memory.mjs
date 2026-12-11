import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { platform } from 'node:os'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** Best available child RSS sample. Windows tasklist reports working set rather than a true high water mark. */
async function rssBytes(pid) {
  if (platform() === 'linux') {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const kb = Number(/^(?:VmHWM|VmRSS):\s*(\d+)\s*kB/m.exec(status)?.[1])
    return Number.isFinite(kb) ? kb * 1024 : null
  }
  if (platform() === 'darwin') {
    const { stdout } = await exec('ps', ['-o', 'rss=', '-p', String(pid)], { windowsHide: true })
    const kb = Number(stdout.trim())
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null
  }
  if (platform() === 'win32') {
    const { stdout } = await exec('tasklist', ['/fo', 'csv', '/nh', '/fi', `PID eq ${pid}`], { windowsHide: true })
    const fields = stdout.match(/"(?:[^"]|"")*"/g)
    if (!fields || fields.length < 5 || fields[1] !== `"${pid}"`) return null
    const kb = Number(fields[4].replace(/[^\d]/g, ''))
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null
  }
  return null
}

/** Sample until the CLI exits. The result is a lower bound for Windows/macOS short-lived peaks. */
export function sampleChildMemory(child, intervalMs = 250) {
  let peakRssBytes = null
  let inFlight = Promise.resolve()
  const sample = () => {
    if (!child.pid) return
    inFlight = inFlight.then(async () => {
      const value = await rssBytes(child.pid).catch(() => null)
      if (value != null) peakRssBytes = Math.max(peakRssBytes ?? 0, value)
    })
  }
  sample()
  const timer = setInterval(sample, intervalMs)
  return async () => {
    clearInterval(timer)
    await inFlight
    return peakRssBytes
  }
}
