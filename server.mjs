// Minimal static file server for running the tracker page on your own computer (npm start).
// It listens on localhost only. The public site is plain static hosting and needs none of this.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 5173;
// Developer diagnostics: with ?debug the page saves a frame / crop / info to ./debug (fixed names only).
const DEBUG_DIR = path.join(ROOT, 'debug');
const DEBUG_FILES = { '/debug/frame': 'frame.jpg', '/debug/crop': 'crop.png', '/debug/info': 'info.json' };
const DEBUG_LIMIT = 8 * 1024 * 1024;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};
// Same policy as public/_headers (used by the hosted site), so local runs catch anything it would block.
// 'unsafe-eval' is required by OpenCV.js (its bindings build functions at run time); scripts still load only from this site.
const HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; worker-src 'self'; style-src 'self'; " +
    "img-src 'self' blob: data:; media-src 'self' blob: mediastream:; connect-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'display-capture=(self), camera=(), microphone=(), geolocation=()',
};

function saveDebug(req, res, name) {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > DEBUG_LIMIT) {
      if (!res.headersSent) res.writeHead(413, { Connection: 'close' }).end();
      req.destroy();
    } else chunks.push(chunk);
  });
  req.on('end', () => {
    if (res.headersSent) return;
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    fs.writeFile(path.join(DEBUG_DIR, name), Buffer.concat(chunks), () => res.writeHead(204).end());
  });
}

http
  .createServer((req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (req.method === 'POST') {
      // Only the page served from this server may write, and only the three fixed files.
      const name = Object.hasOwn(DEBUG_FILES, pathname) ? DEBUG_FILES[pathname] : null;
      if (!name || req.headers.origin !== `http://localhost:${PORT}`) {
        res.writeHead(403).end();
        return;
      }
      saveDebug(req, res, name);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    if (pathname.endsWith('/')) pathname += 'index.html';
    const file = path.join(PUBLIC, pathname);
    if (!file.startsWith(PUBLIC + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, HEADERS).end('Not found');
        return;
      }
      res.writeHead(200, {
        ...HEADERS,
        'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'no-cache',
      });
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(file).pipe(res);
    });
  })
  .listen(PORT, '127.0.0.1', () => console.log(`http://localhost:${PORT}`));
