// Settings that outlive a session. Kept in the browser profile's local storage.
const KEY = 'sightline.settings.v1';

const defaults = {
  name: '',
  resolution: 'source', // source | 2160 | 1440 | 1080 | 720 | 480
  fps: 'max', // max | 120 | 60 | 30 | 15
  quality: 'auto', // low | auto | high | max
  codec: 'auto', // auto | av1 | h264 | hevc | vp9 | vp8
  shareAudio: true,
  layout: 'grid', // grid | focus | free
  sidebar: true,
  stats: false,
  sounds: true,
  micDevice: '',
  trusted: {}, // device id -> label; calls from these are answered automatically
  freeRects: {}, // tile key -> { x, y, w, h } as fractions of the stage
};

function load() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
  } catch {
    return { ...defaults };
  }
}

const listeners = new Set();
let current = load();

export const settings = {
  get: () => current,
  set(patch) {
    current = { ...current, ...patch };
    try { localStorage.setItem(KEY, JSON.stringify(current)); } catch {}
    for (const fn of listeners) fn(current, patch);
  },
  on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  defaults,
};
