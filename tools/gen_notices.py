#!/usr/bin/env python3
"""Writes the third-party licence files from what is really inside the build.

    python tools/gen_notices.py [--go <go executable>]

Reads the module list out of build/sightline-tunnel.exe, finds each module's
licence in the Go module cache, and writes:

  THIRD-PARTY-NOTICES.md                      a summary table
  src/Sightline.App/wwwroot/licenses.txt      every licence text, shown in the app

Run it after tools/build.sh whenever the tunnel's dependencies change.
"""
import argparse
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

OTHER = [
    ("Microsoft Edge WebView2 SDK", "1.0.4402.50", "Microsoft WebView2 SDK licence (BSD-3-Clause style)",
     "https://www.nuget.org/packages/Microsoft.Web.WebView2",
     "Copyright (C) Microsoft Corporation. All rights reserved.\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are\nmet:\n\n   * Redistributions of source code must retain the above copyright\nnotice, this list of conditions and the following disclaimer.\n   * Redistributions in binary form must reproduce the above\ncopyright notice, this list of conditions and the following disclaimer\nin the documentation and/or other materials provided with the\ndistribution.\n   * The name of Microsoft Corporation, or the names of its contributors \nmay not be used to endorse or promote products derived from this\nsoftware without specific prior written permission.\n\nTHIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS\n\"AS IS\" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT\nLIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR\nA PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT\nOWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,\nSPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT\nLIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,\nDATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY\nTHEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT\n(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE\nOF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.\n"),
    (".NET runtime and Windows Forms", "10.0", "MIT", "https://github.com/dotnet/runtime",
     "The MIT License (MIT)\n\nCopyright (c) .NET Foundation and Contributors\n\nAll rights reserved.\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the \"Software\"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n"),
    ("Lucide icons (shapes of the interface icons)", "", "ISC", "https://lucide.dev",
     "ISC License\n\nCopyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part\nof Feather (MIT). All other copyright (c) for Lucide are held by Lucide\nContributors 2022.\n\nPermission to use, copy, modify, and/or distribute this software for any\npurpose with or without fee is hereby granted, provided that the above\ncopyright notice and this permission notice appear in all copies.\n\nTHE SOFTWARE IS PROVIDED \"AS IS\" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH\nREGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY\nAND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,\nINDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM\nLOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR\nOTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR\nPERFORMANCE OF THIS SOFTWARE.\n"),
]


def classify(text):
    t = " ".join(text.split()).lower()
    if "apache license" in t and "version 2.0" in t:
        return "Apache-2.0"
    if "mozilla public license" in t and "2.0" in t:
        return "MPL-2.0"
    if "permission is hereby granted, free of charge" in t:
        return "MIT"
    if re.search(r"permission to use, copy, modify, and(/or)? distribute", t):
        return "ISC"
    if "redistribution and use in source and binary forms" in t:
        return "BSD-3-Clause" if "neither the name" in t or "may not be used to endorse" in t else "BSD-2-Clause"
    if "unlicense" in t or "public domain" in t:
        return "Unlicense"
    if "creative commons" in t and "zero" in t:
        return "CC0-1.0"
    return "see text"


def escape_module(path):
    """The module cache spells upper-case letters as !lower."""
    return re.sub(r"[A-Z]", lambda m: "!" + m.group(0).lower(), path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--go", default=os.environ.get("GO", "go"))
    args = ap.parse_args()

    exe = os.path.join(ROOT, "build", "sightline-tunnel.exe")
    info = subprocess.run([args.go, "version", "-m", exe], capture_output=True, text=True, check=True).stdout
    cache = subprocess.run([args.go, "env", "GOMODCACHE"], capture_output=True, text=True, check=True).stdout.strip()

    mods = []
    for line in info.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0] == "dep":
            mods.append((parts[1], parts[2]))
        elif len(parts) >= 3 and parts[0] == "=>":
            mods[-1] = (parts[1], parts[2])
    go_version = info.splitlines()[0].split()[-1]

    entries, missing = [], []
    for name, version in sorted(mods):
        folder = os.path.join(cache, escape_module(name) + "@" + version)
        text = ""
        if os.path.isdir(folder):
            names = sorted(f for f in os.listdir(folder) if re.match(r"(?i)^(licen[sc]e|copying|unlicense)", f) and os.path.isfile(os.path.join(folder, f)))
            # Prefer the plain file over patents grants and the like.
            names.sort(key=lambda f: (0 if re.match(r"(?i)^licen[sc]e(\.(txt|md))?$", f) else 1, f))
            texts = []
            for f in names:
                with open(os.path.join(folder, f), encoding="utf-8", errors="replace") as fh:
                    texts.append(fh.read().strip())
            text = "\n\n".join(texts)
        if not text:
            missing.append(name)
        entries.append((name, version, classify(text) if text else "not found", "https://pkg.go.dev/" + name, text))

    goroot = subprocess.run([args.go, "env", "GOROOT"], capture_output=True, text=True, check=True).stdout.strip()
    with open(os.path.join(goroot, "LICENSE"), encoding="utf-8") as fh:
        entries.append(("Go standard library and runtime", go_version, "BSD-3-Clause", "https://go.dev", fh.read().strip()))
    everything = [(n, v, lic, url, text) for n, v, lic, url, text in OTHER] + entries

    md = [
        "# Third-party notices",
        "",
        "Sightline.exe contains the software listed here. Each item stays under its own licence; the full",
        "licence texts are in `src/Sightline.App/wwwroot/licenses.txt` and can be read in the app under",
        "Settings, About, Open-source licences.",
        "",
        "Tailscale and WireGuard are trademarks of their owners. Sightline is an independent project and is",
        "not affiliated with, endorsed by or supported by Tailscale Inc.",
        "",
        "This file is written by `tools/gen_notices.py` from the modules actually linked into the build.",
        "",
        "| Component | Version | Licence |",
        "|---|---|---|",
    ]
    for name, version, lic, url, _ in everything:
        md.append(f"| [{name}]({url}) | {version} | {lic} |")
    md.append("")
    with open(os.path.join(ROOT, "THIRD-PARTY-NOTICES.md"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(md))

    out = ["Sightline includes the following software. Each part stays under its own licence.", ""]
    for name, version, lic, url, text in everything:
        out += ["=" * 78, f"{name} {version}".strip(), url, "=" * 78, "", text or "(licence text not found in the module; see the project page)", "", ""]
    with open(os.path.join(ROOT, "src", "Sightline.App", "wwwroot", "licenses.txt"), "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out))

    print(f"{len(everything)} components, {len(missing)} without a licence file: {', '.join(missing) or 'none'}")
    kinds = {}
    for e in everything:
        kinds[e[2]] = kinds.get(e[2], 0) + 1
    print(kinds)
    return 1 if missing else 0


if __name__ == "__main__":
    sys.exit(main())
