// A stream in its own window. The picture itself belongs to the main window;
// this page only shows it, so it can be any size and sit on any monitor.
import { host } from './host.js';
import { icon } from './ui/icons.js';

const key = new URLSearchParams(location.search).get('k');
const entry = window.opener && window.opener.__popouts ? window.opener.__popouts.get(key) : null;
const root = document.getElementById('popout');
const video = document.getElementById('video');
const btn = (id, name) => {
  const b = document.getElementById(id);
  b.replaceChildren(icon(name));
  return b;
};
const fill = btn('btnFill', 'fill');
const pin = btn('btnPin', 'pin');
const full = btn('btnFull', 'fullscreen');
const close = btn('btnClose', 'x');

if (entry) {
  document.title = entry.title + ' - Sightline';
  document.getElementById('title').textContent = entry.title;
  video.srcObject = entry.media;
  video.play().catch(() => {});
} else {
  root.append(Object.assign(document.createElement('div'), { className: 'ended', textContent: 'This stream has ended.' }));
}

fill.onclick = () => fill.classList.toggle('on', root.classList.toggle('cover'));
pin.onclick = () => host.send('win.topmost');
full.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen().catch(() => {}));
close.onclick = () => window.close();
video.ondblclick = () => full.onclick();
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.fullscreenElement) window.close();
  if (e.key === 'F11' || (e.key === 'Enter' && e.altKey) || e.key.toLowerCase() === 'f') { e.preventDefault(); full.onclick(); }
  if (e.key.toLowerCase() === 't') pin.onclick();
});
host.on((m) => {
  if (m.evt === 'win') pin.classList.toggle('on', !!m.topmost);
});
document.addEventListener('fullscreenchange', () => {
  full.replaceChildren(icon(document.fullscreenElement ? 'fullscreenExit' : 'fullscreen'));
});

// Show the bar briefly whenever the pointer moves.
let timer = 0;
root.addEventListener('pointermove', () => {
  root.classList.add('ui-on');
  clearTimeout(timer);
  timer = setTimeout(() => root.classList.remove('ui-on'), 1800);
});
window.addEventListener('pagehide', () => { try { entry?.closed(); } catch {} });
