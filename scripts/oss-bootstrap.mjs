import { mkdirSync, rmSync, renameSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const bin = resolve(root, 'dist/bin/riftrange');
export const supportedNode = version => { const [major, minor] = version.replace(/^v/, '').split('.').map(Number); return major === 24 && minor >= 19; };
export function setup(args = [], run = spawnSync, version = process.version) {
  if (!supportedNode(version)) throw new Error('Use Node 24.19 or a newer Node 24 release.');
  if (args.some(arg => !['--check', '--skip-install'].includes(arg))) throw new Error('Supported setup options: --check, --skip-install');
  const pin = JSON.parse(readFileSync(resolve(root, 'docs/engineering/toolchain-lock.json'), 'utf8')).engine_toolchain;
  const steps = [
    ['go', 'version'],
    ...(args.includes('--skip-install') ? [] : [['npm', 'ci', '--ignore-scripts', '--no-fund']]),
    ['npm', 'run', 'build'],
    ['go', 'build', '-mod=readonly', '-o', bin + '.pending', './cmd/riftrange'],
  ];
  if (args.includes('--check')) return { executed: false, steps, engineReady: false };
  if (!process.env.npm_execpath) throw new Error('Run this command through npm run setup.');
  const env = { ...process.env, GOTOOLCHAIN: 'local', GOWORK: 'off', GOPROXY: 'off' };
  for (const [tool, ...params] of steps) {
    const versionCheck = params[0] === 'version';
    const result = tool === 'go'
      ? run(tool, params, { cwd: root, env, encoding: 'utf8', stdio: versionCheck ? 'pipe' : 'inherit' })
      : run(process.execPath, [process.env.npm_execpath, ...params], { cwd: root, stdio: 'inherit' });
    if (versionCheck && result.stdout?.trim() !== 'go version go' + pin + ' linux/amd64')
      throw new Error('Setup failed: install Go ' + pin + ' for linux/amd64 on PATH.');
    if (result.error || result.status !== 0) throw new Error('Setup failed at ' + tool + ' ' + params.join(' '));
  }
  return { executed: true, steps, capability: 'plan-check', engineBuilt: true, engineReady: false };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'doctor') {
      let built = false; try { await access(new URL('../dist/web/index.html', import.meta.url)); built = true; } catch {}
      let engineBuilt = false;
      try { await access(resolve(root, 'dist/bin/riftrange')); engineBuilt = true; } catch {}
      const state = JSON.parse(await readFile(new URL('../plans/project-state.json', import.meta.url), 'utf8'));
      console.log(JSON.stringify({ nodeSupported: supportedNode(process.version), webAssetsBuilt: built, readiness: state.readiness, engineBuilt, coreReady: state.core_ready, start: 'npm start', next: 'npm run plan -- next' }, null, 2));
      if (!built || !engineBuilt || !supportedNode(process.version)) process.exitCode = 1;
    } else {
      const args = process.argv.slice(3);
      // Validate arguments before invalidating any previous build.
      setup([...args, '--check']);
      if (!args.includes('--check')) {
        mkdirSync(resolve(root, 'dist/bin'), { recursive: true });
        rmSync(bin, { force: true });
      }
      const result = setup(args);
      if (result.executed) renameSync(bin + '.pending', bin);
      console.log(JSON.stringify({ ...result, start: 'npm start', note: 'No execution provider is started.' }, null, 2));
    }
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
