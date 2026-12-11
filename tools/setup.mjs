// One-time asset preparation:
//  1. OpenCV.js (WASM, from the npm package) -> public/vendor/opencv.js
//  2. Current maps from HoYoLAB (detail_v2 description, 256 px tiles) -> a "search map" of each one
//     at 7/22 scale: public/maps/<id>/search.webp + meta.json, and the map list public/maps/index.json
// Usage: node tools/setup.mjs            — all maps
//        node tools/setup.mjs --missing  — only maps that are not on disk yet
//        node tools/setup.mjs --map=enkanomiya,chasm
// Full-resolution tiles (for cities) are fetched by the server itself, on demand — see server.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Game maps: id = directory name in public/maps, hoyolab = map number in HoYoLAB, engine = engine
// settings specific to the map (described in public/engine.js). Maps other than Teyvat are small, sit on a
// black background, have no cities and have large uniform or repetitive areas (sea, border, the Frost Moon
// grid) where the minimap matches in many places at once. Hence: no city zoom, the void does not
// take part in matching, from-scratch search only on teleports and within a given area,
// and a match with a "lookalike" right next to it is rejected (better "unknown" than a wrong position).
const SMALL = { cityZoom: false, townZoom: false, voidMask: true, globalScan: false, aliasGuard: true, scanMin: 0.7 };
const MAPS = [
  { id: 'teyvat', hoyolab: 2, name: 'Teyvat' },
  { id: 'enkanomiya', hoyolab: 7, name: 'Enkanomiya', engine: SMALL },
  { id: 'chasm', hoyolab: 9, name: 'The Chasm: Underground Mines', engine: SMALL },
  { id: 'bygone-eras', hoyolab: 34, name: 'Sea of Bygone Eras', engine: SMALL },
  { id: 'sacred-mountain', hoyolab: 36, name: 'Ancient Sacred Mountain', engine: SMALL },
  { id: 'temple-of-space', hoyolab: 37, name: 'Temple of Space', engine: SMALL },
  { id: 'frost-moon', hoyolab: 40, name: 'Frost Moon', engine: SMALL },
];
const API = 'https://sg-public-api-static.hoyolab.com/common/map_user/ys_obc';
const apiUrl = (pathname, mapId) => `${API}/${pathname}?map_id=${mapId}&app_sn=ys_obc&lang=en-us`;
// Places where the player lands after a teleport: Statue of The Seven (2), teleport waypoint (3),
// domain (154) and special points of individual regions (e.g. 518 = Snezhnaya Meeting Point).
const WAYPOINT_LABELS = [2, 3, 154, 192, 319, 338, 517, 518, 658, 659, 685, 686, 693, 761, 830, 831];
const TILE_HOST = 'https://act-webstatic.hoyoverse.com/map_manage/map';
// Small maps reach the image edge — we add a black margin so the minimap window fits inside the map.
const MARGIN = 512;
const TILE = 256;
// The search map is assembled from N1 tiles (1/2 of full resolution) and downscaled to 7/22:
// the minimap template is then ~83 px (world) and ~24 px (cities), which is enough for a reliable match.
const LEVEL = 'N1';
const LEVEL_SCALE = 0.5;
const SEARCH_SCALE = 7 / 22;
const ALIGN = 512; // alignment of the map area in full-resolution pixels
const UA = { 'User-Agent': 'Mozilla/5.0' };

async function download(url) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const res = await fetch(url, { headers: UA });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (attempt >= 3) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

async function setupOpenCv() {
  const out = path.join(ROOT, 'public/vendor/opencv.js');
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'node_modules/@techstark/opencv-js/dist/opencv.js'), out);
  console.log('opencv.js: copied from node_modules');
}

async function setupMap(entry) {
  const dir = path.join(ROOT, 'public/maps', entry.id);
  const TILE_BASE = `${TILE_HOST}/${entry.hoyolab}`;
  await fs.mkdir(dir, { recursive: true });
  console.log(`${entry.id}: downloading description from HoYoLAB…`);
  const info = JSON.parse((await download(apiUrl('v3/map/info', entry.hoyolab))).toString('utf8'));
  if (info.retcode !== 0) throw new Error(`HoYoLAB: ${info.message}`);
  const raw = info.data.info.detail_v2;
  const detail = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const { total_size: total, padding, original_map_size: size, origin, map_version: version } = detail;

  // Rectangle with the actual map (the rest of the grid is empty margin), in full-resolution pixels.
  const rect = {
    x: Math.floor(padding[0] / ALIGN) * ALIGN,
    y: Math.floor(padding[1] / ALIGN) * ALIGN,
  };
  rect.w = Math.ceil((padding[0] + size[0]) / ALIGN) * ALIGN - rect.x;
  rect.h = Math.ceil((padding[1] + size[1]) / ALIGN) * ALIGN - rect.y;
  if (entry.id !== 'teyvat') {
    rect.x -= MARGIN;
    rect.y -= MARGIN;
    rect.w += 2 * MARGIN;
    rect.h += 2 * MARGIN;
  }

  // Mosaic of N1 tiles in memory (raw RGB), then a single downscale to the search map.
  const left = rect.x * LEVEL_SCALE;
  const top = rect.y * LEVEL_SCALE;
  const mosaicW = rect.w * LEVEL_SCALE;
  const mosaicH = rect.h * LEVEL_SCALE;
  const mosaic = Buffer.alloc(mosaicW * mosaicH * 3);

  const jobs = [];
  for (let ty = Math.floor(top / TILE); ty * TILE < top + mosaicH; ty += 1)
    for (let tx = Math.floor(left / TILE); tx * TILE < left + mosaicW; tx += 1) {
      // Outside the map grid (margin) there are no tiles — black stays.
      const inside = tx >= 0 && ty >= 0 && tx * TILE < total[0] * LEVEL_SCALE && ty * TILE < total[1] * LEVEL_SCALE;
      if (inside) jobs.push({ tx, ty });
    }
  const totalJobs = jobs.length;
  let done = 0;
  const worker = async () => {
    for (let job = jobs.pop(); job; job = jobs.pop()) {
      const data = await download(`${TILE_BASE}/${version}/${job.tx}_${job.ty}_${LEVEL}.webp`);
      done += 1;
      process.stdout.write(`\r${entry.id}: tiles ${done}/${totalJobs}`);
      if (data.length < 100) continue; // empty tile
      const pixels = await sharp(data).flatten({ background: '#000000' }).removeAlpha().raw().toBuffer();
      // Tiles on the area edge are clipped to its bounds.
      const x0 = Math.max(job.tx * TILE, left);
      const y0 = Math.max(job.ty * TILE, top);
      const x1 = Math.min((job.tx + 1) * TILE, left + mosaicW);
      const y1 = Math.min((job.ty + 1) * TILE, top + mosaicH);
      for (let y = y0; y < y1; y += 1) {
        const from = ((y - job.ty * TILE) * TILE + (x0 - job.tx * TILE)) * 3;
        pixels.copy(mosaic, ((y - top) * mosaicW + (x0 - left)) * 3, from, from + (x1 - x0) * 3);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  process.stdout.write('\n');

  const width = Math.round(rect.w * SEARCH_SCALE);
  const height = Math.round(rect.h * SEARCH_SCALE);
  const rawInput = { raw: { width: mosaicW, height: mosaicH, channels: 3 }, limitInputPixels: false };
  await sharp(mosaic, rawInput)
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
    .webp({ quality: 92 })
    .toFile(path.join(dir, 'search.webp'));
  // Mosaic at 1/2 resolution — the source of the "real" minimap for simulations (tools/simulate.cjs).
  const cache = path.join(ROOT, 'tile-cache');
  await fs.mkdir(cache, { recursive: true });
  const simName = entry.id === 'teyvat' ? 'sim-source.webp' : `sim-source-${entry.id}.webp`;
  await sharp(mosaic, rawInput).webp({ quality: 90 }).toFile(path.join(cache, simName));

  const meta = {
    id: entry.id,
    name: entry.name,
    hoyolab: entry.hoyolab,
    file: 'search.webp',
    width,
    height,
    searchScale: SEARCH_SCALE,
    rect, // position of the search map in the full-resolution grid
    fullSize: total,
    origin, // grid pixel corresponding to (0,0) of the HoYoLAB marker coordinates
    mapVersion: version,
    tileSize: TILE,
    minimapSpan: 260, // how many full-map pixels the cropped minimap center covers
  };
  if (entry.engine) meta.engine = entry.engine;
  await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  await fs.rm(path.join(dir, 'tiles'), { recursive: true, force: true }); // tiles of the old map version

  // Places where the player lands after a teleport — the tracker checks them first.
  const points = JSON.parse((await download(apiUrl('v1/map/point/list', entry.hoyolab))).toString('utf8'));
  if (points.retcode !== 0) throw new Error(`HoYoLAB: ${points.message}`);
  // [x, y, floor] in full-grid pixels; floor 0 = surface, otherwise the underground floor id.
  const waypoints = points.data.point_list
    .filter((p) => WAYPOINT_LABELS.includes(p.label_id))
    .map((p) => [Math.round(p.x_pos + origin[0]), Math.round(p.y_pos + origin[1]), p.point_group?.floor_id ?? 0]);
  await setupFloors(dir, origin, entry);
  await fs.writeFile(path.join(dir, 'waypoints.json'), JSON.stringify(waypoints));
  console.log(`${entry.id}: ${waypoints.length} teleport points, ${width}x${height} saved (version ${version})`);
}

// Underground: each group has floors, and a floor is an image overlaid on the map in the given rectangle.
async function setupFloors(dir, origin, entry) {
  const groups = JSON.parse((await download(apiUrl('v2/map/point_group', entry.hoyolab))).toString('utf8'));
  if (groups.retcode !== 0) throw new Error(`HoYoLAB: ${groups.message}`);
  const floorDir = path.join(dir, 'floors');
  await fs.mkdir(floorDir, { recursive: true });
  const floors = [];
  for (const group of groups.data.list)
    for (const floor of group.floors) {
      const o = floor.overlay;
      if (!o?.url) continue;
      floors.push({
        id: floor.id,
        group: group.id,
        name: floor.floor_name,
        x: Math.round(o.l_x + origin[0]),
        y: Math.round(o.l_y + origin[1]),
        w: Math.round(o.r_x - o.l_x),
        h: Math.round(o.r_y - o.l_y),
        url: o.url,
      });
    }
  const jobs = [...floors];
  let done = 0;
  const worker = async () => {
    for (let floor = jobs.pop(); floor; floor = jobs.pop()) {
      const file = path.join(floorDir, `${floor.id}.webp`);
      // We save the image right away at the size of its rectangle on the map (1 px = 1 px of the full grid).
      await sharp(await download(floor.url))
        .resize(floor.w, floor.h, { fit: 'fill' })
        .webp({ quality: 90, alphaQuality: 90 })
        .toFile(file);
      done += 1;
      process.stdout.write(`\r${entry.id}: underground ${done}/${floors.length}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (floors.length) process.stdout.write('\n');
  await fs.writeFile(
    path.join(dir, 'floors.json'),
    JSON.stringify(floors.map(({ url, ...floor }) => floor)),
  );
}

const args = process.argv.slice(2);
const only = args.find((a) => a.startsWith('--map='))?.slice(6).split(',');
const unknown = (only ?? []).filter((id) => !MAPS.some((m) => m.id === id));
if (unknown.length) throw new Error(`unknown map: ${unknown.join(', ')} (known: ${MAPS.map((m) => m.id).join(', ')})`);
const exists = (file) => fs.access(file).then(() => true, () => false);

await setupOpenCv();
await fs.mkdir(path.join(ROOT, 'public/maps'), { recursive: true });
// Map list for the page: [{ id, name }] in display order.
await fs.writeFile(path.join(ROOT, 'public/maps/index.json'), JSON.stringify(MAPS.map(({ id, name }) => ({ id, name })), null, 2));
for (const entry of MAPS) {
  if (only && !only.includes(entry.id)) continue;
  if (args.includes('--missing') && (await exists(path.join(ROOT, 'public/maps', entry.id, 'meta.json')))) continue;
  await setupMap(entry);
}
