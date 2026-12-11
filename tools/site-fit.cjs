// Measures the position conversion for the extension (extension/inject.js, SITES table):
// HoYoLAB full-grid pixels -> Leaflet world pixels (zoom 13) of the genshin-impact-map.appsample.com site.
// Fits the HoYoLAB teleport points (public/maps/<id>/waypoints.json) to the same points
// on that site:  leaflet = full * scale + (x, y).  The error comes out below 1 px.
// Site points: in the console on the given map's page, read the marker layer table (a Leaflet object
// with a table field: typeKeys, type, mx, my) and for type 'o3' (Teleport Waypoint) print mx*2^21, my*2^21.
// Usage: node tools/site-fit.cjs <map id> "[x1,y1,x2,y2,...]"
const fs = require('fs');
const root = require('path').resolve(__dirname, '..');
const [id, json] = process.argv.slice(2);
const wp = JSON.parse(fs.readFileSync(`${root}/public/maps/${id}/waypoints.json`, 'utf8'));
const flat = JSON.parse(json);
const site = []; for (let i = 0; i < flat.length; i += 2) site.push([flat[i], flat[i + 1]]);
const stat = (pts) => { const n = pts.length; const cx = pts.reduce((a, p) => a + p[0], 0) / n, cy = pts.reduce((a, p) => a + p[1], 0) / n; const sp = Math.sqrt(pts.reduce((a, p) => a + (p[0] - cx) ** 2 + (p[1] - cy) ** 2, 0) / n); return { cx, cy, sp }; };
const a = stat(wp), b = stat(site);
let f = { s: b.sp / a.sp, tx: 0, ty: 0 }; f.tx = b.cx - f.s * a.cx; f.ty = b.cy - f.s * a.cy;
let pairs = [];
for (let round = 0; round < 6; round++) {
  pairs = [];
  for (const p of wp) { const x = f.s * p[0] + f.tx, y = f.s * p[1] + f.ty; let best = null; for (const q of site) { const d = Math.hypot(q[0] - x, q[1] - y); if (!best || d < best.d) best = { d, q }; } pairs.push({ p, q: best.q, d: best.d }); }
  const ds = pairs.map(x => x.d).sort((x, y) => x - y); const lim = Math.max(2, ds[ds.length >> 1] * 3);
  const use = pairs.filter(x => x.d <= lim); const n = use.length;
  const mpx = use.reduce((s, u) => s + u.p[0], 0) / n, mpy = use.reduce((s, u) => s + u.p[1], 0) / n, mqx = use.reduce((s, u) => s + u.q[0], 0) / n, mqy = use.reduce((s, u) => s + u.q[1], 0) / n;
  let num = 0, den = 0; for (const u of use) { num += (u.p[0] - mpx) * (u.q[0] - mqx) + (u.p[1] - mpy) * (u.q[1] - mqy); den += (u.p[0] - mpx) ** 2 + (u.p[1] - mpy) ** 2; }
  f = { s: num / den, tx: mqx - (num / den) * mpx, ty: mqy - (num / den) * mpy, used: n };
}
const res = pairs.map(x => x.d / f.s).sort((x, y) => x - y);
console.log(id, JSON.stringify({ scale: +f.s.toFixed(5), x: +f.tx.toFixed(1), y: +f.ty.toFixed(1), hoyolab: wp.length, site: site.length, used: f.used, medianErrFull: +res[res.length >> 1].toFixed(1), maxErrFull: +res[res.length - 1].toFixed(1), worst: res.slice(-4).map(v => +v.toFixed(1)) }));
