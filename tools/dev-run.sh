#!/usr/bin/env bash
# Starts one Sightline window off screen for development: UI served from the
# source folder, a loopback test tailnet instead of a real one, and a debug
# port so tools/cdp.mjs can look at it. Nothing appears on screen.
#
#   tools/dev-run.sh <profile name> <machine name> <debug port> [extra app switches]
#
# Needs build/devcontrol.exe running on 127.0.0.1:47901 (tools/build.sh builds it).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
profile="$1"; name="$2"; port="$3"; shift 3
scratch="${SIGHTLINE_SCRATCH:-${TMPDIR:-/tmp}/sightline}"
mkdir -p "$scratch/$profile"
exec "$here/src/Sightline.App/bin/Debug/net10.0-windows/Sightline.exe" \
  --profile "$(cygpath -w "$scratch/$profile")" \
  --name "$name" \
  --control-url http://127.0.0.1:47901 \
  --offscreen \
  --debug-port "$port" \
  --www "$(cygpath -w "$here/src/Sightline.App/wwwroot")" \
  "$@"
