// Relay between the tracker page and the map site. The two pages are on different origins and cannot
// talk to each other directly, so each one opens a port to this service worker and it forwards:
//   tracker page -> map site : player position
//   map site -> tracker page : which map the user is looking at
// Nothing is stored and nothing leaves the browser.
importScripts('config.js');

const ports = { tracker: new Set(), site: new Set() };
const bootAt = Date.now();
// After the service worker wakes up, pages need a moment to reconnect their ports.
const RECONNECT_MS = 2500;

// A port is trusted only for the role its page is allowed to play.
function roleOf(port) {
  const sender = port.sender;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return null;
  let origin;
  try {
    origin = new URL(sender.url).origin;
  } catch {
    return null;
  }
  if (port.name === 'tracker' && GMLT.TRACKER_ORIGINS.includes(origin)) return 'tracker';
  if (port.name === 'site' && origin === GMLT.SITE_ORIGIN) return 'site';
  return null;
}

function broadcast(targets, message) {
  for (const port of targets) {
    try {
      port.postMessage(message);
    } catch {
      targets.delete(port);
    }
  }
}

chrome.runtime.onConnect.addListener((port) => {
  const role = roleOf(port);
  if (!role) {
    port.disconnect();
    return;
  }
  ports[role].add(port);
  port.onDisconnect.addListener(() => ports[role].delete(port));
  port.onMessage.addListener((message) => {
    if (role === 'tracker' && message?.type === 'position') {
      const position = GMLT.cleanPosition(message.position);
      if (position) broadcast(ports.site, { type: 'position', position });
    } else if (role === 'site' && message?.type === 'site-map' && GMLT.MAPS.includes(message.map)) {
      broadcast(ports.tracker, { type: 'site-map', map: message.map });
    }
    // Any other message ('ping') only keeps the service worker awake.
  });
});

// ---------- toolbar popup ----------
const URLS = { tracker: GMLT.TRACKER_URL, site: GMLT.SITE_URL };

async function settled() {
  const left = RECONNECT_MS - (Date.now() - bootAt);
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
}

// Brings an already open tab of that kind to the front, or opens a new one.
async function openRole(role) {
  if (!ports[role].size) await settled();
  for (const port of ports[role]) {
    const tab = port.sender?.tab;
    if (!tab) continue;
    try {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return;
    } catch {
      ports[role].delete(port); // the tab is gone
    }
  }
  await chrome.tabs.create({ url: URLS[role] });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only the extension's own popup may ask; web pages (content scripts have sender.tab) may not.
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  if (message?.type === 'state') {
    sendResponse({ tracker: ports.tracker.size > 0, site: ports.site.size > 0 });
    return false;
  }
  if (message?.type === 'open' && Object.hasOwn(URLS, message.role)) {
    openRole(message.role).then(
      () => sendResponse(true),
      () => sendResponse(false),
    );
    return true; // asynchronous answer
  }
  return false;
});
