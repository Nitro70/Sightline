// The chat panel on the right.
import { h } from '../util.js';

export class Chat {
  unread = 0;
  onUnread = null;
  #el;
  #log;
  #input;
  #session;
  #lastKey = '';

  constructor(el, session) {
    this.#el = el;
    this.#session = session;
    this.#log = el.querySelector('.chat-log');
    this.#input = el.querySelector('#chatInput');
    this.#input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      session.sendChat(this.#input.value);
      this.#input.value = '';
    });
    el.querySelector('#chatSend').onclick = () => {
      session.sendChat(this.#input.value);
      this.#input.value = '';
      this.#input.focus();
    };
    session.on('chat', (m) => this.#add(m));
    session.on('peer-open', (p) => this.note(`${p.name} connected`));
    session.on('peer-close', (p, reason) => { if (p.remote.name || reason === 'left' || reason === 'hangup') this.note(`${p.name} disconnected`); });
    this.note('Messages go to everyone you are connected to.');
  }

  get visible() { return document.getElementById('app').classList.contains('with-chat'); }

  note(text) {
    this.#lastKey = '';
    this.#log.append(h('div.note', text));
    this.#scroll();
  }

  #add(m) {
    const el = h('div.msg' + (m.me ? '.me' : ''),
      m.key !== this.#lastKey && !m.me ? h('div.from', m.from) : null,
      h('div.bubble', m.text));
    this.#lastKey = m.key;
    this.#log.append(el);
    this.#scroll();
    if (!m.me && !this.visible) {
      this.unread++;
      this.onUnread?.(this.unread);
    }
  }

  #scroll() {
    this.#log.scrollTop = this.#log.scrollHeight;
  }

  opened() {
    this.unread = 0;
    this.onUnread?.(0);
    this.#scroll();
    setTimeout(() => this.#input.focus(), 150);
  }
}
