// Link to the GMLT browser extension. The extension's content script (tracker-bridge.js) runs on this
// page and relays messages to the map site through the extension; the page itself talks to no server.
const HELLO_FRESH_MS = 6000;
let helloAt = 0;
let version = '';
const mapListeners = new Set();

window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin) return;
  const data = event.data;
  if (data?.source !== 'gmlt-extension') return;
  if (data.type === 'hello') {
    helloAt = performance.now();
    version = typeof data.version === 'string' ? data.version.slice(0, 16) : '';
  } else if (data.type === 'site-map' && typeof data.map === 'string') {
    for (const listener of mapListeners) listener(data.map);
  }
});

/** Sends the player position to the extension (numbers and short strings only). */
export function sendPosition(position) {
  window.postMessage({ source: 'gmlt-page', type: 'position', position }, location.origin);
}

/** Calls back with the id of the map the user opened on the map site. */
export function onSiteMap(listener) {
  mapListeners.add(listener);
}

/** { connected, version } — whether the extension answered recently. */
export function extensionState() {
  return { connected: helloAt > 0 && performance.now() - helloAt < HELLO_FRESH_MS, version };
}
