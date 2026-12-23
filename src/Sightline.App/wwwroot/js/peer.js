// One connection to another Sightline window, carried by the tunnel. Text
// frames are JSON control messages, binary frames are media (see protocol.js).
import { Emitter, wallNow } from './util.js';
import { PROTOCOL, parseMedia } from './protocol.js';

const PING_EVERY = 2000;
const SILENCE_LIMIT = 15000;

export class Peer extends Emitter {
  state = 'calling'; // calling -> connecting -> open -> closed
  remote = { name: '', version: '', decode: [] };
  rtt = 0;
  /** Remote wall clock minus ours, in ms. */
  offset = 0;
  streams = new Map();
  endReason = '';
  #ws;
  #timer = 0;
  #lastHeard = performance.now();
  #bestRtt = Infinity;
  #hello;

  constructor(ws, { key, info, outgoing, hello }) {
    super();
    this.key = key;
    this.info = info;
    this.outgoing = outgoing;
    this.#hello = hello;
    this.#ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (e) => this.#onMessage(e.data);
    ws.onclose = () => this.#closed(this.endReason || (this.state === 'open' ? 'lost' : 'unreachable'));
    ws.onerror = () => {};
  }

  get open() { return this.state === 'open'; }
  get bufferedAmount() { return this.#ws.bufferedAmount; }
  /** What to call this person: the name they chose, else their device. */
  get name() { return this.remote.name || this.info.label || this.info.name || this.info.ip; }

  send(obj) {
    if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.#ws.readyState === WebSocket.OPEN) this.#ws.send(buf);
  }

  close(reason = 'hangup') {
    if (this.state === 'closed') return;
    this.endReason = reason;
    if (this.state === 'open') this.send({ t: 'bye' });
    try { this.#ws.close(); } catch {}
    this.#closed(reason);
  }

  #closed(reason) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.endReason = reason;
    clearInterval(this.#timer);
    this.emit('close', reason);
  }

  #onMessage(data) {
    this.#lastHeard = performance.now();
    if (typeof data !== 'string') {
      const pkt = parseMedia(data);
      if (pkt && this.state === 'open') this.emit('media', pkt);
      return;
    }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    switch (m.t) {
      case '_ringing':
        this.emit('ringing');
        return;
      case '_accepted':
        this.state = 'connecting';
        this.send({ t: 'hello', proto: PROTOCOL, ...this.#hello() });
        return;
      case '_end':
        this.endReason = m.code || 'ended';
        this.endMessage = m.msg || '';
        return;
      case 'hello':
        if (m.proto !== PROTOCOL) {
          this.endMessage = 'The other side runs a different version of Sightline. Update both to the same version.';
          this.close('version');
          return;
        }
        this.remote = { name: String(m.name || '').slice(0, 60), version: String(m.version || ''), decode: Array.isArray(m.decode) ? m.decode : [] };
        this.state = 'open';
        this.#timer = setInterval(() => this.#tick(), PING_EVERY);
        this.#tick();
        this.emit('open');
        return;
      case 'ping':
        this.send({ t: 'pong', c: m.c, r: wallNow() });
        return;
      case 'pong': {
        const now = wallNow();
        const rtt = now - m.c;
        if (rtt < 0 || rtt > 60000) return;
        this.rtt = this.rtt ? this.rtt * 0.7 + rtt * 0.3 : rtt;
        // The round trip with the least delay gives the truest clock comparison.
        this.#bestRtt = this.#bestRtt * 1.02 + 0.05;
        if (rtt <= this.#bestRtt) {
          this.#bestRtt = rtt;
          this.offset = m.r - (m.c + rtt / 2);
        }
        return;
      }
      case 'bye':
        this.close('left');
        return;
      default:
        if (this.state === 'open') this.emit('message', m);
    }
  }

  #tick() {
    if (performance.now() - this.#lastHeard > SILENCE_LIMIT) {
      this.close('lost');
      return;
    }
    this.send({ t: 'ping', c: wallNow() });
  }
}
