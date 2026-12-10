import { build } from 'esbuild'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import electron from 'electron'

const run = promisify(execFile)
const workspace = resolve(import.meta.dirname, '..')
const cache = join(workspace, '.smoke-cache')
await mkdir(cache, { recursive: true })
const root = await mkdtemp(join(cache, 'bundle-restore-'))
const runner = join(root, 'runner.mjs')
await build({
  entryPoints: [join(workspace, 'scripts', 'bundle-restore-runner.ts')],
  outfile: runner,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: ['electron'],
  tsconfig: join(workspace, 'tsconfig.node.json')
})
const result = await run(electron, [join(workspace, 'scripts', 'bundle-restore-boot.mjs')], {
  cwd: workspace,
  env: { ...process.env, SONASCRIBE_BUNDLE_TEST_ROOT: root, SONASCRIBE_BUNDLE_TEST_RUNNER: runner },
  timeout: 120_000
})
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
