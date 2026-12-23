// The link to sightline-tunnel, the local process that holds the built-in
// Tailscale node. One WebSocket carries its state to us and our commands back.
import { Emitter } from './util.js';
import { host } from './host.js';

export class Tunnel extends Emitter {
  state = { backend: 'Starting', peers: [], node: '' };
  connected = false;
  #ws = null;
  #retry = 300;

  start() {
    this.#open();
  }

  /** A ws:// address on the tunnel's local API. */
  url(path, params = {}) {
    const api = host.info.api;
    const q = new URLSearchParams({ token: api.token, ...params });
    return `ws://127.0.0.1:${api.port}${path}?${q}`;
  }

  #open() {
    if (!host.info.api) return;
    const ws = new WebSocket(this.url('/events'));
    this.#ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.#retry = 300;
      this.emit('link', true);
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'state') {
        this.state = m;
        this.emit('state', m);
      } else {
        this.emit(m.t, m);
      }
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.connected = false;
      this.state = { ...this.state, backend: 'Starting', peers: [] };
      this.emit('link', false);
      this.emit('state', this.state);
      setTimeout(() => this.#open(), this.#retry);
      this.#retry = Math.min(3000, this.#retry * 1.6);
    };
  }

  cmd(cmd, extra = {}) {
    if (this.#ws && this.#ws.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ cmd, ...extra }));
  }

  login() { this.cmd('login'); }
  logout() { this.cmd('logout'); }
  decline(id) { this.cmd('decline', { id }); }
  presence(data) { this.cmd('presence', { data }); }
  /** Tests only: slows this side's uplink to a peer. The tunnel ignores it on a real tailnet. */
  throttle(kbps) { this.cmd('throttle', { kbps }); }
}
