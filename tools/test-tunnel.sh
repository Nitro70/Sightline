#!/usr/bin/env bash
# Runs the tunnel's Go tests (two nodes on a loopback tailnet).
#
# The test binary is built to one fixed path and run from there. A plain
# "go test" builds it into a new temp folder every time, and Windows Firewall
# asks about a listening program once per path, so every run would put a
# "Windows Security Alert" on screen. Set SIGHTLINE_TEST_BIN to use another path.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
GO="${GO:-go}"
mkdir -p "$here/build"
bin="${SIGHTLINE_TEST_BIN:-$here/build/tunnel.test.exe}"
cd "$here/tunnel"
"$GO" vet ./...
"$GO" test -c -o "$bin" .
"$bin" -test.count=1 -test.timeout 180s "$@"
