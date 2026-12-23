// Small helpers shared by every module.

/** Builds a DOM element: h('div.card', { onclick }, child, 'text'). */
export function h(spec, attrs, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(3)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

/** A wall clock in milliseconds that two machines can compare after a ping. */
export const wallNow = () => performance.timeOrigin + performance.now();

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function fmtBitrate(bps) {
  if (!bps || bps < 1000) return '0 kbps';
  return bps >= 1e6 ? (bps / 1e6).toFixed(bps >= 1e7 ? 0 : 1) + ' Mbps' : Math.round(bps / 1000) + ' kbps';
}

export function initials(name) {
  const parts = String(name || '?').trim().split(/[\s._-]+/).filter(Boolean);
  const s = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] || '?').slice(0, 2);
  return s.toUpperCase();
}

const AVATAR_COLOURS = [
  ['#8b7bff', '#35c8f4'], ['#ff7eb3', '#ff9f5a'], ['#3dd68c', '#35c8f4'], ['#ffb84d', '#ff6b6b'],
  ['#a78bfa', '#f472b6'], ['#38bdf8', '#6366f1'], ['#34d399', '#a3e635'], ['#fb7185', '#c084fc'],
];

/** A stable gradient per person, so the same name always gets the same colours. */
export function avatarStyle(seed) {
  let hash = 0;
  for (const ch of String(seed || '')) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const [a, b] = AVATAR_COLOURS[hash % AVATAR_COLOURS.length];
  return `linear-gradient(135deg, ${a}, ${b})`;
}

export function titleCase(s) {
  return String(s || '').replace(/(^|[\s-])([a-z])/g, (m, p, c) => p + c.toUpperCase());
}

export function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/** A tiny event emitter mixin. */
export class Emitter {
  #handlers = new Map();
  on(type, fn) {
    if (!this.#handlers.has(type)) this.#handlers.set(type, new Set());
    this.#handlers.get(type).add(fn);
    return () => this.#handlers.get(type)?.delete(fn);
  }
  emit(type, ...args) {
    for (const fn of [...(this.#handlers.get(type) || [])]) {
      try { fn(...args); } catch (e) { console.error(e); }
    }
  }
}
