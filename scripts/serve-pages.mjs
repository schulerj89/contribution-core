/**
 * Serves dist-pages at the SAME subpath GitHub Pages will use.
 *
 * Mounting at `/` would not test the thing most likely to break. A subpath
 * deploy fails on absolute asset URLs, on the Worker's `new URL(...,
 * import.meta.url)`, and on any hand-written link that forgot the prefix —
 * none of which are visible when everything is served from the root.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-pages');
const BASE = process.env['PAGES_BASE'] ?? '/contribution-core/';
const PORT = Number(process.env['PAGES_PORT'] ?? 4173);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', `http://localhost:${PORT}`);

  if (!url.pathname.startsWith(BASE)) {
    // Exactly what Pages does for a path outside the repo subpath.
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end(`not under ${BASE}`);
    return;
  }

  let relative = url.pathname.slice(BASE.length) || 'index.html';
  if (relative.endsWith('/')) relative += 'index.html';

  // `normalize` collapses any ../ before it can escape the served directory.
  const file = join(ROOT, normalize(relative).replace(/^(\.\.[/\\])+/, ''));

  if (!existsSync(file) || !statSync(file).isFile()) {
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
    return;
  }

  response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(response);
});

server.listen(PORT, () => {
  console.log(`serving dist-pages at http://localhost:${PORT}${BASE}`);
  console.log(`  landing page  http://localhost:${PORT}${BASE}`);
  console.log(`  live app      http://localhost:${PORT}${BASE}app/`);
});
