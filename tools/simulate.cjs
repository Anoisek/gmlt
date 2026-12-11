// Simulation: does the engine (public/engine.js) find the correct position everywhere on the map?
// Generates a synthetic minimap (from a mosaic of 1/2-resolution tiles + floor images) with a player arrow,
// view cone, icons, noise and a slight scale error, feeds it to the engine and compares with the ground truth.
//
//   node tools/simulate.cjs teleport            every teleport: from-scratch search after teleporting
//   node tools/simulate.cjs surface             grid of surface points: hint + walk
//   node tools/simulate.cjs floors              every underground floor: hint + walk, descent from the surface
//   options: --scratch (no hint: search from scratch)  --stride=30 (walk: step length)  --radius=120 (teleport: how far from the teleport the player stands)  --shard=i/n  --limit=N  --seed=1  --grid=120  --zoom=city|town|1.6  --switch=1.6 (zoom change during the walk)  --out=file.json  --map=id (map from public/maps/index.json, default teyvat)  --set.key=value
const fs = require('fs');
const path = require('path');
const { createWorld, rawRgb, mapIdFromArgs, simSourceFile } = require('./simlib.cjs');

const args = process.argv.slice(2);
const test = args.find((a) => !a.startsWith('--')) ?? 'teleport';
// --flag=value or just --flag (then the value is 'true')
const flags = Object.fromEntries(
  args.filter((a) => a.startsWith('--')).map((a) => {
    const [key, ...rest] = a.slice(2).split('=');
    return [key, rest.length ? rest.join('=') : 'true'];
  }),
);
const MAP_ID = mapIdFromArgs(args);
const engineOptions = {};
for (const [k, v] of Object.entries(flags)) {
  if (!k.startsWith('set.')) continue;
  engineOptions[k.slice(4)] = v === 'true' ? true : v === 'false' ? false : Number.isNaN(Number(v)) ? v : Number(v);
}
const [shard, shards] = (flags.shard ?? '0/1').split('/').map(Number);
const LIMIT = Number(flags.limit ?? Infinity);
// Side of the minimap crop: 130 px = native sharpness of the source (1/2 tiles); 202 px corresponds to a 2560 px screen.
const CROP = Number(flags.crop ?? 130);
const CITY = 3.4;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --jobs=N: runs N parallel processes (shards) and sums up the results.
async function runJobs(jobs) {
  const { spawn } = require('child_process');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sim-'));
  const rest = args.filter((a) => !a.startsWith('--jobs=') && !a.startsWith('--shard=') && !a.startsWith('--out='));
  const parts = await Promise.all(
    Array.from({ length: jobs }, (_, i) => {
      const out = path.join(dir, `${i}.json`);
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [__filename, ...rest, `--shard=${i}/${jobs}`, `--out=${out}`], { stdio: ['ignore', 'ignore', 'inherit'] });
        child.on('exit', (code) => (code === 0 ? resolve(JSON.parse(fs.readFileSync(out, 'utf8'))) : reject(new Error(`shard ${i}: exit code ${code}`))));
      });
    }),
  );
  fs.rmSync(dir, { recursive: true, force: true });
  const stats = {};
  let cases = 0;
  const failures = [];
  for (const part of parts) {
    cases += part.summary.cases;
    for (const [k, v] of Object.entries(part.summary.stats)) stats[k] = (stats[k] ?? 0) + v;
    failures.push(...part.failures);
  }
  const summary = { test, map: MAP_ID, options: engineOptions, cases, seconds: Math.max(...parts.map((p) => p.summary.seconds)), stats };
  console.log(JSON.stringify(summary));
  for (const f of failures.slice(0, Number(flags.show ?? 25))) console.log(`  ${f.kind.padEnd(12)} truth ${f.truth.padEnd(22)} result ${f.got.padEnd(34)} ${f.extra}`);
  if (flags.out) fs.writeFileSync(flags.out, JSON.stringify({ summary, failures }));
}

async function main() {
  if (flags.jobs) return runJobs(Number(flags.jobs));
  const world = await createWorld(engineOptions, MAP_ID);
  const { meta, floors, waypoints, createEngine } = world;
  const { FLOOR_STEP, FLOOR_STEP_DEFAULT } = createEngine.constants;
  const source = await rawRgb(simSourceFile(MAP_ID));
  const SRC = source.width / meta.rect.w; // source px per full-grid px (0.5)
  const floorById = new Map(floors.map((f) => [f.id, f]));
  const floorPixels = new Map();
  for (const f of floors) floorPixels.set(f.id, null);
  const getFloor = async (id) => {
    if (!floorPixels.get(id)) floorPixels.set(id, await world.loadFloor(id));
    return floorPixels.get(id);
  };
  const stepOf = (floorId) => (floorId ? (FLOOR_STEP[floorId] ?? FLOOR_STEP_DEFAULT) : 1);

  // --zoom=city | town | number (e.g. 1.6 = 1.6x zoom)
  const zoomStep = (z) => (z === 'city' ? 1 / CITY : z === 'town' ? 1 / createEngine.constants.TOWN : 1 / Number(z));

  // ---------- minimap generator ----------
  function surfaceAt(fx, fy, out) {
    const x = (fx - meta.rect.x) * SRC - 0.5;
    const y = (fy - meta.rect.y) * SRC - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    if (x0 < 0 || y0 < 0 || x0 + 1 >= source.width || y0 + 1 >= source.height) {
      out[0] = out[1] = out[2] = 0;
      return;
    }
    const ax = x - x0;
    const ay = y - y0;
    const i = (y0 * source.width + x0) * 3;
    const j = i + source.width * 3;
    const d = source.data;
    for (let c = 0; c < 3; c += 1)
      out[c] = (d[i + c] * (1 - ax) + d[i + 3 + c] * ax) * (1 - ay) + (d[j + c] * (1 - ax) + d[j + 3 + c] * ax) * ay;
  }

  function floorAt(img, floor, fx, fy, out) {
    const x = fx - floor.x - 0.5;
    const y = fy - floor.y - 0.5;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    out[3] = 0;
    if (x0 < 0 || y0 < 0 || x0 + 1 >= img.width || y0 + 1 >= img.height) return;
    const ax = x - x0;
    const ay = y - y0;
    const i = (y0 * img.width + x0) * 4;
    const j = i + img.width * 4;
    const d = img.data;
    for (let c = 0; c < 4; c += 1)
      out[c] = (d[i + c] * (1 - ax) + d[i + 4 + c] * ax) * (1 - ay) + (d[j + c] * (1 - ax) + d[j + 4 + c] * ax) * ay;
  }

  /** truth: { x, y (full-grid px), floorId | null, step (zoom) }. */
  async function render(truth, rng) {
    const n = CROP;
    const data = new Uint8ClampedArray(n * n * 4);
    const span = meta.minimapSpan * truth.step * (1 + (rng() - 0.5) * 0.04); // scale error up to ±2%
    const floor = truth.floorId ? floorById.get(truth.floorId) : null;
    const img = floor ? await getFloor(floor.id) : null;
    const gain = 0.9 + rng() * 0.2;
    const lift = (rng() - 0.5) * 16;
    const tint = [1 + (rng() - 0.5) * 0.06, 1 + (rng() - 0.5) * 0.06, 1 + (rng() - 0.5) * 0.06];
    const coneAngle = rng() * Math.PI * 2;
    const arrowAngle = rng() * Math.PI * 2;
    const icons = [];
    for (let k = Math.floor(rng() * 4); k > 0; k -= 1) {
      const a = rng() * Math.PI * 2;
      const r = (0.22 + rng() * 0.25) * n;
      icons.push({ x: n / 2 + Math.cos(a) * r, y: n / 2 + Math.sin(a) * r, r: (0.035 + rng() * 0.02) * n, blue: rng() < 0.5 });
    }
    const s = [0, 0, 0];
    const f = [0, 0, 0, 0];
    for (let py = 0; py < n; py += 1)
      for (let px = 0; px < n; px += 1) {
        const fx = truth.x + ((px + 0.5) / n - 0.5) * span;
        const fy = truth.y + ((py + 0.5) / n - 0.5) * span;
        surfaceAt(fx, fy, s);
        let r = s[0];
        let g = s[1];
        let b = s[2];
        if (floor) {
          // Underground: a darkened surface with the floor image on top.
          r *= 0.45;
          g *= 0.45;
          b *= 0.45;
          floorAt(img, floor, fx, fy, f);
          const a = f[3] / 255;
          r = f[0] * a + r * (1 - a);
          g = f[1] * a + g * (1 - a);
          b = f[2] * a + b * (1 - a);
        }
        r = r * gain * tint[0] + lift;
        g = g * gain * tint[1] + lift;
        b = b * gain * tint[2] + lift;
        // view cone
        const dx = px + 0.5 - n / 2;
        const dy = py + 0.5 - n / 2;
        const dist = Math.hypot(dx, dy);
        let da = Math.atan2(dy, dx) - coneAngle;
        da = Math.atan2(Math.sin(da), Math.cos(da));
        if (Math.abs(da) < 0.6 && dist < n * 0.5) {
          r = r * 0.82 + 255 * 0.18;
          g = g * 0.82 + 255 * 0.18;
          b = b * 0.82 + 255 * 0.18;
        }
        // icons
        for (const icon of icons) {
          const d = Math.hypot(px + 0.5 - icon.x, py + 0.5 - icon.y);
          if (d > icon.r) continue;
          if (d > icon.r * 0.8) [r, g, b] = [40, 44, 56];
          else if (icon.blue && d < icon.r * 0.45) [r, g, b] = [79, 195, 247];
          else [r, g, b] = [240, 240, 240];
        }
        // player arrow (a triangle rotated by arrowAngle)
        const ux = dx * Math.cos(arrowAngle) + dy * Math.sin(arrowAngle);
        const uy = -dx * Math.sin(arrowAngle) + dy * Math.cos(arrowAngle);
        const tip = n * 0.084; // the arrow takes up ~12.5% of the central circle, as in the game
        if (ux > -tip * 0.7 && ux < tip && Math.abs(uy) < ((tip - ux) / (tip * 1.7)) * tip * 0.85) [r, g, b] = [20, 217, 239];
        const noise = () => (rng() + rng() + rng() - 1.5) * 3; // deviation ~1.5 — like after image compression
        const i = (py * n + px) * 4;
        data[i] = r + noise();
        data[i + 1] = g + noise();
        data[i + 2] = b + noise();
        data[i + 3] = 255;
      }
    return { data, width: n, height: n };
  }

  // How much "detail" is in the real minimap window (without the arrow, icons and noise): brightness deviation.
  // Below ~8 the window is practically uniform sea or void — there "unknown" is also a correct answer.
  function texture(truth) {
    const span = meta.minimapSpan * truth.step;
    const s = [0, 0, 0];
    let sum = 0;
    let sumSq = 0;
    const N = 24;
    for (let j = 0; j < N; j += 1)
      for (let i = 0; i < N; i += 1) {
        surfaceAt(truth.x + ((i + 0.5) / N - 0.5) * span, truth.y + ((j + 0.5) / N - 0.5) * span, s);
        const l = 0.3 * s[0] + 0.6 * s[1] + 0.1 * s[2];
        sum += l;
        sumSq += l * l;
      }
    return Math.sqrt(Math.max(0, sumSq / (N * N) - (sum / (N * N)) ** 2));
  }
  const FLAT = Number(flags.flat ?? 8);

  // ---------- judging ----------
  const tolerance = (step) => Math.max(12, 0.08 * meta.minimapSpan * step);
  function judge(fix, truth) {
    if (!fix) return 'none';
    const err = Math.hypot(fix.full.x - truth.x, fix.full.y - truth.y);
    return (fix.floorId ?? null) === (truth.floorId ?? null) && err <= tolerance(truth.step) ? 'ok' : 'wrong';
  }
  const brief = (fix) => (fix ? `${Math.round(fix.full.x)},${Math.round(fix.full.y)} p${fix.floorId ?? '-'} z${fix.zoom.toFixed(2)} ${(fix.value * 100).toFixed(0)}%` : '—');
  const engine = world.newEngine();
  await engine.warm();
  const I = engine.internals;
  const stats = {};
  const failures = [];
  const count = (key) => (stats[key] = (stats[key] ?? 0) + 1);
  const fail = (kind, truth, fix, extra = '') => {
    count(kind);
    failures.push({ kind, truth: `${Math.round(truth.x)},${Math.round(truth.y)} p${truth.floorId ?? '-'}`, got: brief(fix), extra });
  };
  const mine = (i) => i % shards === shard;
  const t0 = Date.now();
  let cases = 0;

  // Teleport: the player appears at a teleport, the tracker knows nothing (search from scratch).
  if (test === 'teleport') {
    const zoomCity = Boolean(flags.zoom);
    const cityStep = zoomStep(flags.zoom);
    for (let i = 0; i < waypoints.length && cases < LIMIT; i += 1) {
      if (!mine(i)) continue;
      if (flags.only && !flags.only.split(',').map(Number).includes(i)) continue;
      const [wx, wy, floorId] = waypoints[i];
      if (zoomCity && floorId) continue;
      const rng = mulberry32(Number(flags.seed ?? 1) * 100003 + i);
      const a = rng() * Math.PI * 2;
      // How far from the teleport the player stands (full-grid px at normal zoom; less underground and in cities).
      const r = Math.sqrt(rng()) * Number(flags.radius ?? 25) * (zoomCity ? cityStep : stepOf(floorId));
      const truth = { x: wx + Math.cos(a) * r, y: wy + Math.sin(a) * r, floorId: floorId || null, step: zoomCity ? cityStep : stepOf(floorId) };
      if (floorId && !floorById.has(floorId)) continue;
      cases += 1;
      engine.reset();
      let result = null;
      let verdict = 'none';
      let ticks = 0;
      for (; ticks < 6 && verdict === 'none'; ticks += 1) {
        result = await engine.tick(await render(truth, rng));
        if (flags.gaps && ticks === 0) console.log('GAP tp' + i, JSON.stringify(Object.fromEntries(['color', 'edge', 'mix'].map((c) => [c, result.debug?.[c]?.scan && [+result.debug[c].scan.gap.toFixed(3), +result.debug[c].scan.value.toFixed(2), +result.debug[c].scan.zoom.toFixed(2), result.debug[c].scan.floorId]]))), judge(result.fix, truth));
        if (flags.only) console.log(`tp${i} step ${ticks + 1}: truth ${Math.round(truth.x)},${Math.round(truth.y)} p${truth.floorId ?? '-'} ->`, brief(result.fix), JSON.stringify(result.debug, null, 1));
        if (result.state === 'blank' || result.state === 'hidden') break;
        verdict = judge(result.fix, truth);
      }
      if (flags.dump && verdict !== 'ok') await require('sharp')(Buffer.from((await render(truth, rng)).data.buffer), { raw: { width: CROP, height: CROP, channels: 4 } }).png().toFile(path.join(flags.dump, `tp${i}.png`));
      if (result.state === 'blank' || result.state === 'hidden') fail(`gate-${result.state}`, truth, null, `teleport ${i}`);
      else if (verdict === 'ok') count(ticks === 1 ? 'ok' : 'ok-late');
      else fail(verdict, truth, result.fix, `teleport ${i} ${JSON.stringify(result.debug?.vote ?? null)}`);
    }
  }

  // Walk: a manual hint nearby, then a few steps in a random direction.
  async function walk(truth, rng, label, stay) {
    engine.reset();
    const aimOff = { a: rng() * Math.PI * 2, r: rng() * 30 }; // hint up to 30 search-map px away
    const aim = I.toSearch(truth);
    aim.x += Math.cos(aimOff.a) * aimOff.r;
    aim.y += Math.sin(aimOff.a) * aimOff.r;
    const first = await render(truth, rng);
    if (!createEngine.hasDetail(first)) {
      count('blank-expected');
      return false;
    }
    const tex = truth.floorId ? 99 : texture(truth);
    const flat = tex < FLAT;
    // --scratch: no hint — the tracker has to find the place itself (teleports, then the map index).
    let result = await engine.tick(first, flags.scratch ? {} : { aim });
    if (flags.gaps) console.log('GAP', label.slice(0, 22), JSON.stringify(Object.fromEntries(['color', 'edge', 'mix'].map((c) => [c, result.debug?.[c]?.scan && [+result.debug[c].scan.gap.toFixed(3), +result.debug[c].scan.value.toFixed(2), +result.debug[c].scan.zoom.toFixed(2), result.debug[c].scan.floorId]]))));
    let verdict = judge(result.fix, truth);
    // The hint is sometimes confirmed only in later steps — we give it a moment.
    for (let extra = 0; extra < 4 && verdict === 'none' && result.state !== 'hidden' && result.state !== 'blank'; extra += 1) {
      result = await engine.tick(await render(truth, rng));
      if (flags.gaps) console.log('GAP+', result.state, result.mode, brief(result.fix), JSON.stringify(Object.fromEntries(['color', 'edge', 'mix'].map((c) => [c, result.debug?.[c]?.scan && [+result.debug[c].scan.gap.toFixed(3), +result.debug[c].scan.value.toFixed(2), +result.debug[c].scan.zoom.toFixed(2), result.debug[c].scan.floorId, Math.round(result.debug[c].scan.full.x), Math.round(result.debug[c].scan.full.y)]]))), 'unconf', result.debug?.unconfirmed, JSON.stringify(Object.fromEntries(Object.entries(result.debug?.trackers ?? {}).map(([k, v]) => [k, v && Math.round(v.full.x) + ',' + Math.round(v.full.y) + ':' + v.value.toFixed(2)]))));
      verdict = judge(result.fix, truth);
    }
    if (verdict !== 'ok') {
      if (result.state === 'hidden') count('gate-hidden');
      else if (flat && verdict === 'none') count('flat-none');
      else fail(`${flat ? 'flat-' : ''}aim-${verdict}`, truth, result.fix, `${label} tex=${tex.toFixed(1)} ${result.state}`);
      return false;
    }
    const heading = rng() * Math.PI * 2;
    const stride = Number(flags.stride ?? 10) * Math.max(truth.step, 0.5); // full-grid px per step (running: ~30)
    const pos = { ...truth };
    for (let k = 0; k < 6; k += 1) {
      const nx = pos.x + Math.cos(heading) * stride;
      const ny = pos.y + Math.sin(heading) * stride;
      if (stay && !stay(nx, ny)) break;
      pos.x = nx;
      pos.y = ny;
      // --switch=1.6: halfway through the walk the game changes the minimap zoom (entering a settlement).
      if (flags.switch && k === 2 && !pos.floorId) pos.step = 1 / Number(flags.switch);
      const frame = await render(pos, rng);
      if (!createEngine.hasDetail(frame)) break;
      result = await engine.tick(frame);
      verdict = judge(result.fix, pos);
      if (flags.trace) console.error('TRACE', label, 'step', k + 1, 'truth', Math.round(pos.x), Math.round(pos.y), 'step', pos.step.toFixed(3), '->', brief(result.fix), result.state, verdict, JSON.stringify(Object.fromEntries(Object.entries(result.debug?.trackers ?? {}).map(([c, v]) => [c, v && Math.round(v.full.x) + ',' + Math.round(v.full.y) + ' z' + (v.zoom ?? 0).toFixed?.(3) + ':' + v.value.toFixed(2)]))));
      // --settle=N: after a zoom change the player stands still and the engine gets up to N extra frames
      // from the same place — checks whether the error is transient (goes away by itself) or permanent.
      for (let extra = 0; extra < Number(flags.settle ?? 0) && verdict !== 'ok'; extra += 1) {
        result = await engine.tick(await render(pos, rng));
        verdict = judge(result.fix, pos);
        if (verdict === 'ok') count('settled-late');
      }
      if (verdict !== 'ok') {
        const texNow = pos.floorId ? 99 : texture(pos);
        if (texNow < FLAT && verdict === 'none') count('flat-none');
        else fail(`${texNow < FLAT ? 'flat-' : ''}track-${verdict}`, pos, result.fix, `${label} step ${k + 1} tex=${texNow.toFixed(1)} ${result.state} ${JSON.stringify(result.debug?.vote ?? null)}`);
        return false;
      }
    }
    count(flat ? 'flat-ok' : 'ok');
    return true;
  }

  if (test === 'surface') {
    const grid = Number(flags.grid ?? 120);
    const step = flags.zoom ? zoomStep(flags.zoom) : 1;
    let i = 0;
    for (let sy = grid; sy < world.map.height - grid && cases < LIMIT; sy += grid)
      for (let sx = grid; sx < world.map.width - grid && cases < LIMIT; sx += grid) {
        i += 1;
        if (!mine(i)) continue;
        if (flags.onlyGrid && flags.onlyGrid !== sx + ',' + sy) continue;
        const rng = mulberry32(Number(flags.seed ?? 1) * 7919 + i);
        const p = I.toFull({ x: sx + (rng() - 0.5) * grid, y: sy + (rng() - 0.5) * grid });
        cases += 1;
        await walk({ x: p.x, y: p.y, floorId: null, step }, rng, `grid ${sx},${sy}`);
      }
  }

  if (test === 'floors') {
    for (let i = 0; i < floors.length && cases < LIMIT; i += 1) {
      if (!mine(i)) continue;
      const floor = floors[i];
      if (flags.onlyFloor && !flags.onlyFloor.split(',').map(Number).includes(floor.id)) continue;
      const img = await getFloor(floor.id);
      if (!img) continue;
      const rng = mulberry32(Number(flags.seed ?? 1) * 104729 + floor.id);
      const solid = (x, y) => {
        const px = Math.round(x - floor.x);
        const py = Math.round(y - floor.y);
        return px >= 0 && py >= 0 && px < img.width && py < img.height && img.data[(py * img.width + px) * 4 + 3] > 200;
      };
      for (let k = 0; k < Number(flags.points ?? 3); k += 1) {
        let p = null;
        for (let tries = 0; tries < 400 && !p; tries += 1) {
          const x = floor.x + rng() * floor.w;
          const y = floor.y + rng() * floor.h;
          if (solid(x, y)) p = { x, y };
        }
        if (!p) continue;
        cases += 1;
        const truth = { ...p, floorId: floor.id, step: stepOf(floor.id) };
        await walk(truth, rng, `floor ${floor.id} "${floor.name}"`, solid);
        // Descent underground: first a confident position on the surface, then the minimap switches to the underground one.
        engine.reset();
        const above = { ...p, floorId: null, step: 1 };
        const top = await render(above, rng);
        if (!createEngine.hasDetail(top)) {
          count('enter-skip-blank-surface');
          continue;
        }
        let result = await engine.tick(top, { aim: I.toSearch(above) });
        if (judge(result.fix, above) !== 'ok') {
          count('enter-skip-no-surface-lock');
          continue;
        }
        let verdict = 'none';
        for (let t = 0; t < 6 && verdict !== 'ok'; t += 1) {
          result = await engine.tick(await render(truth, rng));
          verdict = judge(result.fix, truth);
        }
        if (verdict === 'ok') count('enter-ok');
        else fail(`enter-${verdict}`, truth, result.fix, `floor ${floor.id} "${floor.name}"`);
      }
    }
  }

  const summary = { test, map: MAP_ID, shard: `${shard}/${shards}`, options: engineOptions, cases, seconds: Math.round((Date.now() - t0) / 1000), stats };
  console.log(JSON.stringify(summary));
  for (const f of failures.slice(0, Number(flags.show ?? 25))) console.log(`  ${f.kind.padEnd(12)} truth ${f.truth.padEnd(22)} result ${f.got.padEnd(34)} ${f.extra}`);
  if (flags.out) fs.writeFileSync(flags.out, JSON.stringify({ summary, failures }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
