# Run from a Windows desktop session. See docs/windows-release-test.md.
param(
  [switch]$SkipInstall,
  [switch]$SkipPackage,
  [switch]$SkipLiveSmoke
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repoRoot
if (-not $IsWindows -and $PSVersionTable.PSEdition -eq 'Core') {
  throw 'This runner is for Windows.'
}
if (-not $env:OS -or $env:OS -ne 'Windows_NT') {
  throw 'This runner is for Windows.'
}

$cache = Join-Path $repoRoot '.smoke-cache'
New-Item -ItemType Directory -Path $cache -Force | Out-Null
$resultsDir = Join-Path $cache ('windows-release-qa.' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$profile = Join-Path $resultsDir 'sonascribe'
New-Item -ItemType Directory -Path $profile -Force | Out-Null
$report = Join-Path $resultsDir 'RESULTS.md'
$failures = 0
$app = $null

@'
# SonaScribe Windows release test results

These checks used a disposable profile and generated test audio. No user
library or recording was opened. See the adjacent logs for command output.

| Check | Result |
| --- | --- |
'@ | Set-Content -LiteralPath $report -Encoding UTF8

function Add-Result([string]$Name, [string]$Status) {
  Add-Content -LiteralPath $report -Value "| $Name | $Status |" -Encoding UTF8
}

function Run-Step([string]$Name, [string]$Command, [string[]]$Arguments) {
  $log = Join-Path $resultsDir "$Name.log"
  $stderrLog = Join-Path $resultsDir "$Name.stderr.log"
  Write-Host "==> $Name"
  $code = 1
  try {
    $process = Start-Process -FilePath $Command -ArgumentList $Arguments `
      -WorkingDirectory $repoRoot -Wait -PassThru -WindowStyle Hidden `
      -RedirectStandardOutput $log -RedirectStandardError $stderrLog
    $code = $process.ExitCode
  } catch {
    Add-Content -LiteralPath $log -Value $_.ToString() -Encoding UTF8
  }
  if ($code -eq 0) {
    Add-Result $Name 'PASS'
    if (Test-Path -LiteralPath $log) {
      Get-Content -LiteralPath $log -Tail 6 | ForEach-Object { Write-Host $_ }
    }
    return $true
  }
  $script:failures++
  Add-Result $Name "FAIL (exit $code; see $Name.log and $Name.stderr.log)"
  foreach ($file in @($log, $stderrLog)) {
    if (Test-Path -LiteralPath $file) {
      Get-Content -LiteralPath $file -Tail 25 | ForEach-Object { Write-Host $_ -ForegroundColor Red }
    }
  }
  return $false
}

function Test-SmokePort {
  try {
    return [bool](Get-NetTCPConnection -LocalPort 9222 -State Listen -ErrorAction SilentlyContinue)
  } catch {
    $client = [System.Net.Sockets.TcpClient]::new()
    try {
      $connection = $client.BeginConnect('127.0.0.1', 9222, $null, $null)
      return $connection.AsyncWaitHandle.WaitOne(500)
    } catch { return $false } finally { $client.Close() }
  }
}

try {
  @(
    "UTC: $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))"
    "Commit: $(git rev-parse HEAD 2>$null)"
    "Branch: $(git branch --show-current 2>$null)"
    "Windows: $((Get-CimInstance Win32_OperatingSystem).Caption) $((Get-CimInstance Win32_OperatingSystem).Version)"
    "CPU: $((Get-CimInstance Win32_Processor | Select-Object -First 1).Name)"
    "GPU: $((Get-CimInstance Win32_VideoController | Select-Object -First 1).Name)"
    "Node: $(node --version)"
    "Node architecture: $(node -p process.arch)"
    "npm: $(npm.cmd --version)"
  ) | Set-Content -LiteralPath (Join-Path $resultsDir 'environment.txt') -Encoding UTF8

  if ($SkipInstall) {
    Add-Result 'npm-ci' 'SKIPPED (-SkipInstall)'
  } elseif (-not (Run-Step 'npm-ci' 'npm.cmd' @('ci', '--no-fund'))) {
    Write-Host "npm ci failed; dependent checks were skipped. Results: $resultsDir"
    exit 1
  }

  Run-Step 'safety-tests' 'npm.cmd' @('run', 'test:safety') | Out-Null
  Run-Step 'sidecar-lock' 'node.exe' @('scripts/fetch-sidecars.mjs', '--verify-lock') | Out-Null
  $sidecarsOk = Run-Step 'sidecars' 'npm.cmd' @('run', 'sidecars')
  Run-Step 'build' 'npm.cmd' @('run', 'build') | Out-Null
  Run-Step 'bundle-restore' 'node.exe' @('scripts/test-bundle-restore.mjs') | Out-Null

  if ($SkipLiveSmoke) {
    Add-Result 'live-smoke' 'SKIPPED (-SkipLiveSmoke)'
  } elseif (-not $sidecarsOk) {
    Add-Result 'live-smoke' 'BLOCKED (sidecar fetch failed)'
  } elseif (Test-SmokePort) {
    $failures++
    Add-Result 'live-smoke' 'BLOCKED (CDP port 9222 is already in use)'
  } else {
    $electron = Join-Path $repoRoot 'node_modules\electron\dist\electron.exe'
    if (-not (Test-Path -LiteralPath $electron)) {
      $failures++
      Add-Result 'live-smoke' 'BLOCKED (Electron executable missing)'
    } else {
      $app = Start-Process -FilePath $electron -WorkingDirectory $repoRoot `
        -ArgumentList @('.', '--remote-debugging-port=9222',
          '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
          "--user-data-dir=`"$profile`"") -PassThru -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $resultsDir 'electron.log') `
        -RedirectStandardError (Join-Path $resultsDir 'electron-error.log')
      Run-Step 'live-smoke' 'npm.cmd' @('run', 'smoke') | Out-Null
      if (-not $app.HasExited) { Stop-Process -Id $app.Id -Force }
      $app = $null
    }
  }

  if ($SkipPackage) {
    Add-Result 'windows-installer' 'SKIPPED (-SkipPackage)'
  } elseif (-not $sidecarsOk) {
    Add-Result 'windows-installer' 'BLOCKED (sidecar fetch failed)'
  } else {
    $previous = @{}
    foreach ($artifact in Get-ChildItem -LiteralPath (Join-Path $repoRoot 'dist') -Filter '*-setup.exe' -ErrorAction SilentlyContinue) {
      $previous[$artifact.FullName] = $artifact.LastWriteTimeUtc
    }
    $oldCscLink, $oldWinCscLink, $oldCscName = $env:CSC_LINK, $env:WIN_CSC_LINK, $env:CSC_NAME
    try {
      $env:CSC_LINK = ''
      $env:WIN_CSC_LINK = ''
      $env:CSC_NAME = ''
      $packageOk = Run-Step 'windows-installer' 'npm.cmd' @('run', 'dist:win', '--', '--publish', 'never')
    } finally {
      $env:CSC_LINK = $oldCscLink
      $env:WIN_CSC_LINK = $oldWinCscLink
      $env:CSC_NAME = $oldCscName
    }
    if ($packageOk) {
      Add-Content -LiteralPath $report -Value "`n## Built artifacts`n" -Encoding UTF8
      foreach ($artifact in Get-ChildItem -LiteralPath (Join-Path $repoRoot 'dist') -Filter '*-setup.exe' -ErrorAction SilentlyContinue) {
        if (-not $previous.ContainsKey($artifact.FullName) -or $artifact.LastWriteTimeUtc -gt $previous[$artifact.FullName]) {
          $hash = (Get-FileHash -LiteralPath $artifact.FullName -Algorithm SHA256).Hash
          Add-Content -LiteralPath $report -Value "$($artifact.Name) SHA-256 $hash" -Encoding UTF8
        }
      }
    }
  }

  @'

## Manual checks to report

- [ ] Real microphone and system audio capture; saved WAV plays after restart.
- [ ] Import MP3/MP4; markers and transcript survive restart.
- [ ] Clean installer install, disposable-profile upgrade, and uninstall data retention.
- [ ] Whisper/Parakeet transcription and speaker detection with licensed or consented speech.
- [ ] Partial recording retained after controlled low-disk or crash test.
- [ ] Copy safe diagnostics; verify no audio, transcript text or local paths.
- [ ] Record OS version, CPU/GPU, failures, screenshots and log paths.
'@ | Add-Content -LiteralPath $report -Encoding UTF8
} finally {
  if ($null -ne $app -and -not $app.HasExited) { Stop-Process -Id $app.Id -Force }
}

Write-Host "Results: $resultsDir"
Write-Host 'Send RESULTS.md, environment.txt, and logs for failed checks.'
if ($failures -gt 0) {
  Write-Error "$failures automated check(s) failed." -ErrorAction Continue
  exit 1
}
Write-Host 'Automated checks passed; manual checks remain.'
