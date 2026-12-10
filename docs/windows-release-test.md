# Windows release and development test handoff

Use this guide to check a SonaScribe change on Windows and to hand the
results to another developer or coding agent. The script runs automated
checks against a fresh disposable app profile, records exact environment and
artifact details, and leaves manual hardware checks visible. It supports
repeatable regression runs during development and a fuller release run.

Read `README.md` and `CLAUDE.md` for architecture. The requested reliability
work follows `docs/implementation-plan-rev2.md`, with implemented and open
items in `docs/implementation-progress.md`. Cross-platform release gates are
in `docs/release-validation.md`. The main Windows concerns are lost or
truncated recordings, unsafe media-folder migration, broken imports/restore,
failed ASR or speaker detection, and installer upgrades. A successful script
does not establish real-device capture, low-disk recovery or release signing.

## Run

Use a clean clone of the candidate branch on Windows x64 with Node 22 or
newer, npm, internet access for pinned sidecars, and enough free space for
Electron, models and installer output. Run from a normal desktop session;
keep your personal SonaScribe library closed. The script uses only a profile
under ignored `.smoke-cache/`, and `npm ci` replaces this clone's
`node_modules`. It does not install, publish or sign the generated installer.

For a full candidate check:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-windows-release.ps1
```

For a faster development run after dependencies have already been installed:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-windows-release.ps1 -SkipInstall -SkipPackage
```

Use `-SkipLiveSmoke` only if the desktop/port is unavailable. Each skipped
step is labeled **SKIPPED**, not passed. The script checks the safety tests,
locked sidecar metadata and downloads, TypeScript/build, isolated backup and
restore, live Electron smoke with fake media, and an unsigned NSIS installer
unless skipped. It avoids a real user profile. The live smoke uses CDP port
9222; close another listener before rerunning if that step is blocked.

Results are written to `.smoke-cache/windows-release-qa.XXXXXXXX/`:
`RESULTS.md`, `environment.txt`, `electron.log`, `electron-error.log`, and
individual command logs. The report includes the installer SHA-256 if a new
installer was built. A nonzero script exit means at least one automated step
failed. Later steps may still run to expose more than one problem. The smoke
suite reports **SKIP** for an ASR engine without a downloaded model and for
speaker detection without a transcript. Include these lines when reviewing
coverage; a passing total with skips does not verify those paths.

| Evidence | What the next agent uses it for |
| --- | --- |
| Commit, Windows version, CPU/GPU, Node architecture | Reproduce the same build and identify architecture or driver differences. |
| `npm-ci`, sidecar-lock and sidecars logs | Tell a dependency/download problem from an app defect and verify pinned bytes. |
| Safety, build, restore and live-smoke logs | Identify the failed acceptance check, stack trace, or regression. |
| Installer SHA-256 and install result | Connect manual observations to the exact build; detect stale or wrong artifacts. |
| Real capture, restart, crash and low-disk observations | Check data preservation cases that fake-device smoke cannot establish. |
| ASR model, CLI, backend and speech result | Distinguish missing models, CPU fallback, decoding error and quality regression. |

## Manual checks

Use a **new disposable library** and update the checklist appended to
`RESULTS.md`. For each failure, record the exact action, expected behavior,
actual behavior, and the relevant log line. Write **Not run** when a device,
model or old installer is unavailable.

1. Record a short consented microphone sample and system audio sample. Stop,
   play, restart, and compare each saved WAV SHA-256. Check pause/resume, mini
   recorder stop, and the confirmation before cancelling a take. For a
   controlled crash or low-disk case, use only a disposable profile and
   volume; report whether the partial WAV remains playable.
2. Import MP3 and MP4 files, add a marker, transcribe public licensed or
   consented speech, then restart. Verify playback, markers, transcript and
   speaker labels. The shared public sample is LibriSpeech test-clean under
   CC BY 4.0; see `docs/release-validation.md` for its archive checksum.
   Record model/CLI version and backend log when comparing ASR runs.
3. Install the unsigned NSIS build on a test account. Check first launch,
   sidecar files, clean uninstall data retention, and upgrade from a **copy**
   of a disposable 1.0.5/1.0.6 profile. Compare recording/marker counts and
   source WAV hashes before and after. The upgrade should not touch a real
   library. Unsigned SmartScreen behavior is an installer observation;
   publisher signing is still a separate release gate.
4. Export a disposable library bundle and restore it into another disposable
   profile. Compare WAV hashes and transcript/marker counts. Copy the app's
   diagnostic report and verify it omits audio, transcript text and local
   paths while retaining versions, resource figures and failure counts.

Send the filled `RESULTS.md`, `environment.txt`, failed-step logs, the smoke
summary, and installer hash to the implementing agent. Share screenshots only
where they clarify a failure. Remove tokens, user names, private paths and
personal audio before sharing. The agent should update
`docs/implementation-progress.md`, fix reproducible defects, rerun affected
checks, and leave untested release gates open.
