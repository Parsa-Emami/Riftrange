import http from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { resolve, relative, extname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateRuntimeConfig } from '../apps/web/src/lib/runtime-config.mjs';

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
const apiRoutes = new Map([['/api/v1/status', 'GET'], ['/api/v1/version', 'GET'], ['/api/v1/plans/validate', 'POST']]);
const maxApiBytes = 64 * 1024;

function assertLoopbackEngine(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Engine URL must be an unauthenticated HTTP loopback endpoint.');
  }
  return parsed.origin;
}

async function readLimited(stream, limit) {
  if (!stream) throw new Error('missing_body');
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('body_limit');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readRequestBody(req, limit) {
  const length = Number(req.headers['content-length'] ?? 0);
  if (Number.isFinite(length) && length > limit) throw new Error('body_limit');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body_limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createWebServer({ root, config, projectId, engineUrl, fetchImpl = fetch }) {
  const valid = validateRuntimeConfig(config, projectId);
  const upstream = engineUrl ? assertLoopbackEngine(engineUrl) : null;
  const publicRoot = resolve(root);
  const within = path => { const diff = relative(publicRoot, path); return diff !== '..' && !diff.startsWith('../') && !isAbsolute(diff); };
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000, keepAliveTimeout: 5000, maxHeaderSize: 16384 }, async (req, res) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const localAuthority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?$/i.exec(req.headers.host ?? '');
    if (!localAuthority || (localAuthority[1] && (Number(localAuthority[1]) < 1 || Number(localAuthority[1]) > 65535))) { send(403, '{"error":"invalid_host"}'); return; }
    if (!['GET', 'HEAD', 'POST'].includes(req.method ?? '')) { res.setHeader('Allow', 'GET, HEAD'); send(405, '{"error":"method_not_allowed"}'); return; }
    let path;
    try {
      path = decodeURIComponent((req.url ?? '/').split('?')[0]);
      if (!path.startsWith('/') || path.includes('\\') || path.includes('\0') || path.split('/').some(part => part.startsWith('.'))) throw new Error();
    } catch { send(400, '{"error":"invalid_path"}'); return; }
    if (path === '/healthz') {
      if (!['GET', 'HEAD'].includes(req.method ?? '')) { res.setHeader('Allow', 'GET, HEAD'); send(405, '{"error":"method_not_allowed"}'); return; }
      send(200, '{"status":"ok","scope":"web-process"}'); return;
    }
    if (path === '/readyz') {
      if (!['GET', 'HEAD'].includes(req.method ?? '')) { res.setHeader('Allow', 'GET, HEAD'); send(405, '{"error":"method_not_allowed"}'); return; }
      try {
        await stat(resolve(publicRoot, 'index.html'));
        let engineReady = false;
        if (upstream) {
          const response = await fetchImpl(upstream + '/healthz', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(1000) });
          if (response.ok) {
            const body = await response.json();
            engineReady = body.service === 'riftrange-engine' && body.provider?.rootless === true && body.provider?.network_backend === 'netavark';
          }
        }
        send(engineReady ? 200 : 503, JSON.stringify({ status: engineReady ? 'ready' : 'not_ready', scope: 'local-stack', engineReady }));
      } catch { send(503, '{"status":"not_ready","scope":"local-stack","engineReady":false}'); }
      return;
    }
    if (path === '/api' || path.startsWith('/api/')) {
      const method = apiRoutes.get(path);
      if (!upstream) { send(503, '{"error":"engine_unavailable"}'); return; }
      if (!method) { send(404, '{"error":"not_found"}'); return; }
      if (req.method !== method) { res.setHeader('Allow', method); send(405, '{"error":"method_not_allowed"}'); return; }
      let body;
      if (method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) { send(415, '{"error":"content_type_must_be_json"}'); return; }
        try { body = await readRequestBody(req, maxApiBytes); }
        catch { send(413, '{"error":"request_body_too_large"}'); return; }
      }
      try {
        const response = await fetchImpl(upstream + path, {
          method, body, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
          cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
        });
        const contentType = response.headers.get('content-type') ?? '';
        if (!contentType.toLowerCase().startsWith('application/json')) { send(502, '{"error":"invalid_engine_response"}'); return; }
        let responseBody;
        try { responseBody = await readLimited(response.body, maxApiBytes); }
        catch { send(502, '{"error":"engine_response_too_large"}'); return; }
        send(response.status, responseBody);
      } catch { send(503, '{"error":"engine_unavailable"}'); }
      return;
    }
    if (req.method === 'POST') { res.setHeader('Allow', 'GET, HEAD'); send(405, '{"error":"method_not_allowed"}'); return; }
    if (path === '/runtime-config.json') { send(200, JSON.stringify(valid)); return; }
    const asset = path.startsWith('/assets/');
    if (!(asset || ['/', '/index.html', '/icon.svg', '/manifest.webmanifest', '/robots.txt'].includes(path))) { send(404, '{"error":"not_found"}'); return; }
    try {
      const filename = await realpath(resolve(publicRoot, '.' + (path === '/' ? '/index.html' : path)));
      if (!within(filename) || !(await stat(filename)).isFile()) { send(404, '{"error":"not_found"}'); return; }
      const bytes = await readFile(filename);
      res.writeHead(200, { 'Content-Type': types[extname(filename)] ?? 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch { send(404, '{"error":"not_found"}'); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const options = { host: '127.0.0.1', port: '4173', root: 'dist/web', config: 'ops/web/runtime-config.json' };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || !Object.hasOwn(options, key) || !args[i + 1]) throw new Error('Usage: node scripts/serve-web.mjs [--host 127.0.0.1] [--port 4173] [--root dist/web] [--config path]');
    options[key] = args[i + 1];
  }
  if (!['127.0.0.1', '::1'].includes(options.host)) throw new Error('Bind to loopback and use the documented TLS proxy.');
  if (!/^\d+$/.test(options.port) || +options.port < 1 || +options.port > 65535) throw new Error('Invalid port.');
  const product = JSON.parse(await readFile(new URL('../ops/web/brand.json', import.meta.url), 'utf8'));
  const config = JSON.parse(await readFile(resolve(options.config), 'utf8'));
  await stat(resolve(options.root, 'index.html'));
  const server = createWebServer({ root: options.root, config, projectId: product.slug });
  server.maxRequestsPerSocket = 1000;
  server.on('error', error => { console.error(error.message); process.exitCode = 1; });
  server.listen(+options.port, options.host, () => console.log(JSON.stringify({ service: product.slug + '-web', host: options.host, port: +options.port, engineReady: false })));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => { server.closeAllConnections(); process.exit(1); }, 10000).unref();
  });
}
