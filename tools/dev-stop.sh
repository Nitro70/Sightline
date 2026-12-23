#!/usr/bin/env bash
# Stops every off-screen development instance started by tools/dev-run.sh
# (never a normally started Sightline: only processes with --offscreen).
powershell.exe -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='Sightline.exe'\" | Where-Object { \$_.CommandLine -match '--offscreen' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }" 2>/dev/null || true
