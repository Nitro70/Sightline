// A very small Chrome DevTools Protocol client for driving a Sightline window
// that was started with --debug-port. Used by the end-to-end tests and for
// taking screenshots without showing a window.
import { writeFileSync } from 'node:fs';

export class Page {
  constructor(ws, target) {
    this.ws = ws;
    this.target = target;
    this.nextId = 1;
    this.pending = new Map();
    this.console = [];
    ws.addEventListener('message', (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        this.console.push(msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.console.push('exception: ' + (d.exception?.description || d.text) + ' @' + (d.url || '') + ':' + d.lineNumber);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Runs an expression in the page as if a person had clicked, and returns its value. */
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    }
    return r.result.value;
  }

  async waitFor(expression, what = expression, timeoutMs = 30000, everyMs = 200) {
    const end = Date.now() + timeoutMs;
    let last;
    for (;;) {
      try { last = await this.eval(expression); } catch (e) { last = 'error: ' + e.message; }
      if (last && !(typeof last === 'string' && last.startsWith('error: '))) return last;
      if (Date.now() > end) throw new Error(`Timed out waiting for ${what} (last value: ${JSON.stringify(last)})`);
      await new Promise((r) => setTimeout(r, everyMs));
    }
  }

  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }

  close() { try { this.ws.close(); } catch {} }
}

export async function targets(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  return (await res.json()).filter((t) => t.type === 'page');
}

/** Connects to the page whose URL contains `match` (the main window by default). */
export async function connect(port, match = 'index.html', timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const t = (await targets(port)).find((x) => x.url.includes(match));
      if (t) {
        const ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', () => reject(new Error('debug socket failed')), { once: true });
        });
        const page = new Page(ws, t);
        await page.send('Runtime.enable');
        await page.send('Page.enable');
        return page;
      }
    } catch {}
    if (Date.now() > end) throw new Error(`No page matching "${match}" on debug port ${port}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Command line: node tools/cdp.mjs <port> eval "<expression>" | shot <file> | reload   [url match]
if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const [port, cmd, arg, match] = process.argv.slice(2);
  const page = await connect(Number(port), (cmd === 'reload' ? arg : match) || 'index.html', 8000);
  try {
    if (cmd === 'eval') console.log(JSON.stringify(await page.eval(arg), null, 1));
    else if (cmd === 'shot') console.log(await page.screenshot(arg));
    else if (cmd === 'reload') { await page.send('Page.reload', { ignoreCache: true }); await new Promise((r) => setTimeout(r, 1500)); }
    else console.error('usage: cdp.mjs <port> eval "<expr>" | shot <file> | reload   [url match]');
    if (page.console.length) console.error(page.console.join('\n'));
  } finally {
    page.close();
  }
}
