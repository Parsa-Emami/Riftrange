import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const ids = ['node', 'go', 'podman'];
const helperCommands = ['conmon', 'crun', 'pasta', 'fuse-overlayfs', 'newuidmap', 'newgidmap'];
const helperPackages = ['aardvark-dns', 'conmon', 'crun', 'fuse-overlayfs', 'netavark', 'passt', 'uidmap'];
const sha = /^[a-f0-9]{64}$/;
const gitSha = /^[a-f0-9]{40}$/;
const version = /^\d+\.\d+\.\d+$/;
const allowedLicenses = ['MIT', 'Apache-2.0', 'MPL-2.0', 'ISC', 'BSD-3-Clause'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const check = (ok, message) => { if (!ok) throw new Error(message); };
const read = async path => JSON.parse(await readFile(resolve(root, path), 'utf8'));

function official(url, hosts) {
  try {
    const value = new URL(url);
    return value.protocol === 'https:' && hosts.includes(value.hostname) && !value.username && !value.password && !value.port;
  } catch {
    return false;
  }
}

export async function hashFile(path) {
  const info = await stat(path);
  check(info.isFile() && info.size <= 512 * 1024 * 1024, 'Invalid artifact size or type');
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

export async function verifyArtifact(path, expected) {
  check(sha.test(expected), 'Missing immutable SHA256');
  check(await hashFile(path) === expected, 'Artifact checksum mismatch: ' + basename(path));
}

export function validateResources(manifest, packageJson, lock, nvm) {
  check(manifest.schema_version === 2 && manifest.platform === 'linux/amd64', 'Unsupported resource schema/platform');
  check(Object.keys(manifest.resources ?? {}).sort().join(',') === ids.slice().sort().join(','), 'Missing or unexpected required resources');

  for (const id of ids) {
    const resource = manifest.resources[id];
    check(resource.required === true && resource.platform === manifest.platform && version.test(resource.version), 'Missing exact required version/platform: ' + id);
    check(text(resource.license) && text(resource.redistribution) && official(resource.license_url, ['github.com', 'go.googlesource.com']) && official(resource.source_url, ['github.com', 'go.googlesource.com']), 'Missing official source/license evidence: ' + id);
    check(text(resource.source_build), 'Missing source-build instructions: ' + id);
    check(Array.isArray(resource.artifacts), 'Missing artifact inventory: ' + id);
    if (id === 'node' || id === 'go') {
      check(resource.artifacts.length === 2, 'Missing source/binary artifacts: ' + id);
      for (const artifact of resource.artifacts) {
        check(text(artifact.filename) && basename(artifact.filename) === artifact.filename &&
          /^[a-zA-Z0-9._-]+$/.test(artifact.filename) && sha.test(artifact.sha256) &&
          official(artifact.url, id === 'node' ? ['nodejs.org'] : ['go.dev']) &&
          official(artifact.checksum_source, id === 'node' ? ['nodejs.org'] : ['go.dev']) &&
          new URL(artifact.url).pathname.endsWith('/' + artifact.filename),
        'Missing immutable artifact or official checksum: ' + id);
      }
      check(new Set(resource.artifacts.map(artifact => artifact.filename)).size === 2, 'Duplicate artifact');
      const prefix = id === 'node' ? 'node-v' : 'go';
      check(resource.artifacts.every(artifact => artifact.filename.startsWith(prefix + resource.version)), 'Version/artifact mismatch');
    } else {
      check(resource.artifacts.length === 0, 'Podman must use the verified upstream source-build route, not an unverified binary');
    }
  }

  const podman = manifest.resources.podman;
  check(gitSha.test(podman.source_commit) && gitSha.test(podman.source_tree) &&
    podman.source_url.endsWith('/' + podman.source_commit) &&
    podman.release_url === 'https://github.com/podman-container-tools/podman/releases/tag/v' + podman.version,
  'Missing immutable Podman source/release');
  check(manifest.runtime.node === manifest.resources.node.version &&
    manifest.runtime.npm === packageJson.packageManager?.replace(/^npm@/, '') &&
    nvm.trim() === manifest.runtime.node &&
    manifest.engine_toolchain === manifest.resources.go.version,
  'Toolchain pin mismatch');

  check(manifest.npm_policy.package_manager === packageJson.packageManager &&
    manifest.npm_policy.package_manager === 'npm@' + manifest.runtime.npm &&
    lock.lockfileVersion === manifest.npm_policy.lockfile_version &&
    manifest.npm_policy.registry === 'https://registry.npmjs.org/' &&
    isDeepStrictEqual(manifest.npm_policy.allowed_licenses, allowedLicenses),
  'npm policy mismatch');

  for (const key of ['dependencies', 'devDependencies']) {
    check(isDeepStrictEqual(manifest[key], packageJson[key]) && isDeepStrictEqual(lock.packages[''][key], packageJson[key]), 'Direct dependency lock mismatch: ' + key);
  }

  const packages = Object.entries(lock.packages).filter(([path]) => path !== '');
  check(packages.length === manifest.npm_policy.package_count, 'npm package count mismatch');
  for (const [name, item] of packages) {
    check(/^node_modules\//.test(name) && version.test(item.version) &&
      official(item.resolved, ['registry.npmjs.org']) &&
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity) &&
      allowedLicenses.includes(item.license),
    'Unpinned or unlicensed npm package: ' + name);
  }

  check(Array.isArray(manifest.provider_helpers?.required_commands) &&
    isDeepStrictEqual(manifest.provider_helpers.required_commands, helperCommands) &&
    manifest.provider_helpers.bundled === false &&
    manifest.provider_helpers.acceptance_task === 'C09' &&
    manifest.provider_helpers.ci_profile === 'Ubuntu 26.04 amd64; package versions are pinned to the official Ubuntu archive and checked with dpkg-query.' &&
    isDeepStrictEqual(manifest.provider_helpers.apt_packages.map(item => item.package).sort(), helperPackages) &&
    manifest.provider_helpers.apt_packages.every(item => /^[0-9][A-Za-z0-9.+:~_-]*$/.test(item.version) && text(item.license) &&
      Array.isArray(item.commands) &&
      (item.commands.length > 0 || ['netavark', 'aardvark-dns'].includes(item.package)) &&
      official(item.source_url, ['github.com', 'passt.top']) &&
      official(item.license_url, ['github.com', 'passt.top'])),
    'Missing host-managed provider helper policy or exact CI package provenance');

  check(['images', 'grammars', 'rules', 'datasets'].every(key => text(manifest.not_applicable?.[key])),
    'Missing not-applicable justification');
  check(Array.isArray(manifest.optional_resources) && manifest.optional_resources.length > 0 &&
    manifest.optional_resources.every(resource => resource.required === false && resource.paid_account === false && text(resource.reason)),
  'Optional resource cannot be required or paid');

  return { scope: 'C02 metadata and pinned-source policy', packages: packages.length, resources: ids, image: 'not applicable until C09' };
}

export async function verifyMetadata(manifest, packageJson, lock, nvm) {
  const result = validateResources(manifest, packageJson, lock, nvm);
  const c01 = await read('docs/evidence/C01.json');
  check(c01.passed === true && isDeepStrictEqual(manifest.c01_fixture_hashes, c01.fixture_sha256), 'C01 fixture evidence mismatch');

  const fixturePaths = [
    'tests/fixtures/riftrange/C02/cases.json',
    'tests/fixtures/riftrange/C02/expected.json'
  ];
  const fixtureHashes = {};
  for (const path of fixturePaths) {
    const fixture = await read(path);
    check(fixture.schema_version === 1 && fixture.license === 'Apache-2.0' && text(fixture.provenance),
      'C02 fixture missing schema, provenance or license');
    fixtureHashes[path] = await hashFile(resolve(root, path));
  }
  const cases = await read(fixturePaths[0]);
  const expected = await read(fixturePaths[1]);
  check(Array.isArray(cases.negative) && cases.negative.length >= 6 &&
    expected.resources.join(',') === ids.join(',') &&
    expected.image_policy === 'not_applicable_until_C09',
  'C02 positive/negative fixture contract mismatch');

  for (const [path, digest] of Object.entries(c01.fixture_sha256)) {
    check(/^tests\/fixtures\/riftrange\/C01\/(?:positive|invalid|expected)\.json$/.test(path), 'Unsafe fixture reference');
    await verifyArtifact(resolve(root, path), digest);
  }
  return { ...result, c01_fixture_sha256: c01.fixture_sha256, c02_fixture_sha256: fixtureHashes };
}

export async function verifyPodmanSource(manifest, directory, {
  run = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }),
  fetchImpl = fetch
} = {}) {
  const expected = manifest.resources.podman;
  const commit = run('git', ['-C', directory, 'rev-parse', 'HEAD']).trim();
  const tree = run('git', ['-C', directory, 'rev-parse', 'HEAD^{tree}']).trim();
  const tag = run('git', ['-C', directory, 'describe', '--exact-match', '--tags', commit]).trim();
  check(commit === expected.source_commit && tree === expected.source_tree && tag === 'v' + expected.version,
    'Podman source commit/tree/tag mismatch');

  const response = await fetchImpl('https://api.github.com/repos/podman-container-tools/podman/commits/' + expected.source_commit, {
    headers: { Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(20000)
  });
  check(response.ok, 'Official Podman source signature metadata unavailable');
  const metadata = await response.json();
  check(metadata.sha === expected.source_commit &&
    metadata.commit?.tree?.sha === expected.source_tree &&
    metadata.commit?.verification?.verified === true,
  'Podman source commit is not the expected GitHub-verified commit');

  return { version: expected.version, commit, tree, tag, signature_verified: true };
}


export function verifyCIHelperPackages(manifest, {
  run = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
} = {}) {
  const observed = [];
  for (const item of manifest.provider_helpers.apt_packages) {
    const installed = run('dpkg-query', ['-W', '-f=${Version}', item.package]).trim();
    check(installed === item.version, 'Ubuntu helper package version mismatch: ' + item.package);
    const installedFiles = run('dpkg-query', ['-L', item.package]).split(/\r?\n/);
    for (const command of item.commands) {
      const executable = installedFiles.find(path => path.endsWith('/' + command) && (path.startsWith('/usr/bin/') || path.startsWith('/usr/sbin/') || path.includes('/libexec/')));
      check(Boolean(executable), 'Required helper file missing from package: ' + command);
      run('test', ['-x', executable]);
    }
    observed.push({ package: item.package, version: installed, commands: item.commands });
  }
  return { profile: manifest.provider_helpers.ci_profile, packages: observed };
}

export function probeHost(manifest, {
  platform = process.platform,
  arch = process.arch,
  uid = process.getuid?.() ?? null,
  binaries = {},
  run = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
} = {}) {
  const result = { scope: 'Linux x86_64 non-root toolchain and rootless provider prerequisites', passed: false, observed: {}, blockers: [] };
  if (platform !== 'linux' || arch !== 'x64') {
    result.blockers.push('Unsupported required host platform');
    return result;
  }
  if (uid === 0) result.blockers.push('Rootless provider probe must run as a non-root user');

  const node = binaries.node ?? process.execPath;
  const npm = binaries.npm ?? process.env.RIFTRANGE_NPM ?? 'npm';
  const go = binaries.go ?? process.env.RIFTRANGE_GO ?? 'go';
  const podman = binaries.podman ?? process.env.RIFTRANGE_PODMAN ?? 'podman';
  const probe = (key, command, args, accept) => {
    try {
      const output = run(command, args).trim();
      result.observed[key] = output.slice(0, 2000);
      if (!accept(output)) result.blockers.push(key + ': required exact version/capability not observed');
    } catch (error) {
      const detail = error.stderr ? Buffer.from(error.stderr).toString('utf8').trim() : error.message;
      result.blockers.push(key + ': required probe unavailable (' + (error.code ?? 'error') + ')' + (detail ? ' — ' + detail.slice(0, 500) : ''));
    }
  };

  probe('node', node, ['--version'], value => value === 'v' + manifest.resources.node.version);
  probe('npm', npm, ['--version'], value => value === manifest.runtime.npm);
  probe('go', go, ['version'], value => value === 'go version go' + manifest.resources.go.version + ' linux/amd64');
  probe('podman', podman, ['--version'], value => value === 'podman version ' + manifest.resources.podman.version);
  probe('rootless', podman, ['info', '--format', '{{.Host.Security.Rootless}}'], value => value === 'true');

  result.observed.provider_helpers = {};
  const pathHelpers = manifest.provider_helpers.required_commands;
  for (const command of pathHelpers) {
    probe('helper:' + command, 'which', [command], value => value.length > 0);
    if (result.observed['helper:' + command]) result.observed.provider_helpers[command] = result.observed['helper:' + command];
  }
  probe('network_backend', podman, ['info', '--format', '{{.Host.NetworkBackend}}'], value => value === 'netavark');

  result.passed = result.blockers.length === 0;
  return result;
}

export async function verifyDownloads(manifest, directory) {
  const results = [];
  for (const artifact of [...manifest.resources.node.artifacts, ...manifest.resources.go.artifacts]) {
    const response = await fetch(artifact.checksum_source, { signal: AbortSignal.timeout(30000) });
    check(response.ok, 'Official checksum unavailable: ' + artifact.filename);
    let upstream;
    if (artifact.filename.startsWith('go')) {
      const releases = await response.json();
      upstream = releases.flatMap(release => release.files).find(file => file.filename === artifact.filename)?.sha256;
    } else {
      upstream = (await response.text()).split(/\r?\n/).map(line => line.trim().split(/\s+/))
        .find(([, filename]) => filename === artifact.filename)?.[0];
    }
    check(upstream === artifact.sha256, 'Official checksum mismatch: ' + artifact.filename);
    await verifyArtifact(resolve(directory, artifact.filename), artifact.sha256);
    results.push({ filename: artifact.filename, sha256: artifact.sha256 });
  }
  return results;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [manifest, packageJson, lock, nvm] = await Promise.all([
      read('docs/engineering/toolchain-lock.json'),
      read('package.json'),
      read('package-lock.json'),
      readFile(resolve(root, '.nvmrc'), 'utf8')
    ]);
    const metadata = await verifyMetadata(manifest, packageJson, lock, nvm);
    const args = process.argv.slice(2);
    if (args.length === 0) {
      console.log(JSON.stringify(metadata));
    } else if (args.length === 1 && args[0] === '--probe-host') {
      const report = probeHost(manifest);
      console.log(JSON.stringify(report));
      if (!report.passed) process.exitCode = 2;
    } else if (args.length === 2 && args[0] === '--verify-downloads') {
      console.log(JSON.stringify(await verifyDownloads(manifest, resolve(args[1]))));
    } else if (args.length === 2 && args[0] === '--verify-podman-source') {
      console.log(JSON.stringify(await verifyPodmanSource(manifest, resolve(args[1]))));
    } else if (args.length === 1 && args[0] === '--verify-helper-packages') {
      console.log(JSON.stringify(verifyCIHelperPackages(manifest)));
    } else {
      throw new Error('Usage: node scripts/verify-resources.mjs [--probe-host | --verify-downloads DIR | --verify-podman-source DIR | --verify-helper-packages]');
    }
  } catch (error) {
    console.error('RESOURCE VALIDATION FAILED: ' + error.message);
    process.exitCode = 1;
  }
}
