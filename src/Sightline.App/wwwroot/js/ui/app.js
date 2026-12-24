// The window itself: title bar, the sign-in gate, the dock, notices, shortcuts.
import { h, titleCase, initials, avatarStyle } from '../util.js';
import { icon, hydrateIcons } from './icons.js';
import { toast, toastElement } from './toast.js';
import { Stage } from './stage.js';
import { People } from './people.js';
import { Chat } from './chat.js';
import { openSettings, openInvite, shareOptions, modal } from './dialogs.js';
import { settings } from '../store.js';
import { host } from '../host.js';
import { chime, setDeafened, audioContext } from '../audio.js';

const $ = (sel) => document.querySelector(sel);

export function startApp({ tunnel, session }) {
  const app = $('#app');
  hydrateIcons();

  // ------------------------------------------------------------ window chrome
  $('#winMin').onclick = () => host.send('win.minimize');
  $('#winMax').onclick = () => host.send('win.maximize');
  $('#winClose').onclick = () => host.send('win.close');
  $('#btnPin').onclick = () => host.send('win.topmost');
  $('#btnSettings').onclick = () => openSettings({ tunnel, session });
  host.on((m) => {
    if (m.evt === 'win') {
      app.classList.toggle('maximized', !!m.maximized);
      app.classList.toggle('fullscreen', !!m.fullscreen);
      $('#btnPin').classList.toggle('active', !!m.topmost);
      $('#winMax').replaceChildren(icon(m.maximized ? 'winRestore' : 'winMax', 1.6));
    } else if (m.evt === 'displays') {
      host.info.displays = m.displays;
    }
  });
  host.call('win.state').then((m) => {
    app.classList.toggle('maximized', !!m.maximized);
    $('#btnPin').classList.toggle('active', !!m.topmost);
  }).catch(() => {});

  const setSidebar = (on) => {
    settings.set({ sidebar: on });
    app.classList.toggle('no-sidebar', !on);
    $('#btnSidebar').classList.toggle('active', on);
  };
  setSidebar(settings.get().sidebar);
  $('#btnSidebar').onclick = () => setSidebar(!settings.get().sidebar);

  // Compact view: nothing but the picture, with the controls a mouse move away.
  let compactTimer = 0;
  const setCompact = (on) => {
    app.classList.toggle('compact', on);
    $('#btnCompact').classList.toggle('active', on);
    $('#btnCompact').replaceChildren(icon(on ? 'expand' : 'compact'));
    $('#btnCompact').dataset.tip = on ? 'Leave compact view  (Esc)' : 'Compact view  (Ctrl+Shift+M)';
    stage.layout();
  };
  $('#btnCompact').onclick = () => setCompact(!app.classList.contains('compact'));
  document.addEventListener('pointermove', () => {
    if (!app.classList.contains('compact')) return;
    app.classList.add('ui-on');
    clearTimeout(compactTimer);
    compactTimer = setTimeout(() => app.classList.remove('ui-on'), 2000);
  });

  // ------------------------------------------------------------ panels
  const stage = new Stage($('#stage'), session);
  stage.onShareOptions = (share, anchor) => shareOptions(share, anchor, hideWindow);
  stage.onHide = (share, on) => hideWindow(share, on);
  const people = new People($('#sidebar'), tunnel, session);
  people.onInvite = () => openInvite({ tunnel });
  people.onSettings = () => openSettings({ tunnel, session });
  const chat = new Chat($('#chat'), session);
  const setChat = (on) => {
    app.classList.toggle('with-chat', on);
    if (on) chat.opened();
    renderDock();
  };
  $('#chatClose').onclick = () => setChat(false);
  chat.onUnread = () => renderDock();
  $('#emptyInvite').onclick = () => openInvite({ tunnel });

  // ------------------------------------------------------------ actions
  let sharing = false;
  async function share() {
    if (sharing) return;
    sharing = true;
    try {
      await session.startShare();
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') {
        toast({ title: 'Could not start sharing', text: e.message, kind: 'error' });
      }
    } finally {
      sharing = false;
    }
  }
  $('#emptyShare').onclick = share;

  /** Hides the window being shared, so our own tile is the only place it shows, or brings it back. */
  let toldHide = false;
  async function hideWindow(share, on) {
    try {
      await share.setHidden(on);
      if (on && share.hidden && !toldHide) {
        toldHide = true;
        toast({
          title: 'Window hidden, still streaming', kind: 'ok', timeout: 7000,
          text: 'Watch it here. Click it in the taskbar, or press Ctrl+Shift+H, to get it back.',
        });
      }
    } catch (e) {
      toast({ title: 'Could not hide that window', text: e.message, kind: 'error' });
    }
  }
  function toggleHidden() {
    const shares = [...session.shares.values()].filter((s) => s.canHide);
    const on = shares.some((s) => !s.hidden);
    for (const s of shares) hideWindow(s, on);
  }

  /** The "with sound" switch: what new shares start with, applied to running ones too. */
  function setShareSound(on) {
    settings.set({ shareAudio: on });
    for (const s of session.shares.values()) s.setSound(on);
  }
  $('#emptySound').onchange = (e) => setShareSound(e.target.checked);
  settings.on((s, patch) => { if ('shareAudio' in patch) renderDock(); });

  async function mic() {
    try {
      await session.toggleMic();
    } catch (e) {
      const text = e.name === 'NotFoundError' ? 'No microphone was found.'
        : e.name === 'NotAllowedError' ? 'Windows is blocking microphone access. Check Settings, Privacy, Microphone.'
        : e.message;
      toast({ title: 'Microphone unavailable', text, kind: 'error' });
    }
  }

  let deaf = false;
  const toggleDeaf = async () => {
    deaf = !deaf;
    await audioContext().catch(() => {});
    setDeafened(deaf);
    renderDock();
  };

  const appFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  };

  // ------------------------------------------------------------ dock
  const dock = $('#dock');
  const dockBtn = (name, tip, run, cls = '', label = '') =>
    h('button', { className: 'dock-btn ' + cls, 'data-tip': tip, onclick: run }, icon(name), label ? h('span', label) : null);

  function renderDock() {
    const s = settings.get();
    const shares = session.shares.size;
    const connected = session.openPeers.length;
    const parts = [];
    parts.push(dockBtn(shares ? 'plus' : 'share', shares ? 'Share another screen or window' : 'Share a screen or window  (Ctrl+Shift+S)', share,
      shares ? '' : 'primary wide', shares ? '' : 'Share screen'));
    parts.push(dockBtn(s.shareAudio ? 'music' : 'musicOff',
      `Share with sound: ${s.shareAudio ? 'on' : 'off'}  (Ctrl+Shift+A)`,
      () => setShareSound(!s.shareAudio), 'sound wide' + (s.shareAudio ? ' on' : ''), shares ? '' : s.shareAudio ? 'With sound' : 'No sound'));
    if (shares) {
      parts.push(dockBtn('shareOff', 'Stop sharing', () => session.stopAllShares(), 'live wide', shares > 1 ? `Stop ${shares} shares` : 'Stop sharing'));
    }
    const micOn = session.mic && !session.mic.muted;
    parts.push(dockBtn(micOn ? 'mic' : 'micOff', micOn ? 'Mute microphone  (Ctrl+M)' : 'Turn microphone on  (Ctrl+M)', mic, session.mic ? (micOn ? 'on' : 'muted') : ''));
    parts.push(dockBtn(deaf ? 'volumeOff' : 'volume', deaf ? 'Turn sound back on' : 'Silence everyone', toggleDeaf, (deaf ? 'muted' : '') + ' hide-tiny'));
    parts.push(h('div.sep.hide-narrow'));
    parts.push(h('div.seg.hide-narrow',
      [['grid', 'Side by side  (Ctrl+1)'], ['focus', 'One large  (Ctrl+2)'], ['free', 'Free placement  (Ctrl+3)']].map(([mode, tip]) =>
        h('button', { className: stage.mode === mode ? 'on' : '', 'data-tip': tip, onclick: () => { stage.setMode(mode); renderDock(); } }, icon(mode)))));
    parts.push(h('div.sep'));
    const chatBtn = dockBtn('chat', 'Chat  (Ctrl+J)', () => setChat(!app.classList.contains('with-chat')), app.classList.contains('with-chat') ? 'on' : '');
    if (chat.unread) chatBtn.append(h('span.dot-badge', String(Math.min(99, chat.unread))));
    parts.push(chatBtn);
    parts.push(dockBtn('stats', 'Stream details  (Ctrl+I)', () => { settings.set({ stats: !settings.get().stats }); renderDock(); }, (s.stats ? 'on' : '') + ' hide-tiny'));
    parts.push(dockBtn(document.fullscreenElement ? 'fullscreenExit' : 'fullscreen', 'Full screen  (F11)', appFullscreen, 'hide-tiny'));
    if (connected) {
      parts.push(h('div.sep'));
      parts.push(dockBtn('leave', connected > 1 ? 'Disconnect from everyone' : 'Disconnect', () => session.leave(), 'leave'));
    }
    dock.replaceChildren(...parts);
    renderEmpty();
  }

  function renderEmpty() {
    const has = session.streams.length > 0;
    $('#empty').classList.toggle('hidden', has);
    $('#emptySound').checked = settings.get().shareAudio;
    if (has) return;
    const peers = session.openPeers;
    if (peers.length) {
      const names = peers.map((p) => p.name);
      const who = names.length > 2 ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more` : names.join(' and ');
      $('#emptyTitle').textContent = `Connected to ${who}`;
      $('#emptyText').textContent = 'Nobody is sharing yet. Share your screen, or wait for theirs to appear here.';
    } else {
      $('#emptyTitle').textContent = 'Share your screen';
      $('#emptyText').textContent = 'Pick a screen or a window and everyone you are connected to sees it, straight from your PC to theirs.';
    }
  }

  // The dock steps aside while you watch and comes back when the mouse moves.
  let dockTimer = 0;
  const showDock = () => {
    dock.classList.remove('away');
    clearTimeout(dockTimer);
    dockTimer = setTimeout(() => {
      // Only matters in compact and full screen views, where the dock floats over the picture.
      if (session.streams.length && !dock.matches(':hover') && !document.querySelector('.popover')) dock.classList.add('away');
    }, 2600);
  };
  $('#stage').addEventListener('pointermove', showDock);
  $('#stage').addEventListener('pointerleave', () => { if (session.streams.length) dock.classList.add('away'); });

  session.on('streams', () => { renderDock(); showDock(); });
  session.on('peers', renderDock);
  session.on('mic', renderDock);
  document.addEventListener('fullscreenchange', renderDock);
  renderDock();

  // ------------------------------------------------------------ gate (sign-in and start-up)
  const gate = $('#gate');
  let gateKey = '';
  let wantLogin = false;
  let openedUrl = '';
  let startingSince = performance.now();

  function renderGate() {
    const st = tunnel.state;
    const b = st.backend;
    const chip = $('#netChip'), text = $('#netText');
    if (b === 'Running') {
      chip.className = 'net-chip on';
      text.textContent = st.tailnet ? `${st.node}  ·  ${st.tailnet}` : st.node;
      wantLogin = false;
    } else if (b === 'NeedsLogin' || b === 'NeedsMachineAuth') {
      chip.className = 'net-chip wait';
      text.textContent = b === 'NeedsLogin' ? 'Sign-in needed' : 'Waiting for approval';
    } else if (b === 'Error') {
      chip.className = 'net-chip off';
      text.textContent = 'Network problem';
    } else {
      chip.className = 'net-chip wait';
      text.textContent = 'Starting';
    }
    if (b !== 'Starting' && b !== 'NoState') startingSince = performance.now();
    const slow = performance.now() - startingSince > 20000;

    if (b === 'NeedsLogin' && wantLogin && st.authUrl && openedUrl !== st.authUrl) {
      openedUrl = st.authUrl;
      host.send('openUrl', { url: st.authUrl });
    }
    const key = [b, st.authUrl || '', st.err || '', wantLogin, openedUrl, slow, (st.health || []).join('|')].join('\n');
    if (key === gateKey) return;
    gateKey = key;
    gate.classList.toggle('hidden', b === 'Running');
    if (b === 'Running') return;

    const logo = h('img.logo', { src: 'img/logo.svg', alt: '' });
    let card;
    if (b === 'NeedsLogin') {
      const waiting = wantLogin && openedUrl;
      card = [
        logo,
        h('h1', waiting ? 'Finish signing in' : 'Connect with Tailscale'),
        h('p', waiting
          ? 'A page opened in your browser. Sign in there and approve this device; Sightline carries on by itself.'
          : 'Sightline sends your screen straight to the other PC over Tailscale, a private encrypted network. Sign in once and this PC joins your tailnet.'),
        waiting ? null : h('div.steps',
          h('div', icon('check'), h('span', 'No port forwarding and no server in the middle.')),
          h('div', icon('check'), h('span', `This PC appears in your tailnet as ${st.node || 'its own device'}.`)),
          h('div', icon('check'), h('span', 'Free for personal use. Works with or without the Tailscale app.'))),
        h('button.btn.primary', {
          onclick: () => {
            wantLogin = true;
            if (st.authUrl) {
              openedUrl = st.authUrl;
              host.send('openUrl', { url: st.authUrl });
            } else {
              tunnel.login();
            }
            gateKey = '';
            renderGate();
          },
        }, icon('lock'), waiting ? 'Open the page again' : 'Sign in with Tailscale'),
        waiting && st.authUrl ? h('div.linkbox', h('div.field', h('input', { readOnly: true, value: st.authUrl, onfocus: (e) => e.target.select() }),
          h('button.icon-btn', { 'data-tip': 'Copy link', onclick: () => navigator.clipboard.writeText(st.authUrl) }, icon('copy')))) : null,
        waiting ? h('div.fine', h('span.spinner', { style: { display: 'inline-block', width: '12px', height: '12px', borderWidth: '2px', verticalAlign: '-2px', marginRight: '8px' } }), 'Waiting for the sign-in to finish') : null,
      ];
    } else if (b === 'NeedsMachineAuth') {
      card = [logo, h('h1', 'Waiting for approval'),
        h('p', 'Your tailnet asks an admin to approve new devices. Approve this one in the Tailscale admin console and Sightline carries on by itself.'),
        h('button.btn', { onclick: () => host.send('openUrl', { url: 'https://login.tailscale.com/admin/machines' }) }, icon('popout'), 'Open the admin console')];
    } else if (b === 'Error') {
      card = [logo, h('h1', 'The private network did not start'),
        h('div.err', st.err || 'Unknown problem.'),
        h('p', 'Close Sightline and open it again. If this keeps happening, the log is in the Sightline data folder (tunnel.log).')];
    } else {
      card = [h('div.spinner', { style: { marginBottom: '22px' } }), h('h1', 'Starting up'),
        h('p', slow ? 'Still connecting to Tailscale. This needs the internet; check your connection.' : 'Connecting to your private network.'),
        slow && st.health && st.health.length ? h('div.err', st.health.join('\n')) : null];
    }
    gate.replaceChildren(h('div.card', card));
  }
  tunnel.on('state', renderGate);
  setInterval(renderGate, 5000);
  renderGate();

  // ------------------------------------------------------------ calls and notices
  const callCards = new Map();
  session.on('incoming', (inc) => {
    const name = (inc.hello && inc.hello.name) || titleCase(inc.from.name) || inc.from.ip;
    const trust = h('input', { type: 'checkbox' });
    const el = h('div.toast.call',
      h('div.avatar', { style: { background: avatarStyle(name) } }, initials(name)),
      h('div.txt',
        h('div.t', `${name} wants to connect`),
        h('div.d', [inc.from.host, inc.from.user].filter(Boolean).join('  ·  ') || inc.from.ip),
        h('label.trust', trust, 'Always accept from this device'),
        h('div.actions',
          h('button.pill-btn.primary', { onclick: () => session.accept(inc.id, trust.checked) }, icon('check'), 'Accept'),
          h('button.pill-btn', { onclick: () => session.decline(inc.id) }, 'Decline'))));
    el.dataset.call = inc.id;
    const remove = toastElement(el);
    chime('call');
    const ring = setInterval(() => chime('call'), 3200);
    host.send('win.flash');
    callCards.set(inc.id, () => { clearInterval(ring); remove(); });
  });
  session.on('incoming-end', (m) => {
    callCards.get(m.id)?.();
    callCards.delete(m.id);
    if (m.reason === 'cancelled' || m.reason === 'missed') toast({ title: 'Missed a call', kind: 'info' });
  });

  session.on('peer-open', (p) => {
    chime('join');
    toast({ title: `${p.name} connected`, kind: 'ok', timeout: 3000 });
  });
  session.on('peer-close', (p, reason) => {
    const name = p.name;
    const say = {
      declined: [`${name} declined`, ''],
      missed: [`No answer from ${name}`, ''],
      busy: [`${name} is busy`, ''],
      unreachable: [`Could not reach ${name}`, p.endMessage || 'Check that Sightline is open on that PC.'],
      offline: ['Not connected yet', p.endMessage || ''],
      lost: [`Lost the connection to ${name}`, ''],
      version: ['Versions do not match', p.endMessage || ''],
      left: [`${name} disconnected`, ''],
    }[reason];
    if (reason === 'left' || reason === 'hangup') chime('leave');
    if (say) toast({ title: say[0], text: say[1], kind: reason === 'left' ? 'info' : 'error' });
  });
  session.on('notice', (n) => toast({ title: n.title, text: n.text, kind: n.kind || 'info' }));
  session.on('chat', (m) => { if (!m.me) chime('message'); });
  session.on('share-start', (share) => {
    let told = false;
    share.on('change', () => {
      if (told || !share.cfg || share.sound.state === 'starting') return;
      told = true;
      toast({ title: 'Sharing started', text: `${share.summary()}\nSound: ${share.sound.text}`, kind: 'ok',
        timeout: share.canHide ? 8000 : 5000,
        actions: share.canHide ? [{ label: 'Hide that window', run: () => hideWindow(share, true) }] : [],
      });
    });
  });

  // ------------------------------------------------------------ keyboard
  window.addEventListener('keydown', (e) => {
    const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement;
    const k = e.key.toLowerCase();
    if (e.key === 'F11' || (e.key === 'Enter' && e.altKey)) { e.preventDefault(); appFullscreen(); return; }
    if (e.key === 'Escape' && !typing) {
      if (app.classList.contains('compact') && !document.fullscreenElement && !document.querySelector('.scrim, .popover')) setCompact(false);
      return;
    }
    if (!e.ctrlKey || e.altKey) {
      if (e.altKey && !e.ctrlKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); stage.focusIndex(Number(e.key) - 1); renderDock(); }
      return;
    }
    if (e.shiftKey && k === 's') { e.preventDefault(); share(); }
    else if (e.shiftKey && k === 'h') { e.preventDefault(); toggleHidden(); }
    else if (e.shiftKey && k === 'a') { e.preventDefault(); setShareSound(!settings.get().shareAudio); }
    else if (e.shiftKey && k === 'm') { e.preventDefault(); setCompact(!app.classList.contains('compact')); }
    else if (!e.shiftKey && k === 'm') { e.preventDefault(); mic(); }
    else if (k === 'b') { e.preventDefault(); setSidebar(!settings.get().sidebar); }
    else if (k === 'j') { e.preventDefault(); setChat(!app.classList.contains('with-chat')); }
    else if (k === 'i') { e.preventDefault(); settings.set({ stats: !settings.get().stats }); renderDock(); }
    else if (k === '1' || k === '2' || k === '3') { e.preventDefault(); stage.setMode(['grid', 'focus', 'free'][Number(k) - 1]); renderDock(); }
  });

  // ------------------------------------------------------------ updates
  if (!host.info.flags.dev && !host.info.flags.selftest && host.available) {
    setTimeout(async () => {
      try {
        const r = await fetch('https://api.github.com/repos/Nitro70/Sightline/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
        if (!r.ok) return;
        const rel = await r.json();
        const latest = String(rel.tag_name || '').replace(/^v/, '');
        const newer = (a, b) => {
          const x = a.split('.').map(Number), y = b.split('.').map(Number);
          for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
          return false;
        };
        if (latest && newer(latest, host.info.version)) {
          toast({
            title: `Sightline ${latest} is available`, text: 'Both sides should run the same version.', timeout: 15000,
            actions: [{ label: 'Get it', primary: true, run: () => host.send('openUrl', { url: rel.html_url }) }, { label: 'Later' }],
          });
        }
      } catch {}
    }, 6000);
  }

  return { stage, people, chat, share, mic, setCompact, setChat, setSidebar, renderDock, modal };
}
