// Entry point of the main window.
import { Tunnel } from './tunnel.js';
import { Session } from './session.js';
import { startApp } from './ui/app.js';
import { settings } from './store.js';
import { host } from './host.js';

window.addEventListener('error', (e) => host.log(`error: ${e.message} at ${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', (e) => host.log(`unhandled: ${e.reason && (e.reason.stack || e.reason.message || e.reason)}`));

const tunnel = new Tunnel();
const session = new Session(tunnel);
const ui = startApp({ tunnel, session });
tunnel.start();

// Closing the window says goodbye first, so the other side sees "disconnected" at once.
window.addEventListener('pagehide', () => {
  session.stopAllShares();
  session.leave();
});

// For the end-to-end tests and for poking around from the developer tools.
window.sightline = { tunnel, session, settings, host, ui };

if (host.info.flags.selftest) {
  import('./selftest.js').then((m) => m.run({ tunnel, session }));
}
