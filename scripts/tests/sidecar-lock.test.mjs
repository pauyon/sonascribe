import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

test('every configured sidecar asset has pinned integrity metadata', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/fetch-sidecars.mjs', '--verify-lock'])
  assert.match(stdout, /Sidecar lock covers 16 release assets/)
})
