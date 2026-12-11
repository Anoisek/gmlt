// Shared backend of the Node tools: loads OpenCV, the map and floors, creates the engine (public/engine.js).
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const ROOT = path.resolve(__dirname, '..');
const MAPS_ROOT = path.join(ROOT, 'public/maps');
const MAPS = path.join(MAPS_ROOT, 'teyvat'); // backward compatibility: the default map

/** Map id from the arguments (--map=id), default teyvat; an unknown id → a readable error listing the maps. */
function mapIdFromArgs(argv) {
  const a = argv.find((x) => x.startsWith('--map='));
  const id = a ? a.slice(6) : 'teyvat';
  const known = JSON.parse(fs.readFileSync(path.join(MAPS_ROOT, 'index.json'), 'utf8')).map((m) => m.id);
  if (!known.includes(id)) {
    console.error(`Unknown map "${id}". Known maps: ${known.join(', ')}`);
    process.exit(2);
  }
  return id;
}

/** Simulation source mosaic file for a map (Teyvat: sim-source.webp, others: sim-source-<id>.webp). */
function simSourceFile(mapId = 'teyvat') {
  return path.join(ROOT, 'tile-cache', mapId === 'teyvat' ? 'sim-source.webp' : `sim-source-${mapId}.webp`);
}

// Note: the OpenCV (Emscripten) module has its own .then(), so it must not be returned from an async function
// or awaited — that is why it always travels wrapped in a plain object.
async function loadCv() {
  const cv = require('@techstark/opencv-js');
  await new Promise((resolve) => (cv.Mat ? resolve() : (cv.onRuntimeInitialized = () => resolve())));
  return { cv };
}

function loadEngineFactory() {
  const src = fs.readFileSync(path.join(ROOT, 'public/engine.js'), 'utf8');
  const mod = { exports: {} };
  new Function('module', 'self', src)(mod, undefined);
  return mod.exports;
}

async function rawRgb(file) {
  const { data, info } = await sharp(file, { limitInputPixels: false }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

async function rawRgba(file) {
  const { data, info } = await sharp(file, { limitInputPixels: false }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
}

/** Creates an engine on the data from public/maps/<mapId>. options are passed to the engine (e.g. { gates: false }). */
async function createWorld(options = {}, mapId = 'teyvat') {
  const MAPS = path.join(MAPS_ROOT, mapId);
  const { cv } = await loadCv();
  const createEngine = loadEngineFactory();
  const meta = JSON.parse(fs.readFileSync(path.join(MAPS, 'meta.json'), 'utf8'));
  const floors = JSON.parse(fs.readFileSync(path.join(MAPS, 'floors.json'), 'utf8'));
  const waypoints = JSON.parse(fs.readFileSync(path.join(MAPS, 'waypoints.json'), 'utf8'));
  const map = await rawRgb(path.join(MAPS, meta.file));
  const floorCache = new Map();
  const loadFloor = (id) => {
    if (!floorCache.has(id)) floorCache.set(id, rawRgba(path.join(MAPS, 'floors', `${id}.webp`)).catch(() => null));
    return floorCache.get(id);
  };
  const env = { meta, map, floors, waypoints, loadFloor, options };
  return { cv, createEngine, env, meta, floors, waypoints, map, loadFloor, newEngine: (o) => createEngine(cv, { ...env, options: { ...options, ...o } }) };
}

module.exports = { ROOT, MAPS, mapIdFromArgs, simSourceFile, createWorld, rawRgb, rawRgba, loadCv, loadEngineFactory };
