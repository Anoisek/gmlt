// Content script on the map site (isolated world). Receives the player position from the tracker
// page through the extension's service worker and hands it to inject.js, which runs in the page's
// own context and can reach the map. Also reports which map this tab shows, so the tracker
// switches to it by itself.

// Page address -> tracker map id. Every map has its own address, optionally with a language first
// (e.g. /de/enkanomiya/). Other pages (posts, maps of other games) = null.
const SLUGS = {
  '': 'teyvat',
  enkanomiya: 'enkanomiya',
  chasm: 'chasm',
  'sea-of-bygone-eras': 'bygone-eras',
  ancient_sacred_mountain: 'sacred-mountain',
  temple_of_space: 'temple-of-space',
  frost_moon: 'frost-moon',
};
const LANGS = ['zh', 'ko', 'ja', 'ru', 'pt', 'es', 'id', 'fr', 'de'];
function siteMap() {
  const parts = location.pathname.split('/').filter(Boolean);
  if (LANGS.includes(parts[0])) parts.shift();
  if (parts.length > 1) return null;
  return SLUGS[parts[0] ?? ''] ?? null;
}

let port = null;
let last = null; // last position from the tracker
let lastAt = 0; // when it arrived

function publish() {
  // inject.js treats a missing or old position as "tracker not running".
  const position = last && { ...last, age: Date.now() - lastAt };
  window.postMessage(
    { source: 'gmlt-position', position, siteMap: siteMap(), trackerUrl: GMLT.TRACKER_URL },
    location.origin,
  );
}

function ensurePort() {
  if (port) return true;
  if (!chrome.runtime?.id) return false; // extension was reloaded — this tab needs a refresh
  try {
    port = chrome.runtime.connect({ name: 'site' });
  } catch {
    port = null;
    return false;
  }
  port.onDisconnect.addListener(() => {
    port = null;
  });
  port.onMessage.addListener((message) => {
    if (message?.type !== 'position') return;
    const position = GMLT.cleanPosition(message.position);
    if (!position) return;
    last = position;
    lastAt = Date.now();
    publish();
  });
  return true;
}

function tick() {
  if (ensurePort()) {
    // Only the tab the user is looking at reports its map (background tabs must not switch the tracker).
    const shown = document.visibilityState === 'visible' ? siteMap() : null;
    try {
      port.postMessage(shown ? { type: 'site-map', map: shown } : { type: 'ping' });
    } catch {
      port = null;
    }
  }
  publish();
}

setInterval(tick, 500);
tick();
