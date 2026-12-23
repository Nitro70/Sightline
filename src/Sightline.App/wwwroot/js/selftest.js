// Run by "Sightline.exe --selftest": checks, with no window on screen and no
// account, that this build's pieces fit together on this PC. The result goes
// back to the app, which writes it out and sets the exit code.
import { host } from './host.js';
import { pickEncoder, decodeSupport, decoderConfig, preferenceOrder, FAMILIES } from './codecs.js';
import { KIND, FLAG_KEY, packMedia, parseMedia } from './protocol.js';
import { audioContext } from './audio.js';

const within = (promise, ms, what) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms)),
]);

/** Pushes drawn frames through a real encoder, our packet format and a real decoder. */
async function roundTrip(family, hardware) {
  const width = 1280, height = 720, fps = 30;
  const pick = await pickEncoder({
    order: [family], width, height, fps, bitrate: 3e6, allowed: new Set([family]),
    skip: new Set([family + (hardware ? '/sw' : '/hw')]),
  });
  if (!pick || pick.hardware !== hardware) return { available: false };
  const packets = [];
  let failure = null;
  const enc = new VideoEncoder({
    output: (chunk) => packets.push(packMedia(KIND.VIDEO, 7, chunk.type === 'key' ? FLAG_KEY : 0, packets.length, chunk.timestamp, 1234.5, chunk)),
    error: (e) => { failure = 'encoder: ' + e.message; },
  });
  enc.configure({ ...pick.config, framerate: pick.declaredFps });
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext('2d');
  for (let i = 0; i < 12; i++) {
    g.fillStyle = '#dc2828'; g.fillRect(0, 0, width / 2, height);
    g.fillStyle = '#2850dc'; g.fillRect(width / 2, 0, width / 2, height);
    g.fillStyle = '#fff'; g.fillRect(i * 40, 300, 120, 120);
    const frame = new VideoFrame(canvas, { timestamp: i * 33333 });
    enc.encode(frame, { keyFrame: i === 0 });
    frame.close();
  }
  await within(enc.flush(), 15000, 'encoding');
  enc.close();
  if (failure) return { available: true, ok: false, error: failure };

  let decoded = 0, size = '', colours = null;
  const dec = new VideoDecoder({
    output: (frame) => {
      decoded++;
      size = `${frame.displayWidth}x${frame.displayHeight}`;
      if (!colours) {
        const c = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
        const x = c.getContext('2d');
        x.drawImage(frame, 0, 0);
        const left = x.getImageData(200, 100, 1, 1).data, right = x.getImageData(1000, 100, 1, 1).data;
        colours = { left: [...left.slice(0, 3)], right: [...right.slice(0, 3)] };
      }
      frame.close();
    },
    error: (e) => { failure = 'decoder: ' + e.message; },
  });
  dec.configure(decoderConfig(pick.config.codec));
  for (const buf of packets) {
    const p = parseMedia(buf);
    if (p.stream !== 7 || p.sent !== 1234.5) failure = 'packet header did not survive';
    dec.decode(new EncodedVideoChunk({ type: p.key ? 'key' : 'delta', timestamp: p.ts, data: p.data }));
  }
  await within(dec.flush(), 15000, 'decoding');
  dec.close();
  const red = colours && colours.left[0] > 150 && colours.left[2] < 110;
  const blue = colours && colours.right[2] > 150 && colours.right[0] < 110;
  return {
    available: true, codec: pick.config.codec, frames: packets.length, decoded, size, colours,
    ok: !failure && decoded === 12 && size === `${width}x${height}` && !!red && !!blue,
    error: failure || undefined,
  };
}

export async function run({ tunnel }) {
  const result = { ok: false, version: host.info.version, checks: {} };
  const check = async (name, fn) => {
    try {
      const value = await fn();
      result.checks[name] = value === undefined ? true : value;
      return value;
    } catch (e) {
      result.checks[name] = { ok: false, error: e.message };
      return null;
    }
  };
  try {
    await check('bridge', async () => {
      const displays = await within(host.call('displays'), 5000, 'the app bridge');
      return { ok: displays.length > 0, displays: displays.map((d) => `${d.width}x${d.height}@${d.hz}`) };
    });
    await check('engine', () => ({
      ok: ['VideoEncoder', 'VideoDecoder', 'AudioEncoder', 'AudioDecoder', 'MediaStreamTrackProcessor'].every((k) => k in window)
        && typeof navigator.mediaDevices.getDisplayMedia === 'function',
      generator: 'MediaStreamTrackGenerator' in window,
      secure: window.isSecureContext,
      agent: (navigator.userAgent.match(/Edg\/[\d.]+/) || [''])[0],
    }));
    await check('tunnel', () => within(new Promise((resolve) => {
      const done = () => {
        const s = tunnel.state;
        if (tunnel.connected && s.node && s.backend !== 'Starting' && s.backend !== 'NoState') {
          resolve({ ok: s.backend !== 'Error', backend: s.backend, node: s.node, signInLink: !!s.authUrl, error: s.err || undefined });
          return true;
        }
        return false;
      };
      if (!done()) tunnel.on('state', done);
    }), 45000, 'the Tailscale tunnel'));
    await check('decode', async () => {
      const list = await decodeSupport();
      return { ok: list.includes('h264') || list.includes('vp8'), formats: list };
    });
    const video = {};
    let anyVideo = false;
    for (const family of preferenceOrder('auto').filter((f) => FAMILIES.includes(f))) {
      for (const hardware of [true, false]) {
        if (!hardware && family !== 'h264' && family !== 'vp8') continue; // software AV1 and VP9 are too slow to be worth the wait here
        const r = await roundTrip(family, hardware).catch((e) => ({ available: true, ok: false, error: e.message }));
        if (r.available) {
          video[`${family} ${hardware ? 'hardware' : 'software'}`] = r;
          if (r.ok) anyVideo = true;
        }
      }
    }
    result.checks.video = { ok: anyVideo, paths: video };
    await check('audio', async () => {
      const enc = await AudioEncoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
      const dec = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
      const ctx = await within(audioContext(), 8000, 'the audio player');
      return { ok: !!enc.supported && !!dec.supported && !!ctx, player: ctx.state };
    });
    result.ok = Object.values(result.checks).every((c) => c === true || c.ok === true);
  } catch (e) {
    result.error = e.message;
  }
  host.send('selftest.result', { result });
}
