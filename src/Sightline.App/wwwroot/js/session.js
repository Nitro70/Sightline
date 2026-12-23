// Everything that is going on right now: who we are connected to, what we are
// sharing and what we are receiving.
import { Emitter } from './util.js';
import { KIND, MIC_STREAM } from './protocol.js';
import { Peer } from './peer.js';
import { LocalShare, LocalMic } from './share.js';
import { RemoteStream } from './receive.js';
import { decodeSupport, FAMILIES } from './codecs.js';
import { audioContext } from './audio.js';
import { settings } from './store.js';
import { host } from './host.js';

export class Session extends Emitter {
  peers = new Map(); // tailnet address -> Peer
  shares = new Map(); // stream id -> LocalShare
  incoming = new Map(); // call id -> { id, from, hello }
  chat = [];
  mic = null;
  #tunnel;
  #nextShare = 1;
  #decode = [];

  constructor(tunnel) {
    super();
    this.#tunnel = tunnel;
    decodeSupport().then((list) => { this.#decode = list; });
    tunnel.on('incoming', (m) => this.#onIncoming(m));
    tunnel.on('incoming-end', (m) => {
      const inc = this.incoming.get(m.id);
      if (this.incoming.delete(m.id) && !inc.quiet) this.emit('incoming-end', m);
    });
    tunnel.on('state', () => this.#publishPresence());
    settings.on((s, patch) => { if ('name' in patch) this.#publishPresence(); });
  }

  /** The name other people see for us. */
  get displayName() {
    const s = settings.get().name.trim();
    if (s) return s;
    const self = this.#tunnel.state.self;
    return (self && self.user && !/^user-?\d+@?/i.test(self.login || '') ? self.user : '') || host.info.machine;
  }

  get openPeers() { return [...this.peers.values()].filter((p) => p.open); }

  /** Every stream on the stage: ours first, then everyone else's screens. */
  get streams() {
    const list = [...this.shares.values()];
    for (const p of this.peers.values()) {
      for (const s of p.streams.values()) if (s.kind === 'screen') list.push(s);
    }
    return list;
  }

  /** Codec families every connected person can decode. */
  commonDecode() {
    const open = this.openPeers;
    if (!open.length) return new Set(FAMILIES);
    let common = null;
    for (const p of open) {
      const theirs = new Set(p.remote.decode.length ? p.remote.decode : ['h264', 'vp8']);
      common = common ? new Set([...common].filter((f) => theirs.has(f))) : theirs;
    }
    return common;
  }

  #hello = () => ({ name: this.displayName, version: host.info.version, decode: this.#decode });

  #publishPresence() {
    this.#tunnel.presence({
      name: this.displayName,
      version: host.info.version,
      sharing: this.shares.size,
      peers: this.openPeers.length,
    });
  }

  // ------------------------------------------------------------ calls

  /** Starts a call to a tailnet device (an entry from the people list, or just { ip }). */
  call(info) {
    const key = info.ip;
    if (!key || this.peers.has(key)) return this.peers.get(key);
    // They are already calling us: answer that instead of ringing back.
    for (const inc of this.incoming.values()) {
      if (inc.from.ip === key && !inc.quiet) return this.accept(inc.id);
    }
    const ws = new WebSocket(this.#tunnel.url('/peer', { to: key, hello: JSON.stringify({ name: this.displayName }) }));
    return this.#adopt(new Peer(ws, { key, info, outgoing: true, hello: this.#hello }));
  }

  accept(id, trust = false) {
    const inc = this.incoming.get(id);
    if (!inc) return null;
    this.incoming.delete(id);
    this.emit('incoming-end', { id, reason: 'answered' });
    const key = inc.from.ip;
    if (trust && inc.from.id) {
      settings.set({ trusted: { ...settings.get().trusted, [inc.from.id]: inc.hello?.name || inc.from.name || key } });
    }
    this.peers.get(key)?.close('replaced');
    const ws = new WebSocket(this.#tunnel.url('/accept', { id }));
    const info = { ...inc.from, label: inc.hello?.name || '' };
    return this.#adopt(new Peer(ws, { key, info, outgoing: false, hello: this.#hello }));
  }

  decline(id) {
    if (!this.incoming.delete(id)) return;
    this.#tunnel.decline(id);
    this.emit('incoming-end', { id, reason: 'declined' });
  }

  hangup(key) {
    this.peers.get(key)?.close('hangup');
  }

  leave() {
    for (const p of [...this.peers.values()]) p.close('hangup');
  }

  #onIncoming(m) {
    if (this.incoming.has(m.id)) return;
    const inc = { id: m.id, from: m.from || {}, hello: m.hello || {} };
    this.incoming.set(m.id, inc);
    const key = inc.from.ip;
    const ours = this.peers.get(key);
    if (ours && ours.state !== 'closed') {
      // We are calling them at this very moment. Both calls cannot win: the
      // side with the lower address keeps its own call and lets this one ring
      // unanswered, the other side answers. They hang this one up once ours
      // connects, so nothing is left over.
      const mine = (this.#tunnel.state.self && this.#tunnel.state.self.ip) || '';
      if (!ours.open && mine < key) {
        inc.quiet = true;
        return;
      }
      // (If we thought we were still connected, their side has restarted: take the new call.)
      this.accept(m.id);
      return;
    }
    if (inc.from.id && settings.get().trusted[inc.from.id]) {
      this.accept(m.id);
      return;
    }
    this.emit('incoming', inc);
  }

  #adopt(peer) {
    this.peers.set(peer.key, peer);
    peer.on('open', () => {
      for (const share of this.shares.values()) share.addViewer(peer);
      this.mic?.addViewer(peer);
      this.#publishPresence();
      this.emit('peer-open', peer);
      this.emit('peers');
    });
    peer.on('close', (reason) => {
      if (this.peers.get(peer.key) === peer) this.peers.delete(peer.key);
      for (const share of this.shares.values()) share.removeViewer(peer);
      this.mic?.removeViewer(peer);
      for (const s of peer.streams.values()) s.close();
      peer.streams.clear();
      this.#publishPresence();
      this.emit('peer-close', peer, reason);
      this.emit('peers');
      this.emit('streams');
    });
    peer.on('message', (m) => this.#onMessage(peer, m));
    peer.on('media', (pkt) => this.#onMedia(peer, pkt));
    peer.on('ringing', () => this.emit('peers'));
    this.emit('peers');
    return peer;
  }

  #onMessage(peer, m) {
    switch (m.t) {
      case 'stream-open': {
        if (typeof m.id !== 'number') return;
        peer.streams.get(m.id)?.close();
        const s = new RemoteStream(peer, m);
        peer.streams.set(m.id, s);
        this.emit(s.kind === 'screen' ? 'streams' : 'peers');
        if (s.kind === 'screen') this.emit('stream-open', s);
        return;
      }
      case 'stream-config':
        peer.streams.get(m.id)?.configure(m);
        return;
      case 'stream-label': {
        const s = peer.streams.get(m.id);
        if (s) { s.label = String(m.label || '').slice(0, 80); s.emit('change'); }
        return;
      }
      case 'stream-audio':
        peer.streams.get(m.id)?.setAudioFormat(m);
        return;
      case 'stream-close': {
        const s = peer.streams.get(m.id);
        if (!s) return;
        s.close();
        peer.streams.delete(m.id);
        this.emit(s.kind === 'screen' ? 'streams' : 'peers');
        return;
      }
      case 'mic-state': {
        const s = peer.streams.get(MIC_STREAM);
        if (s) { s.micMuted = !!m.muted; this.emit('peers'); }
        return;
      }
      case 'keyreq':
        this.shares.get(m.id)?.requestKey(peer);
        return;
      case 'viewing':
        this.shares.get(m.id)?.setViewing(peer, !!m.on);
        return;
      case 'recording':
        this.shares.get(m.id)?.setRecording(peer, !!m.on);
        if (m.on) this.emit('notice', { title: `${peer.name} is recording your screen`, kind: 'info' });
        return;
      case 'chat': {
        const text = String(m.text || '').slice(0, 4000);
        if (!text) return;
        const entry = { from: peer.name, key: peer.key, text, at: Date.now(), me: false };
        this.chat.push(entry);
        this.emit('chat', entry);
        return;
      }
    }
  }

  #onMedia(peer, pkt) {
    if (pkt.kind === KIND.ACK) {
      this.shares.get(pkt.stream)?.onAck(peer, pkt.seq, pkt.sent);
      return;
    }
    const s = peer.streams.get(pkt.stream);
    if (!s) return;
    if (pkt.kind === KIND.VIDEO) s.onVideo(pkt);
    else if (pkt.kind === KIND.AUDIO) s.onAudio(pkt);
  }

  sendChat(text) {
    text = text.trim().slice(0, 4000);
    if (!text) return;
    for (const p of this.openPeers) p.send({ t: 'chat', text });
    const entry = { from: 'You', key: 'me', text, at: Date.now(), me: true };
    this.chat.push(entry);
    this.emit('chat', entry);
  }

  // ------------------------------------------------------------ sharing

  /**
   * Opens the system picker and starts sharing what was chosen. The capture is
   * asked for at the monitor's full size and its highest refresh rate; the
   * share then measures what really arrives.
   */
  async startShare(options = {}) {
    const s = settings.get();
    const maxHz = Math.max(60, ...(host.info.displays || []).map((d) => d.hz));
    const wantAudio = options.audio ?? s.shareAudio;
    const media = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: maxHz }, width: { ideal: 7680 }, height: { ideal: 4320 }, cursor: 'always' },
      audio: wantAudio
        ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, restrictOwnAudio: true, suppressLocalAudioPlayback: false }
        : false,
      systemAudio: wantAudio ? 'include' : 'exclude',
      windowAudio: wantAudio ? 'system' : 'exclude',
      selfBrowserSurface: 'include',
      surfaceSwitching: 'exclude',
      monitorTypeSurfaces: 'include',
    });
    let id = this.#nextShare;
    while (this.shares.has(id)) id = (id % 200) + 1;
    this.#nextShare = (id % 200) + 1;
    const share = new LocalShare(this, id, media, {
      resolution: s.resolution, fps: s.fps, quality: s.quality, codec: s.codec,
    });
    this.shares.set(id, share);
    share.on('stop', () => {
      this.shares.delete(id);
      this.#publishPresence();
      this.emit('streams');
    });
    for (const p of this.openPeers) share.addViewer(p);
    share.start();
    this.#publishPresence();
    this.emit('streams');
    this.emit('share-start', share);
    return share;
  }

  stopShare(id) {
    this.shares.get(id)?.stop();
  }

  stopAllShares() {
    for (const s of [...this.shares.values()]) s.stop();
  }

  // ------------------------------------------------------------ microphone

  async toggleMic() {
    if (this.mic) {
      this.mic.setMuted(!this.mic.muted);
      this.emit('mic');
      return;
    }
    const deviceId = settings.get().micDevice;
    const media = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
        ...(deviceId ? { deviceId: { ideal: deviceId } } : {}),
      },
    });
    await audioContext().catch(() => {});
    this.mic = new LocalMic(media);
    this.mic.on('change', () => this.emit('mic'));
    for (const p of this.openPeers) this.mic.addViewer(p);
    this.emit('mic');
  }

  stopMic() {
    this.mic?.stop();
    this.mic = null;
    this.emit('mic');
  }
}
