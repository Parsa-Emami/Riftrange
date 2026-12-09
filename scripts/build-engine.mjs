import { spawnSync } from 'node:child_process';
import { mkdir, chmod, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(resolve(root, 'docs/engineering/toolchain-lock.json'), 'utf8'));
const go = process.env.RIFTRANGE_GO || 'go';
const version = spawnSync(go, ['version'], { cwd: root, encoding: 'utf8', timeout: 10000 });
const expected = 'go version go' + manifest.resources.go.version + ' linux/amd64';
if (version.error || version.status !== 0 || version.stdout.trim() !== expected) {
  throw new Error('Build requires ' + expected + '. Observed: ' + (version.stdout || version.stderr || version.error?.message || 'unavailable'));
}
const output = resolve(root, 'dist/engine/riftrange');
await mkdir(dirname(output), { recursive: true, mode: 0o700 });
const result = spawnSync(go, ['build', '-trimpath', '-buildvcs=true', '-ldflags=-s -w', '-o', output, './cmd/riftrange'], {
  cwd: root, encoding: 'utf8', stdio: 'inherit', timeout: 180000,
  env: { ...process.env, GOTOOLCHAIN: 'local' },
});
if (result.error || result.status !== 0) throw new Error('Go engine build failed: ' + (result.error?.message || 'non-zero exit'));
await chmod(output, 0o755);
console.log(JSON.stringify({ passed: true, binary: 'dist/engine/riftrange', go: manifest.resources.go.version }));
