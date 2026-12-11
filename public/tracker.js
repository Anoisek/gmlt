// Player position tracking: minimap crop from the shared screen -> matching engine in a worker
// (engine.js). This file only crops the minimap out of the frame and turns the result into events for the page.
// Positions: "search" = search-map pixels, "full" = pixels of the full HoYoLAB map grid.

const ASPECTS = [16 / 9, 16 / 10, 4 / 3];
// Minimap position in the game UI as fractions of the image WIDTH (the UI scales from the top-left corner).
const LAYOUTS = {
  keyboard: { cx: 0.0877, cy: 0.0654, scale: 0.175 },
  controller: { cx: 0.1089, cy: 0.0705, scale: 0.146 },
};
const INNER = 0.45; // we crop the square inscribed in the minimap circle

export function minimapRect(width, height, layout, cal) {
  const aspect = ASPECTS.find((r) => Math.abs(r - width / height) <= 0.08) ?? width / height;
  const top = height - width / aspect; // e.g. a window title bar above the game image
  const l = LAYOUTS[layout] ?? LAYOUTS.keyboard;
  const side = Math.max(16, Math.round(l.scale * INNER * width * cal.scale));
  return {
    x: Math.round(l.cx * width + cal.dx - side / 2),
    y: Math.round(top + l.cy * width + cal.dy - side / 2),
    side,
  };
}

class Matcher {
  constructor() {
    this.worker = new Worker('matcher.worker.js');
    this.pending = new Map();
    this.nextId = 1;
    this.worker.onmessage = ({ data }) => {
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data.result);
    };
    this.worker.onerror = (e) => {
      for (const entry of this.pending.values()) entry.reject(new Error(e.message || 'worker crashed'));
      this.pending.clear();
    };
  }
  /** Terminates the worker (frees WASM/OpenCV memory) and rejects pending calls. */
  dispose() {
    this.worker.terminate();
    for (const entry of this.pending.values()) entry.reject(new Error('tracker closed'));
    this.pending.clear();
  }
  call(type, payload = {}, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...payload }, transfer);
    });
  }
}

export class Tracker extends EventTarget {
  /** @param {{canvas: HTMLCanvasElement, meta: object}} map search map drawn on a canvas */
  constructor(map) {
    super();
    this.map = map;
    this.mapCtx = map.canvas.getContext('2d', { willReadFrequently: true });
    this.matcher = new Matcher();
    this.cropCanvas = document.createElement('canvas');
    this.cropCtx = this.cropCanvas.getContext('2d', { willReadFrequently: true });
    this.layout = 'keyboard';
    this.calibration = { dx: 0, dy: 0, scale: 1 };
    this.intervalMs = 500;
    this.k = 1; // crop scale relative to the map (demo mode draws the minimap at this scale)
    this.video = null;
    this.timer = null;
    this.busy = false;
    this.ready = false;
    this.disposed = false;
    this.floors = new Map(); // underground floors: id ->{id, group, name, x, y, w, h}
    this.floorBitmaps = new Map(); // id -> Promise<ImageBitmap|null>
    this.aim = null;
    this.rescan = false;
    this.debug = null; // details of the last step (for diagnostics)
  }

  async init() {
    const json = (url) =>
      fetch(url)
        .then((res) => (res.ok ? res.json() : []))
        .catch(() => []);
    const [waypoints, floors] = await Promise.all([json(`maps/${this.map.meta.id}/waypoints.json`), json(`maps/${this.map.meta.id}/floors.json`)]);
    for (const floor of floors) this.floors.set(floor.id, floor);
    await this.matcher.call('init', { meta: this.map.meta, floors, waypoints });
    const { width, height } = this.map.canvas;
    const STRIP = 512;
    for (let y = 0; y < height; y += STRIP) {
      const rows = Math.min(STRIP, height - y);
      const pixels = this.mapCtx.getImageData(0, y, width, rows);
      await this.matcher.call('mapStrip', { pixels, y, width, height, last: y + rows >= height }, [pixels.data.buffer]);
    }
    this.ready = true;
  }

  /** Restricts from-scratch search to a circle (search-map pixels); null removes the restriction. */
  setArea(area) {
    this.aim = null;
    if (this.ready) this.matcher.call('setArea', { area: area ?? null }).catch(() => {});
  }

  /** Forgets the position — the next step searches from scratch. */
  reset() {
    this.aim = null;
    this.rescan = false;
    if (this.ready) this.matcher.call('reset').catch(() => {});
  }

  /** Manual hint: "I am roughly here" (search-map pixels). */
  aimAt(x, y) {
    this.aim = { x, y };
  }

  start(video) {
    this.stop();
    this.video = video;
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.tick();
  }

  /** Full shutdown (map change): stops tracking and terminates the worker; the video stream stays. */
  dispose() {
    this.disposed = true;
    this.ready = false;
    clearInterval(this.timer);
    this.timer = null;
    this.video = null;
    this.matcher.dispose();
    for (const bitmap of this.floorBitmaps.values()) bitmap.then((b) => b?.close()).catch(() => {});
    this.floorBitmaps.clear();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.video = null;
    this.reset();
  }

  captureMinimap() {
    const video = this.video;
    if (!video?.videoWidth) return null;
    const rect = minimapRect(video.videoWidth, video.videoHeight, this.layout, this.calibration);
    const { cropCanvas: c, cropCtx: ctx } = this;
    if (c.width !== rect.side) c.width = c.height = rect.side;
    ctx.drawImage(video, rect.x, rect.y, rect.side, rect.side, 0, 0, rect.side, rect.side);
    return ctx.getImageData(0, 0, rect.side, rect.side);
  }

  floorBitmap(id) {
    let bitmap = this.floorBitmaps.get(id);
    if (!bitmap) {
      bitmap = fetch(`maps/${this.map.meta.id}/floors/${id}.webp`)
        .then((res) => (res.ok ? res.blob().then(createImageBitmap) : null))
        .catch(() => null);
      this.floorBitmaps.set(id, bitmap);
    }
    return bitmap;
  }

  async tick() {
    if (this.busy || !this.ready) return;
    const minimap = this.captureMinimap();
    if (!minimap) return;
    this.busy = true;
    const input = { aim: this.aim, rescan: this.rescan };
    this.aim = null;
    this.rescan = false;
    try {
      const result = await this.matcher.call('tick', { minimap, input }, [minimap.data.buffer]);
      if (!this.video || this.disposed) return; // stopped in the meantime
      this.debug = result.debug ?? null;
      if (result.areaUsed) this.emit('areaused');
      if (result.quiet) return; // a single frame without a minimap — change nothing yet
      this.emit('status', {
        state: result.state,
        mode: result.mode,
        value: result.value,
        fix: result.fix && this.toFix(result.fix),
      });
    } catch (err) {
      if (this.disposed) return;
      console.warn('tick failed', err);
      this.emit('status', { state: 'error', message: err.message });
    } finally {
      this.busy = false;
    }
  }

  toFix(fix) {
    const { origin } = this.map.meta;
    return {
      search: fix.search, // search-map pixels (for drawing)
      full: fix.full, // full HoYoLAB grid pixels
      game: { x: fix.full.x - origin[0], y: fix.full.y - origin[1] }, // HoYoLAB marker coordinate system
      zoom: fix.zoom,
      floor: fix.floorId != null ? (this.floors.get(fix.floorId) ?? null) : null, // underground floor or null
      value: fix.value,
      k: this.k,
    };
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
