#!/bin/bash
# Run from a logged-in macOS desktop. Live tests are opt-in and loopback only.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --live ) ]]; then
  echo "Usage: bash scripts/check.sh [--live]" >&2
  exit 2
fi
umask 077
work="$(mktemp -d "${TMPDIR:-/tmp}/windowrelay-qa.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
export QA_ROOT="$work"
version="$(plutil -extract CFBundleShortVersionString raw mac/Info.plist)"
pkg="dist/WindowRelay-$version-macOS-arm64.pkg"
(cd backend && go test -race -count=1 ./... && go vet ./...)
python3 scripts/audit.py "$pkg"
pkgutil --expand-full "$pkg" "$work/expanded"
bin="$work/expanded/App.pkg/Payload/WindowRelay.app/Contents/MacOS"
compile() {
  xcrun swiftc -module-cache-path "$work/modules" "$@"
}
compile mac/Launcher.swift test/LauncherProbe.swift -o "$work/launcher"
"$work/launcher"
compile native/video/Encoder.swift native/video/Pointer.swift test/PointerProbe.swift -o "$work/pointer"
"$work/pointer"
node test/input.cjs "$bin/Relay"
if [[ "$#" -eq 1 ]]; then
  mkdir "$work/home"
  cp "$bin/Relay" "$bin/Capture" "$work/"
  compile -D RELAY_TEST mac/Launcher.swift test/BridgeProbe.swift -o "$work/bridge"
  CODEX_HOME="${CODEX_HOME:-$HOME/.codex}" HOME="$work/home" "$work/bridge"
  node test/smoke.cjs "$bin/Relay" chrome
  node test/smoke.cjs "$bin/Relay" msedge
fi
