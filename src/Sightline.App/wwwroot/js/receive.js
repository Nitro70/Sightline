// Receiving: one stream from someone else, decoded and turned into something
// a <video> element can show.
import { Emitter, wallNow } from './util.js';
import { packAck } from './protocol.js';
import { decoderConfig, FAMILY_NAMES } from './codecs.js';
import { AudioReceiver } from './audio.js';

export class RemoteStream extends Emitter {
  local = false;
  closed = false;
  viewing = true;
  error = '';
  cfg = null;
  size = { width: 0, height: 0 };
  stats = { fps: 0, bitrate: 0, latency: 0, dropped: 0 };
  volume = 1;
  muted = false;
  micMuted = false;
  hasAudio = false;
  /** Shown in a <video>; stays the same object for the life of the stream. */
  media = null;

  #decoder = null;
  #writer = null;
  #track = null;
  #canvas = null;
  #waitingKey = true;
  #askedKeyAt = 0;
  #pending = new Map();
  #writes = 0;
  #audio = null;
  #timer = 0;
  #win = { start: performance.now(), frames: 0, bytes: 0, dropped: 0, latency: 0, samples: 0 };

  constructor(peer, desc) {
    super();
    this.peer = peer;
    this.id = desc.id;
    this.kind = desc.kind || 'screen';
    this.label = String(desc.label || 'Screen').slice(0, 80);
    this.surface = desc.surface || 'monitor';
    this.key = peer.key + ':' + desc.id;
    this.micMuted = !!desc.muted;
    if (this.kind === 'screen') {
      this.#makeSink();
      this.#timer = setInterval(() => this.#tick(), 1000);
      if (desc.codec) this.configure(desc);
    }
    if (desc.audio) this.setAudioFormat(desc.audio);
  }

  get owner() { return this.peer.name; }
  get level() { return this.#audio ? this.#audio.level : 0; }

  #makeSink() {
    if ('MediaStreamTrackGenerator' in window) {
      this.#track = new MediaStreamTrackGenerator({ kind: 'video' });
      this.#writer = this.#track.writable.getWriter();
      this.media = new MediaStream([this.#track]);
    } else {
      // Older engines: paint onto a canvas and show that instead.
      this.#canvas = document.createElement('canvas');
      this.media = this.#canvas.captureStream();
    }
  }

  /** Called when the sender tells us (again) what it is sending. */
  configure(desc) {
    if (this.closed || !desc.codec) return;
    this.cfg = {
      codec: desc.codec, family: desc.family, hardware: !!desc.hardware,
      width: desc.width, height: desc.height, fps: desc.fps,
    };
    this.#resetDecoder();
    this.emit('change');
  }

  #resetDecoder() {
    try { this.#decoder?.close(); } catch {}
    this.#decoder = null;
    this.#waitingKey = true;
    for (const p of this.#pending.values()) this.#ack(p.seq, p.sent);
    this.#pending.clear();
    if (!this.cfg || !this.viewing) return;
    const d = new VideoDecoder({
      output: (frame) => this.#onFrame(frame),
      error: (e) => {
        if (this.#decoder !== d) return;
        console.warn('video decode:', e.message);
        this.#decoder = null;
        // Start again from the next key frame.
        setTimeout(() => { if (!this.closed && !this.#decoder) { this.#resetDecoder(); this.#askKey(true); } }, 200);
      },
    });
    try {
      d.configure(decoderConfig(this.cfg.codec));
      this.#decoder = d;
      this.error = '';
    } catch (e) {
      this.error = `This PC cannot play ${FAMILY_NAMES[this.cfg.family] || this.cfg.codec}.`;
      console.warn('decoder configure:', e.message);
    }
  }

  #ack(seq, sent) {
    this.peer.sendBinary(packAck(this.id, seq, sent));
  }

  #askKey(force) {
    const now = performance.now();
    if (!force && now - this.#askedKeyAt < 700) return;
    this.#askedKeyAt = now;
    this.peer.send({ t: 'keyreq', id: this.id });
  }

  onVideo(pkt) {
    if (this.closed) return;
    const d = this.#decoder;
    if (!this.viewing || !d || d.state !== 'configured') {
      this.#ack(pkt.seq, pkt.sent);
      return;
    }
    if (pkt.key) this.#waitingKey = false;
    if (this.#waitingKey || d.decodeQueueSize > 40) {
      this.#waitingKey = true;
      this.#win.dropped++;
      this.#ack(pkt.seq, pkt.sent);
      this.#askKey(false);
      return;
    }
    this.#win.bytes += pkt.data.byteLength;
    this.#pending.set(pkt.ts, { seq: pkt.seq, sent: pkt.sent });
    if (this.#pending.size > 400) {
      const first = this.#pending.keys().next().value;
      const p = this.#pending.get(first);
      this.#pending.delete(first);
      this.#ack(p.seq, p.sent);
    }
    try {
      d.decode(new EncodedVideoChunk({ type: pkt.key ? 'key' : 'delta', timestamp: pkt.ts, data: pkt.data }));
    } catch (e) {
      console.warn('decode:', e.message);
      this.#waitingKey = true;
      this.#askKey(false);
    }
  }

  #onFrame(frame) {
    const p = this.#pending.get(frame.timestamp);
    if (p) {
      this.#pending.delete(frame.timestamp);
      this.#ack(p.seq, p.sent);
      // Capture on their clock, shown on ours: the ping exchange tells us how the two differ.
      const latency = wallNow() + this.peer.offset - p.sent;
      if (latency > -50 && latency < 20000) {
        this.#win.latency += Math.max(0, latency);
        this.#win.samples++;
      }
    }
    this.#win.frames++;
    const w = frame.displayWidth, h = frame.displayHeight;
    if (w !== this.size.width || h !== this.size.height) {
      this.size = { width: w, height: h };
      this.emit('change');
    }
    if (this.closed) { frame.close(); return; }
    if (this.#writer) {
      if (this.#writes > 3) { // the picture is not being consumed (hidden window); keep only the newest
        this.#win.dropped++;
        frame.close();
        return;
      }
      this.#writes++;
      const done = () => { this.#writes--; try { frame.close(); } catch {} };
      this.#writer.write(frame).then(done, done);
    } else if (this.#canvas) {
      if (this.#canvas.width !== w || this.#canvas.height !== h) { this.#canvas.width = w; this.#canvas.height = h; }
      this.#canvas.getContext('2d').drawImage(frame, 0, 0);
      frame.close();
    } else {
      frame.close();
    }
  }

  onAudio(pkt) {
    if (this.closed || !this.#audio || (this.kind === 'screen' && !this.viewing)) return;
    this.#audio.push(pkt);
  }

  setAudioFormat(format) {
    if (this.closed) return;
    this.hasAudio = !format.off;
    if (format.off) {
      this.emit('change');
      return;
    }
    this.#audio ??= new AudioReceiver();
    this.#audio.setVolume(this.volume);
    this.#audio.setMuted(this.muted);
    this.#audio.configure(format).catch((e) => console.warn('audio:', e.message));
    this.emit('change');
  }

  setVolume(v) {
    this.volume = v;
    this.#audio?.setVolume(v);
  }

  setMuted(on) {
    this.muted = on;
    this.#audio?.setMuted(on);
    this.emit('change');
  }

  /** Stop or resume receiving this stream; the sender stops sending it to us meanwhile. */
  setViewing(on) {
    if (this.viewing === on || this.closed) return;
    this.viewing = on;
    this.peer.send({ t: 'viewing', id: this.id, on });
    this.#resetDecoder();
    this.emit('change');
  }

  /** Tracks for recording: the picture plus this stream's sound if it has any. */
  recordingStream() {
    const tracks = [...this.media.getVideoTracks()];
    const a = this.#audio?.tapTrack();
    if (a) tracks.push(a);
    return new MediaStream(tracks);
  }

  #tick() {
    const now = performance.now();
    const w = this.#win;
    const dt = Math.max(0.2, (now - w.start) / 1000);
    this.stats = {
      fps: w.frames / dt,
      bitrate: (w.bytes * 8) / dt,
      latency: w.samples ? w.latency / w.samples : this.stats.latency,
      dropped: w.dropped,
    };
    this.#win = { start: now, frames: 0, bytes: 0, dropped: 0, latency: 0, samples: 0 };
    this.emit('stats');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.#timer);
    try { this.#decoder?.close(); } catch {}
    try { this.#writer?.close(); } catch {}
    try { this.#track?.stop(); } catch {}
    this.#audio?.close();
    this.emit('close');
  }
}
