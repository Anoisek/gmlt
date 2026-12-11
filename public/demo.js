// Demo mode (?demo): instead of a real game screen it generates a synthetic 1920x1080 frame with a minimap
// rendered from the map around a moving point. Lets you test the whole pipeline without the game.
import { minimapRect } from './tracker.js';

const W = 1920;
const H = 1080;

// Share of nearly black pixels (undiscovered area outside the map) in a square around the point.
function darkShare(ctx, x, y, half) {
  const { data } = ctx.getImageData(Math.round(x - half), Math.round(y - half), half * 2, half * 2);
  let dark = 0;
  for (let p = 0; p < data.length; p += 4) if (data[p] + data[p + 1] + data[p + 2] < 110) dark += 1;
  return dark / (data.length / 4);
}

function variance(ctx, x, y, half) {
  const { data } = ctx.getImageData(x - half, y - half, half * 2, half * 2);
  let sum = 0;
  let sumSq = 0;
  for (let p = 0; p < data.length; p += 4) {
    sum += data[p + 1];
    sumSq += data[p + 1] ** 2;
  }
  const n = data.length / 4;
  return sumSq / n - (sum / n) ** 2;
}

// Start on land: no black (undiscovered) pixels and a distinct texture, not on open sea.
function findStart(map, ctx) {
  let best = null;
  for (let i = 0; i < 200; i += 1) {
    const x = Math.round(map.canvas.width * (0.2 + Math.random() * 0.6));
    const y = Math.round(map.canvas.height * (0.2 + Math.random() * 0.6));
    // Small maps sit on a black background and almost every 400 px window touches the void — there it is
    // enough for the immediate neighbourhood of the point to be map.
    if (map.meta.engine?.voidMask ? darkShare(ctx, x, y, 60) > 0.2 : darkShare(ctx, x, y, 200) > 0) continue;
    const v = variance(ctx, x, y, 40);
    if (!best || v > best.v) best = { x, y, v };
  }
  return best ? { x: best.x, y: best.y } : { x: map.canvas.width / 2, y: map.canvas.height / 2 };
}

export function createDemoStream(map, scaleK = 1) {
  const { minimapSpan, searchScale } = map.meta;
  const screen = document.createElement('canvas');
  screen.width = W;
  screen.height = H;
  const ctx = screen.getContext('2d');
  const rect = minimapRect(W, H, 'keyboard', { dx: 0, dy: 0, scale: 1 });
  const cx = rect.x + rect.side / 2;
  const cy = rect.y + rect.side / 2;
  const k = rect.side / (minimapSpan * scaleK * searchScale); // screen px per search-map px
  const radius = rect.side * 0.7;

  const mapCtx = map.canvas.getContext('2d', { willReadFrequently: true });
  const truth = findStart(map, mapCtx);
  const demo = { truth, speed: 12, teleport: (x, y) => Object.assign(truth, { x, y }) };
  let heading = Math.random() * Math.PI * 2;
  let lastTime = performance.now();

  const frame = () => {
    const now = performance.now();
    const dt = Math.min(0.5, (now - lastTime) / 1000);
    lastTime = now;
    heading += (Math.random() - 0.5) * 0.3;
    const nx = truth.x + Math.cos(heading) * demo.speed * dt;
    const ny = truth.y + Math.sin(heading) * demo.speed * dt;
    if (darkShare(mapCtx, nx, ny, 60) > 0) heading += Math.PI / 2; // do not leave the map
    else Object.assign(truth, { x: nx, y: ny });

    ctx.fillStyle = '#3b4a3f';
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();
    ctx.translate(cx, cy);
    ctx.scale(k, k);
    ctx.drawImage(map.canvas, -truth.x, -truth.y);
    ctx.restore();
    // player arrow and a few "icons", like on a real minimap
    ctx.fillStyle = '#29c5f6'; // player arrow blue — the tracker recognises the minimap by it
    ctx.beginPath();
    ctx.moveTo(cx, cy - 15);
    ctx.lineTo(cx + 10, cy + 13);
    ctx.lineTo(cx - 10, cy + 13);
    ctx.fill();
    ctx.fillStyle = '#4fc3f7';
    for (const [ox, oy] of [[40, -30], [-50, 20], [15, 55]]) {
      ctx.beginPath();
      ctx.arc(cx + ox, cy + oy, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  frame();
  const timer = setInterval(frame, 200);
  const stream = screen.captureStream(5);
  const track = stream.getVideoTracks()[0];
  track.addEventListener('ended', () => clearInterval(timer));
  const stopTrack = track.stop.bind(track);
  track.stop = () => (clearInterval(timer), stopTrack()); // a manual stop() does not fire 'ended'
  window.__demo = demo;
  return stream;
}

// Mode ?replay=name: replays a saved real game frame (public/replay/name.jpg) as the "screen".
export async function createReplayStream(name = 'frame') {
  if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error('invalid frame name');
  const image = await createImageBitmap(await (await fetch(`replay/${name}.jpg`)).blob());
  const screen = document.createElement('canvas');
  screen.width = image.width;
  screen.height = image.height;
  const ctx = screen.getContext('2d');
  const frame = () => ctx.drawImage(image, 0, 0);
  frame();
  const timer = setInterval(frame, 200);
  const stream = screen.captureStream(5);
  stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer));
  return stream;
}
