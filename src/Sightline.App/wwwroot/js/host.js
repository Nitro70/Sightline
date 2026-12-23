// The bridge to the native window: window controls, files, monitors.
const webview = window.chrome && window.chrome.webview;
const waiting = new Map();
const listeners = new Set();
let nextId = 1;

if (webview) {
  webview.addEventListener('message', (e) => {
    const m = e.data;
    if (m && m.reply) {
      const w = waiting.get(m.reply);
      if (!w) return;
      waiting.delete(m.reply);
      if (m.ok) w.resolve(m.data);
      else w.reject(new Error(m.error || 'The app could not do that.'));
    } else if (m) {
      for (const fn of listeners) fn(m);
    }
  });
}

export const host = {
  available: !!webview,
  info: window.__host || {
    version: 'dev', kind: 'main', machine: 'This PC', api: null, displays: [],
    flags: { selftest: false, offscreen: false, dev: true, autoCapture: false },
  },

  /** Asks the app to do something and waits for the answer. */
  call(cmd, args = {}) {
    if (!webview) return Promise.reject(new Error('Not running inside the Sightline window.'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      webview.postMessage({ cmd, id, ...args });
    });
  },

  /** Tells the app something without waiting. */
  send(cmd, args = {}) {
    if (webview) webview.postMessage({ cmd, ...args });
  },

  /** Listens for events the app raises (window state, monitors). */
  on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },

  log(text) {
    this.send('log', { text: String(text) });
  },
};
