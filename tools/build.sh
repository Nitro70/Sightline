#!/usr/bin/env bash
# Builds Sightline: the Go tunnel first (it is embedded in the app), then the app.
#
#   tools/build.sh            debug build of the app, for development
#   tools/build.sh release    the single-file Sightline.exe, in bin/publish (or $OUT)
#
# Needs Go 1.27 or newer and the .NET 10 SDK. Set GO to the go executable if it
# is not on PATH.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
cd "$here"
GO="${GO:-go}"
mode="${1:-debug}"
version="$(sed -n 's:.*<Version>\(.*\)</Version>.*:\1:p' Directory.Build.props)"

mkdir -p build
(
  cd tunnel
  # -trimpath keeps this machine's folders out of the binaries.
  "$GO" build -trimpath -buildvcs=false -ldflags "-s -w -X main.Version=$version" -o ../build/sightline-tunnel.exe .
  "$GO" build -trimpath -buildvcs=false -ldflags "-s -w" -o ../build/devcontrol.exe ./cmd/devcontrol
)
echo "tunnel $version built"

case "$mode" in
  debug)
    dotnet build src/Sightline.App/Sightline.App.csproj -c Debug -nologo -v q
    ;;
  release)
    out="${OUT:-bin/publish}"
    dotnet publish src/Sightline.App/Sightline.App.csproj -c Release -r win-x64 -o "$out" -nologo -v q
    ls -l "$out/Sightline.exe"
    ;;
  *)
    echo "usage: tools/build.sh [debug|release]" >&2
    exit 2
    ;;
esac
