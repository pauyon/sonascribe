/**
 * Downloads the sidecar binaries into resources/bin/<os>/ — ffmpeg (import
 * normalization), on Windows/Linux whisper-cli + parakeet-cli (transcription,
 * see src/main/services/whisper.ts and parakeet.ts), and
 * sherpa-onnx-offline-speaker-diarization on all three platforms (speaker
 * detection, see src/main/services/diarize.ts) — plus its two small ONNX
 * models into resources/models/ (platform-independent, fetched once).
 *
 * Deliberately not committed: they're large, platform-specific and
 * separately licensed. Run this after cloning, and once per target platform
 * you intend to package for.
 *
 *   node scripts/fetch-sidecars.mjs                # current platform
 *   node scripts/fetch-sidecars.mjs --os mac       # cross-fetch for packaging
 *   node scripts/fetch-sidecars.mjs --force        # re-download
 *
 * Licensing note: the Windows and Linux ffmpeg builds are LGPL. No LGPL
 * macOS build is published by BtbN, so macOS uses the GPL build from
 * ffmpeg-static. ffmpeg is invoked as a separate process and is never linked
 * into the app, but if you ship the macOS build commercially, review that
 * obligation.
 */

import { createReadStream, createWriteStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, rename, rm, stat, lstat, copyFile, readFile, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateArchiveListing } from './archive-safety.mjs'

const exec = promisify(execFile)
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// Pinned so a rebuild months from now produces the same binaries.
const FFMPEG_BTBN_TAG = 'autobuild-2026-12-08-12-40'
const FFMPEG_BTBN_SERIES = 'N-129650-g2b5f17425f'
const FFMPEG_STATIC_TAG = 'b6.1.1'

// whisper.cpp publishes prebuilt CLIs for Windows and Linux only, and its
// release bundles whisper-cli and parakeet-cli together.
const WHISPER_TAG = 'b4938'

// sherpa-onnx does publish macOS binaries, unlike whisper.cpp.
const SHERPA_TAG = 'v1.13.6'
// Release asset IDs stay tied to the originally uploaded files even if the
// upstream model-zoo release tag is moved or its assets are replaced.
const SHERPA_SEG_ASSET_ID = 197666131
const SHERPA_EMB_ASSET_ID = 198917204
const NEMO_LICENSE_TAG = 'r1.19.0'

// Asset sizes and SHA-256 digests from the pinned upstream assets.
// The two old ONNX releases lack upstream digest metadata; their values were
// independently computed from the downloaded assets on 2026-12-09.
const LOCK = {
  'ffmpeg-N-129650-g2b5f17425f-win64-lgpl.zip': [179597070, '358467820200295c208e2c58c42f8abb810b998fd794fc80ac41350bb865d048'],
  'ffmpeg-N-129650-g2b5f17425f-winarm64-lgpl.zip': [126981580, '40d205ea20280b04245fa828522388be8aeafeba0812f1e311caffadc0b4c9b7'],
  'ffmpeg-N-129650-g2b5f17425f-linux64-lgpl.tar.xz': [58979320, '2ce77697cd7b49ede779d18a46111008a4e3c9dfcd54733d690e9325f59330b5'],
  'ffmpeg-N-129650-g2b5f17425f-linuxarm64-lgpl.tar.xz': [50855264, '7c879a87dd7756b11e937f71b016dd211a3217f3efcfaabd538672eebe6f6f1e'],
  'whisper-blas-bin-x64.zip': [21147582, '78568aa80b361382cb303438a7be3b05669651f2ca8258910394679e049d26ea'],
  'whisper-bin-ubuntu-x64.tar.gz': [9503425, 'f4cfc1f969a13805908fb72043ce7cc896eb42e0b8afbe841dc8e7298923b061'],
  'whisper-bin-ubuntu-arm64.tar.gz': [4572294, '94a33318650c57cc3d9a91439e0e3f0b94ba96bacd34203a06db395cf9204e40'],
  'sherpa-onnx-v1.13.6-win-x64-shared-MT-Release-no-tts.tar.bz2': [22926419, 'f85c43bcc9ebe66fab88bc01a84c519e63880fd608561eb5e92d8a6f119aa965'],
  'sherpa-onnx-v1.13.6-linux-x64-shared.tar.bz2': [27877161, '58cc7d360fdedf9702954e8b585eb400bbee8668484bf25e4461d5d22ba439d8'],
  'sherpa-onnx-v1.13.6-osx-x64-shared-no-tts.tar.bz2': [20303521, '4707156f5c34faa3297835c0a68c87533e66be568e9f7a87850d7d7f578c35cd'],
  'sherpa-onnx-v1.13.6-osx-arm64-shared-no-tts.tar.bz2': [17881475, 'a188765a80094f8505b7ba02b6b906b6bb0dd42d0281822e6c11cdeba4120b24'],
  '197666131': [6958444, '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488'],
  '198917204': [40257283, 'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e'],
  'LICENSE': [11356, '43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1'],
  'ffmpeg-darwin-x64.gz': [25296431, '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106'],
  'ffmpeg-darwin-arm64.gz': [19246198, '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa']
}

function lockedAsset(url) {
  const name = decodeURIComponent(new URL(url).pathname.split('/').at(-1))
  const entry = LOCK[name]
  if (!entry) throw new Error(`No pinned digest for ${name}`)
  return entry
}

async function verifyDownload(path, url) {
  const [expectedSize, expectedHash] = lockedAsset(url)
  if ((await stat(path)).size !== expectedSize) throw new Error(`Size mismatch for ${url}`)
  if (await sha256File(path) !== expectedHash) throw new Error(`SHA-256 mismatch for ${url}`)
}

async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

async function installedFilesMatch(markerPath, targetDir, artifact) {
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'))
    if (marker.archiveSha256 !== lockedAsset(artifact.url)[1] || !Array.isArray(marker.files) || marker.files.length === 0) return false
    if (artifact.licenseName && !marker.files.some((entry) => entry.name === artifact.licenseName)) return false
    for (const entry of marker.files) {
      if (typeof entry.name !== 'string' || basename(entry.name) !== entry.name) return false
      const path = join(targetDir, entry.name)
      if ((await stat(path)).size !== entry.size || await sha256File(path) !== entry.sha256) return false
    }
    return true
  } catch { return false }
}

/**
 * @typedef {object} Artifact
 * @property {string} name          Label used in logs, and the filename for a single-member artifact.
 * @property {string} url
 * @property {'raw'|'gz'|'zip'|'tarxz'} kind
 * @property {string} [member]      Single file to lift out of the archive.
 * @property {string[]} [members]   Several files to lift out; '*.dll' style suffix globs allowed.
 * @property {string} [licenseMember] License file inside an archive to retain beside its model.
 * @property {string} [licenseName] Name for that retained license file.
 * @property {string} [sentinel]    File whose presence means this artifact is already installed.
 * @property {boolean} [allowLocalLinks] Permit validated in-archive library aliases.
 * @property {'bin'|'models'} [dest] Destination directory; defaults to 'bin'.
 */

/**
 * Diarization's two ONNX models — small, platform-independent data rather
 * than a binary, bundled with the app instead of downloaded at runtime (see
 * services/sidecars.ts's resolveBundledModel). Fetched once regardless of
 * which `--os` is being packaged.
 *
 * @returns {Artifact[]}
 */
function modelArtifacts() {
  return [
    {
      name: 'segmentation.onnx',
      url: `https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/assets/${SHERPA_SEG_ASSET_ID}`,
      kind: 'tarxz',
      member: 'model.onnx',
      licenseMember: 'LICENSE',
      licenseName: 'segmentation.LICENSE',
      dest: 'models'
    },
    {
      // English speaker embeddings. Titanet-small trades a little accuracy
      // against titanet-large for a 40 MB rather than 101 MB download.
      name: 'speaker-embedding.onnx',
      url: `https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/assets/${SHERPA_EMB_ASSET_ID}`,
      kind: 'raw',
      dest: 'models'
    },
    {
      // NVIDIA's model card says TitaNet-S uses the NeMo Toolkit license.
      // Ship the license from the model's 1.19.0-era toolkit tag alongside
      // the converted ONNX file, with its own size/hash lock.
      name: 'speaker-embedding.LICENSE',
      url: `https://raw.githubusercontent.com/NVIDIA/NeMo/${NEMO_LICENSE_TAG}/LICENSE`,
      kind: 'raw',
      dest: 'models'
    }
  ]
}

/** @returns {Artifact[]} */
function artifactsFor(os, arch) {
  const btbn = (slug) =>
    `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_BTBN_TAG}/ffmpeg-${FFMPEG_BTBN_SERIES}-${slug}.zip`
  const btbnTar = (slug) =>
    `https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_BTBN_TAG}/ffmpeg-${FFMPEG_BTBN_SERIES}-${slug}.tar.xz`
  const staticBuild = (target) =>
    `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_STATIC_TAG}/ffmpeg-${target}.gz`
  const whisper = (asset) =>
    `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_TAG}/${asset}`
  const sherpa = (asset) => `https://github.com/k2-fsa/sherpa-onnx/releases/download/${SHERPA_TAG}/${asset}`
  // The diarization CLI plus the shared libraries it loads from beside itself.
  const sherpaMembers = (exe) => [exe, '*.dll', '*.dylib', '*.so', '*.so.1']

  if (os === 'win') {
    const slug = arch === 'arm64' ? 'winarm64-lgpl' : 'win64-lgpl'
    const ffmpeg = { name: 'ffmpeg.exe', url: btbn(slug), kind: 'zip', member: 'ffmpeg.exe' }
    if (arch === 'arm64') return [ffmpeg, ...modelArtifacts()]
    return [
      ffmpeg,
      {
        // The BLAS build is roughly twice the download of the plain one and
        // markedly faster on CPU, which is the only backend most Windows
        // machines will have. The ggml-cpu-*.dll set is a runtime dispatch
        // table — ggml picks the one matching the host's instruction set, so
        // they all have to come along.
        name: 'whisper-cli.exe',
        url: whisper('whisper-blas-bin-x64.zip'),
        kind: 'zip',
        members: ['whisper-cli.exe', 'parakeet-cli.exe', '*.dll'],
        sentinel: 'whisper-cli.exe'
      },
      {
        // MT links the CRT statically, so the app does not require the user
        // to install a Visual C++ redistributable.
        name: 'sherpa-onnx-offline-speaker-diarization.exe',
        url: sherpa(`sherpa-onnx-${SHERPA_TAG}-win-x64-shared-MT-Release-no-tts.tar.bz2`),
        kind: 'tarxz',
        members: sherpaMembers('sherpa-onnx-offline-speaker-diarization.exe'),
        sentinel: 'sherpa-onnx-offline-speaker-diarization.exe'
      },
      ...modelArtifacts()
    ]
  }
  if (os === 'linux') {
    const slug = arch === 'arm64' ? 'linuxarm64-lgpl' : 'linux64-lgpl'
    const asset = arch === 'arm64' ? 'whisper-bin-ubuntu-arm64.tar.gz' : 'whisper-bin-ubuntu-x64.tar.gz'
    const ffmpeg = { name: 'ffmpeg', url: btbnTar(slug), kind: 'tarxz', member: 'ffmpeg' }
    const whisperCli = {
      name: 'whisper-cli',
      url: whisper(asset),
      kind: 'tarxz',
      members: ['whisper-cli', 'parakeet-cli', '*.so*'],
      allowLocalLinks: true,
      sentinel: 'whisper-cli'
    }
    if (arch === 'arm64') return [ffmpeg, whisperCli, ...modelArtifacts()]
    return [
      ffmpeg,
      whisperCli,
      {
        name: 'sherpa-onnx-offline-speaker-diarization',
        url: sherpa(`sherpa-onnx-${SHERPA_TAG}-linux-x64-shared.tar.bz2`),
        kind: 'tarxz',
        members: sherpaMembers('sherpa-onnx-offline-speaker-diarization'),
        sentinel: 'sherpa-onnx-offline-speaker-diarization'
      },
      ...modelArtifacts()
    ]
  }
  if (os === 'mac') {
    // whisper.cpp ships no macOS CLI — only an xcframework for embedding.
    // ffmpeg and diarization are fetched; whisper-cli/parakeet-cli have to
    // come from Homebrew or a source build, handled by noteMacWhisper()
    // below.
    return [
      { name: 'ffmpeg', url: staticBuild(`darwin-${arch}`), kind: 'gz' },
      {
        name: 'sherpa-onnx-offline-speaker-diarization',
        url: sherpa(`sherpa-onnx-${SHERPA_TAG}-osx-${arch}-shared-no-tts.tar.bz2`),
        kind: 'tarxz',
        members: sherpaMembers('sherpa-onnx-offline-speaker-diarization'),
        sentinel: 'sherpa-onnx-offline-speaker-diarization'
      },
      ...modelArtifacts()
    ]
  }
  throw new Error(`Unsupported os: ${os}`)
}

async function download(url, dest) {
  lockedAsset(url)
  const headers = url.startsWith('https://api.github.com/')
    ? {
        Accept: 'application/octet-stream',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'SonaScribe',
        ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {})
      }
    : undefined
  const res = await fetch(url, { redirect: 'follow', headers })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
  await verifyDownload(dest, url)
}

async function validateArchive(tarBin, archivePath, allowLocalLinks) {
  const { stdout: names } = await exec(tarBin, ['-tf', archivePath], { maxBuffer: 16 * 1024 * 1024 })
  const { stdout: detailed } = await exec(tarBin, ['-tvf', archivePath], { maxBuffer: 16 * 1024 * 1024 })
  validateArchiveListing(names, detailed, allowLocalLinks)
}

/** Recursively locate a file by exact name. Archive layouts vary between builds. */
async function findFile(dir, name) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = await findFile(full, name)
      if (hit) return hit
    } else if (entry.name === name) {
      return full
    }
  }
  return null
}

/** Recursively collect files matching an exact name or a '*.ext' suffix glob. */
async function findMatching(dir, patterns, found = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await findMatching(full, patterns, found)
      continue
    }
    const hit = patterns.some((p) => p.startsWith('*.') && p.endsWith('*')
      ? entry.name.endsWith(p.slice(1, -1)) || entry.name.includes(`${p.slice(1, -1)}.`)
      : p.startsWith('*.') ? entry.name.endsWith(p.slice(1)) : entry.name === p)
    if (hit) found.push(full)
  }
  return found
}

/**
 * Extracts an artifact into `targetDir`. A `members` artifact places every
 * matching file directly in `targetDir` (flattening whatever subdirectory
 * the archive used); a `member`/raw/gz artifact writes to `destPath`.
 */
async function extract(artifact, archivePath, workDir, destPath, targetDir) {
  if (artifact.kind === 'raw') {
    await moveFile(archivePath, destPath)
    return [destPath]
  }
  if (artifact.kind === 'gz') {
    await pipeline(
      (await import('node:fs')).createReadStream(archivePath),
      createGunzip(),
      createWriteStream(destPath)
    )
    return [destPath]
  }
  // bsdtar ships with Windows 10+, macOS and most Linux distros, and reads
  // both zip and tar.xz — which avoids pulling in an archive library.
  //
  // On Windows the system bsdtar must be addressed by absolute path: if a
  // POSIX shell like Git Bash is on PATH its GNU tar wins, and GNU tar reads
  // the "C:" in a Windows path as a remote host and tries to connect to it.
  const tarBin =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
  await validateArchive(tarBin, archivePath, artifact.allowLocalLinks ?? false)
  await exec(tarBin, ['-xf', archivePath, '-C', workDir])

  if (artifact.members) {
    const found = await findMatching(workDir, artifact.members)
    if (found.length === 0) {
      throw new Error(`None of [${artifact.members.join(', ')}] found inside ${artifact.url}`)
    }
    const executable = await findFile(workDir, artifact.sentinel ?? artifact.name)
    if (!executable) throw new Error(`Expected executable missing from ${artifact.url}`)
    // Sherpa archives include the same DLLs in bin/ and lib/. The CLI loads
    // those beside itself, so prefer its own bin/ copy. Other shared libraries
    // may live only under lib/, and are still flattened into the target.
    const executableDir = dirname(executable)
    const selected = new Map()
    for (const file of found.sort()) {
      const name = basename(file)
      const previous = selected.get(name)
      if (!previous || (dirname(file) === executableDir && dirname(previous) !== executableDir)) {
        selected.set(name, file)
      }
    }
    const installed = []
    for (const file of selected.values()) {
      const target = join(targetDir, basename(file))
      // Dereference validated library aliases. Flat packaging cannot rely on
      // the archive's directory layout, and regular files survive platforms
      // that cannot create symlinks during installation.
      await copyFile(file, target)
      if (!(await lstat(target)).isFile()) throw new Error(`Expected regular file: ${basename(target)}`)
      installed.push(target)
    }
    return installed
  }

  const found = await findFile(workDir, artifact.member ?? artifact.name)
  if (!found) throw new Error(`${artifact.member ?? artifact.name} not found inside ${artifact.url}`)
  await moveFile(found, destPath)
  const installed = [destPath]
  if (artifact.licenseMember) {
    const license = await findFile(workDir, artifact.licenseMember)
    if (!license || !artifact.licenseName) throw new Error('Expected model license is missing')
    const licensePath = join(targetDir, artifact.licenseName)
    await moveFile(license, licensePath)
    installed.push(licensePath)
  }
  return installed
}

/**
 * Moves a file, falling back to copy+delete when the source and destination
 * are on different filesystems.
 *
 * `rename` is atomic but POSIX (and Windows) refuse it across devices —
 * EXDEV — and the OS temp directory is not guaranteed to share a drive with
 * the repo. It usually does on a dev machine, which is why this only
 * surfaces on CI runners that put TEMP and the checkout on separate drives.
 */
async function moveFile(src, dest) {
  try {
    await rename(src, dest)
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
    await copyFile(src, dest)
    if ((await stat(src)).size !== (await stat(dest)).size || await sha256File(src) !== await sha256File(dest)) {
      throw new Error(`Cross-volume copy failed verification: ${basename(dest)}`)
    }
    await rm(src)
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * The whisper.cpp project publishes no macOS CLI of its own, so this script
 * cannot fetch the two ASR sidecars the way it fetches the rest. Homebrew's
 * whisper.cpp bottle carries both of them under the exact names the resolver
 * looks for, which is the short route; a source build is only worth it for a
 * specific upstream revision. Either way they land on PATH or in
 * resources/bin/mac/, both of which services/sidecars.ts searches.
 */
function noteMacWhisper() {
  console.log('')
  console.log('  whisper-cli / parakeet-cli: whisper.cpp publishes no macOS binary.')
  console.log('  Homebrew carries both in one bottle, no build toolchain needed:')
  console.log('')
  console.log('    brew install whisper.cpp')
  console.log('')
  console.log('  or build them from source, to match the revision this script pins for')
  console.log(`  Windows and Linux (${WHISPER_TAG}) rather than whatever Homebrew ships:`)
  console.log('')
  console.log(`    git clone --depth 1 --branch ${WHISPER_TAG} https://github.com/ggml-org/whisper.cpp`)
  console.log('    cmake -B build -S whisper.cpp -DCMAKE_BUILD_TYPE=Release')
  console.log('    cmake --build build -j --config Release')
  console.log('    cp build/bin/whisper-cli build/bin/parakeet-cli resources/bin/mac/')
  console.log('')
}

async function main() {
  const argv = process.argv.slice(2)
  const flag = (name, fallback) => {
    const i = argv.indexOf(`--${name}`)
    return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback
  }
  const force = argv.includes('--force')

  const defaultOs = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform]
  const os = flag('os', defaultOs)
  const arch = flag('arch', process.arch === 'arm64' ? 'arm64' : 'x64')

  if (argv.includes('--verify-lock')) {
    for (const targetOs of ['win', 'linux', 'mac']) {
      for (const targetArch of ['x64', 'arm64']) {
        for (const artifact of artifactsFor(targetOs, targetArch)) lockedAsset(artifact.url)
      }
    }
    console.log(`Sidecar lock covers ${Object.keys(LOCK).length} release assets.`)
    return
  }

  const binDir = join(ROOT, 'resources', 'bin', os)
  const modelsDir = join(ROOT, 'resources', 'models')
  await mkdir(binDir, { recursive: true })
  await mkdir(modelsDir, { recursive: true })

  const artifacts = artifactsFor(os, arch)
  console.log(`Fetching sidecars for ${os}-${arch} -> resources/bin/${os}/ (and resources/models/)`)

  for (const artifact of artifacts) {
    const targetDir = artifact.dest === 'models' ? modelsDir : binDir
    const destPath = join(targetDir, artifact.name)
    const sentinelPath = join(targetDir, artifact.sentinel ?? artifact.name)
    const markerPath = join(targetDir, `.sonascribe-sidecar-${artifact.name}.json`)

    if (!force && (await exists(sentinelPath)) && await installedFilesMatch(markerPath, targetDir, artifact)) {
      console.log(`  ${artifact.name} already present (use --force to re-download)`)
      continue
    }

    const workDir = await mkdtemp(join(tmpdir(), 'sonascribe-sidecar-'))
    try {
      console.log(`  downloading ${artifact.name}…`)
      const archivePath = join(workDir, 'download.bin')
      await download(artifact.url, archivePath)
      const installed = await extract(artifact, archivePath, workDir, destPath, targetDir)
      // The zip/tar members and the raw macOS build are not reliably +x.
      // Models need no executable bit at all.
      if (os !== 'win' && artifact.dest !== 'models') {
        const madeExecutable = artifact.members
          ? await findMatching(targetDir, artifact.members.filter((p) => !p.startsWith('*.')))
          : [destPath]
        for (const file of madeExecutable) await chmod(file, 0o755).catch(() => undefined)
      }
      const { size } = await stat(sentinelPath)
      const files = []
      for (const file of installed) files.push({
        name: basename(file), size: (await stat(file)).size, sha256: await sha256File(file)
      })
      await writeFile(markerPath, JSON.stringify({ archiveSha256: lockedAsset(artifact.url)[1], files }))
      console.log(`  ${artifact.name} ready (${(size / 1e6).toFixed(1)} MB)`)
    } finally {
      await rm(workDir, { recursive: true, force: true })
    }
  }

  if (os === 'mac') noteMacWhisper()

  console.log('Done.')
}

await main()
