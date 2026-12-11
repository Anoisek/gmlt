// Over many consecutive attempts (slight noise and shift, as in a real image), will the engine
// eventually lock onto a false position on a frame it cannot localize?
const R = process.argv[2];
const sharp = require(R + '/node_modules/sharp');
const { createWorld, rawRgba, mapIdFromArgs } = require(R + '/tools/simlib.cjs');
// usage: node persist.cjs <root> [--map=id] frame...
const TICKS = Number(process.env.TICKS ?? 60);
(async () => {
  const world = await createWorld({}, mapIdFromArgs(process.argv));
  const engine = world.newEngine();
  await engine.warm();
  for (const f of process.argv.slice(3).filter((a) => !a.startsWith('--'))) {
    const meta = await sharp(f).metadata();
    let base;
    if (meta.width === meta.height) base = await rawRgba(f);
    else {
      const W = meta.width;
      const side = Math.round(0.175 * 0.45 * W) + 4;
      base = await rawRgba(await sharp(f).extract({ left: Math.round(0.0877 * W - side / 2), top: Math.round(meta.height - W / (16 / 9) + 0.0654 * W - side / 2), width: side, height: side }).png().toBuffer());
    }
    engine.reset();
    const seen = new Map();
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    const n = base.width - 4;
    for (let i = 0; i < TICKS; i += 1) {
      const dx = Math.floor(rnd() * 5);
      const dy = Math.floor(rnd() * 5);
      const data = new Uint8ClampedArray(n * n * 4);
      for (let y = 0; y < n; y += 1)
        for (let x = 0; x < n; x += 1) {
          const s = ((y + dy) * base.width + x + dx) * 4;
          const o = (y * n + x) * 4;
          for (let c = 0; c < 3; c += 1) data[o + c] = base.data[s + c] + (rnd() - 0.5) * 8;
          data[o + 3] = 255;
        }
      const r = await engine.tick({ data, width: n, height: n });
      const key = r.fix ? `${Math.round(r.fix.full.x / 20) * 20},${Math.round(r.fix.full.y / 20) * 20} p${r.fix.floorId ?? '-'} z${r.fix.zoom.toFixed(2)}` : r.state;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    console.log(f.split(/[\/]/).pop().padEnd(24), [...seen].map(([k, v]) => `${k} ×${v}`).join(' | '));
  }
})().catch((e) => { console.error(e); process.exit(1); });
