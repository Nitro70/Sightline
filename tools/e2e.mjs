// End-to-end test: two real Sightline windows on this PC, joined by a real
// (loopback) tailnet, calling each other and sharing both ways.
//
//   node tools/e2e.mjs [--exe <Sightline.exe>] [--out <folder>] [--keep]
//   node tools/e2e.mjs --congestion     a slow link: does the stream adapt and recover
//   node tools/e2e.mjs --sound          does a window bring only its own app's sound, a screen everything else
//   node tools/e2e.mjs --hide           hiding the shared window: it streams on, and it always comes back
//   node tools/e2e.mjs --shots          screenshots of every screen, into --out
//
// Nothing shows on screen: both windows are started off screen and each shares
// an invisible test card instead of a real monitor. Needs build/devcontrol.exe
// (tools/build.sh makes it). With --exe pointing at the published single-file
// exe this exercises exactly what gets released, embedded UI and tunnel included.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, existsSync, statSync, readdirSync, readFileSync, copyFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, targets } from './cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const devExe = join(repo, 'src/Sightline.App/bin/Debug/net10.0-windows/Sightline.exe');
const exe = resolve(opt('--exe', devExe));
const out = resolve(opt('--out', join(repo, 'e2e-out')));
const keep = args.includes('--keep');
const useWww = exe === devExe;

const children = [];
const results = [];
let failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failed++;
  log(ok ? '  ok  ' : '  FAIL', name, detail ? `(${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : '');
  return !!ok;
}

function start(cmd, argv, name) {
  const child = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.name = name;
  children.push(child);
  return child;
}

function firstLine(child) {
  return new Promise((res, rej) => {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) res(buf.slice(0, i));
    });
    child.on('exit', (code) => rej(new Error(`${child.name} exited with ${code}`)));
    setTimeout(() => rej(new Error(`${child.name} printed nothing`)), 15000);
  });
}

function killAll() {
  for (const c of children) {
    if (c.exitCode !== null) continue;
    try { execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
}

const testTunnel = process.env.SIGHTLINE_TEST_TUNNEL || join(repo, 'build/sightline-tunnel.exe');
if (process.env.SIGHTLINE_TEST_TUNNEL) {
  mkdirSync(dirname(testTunnel), { recursive: true });
  copyFileSync(join(repo, 'build/sightline-tunnel.exe'), testTunnel);
}

function launch(profile, name, port, card, extra = []) {
  const dir = join(out, profile);
  if (!extra.keepProfile) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const argv = [
    '--profile', dir, '--name', name, '--control-url', control, '--offscreen', '--debug-port', String(port),
    '--test-pattern', card, '--capture-source', card,
    // No sound output: the test must never play anything on this PC.
    // sRGB output keeps screenshots true to the design whatever monitor profile this PC has.
    '--browser-args', '--mute-audio --force-color-profile=srgb',
  ];
  if (useWww) argv.push('--www', join(repo, 'src/Sightline.App/wwwroot'));
  // Every test window runs the tunnel from one fixed path. Windows Firewall asks about a
  // program once per path, so a tunnel unpacked into each throwaway profile would put a
  // "Windows Security Alert" on screen for every profile of every run.
  argv.push('--tunnel', testTunnel);
  argv.push(...extra);
  return start(exe, argv, name);
}

/** Samples the middle of each quarter of a stream's picture in the page. */
const SAMPLE = (key) => `(() => {
  const t = sightline.ui.stage.tiles.get(${JSON.stringify(key)});
  if (!t || !t.video.videoWidth) return null;
  const v = t.video, c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  const g = c.getContext('2d'); g.drawImage(v, 0, 0);
  const px = (fx, fy) => [...g.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data.slice(0, 3)];
  let sum = 0; const row = g.getImageData(0, Math.round(c.height * 0.866), c.width, 1).data;
  for (let i = 0; i < row.length; i += 4) if (row[i] > 235 && row[i + 1] > 235 && row[i + 2] > 235) sum += i / 4;
  return { w: c.width, h: c.height, tl: px(0.057, 0.137), tr: px(0.943, 0.137), bl: px(0.057, 0.903), br: px(0.943, 0.903), bar: sum };
})()`;

const isRed = (p) => p[0] > 150 && p[1] < 110 && p[2] < 110;
const isGreen = (p) => p[1] > 140 && p[0] < 120 && p[2] < 150;
const isBlue = (p) => p[2] > 150 && p[0] < 110 && p[1] < 140;
const isYellow = (p) => p[0] > 170 && p[1] > 150 && p[2] < 120;

let control = '';
let A, B;

async function main() {
  mkdirSync(out, { recursive: true });
  if (!existsSync(exe)) throw new Error('No app at ' + exe);
  log('app:', exe, useWww ? '(UI from the source folder)' : '(embedded UI)');

  const dc = start(join(repo, 'build/devcontrol.exe'), ['--addr', '127.0.0.1:0'], 'devcontrol');
  control = JSON.parse(await firstLine(dc)).control;
  log('test tailnet at', control);

  launch('alpha', 'Alpha', 9361, 'Sightline Test Card A');
  launch('bravo', 'Bravo', 9362, 'Sightline Test Card B');
  A = await connect(9361, 'index.html', 40000);
  B = await connect(9362, 'index.html', 40000);
  await A.waitFor('!!window.sightline', 'the UI in Alpha');
  await B.waitFor('!!window.sightline', 'the UI in Bravo');
  for (const p of [A, B]) await p.eval("sightline.settings.set({ sounds: false, stats: true, layout: 'grid', sidebar: true })");
  await A.eval("sightline.settings.set({ name: 'Maya' })");
  await B.eval("sightline.settings.set({ name: 'Jonas' })");

  // ---------------------------------------------------------------- tailnet
  log('tailnet');
  await A.waitFor("sightline.tunnel.state.backend === 'Running'", 'Alpha to join the tailnet', 60000);
  await B.waitFor("sightline.tunnel.state.backend === 'Running'", 'Bravo to join the tailnet', 60000);
  const stA = await A.eval('sightline.tunnel.state');
  check('each window joins the tailnet as its own device', stA.node === 'sightline-alpha' && /^100\./.test(stA.self.ip), `${stA.node} ${stA.self.ip}`);
  await A.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable)', 'Alpha to find Bravo', 45000);
  await B.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable)', 'Bravo to find Alpha', 45000);
  const row = await A.waitFor("(() => { const r = document.querySelector('.person'); return r && r.querySelector('.name').textContent; })()", 'the People list');
  check('the other PC shows up in People under the name it chose', row === 'Jonas', row);
  await A.screenshot(join(out, '01-people.png'));

  // ---------------------------------------------------------------- call, declined
  log('calls');
  await B.eval("document.querySelector('.person .pill-btn.connect').click()");
  await A.waitFor("!!document.querySelector('.toast.call')", 'the incoming call card');
  const callText = await A.eval("document.querySelector('.toast.call .t').textContent");
  check('an incoming call asks before connecting', /Jonas wants to connect/.test(callText), callText);
  await A.screenshot(join(out, '02-incoming-call.png'));
  await A.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => b.textContent === 'Decline').click()");
  await B.waitFor("[...document.querySelectorAll('.toast .t')].some((t) => /declined/.test(t.textContent))", 'the caller to hear about the decline');
  check('declining tells the caller', true);
  await sleep(400);

  // ---------------------------------------------------------------- call, accepted
  await A.eval("document.querySelector('.person .pill-btn.connect').click()");
  await B.waitFor("!!document.querySelector('.toast.call')", 'the incoming call card in Bravo');
  await B.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => /Accept/.test(b.textContent)).click()");
  await A.waitFor('sightline.session.openPeers.length === 1', 'Alpha to be connected');
  await B.waitFor('sightline.session.openPeers.length === 1', 'Bravo to be connected');
  const names = [await A.eval('sightline.session.openPeers[0].name'), await B.eval('sightline.session.openPeers[0].name')];
  check('both sides are connected and know each other by name', names[0] === 'Jonas' && names[1] === 'Maya', names.join(' / '));
  await A.waitFor('sightline.session.openPeers[0].rtt > 0', 'a ping round trip');

  // ---------------------------------------------------------------- one side shares
  log('sharing: Alpha to Bravo');
  await A.eval("document.getElementById('emptyShare').click()");
  await A.waitFor('sightline.session.shares.size === 1 && [...sightline.session.shares.values()][0].cfg', 'Alpha to start encoding', 30000);
  const shareA = await A.eval(`(() => { const s = [...sightline.session.shares.values()][0]; return { cfg: { ...s.cfg, base: undefined }, source: s.source, key: s.key, surface: s.surface, sound: s.sound }; })()`);
  check('sharing a window of Sightline itself sends no sound', shareA.sound.state === 'none', shareA.sound);
  check('the share detects the size and top frame rate of its source',
    shareA.source.width >= 1280 && shareA.source.height >= 720 && shareA.source.maxFps >= 60, shareA.source);
  check('the picture is sent at the source size', shareA.cfg.width === (shareA.source.width & ~1) && shareA.cfg.height === (shareA.source.height & ~1), `${shareA.cfg.width}x${shareA.cfg.height} ${shareA.cfg.family} ${shareA.cfg.hardware ? 'hardware' : 'software'} @${shareA.cfg.fps}`);
  await B.waitFor('sightline.session.streams.length === 1 && sightline.session.streams[0].size.width > 0', 'Bravo to receive a picture', 30000);
  const keyOnB = await B.eval('sightline.session.streams[0].key');
  await B.waitFor('sightline.session.streams[0].stats.fps > 10', 'a steady frame rate in Bravo', 20000);
  await sleep(1500);
  const s1 = await B.waitFor(SAMPLE(keyOnB), 'the picture on screen in Bravo');
  check('the received picture is the shared window, colours intact',
    isRed(s1.tl) && isGreen(s1.tr) && isBlue(s1.bl) && isYellow(s1.br), s1);
  await sleep(700);
  const s2 = await B.eval(SAMPLE(keyOnB));
  check('the received picture is live (the moving bar moved)', s1.bar !== s2.bar, `${s1.bar} -> ${s2.bar}`);
  const statsB = await B.eval('sightline.session.streams[0].stats');
  check('the stream runs at a real-time frame rate', statsB.fps > 20, `${statsB.fps.toFixed(1)} fps, ${(statsB.bitrate / 1e6).toFixed(2)} Mbps`);
  check('capture-to-screen delay is low', statsB.latency > 0 && statsB.latency < 400, `${Math.round(statsB.latency)} ms`);
  await B.screenshot(join(out, '03-watching.png'));

  // ---------------------------------------------------------------- both share
  log('sharing: both ways');
  await B.eval("sightline.ui.share()");
  await B.waitFor('sightline.session.shares.size === 1 && [...sightline.session.shares.values()][0].cfg', 'Bravo to start encoding', 30000);
  await A.waitFor('sightline.session.streams.length === 2 && sightline.session.streams[1].stats.fps > 10', 'Alpha to receive Bravo', 30000);
  const keyOnA = await A.eval('sightline.session.streams.find((s) => !s.local).key');
  const s3 = await A.waitFor(SAMPLE(keyOnA), 'the picture on screen in Alpha');
  check('both can share at once and each sees the other', isRed(s3.tl) && isYellow(s3.br), s3);
  await sleep(1200);
  check('each window shows two tiles', (await A.eval("document.querySelectorAll('.tile').length")) === 2 && (await B.eval("document.querySelectorAll('.tile').length")) === 2);
  await A.screenshot(join(out, '04-both-grid.png'));

  // ---------------------------------------------------------------- layouts
  log('layouts');
  await A.eval("sightline.ui.stage.setMode('focus'); sightline.ui.renderDock()");
  await sleep(500);
  const focus = await A.eval("(() => { const m = document.querySelector('.focus-main .tile'), s = document.querySelector('.strip .tile'); return m && s ? { main: m.getBoundingClientRect().width, strip: s.getBoundingClientRect().width, mainKey: m.dataset.key } : null; })()");
  check('focus layout: one stream large, the other in a strip', focus && focus.main > focus.strip * 2.5, focus);
  await A.screenshot(join(out, '05-focus.png'));
  await A.eval("document.querySelector('.strip .tile').click()");
  await sleep(300);
  const swapped = await A.eval("document.querySelector('.focus-main .tile').dataset.key");
  check('clicking the small stream swaps it into focus', swapped !== focus.mainKey, `${focus.mainKey} -> ${swapped}`);
  await A.eval("sightline.ui.stage.setMode('free'); sightline.ui.renderDock()");
  await sleep(300);
  await A.eval(`(() => {
    const keys = [...sightline.ui.stage.tiles.keys()];
    sightline.settings.set({ freeRects: { [keys[0]]: { x: 0.03, y: 0.05, w: 0.66, h: 0.72 }, [keys[1]]: { x: 0.6, y: 0.52, w: 0.37, h: 0.4 } } });
    sightline.ui.stage.layout(); sightline.ui.stage.select(keys[1]);
  })()`);
  await sleep(400);
  const free = await A.eval("[...document.querySelectorAll('.tile')].map((t) => { const r = t.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; })");
  check('free layout: tiles take any size', free.length === 2 && free[0][0] !== free[1][0], JSON.stringify(free));
  await A.screenshot(join(out, '06-free.png'));
  // Drag the second tile's corner with real pointer events to resize it.
  const before = await A.eval("(() => { const t = document.querySelectorAll('.tile')[1].getBoundingClientRect(); return { x: t.right - 6, y: t.bottom - 6, w: t.width }; })()");
  for (const [type, x, y] of [['mousePressed', before.x, before.y], ['mouseMoved', before.x - 60, before.y - 30], ['mouseMoved', before.x - 120, before.y - 60], ['mouseReleased', before.x - 120, before.y - 60]]) {
    await A.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await sleep(60);
  }
  const after = await A.eval("document.querySelectorAll('.tile')[1].getBoundingClientRect().width");
  check('a tile resizes by dragging its corner', after < before.w - 60, `${Math.round(before.w)} -> ${Math.round(after)}`);
  await A.eval("sightline.ui.stage.setMode('grid'); sightline.ui.renderDock()");

  // ---------------------------------------------------------------- stop watching, resume
  log('pause and resume');
  await B.eval(`sightline.session.streams.find((s) => !s.local).setViewing(false)`);
  await A.waitFor('[...sightline.session.shares.values()][0].stats.viewers === 0', 'Alpha to stop sending to Bravo');
  await B.waitFor('sightline.session.streams.find((s) => !s.local).stats.fps === 0', 'the paused stream to go quiet');
  check('a paused stream is no longer sent', true);
  await B.eval(`sightline.session.streams.find((s) => !s.local).setViewing(true)`);
  await B.waitFor('sightline.session.streams.find((s) => !s.local).stats.fps > 10', 'the stream to resume', 15000);
  const s4 = await B.eval(SAMPLE(keyOnB));
  check('resuming brings the picture back intact', s4 && isRed(s4.tl) && isBlue(s4.bl), s4);

  // ---------------------------------------------------------------- quality and formats
  log('quality settings');
  await A.eval(`[...sightline.session.shares.values()][0].setOptions({ resolution: '480' })`);
  await B.waitFor('(() => { const s = sightline.session.streams.find((x) => !x.local).size; return Math.min(s.width, s.height) <= 480 && s.width > 0; })()', 'the smaller picture to arrive', 15000);
  const small = await B.eval('sightline.session.streams.find((s) => !s.local).size');
  check('lowering the resolution takes effect mid-stream', Math.min(small.width, small.height) <= 480, `${small.width}x${small.height}`);
  await A.eval(`[...sightline.session.shares.values()][0].setOptions({ resolution: 'source', fps: '30' })`);
  await B.waitFor(`sightline.session.streams.find((x) => !x.local).size.width === ${shareA.cfg.width}`, 'full size again', 15000);
  await sleep(2500);
  const capped = await B.eval('sightline.session.streams.find((s) => !s.local).stats.fps');
  check('a frame rate limit is respected', capped > 15 && capped < 36, capped.toFixed(1));
  await A.eval(`[...sightline.session.shares.values()][0].setOptions({ fps: 'max' })`);
  const formats = {};
  for (const family of ['h264', 'vp8', 'hevc', 'vp9', 'av1']) {
    await A.eval(`[...sightline.session.shares.values()][0].setOptions({ codec: '${family}' })`);
    try {
      await B.waitFor(`(() => { const s = sightline.session.streams.find((x) => !x.local); return s.cfg && s.cfg.family === '${family}' && s.stats.fps > 8; })()`, family, 12000);
      const smp = await B.eval(SAMPLE(keyOnB));
      const hw = await A.eval(`[...sightline.session.shares.values()][0].cfg.hardware`);
      formats[family] = (smp && isRed(smp.tl) && isYellow(smp.br) ? 'ok' : 'wrong picture') + (hw ? ' (hardware)' : ' (software)');
    } catch {
      const got = await A.eval(`(() => { const c = [...sightline.session.shares.values()][0].cfg; return c ? c.family : 'none'; })()`);
      formats[family] = got === family ? 'no picture' : `not available here, fell back to ${got}`;
    }
  }
  check('H.264 works end to end', formats.h264.startsWith('ok'), formats.h264);
  check('VP8 (software fallback) works end to end', formats.vp8.startsWith('ok'), formats.vp8);
  check('no format breaks the stream', !Object.values(formats).some((v) => v === 'no picture' || v.startsWith('wrong')), formats);
  await A.eval(`[...sightline.session.shares.values()][0].setOptions({ codec: 'auto' })`);
  await B.waitFor('sightline.session.streams.find((x) => !x.local).stats.fps > 10', 'the automatic format to settle', 15000);

  // ---------------------------------------------------------------- chat
  log('chat, microphone');
  await A.eval("sightline.ui.setChat(true); document.getElementById('chatInput').value = 'can you see my screen?'; document.getElementById('chatSend').click()");
  await B.waitFor("sightline.session.chat.some((m) => m.text === 'can you see my screen?' && m.from === 'Maya')", 'the chat message');
  const badge = await B.eval("(() => { const b = document.querySelector('.dock .dot-badge'); return b ? b.textContent : ''; })()");
  check('chat arrives and shows an unread badge', badge === '1', badge);
  await B.eval("sightline.ui.setChat(true); document.getElementById('chatInput').value = 'yes, all four colours'; document.getElementById('chatSend').click()");
  await A.waitFor("sightline.session.chat.some((m) => m.text === 'yes, all four colours')", 'the reply');
  await sleep(500);
  await A.screenshot(join(out, '07-chat.png'));
  await A.eval('sightline.ui.setChat(false)');
  await B.eval('sightline.ui.setChat(false)');

  // ---------------------------------------------------------------- microphone
  // The real microphone is never opened: the page is handed a generated tone instead.
  await A.eval(`(() => {
    const ctx = new AudioContext(), osc = ctx.createOscillator(), dst = ctx.createMediaStreamDestination();
    osc.frequency.value = 440; osc.connect(dst); osc.start();
    navigator.mediaDevices.getUserMedia = async () => dst.stream;
  })()`);
  await A.eval('sightline.ui.mic()');
  try {
    await B.waitFor('(() => { const p = sightline.session.openPeers[0]; const m = p && p.streams.get(250); return !!m && m.hasAudio; })()', 'the microphone stream', 12000);
    let level = 0;
    for (let i = 0; i < 40 && level < 0.01; i++) {
      await sleep(150);
      level = Math.max(level, await B.eval('sightline.session.openPeers[0].streams.get(250).level'));
    }
    check('microphone sound arrives and is decoded', level > 0.01, `peak ${level.toFixed(3)}`);
    await A.eval('sightline.ui.mic()');
    await B.waitFor('sightline.session.openPeers[0].streams.get(250).micMuted === true', 'the mute to show');
    check('muting is shown to the other side', true);
  } catch (e) {
    check('microphone sound arrives and is decoded', false, e.message);
  }

  // ---------------------------------------------------------------- pop out, screenshot, recording
  log('pop out, screenshot, recording');
  await B.eval(`sightline.ui.stage.tiles.get(${JSON.stringify(keyOnB)}).togglePopout()`);
  let pop = null;
  try {
    pop = await connect(9362, 'popout.html', 15000);
    await pop.waitFor("document.getElementById('video').videoWidth > 0", 'the picture in the popped out window', 15000);
    const title = await pop.eval('document.title');
    const size = await pop.eval('[innerWidth, innerHeight]');
    check('a stream pops out into its own window', /Maya/.test(title), `${title} ${size.join('x')}`);
    await pop.screenshot(join(out, '08-popout.png'));
    await pop.eval("document.getElementById('btnPin').click()");
    await pop.waitFor("document.getElementById('btnPin').classList.contains('on')", 'the pin to engage');
    check('the popped out window can stay on top', true);
    const note = await B.eval("document.querySelector('.tile .cover-note:not(.hidden)')?.textContent || ''");
    check('the main window says where the stream went', /own window/.test(note), note);
    await pop.eval('window.close()');
    pop.close();
    await B.waitFor(`!sightline.ui.stage.tiles.get(${JSON.stringify(keyOnB)}).popout`, 'the stream to return to the main window');
    check('closing the window brings the stream back', true);
  } catch (e) {
    check('a stream pops out into its own window', false, e.message);
  }

  const shot = await B.eval(`sightline.ui.stage.tiles.get(${JSON.stringify(keyOnB)}).screenshot()`);
  check('a screenshot is saved as a PNG', !!shot && existsSync(shot) && statSync(shot).size > 5000 && readFileSync(shot).subarray(1, 4).toString() === 'PNG', shot);

  await B.eval(`sightline.ui.stage.tiles.get(${JSON.stringify(keyOnB)}).toggleRecording()`);
  await A.waitFor('[...sightline.session.shares.values()][0].recorders.size === 1', 'the sharer to be told about the recording');
  check('the person being recorded is told', true);
  await sleep(5500);
  await B.eval(`sightline.ui.stage.tiles.get(${JSON.stringify(keyOnB)}).toggleRecording()`);
  await sleep(2500);
  const recDir = join(out, 'bravo', 'Recordings');
  const recs = existsSync(recDir) ? readdirSync(recDir).filter((f) => f.endsWith('.webm')) : [];
  const recSize = recs.length ? statSync(join(recDir, recs[0])).size : 0;
  check('a recording is written to disk', recSize > 40000, recs.length ? `${recs[0]} ${recSize} bytes` : 'no file');

  // ---------------------------------------------------------------- a still screen and a latecomer
  log('reconnect while sharing');
  await B.eval('sightline.session.leave()');
  await A.waitFor('sightline.session.openPeers.length === 0', 'Alpha to notice the hang-up');
  check('hanging up ends the call on both sides', (await A.eval("document.querySelectorAll('.tile').length")) === 1);
  // Bravo is trusted now, so its next call connects without asking, and gets a picture straight away.
  await A.eval(`(() => { const p = sightline.tunnel.state.peers.find((x) => x.reachable); sightline.settings.set({ trusted: { [p.id]: 'Jonas' } }); })()`);
  await B.eval("document.querySelector('.person .pill-btn.connect').click()");
  await B.waitFor('sightline.session.openPeers.length === 1', 'the trusted call to connect by itself', 15000);
  check('a trusted device connects without a prompt', !(await A.eval("!!document.querySelector('.toast.call')")));
  await B.waitFor('sightline.session.streams.some((s) => !s.local && s.stats.fps > 5)', 'the running share to reach the newcomer', 20000);
  check('someone who connects mid-share gets the picture', true);

  // ---------------------------------------------------------------- stop sharing
  await A.eval("[...document.querySelectorAll('.dock-btn')].find((b) => /Stop/.test(b.textContent)).click()");
  await B.waitFor('sightline.session.streams.filter((s) => !s.local).length === 0', 'the stopped share to disappear');
  check('stopping a share removes it for the viewer', true);

  // ---------------------------------------------------------------- both call at the same moment
  log('simultaneous calls');
  await B.eval('sightline.session.leave()');
  await A.waitFor('sightline.session.openPeers.length === 0', 'the hang-up');
  await A.eval('sightline.settings.set({ trusted: {} })');
  await sleep(300);
  await Promise.all([
    A.eval("document.querySelector('.person .pill-btn.connect').click()"),
    B.eval("document.querySelector('.person .pill-btn.connect').click()"),
  ]);
  await A.waitFor('sightline.session.openPeers.length === 1', 'Alpha to connect', 15000);
  await B.waitFor('sightline.session.openPeers.length === 1', 'Bravo to connect', 15000);
  await sleep(2500);
  const glare = [
    await A.eval('[sightline.session.openPeers.length, sightline.session.peers.size, document.querySelectorAll(".toast.call").length]'),
    await B.eval('[sightline.session.openPeers.length, sightline.session.peers.size, document.querySelectorAll(".toast.call").length]'),
  ];
  check('two people calling each other at once end up with one connection', glare.every((g) => g[0] === 1 && g[1] === 1 && g[2] === 0), JSON.stringify(glare));

  // ---------------------------------------------------------------- errors seen along the way
  const noise = (l) => /favicon|DevTools|Autofill/.test(l);
  const errs = [...A.console, ...B.console].filter((l) => /^(error|exception)/.test(l) && !noise(l));
  check('no script errors in either window', errs.length === 0, errs.slice(0, 5).join(' | '));
  const warns = [...A.console, ...B.console].filter((l) => /^warning/.test(l));
  if (warns.length) log('warnings:', [...new Set(warns)].slice(0, 8).join(' | '));

  // ---------------------------------------------------------------- closing
  log('closing');
  await A.eval("sightline.host.send('win.close')").catch(() => {});
  await B.eval("sightline.host.send('win.close')").catch(() => {});
  const apps = children.filter((c) => c.name !== 'devcontrol');
  const end = Date.now() + 12000;
  while (Date.now() < end && apps.some((c) => c.exitCode === null)) await sleep(200);
  check('both windows close cleanly', apps.every((c) => c.exitCode === 0), apps.map((c) => c.exitCode).join(','));
  await sleep(1500);
  let tunnels = '';
  try { tunnels = execFileSync('tasklist', ['/FI', 'IMAGENAME eq sightline-tunnel.exe', '/FO', 'CSV', '/NH']).toString(); } catch {}
  const mine = tunnels.split('\n').filter((l) => /sightline-tunnel/.test(l)).length;
  check('no tunnel process is left behind', mine === 0, `${mine} still running`);
}

/**
 * A slow uplink: the sender's tunnel is throttled while it shares something
 * that barely compresses. The stream has to slow down instead of falling
 * behind, and speed up again once the link is back.
 */
async function congestion() {
  mkdirSync(out, { recursive: true });
  const dc = start(join(repo, 'build/devcontrol.exe'), ['--addr', '127.0.0.1:0'], 'devcontrol');
  control = JSON.parse(await firstLine(dc)).control;
  launch('alpha', 'Alpha', 9361, 'Sightline Noise Card A');
  launch('bravo', 'Bravo', 9362, 'Sightline Test Card B');
  A = await connect(9361, 'index.html', 40000);
  B = await connect(9362, 'index.html', 40000);
  for (const p of [A, B]) {
    await p.waitFor('!!window.sightline', 'the UI');
    await p.eval("sightline.settings.set({ sounds: false, stats: true })");
    await p.waitFor("sightline.tunnel.state.backend === 'Running'", 'the tailnet', 60000);
  }
  await A.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable)', 'Alpha to find Bravo', 45000);
  await A.eval("document.querySelector('.person .pill-btn.connect').click()");
  await B.waitFor("!!document.querySelector('.toast.call')", 'the call');
  await B.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => /Accept/.test(b.textContent)).click()");
  await A.waitFor('sightline.session.openPeers.length === 1', 'the connection');
  await A.eval("document.getElementById('emptyShare').click()");
  await B.waitFor('sightline.session.streams.length === 1 && sightline.session.streams[0].stats.fps > 5', 'the picture', 30000);

  const sampleA = "(() => { const s = [...sightline.session.shares.values()][0]; return { mbps: s.stats.bitrate / 1e6, target: s.stats.target / 1e6, fps: s.stats.fps, held: s.stats.dropped, rtt: s.stats.rtt }; })()";
  const sampleB = "(() => { const s = sightline.session.streams[0]; return { mbps: s.stats.bitrate / 1e6, fps: s.stats.fps, delay: s.stats.latency }; })()";
  const run = async (label, seconds) => {
    const rows = [];
    for (let i = 0; i < seconds; i++) {
      await sleep(1000);
      const a = await A.eval(sampleA), b = await B.eval(sampleB);
      rows.push({ a, b });
      log(`${label} ${String(i + 1).padStart(2)}s  send ${a.mbps.toFixed(2)} Mbps (aim ${a.target.toFixed(2)}) ${a.fps.toFixed(0)} fps, held ${a.held}  |  recv ${b.mbps.toFixed(2)} Mbps ${b.fps.toFixed(0)} fps, delay ${Math.round(b.delay)} ms`);
    }
    return rows;
  };
  const avg = (rows, f) => rows.reduce((t, r) => t + f(r), 0) / rows.length;

  const free = await run('open link ', 8);
  const openRate = avg(free.slice(-4), (r) => r.a.mbps);
  const openAim = free[free.length - 1].a.target;
  check('hard-to-compress content is sent at a multi-megabit rate on an open link', openRate > 1.5, `${openRate.toFixed(2)} Mbps`);
  check('delay is low on an open link', avg(free.slice(-4), (r) => r.b.delay) < 300, `${Math.round(avg(free.slice(-4), (r) => r.b.delay))} ms`);

  await A.eval('sightline.tunnel.throttle(800)');
  const slow = await run('800 kbps  ', 26);
  const tail = slow.slice(-8);
  check('on a slow link the sender lowers its aim', tail[tail.length - 1].a.target < openAim * 0.5, `${openAim.toFixed(2)} -> ${tail[tail.length - 1].a.target.toFixed(2)} Mbps`);
  check('on a slow link the stream fits the link', avg(tail, (r) => r.b.mbps) < 1.0, `${avg(tail, (r) => r.b.mbps).toFixed(2)} Mbps`);
  check('on a slow link the picture keeps moving', avg(tail, (r) => r.b.fps) >= 2, `${avg(tail, (r) => r.b.fps).toFixed(1)} fps`);
  check('on a slow link the delay stays bounded', avg(tail, (r) => r.b.delay) < 1500 && Math.max(...slow.map((r) => r.b.delay)) < 6000,
    `settles at ${Math.round(avg(tail, (r) => r.b.delay))} ms, worst ${Math.round(Math.max(...slow.map((r) => r.b.delay)))} ms`);

  await A.eval('sightline.tunnel.throttle(0)');
  const back = await run('open again', 40);
  const end = back.slice(-5);
  check('quality climbs back when the link recovers', end[end.length - 1].a.target > openAim * 0.8, `${end[end.length - 1].a.target.toFixed(2)} of ${openAim.toFixed(2)} Mbps`);
  check('delay returns to normal', avg(end, (r) => r.b.delay) < 300, `${Math.round(avg(end, (r) => r.b.delay))} ms`);
  const errs = [...A.console, ...B.console].filter((l) => /^(error|exception)/.test(l));
  check('no script errors in either window', errs.length === 0, errs.slice(0, 5).join(' | '));
}

/**
 * Sound. Two extra processes stand in for other programs, each playing its own
 * tones too quiet or too high to hear. Alpha shares the window of the first one.
 *
 * The whole-PC checks do record this PC's real output for two seconds, in
 * memory only, and keep nothing but the strength of the test tones.
 */
async function sound() {
  mkdirSync(out, { recursive: true });
  const dc = start(join(repo, 'build/devcontrol.exe'), ['--addr', '127.0.0.1:0'], 'devcontrol');
  control = JSON.parse(await firstLine(dc)).control;
  start(exe, ['--test-pattern', 'Sightline Tone One', '--test-tone', '1000'], 'tone one');
  start(exe, ['--test-pattern', 'Sightline Tone Two', '--test-tone', '2000,21500'], 'tone two');
  await sleep(1500);
  launch('alpha', 'Alpha', 9361, 'Sightline Test Card A', ['--capture-source', 'Sightline Tone One']);
  launch('bravo', 'Bravo', 9362, 'Sightline Test Card B');
  // Charlie is the one window that may play: a tone of its own, as quiet as the others.
  launch('charlie', 'Charlie', 9363, 'Sightline Test Card C', ['--browser-args', '--force-color-profile=srgb']);
  A = await connect(9361, 'index.html', 40000);
  B = await connect(9362, 'index.html', 40000);
  const C = await connect(9363, 'index.html', 40000);
  for (const p of [A, B, C]) {
    await p.waitFor('!!window.sightline', 'the UI');
    await p.eval("sightline.settings.set({ sounds: false, stats: true })");
    await p.eval(`window.strength = (x, hz) => { // how loud one frequency is in mono 48 kHz samples
      let re = 0, im = 0, sum = 0;
      for (let i = 0; i < x.length; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / x.length), a = (2 * Math.PI * hz * i) / 48000;
        re += x[i] * w * Math.cos(a); im += x[i] * w * Math.sin(a); sum += w;
      }
      return (2 * Math.hypot(re, im)) / sum;
    };
    window.record = async (target, tones) => {
      const { SoundCapture } = await import('/js/sound.js');
      const got = []; let n = 0, fail = null;
      const c = new SoundCapture({
        onData: (d) => { const f = new Float32Array(d.numberOfFrames * 2); d.copyTo(f, { planeIndex: 0 }); for (let i = 0; i < f.length; i += 2) got.push(f[i]); n++; d.close(); },
        onState: (e) => { fail = e; },
      });
      const r = await c.start(target);
      if (r.sound) await new Promise((k) => setTimeout(k, 2400));
      c.stop();
      const x = got.slice(4800, 4800 + 72000);
      return { name: r.name, reason: r.reason, fail, seconds: got.length / 48000, tones: Object.fromEntries(tones.map((hz) => [hz, strength(x, hz)])) };
    }`);
  }
  await A.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable && /bravo/.test(p.host))', 'Alpha to find Bravo', 60000);
  await A.eval("sightline.session.call(sightline.tunnel.state.peers.find((p) => /bravo/.test(p.host)))");
  await B.waitFor("!!document.querySelector('.toast.call')", 'the call');
  await B.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => /Accept/.test(b.textContent)).click()");
  await A.waitFor('sightline.session.openPeers.length === 1', 'the connection');

  // Strengths relative to what each tone plays at (see TestTone.cs): 1 is all of it.
  const rel = (o, hz) => o.tones[hz] / (hz > 20000 ? 1e-3 : 2e-5);
  const there = (o, ...f) => f.every((hz) => rel(o, hz) > 0.7 && rel(o, hz) < 1.4), gone = (o, ...f) => f.every((hz) => rel(o, hz) < 0.05);
  const show = (o) => Object.keys(o.tones).map((hz) => `${hz} Hz ${rel(o, hz).toFixed(3)}`).join(', ');

  log('a shared window');
  await A.screenshot(join(out, 'sound-home.png'));
  await A.eval("document.getElementById('emptyShare').click()");
  const share = '[...sightline.session.shares.values()][0]';
  await A.waitFor(`sightline.session.shares.size === 1 && ${share}.cfg && ${share}.sound.state !== 'starting'`, 'the share', 20000);
  const st = await A.eval(`${share}.sound`);
  check('sharing a window starts its sound', st.state === 'on' && /^Only /.test(st.text), st);
  await B.waitFor('sightline.session.streams.some((s) => s.hasAudio && s.stats.fps > 1)', 'the sound to be announced', 15000);
  await A.eval(`${share}.soundGain = 15000`);
  await sleep(1500);
  const HEAR = `(async () => {
    const s = sightline.session.streams.find((x) => !x.local);
    const track = s.recordingStream().getAudioTracks()[0];
    const rd = new MediaStreamTrackProcessor({ track }).readable.getReader(), x = [];
    while (x.length < 60000) { const { value: d } = await rd.read(); const f = new Float32Array(d.numberOfFrames); d.copyTo(f, { planeIndex: 0, format: 'f32-planar' }); x.push(...f); d.close(); }
    rd.cancel().catch(() => {});
    return { one: strength(x.slice(12000), 1000), two: strength(x.slice(12000), 2000) };
  })()`;
  const heard = await B.eval(HEAR);
  check("the viewer hears the shared window's app", heard.one > 0.15 && heard.one < 0.45, `1000 Hz at ${heard.one.toFixed(3)}, 0.300 expected`);
  check('the viewer does not hear the other app', heard.two < 0.002, `2000 Hz at ${heard.two.toFixed(5)}`);
  await A.screenshot(join(out, 'sound-window.png'));

  log('switching sound off and on while sharing');
  await A.eval("[...document.querySelectorAll('.dock-btn')].find((b) => /Share with sound/.test(b.dataset.tip)).click()");
  await B.waitFor('sightline.session.streams.every((s) => !s.hasAudio)', 'the sound to stop', 5000);
  await sleep(700);
  const quiet = await B.eval(HEAR);
  check('switching sound off silences it for the viewer', quiet.one < 0.002, quiet.one.toFixed(5));
  await A.eval("[...document.querySelectorAll('.dock-btn')].find((b) => /Share with sound/.test(b.dataset.tip)).click()");
  await B.waitFor('sightline.session.streams.some((s) => s.hasAudio)', 'the sound to come back', 8000);
  await A.eval(`${share}.soundGain = 15000`);
  await sleep(1200);
  const again = await B.eval(HEAR);
  check('and back on brings it back', again.one > 0.15 && again.two < 0.002, again.one.toFixed(3));

  log('what gets recorded');
  const hwnd = await A.eval(`Number(/^window:(\\d+)/.exec(${share}.video.label)[1])`);
  const own = await A.eval(`record({ hwnd: ${hwnd} }, [1000, 2000, 21500])`);
  check('a window records its own app and nothing else', there(own, 1000) && gone(own, 2000, 21500), show(own));
  await C.eval(`(async () => {
    const { audioContext } = await import('/js/audio.js');
    const c = await audioContext(), o = c.createOscillator(), g = c.createGain();
    o.frequency.value = 21300; g.gain.value = 1e-3; o.connect(g).connect(c.destination); o.start();
  })()`);
  await sleep(500);
  // The browser engine plays a tone this high at about half strength.
  // 20750 Hz is played by nobody: it shows how much of a reading is whatever else this PC is playing.
  const fromOutside = await A.eval('record({ system: true }, [21500, 21300, 20750])');
  const fromInside = await C.eval('record({ system: true }, [21500, 21300, 20750])');
  check('a screen records every app', there(fromOutside, 21500) && rel(fromOutside, 21300) > 0.3, show(fromOutside));
  check("a screen leaves out Sightline's own sound, so nobody hears an echo", there(fromInside, 21500) && gone(fromInside, 21300), show(fromInside));

  log('a shared screen');
  // No real screen is shared: the test card's track is given a screen's name.
  await A.eval(`(() => {
    sightline.session.stopAllShares();
    const real = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getDisplayMedia = async (o) => {
      const m = await real(o);
      Object.defineProperty(m.getVideoTracks()[0], 'label', { value: 'screen:0:0' });
      return m;
    };
  })()`);
  await sleep(500);
  await A.eval('sightline.ui.share()');
  await A.waitFor(`sightline.session.shares.size === 1 && ${share}.cfg && ${share}.sound.state !== 'starting'`, 'the second share', 20000);
  const sys = await A.eval(`${share}.sound`);
  check('sharing a screen starts the sound of the whole PC', sys.state === 'on' && /Everything/.test(sys.text), sys);
  await A.eval(`document.querySelector('.tile').classList.add('show-ui'); document.querySelector('.tile .tools button').click()`);
  await sleep(6000);
  await A.screenshot(join(out, 'sound-screen.png')); // the README's picture of the share options

  log('starting with sound off');
  await A.eval('sightline.session.stopAllShares(); sightline.settings.set({ shareAudio: false })');
  await sleep(300);
  await A.eval('sightline.ui.share()');
  await A.waitFor(`sightline.session.shares.size === 1 && ${share}.cfg`, 'the third share', 20000);
  const off = await A.eval(`${share}.sound`);
  await sleep(500);
  check('a share started without sound sends none', off.state === 'off' && !(await B.eval('sightline.session.streams.some((s) => s.hasAudio)')), off);
  const errs = [...A.console, ...B.console, ...C.console].filter((l) => /^(error|exception)/.test(l));
  check('no script errors', errs.length === 0, errs.slice(0, 5).join(' | '));
  C.close();
}

/** Hiding the shared window. Two processes of their own stand in for other programs. */
async function hide() {
  mkdirSync(out, { recursive: true });
  const dc = start(join(repo, 'build/devcontrol.exe'), ['--addr', '127.0.0.1:0'], 'devcontrol');
  control = JSON.parse(await firstLine(dc)).control;
  const card = 'Sightline Hide Card', plain = 'Sightline Plain Card';
  start(exe, ['--test-pattern', card, '--test-tone', '1000'], 'card');
  start(exe, ['--test-pattern', plain, '--test-tone', ''], 'plain');
  await sleep(1500);
  const win = (title, act = '') => {
    try {
      return JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(here, 'winstate.ps1'), title, ...(act ? [act] : [])]).toString());
    } catch { return {}; }
  };
  const same = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  const isHidden = (w) => w.layered && w.through && w.topmost && w.alpha === 1 && !w.minimised;
  const cardWas = win(card), plainWas = win(plain);
  log('before:', JSON.stringify(cardWas), JSON.stringify(plainWas));

  launch('alpha', 'Alpha', 9361, 'Sightline Test Card A', ['--capture-source', card]);
  launch('bravo', 'Bravo', 9362, 'Sightline Test Card B', ['--capture-source', plain]);
  A = await connect(9361, 'index.html', 40000);
  B = await connect(9362, 'index.html', 40000);
  for (const p of [A, B]) {
    await p.waitFor('!!window.sightline', 'the UI');
    await p.eval("sightline.settings.set({ sounds: false, stats: true })");
    await p.waitFor("sightline.tunnel.state.backend === 'Running'", 'the tailnet', 60000);
  }
  await A.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable)', 'Alpha to find Bravo', 45000);
  await A.eval("document.querySelector('.person .pill-btn.connect').click()");
  await B.waitFor("!!document.querySelector('.toast.call')", 'the call');
  await B.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => /Accept/.test(b.textContent)).click()");
  await A.waitFor('sightline.session.openPeers.length === 1', 'the connection');

  log('hide and show');
  const share = '[...sightline.session.shares.values()][0]';
  await A.eval("document.getElementById('emptyShare').click()");
  await A.waitFor(`sightline.session.shares.size === 1 && ${share}.cfg && ${share}.canHide`, 'the share', 20000);
  await A.waitFor("[...document.querySelectorAll('.toast .pill-btn')].some((b) => /Hide that window/.test(b.textContent))", 'the offer to hide it', 10000);
  await A.screenshot(join(out, 'hide-offer.png'));
  await A.eval("[...document.querySelectorAll('.toast .pill-btn')].find((b) => /Hide that window/.test(b.textContent)).click()");
  await A.waitFor(`${share}.hidden`, 'the window to hide', 5000);
  check('the shared window goes out of sight', isHidden(win(card)), win(card));
  const live = async (page, key) => {
    await sleep(2500);
    const a = await page.eval(SAMPLE(key)); await sleep(400); const b = await page.eval(SAMPLE(key));
    const fps = await page.eval(`(() => { const s = sightline.session.streams.find((x) => x.key === ${JSON.stringify(key)}).stats; return Math.round(s.captureFps || s.fps); })()`);
    return { ok: !!a && !!b && isRed(a.tl) && isGreen(a.tr) && isBlue(a.bl) && isYellow(a.br) && a.bar !== b.bar && fps > 10, fps, tl: a && a.tl, br: a && a.br };
  };
  const mine = await A.eval(`${share}.key`), theirs = await B.eval('sightline.session.streams.find((s) => !s.local).key');
  let r = await live(A, mine);
  check('the preview keeps running in true colours', r.ok, r);
  r = await live(B, theirs);
  check('the viewer still sees it live', r.ok, r);
  check('its sound goes on too', (await A.eval(`${share}.sound.state`)) === 'on');
  await A.eval(`document.querySelector('.tile').classList.add('show-ui')`);
  await sleep(6000);
  await A.eval(`document.querySelector('.tile').classList.add('show-ui')`);
  await A.screenshot(join(out, 'hide-hidden.png'));
  const w = win(card, 'minimise');
  await sleep(500);
  check('"show desktop" does not freeze it', isHidden(win(card)), w);
  r = await live(B, theirs);
  check('and the viewer still sees it live after that', r.ok, r);
  await A.eval("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'H', ctrlKey: true, shiftKey: true }))");
  await A.waitFor(`!${share}.hidden`, 'the window to come back', 5000);
  await sleep(400);
  check('it comes back exactly as it was', same(win(card), cardWas), win(card));

  log('every way back');
  const hideIt = async () => { await A.eval(`${share}.setHidden(true)`); await sleep(300); return isHidden(win(card)); };
  let was = await hideIt();
  win(card, 'picked');
  await A.waitFor(`!${share}.hidden`, 'the app to notice', 5000).catch(() => {});
  check('picking it in the taskbar brings it back', was && same(win(card), cardWas) && !(await A.eval(`${share}.hidden`)), win(card));
  was = await hideIt();
  await A.eval('sightline.session.stopAllShares()');
  await sleep(600);
  check('stopping the share brings it back', was && same(win(card), cardWas), win(card));

  await B.eval('sightline.ui.share()');
  await B.waitFor(`sightline.session.shares.size === 1 && ${share}.canHide`, 'the ordinary window to be shared', 20000);
  await B.eval(`${share}.setHidden(true)`);
  await sleep(300);
  was = isHidden(win(plain));
  await B.eval("sightline.host.send('win.close')").catch(() => {});
  await sleep(4000);
  check('closing Sightline brings it back (an ordinary window)', was && same(win(plain), plainWas), win(plain));

  await A.eval('sightline.ui.share()');
  await A.waitFor(`sightline.session.shares.size === 1 && ${share}.canHide`, 'the share', 20000);
  was = await hideIt();
  const alpha = children.find((c) => c.name === 'Alpha');
  execFileSync('taskkill', ['/PID', String(alpha.pid), '/T', '/F'], { stdio: 'ignore' });
  await sleep(1500);
  const lost = isHidden(win(card));
  launch('alpha', 'Alpha', 9364, 'Sightline Test Card A', Object.assign(['--capture-source', card], { keepProfile: true }));
  await sleep(4000);
  check('after a crash, the next start brings it back', was && lost && same(win(card), cardWas), win(card));
  const errs = [...A.console, ...B.console].filter((l) => /^(error|exception)/.test(l));
  check('no script errors', errs.length === 0, errs.slice(0, 5).join(' | '));
}

/** Screenshots of every part of the interface, for the README and for looking it over. */
async function shots() {
  mkdirSync(out, { recursive: true });
  const dc = start(join(repo, 'build/devcontrol.exe'), ['--addr', '127.0.0.1:0'], 'devcontrol');
  control = JSON.parse(await firstLine(dc)).control;
  launch('alpha', 'Studio', 9361, 'Sightline Test Card A');
  launch('bravo', 'Laptop', 9362, 'Sightline Test Card B');
  A = await connect(9361, 'index.html', 40000);
  B = await connect(9362, 'index.html', 40000);
  const shot = async (page, name) => { await sleep(350); await page.screenshot(join(out, name + '.png')); log('shot', name); };
  for (const p of [A, B]) {
    await p.waitFor('!!window.sightline', 'the UI');
    await p.eval("sightline.settings.set({ sounds: false, stats: false, layout: 'grid', sidebar: true })");
    await p.eval("sightline.host.send('win.size', { width: 1360, height: 850 })");
  }
  await A.eval("sightline.settings.set({ name: 'Maya' })");
  await B.eval("sightline.settings.set({ name: 'Jonas' })");
  await sleep(600);
  await shot(A, 'starting');
  for (const p of [A, B]) await p.waitFor("sightline.tunnel.state.backend === 'Running'", 'the tailnet', 60000);

  // The sign-in screen, shown by handing the page a pretend "not signed in" state.
  const real = await A.eval('JSON.stringify(sightline.tunnel.state)');
  const pretend = (patch) => `(() => { const t = sightline.tunnel; t.state = { ...JSON.parse(${JSON.stringify(real)}), ...${JSON.stringify(patch)} }; t.emit('state', t.state); })()`;
  await A.eval(pretend({ backend: 'NeedsLogin', authUrl: '', node: 'sightline-studio', peers: [] }));
  await shot(A, 'sign-in');
  await A.eval(pretend({ backend: 'NeedsLogin', authUrl: 'https://login.tailscale.com/a/1f2e3d4c5b6a', node: 'sightline-studio', peers: [] }));
  await A.eval("document.querySelector('.gate .btn.primary').click()");
  await shot(A, 'sign-in-waiting');
  await A.eval(pretend({}));

  await A.waitFor('sightline.tunnel.state.peers.some((p) => p.reachable)', 'the other PC', 45000);
  await A.waitFor("document.querySelector('.person .name')?.textContent === 'Jonas'", 'the name');
  await shot(A, 'home');
  await A.eval("document.getElementById('btnInvite').click()");
  await shot(A, 'add-someone');
  await A.eval("document.querySelector('.scrim .icon-btn').click()");
  await A.eval("document.getElementById('btnSettings').click()");
  await shot(A, 'settings');
  await A.eval("document.querySelector('.modal .content').scrollTop = 9999");
  await shot(A, 'settings-2');
  await A.eval("document.querySelector('.scrim .icon-btn').click()");

  await B.eval("document.querySelector('.person .pill-btn.connect').click()");
  await A.waitFor("!!document.querySelector('.toast.call')", 'the call');
  await shot(A, 'incoming-call');
  await A.eval("[...document.querySelectorAll('.toast.call .pill-btn')].find((b) => /Accept/.test(b.textContent)).click()");
  await A.waitFor('sightline.session.openPeers.length === 1', 'the connection');
  await sleep(3500); // let the "connected" notice leave
  await shot(A, 'connected');
  await B.eval('sightline.ui.share()');
  await A.waitFor('sightline.session.streams.length === 1 && sightline.session.streams[0].stats.fps > 5', 'their screen', 30000);
  await sleep(1500);
  await shot(A, 'watching');
  await A.eval("document.getElementById('emptyShare') && sightline.ui.share()");
  await A.waitFor('sightline.session.streams.length === 2 && [...sightline.session.shares.values()][0].cfg', 'our share', 30000);
  await sleep(6000); // "sharing started" notice
  await shot(A, 'both');
  await A.eval("sightline.settings.set({ stats: true }); sightline.ui.renderDock()");
  await sleep(1300);
  await shot(A, 'both-details');
  await A.eval(`(() => { const t = [...sightline.ui.stage.tiles.values()].find((x) => x.stream.local); t.el.classList.add('show-ui'); t.el.querySelector('.tools button').click(); })()`);
  await shot(A, 'share-quality');
  await A.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); sightline.settings.set({ stats: false }); sightline.ui.renderDock()");
  await A.eval("sightline.ui.stage.setMode('focus'); sightline.ui.renderDock()");
  await shot(A, 'focus');
  await A.eval("sightline.ui.stage.setMode('free'); sightline.ui.renderDock()");
  await A.eval(`(() => {
    const local = [...sightline.ui.stage.tiles.values()].find((x) => x.stream.local), remote = [...sightline.ui.stage.tiles.values()].find((x) => !x.stream.local);
    const box = sightline.ui.stage.tilesEl, fit = (t, x, y, w) => ({ x, y, w, h: (w * box.clientWidth) / t.aspect / box.clientHeight });
    sightline.settings.set({ freeRects: { [remote.key]: fit(remote, 0.03, 0.04, 0.72), [local.key]: fit(local, 0.6, 0.56, 0.37) } });
    sightline.ui.stage.layout(); sightline.ui.stage.select(local.key);
  })()`);
  await shot(A, 'free');
  await A.eval("sightline.ui.stage.setMode('grid'); sightline.ui.renderDock()");
  await A.eval("sightline.ui.setChat(true); document.getElementById('chatInput').value = 'Can you see the frame time graph?'; document.getElementById('chatSend').click()");
  await B.eval("sightline.ui.setChat(true); document.getElementById('chatInput').value = 'Yes, clear as day. Smooth too.'; document.getElementById('chatSend').click()");
  await A.eval("document.getElementById('chatInput').value = 'Switching to the other monitor now'; document.getElementById('chatSend').click()");
  await shot(A, 'chat');
  await A.eval('sightline.ui.setChat(false)');

  // Compact view: a small always-on-top window that is nothing but the picture.
  await A.eval(`sightline.session.streams.find((s) => s.local).stop()`);
  await sleep(500);
  await A.eval("sightline.ui.setCompact(true); sightline.host.send('win.size', { width: 520, height: 320 }); sightline.host.send('win.topmost', { on: true })");
  await sleep(900);
  await shot(A, 'compact');
  await A.eval("document.getElementById('app').classList.add('ui-on'); document.getElementById('dock').classList.remove('away')");
  await shot(A, 'compact-controls');
  await A.eval("sightline.ui.setCompact(false); sightline.host.send('win.size', { width: 1360, height: 850 }); sightline.host.send('win.topmost', { on: false })");
  await sleep(600);

  const key = await A.eval('sightline.session.streams.find((s) => !s.local).key');
  await A.eval(`sightline.ui.stage.tiles.get(${JSON.stringify(key)}).togglePopout()`);
  const pop = await connect(9361, 'popout.html', 15000);
  await pop.waitFor("document.getElementById('video').videoWidth > 0", 'the popped out picture', 15000);
  await pop.eval("document.getElementById('popout').classList.add('ui-on')");
  await sleep(500);
  await pop.screenshot(join(out, 'popout.png'));
  await shot(A, 'popped-out');
  pop.close();
  const errs = [...A.console, ...B.console].filter((l) => /^(error|exception)/.test(l));
  check('no script errors while taking screenshots', errs.length === 0, errs.slice(0, 5).join(' | '));
}

try {
  await (args.includes('--congestion') ? congestion() : args.includes('--sound') ? sound() : args.includes('--hide') ? hide() : args.includes('--shots') ? shots() : main());
} catch (e) {
  failed++;
  log('STOPPED:', e.message);
  for (const [p, name] of [[A, 'alpha'], [B, 'bravo']]) {
    if (!p) continue;
    try { await p.screenshot(join(out, `failure-${name}.png`)); } catch {}
    if (p.console.length) log(`${name} console:`, p.console.slice(-12).join(' | '));
  }
} finally {
  try { A?.close(); B?.close(); } catch {}
  killAll();
  if (!keep) {
    for (const d of ['alpha', 'bravo']) {
      for (const sub of ['WebView2', 'tunnel', 'runtime']) rmSync(join(out, d, sub), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    }
  }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} passed, ${results.length - passed} failed${failed > results.length - passed ? ' (and the run stopped early)' : ''}`);
process.exit(failed ? 1 : 0);
