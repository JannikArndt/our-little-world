// Serves the game and the relay on one port, with no dependencies.
//   node server/serve.mjs           -> http://localhost:8080
//   node server/serve.mjs 3000

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { attachRelay, roomSizes } from './relay.mjs';
import { Worlds } from './worlds.mjs';
import { createApi } from './api.mjs';
import { buildId } from './buildid.mjs';
import { VERSION } from '../src/core/changelog.js';
import { SCHEMA } from '../src/core/world.js';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const PORT = Number(process.argv[2] || process.env.PORT || 8080);
// Where the world directory lives. A world is ~10 KB, so a family's worth of
// them is nothing; see README for what it costs at scale.
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const TTL_DAYS = Number(process.env.WORLD_TTL_DAYS || 14);
// Read here too, only to say so at boot — api.mjs reads its own copy for the
// actual rate-limiting. A silent env var is a config nobody can see is on.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

const worlds = new Worlds({ dir: DATA_DIR, ttlMs: TTL_DAYS * 24 * 60 * 60 * 1000 });
await worlds.load();
worlds.startWriting();
// how many rooms have somebody in them right now, which is the only number
// here that cannot be worked out after the fact
const api = createApi(worlds, {
  live: () => {
    const sizes = roomSizes();
    let n = 0;
    for (const room in sizes) if (sizes[room] > 0) n++;
    return n;
  },
});

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// What a browser may fetch by name. Not server/ (the code that runs it), not
// package.json, and not DATA_DIR — which defaults to living right under here
// too — so a world's save file is never one guessed URL away.
const PUBLIC_FILES = ['/index.html', '/stats.html', '/map.html', '/site.webmanifest'];
const PUBLIC_DIRS = ['src', 'styles', 'icons'];

// worked out once, at boot: what this server is actually serving
const BUILD = buildId();
const STARTED = new Date().toISOString();

/**
 * Write the build id into the page on the way out.
 *
 * A page saved to a Home Screen has no address bar and no reload button, and
 * iOS keeps it alive in the background for days — so it can be a fortnight old
 * and have no way of knowing. Knowing which build it is lets it ask /version
 * whether there is a newer one. A plain static host does not do this, and the
 * page copes: it just never claims anything is out of date.
 */
function stamp(html) {
  return html.replace(/(<meta name="olw-build" content=")[^"]*("\s*\/?>)/, '$1' + BUILD + '$2');
}

const server = createServer(async (req, res) => {
  try {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    // ignored by browsers over plain http (the LAN address on an iPad), and
    // tells them to stay on https once they have seen the game there
    res.setHeader('strict-transport-security', 'max-age=31536000');
    const url = new URL(req.url, 'http://localhost');
    if (await api(req, res)) return;
    // "is what I pushed live?" — compare `build` with `node server/buildid.mjs`
    if (url.pathname === '/version') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({ version: VERSION, schema: SCHEMA, build: BUILD, startedAt: STARTED }),
      );
      return;
    }
    if (url.pathname === '/rooms') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(roomSizes()));
      return;
    }
    let p;
    try {
      p = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400);
      res.end('bad address');
      return;
    }
    if (p === '/' || p === '') p = '/index.html';
    // the one address here meant to be typed into a browser: the page reads
    // /api/stats, which is the same numbers without the pictures
    if (p === '/stats') p = '/stats.html';
    // the map of the game, worked out in the browser from src/ — a tool for
    // whoever is changing this, not part of the game
    if (p === '/map') p = '/map.html';
    const clean = normalize(p).replace(/^(\.\.[/\\])+/, '');
    const top = clean.split('/')[1] || '';
    if (!PUBLIC_FILES.includes(clean) && !PUBLIC_DIRS.includes(top)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const file = join(ROOT, clean);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403);
      res.end('no');
      return;
    }
    const s = await stat(file).catch(() => null);
    if (!s || !s.isFile()) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    let body = await readFile(file);
    const type = TYPES[extname(file)] || 'application/octet-stream';
    // the page is told which build it is, so it can notice when it is old
    if (type.indexOf('text/html') === 0) body = Buffer.from(stamp(body.toString('utf8')));

    // `no-cache` means "ask me first", not "do not keep it". With a tag to ask
    // with, coming back costs one small question per file instead of the whole
    // game again — and a stale copy can never quietly win.
    const tag = '"' + BUILD + '-' + body.length + '"';
    const asked = String(req.headers['if-none-match'] || '').replace(/^W\//, '');
    res.setHeader('etag', tag);
    res.setHeader('cache-control', 'no-cache');
    if (asked === tag) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': type });
    res.end(body);
  } catch {
    res.writeHead(500);
    res.end('error');
  }
});

attachRelay(server, '/relay');

// A slow-trickled request never gets to hold a socket open for good — this
// governs only the http request/header phase, not a relay socket, which is
// handed off to attachRelay's own upgrade handling the moment it arrives.
server.headersTimeout = 20000;
server.requestTimeout = 30000;

server.listen(PORT, () => {
  const nets = networkInterfaces();
  const addrs = [];
  for (const name of Object.keys(nets))
    for (const n of nets[name] || []) if (n.family === 'IPv4' && !n.internal) addrs.push(n.address);
  console.log('Our Little World  v' + VERSION + '  build ' + BUILD);
  console.log('  http://localhost:' + PORT);
  for (const a of addrs) console.log('  http://' + a + ':' + PORT + '   <- open this on the iPad');
  const s = worlds.stats();
  console.log(
    '  ' +
      s.worlds +
      ' world(s) remembered in ' +
      DATA_DIR +
      ', forgotten after ' +
      TTL_DAYS +
      ' days',
  );
  // config that changes what a request is trusted for, printed once at boot
  // so it is visible without going and checking the environment separately
  console.log(
    '  rate limits: ' +
      (TRUST_PROXY
        ? 'trusting X-Real-IP / X-Forwarded-For (TRUST_PROXY=1) — per real visitor'
        : 'not trusting a proxy header — shared across everyone behind one address'),
  );
});

// Whatever happens, the worlds people were playing in get written down first.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    worlds.close().then(
      () => process.exit(0),
      () => process.exit(0),
    );
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
