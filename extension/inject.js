// Script in the page's own context (world: MAIN): finds the Leaflet map object and draws the player on it.
(() => {
  // Conversion: pixels of the full HoYoLAB map grid -> Leaflet world pixels at zoom 13,
  // separately for each map:  leaflet = full * scale + (x, y).
  // Teyvat: measured by comparing the images of both maps. The others: by fitting the teleport
  // waypoints of both sites (tools/site-fit.cjs), error below 1 px of the full grid.
  const ZOOM = 13;
  const SITES = {
    teyvat: {
      scale: 0.5,
      x: 1039516,
      y: 1039210,
      // This site has two regions moved relative to the official map (to make the map more compact).
      // Rectangles and offsets in full-grid pixels, measured by comparing the images of both maps.
      shifted: [
        { name: 'Inazuma', minX: 22768, minY: 20056, maxX: Infinity, maxY: Infinity, dx: -2200, dy: 2 },
        { name: 'western islands', minX: -Infinity, minY: 15856, maxX: 9888, maxY: 19056, dx: 2000, dy: 0 },
      ],
    },
    enkanomiya: { scale: 1.99513, x: 1044485.6, y: 1044490 },
    chasm: { scale: 3.98858, x: 1041344, y: 1040818.5 },
    'bygone-eras': { scale: 2.00076, x: 1044476.5, y: 1044474.5 },
    'sacred-mountain': { scale: 3.00002, x: 1041975.1, y: 1043106 },
    'temple-of-space': { scale: 1.99797, x: 1045524.9, y: 1045497.1 },
    'frost-moon': { scale: 0.87104, x: 1044278.1, y: 1044955.9 },
  };
  // Full HoYoLAB grid pixels -> this site's Leaflet world pixels.
  const toSitePixel = (site, x, y) => {
    const r = site.shifted?.find((s) => x >= s.minX && x < s.maxX && y >= s.minY && y < s.maxY);
    return [(x + (r?.dx ?? 0)) * site.scale + site.x, (y + (r?.dy ?? 0)) * site.scale + site.y];
  };
  const STALE_MS = 4000;
  const FOLLOW_KEY = 'genshin-live-follow';

  const TEXT = {
    en: {
      follow: 'Follow player',
      all: 'Show all markers',
      surface: 'Surface only',
      under: 'Underground only (floors other than the surface)',
      autoTitle:
        'Automatic: underground, show the map of the floor you are on and underground markers; on the surface, surface only',
      noMap: 'map not found on this page',
      noTracker: 'tracker not running — open the GMLT page and share the game window',
      unsupported: 'the tracker does not support this map',
      switching: 'switching the tracker to this map…',
      blank: 'minimap has no detail',
      searching: 'looking for your position…',
      underground: (floor) => `underground: ${floor}`,
      followOff: 'follow is off (map moved by hand)',
    },
    pl: {
      follow: 'Podążaj za graczem',
      all: 'Pokaż wszystkie znaczniki',
      surface: 'Tylko powierzchnia',
      under: 'Tylko podziemia (piętra inne niż powierzchnia)',
      autoTitle:
        'Automatycznie: pod ziemią pokazuj mapę piętra, na którym jesteś, i znaczniki podziemi, na powierzchni tylko powierzchnię',
      noMap: 'nie znaleziono mapy na stronie',
      noTracker: 'tracker nie działa — otwórz stronę GMLT i udostępnij okno gry',
      unsupported: 'tej mapy tracker nie obsługuje',
      switching: 'przełączam tracker na tę mapę…',
      blank: 'minimapa bez szczegółów',
      searching: 'szukam pozycji…',
      underground: (floor) => `pod ziemią: ${floor}`,
      followOff: 'podążanie wyłączone (mapa przesunięta ręcznie)',
    },
  };
  const T = TEXT[(navigator.language || '').toLowerCase().startsWith('pl') ? 'pl' : 'en'];

  let map = null;
  let marker = null;
  let panel = null;
  let trackerUrl = null; // address of the tracker page, sent by bridge.js
  // Follow: on = the player is always in the middle of the map. Dragging the map by hand turns it off
  // (the checkbox unticks), so the map does not "pull away" while you look around;
  // ticking it again goes straight back to the player.
  let follow = localStorage.getItem(FOLLOW_KEY) !== '0';
  let followBox = null;
  let lastLatLng = null;
  let hookedMap = null;

  // Marker filter by level. The site draws markers on its own canvas and its data has no "underground"
  // field — underground markers are recognised by an icon with a layers badge (the icon key ends
  // with "-layer"). Modes: 'all', 'surface' (surface only), 'under' (underground only).
  const AUTO_KEY = 'genshin-live-level-auto';
  const MODE_KEY = 'genshin-live-level-mode';
  const MODES = ['all', 'surface', 'under'];
  let autoLevel = localStorage.getItem(AUTO_KEY) !== '0';
  let manualMode = MODES.includes(localStorage.getItem(MODE_KEY)) ? localStorage.getItem(MODE_KEY) : 'all';
  let autoMode = 'all'; // until the tracker reports a position, auto shows everything
  let markerLayer = null;
  let levelPanel = null;
  let autoBox = null;
  const levelButtons = {};
  const underCache = new WeakMap(); // icon key table -> Uint8Array (1 = underground icon)

  const shownMode = () => (autoLevel ? autoMode : manualMode);

  function underFlags(table) {
    let flags = underCache.get(table.iconKeys);
    if (!flags) {
      flags = Uint8Array.from(table.iconKeys, (key) => (typeof key === 'string' && key.endsWith('-layer') ? 1 : 0));
      underCache.set(table.iconKeys, flags);
    }
    return flags;
  }

  const isMarkerLayer = (l) =>
    l && typeof l.buildDrawList === 'function' && typeof l.requestRedraw === 'function' && 'drawList' in l && 'drawCount' in l;

  // We hook the building of the draw list: after the original function we drop markers of the
  // unwanted level from the list. The site hit-tests only drawn markers, so hidden ones do not react.
  function hookMarkers() {
    if (markerLayer && markerLayer._map === map) return;
    markerLayer = Object.values(map._layers || {}).find(isMarkerLayer) || null;
    if (!markerLayer || markerLayer.__gmltLevel) return;
    const original = markerLayer.buildDrawList;
    markerLayer.__gmltLevel = true;
    markerLayer.buildDrawList = function (...args) {
      original.apply(this, args);
      try {
        const mode = shownMode();
        const table = this.table;
        if (mode === 'all' || !table || !Array.isArray(table.iconKeys) || !table.icon) return;
        const flags = underFlags(table);
        const keep = mode === 'under' ? 1 : 0;
        const { icon } = table;
        const list = this.drawList;
        let n = 0;
        for (let i = 0; i < this.drawCount; i += 1) {
          const row = list[i];
          if (flags[icon[row]] === keep) list[n++] = row;
        }
        this.drawCount = n;
      } catch (err) {
        console.warn('[GMLT]', err);
      }
    };
    markerLayer.requestRedraw();
  }

  // Underground view on the site. The site keeps it in its app state (overlay: 'none' | 'all' | 'group')
  // and has its own functions for it — the same ones it uses when a floor marker is clicked:
  // showFloor(undergroundId, floorId) shows exactly one floor, exitFloor() goes back to the surface.
  // Underground and floor ids are HoYoLAB ids, the same as in the tracker (floors.json: group, id).
  // In Auto mode: underground we turn on the player's floor, back on the surface we turn the view off.
  let overlaySite = null; // site map that overlayApplied refers to
  let overlayApplied = null; // 'surface' | '<underground>:<floor>' | 'under' — what we already set
  let app = null;

  const isApp = (o) =>
    o && typeof o === 'object' && typeof o.showFloor === 'function' && typeof o.exitFloor === 'function' &&
    typeof o.store?.getState === 'function';

  // The site's app object lives in the React context above the map container.
  function findApp() {
    if (isApp(app)) return app;
    app = null;
    const container = map?._container;
    const fiberKey = container && Object.keys(container).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return null;
    for (let fiber = container[fiberKey], hops = 0; fiber && hops < 120; fiber = fiber.return, hops += 1) {
      const value = fiber.memoizedProps?.value;
      if (isApp(value)) return (app = value);
    }
    return null;
  }

  // Fallback in case the site changes its internals: the plain "show underground maps" button (all at once).
  function overlayButton() {
    const any = document.querySelector('button.gm-overlay[aria-pressed]');
    const label = any?.getAttribute('aria-label');
    if (!label) return null;
    const all = [...document.querySelectorAll(`button[aria-pressed][aria-label="${CSS.escape(label)}"]`)];
    return all.find((b) => b.offsetParent !== null) || any;
  }

  function syncOverlay(position) {
    if (!autoLevel) {
      overlayApplied = null;
      return;
    }
    const under = Boolean(position.floor);
    const site = findApp();
    if (site && (!under || (position.floorId !== null && position.floorGroup !== null))) {
      const key = under ? `${position.floorGroup}:${position.floorId}` : 'surface';
      const mode = site.store.getState().overlay?.mode;
      if (!under) {
        if (overlayApplied !== key && mode !== 'none') site.exitFloor();
      } else if (overlayApplied !== key || mode === 'none') {
        // mode 'none' while underground = the site closed the view itself (e.g. after clicking a surface
        // marker) — we restore it. A different floor picked by hand is left alone until the player changes floor.
        site.showFloor(position.floorGroup, position.floorId);
      }
      overlayApplied = key;
      return;
    }
    const key = under ? 'under' : 'surface';
    if (overlayApplied === key) return;
    const button = overlayButton();
    if (!button) return; // the button has not rendered yet — we retry with the next position
    if ((button.getAttribute('aria-pressed') === 'true') !== under) button.click();
    overlayApplied = key;
  }

  function refreshLevel() {
    const mode = shownMode();
    for (const m of MODES) {
      const b = levelButtons[m];
      if (!b) continue;
      const on = m === mode;
      b.setAttribute('aria-pressed', String(on));
      b.style.background = on ? '#e9c46a' : 'rgba(18,22,30,.9)';
      b.style.color = on ? '#1b1608' : '#e7e3d6';
      b.style.borderColor = on ? '#e9c46a' : '#2c3442';
    }
    if (autoBox) autoBox.checked = autoLevel;
    if (markerLayer && markerLayer._map) markerLayer.requestRedraw();
  }

  function setAutoLevel(on) {
    autoLevel = on;
    localStorage.setItem(AUTO_KEY, on ? '1' : '0');
    refreshLevel();
  }

  // Picking a button by hand turns auto off.
  function pickMode(mode) {
    manualMode = mode;
    autoLevel = false;
    localStorage.setItem(MODE_KEY, mode);
    localStorage.setItem(AUTO_KEY, '0');
    refreshLevel();
  }

  const svg = (body) =>
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" ' +
    `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const LEVEL_UI = {
    // two layers: surface + underground
    all: { title: T.all, icon: svg('<path d="M12 3 3 8l9 5 9-5-9-5Z"/><path d="m3 13 9 5 9-5"/><path d="m3 17.5 9 5 9-5" opacity=".55"/>') },
    // mountains and sun above the ground line
    surface: { title: T.surface, icon: svg('<circle cx="17.5" cy="6" r="2.2"/><path d="m3 18 5.5-9 4 6 2.5-3.5L19.5 18"/><path d="M2 21h20"/>') },
    // arrow going below the ground line
    under: { title: T.under, icon: svg('<path d="M2 8h6"/><path d="M16 8h6"/><path d="M12 3v17"/><path d="m6.5 14.5 5.5 5.5 5.5-5.5"/>') },
  };

  function ensureLevelPanel() {
    if (levelPanel?.isConnected) return;
    levelPanel = document.createElement('div');
    levelPanel.style.cssText =
      'position:fixed;right:12px;top:50%;transform:translateY(-50%);z-index:100000;display:flex;flex-direction:column;' +
      'gap:6px;align-items:center;font:12px/1.2 system-ui,sans-serif;color:#e7e3d6';
    const label = document.createElement('label');
    label.title = T.autoTitle;
    label.style.cssText =
      'display:flex;gap:4px;align-items:center;cursor:pointer;padding:5px 7px;border-radius:8px;' +
      'background:rgba(18,22,30,.9);border:1px solid #2c3442';
    autoBox = document.createElement('input');
    autoBox.type = 'checkbox';
    autoBox.style.margin = '0';
    autoBox.addEventListener('change', () => setAutoLevel(autoBox.checked));
    label.append(autoBox, document.createTextNode('Auto'));
    levelPanel.append(label);
    for (const mode of MODES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = LEVEL_UI[mode].title;
      b.setAttribute('aria-label', LEVEL_UI[mode].title);
      b.style.cssText =
        'width:40px;height:40px;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;' +
        'border-radius:8px;border:1px solid #2c3442';
      b.innerHTML = LEVEL_UI[mode].icon; // static SVG defined above, no outside data
      b.addEventListener('click', () => pickMode(mode));
      levelButtons[mode] = b;
      levelPanel.append(b);
    }
    document.body.append(levelPanel);
    refreshLevel();
  }

  function setFollow(on, remember) {
    follow = on;
    if (followBox) followBox.checked = on;
    if (remember) localStorage.setItem(FOLLOW_KEY, on ? '1' : '0');
    if (on) centerOnPlayer();
  }

  function centerOnPlayer() {
    if (!follow || !map || !lastLatLng) return;
    const from = map.latLngToContainerPoint(map.getCenter());
    const to = map.latLngToContainerPoint(lastLatLng);
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (dist < 2) return;
    // A far jump (teleport) without animation, ordinary movement smoothly.
    const size = map.getSize();
    map.panTo(lastLatLng, { animate: dist < Math.max(size.x, size.y), duration: 0.4, easeLinearity: 1 });
  }

  // 'dragstart' fires only for dragging by the user (panTo does not trigger it).
  function hookMap() {
    if (!map || hookedMap === map) return;
    hookedMap = map;
    map.on('dragstart', () => {
      if (follow) setFollow(false, false);
    });
  }

  const isMap = (o) =>
    o && typeof o === 'object' && typeof o.getCenter === 'function' &&
    typeof o.latLngToLayerPoint === 'function' && o._container instanceof Element;

  // The site is built with React and does not expose the map globally, so we look for it in the
  // component tree above the Leaflet container.
  function findMap() {
    const container = document.querySelector('.leaflet-container');
    if (!container) return null;
    const fiberKey = Object.keys(container).find((k) => k.startsWith('__reactFiber'));
    if (!fiberKey) return null;
    const seen = new Set();
    let found = null;
    const scan = (o, depth) => {
      if (found || !o || typeof o !== 'object' || depth > 4 || seen.has(o)) return;
      seen.add(o);
      if (isMap(o)) {
        if (o._container === container) found = o;
        return;
      }
      if (o instanceof Node || o === window) return;
      let keys;
      try {
        keys = Object.keys(o);
      } catch {
        return;
      }
      for (const key of keys.slice(0, 60)) {
        let value;
        try {
          value = o[key];
        } catch {
          continue;
        }
        scan(value, depth + 1);
        if (found) return;
      }
    };
    for (let fiber = container[fiberKey], hops = 0; fiber && !found && hops < 80; fiber = fiber.return, hops += 1) {
      scan(fiber.memoizedProps, 0);
      scan(fiber.memoizedState, 0);
      if (fiber.stateNode && !(fiber.stateNode instanceof Node)) scan(fiber.stateNode, 0);
    }
    return found;
  }

  function ensurePanel() {
    if (panel?.isConnected) return;
    panel = document.createElement('div');
    panel.style.cssText =
      'position:fixed;left:50%;transform:translateX(-50%);bottom:12px;z-index:100000;display:flex;gap:8px;align-items:center;' +
      'padding:6px 10px;border-radius:8px;background:rgba(18,22,30,.9);color:#e7e3d6;' +
      'font:13px/1.3 system-ui,sans-serif;border:1px solid #2c3442';
    const label = document.createElement('label');
    label.style.cssText = 'display:flex;gap:6px;align-items:center;cursor:pointer';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = follow;
    followBox = box;
    box.addEventListener('change', () => setFollow(box.checked, true));
    label.append(box, document.createTextNode(T.follow));
    const status = document.createElement('span');
    status.dataset.role = 'status';
    status.style.color = '#9aa3b2';
    panel.append(label, status);
    document.body.append(panel);
  }

  // href (optional) turns the status into a link — used to open the tracker page.
  function setStatus(text, href) {
    ensurePanel();
    const status = panel.querySelector('[data-role="status"]');
    if (status.dataset.text === text && status.dataset.href === (href ?? '')) return;
    status.dataset.text = text;
    status.dataset.href = href ?? '';
    status.textContent = '';
    if (!href) {
      status.textContent = text;
      return;
    }
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = text;
    link.style.cssText = 'color:#e9c46a;text-decoration:underline';
    status.append(link);
  }

  // Only an https address (or the local tracker) may become a link.
  function safeTrackerUrl(value) {
    if (typeof value !== 'string') return null;
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' || url.origin === 'http://localhost:5173') return url.href;
    } catch {}
    return null;
  }

  function ensureMarker(latlng) {
    const L = window.L;
    if (marker && marker._map === map) {
      marker.setLatLng(latlng);
      return;
    }
    const icon = L.divIcon({
      className: '',
      iconSize: [22, 22],
      iconAnchor: [11, 11],
      html:
        '<div style="width:22px;height:22px;border-radius:50%;background:#e9c46a;' +
        'border:3px solid #1b1608;box-shadow:0 0 0 2px #fff,0 0 12px 4px rgba(233,196,106,.8)"></div>',
    });
    marker = L.marker(latlng, { icon, interactive: false, keyboard: false, zIndexOffset: 100000 }).addTo(map);
  }

  function update(position, siteMap) {
    if (!map || !map._container.isConnected) {
      map = findMap();
      marker = null;
      markerLayer = null;
      app = null;
      overlayApplied = null;
    }
    // Changing the map on the site (without a reload) resets its underground switch — we set it again.
    if (siteMap !== overlaySite) {
      overlaySite = siteMap;
      overlayApplied = null;
    }
    if (!map || !window.L) return setStatus(T.noMap);
    hookMap();
    hookMarkers();
    ensureLevelPanel();
    if (!position || position.age === null || position.age > STALE_MS) {
      if (marker) marker.setOpacity(0);
      return setStatus(T.noTracker, trackerUrl);
    }
    const site = SITES[siteMap];
    if (!site) {
      if (marker) marker.setOpacity(0);
      return setStatus(T.unsupported);
    }
    // The tracker searches one map at a time; after the map changes here it switches by itself.
    if (position.map !== siteMap) {
      if (marker) marker.setOpacity(0);
      return setStatus(T.switching);
    }
    if (position.x === null || position.y === null) {
      if (marker) marker.setOpacity(0.35);
      return setStatus(position.state === 'blank' ? T.blank : T.searching);
    }
    const latlng = map.unproject(toSitePixel(site, position.x, position.y), ZOOM);
    ensureMarker(latlng);
    marker.setOpacity(1);
    const here = position.floor ? 'under' : 'surface';
    if (here !== autoMode) {
      autoMode = here;
      if (autoLevel) refreshLevel();
    }
    syncOverlay(position);
    const where = position.floor ? T.underground(position.floor) : '';
    setStatus(follow ? where : [where, T.followOff].filter(Boolean).join(' · '));
    lastLatLng = latlng;
    centerOnPlayer();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    if (event.data?.source !== 'gmlt-position') return;
    try {
      trackerUrl = safeTrackerUrl(event.data.trackerUrl);
      update(event.data.position, typeof event.data.siteMap === 'string' ? event.data.siteMap : null);
    } catch (err) {
      console.warn('[GMLT]', err);
    }
  });
})();
