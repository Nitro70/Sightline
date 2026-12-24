// Sound: playing what others send, encoding what we send, and the few
// interface sounds.
import { KIND, FLAG_KEY, packMedia } from './protocol.js';
import { wallNow } from './util.js';
import { settings } from './store.js';

let ctx = null;
let ready = null;
let master = null;

/** The one audio context, created on first use. */
export async function audioContext() {
  if (!ctx) {
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    master = ctx.createGain();
    master.connect(ctx.destination);
    ready = ctx.audioWorklet.addModule('js/player-worklet.js');
  }
  await ready;
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

/** Silences or restores everything coming from other people. */
export function setDeafened(on) {
  if (master) master.gain.value = on ? 0 : 1;
}

/** Decodes one incoming audio stream and plays it. */
export class AudioReceiver {
  level = 0;
  #decoder = null;
  #node = null;
  #gain = null;
  #tap = null;
  #volume = 1;
  #muted = false;
  #closed = false;

  async configure({ sampleRate, channels }) {
    const c = await audioContext();
    if (this.#closed) return;
    if (!this.#node) {
      this.#node = new AudioWorkletNode(c, 'sightline-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      this.#gain = c.createGain();
      this.#gain.gain.value = this.#muted ? 0 : this.#volume;
      this.#node.connect(this.#gain).connect(master);
    }
    try { this.#decoder?.close(); } catch {}
    const d = new AudioDecoder({
      output: (data) => this.#play(data),
      error: (e) => console.warn('audio decode:', e.message),
    });
    d.configure({ codec: 'opus', sampleRate: sampleRate || 48000, numberOfChannels: channels || 2 });
    this.#decoder = d;
  }

  push(pkt) {
    const d = this.#decoder;
    if (!d || d.state !== 'configured' || d.decodeQueueSize > 50) return;
    try {
      d.decode(new EncodedAudioChunk({ type: 'key', timestamp: pkt.ts, data: pkt.data }));
    } catch (e) {
      console.warn('audio decode:', e.message);
    }
  }

  #play(data) {
    try {
      const n = data.numberOfFrames;
      const chans = [];
      let peak = 0;
      for (let c = 0; c < Math.min(2, data.numberOfChannels); c++) {
        const a = new Float32Array(n);
        data.copyTo(a, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < n; i += 16) {
          const v = Math.abs(a[i]);
          if (v > peak) peak = v;
        }
        chans.push(a);
      }
      this.level = Math.max(peak, this.level * 0.8);
      this.#node.port.postMessage({ c: chans }, chans.map((a) => a.buffer));
    } finally {
      data.close();
    }
  }

  setVolume(v) {
    this.#volume = v;
    if (this.#gain) this.#gain.gain.value = this.#muted ? 0 : v;
  }

  setMuted(on) {
    this.#muted = on;
    if (this.#gain) this.#gain.gain.value = on ? 0 : this.#volume;
  }

  /** An audio track of this stream, for recording it. */
  tapTrack() {
    if (!this.#gain) return null;
    this.#tap ??= ctx.createMediaStreamDestination();
    this.#node.connect(this.#tap);
    return this.#tap.stream.getAudioTracks()[0] || null;
  }

  close() {
    this.#closed = true;
    try { this.#decoder?.close(); } catch {}
    try { this.#node?.disconnect(); this.#gain?.disconnect(); } catch {}
  }
}

/** Encodes outgoing sound as Opus: a track (the microphone), or blocks handed to encode() when track is null. */
export class AudioSender {
  format = null;
  level = 0;
  #track;
  #stream;
  #bitrate;
  #send;
  #onFormat;
  #encoder = null;
  #reader = null;
  #seq = 0;
  #stopped = false;

  constructor(track, { stream, bitrate, send, onFormat }) {
    this.#track = track;
    this.#stream = stream;
    this.#bitrate = bitrate;
    this.#send = send;
    this.#onFormat = onFormat;
  }

  start() {
    if (!this.#track) return;
    const processor = new MediaStreamTrackProcessor({ track: this.#track });
    this.#reader = processor.readable.getReader();
    this.#pump();
  }

  async #pump() {
    for (;;) {
      let r;
      try { r = await this.#reader.read(); } catch { break; }
      if (r.done || this.#stopped) break;
      this.encode(r.value);
    }
  }

  /** Encodes one block and closes it. */
  encode(data) {
    try {
      if (this.#stopped) return;
      if (!this.#encoder) this.#configure(data);
      if (this.#encoder.state === 'configured' && this.#encoder.encodeQueueSize < 20) {
        this.#meter(data);
        this.#encoder.encode(data);
      }
    } catch (e) {
      console.warn('audio encode:', e.message);
    } finally {
      data.close();
    }
  }

  #meter(data) {
    try {
      const a = new Float32Array(data.numberOfFrames);
      data.copyTo(a, { planeIndex: 0, format: 'f32-planar' });
      let peak = 0;
      for (let i = 0; i < a.length; i += 16) peak = Math.max(peak, Math.abs(a[i]));
      this.level = Math.max(peak, this.level * 0.8);
    } catch {}
  }

  #configure(data) {
    const format = { sampleRate: data.sampleRate, channels: Math.min(2, data.numberOfChannels) };
    const enc = new AudioEncoder({
      output: (chunk) => {
        if (this.#stopped) return;
        this.#send(packMedia(KIND.AUDIO, this.#stream, FLAG_KEY, this.#seq++, chunk.timestamp, wallNow(), chunk));
      },
      error: (e) => console.warn('audio encoder:', e.message),
    });
    enc.configure({ codec: 'opus', sampleRate: format.sampleRate, numberOfChannels: format.channels, bitrate: this.#bitrate });
    this.#encoder = enc;
    this.format = format;
    this.#onFormat?.(format);
  }

  stop() {
    this.#stopped = true;
    try { this.#reader?.cancel(); } catch {}
    try { this.#encoder?.close(); } catch {}
  }
}

/** Short interface sounds, made on the spot so the app ships no audio files. */
export async function chime(kind) {
  if (!settings.get().sounds) return;
  let c;
  try { c = await audioContext(); } catch { return; }
  const notes = {
    call: [[660, 0, 0.16], [880, 0.2, 0.16], [660, 0.55, 0.16], [880, 0.75, 0.16]],
    join: [[523, 0, 0.11], [784, 0.11, 0.18]],
    leave: [[784, 0, 0.11], [523, 0.11, 0.18]],
    message: [[988, 0, 0.09]],
    shot: [[1400, 0, 0.05]],
  }[kind];
  if (!notes) return;
  const t0 = c.currentTime + 0.01;
  for (const [freq, at, len] of notes) {
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    g.gain.setValueAtTime(0, t0 + at);
    g.gain.linearRampToValueAtTime(0.12, t0 + at + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + at + len);
    osc.connect(g).connect(c.destination);
    osc.start(t0 + at);
    osc.stop(t0 + at + len + 0.02);
  }
}
