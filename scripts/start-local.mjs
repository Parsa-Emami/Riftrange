import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createWebServer } from './serve-web.mjs';
import { ensurePodmanStorage } from './oss-bootstrap.mjs';
import { probeHost } from './verify-resources.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));

function parseArgs(args) {
  const options = { host: '127.0.0.1', webPort: 4173, enginePort: 4174 };
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    const value = args[index + 1];
    if (!key.startsWith('--') || !value) throw new Error('Usage: npm start -- [--host 127.0.0.1] [--web-port 4173] [--engine-port 4174]');
    if (key === '--host') options.host = value;
    else if (key === '--web-port') options.webPort = Number(value);
    else if (key === '--engine-port') options.enginePort = Number(value);
    else throw new Error('Unsupported local startup option: ' + key);
    index++;
  }
  return options;
}

function validPort(value) { return Number.isInteger(value) && value >= 1 && value <= 65535; }

async function closeServer(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise(resolveClose => server.close(() => resolveClose()));
}

async function waitForEngine(url, childState, fetchFn, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (childState.error) throw new Error('Engine process could not start: ' + childState.error.message);
    if (childState.exit) throw new Error('Engine exited before becoming healthy (code=' + childState.exit.code + ', signal=' + childState.exit.signal + ').');
    try {
      const response = await fetchFn(url + '/healthz', { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        const body = await response.json();
        if (body.service === 'riftrange-engine' && body.provider?.rootless === true && body.provider?.network_backend === 'netavark') return body;
      }
    } catch {}
    await delay(100);
  }
  throw new Error('Engine health deadline exceeded; check Podman rootless prerequisites and port availability.');
}

function listen(server, port, host) {
  return new Promise((accept, reject) => {
    const onError = error => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); accept(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function runLocal(options = {}) {
  const host = options.host ?? '127.0.0.1';
  const webPort = options.webPort ?? 4173;
  const enginePort = options.enginePort ?? 4174;
  const appRoot = resolve(options.root ?? root);
  const webRoot = resolve(options.webRoot ?? resolve(appRoot, 'dist/web'));
  const engineBinary = resolve(options.engineBinary ?? resolve(appRoot, 'dist/engine/riftrange'));
  const configPath = resolve(options.configPath ?? resolve(appRoot, 'ops/web/runtime-config.json'));
  const env = options.env ?? process.env;
  const spawnFn = options.spawnFn ?? spawn;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 12000;
  if (host !== '127.0.0.1' || !validPort(webPort) || !validPort(enginePort) || webPort === enginePort) {
    throw new Error('The local stack requires distinct valid ports and a 127.0.0.1 bind.');
  }
  await (options.ensureStorage ?? ensurePodmanStorage)({ env, create: false, home: options.home, uid: options.uid, platform: options.platform });
  const manifest = options.manifest ?? JSON.parse(await readFile(resolve(appRoot, 'docs/engineering/toolchain-lock.json'), 'utf8'));
  const report = (options.probe ?? probeHost)(manifest, options.probeOptions);
  if (!report.passed) throw new Error('Host prerequisites failed: ' + report.blockers.join('; '));
  await access(engineBinary).catch(() => { throw new Error('Go engine binary is missing. Run npm run setup first.'); });
  await access(resolve(webRoot, 'index.html')).catch(() => { throw new Error('Web build is missing. Run npm run setup first.'); });
  const product = JSON.parse(await readFile(resolve(appRoot, 'ops/web/brand.json'), 'utf8'));
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const engineUrl = 'http://127.0.0.1:' + enginePort;
  const childState = { exit: null, error: null };
  const child = spawnFn(engineBinary, ['serve', '--host', '127.0.0.1', '--port', String(enginePort)], {
    cwd: appRoot, env, stdio: 'inherit', windowsHide: true,
  });
  let resolveChildExit;
  const childExit = new Promise(accept => { resolveChildExit = accept; });
  child.once('error', error => { childState.error = error; resolveChildExit({ code: null, signal: null, error }); });
  child.once('exit', (code, signal) => {
    childState.exit = { code, signal };
    resolveChildExit(childState.exit);
  });
  let server;
  let stopping = false;
  let stopPromise;
  let resolveClosed;
  const closed = new Promise(accept => { resolveClosed = accept; });
  const stop = (signal = 'SIGTERM') => {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopPromise = (async () => {
      await closeServer(server);
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      let result = await Promise.race([childExit, delay(5000).then(() => null)]);
      if (!result) {
        child.kill('SIGKILL');
        result = await childExit;
      }
      const outcome = { ...result, unexpected: false };
      resolveClosed(outcome);
      return outcome;
    })();
    return stopPromise;
  };
  child.once('exit', result => {
    if (!stopping) {
      stopping = true;
      void closeServer(server).then(() => resolveClosed({ ...result, unexpected: true }));
    }
  });
  try {
    await waitForEngine(engineUrl, childState, fetchFn, timeoutMs);
    server = createWebServer({ root: webRoot, config, projectId: product.slug, engineUrl, fetchImpl: fetchFn });
    server.maxRequestsPerSocket = 1000;
    await listen(server, webPort, host);
    const ready = await fetchFn('http://127.0.0.1:' + webPort + '/readyz', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
    if (!ready.ok) throw new Error('Web server did not reach full-stack readiness.');
    return { child, server, stop, closed, webUrl: 'http://127.0.0.1:' + webPort, engineUrl };
  } catch (error) {
    stopping = true;
    await closeServer(server);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await Promise.race([childExit, delay(5000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const app = await runLocal(parseArgs(process.argv.slice(2)));
    console.log(JSON.stringify({ service: 'riftrange-local-stack', web: app.webUrl, engine: app.engineUrl, scope: 'loopback-only; plan-validation-only; no lab execution' }));
    process.once('SIGINT', () => { void app.stop('SIGTERM'); });
    process.once('SIGTERM', () => { void app.stop('SIGTERM'); });
    const outcome = await app.closed;
    if (outcome.unexpected || (outcome.code !== 0 && outcome.signal !== 'SIGTERM')) process.exitCode = 1;
  } catch (error) {
    console.error('Local startup failed: ' + error.message);
    process.exitCode = 1;
  }
}
