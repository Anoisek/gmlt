/*
 * Engine that matches the minimap against the world map. A plain script (not an ES module), so the same file
 * runs in a browser worker (importScripts) and in Node (simulation: tools/simulate.cjs).
 *
 * The logic follows a proven scheme:
 *  - tracking: the minimap template is searched in a 1.5x window around the last position, separately on the surface
 *    (normal and city zoom) and on the underground floor drawings (on a uniform background);
 *  - searching from scratch: only the surroundings of waypoints (and the last position), and the decision is made by
 *    the LEAD over the second-best candidate, not by a fixed correlation threshold;
 *  - three independent trackers (color, edges, mixed) cross-check each other.
 * All coordinates inside the engine are in search-map pixels.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.createEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CENTER_MASK = 0.12; // radius (fraction of the side) of the blurred center — the player arrow
  const CITY = 3.4; // in cities the minimap is zoomed in 3.4x
  // In Snezhnaya settlements (e.g. near the Statue in Novokitezhgrad) the zoom is about 2.06x —
  // measured on a game frame: with a span of 126 px the match is 88%, with 130 px it is already 82%.
  const TOWN = 2.06;
  const SURFACE_ZOOMS = [1, 1 / TOWN, 1 / CITY];
  // Template matching is sensitive to scale (a 3% difference is a few to a dozen points of score), and the game
  // has different zoom levels in different places. Therefore:
  const FINE = 1.03; // step of fine scale tuning while tracking
  const SCALE_RANGE = [0.88, 1.12]; // how far the floor scale may deviate from the table value
  const LADDER_BELOW = 0.5; // below this score we check the whole zoom ladder in place
  const LADDER = Array.from({ length: 25 }, (_, i) => 1 / 1.06 ** i); // 1x ... ~4x
  const REFINE_SCALES = [1, 0.97, 1.03]; // scales computed exactly for the best scan candidates
  const SLOW_SCALES = [1, 0.97, 1.03, 0.94, 1.06];
  const SLOW_ZOOMS = [1 / 1.25, 1 / 1.5, 1 / 1.75, 1 / 2.5, 1 / 3]; // intermediate zooms (slow scan)
  const ODD_ZOOM_MIN = 0.75; // a zoom outside the known ones (world/town/city) must match very well
  const LOST_BELOW = 0.25; // below this correlation tracking decides it is not the right place
  const MIN_GAP = 0.03; // minimum lead of the best candidate over the second one when searching from scratch
  const REGION = 1.5; // tracking window = 1.5x the template side (at normal zoom)
  // Side of the window around a manual hint (search-map px; 640 = about ±1000 px of the full grid).
  // In a cave the player sees the surface map on the page, so the click is only roughly accurate.
  const AIM_BOX = 640;
  // Manual hint: "I am somewhere within this radius" (search-map px; 320 = about 1000 px of the full
  // grid). We then search this circle the same way as the whole map — the clearly best candidate wins.
  const AIM_RADIUS = 320;
  const AIM_NEAR = 100; // first attempt: only close to the click (about 300 px of the full grid)
  const AIM_TRIES = 3; // this many attempts, then the hint expires
  const GLOBAL_TOP = 10; // this many candidates from the whole-map sweep are computed exactly (per zoom and per floor)
  const CONTINUITY = 0.08; // bonus for a hit close to the predicted position (against slips)
  const SPOT_MARGIN = 15; // smallest reach around a waypoint / the last position (search-map px)
  // A waypoint is visible on the minimap from about 140 px of the full grid (half the minimap at normal zoom), so
  // a player near "some waypoint" can stand that far from it — this is how much we search around each one.
  const SCAN_MARGIN = 45;
  const REFINE_MARGIN = 6; // exact matching: this much around the coarse hit
  // Margin of background around a floor drawing (full-grid px). It must fit half a template, otherwise at the
  // floor edge the matching window "bounces" off the field border and the position drifts by a dozen px.
  const FLOOR_PAD = 48;
  const MIN_ON_DRAWING = 0.03; // this much of the hit center must lie on the floor drawing
  // A new position (the first one, or a jump farther than the minimap side) is shown only once confirmed by
  // two independent trackers — or when a lone surface hit at normal zoom is that strong.
  // Confirmation = the mixed tracker (color + edges at the SAME place) sees the same thing with a score of
  // at least MIX_MIN. With false hits such as "a bright blob on a dark background" the color and edge peaks
  // diverge and the mixed score drops to ~0.3; for real ones it is 0.55–0.7.
  const MIX_MIN = 0.48;
  // A position found by searching (waypoints, map index, hint) must also clearly beat the second candidate
  // in the mixed tracker. Measured: real hits have a lead of 0.26–0.65 there, false ones at most 0.13
  // (in simulation and on frames that cannot be localized).
  const SCAN_MIX_GAP = 0.16;
  // City zoom has a small template (~24 px), so accidental similarities reach ~0.55 (real
  // hits ~0.74). Therefore entering city zoom requires a high score and a clear lead
  // over normal zoom, and keeping it requires a score higher than the usual LOST_BELOW.
  const CITY_ENTER = 0.6;
  const CITY_ENTER_GAP = 0.15;
  const CITY_KEEP = 0.45;
  const STRONG_ALONE = 0.75;
  const GIVE_UP_AFTER = 6; // after this many unconfirmed steps we drop the candidate and search from scratch
  const SEED_AFTER = 3; // after this many unconfirmed steps the control trackers check the same place
  const UNSURE_MIN = 0.5; // without a visible player arrow we only trust a match this strong
  const MAX_BLIND = 3; // this many ticks we hold the position underground despite no match
  // Minimap zoom underground: usually 2x; exceptions confirmed in the game.
  const FLOOR_STEP = { 349: 1 / 3.1, 350: 1, 78: 1 };
  const FLOOR_STEP_DEFAULT = 1 / 2.03; // measured on game frames: 2.0–2.06x (tracking tunes the rest)

  // ---------- gates: is there anything to match at all ----------

  /**
   * Is there a cyan player arrow in the middle of the crop? It tells us the minimap is on the
   * screen (and not the full map, a menu, a dialog). The arrow color is very saturated (on average
   * about 20,217,239): on real frames it covers 12–13% of the central circle and 0% of the surroundings, while on
   * the whole world map only 0.06% of pixels have such a color. A looser threshold was fooled by bright water
   * and ice in Nod-Krai and Snezhnaya (colors around 80,160,200).
   */
  function hasPlayerArrow(img) {
    const { data, width: w, height: h } = img;
    let inner = 0;
    let innerAll = 0;
    let outer = 0;
    let outerAll = 0;
    for (let y = 0; y < h; y += 1)
      for (let x = 0; x < w; x += 1) {
        const d = Math.hypot(x + 0.5 - w / 2, y + 0.5 - h / 2);
        const ring = d > 0.25 * w;
        if (d > 0.16 * w && !ring) continue;
        const i = (y * w + x) * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const cyan = r < 70 && g > 175 && b > 205 && b >= g - 10;
        if (ring) {
          outerAll += 1;
          if (cyan) outer += 1;
        } else {
          innerAll += 1;
          if (cyan) inner += 1;
        }
      }
    const share = inner / innerAll;
    return share >= 0.05 && share <= 0.3 && outer / outerAll <= 0.03;
  }

  /**
   * Does the crop have enough detail? A 6x6 grid; we count cells with clear texture (excluding the center with the
   * arrow). A normal minimap has 58–100% of them, a uniform "fog" (interiors, domains) 17–19%.
   */
  const GRID = 6;
  function hasDetail(img) {
    const { data, width: w, height: h } = img;
    const lum = (i) => 0.3 * data[i] + 0.6 * data[i + 1] + 0.1 * data[i + 2];
    const sum = new Float64Array(GRID * GRID);
    const count = new Float64Array(GRID * GRID);
    for (let y = 1; y < h - 1; y += 1)
      for (let x = 1; x < w - 1; x += 1) {
        if (Math.hypot(x - w / 2, y - h / 2) < 0.14 * w) continue;
        const i = (y * w + x) * 4;
        const cell = Math.min(GRID - 1, Math.floor((y * GRID) / h)) * GRID + Math.min(GRID - 1, Math.floor((x * GRID) / w));
        sum[cell] += Math.abs(lum(i + 4) - lum(i - 4)) + Math.abs(lum(i + w * 4) - lum(i - w * 4));
        count[cell] += 1;
      }
    let cells = 0;
    let textured = 0;
    let faint = 0;
    for (let c = 0; c < sum.length; c += 1) {
      if (count[c] < 20) continue;
      cells += 1;
      if (sum[c] / count[c] >= 6) textured += 1;
      if (sum[c] / count[c] >= 4) faint += 1;
    }
    return cells > 0 && (textured / cells >= 0.35 || faint / cells >= 0.62);
  }

  // Replaces the center circle with the average color of the rest of the image, so the player arrow does not spoil the correlation.
  function maskCenter(img, fraction) {
    const { width, height, data } = img;
    const radius = fraction * width;
    const inside = (x, y) => Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2) <= radius;
    const sum = [0, 0, 0];
    let count = 0;
    for (let y = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1) {
        if (inside(x, y)) continue;
        const i = (y * width + x) * 4;
        sum[0] += data[i];
        sum[1] += data[i + 1];
        sum[2] += data[i + 2];
        count += 1;
      }
    if (!count) return img;
    const mean = sum.map((v) => Math.round(v / count));
    const out = new Uint8ClampedArray(data);
    for (let y = 0; y < height; y += 1)
      for (let x = 0; x < width; x += 1) {
        if (!inside(x, y)) continue;
        const i = (y * width + x) * 4;
        out[i] = mean[0];
        out[i + 1] = mean[1];
        out[i + 2] = mean[2];
      }
    return { data: out, width, height };
  }

  /**
   * Minimap icon mask: 255 = map pixel, 0 = something that covers the map — the player arrow in the center,
   * white and light-blue markers, dark circles ("layers") and icon outlines; with a MASK_GROW margin.
   * Also returns an image in which the covered pixels have the average color of the rest (for a quick sweep
   * without the mask). When more than MASK_MAX of the crop would be covered (snow, bright water — these are not icons),
   * only the center mask remains.
   */
  const MASK_GROW = 3;
  const MASK_BLOB_AREA = 0.1; // largest blob considered icons (several merged): 10% of the crop...
  const MASK_BLOB_SIDE = 0.65; // ...and at most 65% of its side
  const MASK_MAX = 0.55;
  // voidMax > 0: pixels darker than this threshold are void outside the map (small maps sit on a black
  // background) — they also take no part in matching, otherwise every map edge "matches" every other one.
  function iconMask(img, voidMax = 0) {
    const { width: w, height: h, data } = img;
    const center = (x, y) => Math.hypot(x + 0.5 - w / 2, y + 0.5 - h / 2) <= CENTER_MASK * w;
    const bad = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i += 1) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      if (Math.min(r, g, b) > 200 || Math.max(r, g, b) < 62 || (b > 200 && r < 120 && g > 120)) bad[i] = 1;
    }
    // An icon is a small, compact blob. Large bright or dark areas (snow, ice, bright water, shadows) are
    // part of the map and must stay — we discard blobs larger than a typical marker.
    const maxArea = MASK_BLOB_AREA * w * h;
    const maxSide = MASK_BLOB_SIDE * w;
    const label = new Int32Array(w * h).fill(-1);
    const stack = [];
    for (let start = 0; start < w * h; start += 1) {
      if (!bad[start] || label[start] !== -1) continue;
      const members = [];
      let x0 = w;
      let x1 = 0;
      let y0 = h;
      let y1 = 0;
      stack.push(start);
      label[start] = start;
      while (stack.length) {
        const i = stack.pop();
        members.push(i);
        const x = i % w;
        const y = (i - x) / w;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1])
          if (j >= 0 && bad[j] && label[j] === -1) {
            label[j] = start;
            stack.push(j);
          }
      }
      if (members.length > maxArea || x1 - x0 + 1 > maxSide || y1 - y0 + 1 > maxSide) for (const i of members) bad[i] = 0;
    }
    const grown = new Uint8Array(w * h);
    let cut = 0;
    for (let y = 0; y < h; y += 1)
      for (let x = 0; x < w; x += 1) {
        if (!bad[y * w + x]) continue;
        for (let dy = -MASK_GROW; dy <= MASK_GROW; dy += 1)
          for (let dx = -MASK_GROW; dx <= MASK_GROW; dx += 1) {
            const X = x + dx;
            const Y = y + dy;
            if (X < 0 || Y < 0 || X >= w || Y >= h || grown[Y * w + X]) continue;
            grown[Y * w + X] = 1;
            cut += 1;
          }
      }
    const useIcons = cut <= MASK_MAX * w * h;
    const mask = new Uint8Array(w * h);
    const sum = [0, 0, 0];
    let count = 0;
    for (let y = 0; y < h; y += 1)
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        if (center(x, y) || (useIcons && grown[i])) continue;
        if (voidMax && Math.max(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]) < voidMax) continue;
        mask[i] = 255;
        sum[0] += data[i * 4];
        sum[1] += data[i * 4 + 1];
        sum[2] += data[i * 4 + 2];
        count += 1;
      }
    const filled = new Uint8ClampedArray(data);
    if (count) {
      const mean = sum.map((v) => Math.round(v / count));
      for (let i = 0; i < w * h; i += 1)
        if (!mask[i]) {
          filled[i * 4] = mean[0];
          filled[i * 4 + 1] = mean[1];
          filled[i * 4 + 2] = mean[2];
        }
    }
    return { mask, filled: { data: filled, width: w, height: h }, seen: count / (w * h) };
  }

  /**
   * @param cv   OpenCV.js (after initialization)
   * @param env  { meta, map: {data: Uint8Array RGB, width, height}, floors, waypoints,
   *               loadFloor(id) -> Promise<{data RGBA, width, height} | null>, options }
   */
  function createEngine(cv, env) {
    const { meta, map } = env;
    const S = meta.searchScale;
    // Settings: defaults < map-specific (meta.engine, see tools/setup.mjs) < passed explicitly.
    //   cityZoom: false   — a map without cities: searching from scratch checks neither city zoom nor intermediate ones
    //   townZoom: false   — searching from scratch also does not check the "settlement" zoom (~2x)
    //   scanMin: 0.7      — the weakest match that searching from scratch may accept
    //   globalScan: false — no whole-map sweep (only waypoints and the indicated area)
    //   voidMask: true    — a map on a black background: void outside the map takes no part in matching,
    //                       and a crop that is mostly void is not enough for searching from scratch
    //   aliasGuard: true  — a map with a repeating pattern: rejects a hit that has a look-alike right next to it
    const opt = Object.assign({ crossCheck: true, k: 1, floorBackground: 'dim', onDrawing: true, confirm: true }, meta.engine, env.options);
    const floorById = new Map(env.floors.map((f) => [f.id, f]));
    const toSearch = (p) => ({ x: (p.x - meta.rect.x) * S, y: (p.y - meta.rect.y) * S });
    const toFull = (p) => ({ x: meta.rect.x + p.x / S, y: meta.rect.y + p.y / S });
    const spanPx = () => meta.minimapSpan * opt.k * S; // template side at normal zoom

    // Waypoints, statues, domains: on the surface and (separately) on underground floors.
    const surfaceSpots = [];
    const floorSpots = new Map(); // floor -> waypoints visible from that floor
    const allSpots = [];
    env.waypoints.forEach(([x, y, floor], id) => {
      const s = toSearch({ x, y });
      if (!floor) {
        if (s.x >= 0 && s.y >= 0 && s.x < map.width && s.y < map.height) surfaceSpots.push({ id, x: s.x, y: s.y });
      }
      allSpots.push({ id, x: s.x, y: s.y });
    });
    // Floor rectangles in search-map pixels.
    const floorBox = new Map(
      env.floors.map((f) => {
        const a = toSearch(f);
        return [f.id, { floorId: f.id, group: f.group, x: a.x, y: a.y, width: f.w * S, height: f.h * S }];
      }),
    );

    // A waypoint is visible on the minimap regardless of which level it lies on (an icon from another
  // level only has the "layers" badge). Therefore we check each floor against all waypoints
  // in its rectangle (plus the minimap reach) — including those from the surface and from neighboring levels.
    for (const box of floorBox.values()) {
      const reach = SCAN_MARGIN * (FLOOR_STEP[box.floorId] ?? FLOOR_STEP_DEFAULT);
      const near = allSpots.filter(
        (p) => p.x >= box.x - reach && p.x <= box.x + box.width + reach && p.y >= box.y - reach && p.y <= box.y + box.height + reach,
      );
      if (near.length) floorSpots.set(box.floorId, near);
    }

    // ---------- OpenCV memory: temporary objects are freed in bulk after an operation ----------
    let arena = [];
    const tmp = (mat) => {
      arena.push(mat);
      return mat;
    };
    async function scoped(fn) {
      const outer = arena;
      arena = [];
      try {
        return await fn();
      } finally {
        for (const mat of arena) mat.delete();
        arena = outer;
      }
    }

    function rgbFromRgba(img) {
      const rgba = new cv.Mat(img.height, img.width, cv.CV_8UC4);
      rgba.data.set(img.data);
      const rgb = new cv.Mat();
      cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
      rgba.delete();
      return rgb;
    }

    function mapRegion(r) {
      const mat = new cv.Mat(r.height, r.width, cv.CV_8UC3);
      const out = mat.data;
      const row = r.width * 3;
      for (let y = 0; y < r.height; y += 1) {
        const from = ((r.y + y) * map.width + r.x) * 3;
        out.set(map.data.subarray(from, from + row), y * row);
      }
      return mat;
    }

    // Edge map (Sobel gradient magnitude) — insensitive to dimming and to the minimap tint.
    function edges(rgb) {
      const gray = new cv.Mat();
      const blur = new cv.Mat();
      const gx = new cv.Mat();
      const gy = new cv.Mat();
      const out = new cv.Mat();
      try {
        cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
        cv.GaussianBlur(gray, blur, new cv.Size(3, 3), 0);
        cv.Sobel(blur, gx, cv.CV_32F, 1, 0, 3);
        cv.Sobel(blur, gy, cv.CV_32F, 0, 1, 3);
        cv.magnitude(gx, gy, out);
        return out;
      } catch (err) {
        out.delete();
        throw err;
      } finally {
        gray.delete();
        blur.delete();
        gx.delete();
        gy.delete();
      }
    }

    function maskEdgeCenter(mat, fraction) {
      const { cols, rows } = mat;
      const d = mat.data32F;
      const radius = fraction * cols + 1;
      const inside = (x, y) => Math.hypot(x + 0.5 - cols / 2, y + 0.5 - rows / 2) <= radius;
      let sum = 0;
      let count = 0;
      for (let y = 0; y < rows; y += 1)
        for (let x = 0; x < cols; x += 1)
          if (!inside(x, y)) {
            sum += d[y * cols + x];
            count += 1;
          }
      if (!count) return;
      const mean = sum / count;
      for (let y = 0; y < rows; y += 1) for (let x = 0; x < cols; x += 1) if (inside(x, y)) d[y * cols + x] = mean;
    }

    // ---------- templates ----------
    const tplSize = (mult) => Math.max(8, Math.round(spanPx() * mult));

    /** check: undefined = color only, 'edge' = edges only, 'mix' = average of both. */
    function makeTemplates(minimap, check) {
      const { mask, filled, seen = 1 } =
        opt.iconMask === false ? { mask: null, filled: maskCenter(minimap, CENTER_MASK) } : iconMask(minimap, opt.voidMask ? (opt.voidMax ?? 48) : 0);
      let maskMat = null;
      if (mask) {
        maskMat = tmp(new cv.Mat(minimap.height, minimap.width, cv.CV_8UC1));
        maskMat.data.set(mask);
      }
      return {
        check,
        seen, // what part of the crop takes part in matching (excluding icons, center and void)
        masked: tmp(rgbFromRgba(filled)),
        plain: check ? tmp(rgbFromRgba(minimap)) : null,
        mask: maskMat,
        sized: new Map(),
      };
    }

    function sizedTemplate(t, size) {
      let tpl = t.sized.get(size);
      if (tpl) return tpl;
      tpl = { color: null, edge: null };
      if (t.check !== 'edge') {
        tpl.color = tmp(new cv.Mat());
        cv.resize(t.masked, tpl.color, new cv.Size(size, size), 0, 0, cv.INTER_AREA);
      }
      if (t.plain) {
        const small = tmp(new cv.Mat());
        cv.resize(t.plain, small, new cv.Size(size, size), 0, 0, cv.INTER_AREA);
        tpl.edge = tmp(edges(small));
        maskEdgeCenter(tpl.edge, CENTER_MASK);
      }
      if (t.mask) {
        // Mask at the template size: a pixel counts only if its whole area was uncovered.
        const small = tmp(new cv.Mat());
        cv.resize(t.mask, small, new cv.Size(size, size), 0, 0, cv.INTER_AREA);
        tpl.mask = tmp(new cv.Mat());
        cv.threshold(small, tpl.mask, 250, 255, cv.THRESH_BINARY);
        tpl.mask3 = tmp(new cv.Mat());
        cv.cvtColor(tpl.mask, tpl.mask3, cv.COLOR_GRAY2RGB);
        // Edges right next to icons are icon outlines, not the map — for edges the mask is tighter.
        tpl.maskEdge = tmp(new cv.Mat());
        const kernel = tmp(cv.Mat.ones(3, 3, cv.CV_8U));
        cv.erode(tpl.mask, tpl.maskEdge, kernel);
        const kept = cv.countNonZero(tpl.maskEdge);
        if (kept < 0.2 * size * size) tpl.mask = tpl.mask3 = tpl.maskEdge = null; // too little left — no mask
      }
      t.sized.set(size, tpl);
      return tpl;
    }

    // Masked correlation: OpenCV returns undefined values where the uncovered part of the window is
    // uniform — we zero them and look for the maximum ourselves.
    // The three trackers usually look at the same window with the same template, so the correlation map for a given
    // window (key) is computed only once per step. image can be a function (an image computed only when needed).
    let tickCache = null;
    function maskedMap(image, templ, mask, key) {
      const cached = key && tickCache?.get(key);
      if (cached) return cached;
      const result = new cv.Mat();
      try {
        cv.matchTemplate(typeof image === 'function' ? image() : image, templ, result, cv.TM_CCOEFF_NORMED, mask);
        const out = new Float32Array(result.data32F);
        for (let i = 0; i < out.length; i += 1) if (!(out[i] >= -1.0001 && out[i] <= 1.0001)) out[i] = 0;
        const map = { data: out, cols: result.cols };
        if (key) tickCache?.set(key, map);
        return map;
      } finally {
        result.delete();
      }
    }
    // expect = predicted place (top-left corner of the template in this window): with similar scores
    // the hit closer to it wins, so the tracker does not slide onto a similar fragment nearby.
    function peakOf(map, expect) {
      let best = 0;
      let at = 0;
      if (!expect) {
        for (let i = 0; i < map.data.length; i += 1)
          if (map.data[i] > best) {
            best = map.data[i];
            at = i;
          }
      } else {
        const rows = map.data.length / map.cols;
        const reach = Math.max(map.cols, rows) / 2 || 1;
        let bestScore = -Infinity;
        for (let i = 0; i < map.data.length; i += 1) {
          const v = map.data[i];
          if (v <= 0) continue;
          const x = i % map.cols;
          const y = (i - x) / map.cols;
          const score = v - CONTINUITY * Math.min(1, Math.hypot(x - expect.x, y - expect.y) / reach);
          if (score > bestScore) {
            bestScore = score;
            best = v;
            at = i;
          }
        }
      }
      return { value: best, at: { x: at % map.cols, y: Math.floor(at / map.cols) } };
    }
    /** Exact match with the icon mask; only: 'color' | 'edge' | 'mix'. */
    function matchMasked(tpl, mat, edgeMat, only, key, expect) {
      const color = only !== 'edge' ? maskedMap(mat, tpl.color, tpl.mask3, key && `${key}|c`) : null;
      const edge = only !== 'color' ? maskedMap(edgeMat, tpl.edge, tpl.maskEdge, key && `${key}|e`) : null;
      if (!edge) return peakOf(color, expect);
      if (!color) return peakOf(edge, expect);
      const mix = new Float32Array(color.data.length);
      for (let i = 0; i < mix.length; i += 1) mix[i] = 0.5 * color.data[i] + 0.5 * edge.data[i];
      return peakOf({ data: mix, cols: color.cols }, expect);
    }

    function matchIn(tpl, mat, edgeMat, key, expect) {
      if (tpl.mask) return matchMasked(tpl, mat, edgeMat, !tpl.edge ? 'color' : !tpl.color ? 'edge' : 'mix', key, expect);
      if (typeof edgeMat === 'function') edgeMat = tpl.edge ? edgeMat() : null;
      const noMask = tmp(new cv.Mat());
      const best = (result) => {
        const { maxVal, maxLoc } = cv.minMaxLoc(result, noMask);
        return { value: Number.isFinite(maxVal) ? maxVal : 0, at: maxLoc };
      };
      if (!tpl.edge) {
        const result = tmp(new cv.Mat());
        cv.matchTemplate(mat, tpl.color, result, cv.TM_CCOEFF_NORMED);
        return best(result);
      }
      if (!edgeMat) throw new Error('edge template, but the field has no edges');
      const byEdge = tmp(new cv.Mat());
      cv.matchTemplate(edgeMat, tpl.edge, byEdge, cv.TM_CCOEFF_NORMED);
      if (!tpl.color) return best(byEdge);
      const byColor = tmp(new cv.Mat());
      const mixed = tmp(new cv.Mat());
      cv.matchTemplate(mat, tpl.color, byColor, cv.TM_CCOEFF_NORMED);
      cv.addWeighted(byColor, 0.5, byEdge, 0.5, 0, mixed);
      return best(mixed);
    }

    // ---------- fields: a map crop or a floor drawing ----------
    // field = { mat, edge, x, y (top-left corner in search-map px), scale (field px per map px), step (zoom) }

    const clamp = (v, max) => Math.max(0, Math.min(Math.round(v), max));
    function windowIn(field, size, region) {
      const full = { x: 0, y: 0, width: field.mat.cols, height: field.mat.rows };
      if (size > full.width || size > full.height) return null;
      if (!region) return full;
      const w = Math.min(Math.round(region.width * field.scale), full.width);
      const h = Math.min(Math.round(region.height * field.scale), full.height);
      if (w < size || h < size) return full;
      return {
        x: clamp((region.x - field.x) * field.scale, full.width - w),
        y: clamp((region.y - field.y) * field.scale, full.height - h),
        width: w,
        height: h,
      };
    }

    function matchField(t, field, region, k = 1, prior = null) {
      const size = tplSize(field.step * field.scale * k);
      const win = windowIn(field, size, region);
      if (!win) return null;
      const rect = new cv.Rect(win.x, win.y, win.width, win.height);
      const mat = tmp(field.mat.roi(rect));
      // Only small fields (a map crop, coarse floors) have a ready edge map; for full floor drawings
      // we compute the edges of the window alone.
      const edgeMat = t.check ? () => (field.edge ? tmp(field.edge.roi(rect)) : tmp(edges(mat))) : null;
      const key = field.key && `${field.key}|${win.x},${win.y},${win.width},${win.height}|${size}`;
      const expect = prior && { x: (prior.x - field.x) * field.scale - size / 2 - win.x, y: (prior.y - field.y) * field.scale - size / 2 - win.y };
      const { value, at } = matchIn(sizedTemplate(t, size), mat, edgeMat, key, expect);
      return {
        x: field.x + (at.x + win.x) / field.scale,
        y: field.y + (at.y + win.y) / field.scale,
        width: size / field.scale,
        height: size / field.scale,
        value,
      };
    }

    // Floor drawing on a uniform background (the drawing's average color), at full resolution.
    // Full drawings take a lot of memory, so we keep only the most recently used ones; the coarse versions
    // (1/3 resolution, for the waypoint sweep) stay permanently.
    const FULL_CACHE = 24;
    const fullFields = new Map(); // id -> field (order = from least recently used)
    const metas = new Map(); // id -> Promise<floor descriptor with a coarse field | null>
    const readyMetas = new Map(); // id -> descriptor (already loaded)

    function remember(field) {
      fullFields.delete(field.floorId);
      fullFields.set(field.floorId, field);
      while (fullFields.size > FULL_CACHE) {
        const [oldest, dropped] = fullFields.entries().next().value;
        fullFields.delete(oldest);
        dropped.mat.delete();
      }
    }

    function floorMeta(id) {
      let job = metas.get(id);
      if (!job) {
        job = buildFloorField(id)
          .then((field) => {
            if (!field) return null;
            const meta = { x: field.x, y: field.y, scale: field.scale, step: field.step, floorId: id, cover: field.cover };
            meta.coarse = coarseField(field, meta);
            field.parent = meta;
            remember(field);
            readyMetas.set(id, meta);
            return meta;
          })
          .catch((err) => {
            console.warn(`floor ${id}: ${err?.message ?? err}`);
            return null;
          });
        metas.set(id, job);
      }
      return job;
    }

    /** Full floor drawing (from the cache or built anew). Use it immediately, do not store it. */
    async function floorField(id) {
      const meta = await floorMeta(id);
      if (!meta) return null;
      let field = fullFields.get(id);
      if (!field) {
        field = await buildFloorField(id);
        if (!field) return null;
        field.parent = meta;
      }
      remember(field);
      return field;
    }

    // Surface map as seen underground: dimmed, at the floor field's resolution.
    function dimmedSurface(origin, W, H) {
      const x0 = Math.floor(origin.x);
      const y0 = Math.floor(origin.y);
      const x1 = Math.ceil(origin.x + W * S);
      const y1 = Math.ceil(origin.y + H * S);
      if (x0 < 0 || y0 < 0 || x1 > map.width || y1 > map.height) return null;
      const src = mapRegion({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
      const big = new cv.Mat();
      const out = new cv.Mat();
      try {
        // Window in search-map px -> field px (1/S times larger), with sub-pixel accuracy.
        const m = cv.matFromArray(2, 3, cv.CV_64F, [1 / S, 0, (x0 - origin.x) / S, 0, 1 / S, (y0 - origin.y) / S]);
        cv.warpAffine(src, big, m, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
        m.delete();
        big.convertTo(out, cv.CV_8U, opt.floorDim ?? 0.45, 0);
        return new Uint8Array(out.data);
      } finally {
        src.delete();
        big.delete();
        out.delete();
      }
    }

    async function buildFloorField(id) {
      const floor = floorById.get(id);
      const img = floor && (await env.loadFloor(id));
      if (!img) return null;
      const { data, width: w, height: h } = img;
      const sum = [0, 0, 0];
      let count = 0;
      for (let i = 0; i < data.length; i += 4)
        if (data[i + 3] > 127) {
          sum[0] += data[i];
          sum[1] += data[i + 1];
          sum[2] += data[i + 2];
          count += 1;
        }
      if (!count) return null;
      const bg = sum.map((v) => Math.round(v / count));
      const step = FLOOR_STEP[id] ?? FLOOR_STEP_DEFAULT;
      const PAD = opt.floorPad ?? Math.max(FLOOR_PAD, Math.ceil((meta.minimapSpan * opt.k * step) / 2) + 8);
      const W = w + 2 * PAD;
      const H = h + 2 * PAD;
      const origin = toSearch({ x: floor.x - PAD, y: floor.y - PAD });
      // Where the drawing is (versus plain background): a partial-sums table on a grid of 4 px.
      const Q = 4;
      const cw = Math.ceil(W / Q);
      const ch = Math.ceil(H / Q);
      const cells = new Uint32Array(cw * ch);
      for (let y = 0; y < h; y += 1)
        for (let x = 0; x < w; x += 1)
          if (data[(y * w + x) * 4 + 3] > 127) cells[Math.floor((y + PAD) / Q) * cw + Math.floor((x + PAD) / Q)] += 1;
      const integral = new Uint32Array((cw + 1) * (ch + 1));
      for (let y = 0; y < ch; y += 1) {
        let row = 0;
        for (let x = 0; x < cw; x += 1) {
          row += cells[y * cw + x];
          integral[(y + 1) * (cw + 1) + x + 1] = integral[y * (cw + 1) + x + 1] + row;
        }
      }
      const rgb = new Uint8Array(W * H * 3);
      const dim = opt.floorBackground === 'dim' ? dimmedSurface(origin, W, H) : null;
      if (dim) rgb.set(dim);
      else
        for (let i = 0; i < rgb.length; i += 3) {
          rgb[i] = bg[0];
          rgb[i + 1] = bg[1];
          rgb[i + 2] = bg[2];
        }
      for (let y = 0; y < h; y += 1)
        for (let x = 0; x < w; x += 1) {
          const i = (y * w + x) * 4;
          const a = data[i + 3] / 255;
          if (!a) continue;
          const o = ((y + PAD) * W + x + PAD) * 3;
          rgb[o] = data[i] * a + rgb[o] * (1 - a);
          rgb[o + 1] = data[i + 1] * a + rgb[o + 1] * (1 - a);
          rgb[o + 2] = data[i + 2] * a + rgb[o + 2] * (1 - a);
        }
      const mat = new cv.Mat(H, W, cv.CV_8UC3);
      mat.data.set(rgb);
      return {
        mat,
        edge: null,
        x: origin.x,
        y: origin.y,
        scale: 1 / S,
        step,
        floorId: id,
        key: `f${id}`,
        cover: { integral, cw, ch, q: Q },
      };
    }

    /** Does the hit center lie on the floor drawing (and not on the plain background around it)? */
    function onDrawing(field, hit) {
      if (!opt.onDrawing) return true;
      const f = field.parent ?? field;
      const { integral, cw, ch, q } = f.cover;
      const cx = (hit.x + hit.width / 2 - f.x) * f.scale;
      const cy = (hit.y + hit.height / 2 - f.y) * f.scale;
      const half = (hit.width * f.scale) / 4;
      const x0 = Math.max(0, Math.min(cw, Math.floor((cx - half) / q)));
      const x1 = Math.max(0, Math.min(cw, Math.ceil((cx + half) / q)));
      const y0 = Math.max(0, Math.min(ch, Math.floor((cy - half) / q)));
      const y1 = Math.max(0, Math.min(ch, Math.ceil((cy + half) / q)));
      if (x1 <= x0 || y1 <= y0) return false;
      const at = (x, y) => integral[y * (cw + 1) + x];
      const inside = at(x1, y1) - at(x0, y1) - at(x1, y0) + at(x0, y0);
      return inside / ((x1 - x0) * (y1 - y0) * q * q) >= MIN_ON_DRAWING;
    }

    // ---------- tracking: one match around the last position ----------
    const center = (hit) => ({ x: hit.x + hit.width / 2, y: hit.y + hit.height / 2 });
    const isCity = (hit) => hit && hit.floorId === null && hit.zoom < 0.9;
    const isLost = (hit) => (hit?.value ?? 0) < (isCity(hit) ? CITY_KEEP : LOST_BELOW);

    function boxAround(x, y, side) {
      const s = Math.min(side, map.width, map.height);
      return {
        x: Math.max(0, Math.min(Math.round(x - s / 2), map.width - s)),
        y: Math.max(0, Math.min(Math.round(y - s / 2), map.height - s)),
        width: s,
        height: s,
      };
    }

    async function bestFloor(t, region, floorIds) {
      let best = null;
      for (const id of floorIds) {
        const field = (await floorMeta(id))?.coarse;
        if (!field) continue;
        const hit = matchField(t, field, region);
        if (!hit || !onDrawing(field, hit) || (best && hit.value <= best.value)) continue;
        best = { ...hit, zoom: field.step, floorId: id };
      }
      return best;
    }

    /** Returns { hit, surface, otherFloor } for the `region` window (search-map px). */
    async function matchAround(t, region, zoom, floorId, candidateFloors, opts = {}) {
      const mat = tmp(mapRegion(region));
      const surfaceField = { mat, edge: t.check ? tmp(edges(mat)) : null, x: region.x, y: region.y, scale: 1, key: `s${region.x},${region.y},${region.width}` };
      const prior = opts.wide ? null : { x: region.x + region.width / 2, y: region.y + region.height / 2 };
      const at = (step) => matchField(t, { ...surfaceField, step }, undefined, 1, prior);
      const world = at(1);
      const surface = world ? { ...world, zoom: 1, floorId: null } : null;
      const otherFloor = candidateFloors.length ? await bestFloor(t, region, candidateFloors) : null;
      if (floorId != null) {
        const field = await floorField(floorId);
        let k = opts.k ?? 1;
        let hit = field && matchField(t, field, region, k, prior);
        if (hit && opts.tune)
          for (const kk of [k * FINE, k / FINE]) {
            if (kk < SCALE_RANGE[0] || kk > SCALE_RANGE[1]) continue;
            const other = matchField(t, field, region, kk, prior);
            if (other && other.value > hit.value + 0.01) {
              hit = other;
              k = kk;
            }
          }
        return { hit: hit && onDrawing(field, hit) ? { ...hit, zoom: field.step, k, floorId } : null, surface, otherFloor };
      }
      let current = zoom === 1 ? world : at(zoom);
      if (!current) return { hit: null, surface, otherFloor };
      // Fine scale tuning: neighboring zoom values in the same window.
      if (opts.tune)
        for (const z of [zoom * FINE, zoom / FINE]) {
          if (z > 1.1 || z < 0.22) continue;
          const other = at(z);
          if (other && other.value > current.value + 0.01) {
            current = other;
            zoom = z;
          }
        }
      const middle = { x: region.x + region.width / 2, y: region.y + region.height / 2 };
      // After a manual hint (opts.wide) the window is large and the player can be anywhere in it.
      const nearMiddle = (hit) => opts.wide || Math.hypot(center(hit).x - middle.x, center(hit).y - middle.y) <= tplSize(1) * 0.5;
      // When the match weakens (e.g. the game changed the minimap zoom), we check the whole
      // zoom ladder in place — this way we do not need to know all zoom levels in advance.
      if (!opts.wide && current.value < LADDER_BELOW) {
        let top = null;
        for (const z of LADDER) {
          if (Math.abs(Math.log(z / zoom)) < 0.04) continue;
          const other = at(z);
          if (other && nearMiddle(other) && (!top || other.value > top.hit.value)) top = { hit: other, zoom: z };
        }
        if (top && top.hit.value >= CITY_ENTER && top.hit.value > current.value + CITY_ENTER_GAP)
          return { hit: { ...top.hit, zoom: top.zoom, floorId: null }, surface, otherFloor };
      }
      // Another zoom (world / settlement / city) wins only with a clear lead and close to the window
      // center; entering a stronger zoom (smaller template) requires much more than leaving it.
      let best = { hit: current, zoom };
      for (const altZoom of SURFACE_ZOOMS) {
        if (Math.abs(Math.log(altZoom / zoom)) < 0.1) continue;
        const alt = altZoom === 1 ? world : at(altZoom);
        if (!alt) continue;
        const better = altZoom < zoom ? alt.value >= CITY_ENTER && alt.value > current.value + CITY_ENTER_GAP : alt.value > current.value + 0.03;
        if (better && nearMiddle(alt) && alt.value > best.hit.value) best = { hit: alt, zoom: altZoom };
      }
      return { hit: { ...best.hit, zoom: best.zoom, floorId: null }, surface, otherFloor };
    }

    // Choosing between a hit on the current level, the surface and another floor.
    function choose(result, floor, zoom) {
      const { hit, surface, otherFloor } = result;
      if (!surface) return hit;
      // Underground the dimmed background also matches the surface map (at about 2x zoom), so the floor
      // wins already with a close score — the floor drawing is additional, independent evidence.
      if (floor === null) return otherFloor && otherFloor.value > Math.max(surface.value, hit?.value ?? 0) - 0.02 ? otherFloor : hit;
      if (!hit) return null;
      if (surface.value > hit.value + 0.05) return surface;
      // Another level (computed coarsely) must win clearly, so we do not jump back and forth.
      return otherFloor && otherFloor.value > hit.value + 0.05 ? otherFloor : hit;
    }

    // ---------- searching from scratch: waypoints on the surface and underground ----------
    // To make the scan fast, we first rate candidates coarsely (half the map resolution,
    // 1/3 the floor drawing resolution), and compute exactly only the few best. One
    // pass computes color and edge correlation at once, so it serves all three trackers.
    const CHECKS = ['color', 'edge', 'mix'];
    const SCAN_REFINE = 6;
    const COARSE_FLOOR = 3;
    let patches = null; // { key, side, full: {mat, edge}, half: {mat, edge}, list: [{spotId, x, y}] }
    const inArea = (spot, area) => !area || Math.hypot(spot.x - area.x, spot.y - area.y) <= area.r;
    const areaKey = (area) => (area ? `${Math.round(area.x)},${Math.round(area.y)},${Math.round(area.r)}` : '');

    function dropPatches() {
      for (const level of [patches?.full, patches?.half]) {
        level?.mat.delete();
        level?.edge?.delete();
      }
      patches = null;
    }

    // Edges computed separately for each crop in the stack (so neighbors do not blend together).
    function stackEdges(level, side, count) {
      if (level.edge) return level.edge;
      const out = new cv.Mat(level.mat.rows, level.mat.cols, cv.CV_32F);
      for (let n = 0; n < count; n += 1) {
        const rect = new cv.Rect(0, n * side, side, side);
        const src = level.mat.roi(rect);
        const dst = out.roi(rect);
        const e = edges(src);
        e.copyTo(dst);
        e.delete();
        src.delete();
        dst.delete();
      }
      level.edge = out;
      return out;
    }

    function ensurePatches(side, area) {
      const key = `${side}:${areaKey(area)}`;
      if (patches?.key === key) return patches;
      dropPatches();
      const spots = surfaceSpots.filter((s) => inArea(s, area));
      if (!spots.length || side > map.width || side > map.height) return null;
      const mat = new cv.Mat(spots.length * side, side, cv.CV_8UC3);
      const list = [];
      const out = mat.data;
      const row = side * 3;
      spots.forEach((spot, n) => {
        const box = boxAround(spot.x, spot.y, side);
        for (let y = 0; y < side; y += 1) {
          const from = ((box.y + y) * map.width + box.x) * 3;
          out.set(map.data.subarray(from, from + row), (n * side + y) * row);
        }
        list.push({ spotId: spot.id, x: box.x, y: box.y });
      });
      const half = new cv.Mat();
      cv.resize(mat, half, new cv.Size(side / 2, (spots.length * side) / 2), 0, 0, cv.INTER_AREA);
      patches = { key, side, full: { mat, edge: null }, half: { mat: half, edge: null }, list };
      return patches;
    }

    function coarseField(field, meta) {
      const mat = new cv.Mat();
      const w = Math.max(1, Math.round(field.mat.cols / COARSE_FLOOR));
      const h = Math.max(1, Math.round(field.mat.rows / COARSE_FLOOR));
      cv.resize(field.mat, mat, new cv.Size(w, h), 0, 0, cv.INTER_AREA);
      const coarse = { parent: meta, key: `c${field.floorId}`, mat, edge: null, x: field.x, y: field.y, scale: field.scale * (w / field.mat.cols), step: field.step };
      coarse.edge = edges(mat);
      return coarse;
    }

    let mapHalf = null;
    function halfMap() {
      if (mapHalf) return mapHalf;
      const W = map.width >> 1;
      const H = map.height >> 1;
      const out = new cv.Mat(H, W, cv.CV_8UC3);
      const STRIP = 512;
      for (let y = 0; y < H * 2; y += STRIP) {
        const rows = Math.min(STRIP, H * 2 - y);
        const src = mapRegion({ x: 0, y, width: W * 2, height: rows });
        const small = new cv.Mat();
        const dst = out.roi(new cv.Rect(0, y / 2, W, rows / 2));
        cv.resize(src, small, new cv.Size(W, rows / 2), 0, 0, cv.INTER_AREA);
        small.copyTo(dst);
        src.delete();
        small.delete();
        dst.delete();
      }
      mapHalf = out;
      return out;
    }

    /**
     * Best template places in an image: we divide the image into tiles of the template size and keep one
     * best match from each; returns up to `limit` best, descending.
     */
    function chunkPeaks(image, tpl, limit, min = 0.3) {
      const BLOCK = 1024;
      const cell = tpl.cols;
      const best = new Map();
      const result = new cv.Mat();
      try {
        for (let by = 0; by < image.rows; by += BLOCK)
          for (let bx = 0; bx < image.cols; bx += BLOCK) {
            const w = Math.min(BLOCK + tpl.cols - 1, image.cols - bx);
            const h = Math.min(BLOCK + tpl.rows - 1, image.rows - by);
            if (w < tpl.cols || h < tpl.rows) continue;
            const roi = image.roi(new cv.Rect(bx, by, w, h));
            cv.matchTemplate(roi, tpl, result, cv.TM_CCOEFF_NORMED);
            roi.delete();
            const d = result.data32F;
            const cols = result.cols;
            for (let i = 0, x = 0, y = 0; i < d.length; i += 1) {
              const v = d[i];
              if (v > min && v <= 1.0001) {
                const key = Math.floor((by + y) / cell) * 65536 + Math.floor((bx + x) / cell);
                const cur = best.get(key);
                if (!cur || v > cur.value) best.set(key, { value: v, x: bx + x, y: by + y });
              }
              x += 1;
              if (x === cols) {
                x = 0;
                y += 1;
              }
            }
          }
      } finally {
        result.delete();
      }
      // The same peak often lies on the border of neighboring tiles — we keep the best one within the template radius.
      const kept = [];
      for (const p of [...best.values()].sort((a, b) => b.value - a.value)) {
        if (kept.length >= limit) break;
        if (!kept.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < cell)) kept.push(p);
      }
      return kept;
    }

    /**
     * Sweep of all waypoints (in the area). The player can stand anywhere the waypoint is
     * visible on the minimap from (SCAN_MARGIN), so the windows are large: we sweep them coarsely, and compute exactly
     * (in a small window around the coarse hit) only the best candidates.
     * Returns for each mode (color/edges/mixed):
     * { zooms: [{zoom, size, found: [hits descending], rest}], floors: [hits descending] }.
     */
    async function scanSpots(minimap, area, slow = false, global = false) {
      const margin = opt.scanMargin ?? SCAN_MARGIN;
      const side = (tplSize(1) + 2 * margin + 1) & ~1; // even side — a clean 2x downscale
      const set = ensurePatches(side, area);
      if (!set && !global) return null;
      const t = makeTemplates(minimap, 'mix');
      const count = set ? set.list.length : 0;
      const scratch = { color: tmp(new cv.Mat()), edge: tmp(new cv.Mat()), mix: tmp(new cv.Mat()), none: tmp(new cv.Mat()) };
      const peak = (result) => {
        const { maxVal, maxLoc } = cv.minMaxLoc(result, scratch.none);
        return { value: Number.isFinite(maxVal) ? maxVal : 0, at: maxLoc };
      };
      // Template correlation with a crop: all modes at once or only one (only).
      const correlate = (tpl, mat, edgeMat, only) => {
        const out = {};
        if (only !== 'edge') cv.matchTemplate(mat, tpl.color, scratch.color, cv.TM_CCOEFF_NORMED);
        if (only !== 'color') cv.matchTemplate(edgeMat, tpl.edge, scratch.edge, cv.TM_CCOEFF_NORMED);
        if (!only || only === 'color') out.color = peak(scratch.color);
        if (!only || only === 'edge') out.edge = peak(scratch.edge);
        if (!only || only === 'mix') {
          cv.addWeighted(scratch.color, 0.5, scratch.edge, 0.5, 0, scratch.mix);
          out.mix = peak(scratch.mix);
        }
        return out;
      };
      // Field crop + its edges; edges from a ready map (edgeMat) or computed on the spot.
      const inRoi = (mat, edgeMat, rect, fn) => {
        const m = mat.roi(rect);
        const e = edgeMat ? edgeMat.roi(rect) : edges(m);
        try {
          return fn(m, e);
        } finally {
          m.delete();
          e.delete();
        }
      };
      // Exact match of one mode: with the icon mask if the template has one.
      const exact = (tpl, mat, edgeMat, only) => (tpl.mask ? matchMasked(tpl, mat, edgeMat, only) : correlate(tpl, mat, edgeMat, only)[only]);
      const scales = slow ? SLOW_SCALES : REFINE_SCALES;
      /**
       * Exact match around a coarse hit at several scales. level = field matrix, (cx, cy) =
       * center of the coarse hit in field px, base = nominal template side; returns the best
       * { value, x, y (top-left corner in field px), size, k }.
       */
      const exactScaled = (level, cx, cy, base, only, y0 = 0, limitW = level.cols, limitH = level.rows) => {
        let best = null;
        for (const k of scales) {
          const size = Math.max(8, Math.round(base * k));
          const win = size + 2 * REFINE_MARGIN;
          if (win > limitW || win > limitH) continue;
          const x = clampWin(cx - win / 2, win, limitW);
          const y = clampWin(cy - win / 2, win, limitH);
          const r = inRoi(level, null, new cv.Rect(x, y0 + y, win, win), (m, e) => exact(sizedTemplate(t, size), m, e, only));
          if (!best || r.value > best.value) best = { value: r.value, x: x + r.at.x, y: y + r.at.y, size, k };
        }
        return best;
      };
      const clampWin = (v, size, max) => Math.max(0, Math.min(Math.round(v), max - size));
      const out = { color: { zooms: [], floors: [] }, edge: { zooms: [], floors: [] }, mix: { zooms: [], floors: [] } };
      const byValue = (a, b) => b.value - a.value;

      // Surface, normal zoom and "settlement" (~2x): coarsely at half resolution, then exactly
      // the best ones. At higher zoom the minimap shows a smaller area, so the reach around a waypoint shrinks too.
      for (const zoom of !set ? [] : slow && opt.cityZoom !== false ? [1, 1 / TOWN, ...SLOW_ZOOMS] : opt.townZoom === false ? [1] : [1, 1 / TOWN]) {
        const size = tplSize(zoom);
        const hs = side / 2;
        const reach = zoom === 1 ? margin : Math.max(SPOT_MARGIN, Math.round(margin * zoom));
        const winH = Math.min(hs, Math.ceil((size + 2 * reach) / 2));
        const offH = Math.round((hs - winH) / 2);
        const tplHalf = sizedTemplate(t, Math.max(8, Math.round(size / 2)));
        const halfEdge = stackEdges(set.half, hs, count);
        const coarse = { color: [], edge: [], mix: [] };
        for (let n = 0; n < count; n += 1) {
          const r = inRoi(set.half.mat, halfEdge, new cv.Rect(offH, n * hs + offH, winH, winH), (m, e) => correlate(tplHalf, m, e));
          for (const c of CHECKS) coarse[c].push({ n, value: r[c].value, at: r[c].at });
        }
        for (const c of CHECKS) {
          coarse[c].sort(byValue);
          const found = [];
          for (const { n, at } of coarse[c].slice(0, SCAN_REFINE)) {
            const r = exactScaled(set.full.mat, (offH + at.x) * 2 + size / 2, (offH + at.y) * 2 + size / 2, size, c, n * side, side, side);
            if (!r) continue;
            const p = set.list[n];
            found.push({ x: p.x + r.x, y: p.y + r.y, width: r.size, height: r.size, value: r.value, zoom: zoom * r.k, spotId: p.spotId, floorId: null });
          }
          found.sort(byValue);
          out[c].zooms.push({ zoom, size, found, rest: coarse[c][SCAN_REFINE]?.value ?? 0 });
        }
      }
      // Surface, city zoom: the template is small, so straight at full resolution.
      // In cities the minimap shows a 3.4x smaller area, so the reach around a waypoint is smaller too.
      if (set && opt.cityZoom !== false) {
        const zoom = 1 / CITY;
        const size = tplSize(zoom);
        const win = Math.min(side, size + 2 * Math.max(SPOT_MARGIN, Math.round(margin * zoom)));
        const off = Math.round((side - win) / 2);
        const tpl = sizedTemplate(t, size);
        const found = { color: [], edge: [], mix: [] };
        for (let n = 0; n < count; n += 1) {
          const r = inRoi(set.full.mat, null, new cv.Rect(off, n * side + off, win, win), (m, e) => correlate(tpl, m, e));
          const p = set.list[n];
          for (const c of CHECKS)
            found[c].push({ x: p.x + off + r[c].at.x, y: p.y + off + r[c].at.y, width: size, height: size, value: r[c].value, zoom, spotId: p.spotId, floorId: null });
        }
        for (const c of CHECKS) {
          found[c].sort(byValue);
          // The best ones are recomputed with the icon mask (in the same window as the sweep).
          const top = found[c].slice(0, SCAN_REFINE).map((hit) => {
            const n = set.list.findIndex((p) => p.spotId === hit.spotId);
            const r = inRoi(set.full.mat, null, new cv.Rect(off, n * side + off, win, win), (m, e) => exact(tpl, m, e, c));
            const p = set.list[n];
            return { ...hit, x: p.x + off + r.at.x, y: p.y + off + r.at.y, value: r.value };
          });
          top.sort(byValue);
          out[c].zooms.push({ zoom, size, found: top, rest: found[c][SCAN_REFINE]?.value ?? 0 });
        }
      }
      // Underground waypoints — each on its own floor's drawing.
      {
        // Window = template + margin, but not larger than the field (small floors must be checked too).
        const windowAt = (field, cx, cy, reach) => {
          const size = tplSize(field.step * field.scale);
          const pad = Math.round(reach * field.scale);
          const winW = Math.min(size + 2 * pad, field.mat.cols);
          const winH = Math.min(size + 2 * pad, field.mat.rows);
          if (winW < size || winH < size) return null;
          const x = clampWin((cx - field.x) * field.scale - winW / 2, winW, field.mat.cols);
          const y = clampWin((cy - field.y) * field.scale - winH / 2, winH, field.mat.rows);
          return { size, rect: new cv.Rect(x, y, winW, winH), x, y };
        };
        const coarse = { color: [], edge: [], mix: [] };
        for (const [id, all] of floorSpots) {
          const spots = all.filter((s) => inArea(s, area));
          const meta = spots.length ? readyMetas.get(id) : null; // floors not yet loaded are skipped
          if (!meta) continue;
          const field = meta;
          const small = meta.coarse;
          // Underground the minimap is zoomed in, so the reach around a waypoint scales with the floor's zoom.
          const reach = Math.max(SPOT_MARGIN, margin * field.step);
          for (const spot of spots) {
            const w = windowAt(small, spot.x, spot.y, reach);
            if (!w) continue;
            const r = inRoi(small.mat, small.edge, w.rect, (m, e) => correlate(sizedTemplate(t, w.size), m, e));
            for (const c of CHECKS) {
              // center of the coarse hit in search-map px
              const cx = small.x + (w.x + r[c].at.x + w.size / 2) / small.scale;
              const cy = small.y + (w.y + r[c].at.y + w.size / 2) / small.scale;
              coarse[c].push({ field, spot, id, value: r[c].value, cx, cy });
            }
          }
        }
        for (const c of CHECKS) {
          coarse[c].sort(byValue);
          // The same place often falls in the windows of several waypoints (and on several levels) — for the exact
          // computation we take each place on a given floor only once.
          const picked = [];
          for (const cand of coarse[c]) {
            if (picked.length >= SCAN_REFINE) break;
            const near = tplSize(cand.field.step) / 2;
            if (picked.some((p) => p.id === cand.id && Math.hypot(p.cx - cand.cx, p.cy - cand.cy) < near)) continue;
            picked.push(cand);
          }
          out[c].floorRest = coarse[c].find((cand) => !picked.includes(cand) && !picked.some((p) => p.id === cand.id && Math.hypot(p.cx - cand.cx, p.cy - cand.cy) < tplSize(cand.field.step) / 2))?.value ?? 0;
          for (const { spot, id, cx, cy } of picked) {
            const field = await floorField(id);
            const r = field && exactScaled(field.mat, (cx - field.x) * field.scale, (cy - field.y) * field.scale, tplSize(field.step * field.scale), c);
            if (!r) continue;
            const hit = {
              x: field.x + r.x / field.scale,
              y: field.y + r.y / field.scale,
              width: r.size / field.scale,
              height: r.size / field.scale,
              value: r.value,
              zoom: field.step,
              k: r.k,
              spotId: spot.id,
              floorId: id,
            };
            if (onDrawing(field, hit)) out[c].floors.push(hit);
          }
          out[c].floors.sort(byValue);
        }
      }
      // ---------- third level: whole-map index ----------
      // We sweep the map (at half resolution) and all floors (in the coarse version) with tiles
      // of the minimap size: one best place remains from each tile, and we compute exactly only
      // a dozen or so best from the whole map. This way a position is found even far from waypoints.
      // With a selected area (a circle or a manual hint) the sweep is limited to that area.
      if (global) {
        const within = (x, y) => !area || Math.hypot(x - area.x, y - area.y) <= area.r;
        const circleBox = (scale, maxW, maxH) => {
          if (!area) return { x: 0, y: 0, width: maxW, height: maxH };
          const x0 = Math.max(0, Math.floor((area.x - area.r) * scale));
          const y0 = Math.max(0, Math.floor((area.y - area.r) * scale));
          const x1 = Math.min(maxW, Math.ceil((area.x + area.r) * scale));
          const y1 = Math.min(maxH, Math.ceil((area.y + area.r) * scale));
          return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
        };
        const addSurface = (zoom, size, cands, rest) => {
          for (const c of CHECKS) {
            let entry = out[c].zooms.find((z) => Math.abs(Math.log(z.zoom / zoom)) < 0.05);
            if (!entry) {
              entry = { zoom, size, found: [], rest: 0 };
              out[c].zooms.push(entry);
            }
            for (const cand of cands) {
              const box = boxAround(cand.cx, cand.cy, Math.round(size * 1.1) + 2 * REFINE_MARGIN + 2);
              const mat = mapRegion(box);
              let r;
              try {
                r = exactScaled(mat, cand.cx - box.x, cand.cy - box.y, size, c);
              } finally {
                mat.delete();
              }
              if (!r) continue;
              const hit = { x: box.x + r.x, y: box.y + r.y, width: r.size, height: r.size, value: r.value, zoom: zoom * r.k, spotId: -2, floorId: null };
              const same = entry.found.findIndex((h) => Math.hypot(h.x - hit.x, h.y - hit.y) < size / 2);
              if (same === -1) entry.found.push(hit);
              else if (entry.found[same].value < hit.value) entry.found[same] = hit;
            }
            entry.found.sort(byValue);
            entry.rest = Math.max(entry.rest, rest);
          }
        };
        // Surface: normal and "settlement" zoom on the half-resolution map.
        const half = halfMap();
        const hb = circleBox(0.5, half.cols, half.rows);
        if (hb.width > 0 && hb.height > 0) {
          const view = half.roi(new cv.Rect(hb.x, hb.y, hb.width, hb.height));
          try {
            for (const zoom of opt.townZoom === false ? [1] : [1, 1 / TOWN]) {
              const size = tplSize(zoom);
              const hsize = Math.max(8, Math.round(size / 2));
              if (view.cols < hsize || view.rows < hsize) continue;
              const peaks = chunkPeaks(view, sizedTemplate(t, hsize).color, GLOBAL_TOP * 3)
                .map((p) => ({ value: p.value, cx: (hb.x + p.x + hsize / 2) * 2, cy: (hb.y + p.y + hsize / 2) * 2 }))
                .filter((p) => within(p.cx, p.cy));
              addSurface(zoom, size, peaks.slice(0, GLOBAL_TOP), peaks[GLOBAL_TOP]?.value ?? 0);
            }
          } finally {
            view.delete();
          }
        }
        // City zoom has a small template, so we compute it at full resolution and only in the selected area.
        if (area && opt.cityZoom !== false) {
          const zoom = 1 / CITY;
          const size = tplSize(zoom);
          const fb = circleBox(1, map.width, map.height);
          if (fb.width >= size && fb.height >= size) {
            const mat = mapRegion(fb);
            try {
              const peaks = chunkPeaks(mat, sizedTemplate(t, size).color, GLOBAL_TOP * 3)
                .map((p) => ({ value: p.value, cx: fb.x + p.x + size / 2, cy: fb.y + p.y + size / 2 }))
                .filter((p) => within(p.cx, p.cy));
              addSurface(zoom, size, peaks.slice(0, GLOBAL_TOP), peaks[GLOBAL_TOP]?.value ?? 0);
            } finally {
              mat.delete();
            }
          }
        }
        // Floors: each in the coarse version, the two best places per floor.
        const floorCands = [];
        for (const [id, meta] of readyMetas) {
          const box = floorBox.get(id);
          if (area) {
            const dx = Math.max(box.x - area.x, 0, area.x - box.x - box.width);
            const dy = Math.max(box.y - area.y, 0, area.y - box.y - box.height);
            if (Math.hypot(dx, dy) > area.r) continue;
          }
          const small = meta.coarse;
          const size = tplSize(small.step * small.scale);
          if (small.mat.cols < size || small.mat.rows < size) continue;
          for (const p of chunkPeaks(small.mat, sizedTemplate(t, size).color, 2)) {
            const cx = small.x + (p.x + size / 2) / small.scale;
            const cy = small.y + (p.y + size / 2) / small.scale;
            if (within(cx, cy)) floorCands.push({ id, value: p.value, cx, cy });
          }
        }
        floorCands.sort(byValue);
        for (const c of CHECKS) {
          for (const { id, cx, cy } of floorCands.slice(0, GLOBAL_TOP)) {
            const field = await floorField(id);
            const r = field && exactScaled(field.mat, (cx - field.x) * field.scale, (cy - field.y) * field.scale, tplSize(field.step * field.scale), c);
            if (!r) continue;
            const hit = {
              x: field.x + r.x / field.scale,
              y: field.y + r.y / field.scale,
              width: r.size / field.scale,
              height: r.size / field.scale,
              value: r.value,
              zoom: field.step,
              k: r.k,
              spotId: -2,
              floorId: id,
            };
            if (!onDrawing(field, hit)) continue;
            const same = out[c].floors.findIndex((h) => h.floorId === id && Math.hypot(h.x - hit.x, h.y - hit.y) < hit.width / 2);
            if (same === -1) out[c].floors.push(hit);
            else if (out[c].floors[same].value < hit.value) out[c].floors[same] = hit;
          }
          out[c].floors.sort(byValue);
          out[c].floorRest = Math.max(out[c].floorRest ?? 0, floorCands[GLOBAL_TOP]?.value ?? 0);
        }
      }
      out.side = side;
      return out;
    }

    // A hit near the last position ("anchor") — competes with waypoints on equal terms.
    function anchorHits(t, last, side, zooms) {
      const c = center(last);
      const box = boxAround(c.x, c.y, side);
      const mat = tmp(mapRegion(box));
      const edgeMat = t.check ? tmp(edges(mat)) : null;
      return zooms.map(({ zoom, size }) => {
        const win = Math.min(side, size + 2 * SPOT_MARGIN);
        const off = Math.round((side - win) / 2);
        const rect = new cv.Rect(off, off, win, win);
        const { value, at } = matchIn(sizedTemplate(t, size), tmp(mat.roi(rect)), edgeMat ? tmp(edgeMat.roi(rect)) : null);
        return { x: box.x + off + at.x, y: box.y + off + at.y, width: size, height: size, value, zoom, spotId: -1, floorId: null };
      });
    }

    // Maps with a repeating pattern (a grid, rows of identical shapes): the minimap matches equally well
    // one pattern period farther. If right next to the hit there is an almost equally good place, it is unclear
    // which one is real — we do not accept such a hit from searching. Returns the lead over the look-alike.
    function aliasGap(t, hit) {
      const size = Math.round(hit.width);
      const c = center(hit);
      const box = boxAround(c.x, c.y, size * 3);
      if (box.width <= size || box.height <= size) return 1;
      const res = tmp(new cv.Mat());
      const none = tmp(new cv.Mat());
      // Always by color (the edge tracker has no color template at this size).
      const tpl = tmp(new cv.Mat());
      cv.resize(t.masked, tpl, new cv.Size(size, size), 0, 0, cv.INTER_AREA);
      cv.matchTemplate(tmp(mapRegion(box)), tpl, res, cv.TM_CCOEFF_NORMED);
      const first = cv.minMaxLoc(res, none);
      cv.circle(res, first.maxLoc, Math.max(6, Math.round(size * 0.3)), new cv.Scalar(-1), -1);
      return first.maxVal - cv.minMaxLoc(res, none).maxVal;
    }

    // Most certain candidate = the one with the biggest lead over the second (separately: each zoom and floors).
    function mostDistinct(result, anchors) {
      let surface = null;
      result.zooms.forEach((z, i) => {
        const found = anchors ? [...z.found, anchors[i]].sort((a, b) => b.value - a.value) : z.found;
        const best = found[0];
        if (!best || (z.zoom < 1 && best.value < CITY_ENTER)) return;
        if (!SURFACE_ZOOMS.some((known) => Math.abs(Math.log(best.zoom / known)) < 0.07) && best.value < ODD_ZOOM_MIN) return;
        const second = found.find((h) => h.spotId !== -1 && Math.hypot(h.x - best.x, h.y - best.y) > z.size);
        const gap = best.value - (second?.value ?? z.rest);
        if (!surface || gap > surface.gap) surface = { hit: best, gap };
      });
      let floor = null;
      const top = result.floors[0];
      if (top) {
        // Rival = another place or another level at the same place (that is also a different answer).
        const next = result.floors.find((h) => h.floorId !== top.floorId || Math.hypot(h.x - top.x, h.y - top.y) > top.width);
        floor = { hit: top, gap: top.value - (next?.value ?? result.floorRest ?? 0) };
      }
      return (floor?.gap ?? 0) > (surface?.gap ?? 0) ? floor : surface;
    }

    // ---------- tracker state ----------
    const fresh = () => ({ last: null, zoom: 1, floor: null, blind: 0, aim: null });
    const lock = (tr, hit) => {
      tr.last = hit;
      tr.zoom = hit.zoom;
      tr.floor = hit.floorId;
      tr.aim = null;
    };
    const release = (tr) => {
      tr.last = null;
      tr.zoom = 1;
      tr.floor = null;
    };
    const agree = (a, b) => {
      if (!a || !b || a.floorId !== b.floorId || Math.abs(Math.log(a.zoom / b.zoom)) > 0.14) return false;
      const ca = center(a);
      const cb = center(b);
      return Math.hypot(ca.x - cb.x, ca.y - cb.y) <= Math.max(a.width, b.width);
    };

    let main = fresh();
    let shadow = null; // { edge, mix } — control trackers
    let shown = null; // last shown hit
    let tickNo = 0;
    let failedScans = 0;
    let hidden = 0;
    let blank = 0;
    let reopened = false;
    let pendingAim = null;
    let pendingRescan = false;
    let unconfirmed = 0;
    let seeded = false;
    let aimArea = null;
    let aimTries = 0;
    let area = null;
    const trackers = () => (shadow ? [main, shadow.edge, shadow.mix] : [main]);
    const floorsWithSpots = () => [...floorSpots.keys()];

    function reset() {
      for (const tr of trackers()) release(tr);
      main = fresh();
      shadow = null;
      shown = null;
      hidden = 0;
      blank = 0;
      reopened = false;
      pendingAim = null;
      pendingRescan = false;
      failedScans = 0;
      aimArea = null;
      unconfirmed = 0;
      seeded = false;
    }

    function setArea(next) {
      area = next ?? null;
      reset();
    }

    /** Loads the coarse versions of floors that have waypoints (the scan skips floors not yet loaded). */
    async function warm() {
      // Several at once: in the browser each floor is a separate download and image decode.
      const ids = env.floors.map((f) => f.id);
      let next = 0;
      const worker = async () => {
        while (next < ids.length) await floorMeta(ids[next++]);
      };
      await Promise.all(Array.from({ length: 6 }, worker));
    }

    function describe(hit) {
      if (!hit) return null;
      const c = center(hit);
      return { search: c, full: toFull(c), zoom: hit.zoom, floorId: hit.floorId, value: hit.value, spotId: hit.spotId ?? null };
    }

    /**
     * One step: minimap crop (RGBA) -> state. input: { aim: {x, y} in search-map px, rescan }.
     * Returns { state: 'locked'|'held'|'lost'|'hidden'|'blank', fix, value, mode, areaUsed, debug }.
     */
    async function tick(minimap, input = {}) {
      const held = () => describe(shown);
      // The hint and the request to search again wait until the minimap is visible.
      if (input.aim) pendingAim = { x: input.aim.x, y: input.aim.y, floor: input.aim.floor ?? null };
      if (input.rescan) pendingRescan = true;
      const hide = () => {
        hidden += 1;
        if (hidden >= 2) reopened = true;
        return { state: 'hidden', quiet: hidden < 2, fix: held(), value: 0 };
      };
      // Gates. The player arrow is not visible against a background of its own color (bright water and ice in Nod-Krai), so its
      // absence does not interrupt ongoing tracking: then we may only confirm the position with a strong
      // in-place match ("unsure"), without searching for anything new.
      let unsure = false;
      if (opt.gates !== false) {
        const arrow = opt.gates === 'detail' || hasPlayerArrow(minimap);
        const detail = opt.gates === 'arrow' || hasDetail(minimap);
        if (!arrow) {
          if (!detail || !shown || pendingAim) return hide();
          unsure = true;
        } else if (!detail) {
          hidden = 0;
          blank += 1;
          if (blank >= 2) reopened = true;
          return { state: 'blank', quiet: blank < 2, fix: held(), value: 0 };
        }
      }
      const snapshot = unsure ? { main: { ...main }, shadow: shadow && { edge: { ...shadow.edge }, mix: { ...shadow.mix } } } : null;
      const rescan = !unsure && (pendingRescan || reopened);
      if (!unsure) {
        hidden = 0;
        blank = 0;
        reopened = false;
        pendingRescan = false;
      }
      if (opt.crossCheck && !shadow) shadow = { edge: { ...main }, mix: { ...main } };
      if (pendingAim && !unsure) {
        aimArea = { x: pendingAim.x, y: pendingAim.y, r: AIM_NEAR };
        aimTries = 0;
        for (const tr of trackers()) release(tr);
        pendingAim = null;
      }
      const scanArea = aimArea ?? area;

      tickCache = new Map();
      tickNo += 1;
      let scanned = false;
      let areaUsed = false;
      const debug = {};

      // The waypoint scan is computed at most once per step — the result serves all three trackers.
      let scanJob = null;
      const scan = async (tr, t) => {
        // Every third failed attempt in a row is a "slow" scan: more scales and intermediate zooms.
        // First attempt: waypoints only (fast). Every second failed one: additionally a whole-map sweep.
        // In a selected area (a circle or a hint) the area sweep happens right away.
        scanJob ??= scoped(() => scanSpots(minimap, scanArea, aimArea ? aimTries === AIM_TRIES - 1 : failedScans % 3 === 2, Boolean(scanArea) || (opt.globalScan !== false && failedScans % 2 === 1)));
        const result = await scanJob;
        if (!result) return 'kept';
        const mine = result[t.check ?? 'color'];
        const anchors = tr.last && tr.last.floorId === null ? anchorHits(t, tr.last, result.side, mine.zooms) : undefined;
        scanned = true;
        const top = mostDistinct(mine, anchors);
        debug[t.check ?? 'color'] = { scan: top && { gap: top.gap, ...describe(top.hit) } };
        if (opt.debugScan) {
          const brief = (h) => `${Math.round(toFull(center(h)).x)},${Math.round(toFull(center(h)).y)} p${h.floorId ?? '-'} z${h.zoom.toFixed(2)} ${(h.value * 100).toFixed(0)}% tp${h.spotId}`;
          debug[t.check ?? 'color'].top = { zooms: mine.zooms.map((z) => z.found.slice(0, 3).map(brief).join(' | ') + ` (rest ${(z.rest * 100).toFixed(0)}%)`), floors: mine.floors.slice(0, 5).map(brief).join(' | ') };
        }
        // The crop is mostly void outside the map: too little drawing to search from scratch (tracking continues).
        if (top && opt.voidMask && t.seen < (opt.seenMin ?? 0.45)) top.gap = 0;
        // On maps with little detail a weak match from searching is usually another, similar place.
        if (top && opt.scanMin && top.hit.value < opt.scanMin) top.gap = 0;
        if (top && opt.aliasGuard && top.hit.floorId === null) {
          const alias = aliasGap(t, top.hit);
          debug[t.check ?? 'color'].scan.alias = alias;
          if (alias < (opt.aliasMin ?? 0.08)) top.gap = 0;
        }
        if (top && top.gap >= MIN_GAP) {
          lock(tr, top.hit);
          return 'locked';
        }
        const moved = anchors !== undefined && top?.hit.spotId !== -1;
        if (tr.last && !moved) return 'kept';
        release(tr);
        return 'lost';
      };

      const step = (tr, check) =>
        scoped(async () => {
          const t = makeTemplates(minimap, check);
          const { aim } = tr;
          if (aim) tr.floor = aim.floor;
          const region = aim
            ? boxAround(aim.x, aim.y, AIM_BOX)
            : tr.last
              ? boxAround(center(tr.last).x, center(tr.last).y, Math.round((Math.max(tr.last.width, tr.last.height) / tr.last.zoom) * REGION))
              : undefined;
          if (aim || !region) tr.zoom = 1;
          if (!unsure && (rescan || (!aim && !region))) {
            const outcome = await scan(tr, t);
            if (outcome === 'locked') return 'locked';
            if (outcome === 'lost') return 'released';
          }
          if (!region) return 'held';
          // Floors to check: underground — the other levels of the same cave; on the surface
          // (also after a manual hint) — floors whose rectangle overlaps the window.
          let candidates = [];
          if (tr.floor !== null) {
            const group = floorBox.get(tr.floor)?.group;
            candidates = [...floorBox.values()].filter((f) => f.group === group && f.floorId !== tr.floor);
          } else {
            candidates = [...floorBox.values()].filter(
              (f) => f.x < region.x + region.width && f.x + f.width > region.x && f.y < region.y + region.height && f.y + f.height > region.y,
            );
          }
          const ids = candidates.map((f) => f.floorId);
          const result = await matchAround(t, region, tr.zoom, tr.floor, ids, { k: tr.last?.k ?? 1, tune: tickNo % 2 === 0, wide: Boolean(aim) });
          const hit = choose(result, tr.floor, tr.zoom);
          if ((tr.floor !== null || ids.length > 0) && isLost(hit) && isLost(result.surface) && tr.blind < MAX_BLIND) {
            tr.blind += 1;
            return 'held';
          }
          tr.blind = 0;
          if (hit && !isLost(hit)) {
            lock(tr, hit);
            return 'locked';
          }
          release(tr);
          return 'released';
        });

      let outcome = await step(main);
      let source = main;
      let mode = 'color';
      if (shadow) {
        const { edge, mix } = shadow;
        const edgeOutcome = await step(edge, 'edge');
        await step(mix, 'mix');
        // The mixed tracker settles the dispute between color and edges.
        const vote = agree(mix.last, main.last) ? 'main' : agree(mix.last, edge.last) ? 'edge' : null;
        if (scanned && vote === 'main') shadow.edge = { ...main, aim: null, blind: 0 };
        if (scanned && vote === 'edge') main = { ...edge, aim: null, blind: 0 };
        if (vote === 'edge' && edgeOutcome !== 'held') {
          source = edge;
          outcome = edgeOutcome;
          mode = 'edge';
        }
        debug.vote = vote;
        debug.trackers = { color: describe(main.last), edge: describe(shadow.edge.last), mix: describe(mix.last) };
      }
      if (shadow && opt.confirm && outcome === 'locked' && source.last) {
        const candidate = source.last;
        const a = shown && center(shown);
        const b = center(candidate);
        if (!shown || Math.hypot(a.x - b.x, a.y - b.y) > tplSize(1)) {
          const distinct = !scanned || (debug.mix?.scan?.gap ?? 0) >= (opt.scanMixGap ?? SCAN_MIX_GAP);
          const alone = !scanned && candidate.floorId === null && candidate.zoom >= 0.9 && candidate.value >= STRONG_ALONE;
          const mixed = shadow.mix.last;
          const both = agree(mixed, candidate) && mixed.value >= (opt.mixMin ?? MIX_MIN) && (!seeded || agree(shadow.edge.last, candidate));
          if ((both && distinct) || alone) {
            unconfirmed = 0;
            seeded = false;
          } else {
            unconfirmed += 1;
            seeded = unconfirmed >= SEED_AFTER;
            if (seeded) shadow = { edge: { ...main, aim: null, blind: 0 }, mix: { ...main, aim: null, blind: 0 } };
            outcome = 'held';
            debug.unconfirmed = unconfirmed;
            // A candidate from searching is accepted only in the searching step, under the full criteria.
            // A rejected one must not be "tracked on" by a milder rule nor block further searching.
            if (scanned || unconfirmed >= GIVE_UP_AFTER) {
              for (const tr of trackers()) release(tr);
              unconfirmed = 0;
              seeded = false;
            }
          }
        } else {
          unconfirmed = 0;
          seeded = false;
        }
      }
      if (unsure) {
        const strong = outcome === 'locked' && (source.last?.value ?? 0) >= UNSURE_MIN && (!shadow || debug.vote != null);
        if (!strong) {
          main = snapshot.main;
          shadow = snapshot.shadow;
          return hide();
        }
        hidden = 0;
      }
      if (outcome !== 'held') shown = source.last;
      if (shown) {
        failedScans = 0;
        aimArea = null;
      } else if (scanned) {
        failedScans += 1;
        if (aimArea) {
          // An unconfirmed candidate from this attempt must not block the next, wider one.
          for (const tr of trackers()) release(tr);
          unconfirmed = 0;
          seeded = false;
          if ((aimTries += 1) >= AIM_TRIES) aimArea = null;
          else aimArea = { ...aimArea, r: AIM_RADIUS }; // nothing certain nearby — we search wider
        }
      }
      if (shown && area) {
        // The selected area serves only for the first finding of the position.
        area = null;
        areaUsed = true;
      }
      return {
        state: shown ? (outcome === 'held' ? 'held' : 'locked') : 'lost',
        mode: scanned ? `scan/${mode}` : `track/${mode}`,
        fix: describe(shown),
        value: shown?.value ?? 0,
        areaUsed,
        scanned,
        debug,
      };
    }

    return {
      tick,
      reset,
      setArea,
      warm,
      options: opt,
      // for tests and simulations:
      internals: { floorField, matchField, makeTemplates, scoped, boxAround, toSearch, toFull, surfaceSpots, floorSpots, floorBox, tplSize, spanPx, state: () => ({ main, shadow, shown }) },
    };
  }

  createEngine.hasPlayerArrow = hasPlayerArrow;
  createEngine.hasDetail = hasDetail;
  createEngine.constants = { CENTER_MASK, CITY, TOWN, LOST_BELOW, MIN_GAP, REGION, FLOOR_PAD, FLOOR_STEP, FLOOR_STEP_DEFAULT };
  return createEngine;
});
