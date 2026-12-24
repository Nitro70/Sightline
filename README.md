# Sightline

Screen sharing between PCs, straight from one to the other. Sightline has a Tailscale node built
in, so the picture travels over your own private network (WireGuard encrypted) and there is no
Sightline server in the middle. One of you can share, or both at once, and whoever is watching
decides how to lay the streams out and how big they are.

![Two screens side by side](docs/both.png)

> **Status: early release, 0.3.0.** It has been tested end to end with two copies of the app on
> one PC, talking over a private test network on that PC. It has **not** yet been used between two
> real PCs over the real Tailscale service, so expect rough edges and please report them. See
> [What has been tested](#what-has-been-tested).

## What it does

- **Built-in Tailscale.** Sign in once inside the app. You do not need the Tailscale app
  installed, and Sightline does not touch it if you have it.
- **Either side shares, or both.** Share a whole screen or a single window. Share more than one
  thing at a time if you like.
- **Watch it your way.**
  - *Side by side*: every stream as large as fits.
  - *One large*: one stream big, the rest in a strip. Click a small one to swap.
  - *Free placement*: drag streams anywhere and resize them from any edge or corner, from tiny
    to the full window.
  - *Pop out*: any stream in its own window, on any monitor, always on top if you want.
  - *Compact view*: the window becomes just the picture.
  - Full screen, zoom and pan with the mouse wheel, fit or fill.
- **Share with sound, or without.** A whole screen sends everything playing on the PC except
  Sightline itself, so nobody hears their own voice come back. A window sends only the sound of
  the app it belongs to. Switch it on or off before or during a share.
- **Hide the window you are sharing.** It disappears from your screen but streams on, and you watch
  it in Sightline, live from the capture, so you do not have the same thing open twice.
- **Finds the best quality by itself.** Sightline measures the real size of what you share and
  the refresh rate of the monitor it is on, then picks the best video format your graphics card
  and the other PC can both handle (AV1, H.264, VP9, VP8; HEVC is there as an experiment). The
  stream follows if you resize the shared window.
- **Adapts to the link.** On a slow connection it sends fewer, lighter frames instead of falling
  behind, and climbs back when the link recovers.
- **You stay in charge of quality.** Resolution, frame rate, quality and format can be changed
  while sharing.
- **Calls ask first.** Nobody sees anything until you accept. Devices you trust can be set to
  connect without asking.
- **Also:** microphone, text chat, screenshots, recording a stream to a file, a details overlay
  (resolution, frame rate, bitrate, delay, direct or relayed).

| One large | Free placement |
|---|---|
| ![One large](docs/focus.png) | ![Free placement](docs/free.png) |

| Start screen | Quality while sharing | Compact view |
|---|---|---|
| ![Start](docs/home.png) | ![Quality](docs/quality.png) | ![Compact](docs/compact.png) |

The screens in these pictures are a built-in test card, not anyone's desktop.

## Install

1. Download `Sightline.exe` from the [latest release](https://github.com/Nitro70/Sightline/releases).
2. Put it anywhere and run it. There is no installer.

Needs Windows 10 or 11, 64-bit, and the Microsoft WebView2 Runtime. Windows 11 has it already; on
Windows 10 the app tells you if it is missing.

Two things Windows may ask the first time:

- **SmartScreen** can warn about an unknown publisher, because the exe is not code signed. Choose
  "More info", then "Run anyway".
- **Windows Firewall** can show a Security Alert for `sightline-tunnel.exe` once you are connected
  to your tailnet. That is the built-in Tailscale node. Allow it on private networks so the two
  PCs have the best chance of a direct connection.

## Use

1. Start Sightline and choose **Sign in with Tailscale**. Your browser opens; sign in (a free
   Tailscale account is enough). The PC joins your tailnet as its own device, named
   `sightline-<pc name>`.
2. The other person does the same on their PC. People on the same tailnet who have Sightline open
   appear in the **People** list by themselves.
3. Click **Connect** next to them. They get asked, and accept.
4. Click **Share screen** and pick a screen or a window.

### Sharing with someone who has their own Tailscale account

Tailscale lets you share one device with another account:

1. Open the [Tailscale admin console](https://login.tailscale.com/admin/machines), find
   `sightline-<your pc>`, open its menu and choose **Share**.
2. Send them the link. Once they accept, you see each other in Sightline.

The **Add someone** button in the app walks through this.

### Shortcuts

| Keys | Does |
|---|---|
| Ctrl+Shift+S | Share a screen or window |
| Ctrl+Shift+A | Share with sound on or off |
| Ctrl+Shift+H | Hide the shared window, or bring it back |
| Ctrl+M | Microphone on or off |
| Ctrl+1, Ctrl+2, Ctrl+3 | Side by side, one large, free placement |
| Alt+1 to Alt+9 | Put that stream in front |
| Ctrl+Shift+M | Compact view (Esc leaves it) |
| F11 or Alt+Enter | Full screen |
| Ctrl+B | People panel |
| Ctrl+J | Chat |
| Ctrl+I | Stream details |

### Sound: what to expect

- The sound of a window is the sound of its whole app: sharing one browser window sends the sound
  of all that browser's tabs and windows, because Windows mixes them together.
- An app you mute in the Windows volume mixer is also silent for the people watching.
- File Explorer windows and Sightline's own window send no sound.
- Apps that show a web page through Microsoft's WebView2 (the new Teams is one) can stay silent
  when you share only their window. Share the whole screen for those.
- Windows 10 needs version 2004 or newer for this. If the sound cannot be recorded, the picture is
  shared without it and the app says so.

### Hiding the window you share

Choose **Hide that window** when a window share starts, or the crossed-out eye on your own stream.
The window becomes invisible and lets clicks through, but the app behind it keeps running, which
minimising it would not do. This suits things that play by themselves, such as a video or a long
build: you cannot use the app while it is hidden.

It comes back when you press Ctrl+Shift+H, click it in the taskbar, switch to it with Alt+Tab, stop
the share or close Sightline. If Sightline crashes, start it again and the window returns. Apps that
run as administrator cannot be hidden, and neither can a whole screen.

### Where things are kept

| What | Where |
|---|---|
| Settings and the Tailscale sign-in for this PC | `%LOCALAPPDATA%\Sightline` |
| Screenshots | `Pictures\Sightline` |
| Recordings | `Videos\Sightline` |

To remove Sightline completely, delete the exe and the `%LOCALAPPDATA%\Sightline` folder, and
remove the `sightline-<pc name>` device in the Tailscale admin console.

## How it works

```
 Sightline.exe (window, capture, encode, decode)          Sightline.exe on the other PC
        |  loopback only, token protected                          |
 sightline-tunnel.exe (Tailscale node, tsnet)  <== WireGuard ==>  sightline-tunnel.exe
```

- `Sightline.exe` is a small .NET program showing a WebView2 window. Capture, encoding and
  decoding use the browser engine's own hardware-accelerated paths (WebCodecs).
- `sightline-tunnel.exe` travels inside `Sightline.exe` and is unpacked on first run. It holds the
  Tailscale node (Tailscale's `tsnet` library) and carries the encoded frames to the other PC. It
  only talks to the app over the loopback address, and every request needs a token made fresh at
  each start.
- Tailscale's coordination servers introduce the two PCs to each other and help them find a
  direct path. When no direct path exists, Tailscale relays the (still encrypted) traffic; the
  details overlay shows "direct" or "relayed".
- Sightline itself has no servers and no accounts, and collects nothing. The only request it makes
  on its own is to the GitHub API, to see whether a newer release exists.

## What has been tested

Tested by `tools/e2e.mjs`, which runs two real copies of the app on one PC against a throwaway
coordination server on the loopback address, sharing a built-in test card:

- joining the network, finding the other PC, calling, accepting and declining, two people calling
  each other at the same moment
- sharing one way and both ways, with the received picture checked for size, colours and movement
- the three layouts, resizing by dragging, swapping focus, pop-out windows
- pausing and resuming a stream, changing resolution, frame rate and format mid-stream
- chat, the microphone path (fed a generated tone), screenshots, recording
- hanging up, a trusted device connecting without a prompt, and someone who connects while a
  share is already running getting the picture
- a throttled link (800 kbps): the stream slows down, the delay stays bounded, and quality returns

Not tested yet:

- two different PCs on the real Tailscale service, across the internet or a NAT. Against the real
  service the app has only been taken as far as producing the sign-in link.
- hiding the window of a full-screen game. It was tested with test programs and a Chrome window
- shared sound from real apps, by ear. It was measured with test programs playing tones nobody can
  hear: a window sent only its own app's tone, a screen sent every tone except Sightline's own
- HEVC, beyond a short encode and decode round trip in the self-test
- PCs with other graphics cards, high-DPI mixes, more than two people in one session
- Windows 10

## Build from source

Needs Go 1.27 or newer, the .NET 10 SDK, and Node.js 24 for the tests.

```bash
tools/build.sh            # debug build
tools/build.sh release    # single-file Sightline.exe in bin/publish
tools/test-tunnel.sh      # Go tests for the tunnel
node tools/e2e.mjs        # end-to-end test, two off-screen windows
node tools/e2e.mjs --hide   # hiding the shared window, and every way it comes back
node tools/e2e.mjs --sound  # shared sound: which app is heard, and which is not
```

The tests run their windows off screen and never capture a real screen. The sound test does listen
to what the PC is playing for a few seconds, in memory only, to look for its own test tones. On Windows, the first run
of a test can bring up one Windows Firewall alert for the test tunnel; the scripts keep that
program at a fixed path so it is not asked again.

`python tools/gen_notices.py` rewrites the third-party licence files from the modules actually in
the build.

## Licence

MIT, see [LICENSE](LICENSE). Sightline includes other open-source software, listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and inside the app under Settings, About.

Tailscale and WireGuard are trademarks of their owners. Sightline is an independent project and is
not affiliated with or endorsed by Tailscale Inc.
