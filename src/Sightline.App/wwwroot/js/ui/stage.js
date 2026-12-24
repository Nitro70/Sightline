// The stage: one tile per stream, arranged as a grid, with one in focus, or
// freely placed. Each tile can also leave the window entirely (pop out).
import { h, clamp, fmtBitrate, initials, avatarStyle, timestampName, blobToBase64 } from '../util.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { settings } from '../store.js';
import { host } from '../host.js';
import { chime } from '../audio.js';
import { FAMILY_NAMES } from '../codecs.js';

const GRIPS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
const popouts = (window.__popouts ??= new Map());

class Tile {
  zoom = 1;
  panX = 0;
  panY = 0;
  cover = false;
  popout = null;
  #recorder = null;
  #recordName = '';
  #recordQueue = Promise.resolve();
  #offs = [];
  #uiTimer = 0;

  constructor(stage, stream) {
    this.stage = stage;
    this.stream = stream;
    this.key = stream.key;
    this.video = h('video', { autoplay: true, muted: true, playsInline: true, disablePictureInPicture: true });
    this.video.srcObject = stream.media;
    this.labelEl = h('div.label');
    this.toolsEl = h('div.tools');
    this.statsEl = h('div.stats.hidden');
    this.badgesEl = h('div.badges');
    this.noteEl = h('div.cover-note.hidden');
    this.zoomEl = h('div.zoom-chip.hidden');
    this.el = h('div.tile', { tabIndex: 0 },
      this.video, h('div.veil'), this.labelEl, this.toolsEl, this.statsEl, this.badgesEl, this.noteEl, this.zoomEl,
      GRIPS.map((g) => h('div', { className: 'grip ' + g, 'data-grip': g })));
    this.el.dataset.key = this.key;

    this.#offs.push(stream.on('change', () => this.render()));
    this.#offs.push(stream.on('stats', () => this.renderStats()));
    this.el.addEventListener('dblclick', (e) => {
      if (e.target.closest('.tools, .zoom-chip, .cover-note button')) return;
      this.toggleFullscreen();
    });
    this.el.addEventListener('wheel', (e) => this.#onWheel(e), { passive: false });
    this.el.addEventListener('pointerdown', (e) => this.#onPointerDown(e));
    this.el.addEventListener('pointermove', () => this.#pokeUi());
    this.video.addEventListener('resize', () => this.stage.layout());
    this.render();
  }

  get aspect() {
    const v = this.video;
    if (v.videoWidth && v.videoHeight) return v.videoWidth / v.videoHeight;
    const s = this.stream.local ? this.stream.source : this.stream.size;
    return s && s.width && s.height ? s.width / s.height : 16 / 9;
  }

  #pokeUi() {
    this.el.classList.add('show-ui');
    clearTimeout(this.#uiTimer);
    this.#uiTimer = setTimeout(() => this.el.classList.remove('show-ui'), 2200);
  }

  // ------------------------------------------------------------ drawing

  #tool(name, tip, run, cls = '') {
    return h('button', { className: cls, 'data-tip': tip, onclick: (e) => { e.stopPropagation(); run(e); } }, icon(name));
  }

  render() {
    const s = this.stream;
    this.el.classList.toggle('cover', this.cover);

    this.labelEl.replaceChildren(...[
      h('div.avatar.sm', { style: { background: avatarStyle(s.owner) } }, s.local ? icon('monitor') : initials(s.owner)),
      h('span', s.owner),
      h('span.src', s.label),
      s.local ? h('span.live', 'LIVE') : null,
    ].filter(Boolean));
    if (s.local) this.labelEl.querySelector('.avatar svg').style.cssText = 'width:12px;height:12px';

    const tools = [];
    if (s.local) {
      tools.push(this.#tool('sliders', 'Quality', (e) => this.stage.onShareOptions?.(s, e.currentTarget)));
      if (s.canHide) {
        tools.push(this.#tool(s.hidden ? 'eye' : 'eyeOff',
          s.hidden ? 'Bring the real window back  (Ctrl+Shift+H)' : 'Hide the real window, watch it here  (Ctrl+Shift+H)',
          () => this.stage.onHide?.(s, !s.hidden), s.hidden ? 'on' : ''));
      }
      const sounding = s.sound.state === 'on' || s.sound.state === 'starting';
      tools.push(this.#tool(sounding ? 'music' : 'musicOff', `${sounding ? 'Stop sending sound' : 'Send sound'}  (${s.sound.text})`,
        () => s.setSound(!sounding), sounding ? 'on' : ''));
      tools.push(this.#tool('popout', 'Pop out', () => this.togglePopout(), 'opt'));
      tools.push(this.#tool('fullscreen', 'Full screen', () => this.toggleFullscreen(), 'opt'));
      tools.push(this.#tool('x', 'Stop sharing', () => s.stop(), 'stop'));
    } else {
      if (s.hasAudio) {
        const range = h('input', {
          type: 'range', min: 0, max: 1.5, step: 0.01, value: s.volume,
          oninput: (e) => { s.setVolume(Number(e.target.value)); if (s.muted) s.setMuted(false); },
          onclick: (e) => e.stopPropagation(),
          onpointerdown: (e) => e.stopPropagation(),
        });
        tools.push(h('div.vol', this.#tool(s.muted ? 'volumeOff' : 'volume', s.muted ? 'Unmute' : 'Mute', () => s.setMuted(!s.muted)), range));
      }
      tools.push(this.#tool('fill', this.cover ? 'Fit whole picture' : 'Fill the tile', () => { this.cover = !this.cover; this.render(); }, 'opt' + (this.cover ? ' on' : '')));
      tools.push(this.#tool('camera', 'Save a screenshot', () => this.screenshot(), 'opt'));
      tools.push(this.#tool('record', this.#recorder ? 'Stop recording' : 'Record', () => this.toggleRecording(), 'opt rec' + (this.#recorder ? ' on' : '')));
      tools.push(this.#tool(s.viewing ? 'eyeOff' : 'eye', s.viewing ? 'Stop watching' : 'Watch', () => s.setViewing(!s.viewing), 'opt'));
      tools.push(this.#tool('popout', 'Pop out', () => this.togglePopout()));
      tools.push(this.#tool('fullscreen', 'Full screen', () => this.toggleFullscreen()));
    }
    this.toolsEl.replaceChildren(...tools);
    for (const b of this.toolsEl.querySelectorAll('[data-tip]')) b.classList.add('tip-down', 'tip-left');

    // What covers the picture when there is nothing to show.
    let note = null;
    if (this.popout) {
      note = [icon('popout'), h('div', 'Showing in its own window'), h('button.pill-btn', { onclick: () => this.togglePopout() }, 'Bring back')];
    } else if (s.error) {
      note = [icon('alert'), h('div', s.error)];
    } else if (!s.local && !s.viewing) {
      note = [icon('eyeOff'), h('div', 'Paused'), h('div.hint', { style: { fontSize: '12px', color: 'var(--text-3)' } }, 'Nothing is being sent to you for this stream.'),
        h('button.pill-btn.primary', { onclick: () => s.setViewing(true) }, 'Watch')];
    } else if ((s.local && !s.source.width) || (!s.local && !s.size.width)) {
      note = [h('div.spinner'), h('div', s.local ? 'Starting capture' : 'Waiting for the picture')];
    }
    this.noteEl.classList.toggle('hidden', !note);
    this.noteEl.replaceChildren(note ? h('div.inner', note) : '');

    this.#renderBadges();
    this.renderStats();
  }

  renderStats() {
    const s = this.stream, st = s.stats;
    const show = settings.get().stats && !this.popout;
    this.statsEl.classList.toggle('hidden', !show);
    if (s.local) {
      const badge = this.badgesEl.querySelector('.badge.viewers');
      if (!!badge !== !!st.viewers || (badge && badge.textContent !== String(st.viewers))) this.#renderBadges();
    }
    if (!show) return;
    const c = s.cfg;
    let lines;
    if (s.local) {
      lines = [
        `source  ${s.source.width}×${s.source.height}  ${Math.round(st.captureFps)} fps`,
        c ? `sending ${c.width}×${c.height}  ${Math.round(st.fps)}/${c.fps} fps` : 'sending nothing yet',
        c ? `${FAMILY_NAMES[c.family]} ${c.hardware ? 'hardware' : 'software'}  ${fmtBitrate(st.bitrate)}` : '',
        `sound   ${s.sound.state === 'on' ? s.sound.name : s.sound.state}`,
        `${st.viewers} watching${st.rtt ? `  ${Math.round(st.rtt)} ms` : ''}${st.dropped + (st.paced || 0) ? `  ${st.dropped + (st.paced || 0)} held back` : ''}`,
      ];
    } else {
      lines = [
        `${s.size.width}×${s.size.height}  ${Math.round(st.fps)} fps`,
        c ? `${FAMILY_NAMES[c.family] || c.codec} ${fmtBitrate(st.bitrate)}` : '',
        `delay ${Math.round(st.latency)} ms${st.dropped ? `  ${st.dropped} skipped` : ''}`,
      ];
    }
    this.statsEl.textContent = lines.filter(Boolean).join('\n');
  }

  #renderBadges() {
    const s = this.stream;
    const badges = [];
    if (this.#recorder) badges.push(h('span.badge.rec', 'REC'));
    if (s.local) {
      if (s.recorders.size) badges.push(h('span.badge.rec', 'Being recorded'));
      if (s.hidden) badges.push(h('span.badge.away', icon('eyeOff'), 'Window hidden'));
      if (s.stats.viewers) badges.push(h('span.badge.viewers', icon('eye'), String(s.stats.viewers)));
    }
    this.badgesEl.replaceChildren(...badges);
  }

  // ------------------------------------------------------------ zoom and pan

  #applyZoom() {
    const r = this.el.getBoundingClientRect();
    const maxX = r.width * (this.zoom - 1), maxY = r.height * (this.zoom - 1);
    this.panX = clamp(this.panX, -maxX, 0);
    this.panY = clamp(this.panY, -maxY, 0);
    this.video.style.transform = this.zoom > 1 ? `translate(${this.panX}px, ${this.panY}px) scale(${this.zoom})` : '';
    this.zoomEl.classList.toggle('hidden', this.zoom <= 1);
    if (this.zoom > 1) {
      this.zoomEl.replaceChildren(`${Math.round(this.zoom * 100)}%`,
        h('button', { 'data-tip': 'Reset zoom', onclick: (e) => { e.stopPropagation(); this.resetZoom(); } }, icon('x')));
    }
  }

  resetZoom() {
    this.zoom = 1;
    this.panX = this.panY = 0;
    this.#applyZoom();
  }

  #onWheel(e) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const r = this.el.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const next = clamp(this.zoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), 1, 10);
    // Keep the point under the pointer where it is.
    this.panX = x - ((x - this.panX) / this.zoom) * next;
    this.panY = y - ((y - this.panY) / this.zoom) * next;
    this.zoom = next;
    this.#applyZoom();
  }

  #onPointerDown(e) {
    if (e.button !== 0 || e.target.closest('.tools, .zoom-chip, button, input')) return;
    this.stage.select(this.key);
    const grip = e.target.dataset.grip;
    if (this.zoom > 1 && !grip) {
      const sx = e.clientX, sy = e.clientY, px = this.panX, py = this.panY;
      this.#drag(e, (ev) => {
        this.panX = px + ev.clientX - sx;
        this.panY = py + ev.clientY - sy;
        this.#applyZoom();
      });
      return;
    }
    if (this.stage.mode === 'free' && !document.fullscreenElement) this.stage.beginFreeDrag(this, e, grip);
  }

  #drag(e, move, end) {
    const el = this.el;
    el.setPointerCapture(e.pointerId);
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      end?.();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  drag(e, move, end) { this.#drag(e, move, end); }

  // ------------------------------------------------------------ actions

  toggleFullscreen() {
    if (document.fullscreenElement === this.el) document.exitFullscreen();
    else this.el.requestFullscreen().catch(() => {});
  }

  togglePopout() {
    if (this.popout) {
      try { this.popout.close(); } catch {}
      this.#popoutClosed();
      return;
    }
    const a = this.aspect;
    const width = 880, height = Math.round(width / a);
    popouts.set(this.key, {
      media: this.stream.media,
      title: `${this.stream.owner}: ${this.stream.label}`,
      closed: () => this.#popoutClosed(),
    });
    const win = window.open('popout.html?k=' + encodeURIComponent(this.key), 'sightline-' + this.key.replace(/\W/g, '_'), `popup,width=${width},height=${height}`);
    if (!win) {
      popouts.delete(this.key);
      toast({ title: 'Could not open a window', kind: 'error' });
      return;
    }
    this.popout = win;
    this.render();
    this.stage.layout();
  }

  #popoutClosed() {
    if (!this.popout) return;
    this.popout = null;
    popouts.delete(this.key);
    this.video.play().catch(() => {});
    this.render();
    this.stage.layout();
  }

  async screenshot() {
    const v = this.video;
    if (!v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    try {
      const { path } = await host.call('saveFile', { kind: 'screenshot', name: `Sightline ${timestampName()}.png`, data: await blobToBase64(blob) });
      chime('shot');
      toast({ title: 'Screenshot saved', text: path, kind: 'ok', actions: [{ label: 'Show in folder', run: () => host.send('reveal', { path }) }] });
      return path;
    } catch (e) {
      toast({ title: 'Could not save the screenshot', text: e.message, kind: 'error' });
    }
  }

  toggleRecording() {
    if (this.#recorder) {
      this.#recorder.stop();
      return;
    }
    const s = this.stream;
    const type = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    if (!type) {
      toast({ title: 'Recording is not available on this PC', kind: 'error' });
      return;
    }
    const px = (s.size.width || 1920) * (s.size.height || 1080);
    const rec = new MediaRecorder(s.recordingStream(), { mimeType: type, videoBitsPerSecond: clamp(px * 4, 3e6, 30e6) });
    const name = `Sightline ${s.owner.replace(/[^\w -]/g, '')} ${timestampName()}.webm`;
    let first = true, path = '';
    rec.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const append = !first;
      first = false;
      this.#recordQueue = this.#recordQueue
        .then(async () => { path = (await host.call('saveFile', { kind: 'recording', name, data: await blobToBase64(e.data), append })).path; })
        .catch((err) => console.warn('recording write:', err.message));
    };
    rec.onstop = () => {
      this.#recorder = null;
      s.peer.send({ t: 'recording', id: s.id, on: false });
      this.render();
      this.#recordQueue.then(() => {
        if (path) toast({ title: 'Recording saved', text: path, kind: 'ok', timeout: 8000, actions: [{ label: 'Show in folder', run: () => host.send('reveal', { path }) }] });
      });
    };
    rec.start(2000);
    this.#recorder = rec;
    this.#recordName = name;
    s.peer.send({ t: 'recording', id: s.id, on: true });
    this.render();
  }

  destroy() {
    for (const off of this.#offs) off();
    if (this.#recorder) try { this.#recorder.stop(); } catch {}
    if (this.popout) {
      try { this.popout.close(); } catch {}
      popouts.delete(this.key);
    }
    if (document.fullscreenElement === this.el) document.exitFullscreen().catch(() => {});
    this.video.srcObject = null;
    this.el.remove();
  }
}

export class Stage {
  tiles = new Map();
  mode = 'grid';
  focusKey = null;
  selectedKey = null;
  onShareOptions = null;
  onHide = null;
  #z = 1;
  #focusMain = h('div.focus-main');
  #strip = h('div.strip');

  constructor(el, session) {
    this.el = el;
    this.session = session;
    this.tilesEl = el.querySelector('.tiles');
    this.mode = settings.get().layout;
    new ResizeObserver(() => this.layout()).observe(el);
    session.on('streams', () => this.sync());
    session.on('stream-open', (s) => {
      // Someone started sharing: bring it into focus if we are in that layout and only watching ourselves.
      const current = this.tiles.get(this.focusKey);
      if (!current || current.stream.local) this.focusKey = s.key;
    });
    settings.on((s, patch) => {
      if ('stats' in patch) for (const t of this.tiles.values()) t.renderStats();
    });
    document.addEventListener('fullscreenchange', () => this.layout());
    this.sync();
  }

  get count() { return this.tiles.size; }

  sync() {
    const streams = this.session.streams;
    const keys = new Set(streams.map((s) => s.key));
    for (const [key, tile] of this.tiles) {
      if (!keys.has(key) || tile.stream.closed || tile.stream.stopped) {
        tile.destroy();
        this.tiles.delete(key);
      }
    }
    for (const s of streams) {
      if (!this.tiles.has(s.key)) this.tiles.set(s.key, new Tile(this, s));
    }
    if (!this.tiles.has(this.focusKey)) {
      const remote = [...this.tiles.values()].find((t) => !t.stream.local);
      this.focusKey = (remote || this.tiles.values().next().value || {}).key || null;
    }
    this.el.classList.toggle('has-tiles', this.tiles.size > 0);
    this.layout();
  }

  setMode(mode) {
    if (mode === 'free' && this.mode !== 'free') this.#captureRects();
    this.mode = mode;
    settings.set({ layout: mode });
    this.layout();
  }

  select(key) {
    this.selectedKey = key;
    const t = this.tiles.get(key);
    if (t && this.mode === 'free') {
      t.el.dataset.z = String(++this.#z);
      t.el.style.zIndex = t.el.dataset.z;
    }
    for (const x of this.tiles.values()) {
      x.el.classList.toggle('selected', this.mode === 'free' && this.tiles.size > 1 && x.key === key);
    }
  }

  focus(key) {
    if (!this.tiles.has(key)) return;
    this.focusKey = key;
    this.layout();
  }

  /** Brings the nth stream forward: focuses it, or raises it in the free layout. */
  focusIndex(i) {
    const t = [...this.tiles.values()][i];
    if (!t) return;
    if (this.mode === 'grid') this.setMode('focus');
    this.focus(t.key);
    this.select(t.key);
  }

  #visible() {
    return [...this.tiles.values()];
  }

  layout() {
    const box = this.tilesEl;
    const tiles = this.#visible();
    // With a single stream there is nothing to put beside it: it simply fills the stage.
    const mode = this.mode === 'focus' && tiles.length < 2 ? 'grid' : this.mode;
    box.className = 'tiles ' + mode;
    const cs = getComputedStyle(box);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
    const W = box.clientWidth, H = box.clientHeight;
    for (const t of tiles) {
      t.el.style.cssText = '';
      t.el.onclick = null;
    }
    if (!tiles.length) {
      box.replaceChildren();
      return;
    }
    if (mode === 'focus') {
      const main = this.tiles.get(this.focusKey) || tiles[0];
      const others = tiles.filter((t) => t !== main);
      box.classList.toggle('portrait', H > W * 1.05);
      for (const t of others) t.el.onclick = (e) => { if (!e.target.closest('.tools')) this.focus(t.key); };
      this.#place(this.#focusMain, [main.el]);
      this.#place(this.#strip, others.map((t) => t.el));
      this.#place(box, [this.#focusMain, this.#strip]);
    } else if (mode === 'free') {
      this.#place(box, tiles.map((t) => t.el));
      const rects = settings.get().freeRects;
      tiles.forEach((t, i) => {
        const r = rects[t.key] || this.#defaultRect(t, i);
        Object.assign(t.el.style, {
          left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.h * 100 + '%',
          zIndex: t.el.dataset.z || String(i + 1),
        });
      });
    } else {
      // Grid: pick the column count that shows the pictures largest.
      this.#place(box, tiles.map((t) => t.el));
      const gap = parseFloat(cs.rowGap) || 0, n = tiles.length;
      let best = { cols: 1, area: -1 };
      for (let cols = 1; cols <= n; cols++) {
        const rows = Math.ceil(n / cols);
        const cw = (W - padX - gap * (cols - 1)) / cols, ch = (H - padY - gap * (rows - 1)) / rows;
        if (cw <= 0 || ch <= 0) continue;
        let area = 0;
        for (const t of tiles) {
          const a = t.aspect;
          const w = Math.min(cw, ch * a);
          area += w * (w / a);
        }
        if (area > best.area) best = { cols, rows, area };
      }
      box.style.gridTemplateColumns = `repeat(${best.cols}, minmax(0, 1fr))`;
      box.style.gridTemplateRows = `repeat(${best.rows || 1}, minmax(0, 1fr))`;
      box.style.alignContent = 'stretch';
      box.style.justifyContent = 'stretch';
      // Each tile takes the shape of its picture inside its cell, so there are no black bars.
      const rows = best.rows || 1;
      const cw = (W - padX - gap * (best.cols - 1)) / best.cols, ch = (H - padY - gap * (rows - 1)) / rows;
      for (const t of tiles) this.#hug(t, cw, ch);
    }
    if (mode === 'focus') {
      const r = this.#focusMain.getBoundingClientRect();
      this.#hug(this.tiles.get(this.focusKey) || tiles[0], r.width, r.height);
    }
    if (mode !== 'grid') {
      box.style.gridTemplateColumns = '';
      box.style.gridTemplateRows = '';
      box.style.alignContent = '';
      box.style.justifyContent = '';
    }
    for (const t of tiles) {
      const r = t.el.getBoundingClientRect();
      t.el.classList.toggle('tiny', r.width < 300 || r.height < 170);
      t.el.classList.toggle('selected', mode === 'free' && tiles.length > 1 && t.key === this.selectedKey);
      if (t.video.paused && t.video.srcObject) t.video.play().catch(() => {});
    }
  }

  /** Sizes a tile to its picture's shape, as large as fits in the space given, centred. */
  #hug(tile, maxW, maxH) {
    if (maxW <= 0 || maxH <= 0 || tile.popout || document.fullscreenElement === tile.el) return;
    const a = tile.aspect;
    const w = Math.min(maxW, maxH * a);
    Object.assign(tile.el.style, {
      width: Math.floor(w) + 'px', height: Math.floor(w / a) + 'px',
      justifySelf: 'center', alignSelf: 'center', margin: 'auto', flex: 'none',
    });
  }

  /** Sets a container's children, in order, leaving it alone when it is already right
   *  (moving a playing video in the page makes it stutter). */
  #place(box, want) {
    const have = [...box.children];
    if (have.length === want.length && have.every((el, i) => el === want[i])) return;
    box.replaceChildren(...want);
  }

  #defaultRect(tile, i) {
    const W = this.tilesEl.clientWidth || 1, H = this.tilesEl.clientHeight || 1;
    const a = tile.aspect;
    let w = 0.56, hh = (w * W) / a / H;
    if (hh > 0.7) { hh = 0.7; w = (hh * H * a) / W; }
    const step = 0.05 * i;
    return { x: clamp(0.04 + step, 0, 1 - w), y: clamp(0.05 + step, 0, 1 - hh), w, h: hh };
  }

  /** Remembers where the tiles are now, so switching to the free layout starts from the same picture. */
  #captureRects() {
    const W = this.tilesEl.clientWidth, H = this.tilesEl.clientHeight;
    if (!W || !H) return;
    const base = this.tilesEl.getBoundingClientRect();
    const rects = { ...settings.get().freeRects };
    for (const t of this.tiles.values()) {
      if (rects[t.key] || !t.el.isConnected) continue;
      const r = t.el.getBoundingClientRect();
      if (r.width < 20) continue;
      rects[t.key] = { x: (r.left - base.left) / W, y: (r.top - base.top) / H, w: r.width / W, h: r.height / H };
    }
    settings.set({ freeRects: rects });
  }

  /** Moves or resizes a tile in the free layout. */
  beginFreeDrag(tile, e, grip) {
    const W = this.tilesEl.clientWidth, H = this.tilesEl.clientHeight;
    const rects = settings.get().freeRects;
    const start = { ...(rects[tile.key] || this.#defaultRect(tile, 0)) };
    const sx = e.clientX, sy = e.clientY;
    const aspect = tile.aspect;
    const minW = 120 / W, minH = 68 / H;
    let rect = start, moved = false;
    tile.el.classList.add('dragging');
    tile.drag(e, (ev) => {
      const dx = (ev.clientX - sx) / W, dy = (ev.clientY - sy) / H;
      if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 3) return;
      moved = true;
      let { x, y, w, h: hh } = start;
      if (!grip) {
        // Keep a corner of the tile on the stage so it can always be grabbed again.
        x = clamp(x + dx, -w + 0.06, 0.94);
        y = clamp(y + dy, 0, 0.94);
      } else {
        if (grip.includes('e')) w = Math.max(minW, w + dx);
        if (grip.includes('s')) hh = Math.max(minH, hh + dy);
        if (grip.includes('w')) { const nw = Math.max(minW, w - dx); x += w - nw; w = nw; }
        if (grip.includes('n')) { const nh = Math.max(minH, hh - dy); y += hh - nh; hh = nh; }
        if (grip.length === 2 && !ev.shiftKey) {
          // Corners keep the picture's shape; hold Shift to stretch freely.
          const byWidth = (w * W) / aspect / H;
          if (grip.includes('n')) y += hh - byWidth;
          hh = byWidth;
        }
      }
      rect = { x, y, w, h: hh };
      Object.assign(tile.el.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: hh * 100 + '%' });
      const r = tile.el.getBoundingClientRect();
      tile.el.classList.toggle('tiny', r.width < 300 || r.height < 170);
    }, () => {
      tile.el.classList.remove('dragging');
      if (moved) settings.set({ freeRects: { ...settings.get().freeRects, [tile.key]: rect } });
    });
  }

  /** Lays the free tiles out afresh. */
  resetFree() {
    settings.set({ freeRects: {} });
    this.layout();
  }
}
