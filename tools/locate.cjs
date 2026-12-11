// Diagnostics: what does the engine do with a saved minimap crop (default debug/crop.png)?
//   node tools/locate.cjs [crop.png | frame.jpg] [--aim=x,y (full-grid px)] [--ticks=3] [--map=id]
// A game frame (wider than tall) is first cropped to the minimap the same way as on the page.
const path = require('path');
const sharp = require('sharp');
const { ROOT, createWorld, rawRgba, mapIdFromArgs } = require('./simlib.cjs');

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--')) ?? path.join(ROOT, 'debug/crop.png');
const opt = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));

async function minimapFrom(file) {
  const meta = await sharp(file).metadata();
  if (meta.width === meta.height) return rawRgba(file);
  // Same geometry as minimapRect() in public/tracker.js (layout: keyboard).
  const { width, height } = meta;
  const aspect = [16 / 9, 16 / 10, 4 / 3].find((r) => Math.abs(r - width / height) <= 0.08) ?? width / height;
  const top = height - width / aspect;
  const side = Math.max(16, Math.round(0.175 * 0.45 * width));
  const left = Math.round(0.0877 * width - side / 2);
  const y = Math.round(top + 0.0654 * width - side / 2);
  return rawRgba(await sharp(file).extract({ left, top: y, width: side, height: side }).png().toBuffer());
}

(async () => {
  const world = await createWorld({}, mapIdFromArgs(args));
  const engine = world.newEngine();
  await engine.warm();
  const minimap = await minimapFrom(file);
  const createEngine = world.createEngine;
  console.log('crop', `${minimap.width}x${minimap.height}`, 'arrow:', createEngine.hasPlayerArrow(minimap), 'detail:', createEngine.hasDetail(minimap));
  let input = {};
  if (opt.aim) {
    const [x, y] = opt.aim.split(',').map(Number);
    input = { aim: engine.internals.toSearch({ x, y }) };
  }
  const show = (f) => (f ? `${Math.round(f.full.x)},${Math.round(f.full.y)} zoom ${f.zoom.toFixed(2)} floor ${f.floorId ?? '-'} ${(f.value * 100).toFixed(0)}%` : '—');
  for (let i = 0; i < Number(opt.ticks ?? 3); i += 1) {
    const t0 = Date.now();
    const r = await engine.tick({ ...minimap, data: new Uint8ClampedArray(minimap.data) }, i === 0 ? input : {});
    console.log(`step ${i + 1}: ${r.state} [${r.mode ?? ''}] ${show(r.fix)}  (${Date.now() - t0} ms)`);
    if (r.debug?.trackers) for (const [k, v] of Object.entries(r.debug.trackers)) console.log(`   ${k.padEnd(5)} ${show(v)}${r.debug[k]?.scan ? `  scan: gap ${r.debug[k].scan.gap.toFixed(3)}` : ''}`);
    if (r.debug?.vote !== undefined) console.log('   vote:', r.debug.vote);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
