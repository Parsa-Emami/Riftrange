import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWebServer } from './serve-web.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const health = '/api/v1/health';
const check = '/api/v1/plan/check';

function engineRequest(port, path, body) {
  return fetch('http://' + host + ':' + port + path, {
    ...(body ? { method: 'POST', body, headers: { 'content-type': 'application/json' } } : {}),
    signal: AbortSignal.timeout(3000), redirect: 'error',
  });
}

function forward(port) {
  return async (req, send) => {
    const isCheck = req.url === check;
    if (!isCheck && req.url !== health) return send(503, '{"error":"engine_not_integrated"}');
    if (req.method !== (isCheck ? 'POST' : 'GET')) return send(405, '{"error":"method_not_allowed"}');
    if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)
      return send(403, '{"error":"invalid_origin"}');
    let body;
    try {
      if (isCheck) {
        if (req.headers['content-type'] !== 'application/json') return send(415, '{"error":"json_required"}');
        const chunks = [];
        let bytes = 0;
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          bytes += chunk.length;
          if (bytes > 2048) {
            req.resume();
            return send(413, '{"error":"plan_too_large"}');
          }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const response = await engineRequest(port, isCheck ? check : health, body);
      send(response.status, await response.text());
    } catch {
      send(503, '{"error":"engine_unavailable"}');
    }
  };
}

async function start(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--port' || !/^\d{1,5}$/.test(args[1]) || +args[1] > 65535))
    throw new Error('Usage: npm start -- --port 4173');
  const binary = resolve(root, 'dist/bin/riftrange');
  try {
    await access(binary);
    await access(resolve(root, 'dist/web/index.html'));
  } catch { throw new Error('Setup incomplete. Run npm run setup.'); }
  const config = JSON.parse(await readFile(resolve(root, 'ops/web/runtime-config.json'), 'utf8'));
  const child = spawn(binary, [], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
  let stopping = false;
  let server;
  function stop(code, message) {
    if (stopping) return;
    stopping = true;
    process.exitCode = code;
    if (message) console.error(message);
    server?.close();
    server?.closeAllConnections();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const deadline = setTimeout(() => child.kill('SIGKILL'), 3000);
      deadline.unref();
      child.once('exit', () => clearTimeout(deadline));
    }
  }
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => stop(0));
  child.once('error', err => stop(1, 'Cannot launch RiftRange: ' + err.message));
  child.once('exit', () => stop(1, 'RiftRange engine exited unexpectedly.'));
  const deadline = setTimeout(() => stop(1, 'Engine startup timed out.'), 8000);
  try {
    const [line] = await once(createInterface({ input: child.stdout }), 'line');
    const port = Number(line);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid engine port.');
    const response = await engineRequest(port, health);
    const info = await response.json();
    if (!response.ok || info.service !== 'riftrange' || info.status !== 'ok' || info.version !== '0.0.1' || info.execution !== false)
      throw new Error('Unexpected engine health response.');
    if (stopping) return;
    server = createWebServer({ root: resolve(root, 'dist/web'), config, projectId: 'riftrange', engine: forward(port) });
    server.once('error', error => stop(1, error.message));
    server.listen(Number(args[1] ?? 4173), host, () => {
      if (stopping) return server.close();
      console.log(JSON.stringify({ host, port: server.address().port, enginePort: port, enginePid: child.pid, ...info }));
    });
  } catch (err) {
    stop(1, err.message);
  } finally { clearTimeout(deadline); }
}
start(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
