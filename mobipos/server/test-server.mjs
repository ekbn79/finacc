// Serves MobiPOS and the stand-in API for local development and tests. Not for production use.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StandIn } from '../public/standin.js';
import { sampleShop } from '../public/sample.js';

const root = fileURLToPath(new URL('../public', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

export function makeServer(standin = new StandIn(sampleShop())) {
  let queue = Promise.resolve();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST' };
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body)); };
    if (url.pathname.startsWith('/api/pos/v1/')) {
      if (server.robotCheck) return res.writeHead(server.robotCheck, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' }).end('<html><title>Are you a robot?</title></html>');
      if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
      try {
        const chunks = []; let size = 0;
        for await (const c of req) { if ((size += c.length) > 2e6) return send(413, { error: { code: 'too_large', message: 'Too much data' } }); chunks.push(c); }
        const body = size ? JSON.parse(Buffer.concat(chunks)) : {};
        const token = (req.headers.authorization || '').replace(/^Bearer /, '');
        const route = req.method + ' ' + url.pathname.slice('/api/pos/v1'.length);
        const one = /^GET \/collections\/([\w-]+)$/.exec(route);
        const work = one ? () => standin.collection(token, one[1]) : { 'POST /pair': () => standin.pair(body.code, body.device_name), 'GET /catalog': () => standin.catalog(token, url.searchParams.get('since')),
          'GET /fiscal': () => standin.fiscal(token, (url.searchParams.get('ids') || '').split(',')), 'POST /collections': () => standin.collect(token, body), 'POST /events': () => standin.events(token, body.events) }[route];
        if (!work) return send(404, { error: { code: 'not_found', message: 'No such call' } });
        const out = await (queue = queue.catch(() => {}).then(work));
        if (server.dropReplies > 0) { server.dropReplies--; return req.socket.destroy(); }
        send(200, out);
      } catch (e) {
        if (!e.status) console.error(e);
        send(e.status || (e instanceof SyntaxError ? 400 : 500), { error: { ...e.body, code: e.code || 'internal', message: e.status ? e.message : 'Something went wrong' } });
      }
      return;
    }
    const file = normalize(join(root, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(root + sep)) return res.writeHead(403).end();
    try { const data = await readFile(file); res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }).end(data); }
    catch { res.writeHead(404).end('Not found'); }
  });
  server.standin = standin;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8080;
  makeServer().listen(port, '127.0.0.1', () => console.log(`MobiPOS on http://localhost:${port}  pairing code TRYMOB1P`));
}
