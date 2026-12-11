import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import {
  acceleratorStatus, acceleratorWasUsed, backendHardwareSupport, backendReport, helperBuild, helperVersionMatch
} from '../../src/main/services/asr-backend.ts'

test('a discovered GPU library does not count as initialized inference', () => {
  assert.equal(acceleratorWasUsed('load_backend: loaded CUDA backend\nwhisper_backend_init_gpu: no GPU found', 'cuda'), false)
  assert.equal(acceleratorWasUsed('parakeet_backend_init_gpu: device 0: CUDA0 (type: 1)', 'cuda'), false)
})

test('the selected GPU must initialize successfully', () => {
  assert.equal(acceleratorWasUsed('parakeet_backend_init_gpu: using CUDA0 backend', 'cuda'), true)
  assert.equal(acceleratorWasUsed('whisper_backend_init_gpu: using Vulkan0 backend', 'vulkan'), true)
  assert.equal(acceleratorWasUsed('whisper_backend_init_gpu: using Metal backend', 'metal'), true)
  assert.equal(acceleratorWasUsed('whisper_backend_init_gpu: using CUDA0 backend\nfailed to initialize CUDA0 backend', 'cuda'), false)
  assert.equal(acceleratorWasUsed('whisper_backend_init_gpu: using CUDA0 backend', 'vulkan'), false)
})

test('Settings distinguishes a missing GPU helper from a runnable candidate', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'sonascribe-backend-'))
  const backend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'cuda' : 'vulkan'
  const options = { backend, acceleratorDir: folder }
  try {
    assert.equal(acceleratorStatus('whisper-cli', { backend: 'cpu', acceleratorDir: folder }).state, 'cpu')
    assert.equal(acceleratorStatus('whisper-cli', options).state, 'unavailable')
    await writeFile(join(folder, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'), '', { mode: 0o755 })
    assert.equal(acceleratorStatus('whisper-cli', options).state, 'ready')
  } finally {
    assert.match(relative(resolve(tmpdir()), resolve(folder)), /^sonascribe-backend-[^\\/]+$/)
    await rm(folder, { recursive: true, force: true })
  }
})

test('a backend is only sensible against present hardware', () => {
  assert.equal(backendHardwareSupport('cpu', []), 'supported')
  assert.equal(backendHardwareSupport('cuda', ['NVIDIA GeForce RTX 3050 Ti Laptop GPU']), 'supported')
  assert.equal(backendHardwareSupport('cuda', ['AMD Radeon RX 7900 XT']), 'absent')
  assert.equal(backendHardwareSupport('cuda', ['Intel(R) Iris(R) Xe Graphics']), 'absent')
  // A failed probe must not be read as absent hardware.
  assert.equal(backendHardwareSupport('cuda', []), 'unknown')
  // Vulkan is served by any modern adapter, which is why it is the Linux default.
  assert.equal(backendHardwareSupport('vulkan', ['AMD Radeon RX 7900 XT']), 'supported')
  assert.equal(backendHardwareSupport('vulkan', ['Intel(R) Iris(R) Xe Graphics']), 'supported')
  assert.equal(backendHardwareSupport('vulkan', []), 'unknown')
  assert.equal(backendHardwareSupport('metal', ['Apple M2']), process.platform === 'darwin' ? 'supported' : 'absent')
})

test('a GPU helper from another whisper.cpp release is reported as a mismatch', () => {
  assert.equal(helperVersionMatch('1.9.3', '1.9.3'), 'match')
  assert.equal(helperVersionMatch('1.8.0', '1.9.3'), 'mismatch')
  // An unreadable version is not a mismatch; the runner still verifies GPU initialization.
  assert.equal(helperVersionMatch(null, '1.9.3'), 'unknown')
  assert.equal(helperVersionMatch('1.9.3', null), 'unknown')
})

test('an unreadable helper leaves the report usable', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'sonascribe-report-'))
  const backend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'cuda' : 'vulkan'
  try {
    const exe = join(folder, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')
    await writeFile(exe, '', { mode: 0o755 })
    const report = await backendReport('whisper-cli', { backend, acceleratorDir: folder })
    assert.ok(Array.isArray(report.adapters))
    assert.equal(report.helperVersion, null)
    assert.equal(report.bundledVersion, null)
    // A stub that cannot report a version is not treated as a version mismatch.
    assert.ok(report.state === 'ready' || report.state === 'mismatch')
    if (report.state === 'mismatch') assert.match(report.message, /was detected/)
  } finally {
    assert.match(relative(resolve(tmpdir()), resolve(folder)), /^sonascribe-report-[^\\/]+$/)
    await rm(folder, { recursive: true, force: true })
  }
})

test('the bundled helper reports the whisper.cpp version it was built from', async (t) => {
  const folder = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform] ?? 'linux'
  const exe = resolve('resources/bin', folder, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')
  if (!existsSync(exe)) return t.skip('bundled whisper-cli is absent; run npm run sidecars')
  const build = await helperBuild(exe)
  assert.match(build.version ?? '', /^\d+\.\d+/)
  assert.ok(build.libraries.length > 0, 'the helper should report the ggml libraries it loads')
})

test('a helper built without the selected backend is a mismatch before any job runs', async (t) => {
  const candidate = resolve('.smoke-cache/cuda/extracted-12.4/Release')
  const bundled = resolve('resources/bin/win/whisper-cli.exe')
  if (process.platform !== 'win32' || !existsSync(join(candidate, 'whisper-cli.exe')) || !existsSync(bundled)) {
    return t.skip('this check needs the local Windows CUDA candidate folder')
  }
  const cuda = await backendReport('whisper-cli', { backend: 'cuda', acceleratorDir: candidate }, bundled)
  assert.equal(cuda.state, 'ready')
  assert.equal(cuda.helperVersion, cuda.bundledVersion)
  // The same folder is a CUDA build, so Vulkan cannot initialize from it.
  const vulkan = await backendReport('whisper-cli', { backend: 'vulkan', acceleratorDir: candidate }, bundled)
  assert.equal(vulkan.state, 'mismatch')
  assert.match(vulkan.message, /not VULKAN/)
})
