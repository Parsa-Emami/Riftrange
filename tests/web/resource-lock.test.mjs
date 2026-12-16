import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  validateResources, verifyMetadata, verifyArtifact, probeHost, verifyPodmanSource, verifyCIHelperPackages
} from '../../scripts/verify-resources.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = async path => JSON.parse(await readFile(join(root, path), 'utf8'));
const [manifest, packageJson, lock, nvm] = await Promise.all([
  read('docs/engineering/toolchain-lock.json'),
  read('package.json'),
  read('package-lock.json'),
  readFile(join(root, '.nvmrc'), 'utf8')
]);

test('C02 metadata and CLI verify the exact runtime, provider and fixture inventory', async () => {
  const output = await verifyMetadata(manifest, packageJson, lock, nvm);
  assert.equal(output.packages, Object.keys(lock.packages).filter(path => path !== '').length);
  assert.deepEqual(output.resources, ['node', 'go', 'podman']);
  assert.equal(output.image, 'not applicable until C09');
  const cli = JSON.parse(execFileSync(process.execPath, ['scripts/verify-resources.mjs'], {
    cwd: root, encoding: 'utf8', timeout: 10000
  }));
  assert.deepEqual(cli, output);
});

for (const [name, mutate, pattern] of [
  ['missing image rationale', value => delete value.not_applicable.images, /not-applicable/],
  ['missing Podman source', value => delete value.resources.podman.source_commit, /Podman source/],
  ['mutable Podman source', value => { value.resources.podman.source_commit = 'main'; }, /Podman source/],
  ['missing provider helper', value => { value.provider_helpers.required_commands.pop(); }, /helper policy/],
  ['missing pinned CI package', value => { value.provider_helpers.apt_packages.pop(); }, /helper policy/],
  ['unversioned CI package', value => { value.provider_helpers.apt_packages[0].version = 'latest'; }, /helper policy/],
  ['missing official source', value => delete value.resources.go.source_url, /source\/license/],
  ['missing license', value => delete value.resources.podman.license, /source\/license/],
  ['invalid version', value => { value.resources.go.version = 'latest'; }, /version/],
  ['missing artifact digest', value => delete value.resources.node.artifacts[0].sha256, /artifact/],
  ['unsupported platform', value => { value.platform = 'windows/amd64'; }, /platform/],
  ['mandatory optional resource', value => { value.optional_resources[0].required = true; }, /Optional/],
  ['paid optional resource', value => { value.optional_resources[0].paid_account = true; }, /Optional/],
  ['missing grammar rationale', value => delete value.not_applicable.grammars, /not-applicable/],
  ['wrong npm package count', value => { value.npm_policy.package_count += 1; }, /npm package count mismatch/],
  ['wrong npm pin', value => { value.runtime.npm = '11.9.0'; }, /Toolchain pin/]
]) {
  test('C02 rejects ' + name, () => {
    const copy = structuredClone(manifest);
    mutate(copy);
    assert.throws(() => validateResources(copy, packageJson, lock, nvm), pattern);
  });
}

test('C02 rejects missing npm integrity and license', () => {
  const copy = structuredClone(lock);
  const key = Object.keys(copy.packages).find(value => value !== '');
  delete copy.packages[key].integrity;
  assert.throws(() => validateResources(manifest, packageJson, copy, nvm), /npm package/);
  copy.packages[key] = structuredClone(lock.packages[key]);
  delete copy.packages[key].license;
  assert.throws(() => validateResources(manifest, packageJson, copy, nvm), /npm package/);
});

test('C02 rejects artifact checksum mismatch using actual bytes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rr-resource-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'sample');
  const digest = createHash('sha256').update('synthetic licensed fixture').digest('hex');
  await writeFile(path, 'synthetic licensed fixture');
  await verifyArtifact(path, digest);
  await writeFile(path, 'modified');
  await assert.rejects(verifyArtifact(path, digest), /checksum mismatch/);
});


test('C02 verifies exact Ubuntu helper package versions and command ownership', () => {
  const result = verifyCIHelperPackages(manifest, {
    run: (command, args) => {
      if (command === 'dpkg-query' && args[0] === '-W') {
        const item = manifest.provider_helpers.apt_packages.find(value => value.package === args[2]);
        return item.version;
      }
      if (command === 'dpkg-query' && args[0] === '-L') {
        const item = manifest.provider_helpers.apt_packages.find(value => value.package === args[1]);
        return item.commands.flatMap(commandName => ['/etc/apparmor.d/abstractions/' + commandName, '/usr/bin/' + commandName]).join('\n');
      }
      if (command === 'test' && args[0] === '-x') return '';
      throw new Error('unexpected helper probe');
    }
  });
  assert.equal(result.packages.length, 7);
  assert.equal(result.profile, manifest.provider_helpers.ci_profile);
  assert.throws(() => verifyCIHelperPackages(manifest, {
    run: (command, args) => command === 'dpkg-query' && args[0] === '-W' ? '0.0.0' : command === 'dpkg-query' && args[0] === '-L' ? '/usr/bin/' + manifest.provider_helpers.apt_packages.find(item => item.package === args[1]).commands[0] : ''
  }), /package version mismatch/);
});

test('C02 rejects a missing provider, helper or non-root platform', () => {
  const report = probeHost(manifest, {
    platform: 'linux',
    arch: 'x64',
    uid: 1000,
    run: () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); }
  });
  assert.equal(report.passed, false);
  assert.equal(report.blockers.length, 12);
  assert.equal(probeHost(manifest, { platform: 'win32', arch: 'x64', uid: 1000 }).passed, false);
  assert.ok(probeHost(manifest, { platform: 'linux', arch: 'x64', uid: 0, run: () => { throw new Error('not probed'); } }).blockers.includes('Rootless provider probe must run as a non-root user'));
});

test('C02 accepts only the exact non-root runtime and required rootless helper inventory', () => {
  const report = probeHost(manifest, {
    platform: 'linux',
    arch: 'x64',
    uid: 1000,
    binaries: { node: process.execPath, npm: 'npm', go: 'go', podman: 'podman' },
    run: (command, args) => {
      if (command === process.execPath && args[0] === '--version') return 'v24.19.0';
      if (command === 'npm') return '11.17.0';
      if (command === 'go') return 'go version go1.27.4 linux/amd64';
      if (command === 'podman' && args[0] === '--version') return 'podman version 6.2.1';
      if (command === 'podman' && args[0] === 'info' && args[2] === '{{.Host.Security.Rootless}}') return 'true';
      if (command === 'podman' && args[0] === 'info' && args[2] === '{{.Host.NetworkBackend}}') return 'netavark';
      if (command === 'which') return '/usr/bin/' + args[0];
      throw new Error('unexpected probe');
    }
  });
  assert.equal(report.passed, true);
  assert.equal(report.observed.rootless, 'true');
  assert.equal(Object.keys(report.observed.provider_helpers).length, 6);
});

test('C02 verifies Podman source commit, tree, tag and GitHub signature metadata', async () => {
  const run = (command, args) => {
    if (command !== 'git' || args[0] !== '-C') throw new Error('unexpected git probe');
    if (args[2] === 'rev-parse' && args[3] === 'HEAD') return manifest.resources.podman.source_commit;
    if (args[2] === 'rev-parse' && args[3] === 'HEAD^{tree}') return manifest.resources.podman.source_tree;
    if (args[2] === 'describe' && args[3] === '--exact-match' && args[4] === '--tags') return 'v6.2.1';
    throw new Error('unexpected git probe');
  };
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({
      sha: manifest.resources.podman.source_commit,
      commit: {
        tree: { sha: manifest.resources.podman.source_tree },
        verification: { verified: true }
      }
    })
  });
  const result = await verifyPodmanSource(manifest, '/tmp/podman-source', { run, fetchImpl });
  assert.equal(result.signature_verified, true);
  await assert.rejects(verifyPodmanSource(manifest, '/tmp/podman-source', {
    run: () => 'wrong',
    fetchImpl
  }), /commit\/tree\/tag mismatch/);
});

test('C02 C01 fixture identity cannot be rewritten', async () => {
  const copy = structuredClone(manifest);
  copy.c01_fixture_hashes[Object.keys(copy.c01_fixture_hashes)[0]] = '0'.repeat(64);
  await assert.rejects(verifyMetadata(copy, packageJson, lock, nvm), /fixture evidence mismatch/);
});
