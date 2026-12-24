// The sound that goes with a share. The browser engine can only offer the whole
// PC's sound, so the app records it instead: one program for a shared window,
// everything except Sightline itself for a shared screen.
import { host } from './host.js';

export const SOUND_FORMAT = { sampleRate: 48000, channels: 2 };

const captures = new Map();

host.on((m) => {
  if (m.evt === 'pcm') captures.get(m.sound)?.push(m.data);
  else if (m.evt === 'sound') captures.get(m.sound)?.state(m.error);
});

export class SoundCapture {
  /** Tests only: they record a tone too quiet to hear and need to bring it up. */
  gain = 1;
  #id = 0;
  #frames = 0;
  #stopped = false;
  #onData;
  #onState;

  /**
   * onData(AudioData) gets each block (and closes it); onState(null) says the
   * recording runs, onState(text) that it failed.
   */
  constructor({ onData, onState }) {
    this.#onData = onData;
    this.#onState = onState;
  }

  /** target is { system: true } or { hwnd }. Resolves to { sound, name, reason }; sound is 0 when there is nothing to record. */
  async start(target) {
    const r = await host.call('sound.start', target);
    if (!r.sound) return r;
    if (this.#stopped) {
      host.send('sound.stop', { sound: r.sound });
      return r;
    }
    this.#id = r.sound;
    captures.set(r.sound, this);
    return r;
  }

  push(base64) {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    if (this.gain !== 1) {
      const f = new Float32Array(bytes.buffer);
      for (let i = 0; i < f.length; i++) f[i] *= this.gain;
    }
    const numberOfFrames = bytes.length / 4 / SOUND_FORMAT.channels;
    const timestamp = Math.round((this.#frames * 1e6) / SOUND_FORMAT.sampleRate);
    this.#frames += numberOfFrames;
    this.#onData(new AudioData({
      format: 'f32', sampleRate: SOUND_FORMAT.sampleRate, numberOfChannels: SOUND_FORMAT.channels,
      numberOfFrames, timestamp, data: bytes,
    }));
  }

  state(error) {
    if (error) this.stop();
    this.#onState(error || null);
  }

  stop() {
    this.#stopped = true;
    if (!this.#id) return;
    captures.delete(this.#id);
    host.send('sound.stop', { sound: this.#id });
    this.#id = 0;
  }
}
