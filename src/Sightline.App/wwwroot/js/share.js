// Sending: one shared screen or window, encoded once and sent to everyone
// connected, together with the sound that belongs to it, plus the microphone.
import { Emitter, wallNow, clamp } from './util.js';
import { KIND, FLAG_KEY, MIC_STREAM, packMedia } from './protocol.js';
import { pickEncoder, preferenceOrder, targetBitrate, fitSize, FAMILY_NAMES } from './codecs.js';
import { AudioSender } from './audio.js';
import { SoundCapture, SOUND_FORMAT } from './sound.js';
import { host } from './host.js';

const SIZE_SETTLE_MS = 350; // a window being dragged changes size every frame; wait for it to stop
const KEY_GAP_MS = 400; // never send key frames closer together than this

/** The refresh rate of the monitor a capture most likely comes from. */
function sourceRefresh(width, height, surface) {
  const displays = host.info.displays || [];
  if (!displays.length) return 60;
  if (surface === 'monitor') {
    const match = displays.find((d) => d.width === width && d.height === height);
    if (match) return match.hz;
  }
  return Math.max(...displays.map((d) => d.hz));
}

export class LocalShare extends Emitter {
  kind = 'screen';
  local = true;
  stopped = false;
  error = '';
  /** What the source really delivers. */
  source = { width: 0, height: 0, fps: 0, maxFps: 60 };
  /** What is being sent right now. */
  cfg = null;
  stats = { captureFps: 0, fps: 0, bitrate: 0, dropped: 0, rtt: 0, viewers: 0, target: 0 };
  /** The sound sent along: state is off, starting, on, none (nothing to send, see text) or failed. */
  sound = { state: 'off', text: 'Sound is off', name: '' };
  /** The shared window can be put out of sight while it keeps streaming. */
  canHide = false;
  hidden = false;
  recorders = new Set();

  #session;
  #offHost = null;
  #reader = null;
  #encoder = null;
  #audio = null;
  #capture = null;
  #viewers = new Map();
  #seq = 0;
  #frameTimes = new Map();
  #last = null; // newest captured frame, kept so a still screen can be re-sent to a newcomer
  #lastAt = 0;
  #lastTs = -1;
  #lastKeyAt = 0;
  #forceKey = true;
  #needPlan = true;
  #planning = false;
  #planGen = 0;
  #sizeChangedAt = 0;
  #sizeDirty = false;
  #failed = new Set();
  #timers = [];
  // rate control
  #target = 0;
  #netScale = 1;
  #rcScale = 1;
  #lastCutAt = 0;
  #configuredBitrate = 0;
  #reconfiguredAt = 0;
  #win = { start: performance.now(), captured: 0, encoded: 0, bytes: 0, dropNet: 0, dropEnc: 0, wanted: 0, paced: 0 };
  #budget = 0; // bytes that may still be sent right now
  #budgetAt = performance.now();
  #encodedFps = 0;
  #fpsPeak = 0; // highest recent encode rate; steadier than the instant rate
  #minGapUs = 0;

  constructor(session, id, media, opts) {
    super();
    this.#session = session;
    this.id = id;
    this.media = media;
    this.video = media.getVideoTracks()[0];
    this.opts = { ...opts };
    const s = this.video.getSettings ? this.video.getSettings() : {};
    this.surface = s.displaySurface || 'monitor';
    this.label = this.surface === 'window' ? 'Window' : this.surface === 'browser' ? 'Tab' : 'Screen';
    this.key = 'local:' + id;
    this.video.addEventListener('ended', () => this.stop());
  }

  get owner() { return 'You'; }
  get hasAudio() { return this.sound.state === 'on'; }
  /** The capture's window handle or screen, from the engine's name for it: "window:<handle>:0" or "screen:<id>:0". */
  get #origin() {
    const m = /^(window|screen):(-?\d+)/.exec(this.video.label || '');
    return m && { screen: m[1] === 'screen', id: Number(m[2]) };
  }

  start() {
    const processor = new MediaStreamTrackProcessor({ track: this.video, maxBufferSize: 2 });
    this.#reader = processor.readable.getReader();
    this.#pump();
    this.#timers.push(setInterval(() => this.#tick(), 1000));
    this.#timers.push(setInterval(() => this.#stillCheck(), 150));
    if (this.opts.sound) this.setSound(true);
    this.#offHost = host.on((m) => {
      if (m.evt !== 'window.shown' || !this.hidden || m.hwnd !== this.#origin?.id) return;
      this.hidden = false;
      this.emit('change');
    });
    this.#resolveLabel();
  }

  // ------------------------------------------------------------ hiding the shared window

  /** Puts the shared window out of sight, or brings it back. It streams on either way. */
  async setHidden(on) {
    if (!this.canHide || this.hidden === on || this.stopped) return;
    const hwnd = this.#origin.id;
    if (on) await host.call('window.hide', { hwnd });
    else await host.call('window.show', { hwnd, activate: true });
    if (this.stopped) { // it ended meanwhile
      host.send('window.show', { hwnd });
      return;
    }
    this.hidden = on;
    this.emit('change');
  }

  // ------------------------------------------------------------ sound

  /**
   * Turns this share's sound on or off. A screen brings the whole PC's sound
   * (without Sightline's own), a window only the program it belongs to.
   */
  async setSound(on) {
    this.opts.sound = on;
    if (on === (this.sound.state === 'on' || this.sound.state === 'starting')) return;
    this.#stopSound();
    if (!on) { this.#setSoundState('off', 'Sound is off'); return; }

    const t = this.#origin;
    const system = t ? t.screen : this.surface === 'monitor';
    if (!t && !system) { this.#setSoundState('none', 'There is no sound to send for this'); return; }
    this.#setSoundState('starting', 'Starting sound');
    const audio = new AudioSender(null, { stream: this.id, bitrate: 160000, send: (buf) => this.#sendAudio(buf) });
    let name = '';
    const capture = new SoundCapture({
      onData: (data) => audio.encode(data),
      onState: (error) => {
        if (this.#capture !== capture) return;
        if (error) {
          console.warn('sound capture:', error);
          this.#stopSound();
          this.#setSoundState('failed', 'Windows could not record the sound');
        } else {
          this.#setSoundState('on', system ? 'Everything playing on this PC' : `Only ${name}`, name);
        }
      },
    });
    this.#capture = capture;
    this.#audio = audio;
    try {
      const r = await capture.start(system ? { system: true } : { hwnd: t.id });
      if (this.#capture !== capture) return;
      name = r.name;
      if (r.sound) return;
      this.#stopSound();
      this.#setSoundState('none', {
        self: 'Sightline sends no sound for its own window, it would echo',
        shell: 'File Explorer has no sound of its own',
      }[r.reason] || 'The app behind this window was not found');
    } catch (e) {
      if (this.#capture !== capture) return;
      console.warn('sound capture:', e.message);
      this.#stopSound();
      this.#setSoundState('failed', 'Windows could not record the sound');
    }
  }

  #stopSound() {
    this.#capture?.stop();
    this.#audio?.stop();
    this.#capture = this.#audio = null;
  }

  #setSoundState(state, text, name = '') {
    const had = this.hasAudio;
    this.sound = { state, text, name };
    if (had !== this.hasAudio) this.#broadcast(this.#describeSound());
    this.emit('change');
  }

  #describeSound() {
    return { t: 'stream-audio', id: this.id, ...(this.hasAudio ? SOUND_FORMAT : { off: true }) };
  }

  /** Tests only, see SoundCapture.gain. */
  set soundGain(v) { if (this.#capture) this.#capture.gain = v; }

  async #resolveLabel() {
    const t = this.#origin;
    if (!t) return;
    let label = this.label;
    if (t.screen) {
      const displays = host.info.displays || [];
      const d = displays.length > 1 && displays.find((x) => x.width === this.source.width && x.height === this.source.height);
      if (d) label = d.name;
    } else {
      try {
        const info = await host.call('window.info', { hwnd: t.id });
        if (info.canHide && !this.canHide && !this.stopped) {
          this.canHide = true;
          this.emit('change');
        }
        const title = String(info.title || '').trim();
        if (title) label = title.length > 48 ? title.slice(0, 47) + '…' : title;
      } catch {}
    }
    if (label === this.label || this.stopped) return;
    this.label = label;
    this.#broadcast({ t: 'stream-label', id: this.id, label });
    this.emit('change');
  }

  // ------------------------------------------------------------ viewers

  addViewer(peer) {
    this.#viewers.set(peer.key, {
      peer, viewing: true, needKey: true, rtt: 0, rttMin: Infinity,
      unacked: new Map(), // frame number -> when it was sent, for frames not yet shown on the far side
      lastAckAt: performance.now(), stuckAt: 0,
    });
    this.#forceKey = true;
    this.#needPlan = true; // the newcomer may not decode the current codec
    peer.send(this.describe());
    if (this.hasAudio) peer.send(this.#describeSound());
  }

  removeViewer(peer) {
    this.#viewers.delete(peer.key);
    this.recorders.delete(peer.key);
    this.#needPlan = true;
  }

  setViewing(peer, on) {
    const v = this.#viewers.get(peer.key);
    if (!v || v.viewing === on) return;
    v.viewing = on;
    v.unacked.clear();
    if (on) {
      v.needKey = true;
      v.lastAckAt = performance.now();
      this.#forceKey = true;
    }
  }

  requestKey(peer) {
    const v = this.#viewers.get(peer.key);
    if (!v) return;
    v.needKey = true;
    this.#forceKey = true;
  }

  onAck(peer, seq, sent) {
    const v = this.#viewers.get(peer.key);
    if (!v) return;
    for (const k of v.unacked.keys()) {
      if (k > seq) break;
      v.unacked.delete(k);
    }
    v.lastAckAt = performance.now();
    const rtt = wallNow() - sent;
    if (rtt >= 0 && rtt < 30000) {
      v.rtt = v.rtt ? v.rtt * 0.8 + rtt * 0.2 : rtt;
      // The quickest recent round trip is what the path can do when nothing is queued.
      v.rttMin = Math.min(v.rttMin * 1.01 + 0.2, rtt);
    }
  }

  setRecording(peer, on) {
    if (on) this.recorders.add(peer.key);
    else this.recorders.delete(peer.key);
    this.emit('change');
  }

  describe() {
    const c = this.cfg;
    return {
      t: 'stream-open', id: this.id, kind: 'screen', label: this.label, surface: this.surface,
      codec: c ? c.codec : null, family: c ? c.family : null, hardware: c ? c.hardware : false,
      width: c ? c.width : 0, height: c ? c.height : 0, fps: c ? c.fps : 0,
    };
  }

  #broadcast(obj) {
    for (const v of this.#viewers.values()) v.peer.send(obj);
  }

  #sendAudio(buf) {
    for (const v of this.#viewers.values()) {
      if (v.viewing && v.peer.open && v.peer.bufferedAmount < 1_500_000) v.peer.sendBinary(buf);
    }
  }

  /**
   * True while a viewer cannot take another frame without falling behind.
   *
   * The far side confirms each frame once it has decoded it, so the age of the
   * oldest unconfirmed frame is how far behind that viewer is right now. Frames
   * are held back while that exceeds what the path needs when idle plus a
   * small allowance, which keeps the delay bounded on any link: a slow one
   * simply gets fewer frames.
   */
  #congested(v) {
    const now = performance.now();
    const first = v.unacked.values().next();
    const behind = first.done ? 0 : now - first.value;
    const allowance = clamp((Number.isFinite(v.rttMin) ? v.rttMin : 100) * 1.5 + 200, 200, 2500);
    const maxBuffered = Math.max(48_000, (this.#configuredBitrate / 8) * 0.15);
    const busy = behind > allowance || v.peer.bufferedAmount > maxBuffered || v.unacked.size > 150;
    if (!busy) {
      v.stuckAt = 0;
      return false;
    }
    // Nothing queued here and not one confirmation for a long while: the far
    // side lost track (its decoder was reset, say). Start over with a key frame.
    if (!v.stuckAt) v.stuckAt = now;
    else if (now - v.stuckAt > 6000 && now - v.lastAckAt > 6000 && v.peer.bufferedAmount === 0) {
      v.unacked.clear();
      v.needKey = true;
      v.stuckAt = 0;
      v.lastAckAt = now;
      return false;
    }
    return true;
  }

  // ------------------------------------------------------------ options

  setOptions(patch) {
    Object.assign(this.opts, patch);
    this.#needPlan = true;
    this.#failed.clear();
    this.#netScale = 1;
    this.#rcScale = 1;
    this.emit('change');
  }

  #targetFps() {
    const max = this.source.maxFps || 60;
    const want = this.opts.fps === 'max' ? max : Math.min(Number(this.opts.fps) || max, max);
    return clamp(Math.round(want), 1, 240);
  }

  /** Works out what to send (size, rate, codec, bitrate) and builds the encoder for it. */
  async #plan() {
    this.#planning = true;
    this.#needPlan = false; // anything that asks again while this runs gets its own pass
    const gen = ++this.#planGen;
    try {
      const srcW = this.source.width, srcH = this.source.height;
      const size = fitSize(srcW, srcH, this.opts.resolution);
      const fps = this.#targetFps();
      const allowed = this.#session.commonDecode();
      const order = preferenceOrder(this.opts.codec);
      const pick = await pickEncoder({
        order, chosen: this.opts.codec !== 'auto' ? this.opts.codec : null,
        width: size.width, height: size.height, fps, bitrate: 4e6, allowed, skip: this.#failed,
      });
      if (gen !== this.#planGen || this.stopped) return;
      if (!pick) {
        this.error = 'This PC has no video encoder that everyone connected can play.';
        this.cfg = null;
        this.emit('change');
        return;
      }
      this.error = '';
      if (srcW !== this.source.width || srcH !== this.source.height) {
        this.#needPlan = true; // it changed again meanwhile
        return;
      }
      this.#sizeDirty = false;
      const same = this.cfg && this.cfg.codec === pick.config.codec && this.cfg.width === size.width
        && this.cfg.height === size.height && this.cfg.fps === fps && this.cfg.hardware === pick.hardware
        && this.cfg.quality === this.opts.quality && this.#encoder && this.#encoder.state === 'configured';
      if (same) return;

      this.#target = targetBitrate(pick.family, size.width, size.height, fps, this.opts.quality);
      this.cfg = {
        codec: pick.config.codec, family: pick.family, hardware: pick.hardware,
        width: size.width, height: size.height, fps, declaredFps: pick.declaredFps, quality: this.opts.quality,
        base: pick.config,
      };
      this.#minGapUs = (1e6 / fps) * 0.72;
      try { this.video.applyConstraints({ frameRate: { ideal: fps } }).catch(() => {}); } catch {}
      this.#buildEncoder();
      for (const v of this.#viewers.values()) v.needKey = true;
      this.#forceKey = true;
      this.#broadcast({ ...this.describe(), t: 'stream-config' });
      this.emit('change');
    } finally {
      this.#planning = false;
    }
  }

  #bitrateToConfigure() {
    const c = this.cfg;
    const wanted = this.#target * this.#netScale;
    // A hardware encoder told a lower frame rate than it is fed spends its
    // budget per frame, so it would overshoot by the same factor.
    let rateFix = 1;
    if (c.declaredFps < c.fps) rateFix = c.declaredFps / clamp(this.#fpsPeak || c.fps, c.declaredFps, c.fps);
    return Math.round(clamp(wanted * rateFix * this.#rcScale, 150e3, 120e6));
  }

  #buildEncoder() {
    try { this.#encoder?.close(); } catch {}
    const c = this.cfg;
    const tag = c.family + (c.hardware ? '/hw' : '/sw');
    const enc = new VideoEncoder({
      output: (chunk) => this.#onChunk(chunk),
      error: (e) => {
        if (this.#encoder !== enc) return;
        console.warn(`encoder ${tag} failed: ${e.message}`);
        this.#failed.add(tag);
        this.#encoder = null;
        this.#needPlan = true;
      },
    });
    this.#configuredBitrate = this.#bitrateToConfigure();
    enc.configure({ ...c.base, framerate: c.declaredFps, bitrate: this.#configuredBitrate });
    this.#encoder = enc;
    this.#reconfiguredAt = performance.now();
    this.#frameTimes.clear();
  }

  #retune() {
    const enc = this.#encoder, c = this.cfg;
    if (!enc || !c || enc.state !== 'configured') return;
    const now = performance.now();
    const next = this.#bitrateToConfigure();
    if (now - this.#reconfiguredAt < 2000 || Math.abs(next - this.#configuredBitrate) / this.#configuredBitrate < 0.2) return;
    try {
      enc.configure({ ...c.base, framerate: c.declaredFps, bitrate: next });
      this.#configuredBitrate = next;
      this.#reconfiguredAt = now;
    } catch (e) {
      console.warn('bitrate change failed:', e.message);
    }
  }

  // ------------------------------------------------------------ frames

  async #pump() {
    const reader = this.#reader;
    for (;;) {
      let r;
      try { r = await reader.read(); } catch { break; }
      if (r.done) break;
      const frame = r.value;
      try {
        this.#onFrame(frame);
      } catch (e) {
        console.error('frame:', e);
      } finally {
        frame.close();
      }
    }
    if (!this.stopped) this.stop();
  }

  #onFrame(frame) {
    const now = performance.now();
    const w = frame.displayWidth & ~1, h = frame.displayHeight & ~1;
    if (w < 16 || h < 16) return;
    this.#win.captured++;
    if (w !== this.source.width || h !== this.source.height) {
      this.source.width = w;
      this.source.height = h;
      this.source.maxFps = sourceRefresh(w, h, this.surface);
      const granted = this.video.getSettings ? this.video.getSettings().frameRate : 0;
      if (granted > 1) this.source.maxFps = Math.min(Math.max(this.source.maxFps, 30), Math.max(granted, 30));
      this.#sizeChangedAt = now;
      this.#sizeDirty = true;
      this.#needPlan = true;
      this.#resolveLabel();
      this.emit('change');
    }
    try { this.#last?.close(); } catch {}
    this.#last = frame.clone();
    this.#lastAt = now;

    this.#maybePlan(now);
    if (!this.cfg || this.#sizeDirty) return; // the encoder still matches the old picture size
    this.#encode(frame, now, false);
  }

  #maybePlan(now) {
    if (!this.#needPlan || this.#planning || !this.source.width) return;
    if (this.#sizeDirty && this.cfg && now - this.#sizeChangedAt < SIZE_SETTLE_MS) return;
    this.#plan();
  }

  /** Encodes a frame if anyone can take it right now. */
  #encode(frame, now, resend) {
    const enc = this.#encoder;
    if (!enc || enc.state !== 'configured' || !this.cfg) return;
    let anyone = false, ready = false;
    for (const v of this.#viewers.values()) {
      if (!v.viewing || !v.peer.open) continue;
      anyone = true;
      if (!this.#congested(v)) ready = true;
    }
    if (!anyone) return;
    let ts = frame.timestamp;
    if (resend) ts = this.#lastTs + 1;
    else if (ts <= this.#lastTs) return;
    const wantKey = this.#forceKey && now - this.#lastKeyAt > KEY_GAP_MS;
    if (!resend && !wantKey && ts - this.#lastTs < this.#minGapUs) return; // above the chosen frame rate
    // The byte budget: an encoder that cannot get under the target (noise, a
    // wall of tiny text) is slowed down in frames instead, so the target holds.
    const rate = (this.#target * this.#netScale) / 8;
    this.#budget = Math.min(rate * 0.5, this.#budget + (rate * (now - this.#budgetAt)) / 1000);
    this.#budgetAt = now;
    if (this.#budget < 0 && !wantKey) { this.#win.paced++; return; }
    this.#win.wanted++;
    if (!ready) { this.#win.dropNet++; return; }
    if (enc.encodeQueueSize > 3) { this.#win.dropEnc++; return; }

    // Encoders need even sides; trim a stray pixel rather than rescale the whole picture.
    const vr = frame.visibleRect;
    let input = frame, made = null;
    if (resend || (vr && ((vr.width & 1) || (vr.height & 1)))) {
      const init = { timestamp: ts };
      if (vr && ((vr.width & 1) || (vr.height & 1))) {
        init.visibleRect = { x: vr.x, y: vr.y, width: vr.width & ~1, height: vr.height & ~1 };
        init.displayWidth = init.visibleRect.width;
        init.displayHeight = init.visibleRect.height;
      }
      made = new VideoFrame(frame, init);
      input = made;
    }
    try {
      this.#frameTimes.set(ts, wallNow());
      if (this.#frameTimes.size > 300) this.#frameTimes.delete(this.#frameTimes.keys().next().value);
      enc.encode(input, { keyFrame: wantKey });
      this.#lastTs = ts;
      if (wantKey) {
        this.#forceKey = false;
        this.#lastKeyAt = now;
      }
    } finally {
      made?.close();
    }
  }

  /** A screen that is not changing sends no frames; a newcomer still needs a picture. */
  #stillCheck() {
    if (this.stopped || !this.#last) return;
    const now = performance.now();
    this.#maybePlan(now);
    if (!this.#forceKey || now - this.#lastAt < 140 || this.#needPlan || this.#sizeDirty) return;
    try { this.#encode(this.#last, now, true); } catch (e) { console.warn('resend:', e.message); }
  }

  #onChunk(chunk) {
    if (this.stopped) return;
    const seq = this.#seq++;
    const key = chunk.type === 'key';
    const sent = this.#frameTimes.get(chunk.timestamp) ?? wallNow();
    this.#frameTimes.delete(chunk.timestamp);
    this.#win.encoded++;
    this.#win.bytes += chunk.byteLength;
    let buf = null;
    for (const v of this.#viewers.values()) {
      if (!v.viewing || !v.peer.open) continue;
      if (v.needKey && !key) { this.#forceKey = true; continue; }
      if (this.#congested(v)) { v.needKey = true; continue; }
      buf ??= packMedia(KIND.VIDEO, this.id, key ? FLAG_KEY : 0, seq, chunk.timestamp, sent, chunk);
      v.peer.sendBinary(buf);
      v.unacked.set(seq, performance.now());
      v.needKey = false;
    }
    // Spend from the byte budget; a burst may run it into debt, which pauses new frames briefly.
    const rate = (this.#target * this.#netScale) / 8;
    this.#budget = Math.max(this.#budget - chunk.byteLength, -rate * 0.75);
  }

  // ------------------------------------------------------------ once a second

  #tick() {
    if (this.stopped) return;
    const now = performance.now();
    const w = this.#win;
    const dt = Math.max(0.2, (now - w.start) / 1000);
    const measured = (w.bytes * 8) / dt;
    this.#encodedFps = w.encoded / dt;
    this.#fpsPeak = Math.max(this.#encodedFps, this.#fpsPeak * 0.97);
    let rtt = 0, viewers = 0;
    for (const v of this.#viewers.values()) {
      if (!v.peer.open) continue;
      if (v.viewing) viewers++;
      rtt = Math.max(rtt, v.rtt);
    }
    this.source.fps = Math.round(w.captured / dt);
    this.stats = {
      captureFps: w.captured / dt, fps: this.#encodedFps, bitrate: measured,
      dropped: w.dropNet + w.dropEnc, paced: w.paced, rtt, viewers, target: this.#target * this.#netScale,
    };

    if (this.cfg && viewers > 0) {
      // The network: back off quickly when frames had to be held back, recover slowly.
      const dropRatio = w.wanted ? w.dropNet / w.wanted : 0;
      if (dropRatio > 0.2) {
        this.#netScale = Math.max(0.06, this.#netScale * 0.7);
        this.#lastCutAt = now;
      } else if (dropRatio < 0.03 && this.#netScale < 1 && now - this.#lastCutAt > 4000) {
        // Slowly at first, faster once the link has stayed clear for a while.
        this.#netScale = Math.min(1, this.#netScale * (now - this.#lastCutAt > 10000 ? 1.25 : 1.1));
      }
      // The encoder: correct it when it spends clearly more than it was asked to.
      const wanted = this.#target * this.#netScale;
      if (measured > wanted * 1.3) this.#rcScale = Math.max(0.15, this.#rcScale * clamp(wanted / measured, 0.6, 1));
      else if (this.#rcScale < 1 && measured < wanted * 0.6) this.#rcScale = Math.min(1, this.#rcScale * 1.1);
      this.#retune();
    }
    this.#win = { start: now, captured: 0, encoded: 0, bytes: 0, dropNet: 0, dropEnc: 0, wanted: 0, paced: 0 };
    this.emit('stats');
  }

  /** One line describing what is being sent, for the share details panel. */
  summary() {
    const c = this.cfg;
    if (!c) return this.error || 'Starting';
    return `${c.width}×${c.height} at ${c.fps} fps, ${FAMILY_NAMES[c.family]} (${c.hardware ? 'hardware' : 'software'})`;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.#timers) clearInterval(t);
    try { this.#reader?.cancel(); } catch {}
    try { this.#encoder?.close(); } catch {}
    try { this.#last?.close(); } catch {}
    this.#last = null;
    this.#stopSound();
    if (this.canHide) host.send('window.show', { hwnd: this.#origin.id });
    this.#offHost?.();
    for (const t of this.media.getTracks()) t.stop();
    this.#broadcast({ t: 'stream-close', id: this.id });
    this.#viewers.clear();
    this.emit('stop');
  }
}

/** The microphone, sent as an audio-only stream. */
export class LocalMic extends Emitter {
  id = MIC_STREAM;
  muted = false;
  format = null;
  #media;
  #sender;
  #peers = new Map();

  constructor(media) {
    super();
    this.#media = media;
    this.track = media.getAudioTracks()[0];
    this.#sender = new AudioSender(this.track, {
      stream: this.id,
      bitrate: 48000,
      send: (buf) => {
        if (this.muted) return;
        for (const p of this.#peers.values()) {
          if (p.open && p.bufferedAmount < 1_000_000) p.sendBinary(buf);
        }
      },
      onFormat: (format) => {
        this.format = format;
        for (const p of this.#peers.values()) p.send(this.describe());
      },
    });
    this.#sender.start();
  }

  get level() { return this.muted ? 0 : this.#sender.level; }

  describe() {
    return { t: 'stream-open', id: this.id, kind: 'mic', label: 'Microphone', audio: this.format, muted: this.muted };
  }

  addViewer(peer) {
    this.#peers.set(peer.key, peer);
    if (this.format) peer.send(this.describe());
  }

  removeViewer(peer) { this.#peers.delete(peer.key); }

  setMuted(on) {
    this.muted = on;
    this.track.enabled = !on;
    for (const p of this.#peers.values()) p.send({ t: 'mic-state', muted: on });
    this.emit('change');
  }

  stop() {
    this.#sender.stop();
    for (const t of this.#media.getTracks()) t.stop();
    for (const p of this.#peers.values()) p.send({ t: 'stream-close', id: this.id });
    this.#peers.clear();
  }
}
