import { spawnSync } from 'node:child_process';
import { readFile, access, stat, mkdir, writeFile, rename, chmod } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { probeHost } from './verify-resources.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
export const supportedNode = version => {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major === 24 && minor >= 19;
};

async function ensurePrivateDirectory(path, uid) {
  const info = await stat(path);
  if (!info.isDirectory() || (uid !== null && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error('Runtime directory must be owned by the current user and have mode 0700: ' + path);
  }
}

export async function ensurePodmanStorage({
  env = process.env, home = homedir(), uid = process.getuid?.() ?? null,
  platform = process.platform, create = true, run = spawnSync,
} = {}) {
  if (env.CONTAINERS_STORAGE_CONF) {
    const configured = resolve(env.CONTAINERS_STORAGE_CONF);
    const info = await stat(configured).catch(() => null);
    if (!info?.isFile()) throw new Error('CONTAINERS_STORAGE_CONF points to a missing file.');
    return { path: configured, source: 'operator-or-CI configuration', created: false };
  }
  if (platform !== 'linux') throw new Error('The C03 local engine currently supports Linux x86_64 only.');
  if (uid === null || uid === 0) throw new Error('Run RiftRange as a non-root user; privileged execution is not supported.');
  const configPath = join(home, '.config', 'riftrange', 'storage.conf');
  if (!create) {
    const info = await stat(configPath).catch(() => null);
    if (!info?.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0) {
      throw new Error('Rootless storage is not safely configured. Run npm run setup first.');
    }
    env.CONTAINERS_STORAGE_CONF = configPath;
    return { path: configPath, source: 'user configuration', created: false };
  }
  const runtime = env.XDG_RUNTIME_DIR;
  if (!runtime) throw new Error('XDG_RUNTIME_DIR is missing. Start a normal non-root Linux user session before setup.');
  await ensurePrivateDirectory(runtime, uid);
  const helper = run('which', ['fuse-overlayfs'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  if (helper.error || helper.status !== 0 || !helper.stdout.trim()) throw new Error('fuse-overlayfs is required; install the pinned provider helpers before setup.');
  const mountProgram = helper.stdout.trim().split(/\r?\n/)[0];
  const configDir = join(home, '.config', 'riftrange');
  const graphroot = join(home, '.local', 'share', 'riftrange', 'containers');
  const runroot = join(runtime, 'riftrange', 'containers');
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await chmod(configDir, 0o700);
  await mkdir(graphroot, { recursive: true, mode: 0o700 });
  await chmod(graphroot, 0o700);
  await mkdir(runroot, { recursive: true, mode: 0o700 });
  await chmod(runroot, 0o700);
  const content = '[storage]\ndriver = "overlay"\ngraphroot = "' + graphroot + '"\nrunroot = "' + runroot + '"\n\n[storage.options.overlay]\nmount_program = "' + mountProgram + '"\n';
  const existing = await readFile(configPath, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null && existing !== content) throw new Error('Existing RiftRange storage.conf differs from the expected user-scoped configuration; review it manually instead of overwriting it.');
  let created = false;
  if (existing === null) {
    const temporary = configPath + '.tmp-' + process.pid;
    await writeFile(temporary, content, { mode: 0o600, flag: 'wx' });
    await rename(temporary, configPath);
    created = true;
  }
  await chmod(configPath, 0o600);
  env.CONTAINERS_STORAGE_CONF = configPath;
  return { path: configPath, graphroot, runroot, mountProgram, source: 'user-scoped configuration', created };
}

async function readManifest() {
  return JSON.parse(await readFile(resolve(root, 'docs/engineering/toolchain-lock.json'), 'utf8'));
}

export async function setup(args = [], run = spawnSync, version = process.version, dependencies = {}) {
  if (!supportedNode(version)) throw new Error('Use Node 24.19 or a newer Node 24 release.');
  if (args.some(arg => !['--check', '--skip-install'].includes(arg))) throw new Error('Supported setup options: --check, --skip-install');
  const env = dependencies.env ?? process.env;
  const storage = await (dependencies.ensureStorage ?? ensurePodmanStorage)({
    env, create: !args.includes('--check'), home: dependencies.home, uid: dependencies.uid, platform: dependencies.platform, run,
  });
  const manifest = dependencies.manifest ?? await readManifest();
  const report = (dependencies.probe ?? probeHost)(manifest, dependencies.probeOptions);
  if (!report.passed) throw new Error('Host prerequisites failed: ' + report.blockers.join('; '));
  const steps = args.includes('--check') ? [] : args.includes('--skip-install')
    ? [['run', 'build'], ['run', 'build:engine']]
    : [['ci', '--ignore-scripts', '--no-fund'], ['run', 'build'], ['run', 'build:engine']];
  if (steps.length && !env.npm_execpath) throw new Error('Run this command through npm run setup.');
  for (const step of steps) {
    const result = run(process.execPath, [env.npm_execpath, ...step], { cwd: root, stdio: 'inherit', env });
    if (result.error || result.status !== 0) throw new Error('Setup failed at npm ' + step.join(' '));
  }
  return {
    executed: !args.includes('--check'), steps, capability: 'local-engine-foundation',
    providerReady: true, engineBuilt: steps.length > 0, engineRunning: false,
    storageConfig: storage.path, coreReady: false,
  };
}

export async function doctor(dependencies = {}) {
  const env = dependencies.env ?? process.env;
  const blockers = [];
  let storage = null;
  try { storage = await (dependencies.ensureStorage ?? ensurePodmanStorage)({ env, create: false, home: dependencies.home, uid: dependencies.uid, platform: dependencies.platform }); }
  catch (error) { blockers.push(error.message); }
  const manifest = dependencies.manifest ?? await readManifest();
  const report = (dependencies.probe ?? probeHost)(manifest, dependencies.probeOptions);
  if (!report.passed) blockers.push(...report.blockers);
  const webAssetsBuilt = await access(resolve(root, 'dist/web/index.html')).then(() => true).catch(() => false);
  const engineBuilt = await access(resolve(root, 'dist/engine/riftrange')).then(() => true).catch(() => false);
  const state = JSON.parse(await readFile(resolve(root, 'plans/project-state.json'), 'utf8'));
  if (!webAssetsBuilt) blockers.push('Web assets are missing; run npm run setup.');
  if (!engineBuilt) blockers.push('Go engine binary is missing; run npm run setup.');
  return {
    nodeSupported: supportedNode(process.version), webAssetsBuilt, engineBuilt,
    providerReady: report.passed && Boolean(storage), engineRunning: false,
    storageConfig: storage?.path ?? null, readiness: state.readiness,
    coreReady: state.core_ready, blockers, start: 'npm start',
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'doctor') {
      const result = await doctor();
      console.log(JSON.stringify(result, null, 2));
      if (result.blockers.length) process.exitCode = 1;
    } else {
      const result = await setup(process.argv.slice(3));
      console.log(JSON.stringify({ ...result, start: 'npm start', note: 'C03 provides a local validation engine only; full product usability is targeted at C30 and OSS v1 at C40.' }, null, 2));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
