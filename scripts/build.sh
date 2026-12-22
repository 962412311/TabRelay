#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ "$(uname -m)" != arm64 || "$(uname -s)" != Darwin ]]; then
  echo '需要 Apple 芯片 Mac。' >&2
  exit 1
fi
: "${ESBUILD:=esbuild}"
if [[ "$("$ESBUILD" --version)" != 0.28.1 ]]; then
  echo '需要 esbuild 0.28.1，请参阅 DEVELOPMENT.md。' >&2
  exit 1
fi
work="$(mktemp -d "${TMPDIR:-/tmp}/windowrelay-build.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
app="$work/stage/WindowRelay.app"
bin="$app/Contents/MacOS"
res="$app/Contents/Resources"
mkdir -p "$bin" "$res" "$work/server/ui" "$work/WindowRelay.iconset" dist
cp mac/Info.plist "$app/Contents/"
cp LICENSE "$res/WindowRelay-LICENSE.txt"
plutil -lint "$app/Contents/Info.plist"
cp backend/*.go backend/go.mod backend/go.sum "$work/server/"
cp backend/ui/{mark.svg,video.html,video.css,app.webmanifest} "$work/server/ui/"
"$ESBUILD" backend/ui/{device,hevc,video}.js --minify --legal-comments=none --target=chrome110 --outdir="$work/server/ui"
(
  cd "$work/server"
  export CGO_ENABLED=0 GOARCH=arm64 GOOS=darwin
  go mod download
  go mod verify
  go test -buildvcs=false ./...
  go build -trimpath -buildvcs=false -ldflags='-s -w -buildid=' -o "$bin/Relay" .
  cp "$(go env GOROOT)/LICENSE" "$res/Go-LICENSE.txt"
  cp "$(go list -m -f '{{.Dir}}' github.com/gorilla/websocket)/LICENSE" "$res/WebSocket-LICENSE.txt"
)
flags=(-target arm64-apple-macosx15.0 -module-cache-path "$work/modules" -O -whole-module-optimization
  -Xfrontend -no-serialize-debugging-options -file-prefix-map "$PWD=." -debug-prefix-map "$PWD=.")
xcrun swiftc "${flags[@]}" native/ExportCursor.swift native/video/*.swift -o "$bin/Capture"
xcrun swiftc "${flags[@]}" mac/*.swift -o "$bin/WindowRelay"
xcrun swiftc -module-cache-path "$work/modules" scripts/Icon.swift -o "$work/icon"
"$work/icon" "$work/WindowRelay.iconset"
iconutil -c icns "$work/WindowRelay.iconset" -o "$res/WindowRelay.icns"
strip -x "$bin/Capture" "$bin/WindowRelay"
chmod -R u=rwX,go=rX "$work/stage"
for file in "$bin/Relay" "$bin/Capture" "$app"; do
  codesign --force --options runtime --timestamp=none --sign - "$file"
done
codesign --verify --deep --strict --verbose=2 "$app"
pkgbuild --analyze --root "$work/stage" "$work/components.plist"
plutil -replace 0.BundleIsRelocatable -bool false "$work/components.plist"
plutil -replace 0.BundleOverwriteAction -string upgrade "$work/components.plist"
pkgbuild --root "$work/stage" --identifier io.windowrelay.mac.pkg --version 1.1.1 \
  --component-plist "$work/components.plist" --install-location /Applications \
  --ownership recommended "$work/App.pkg"
productbuild --distribution scripts/Distribution.xml --package-path "$work" "$work/out.pkg"
file=dist/WindowRelay-1.1.1-macOS-arm64.pkg
cp "$work/out.pkg" "$file"
shasum -a 256 "$file"
