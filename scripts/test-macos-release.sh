#!/usr/bin/env bash
# Run from a macOS desktop session. Uses only disposable profiles and local
# build artifacts. See docs/macos-release-test.md before running.
set -u -o pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root" || exit 1
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This runner is for macOS. See docs/release-validation.md for other platforms." >&2
  exit 2
fi
if [[ "$(id -u)" -eq 0 ]]; then
  echo "Run as a regular desktop user, not root." >&2
  exit 2
fi

mkdir -p .smoke-cache
results_dir="$(mktemp -d "$repo_root/.smoke-cache/macos-release-qa.XXXXXX")"
report="$results_dir/RESULTS.md"
profile="$results_dir/sonascribe"
mkdir -p "$profile"
failures=0
app_pid=""

cleanup() {
  if [[ -n "$app_pid" ]]; then
    kill "$app_pid" 2>/dev/null || true
    wait "$app_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT

cat > "$report" <<'REPORT'
# SonaScribe macOS release test results

These checks used a disposable profile and generated test audio. No user
library or recording was opened. See the adjacent logs for command output.

| Check | Result |
| --- | --- |
REPORT

record() {
  printf '| %s | %s |\n' "$1" "$2" >> "$report"
}

run_step() {
  local label="$1"
  local code
  shift
  echo "==> $label"
  if "$@" > "$results_dir/$label.log" 2>&1; then
    record "$label" "PASS"
    tail -n 6 "$results_dir/$label.log"
    return 0
  else
    code=$?
    failures=$((failures + 1))
    record "$label" "FAIL (exit $code; see $label.log)"
    tail -n 25 "$results_dir/$label.log" >&2
    return "$code"
  fi
}

{
  echo "UTC: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "Commit: $(git rev-parse HEAD 2>/dev/null || echo unknown)"
  echo "Branch: $(git branch --show-current 2>/dev/null || echo unknown)"
  uname -a
  sw_vers
  echo "Node: $(node --version 2>&1)"
  echo "npm: $(npm --version 2>&1)"
  echo "Architecture: $(uname -m)"
  echo "Whisper CLI on PATH: $(command -v whisper-cli || echo absent)"
  echo "Parakeet CLI on PATH: $(command -v parakeet-cli || echo absent)"
  df -h .
} > "$results_dir/environment.txt" 2>&1

if ! run_step npm-ci npm ci --no-fund; then
  echo "npm ci failed; dependent checks were skipped. Results: $results_dir" >&2
  exit 1
fi
run_step safety-tests npm run test:safety || true
run_step sidecar-lock node scripts/fetch-sidecars.mjs --verify-lock || true
sidecars_ok=0
run_step sidecars npm run sidecars && sidecars_ok=1
run_step build npm run build || true
run_step bundle-restore node scripts/test-bundle-restore.mjs || true

if [[ "$sidecars_ok" -eq 1 ]]; then
  if lsof -nP -iTCP:9222 -sTCP:LISTEN > /dev/null 2>&1; then
    failures=$((failures + 1))
    record "live-smoke" "BLOCKED (CDP port 9222 is already in use)"
  else
    ./node_modules/.bin/electron . --remote-debugging-port=9222 \
      --use-fake-device-for-media-stream --use-fake-ui-for-media-stream \
      --user-data-dir="$profile" > "$results_dir/electron.log" 2>&1 &
    app_pid=$!
    run_step live-smoke npm run smoke || true
    cleanup
    app_pid=""
  fi
  # Explicitly disable all signing credentials for this local verification.
  run_step macos-dmg env APPLE_ID= APPLE_APP_SPECIFIC_PASSWORD= APPLE_TEAM_ID= \
    CSC_LINK= CSC_NAME= CSC_IDENTITY_AUTO_DISCOVERY=false \
    npm run dist:mac -- --publish never || true
else
  record "live-smoke" "BLOCKED (sidecar fetch failed)"
  record "macos-dmg" "BLOCKED (sidecar fetch failed)"
fi

{
  echo
  echo "## Built artifacts"
  echo
  if compgen -G 'dist/*.dmg' > /dev/null; then
    shasum -a 256 dist/*.dmg
  else
    echo "No DMG found."
  fi
  echo
  echo "## Manual checks to report"
  echo
  echo "- [ ] Real microphone recording; playable after restart."
  echo "- [ ] System audio capture, if this Mac and macOS permission state support it."
  echo "- [ ] Import MP3/MP4; original audio and marker note survive restart."
  echo "- [ ] Whisper and Parakeet availability on PATH; transcribe the public speech fixture if installed."
  echo "- [ ] Speaker detection and first-run permission prompts."
  echo "- [ ] Install DMG locally and verify sidecar architecture/executable permissions."
  echo "- [ ] Copy safe diagnostics; verify no audio, transcript text or local paths."
  echo "- [ ] Record macOS version, chip, failures, screenshots and log paths."
} >> "$report"

echo "Results: $results_dir"
echo "Send RESULTS.md, environment.txt, and logs for failed checks."
if [[ "$failures" -gt 0 ]]; then
  echo "$failures automated check(s) failed." >&2
  exit 1
fi
echo "Automated checks passed; manual checks remain."
