import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm, symlink, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReference } from '../../scripts/verify-reference.mjs';
const root = fileURLToPath(new URL('../../',import.meta.url));
const scenario = JSON.parse(await readFile(new URL('../scenarios/clone-to-value.json',import.meta.url),'utf8'));
test('C01 reference contract passes and hashes all three fixtures', async () => {
  const result = await verifyReference();
  const cli = JSON.parse(execFileSync(process.execPath,['scripts/verify-reference.mjs'],{cwd:root,encoding:'utf8',timeout:10000}));
  assert.deepEqual(cli,result);
  console.log('C01_REFERENCE_PROOF '+JSON.stringify(cli));
  assert.equal(result.steps,10);
  assert.equal(result.negative_cases,7);
  assert.equal(Object.keys(result.fixture_sha256).length,3);
  for (const hash of Object.values(result.fixture_sha256)) assert.match(hash,/^[a-f0-9]{64}$/);
});
for (const [name,mutate,pattern] of [
  ['missing action',s=>s.steps.pop(),/action/],
  ['missing expected result',s=>delete s.steps[0].expected.observable,/expected output/],
  ['missing invariant',s=>s.expected_invariants.pop(),/invariant/],
  ['missing provenance',s=>delete s.provenance,/provenance/],
  ['missing license',s=>delete s.license,/license/],
  ['missing fixture',s=>delete s.fixtures.expected,/fixture reference/],
  ['outside path',s=>s.fixtures.positive='../outside.json',/fixture reference/],
  ['absolute path',s=>s.fixtures.positive='/tmp/outside.json',/fixture reference/],
  ['unsupported version',s=>s.schema_version=2,/version/],
  ['false engine claim',s=>s.engine_executed=true,/claim/],
  ['false passed claim',s=>s.passed=true,/claim/],
  ['missing negative case',s=>s.negative_uat.pop(),/negative case/],
  ['mismatched result',s=>s.steps[0].expected.observable='Other result',/mismatch/]
]) test('C01 rejects '+name,async()=>{const s=structuredClone(scenario);mutate(s);await assert.rejects(verifyReference(root,s),pattern);});
async function fixtureCopy(t) {
  const base=await mkdtemp(join(tmpdir(),'riftrange-reference-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  await mkdir(join(base,'tests'),{recursive:true});
  await cp(join(root,'tests/fixtures'),join(base,'tests/fixtures'),{recursive:true});
  return base;
}
test('C01 rejects missing fixture bytes',async t=>{
  const base=await fixtureCopy(t);
  await rm(join(base,scenario.fixtures.positive));
  await assert.rejects(verifyReference(base,scenario),/ENOENT/);
});
test('C01 rejects fixture symlink escape',async t=>{
  const base=await fixtureCopy(t);
  const target=join(base,scenario.fixtures.positive);
  await rm(target);
  await symlink(join(root,scenario.fixtures.positive),target);
  await assert.rejects(verifyReference(base,scenario),/Symlink/);
});
test('C01 rejects missing fixture license and unsafe egress',async t=>{
  const base=await fixtureCopy(t);
  const target=join(base,scenario.fixtures.positive);
  const fixture=JSON.parse(await readFile(target,'utf8'));
  delete fixture.license;
  await writeFile(target,JSON.stringify(fixture));
  await assert.rejects(verifyReference(base,scenario),/license/);
  fixture.license='Apache-2.0';fixture.template.network_policy.egress='allow';
  await writeFile(target,JSON.stringify(fixture));
  await assert.rejects(verifyReference(base,scenario),/template bounds/);
});
