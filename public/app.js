import { Tracker, minimapRect } from './tracker.js';
import { createDemoStream, createReplayStream } from './demo.js';
import { t, applyI18n, lang, setLang, LANGS } from './i18n.js';
import { sendPosition, onSiteMap, extensionState } from './link.js';
import { REPO_URL } from './config.js';

const $ = (id) => document.getElementById(id);
const view = $('view');
const viewCtx = view.getContext('2d');
const video = $('video');
const statusEl = $('status');
const params = new URLSearchParams(location.search);
const replayMode = params.has('replay');
const demoMode = params.has('demo') || replayMode;
// Developer diagnostics (?debug, local server only): saves frames to ./debug on disk.
const debugMode = params.has('debug') && location.hostname === 'localhost';

let map = null; // {canvas, meta}
let tracker = null;
let fix = null;
let trail = [];
let area = null; // selected search area {x, y, r} in map pixels
let areaDraft = null;
// Circle in search-map pixels (scale 7/22) — separate for each map; Teyvat keeps the old key.
const areaKey = (id) => (id === 'teyvat' ? 'genshin-map.area2' : `genshin-map.area2.${id}`);
const MAP_KEY = 'genshin-map.map';
let mapList = [{ id: 'teyvat', name: 'Teyvat' }]; // from maps/index.json
let activeId = 'teyvat'; // last requested map (may still be loading)
let switchToken = 0; // number of the last switch request — older ones are dropped
let loadingMap = false;
const cam = { x: 0, y: 0, zoom: 0.15 }; // x,y = centre of the view in map pixels

let floorView = null; // {floor, bitmap} — underground floor drawn on the map
function showFloor(floor) {
  if ((floorView?.floor.id ?? 0) === (floor?.id ?? 0)) return;
  floorView = floor ? { floor, bitmap: null } : null;
  const current = floorView;
  if (current) {
    tracker.floorBitmap(floor.id).then((bitmap) => {
      current.bitmap = bitmap;
      requestDraw();
    });
  }
}

function setStatus(state, text) {
  statusEl.dataset.state = state;
  statusEl.textContent = text;
}

const mapName = (id) => mapList.find((m) => m.id === id)?.name ?? id;

async function loadMap(id) {
  const missing = () => new Error(t('map.missing', { name: mapName(id) }));
  const metaRes = await fetch(`maps/${id}/meta.json`);
  if (!metaRes.ok) throw missing();
  const meta = await metaRes.json();
  const res = await fetch(`maps/${id}/${meta.file}`);
  if (!res.ok) throw missing();
  const bitmap = await createImageBitmap(await res.blob());
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0);
  bitmap.close();
  return { canvas, meta };
}

// ---------- map view ----------
let drawQueued = false;
function requestDraw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    draw();
  });
}

function resize() {
  const dpr = window.devicePixelRatio || 1;
  view.width = Math.round(view.clientWidth * dpr);
  view.height = Math.round(view.clientHeight * dpr);
  requestDraw();
}

function draw() {
  const { width: w, height: h } = view;
  viewCtx.setTransform(1, 0, 0, 1, 0, 0);
  viewCtx.fillStyle = '#0f1218';
  viewCtx.fillRect(0, 0, w, h);
  if (!map) return;
  const dpr = window.devicePixelRatio || 1;
  const z = cam.zoom * dpr;
  viewCtx.setTransform(z, 0, 0, z, w / 2 - cam.x * z, h / 2 - cam.y * z);
  viewCtx.imageSmoothingEnabled = z < 1.5;
  viewCtx.drawImage(map.canvas, 0, 0);

  const circle = areaDraft ?? area;
  if (circle) {
    viewCtx.beginPath();
    viewCtx.arc(circle.x, circle.y, circle.r, 0, Math.PI * 2);
    viewCtx.fillStyle = 'rgb(233 196 106 / 0.08)';
    viewCtx.fill();
    viewCtx.setLineDash([10 / z, 6 / z]);
    viewCtx.strokeStyle = 'rgb(233 196 106 / 0.9)';
    viewCtx.lineWidth = 2 / z;
    viewCtx.stroke();
    viewCtx.setLineDash([]);
  }
  // Underground: dim the surface and draw the floor the player is on.
  if (floorView?.bitmap) {
    const s = map.meta.searchScale;
    const f = floorView.floor;
    viewCtx.fillStyle = 'rgb(0 0 0 / 0.55)';
    viewCtx.fillRect(0, 0, map.canvas.width, map.canvas.height);
    viewCtx.drawImage(
      floorView.bitmap,
      (f.x - map.meta.rect.x) * s,
      (f.y - map.meta.rect.y) * s,
      f.w * s,
      f.h * s,
    );
  }
  if (trail.length > 1) {
    viewCtx.beginPath();
    trail.forEach((p, i) => (i ? viewCtx.lineTo(p.x, p.y) : viewCtx.moveTo(p.x, p.y)));
    viewCtx.strokeStyle = 'rgb(233 196 106 / 0.7)';
    viewCtx.lineWidth = 2 / z;
    viewCtx.stroke();
  }
  if (fix) {
    const { x, y } = fix.search;
    viewCtx.beginPath();
    viewCtx.arc(x, y, 7 / z, 0, Math.PI * 2);
    viewCtx.fillStyle = '#e9c46a';
    viewCtx.fill();
    viewCtx.lineWidth = 2.5 / z;
    viewCtx.strokeStyle = '#1b1608';
    viewCtx.stroke();
  }
}

function screenToMap(clientX, clientY) {
  const rect = view.getBoundingClientRect();
  return {
    x: cam.x + (clientX - rect.left - rect.width / 2) / cam.zoom,
    y: cam.y + (clientY - rect.top - rect.height / 2) / cam.zoom,
  };
}

let drag = null;
view.addEventListener('pointerdown', (e) => {
  if (e.shiftKey && tracker) {
    // Shift + drag: an "I am somewhere here" circle; Shift + click alone: a point hint.
    const p = screenToMap(e.clientX, e.clientY);
    areaDraft = { x: p.x, y: p.y, r: 0 };
    view.setPointerCapture(e.pointerId);
    return;
  }
  drag = { x: e.clientX, y: e.clientY };
  view.setPointerCapture(e.pointerId);
  view.classList.add('dragging');
});
view.addEventListener('pointermove', (e) => {
  if (areaDraft) {
    const p = screenToMap(e.clientX, e.clientY);
    areaDraft.r = Math.hypot(p.x - areaDraft.x, p.y - areaDraft.y);
    requestDraw();
    return;
  }
  if (!drag) return;
  cam.x -= (e.clientX - drag.x) / cam.zoom;
  cam.y -= (e.clientY - drag.y) / cam.zoom;
  drag = { x: e.clientX, y: e.clientY };
  requestDraw();
});
function setArea(next, save = true) {
  area = next;
  tracker?.setArea(area);
  $('clearArea').disabled = !area;
  if (save) {
    if (area) localStorage.setItem(areaKey(activeId), JSON.stringify(area));
    else localStorage.removeItem(areaKey(activeId));
  }
  requestDraw();
}
// The tracker used up the area (found the position inside it) — remove the circle without resetting tracking.
function onAreaUsed() {
  area = null;
  localStorage.removeItem(areaKey(activeId));
  $('clearArea').disabled = true;
  requestDraw();
}
const endDrag = () => {
  if (areaDraft) {
    const draft = areaDraft;
    areaDraft = null;
    if (!tracker) return;
    if (draft.r * cam.zoom < 6) tracker.aimAt(draft.x, draft.y);
    else setArea(draft);
  }
  drag = null;
  view.classList.remove('dragging');
};
view.addEventListener('pointerup', endDrag);
view.addEventListener('pointercancel', endDrag);
view.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const before = screenToMap(e.clientX, e.clientY);
    cam.zoom = Math.max(0.05, Math.min(6, cam.zoom * Math.exp(-e.deltaY * 0.0015)));
    const after = screenToMap(e.clientX, e.clientY);
    cam.x += before.x - after.x;
    cam.y += before.y - after.y;
    requestDraw();
  },
  { passive: false },
);
window.addEventListener('resize', resize);

// ---------- tracker ----------
const STATES = ['scanning', 'locked', 'held', 'lost', 'blank', 'hidden'];

function onStatus({ detail }) {
  if (detail.state === 'error') return setStatus('error', t('status.error', { message: detail.message }));
  const waiting = (detail.state === 'hidden' || detail.state === 'blank') && !detail.fix;
  const known = STATES.includes(detail.state) ? t(`status.${detail.state}`) : detail.state;
  setStatus(detail.state, waiting ? t('status.waiting') : known);
  if (detail.state === 'scanning') return;
  $('score').textContent = detail.value ? `${Math.round(detail.value * 100)}%` : '—';
  fix = detail.fix ?? null;
  if (fix) {
    const lastPoint = trail.at(-1);
    if (lastPoint && Math.hypot(lastPoint.x - fix.search.x, lastPoint.y - fix.search.y) > 150) trail = [];
    trail.push({ ...fix.search });
    if (trail.length > 600) trail.shift();
    $('pos').textContent = `${Math.round(fix.full.x)}, ${Math.round(fix.full.y)}`;
    $('game').textContent = `${Math.round(fix.game.x)}, ${Math.round(fix.game.y)}`;
    $('level').textContent = fix.floor ? fix.floor.name || t('level.underground') : t('level.surface');
    showFloor(fix.floor);
    if ($('follow').checked) {
      cam.x = fix.search.x;
      cam.y = fix.search.y;
      if (cam.zoom < 0.6) cam.zoom = 1.2;
    }
  } else {
    $('pos').textContent = '—';
    $('game').textContent = '—';
    $('level').textContent = '—';
  }
  drawPreview();
  requestDraw();
  sendDebug(detail);
  // Position for the browser extension, which shows it on the interactive map site.
  if (!demoMode || replayMode) {
    sendPosition({
      x: fix?.full.x ?? null,
      y: fix?.full.y ?? null,
      value: detail.value ?? 0,
      state: detail.state,
      floor: fix?.floor?.name ?? '',
      floorId: fix?.floor?.id ?? null,
      floorGroup: fix?.floor?.group ?? null, // HoYoLAB underground and floor ids — the extension uses them to open the floor view on the site
      map: map?.meta.id ?? activeId,
    });
  }
}

// Diagnostics (?debug on the local server): every few seconds saves a screen frame and the minimap crop to ./debug.
let lastDebugAt = 0;
async function sendDebug(detail) {
  if (!debugMode || demoMode || !video.videoWidth || performance.now() - lastDebugAt < 4000) return;
  lastDebugAt = performance.now();
  try {
    const frame = document.createElement('canvas');
    frame.width = video.videoWidth;
    frame.height = video.videoHeight;
    frame.getContext('2d').drawImage(video, 0, 0);
    const blob = (canvas, type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q));
    const info = {
      video: [video.videoWidth, video.videoHeight],
      rect: minimapRect(video.videoWidth, video.videoHeight, tracker.layout, tracker.calibration),
      layout: tracker.layout,
      calibration: tracker.calibration,
      state: detail.state,
      mode: detail.mode,
      value: detail.value,
      fix: detail.fix ?? null,
      trackers: tracker.debug,
    };
    await Promise.all([
      fetch('debug/frame', { method: 'POST', body: await blob(frame, 'image/jpeg', 0.85) }),
      fetch('debug/crop', { method: 'POST', body: await blob(tracker.cropCanvas, 'image/png') }),
      fetch('debug/info', { method: 'POST', body: JSON.stringify(info) }),
    ]);
  } catch {}
}

function postEmptyPosition(id) {
  sendPosition({ x: null, y: null, value: 0, state: 'scanning', floor: '', map: id });
}

function drawPreview() {
  const ctx = $('preview').getContext('2d');
  if (!tracker?.cropCanvas.width) return;
  ctx.drawImage(tracker.cropCanvas, 0, 0, 150, 150);
}

const idleText = () => t(demoMode ? 'status.demo' : 'status.idle');
const shareText = () => t(demoMode && !replayMode ? 'btn.demo' : 'btn.share');

async function startStream(stream) {
  video.srcObject = stream;
  await video.play().catch(() => {});
  stream.getVideoTracks()[0].addEventListener('ended', stopSharing);
  trail = [];
  tracker?.start(video);
  $('share').textContent = t('btn.stop');
  $('rescan').disabled = false;
}

function stopSharing() {
  video.srcObject?.getTracks().forEach((track) => track.stop());
  video.srcObject = null;
  tracker?.stop();
  fix = null;
  $('share').textContent = shareText();
  $('rescan').disabled = true;
  setStatus('idle', idleText());
  postEmptyPosition(activeId);
  requestDraw();
}

async function makeStream() {
  if (replayMode) return createReplayStream(params.get('replay') || 'frame');
  if (demoMode) return createDemoStream(map, tracker.k);
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 5, max: 10 } },
    audio: false,
    selfBrowserSurface: 'exclude',
  });
}

$('share').addEventListener('click', async () => {
  if (video.srcObject) return stopSharing();
  if (!tracker) return;
  try {
    await startStream(await makeStream());
  } catch (err) {
    if (err.name !== 'NotAllowedError') setStatus('error', t('status.captureFailed', { message: err.message }));
  }
});
$('rescan').addEventListener('click', () => tracker?.reset());
$('clearArea').addEventListener('click', () => setArea(null));

const CAL_KEY = 'genshin-map.calibration';
function applyCalibration(save = true) {
  const cal = { dx: +$('dx').value, dy: +$('dy').value, scale: +$('scale').value };
  $('dxOut').textContent = cal.dx;
  $('dyOut').textContent = cal.dy;
  $('scaleOut').textContent = cal.scale.toFixed(2);
  if (tracker) {
    tracker.calibration = cal;
    tracker.layout = $('layout').value;
  }
  if (save) localStorage.setItem(CAL_KEY, JSON.stringify({ ...cal, layout: $('layout').value }));
}
function restoreCalibration() {
  try {
    const saved = JSON.parse(localStorage.getItem(CAL_KEY) ?? 'null');
    if (!saved) return;
    for (const key of ['dx', 'dy', 'scale']) if (Number.isFinite(saved[key])) $(key).value = saved[key];
    if (saved.layout === 'controller' || saved.layout === 'keyboard') $('layout').value = saved.layout;
  } catch {}
}
for (const id of ['dx', 'dy', 'scale', 'layout']) $(id).addEventListener('input', () => applyCalibration());

// ---------- switching maps ----------
const mapSelect = $('mapSelect');

// Events from the old tracker (e.g. a last step still in flight) must not touch the new map's state.
const forTracker = (target, fn) => (e) => {
  if (tracker === target) fn(e);
};

function fitCamera() {
  cam.x = map.canvas.width / 2;
  cam.y = map.canvas.height / 2;
  const fit = Math.min(view.clientWidth / map.canvas.width, view.clientHeight / map.canvas.height) * 0.9;
  cam.zoom = Math.max(0.05, Math.min(1, fit));
}

function setBusy(busy) {
  loadingMap = busy;
  mapSelect.disabled = busy;
  $('share').disabled = busy || !tracker;
  $('rescan').disabled = busy || !tracker || !video.srcObject;
  if (busy) $('clearArea').disabled = true;
}

async function switchMap(id) {
  if (!mapList.some((m) => m.id === id)) id = 'teyvat';
  const token = ++switchToken;
  const name = mapName(id);
  activeId = id;
  mapSelect.value = id;
  localStorage.setItem(MAP_KEY, id);
  view.setAttribute('aria-label', t('map.ariaNamed', { name }));

  // The old tracker is closed together with its worker (frees WASM memory); the video stream stays.
  const hadDemoStream = demoMode && !replayMode && video.srcObject;
  tracker?.dispose();
  tracker = null;
  if (hadDemoStream) {
    video.srcObject.getTracks().forEach((track) => track.stop());
    video.srcObject = null;
    $('share').textContent = shareText();
  }
  map = null;
  fix = null;
  trail = [];
  floorView = null;
  area = null;
  areaDraft = null;
  for (const id2 of ['score', 'pos', 'game', 'level']) $(id2).textContent = '—';
  $('preview').getContext('2d').clearRect(0, 0, 150, 150);
  setBusy(true);
  setStatus('idle', t('map.loading', { name }));
  postEmptyPosition(id);
  requestDraw();

  let next = null;
  try {
    const loaded = await loadMap(id);
    if (token !== switchToken) return;
    next = new Tracker(loaded);
    next.addEventListener('status', forTracker(next, onStatus));
    next.addEventListener('areaused', forTracker(next, onAreaUsed));
    tracker = next; // from now on this tracker's events are accepted
    map = loaded;
    fitCamera();
    requestDraw();
    restoreCalibration();
    applyCalibration(false);
    await next.init();
    if (token !== switchToken) return; // race: the next switch will dispose it
    try {
      const saved = JSON.parse(localStorage.getItem(areaKey(id)) ?? 'null');
      if (saved && [saved.x, saved.y, saved.r].every(Number.isFinite)) setArea(saved, false);
    } catch {}
    setBusy(false);
    setStatus('idle', idleText());
    if (hadDemoStream) await startStream(await makeStream());
    else if (video.srcObject) {
      tracker.start(video);
      $('share').textContent = t('btn.stop');
    }
  } catch (err) {
    if (token !== switchToken) {
      next?.dispose();
      return;
    }
    if (tracker === next) tracker = null;
    next?.dispose();
    map = null;
    setBusy(false);
    setStatus('error', err.message);
    requestDraw();
  }
}

// Map picked on the interactive map site, reported by the extension. We react only when the
// reported map changes, so a map chosen by hand here is not overridden every second.
let lastSiteMap = null;
onSiteMap((id) => {
  if (!mapList.some((m) => m.id === id) || id === lastSiteMap) return;
  lastSiteMap = id;
  if (id !== activeId) switchMap(id);
});

// ---------- extension status, language, links ----------
function renderExtension() {
  const el = $('ext');
  const { connected, version } = extensionState();
  const state = connected ? 'on' : 'off';
  if (el.dataset.state === state && el.dataset.version === version && el.childNodes.length) return;
  el.dataset.state = state;
  el.dataset.version = version;
  el.textContent = '';
  if (connected) {
    el.textContent = t('ext.on', { version });
    return;
  }
  const link = document.createElement('a');
  link.href = `${REPO_URL}#install`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = t('ext.get');
  el.append(`${t('ext.off')} `, link, `. ${t('ext.why')}`);
}

function setupChrome() {
  applyI18n();
  $('share').textContent = shareText();
  $('source').href = REPO_URL;
  const langSelect = $('lang');
  for (const [id, name] of Object.entries(LANGS)) langSelect.add(new Option(name, id));
  langSelect.value = lang;
  langSelect.addEventListener('change', () => setLang(langSelect.value));
  renderExtension();
  setInterval(renderExtension, 2000);
}

// ---------- start ----------
setupChrome();
resize();
try {
  const list = await fetch('maps/index.json')
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  if (Array.isArray(list)) {
    const valid = list.filter((m) => m && typeof m.id === 'string' && /^[a-z0-9-]+$/.test(m.id));
    if (valid.length) mapList = valid.map((m) => ({ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }));
  }
  for (const m of mapList) mapSelect.add(new Option(m.name, m.id));
  mapSelect.addEventListener('change', () => switchMap(mapSelect.value));
  window.__app = {
    get tracker() {
      return tracker;
    },
    get map() {
      return map;
    },
    minimapRect,
    getFix: () => fix,
    switchMap,
  };
  await switchMap(localStorage.getItem(MAP_KEY) ?? 'teyvat');
} catch (err) {
  setStatus('error', err.message);
}
