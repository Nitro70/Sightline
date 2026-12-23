// The left panel: everyone on the tailnet who has Sightline, and us.
import { h, initials, avatarStyle, titleCase } from '../util.js';
import { icon } from './icons.js';
import { toast } from './toast.js';
import { MIC_STREAM } from '../protocol.js';
import { host } from '../host.js';

export class People {
  onInvite = null;
  onSettings = null;
  #el;
  #tunnel;
  #session;
  #list;
  #count;
  #self;
  #meter = 0;

  constructor(el, tunnel, session) {
    this.#el = el;
    this.#tunnel = tunnel;
    this.#session = session;
    this.#list = el.querySelector('.people');
    this.#count = el.querySelector('.count');
    this.#self = el.querySelector('.self');
    el.querySelector('#btnInvite').onclick = () => this.onInvite?.();
    const input = el.querySelector('#addInput');
    const go = () => {
      const v = input.value.trim().replace(/^sightline:\/\//, '');
      if (!v) return;
      input.value = '';
      session.call({ ip: v, name: v, label: v });
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    el.querySelector('#addGo').onclick = go;
    tunnel.on('state', () => this.render());
    session.on('peers', () => this.render());
    session.on('mic', () => this.render());
    this.render();
  }

  /** People to show: the tailnet's Sightline devices plus anyone we are talking to who is not in that list. */
  #rows() {
    const state = this.#tunnel.state;
    const rows = (state.peers || []).map((p) => ({ info: p, peer: this.#session.peers.get(p.ip) || null }));
    const known = new Set(rows.map((r) => r.info.ip));
    for (const peer of this.#session.peers.values()) {
      if (!known.has(peer.key)) rows.push({ info: { ...peer.info, ip: peer.key, online: true, reachable: true }, peer });
    }
    const rank = (r) => (r.peer ? 0 : r.info.reachable ? 1 : r.info.online ? 2 : 3);
    return rows.sort((a, b) => rank(a) - rank(b));
  }

  static label(info, peer) {
    if (peer && peer.remote.name) return peer.remote.name;
    let presence = null;
    try { presence = typeof info.presence === 'string' ? JSON.parse(info.presence) : info.presence; } catch {}
    return (presence && presence.name) || info.label || titleCase(info.name) || info.ip;
  }

  render() {
    const rows = this.#rows();
    this.#count.textContent = rows.length ? String(rows.length) : '';
    if (!rows.length) {
      this.#list.replaceChildren(h('div.side-empty',
        h('div', h('b', 'Nobody else is here yet.')),
        h('div', { style: { marginTop: '6px' } }, 'Sightline finds everyone on your tailnet who has it open. Get a friend on the same tailnet and they show up here.'),
        h('button.pill-btn', { onclick: () => this.onInvite?.() }, icon('userPlus'), 'How to add someone')));
    } else {
      this.#list.replaceChildren(...rows.map((r) => this.#row(r)));
    }
    this.#renderSelf();
    const anyMic = [...this.#session.peers.values()].some((p) => p.streams.has(MIC_STREAM));
    clearInterval(this.#meter);
    if (anyMic) this.#meter = setInterval(() => this.#levels(), 120);
  }

  #row({ info, peer }) {
    const name = People.label(info, peer);
    const mic = peer && peer.streams.get(MIC_STREAM);
    let sub, act, presence = info.reachable ? 'on' : '';
    let presenceInfo = null;
    try { presenceInfo = typeof info.presence === 'string' ? JSON.parse(info.presence) : info.presence; } catch {}
    if (peer && peer.open) {
      const sharing = [...peer.streams.values()].some((s) => s.kind === 'screen');
      if (sharing) presence = 'live';
      sub = h('div.sub', icon(info.direct === false && info.relay ? 'relay' : 'zap'),
        (sharing ? 'Sharing · ' : 'Connected · ') + (info.direct === false && info.relay ? 'relayed' : 'direct'),
        mic ? h('span', { style: { display: 'inline-flex', marginLeft: '2px' } }, icon(mic.micMuted ? 'micOff' : 'mic')) : null);
      act = h('button.icon-btn', { 'data-tip': 'Disconnect', className: 'icon-btn tip-left', onclick: () => this.#session.hangup(peer.key) }, icon('phoneOff'));
    } else if (peer) {
      sub = h('div.sub', peer.state === 'connecting' ? 'Connecting' : 'Calling');
      act = h('button.pill-btn.danger', { onclick: () => this.#session.hangup(peer.key) }, 'Cancel');
    } else if (info.reachable) {
      sub = h('div.sub', presenceInfo && presenceInfo.sharing ? 'Sharing a screen' : 'Available');
      act = h('button.pill-btn.primary.connect', { onclick: () => this.#session.call({ ...info, label: name }) }, icon('link'), 'Connect');
    } else if (info.online) {
      sub = h('div.sub', 'Sightline is starting there');
      act = h('button.pill-btn.connect', { onclick: () => this.#session.call({ ...info, label: name }) }, 'Try');
    } else {
      sub = h('div.sub', 'Offline');
    }
    const row = h('div.person', { className: 'person' + (peer && peer.open ? ' connected' : '') + (!peer && !info.online ? ' offline' : '') },
      h('div.avatar', { style: { background: avatarStyle(name) } }, initials(name), h('span', { className: 'presence ' + presence })),
      h('div.who', h('div.name', name), sub),
      act ? h('div.act', act) : null);
    row.dataset.ip = info.ip;
    row.title = [info.host, info.ip, info.user].filter(Boolean).join('  ·  ');
    return row;
  }

  #levels() {
    for (const row of this.#list.querySelectorAll('.person')) {
      const peer = this.#session.peers.get(row.dataset.ip);
      const mic = peer && peer.streams.get(MIC_STREAM);
      const loud = !!mic && !mic.micMuted && mic.level > 0.04;
      row.querySelector('.avatar').style.boxShadow = loud ? '0 0 0 2px var(--surface), 0 0 0 4px var(--ok)' : '';
    }
  }

  #renderSelf() {
    const state = this.#tunnel.state;
    const name = this.#session.displayName;
    const ip = state.self && state.self.ip;
    this.#self.replaceChildren(
      h('div.avatar', { style: { background: avatarStyle(name) } }, initials(name), h('span', { className: 'presence ' + (state.backend === 'Running' ? 'on' : '') })),
      h('div.who', h('div.name', name), h('div.sub', ip ? `${state.node}  ·  ${ip}` : 'Not connected')),
      ip ? h('button.icon-btn', {
        'data-tip': 'Copy my address',
        onclick: async () => {
          await navigator.clipboard.writeText(ip).catch(() => {});
          toast({ title: 'Address copied', text: `${ip} can be typed into "Connect by address" on another PC.`, kind: 'ok' });
        },
      }, icon('copy')) : null,
      h('button.icon-btn', { 'data-tip': 'Settings', className: 'icon-btn tip-left', onclick: () => this.onSettings?.() }, icon('gear')));
  }
}

export const peopleLabel = People.label;
export const appVersion = host.info.version;
