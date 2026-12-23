// Small notices in the top right corner.
import { h } from '../util.js';
import { icon } from './icons.js';

let rootEl = null;
const root = () => (rootEl ??= document.getElementById('toasts'));

/**
 * Shows a notice. Returns a function that removes it.
 * { title, text, kind: 'info' | 'ok' | 'error', actions: [{ label, primary, run }], timeout }
 */
export function toast({ title, text, kind = 'info', actions = [], timeout = 4500, className = '' }) {
  const el = h('div.toast', { className: `toast ${kind} ${className}` },
    h('div.ico', icon(kind === 'error' ? 'alert' : kind === 'ok' ? 'check' : 'info')),
    h('div.txt',
      h('div.t', title),
      text ? h('div.d', text) : null,
      actions.length
        ? h('div.actions', actions.map((a) => h('button', {
          className: 'pill-btn' + (a.primary ? ' primary' : ''),
          onclick: () => { a.run?.(); close(); },
        }, a.label)))
        : null));
  let timer = 0;
  function close() {
    clearTimeout(timer);
    if (!el.isConnected) return;
    el.classList.add('out');
    setTimeout(() => el.remove(), 200);
  }
  root().append(el);
  if (timeout) timer = setTimeout(close, timeout);
  return close;
}

/** Adds an arbitrary element to the notice stack (the incoming call card). */
export function toastElement(el) {
  root().prepend(el);
  return () => {
    if (!el.isConnected) return;
    el.classList.add('out');
    setTimeout(() => el.remove(), 200);
  };
}
