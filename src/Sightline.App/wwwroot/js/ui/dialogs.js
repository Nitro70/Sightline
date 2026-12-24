// Settings, the "how to add someone" guide and the per-share quality panel.
import { h, fmtBitrate } from '../util.js';
import { icon } from './icons.js';
import { settings } from '../store.js';
import { host } from '../host.js';
import { FAMILY_NAMES } from '../codecs.js';

const RESOLUTIONS = [['source', 'Same as the source'], ['2160', '4K (2160p)'], ['1440', '1440p'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']];
const RATES = [['max', 'As high as the source'], ['120', '120 fps'], ['60', '60 fps'], ['30', '30 fps'], ['15', '15 fps']];
const QUALITIES = [['low', 'Light (half the data)'], ['auto', 'Balanced'], ['high', 'High'], ['max', 'Highest']];
const CODECS = [['auto', 'Automatic'], ['av1', 'AV1'], ['h264', 'H.264'], ['hevc', 'HEVC (experimental)'], ['vp9', 'VP9'], ['vp8', 'VP8']];

function select(options, value, onchange) {
  return h('select', { onchange: (e) => onchange(e.target.value) },
    options.map(([v, label]) => h('option', { value: v, selected: String(value) === v }, label)));
}

function toggle(value, onchange) {
  return h('label.switch', h('input', { type: 'checkbox', checked: value, onchange: (e) => onchange(e.target.checked) }), h('span'));
}

function row(title, detail, control) {
  return h('div.row-set', h('div.txt', h('div.t', title), detail ? h('div.d', detail) : null), control);
}

/** Opens a modal; returns a function that closes it. */
export function modal({ title, content, footer, wide }) {
  const close = () => {
    scrim.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  };
  const box = h('div.modal', { style: wide ? { width: 'min(640px, 100%)' } : null },
    h('header', h('h3', title), h('button.icon-btn', { onclick: close, 'aria-label': 'Close' }, icon('x'))),
    h('div.content', content),
    footer ? h('footer', footer(close)) : null);
  const scrim = h('div.scrim', { onpointerdown: (e) => { if (e.target === scrim) close(); } }, box);
  document.getElementById('modals').append(scrim);
  document.addEventListener('keydown', onKey, true);
  return close;
}

export function openSettings({ tunnel, session }) {
  const s = settings.get();
  const state = tunnel.state;
  const micSelect = h('select', { onchange: (e) => settings.set({ micDevice: e.target.value }) }, h('option', { value: '' }, 'System default'));
  navigator.mediaDevices.enumerateDevices().then((devices) => {
    for (const d of devices.filter((x) => x.kind === 'audioinput' && x.deviceId && x.deviceId !== 'default' && x.deviceId !== 'communications')) {
      micSelect.append(h('option', { value: d.deviceId, selected: d.deviceId === s.micDevice }, d.label || 'Microphone'));
    }
  }).catch(() => {});

  const trusted = h('div.trusted');
  const drawTrusted = () => {
    const entries = Object.entries(settings.get().trusted);
    trusted.replaceChildren(...(entries.length
      ? entries.map(([id, label]) => h('div.item', h('span', label), h('button.pill-btn', {
        onclick: () => {
          const next = { ...settings.get().trusted };
          delete next[id];
          settings.set({ trusted: next });
          drawTrusted();
        },
      }, 'Remove')))
      : [h('p', { style: { margin: 0, color: 'var(--text-3)' } }, 'Nobody yet. Tick "Always accept" when someone calls to add them.')]));
  };
  drawTrusted();

  const content = [
    h('h4', 'You'),
    row('Display name', 'What other people see when you connect.',
      h('input', { type: 'text', value: s.name, placeholder: session.displayName, maxLength: 40, oninput: (e) => settings.set({ name: e.target.value }) })),

    h('h4', 'Sharing'),
    row('Resolution', 'The picture is never made larger than the source.', select(RESOLUTIONS, s.resolution, (v) => settings.set({ resolution: v }))),
    row('Frame rate', 'Matched to the monitor being shared.', select(RATES, s.fps, (v) => settings.set({ fps: v }))),
    row('Quality', 'How much data to spend on the picture.', select(QUALITIES, s.quality, (v) => settings.set({ quality: v }))),
    row('Video format', 'Automatic uses the best one both ends can handle.', select(CODECS, s.codec, (v) => settings.set({ codec: v }))),
    row('Share with sound', 'A whole screen sends the PC\'s sound, a window only the sound of its own app.', toggle(s.shareAudio, (v) => settings.set({ shareAudio: v }))),

    h('h4', 'Calls'),
    row('Microphone', null, micSelect),
    row('Sounds', 'Play a sound for calls, messages and people joining.', toggle(s.sounds, (v) => settings.set({ sounds: v }))),
    h('div.row-set', h('div.txt', h('div.t', 'Always accept from'), h('div.d', 'Calls from these devices connect without asking.'))),
    trusted,

    h('h4', 'Tailscale'),
    h('div.kv',
      h('span', 'This device'), h('b', state.node || 'Not connected'),
      h('span', 'Address'), h('b', (state.self && state.self.ip) || 'None'),
      h('span', 'Tailnet'), h('b', state.tailnet || 'None'),
      h('span', 'Signed in as'), h('b', (state.self && (state.self.login || state.self.user)) || 'Nobody')),
    h('div', { style: { marginTop: '12px' } },
      h('button.btn.sm', {
        onclick: () => confirmBox({
          title: 'Sign out of Tailscale?',
          text: 'This PC leaves your tailnet and everyone you are connected to is disconnected. Sightline asks you to sign in again afterwards.',
          action: 'Sign out',
          run: () => {
            closeSettings();
            session.stopAllShares();
            session.leave();
            tunnel.logout();
          },
        }),
      }, 'Sign out of Tailscale')),

    h('h4', 'About'),
    h('p', `Sightline ${host.info.version}. Screens travel straight between the two PCs over your own tailnet, encrypted by WireGuard. Nothing passes through a Sightline server, because there is none.`),
    h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
      h('button.btn.sm', { onclick: () => host.send('openUrl', { url: 'https://github.com/Nitro70/Sightline' }) }, icon('popout'), 'Project page'),
      h('button.btn.sm', { onclick: openLicences }, 'Open-source licences')),
  ];
  const closeSettings = modal({ title: 'Settings', content });
  return closeSettings;
}

/** The licences of everything built into the app. */
export async function openLicences() {
  const pre = h('pre', { style: { whiteSpace: 'pre-wrap', font: '11.5px/1.5 "Cascadia Mono", Consolas, monospace', color: 'var(--text-2)', userSelect: 'text', margin: 0 } }, 'Loading');
  modal({ title: 'Open-source licences', content: pre, wide: true });
  try {
    pre.textContent = await (await fetch('licenses.txt')).text();
  } catch {
    pre.textContent = 'The licence texts are in THIRD-PARTY-NOTICES.md on the project page.';
  }
}

/** Asks before doing something that cannot be undone with a click. */
export function confirmBox({ title, text, action, run }) {
  return modal({
    title,
    content: [h('p', { style: { marginBottom: 0 } }, text)],
    footer: (close) => [
      h('button.btn.sm.ghost', { onclick: close }, 'Cancel'),
      h('button.btn.sm.danger', { onclick: () => { close(); run(); } }, action),
    ],
  });
}

export function openInvite({ tunnel }) {
  const state = tunnel.state;
  const node = state.node || 'sightline-<your pc>';
  return modal({
    title: 'Add someone',
    content: [
      h('p', 'Sightline connects people through Tailscale, a free private network. Anyone on the same tailnet who has Sightline open appears in your People list by themselves.'),
      h('h4', 'A friend with their own Tailscale account'),
      h('ol',
        h('li', 'They download Sightline and sign in with their own Tailscale account.'),
        h('li', 'Open the Tailscale admin console, go to ', h('b', 'Machines'), ', find ', h('code', node), ', open its menu and choose ', h('b', 'Share'), '.'),
        h('li', 'Send them the link. Once they accept it, the two of you see each other here.')),
      h('h4', 'Someone joining your tailnet'),
      h('ol',
        h('li', 'In the Tailscale admin console, go to ', h('b', 'Users'), ' and invite them.'),
        h('li', 'They download Sightline and sign in with that account.')),
      h('h4', 'Your own other PC'),
      h('p', 'Open Sightline there and sign in with the same Tailscale account. That is all.'),
      h('p', { style: { color: 'var(--text-3)', fontSize: '12px' } }, 'Each PC running Sightline shows up in Tailscale as its own device named sightline-<pc name>. It works whether or not the normal Tailscale app is installed.'),
    ],
    footer: (close) => [
      h('button.btn.sm.ghost', { onclick: close }, 'Close'),
      h('button.btn.sm.primary', { onclick: () => host.send('openUrl', { url: 'https://login.tailscale.com/admin/machines' }) }, icon('popout'), 'Open the admin console'),
    ],
  });
}

let openPopover = null;

/** The quality panel for one of our own shares, anchored to the button that opened it. */
export function shareOptions(share, anchor, onHide) {
  openPopover?.();
  const detected = h('div.detected');
  const soundRow = h('div'), hideRow = h('div');
  const draw = () => {
    const sounding = share.sound.state === 'on' || share.sound.state === 'starting';
    soundRow.replaceChildren(row('Sound', share.sound.text, toggle(sounding, (v) => {
      settings.set({ shareAudio: v });
      share.setSound(v);
    })));
    hideRow.replaceChildren(share.canHide
      ? row('Hide the real window', 'It keeps streaming. Watch it here.', toggle(share.hidden, (v) => onHide(share, v))) : '');
    const src = share.source, c = share.cfg;
    detected.replaceChildren(
      h('div', 'Source: ', h('b', src.width ? `${src.width}×${src.height}` : 'measuring'), src.width ? `, up to ${src.maxFps} fps` : ''),
      h('div', 'Sending: ', h('b', c ? `${c.width}×${c.height} at ${c.fps} fps` : 'starting'),
        c ? `, ${FAMILY_NAMES[c.family]} (${c.hardware ? 'hardware' : 'software'})` : ''),
      h('div', 'Right now: ', h('b', `${Math.round(share.stats.fps)} fps, ${fmtBitrate(share.stats.bitrate)}`),
        share.stats.viewers ? `, ${share.stats.viewers} watching` : ', nobody watching'));
  };
  draw();
  const offStats = share.on('stats', draw);
  const offChange = share.on('change', draw);
  const set = (patch) => {
    share.setOptions(patch);
    settings.set(patch); // the next share starts the same way
  };
  const el = h('div.popover',
    h('h4', 'Share quality'),
    detected,
    row('Resolution', null, select(RESOLUTIONS, share.opts.resolution, (v) => set({ resolution: v }))),
    row('Frame rate', null, select(RATES, share.opts.fps, (v) => set({ fps: v }))),
    row('Quality', null, select(QUALITIES, share.opts.quality, (v) => set({ quality: v }))),
    row('Format', null, select(CODECS, share.opts.codec, (v) => set({ codec: v }))),
    soundRow, hideRow);
  document.getElementById('modals').append(el);
  const a = anchor.getBoundingClientRect();
  const w = 318, hgt = el.offsetHeight;
  el.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, a.right - w)) + 'px';
  el.style.top = Math.max(8, Math.min(window.innerHeight - hgt - 8, a.bottom + 8)) + 'px';
  const close = () => {
    offStats();
    offChange();
    el.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', onKey, true);
    if (openPopover === close) openPopover = null;
  };
  const outside = (e) => { if (!el.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  setTimeout(() => {
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
  });
  share.on('stop', close);
  openPopover = close;
  return close;
}
