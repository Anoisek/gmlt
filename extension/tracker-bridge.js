// Content script on the tracker page (isolated world). Forwards the player position the page
// computes to the extension's service worker (which relays it to the map site), and tells the page
// which map the user opened on the map site.
let port = null;

const toPage = (message) => window.postMessage({ source: 'gmlt-extension', ...message }, location.origin);

function ensurePort() {
  if (port) return true;
  if (!chrome.runtime?.id) return false; // extension was reloaded — this tab needs a refresh
  try {
    port = chrome.runtime.connect({ name: 'tracker' });
  } catch {
    port = null;
    return false;
  }
  port.onDisconnect.addListener(() => {
    port = null;
  });
  port.onMessage.addListener((message) => {
    if (message?.type === 'site-map' && GMLT.MAPS.includes(message.map)) toPage({ type: 'site-map', map: message.map });
  });
  return true;
}

function send(message) {
  if (!ensurePort()) return;
  try {
    port.postMessage(message);
  } catch {
    port = null;
  }
}

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin) return;
  if (event.data?.source !== 'gmlt-page' || event.data.type !== 'position') return;
  const position = GMLT.cleanPosition(event.data.position);
  if (position) send({ type: 'position', position });
});

// Heartbeat: lets the page show whether the extension is installed and keeps the port open.
function hello() {
  if (!ensurePort()) return;
  send({ type: 'ping' });
  toPage({ type: 'hello', version: chrome.runtime.getManifest().version });
}
setInterval(hello, 2000);
hello();
