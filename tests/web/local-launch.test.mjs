import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const fixture = name => readFile(join(root, 'tests/fixtures/riftrange/C03', name + '.json'), 'utf8');

function launch(t, port = 0) {
  const proc = spawn(process.execPath, ['scripts/start-local.mjs', '--port', String(port)], { cwd: root });
  const done = once(proc, 'exit');
  const lines = createInterface({ input: proc.stdout });
  let log = '';
  proc.stderr.on('data', b => { log += b; });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM');
  });
  return { proc, done, errors: () => log, async ready() {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
      done.then(() => { throw new Error('Launch failed ' + log); }),
    ]);
    return JSON.parse(line);
  } };
}

async function available(port) {
  const socket = createServer();
  socket.listen(port, '127.0.0.1');
  await once(socket, 'listening');
  await new Promise(resolve => socket.close(resolve));
}

test('real Go engine verifies both fixtures before and after restart, then releases both sockets', {timeout: 25000}, async t => {
  let port = 0;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const app = launch(t, port);
    const state = await app.ready();
    port = state.port;
    const base = 'http://127.0.0.1:' + port;
    assert.deepEqual(await (await fetch(base + '/api/v1/health')).json(),
      {service:'riftrange', version:'0.0.1', status:'ok', execution:false});
    assert.equal((await (await fetch(base + '/readyz')).json()).engineReady, true);
    const check = (body, headers={}) => fetch(base + '/api/v1/plan/check', {
      method:'POST', body, headers:{'content-type':'application/json', ...headers},
    });
    for (const [name, code, expected] of [['positive',200,'plan_valid'],['negative',422,'capability_denied']]) {
      const response = await check(await fixture(name));
      assert.equal(response.status, code);
      const result = await response.json();
      assert.equal(result.status, expected);
      assert.equal(result.execution, false);
    }
    const malformed = await check('{');
    assert.equal(malformed.status, 400);
    assert.equal((await malformed.json()).status, 'invalid_plan');
    const oversized = await check(' '.repeat(2049));
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).error, 'plan_too_large');
    const outside = await check('{}', {origin:'http://outside.invalid'});
    assert.equal(outside.status, 403);
    assert.equal((await outside.json()).error, 'invalid_origin');
    const disabled = await fetch(base + '/api/v1/run');
    assert.equal(disabled.status, 503);
    assert.equal((await disabled.json()).error, 'engine_not_integrated');
    app.proc.kill(signal);
    assert.equal((await app.done)[0], 0);
    await available(port);
    await available(state.enginePort);
  }
});

test('occupied port preserves the existing listener and exits nonzero', {timeout: 12000}, async t => {
  const held = createServer();
  t.after(() => held.close());
  held.listen(0, '127.0.0.1');
  await once(held, 'listening');
  const app = launch(t, held.address().port);
  assert.equal((await app.done)[0], 1);
  assert.match(app.errors(), /EADDRINUSE/);
  assert.ok(held.listening);
});

test('unexpected child loss stops the supervisor and frees the web port', {timeout: 12000}, async t => {
  const app = launch(t);
  const state = await app.ready();
  process.kill(state.enginePid, 'SIGKILL');
  assert.equal((await app.done)[0], 1);
  assert.match(app.errors(), /exited unexpectedly/);
  await available(state.port);
});

test('missing Go or interrupted web build cannot leave a launchable binary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rr-setup-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  for (const name of ['scripts/oss-bootstrap.mjs','docs/engineering/toolchain-lock.json']) {
    await cp(join(root,name),join(dir,name));
  }
  await mkdir(join(dir,'dist/bin'), {recursive:true});
  await writeFile(join(dir,'package.json'), JSON.stringify({scripts:{build:'node -e "process.exit(3)"'}}));
  for (const [path, error] of [['', /install Go/], [process.env.PATH, /failed at npm run build/]]) {
    const binary = join(dir,'dist/bin/riftrange');
    await writeFile(binary, 'previous build');
    const result = spawnSync(process.execPath,['scripts/oss-bootstrap.mjs','setup','--skip-install'], {
      cwd:dir,env:{...process.env, PATH:path},encoding:'utf8',timeout:15000,
    });
    assert.equal(result.status,1);
    assert.match(result.stderr,error);
    await assert.rejects(access(binary),{code:'ENOENT'});
  }
});

test('parent pipe loss terminates the child without an orphan listener', {timeout: 12000}, async t => {
  const app = launch(t);
  const state = await app.ready();
  app.proc.kill('SIGKILL');
  await app.done;
  for (let i = 0; i < 30; i++) {
    try { await available(state.enginePort); return; }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  assert.fail('Engine listener survived its parent');
});
