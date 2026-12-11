/* Worker: holds the search map and runs the matching engine (engine.js) off the page thread. */
importScripts('vendor/opencv.js', 'engine.js');

let cvReady = null;
let engine = null;
let config = null; // { meta, floors, waypoints }
let mapPixels = null; // the whole search map, RGB

// Note: the Emscripten module has its own .then(), so it must NOT be returned from an async function
// or awaited (infinite loop) — we only wait for onRuntimeInitialized.
function loadCv() {
  cvReady ??= new Promise((resolve) => {
    if (self.cv.Mat) resolve();
    else self.cv.onRuntimeInitialized = () => resolve();
  }).then(() => undefined);
  return cvReady;
}

// Underground floor image as RGBA (the file is already the size of its rectangle on the map).
async function loadFloor(id) {
  const res = await fetch(`maps/${config.meta.id}/floors/${id}.webp`);
  if (!res.ok) return null;
  const bitmap = await createImageBitmap(await res.blob());
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  return { data, width, height };
}

async function init(data) {
  await loadCv();
  config = { meta: data.meta, floors: data.floors, waypoints: data.waypoints };
  return true;
}

// The map arrives in horizontal RGBA strips (lower memory peaks than one huge image).
async function mapStrip({ pixels, y, width, height, last }) {
  if (y === 0) mapPixels = new Uint8Array(width * height * 3);
  const src = pixels.data;
  let o = y * width * 3;
  for (let i = 0; i < src.length; i += 4) {
    mapPixels[o] = src[i];
    mapPixels[o + 1] = src[i + 1];
    mapPixels[o + 2] = src[i + 2];
    o += 3;
  }
  if (last) {
    engine = self.createEngine(self.cv, {
      ...config,
      map: { data: mapPixels, width, height },
      loadFloor,
    });
    // We wait for the floors: without them the teleport search cannot see the underground, and loading them
    // "in the background" between tracking steps would take minutes.
    await engine.warm();
  }
  return true;
}

const need = () => {
  if (!engine) throw new Error('map not loaded yet');
  return engine;
};

const handlers = {
  init,
  mapStrip,
  tick: ({ minimap, input }) => need().tick(minimap, input),
  reset: () => (need().reset(), true),
  setArea: ({ area }) => (need().setArea(area), true),
};

self.onmessage = async ({ data }) => {
  try {
    self.postMessage({ id: data.id, result: await handlers[data.type](data) });
  } catch (err) {
    let message = String(err?.message ?? err);
    if (typeof err === 'number') {
      try {
        message = self.cv.exceptionFromPtr(err).msg;
      } catch {}
    }
    self.postMessage({ id: data.id, error: message });
  }
};
