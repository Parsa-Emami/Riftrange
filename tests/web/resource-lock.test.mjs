import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile,mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateResources,verifyMetadata,verifyArtifact,probeHost } from '../../scripts/verify-resources.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const read=async p=>JSON.parse(await readFile(join(root,p),'utf8'));
const [m,p,l,nvm]=await Promise.all([read('docs/engineering/toolchain-lock.json'),read('package.json'),read('package-lock.json'),readFile(join(root,'.nvmrc'),'utf8')]);
test('C02 metadata and CLI verify exact resource and fixture inventory',async()=>{
 const out=await verifyMetadata(m,p,l,nvm);
 assert.equal(out.packages,70);assert.equal(out.resources.length,4);
 const cli=JSON.parse(execFileSync(process.execPath,['scripts/verify-resources.mjs'],{cwd:root,encoding:'utf8',timeout:10000}));
 assert.deepEqual(cli,out);console.log('C02_METADATA_PROOF '+JSON.stringify(out));
});
for(const [name,edit,error] of [
 ['floating image',m=>m.resources.image.reference='docker.io/library/busybox:latest',/image digest/],
 ['missing source',m=>delete m.resources.go.source_url,/source/],
 ['missing license',m=>delete m.resources.podman.license,/license/],
 ['invalid version',m=>m.resources.go.version='latest',/version/],
 ['missing artifact digest',m=>delete m.resources.node.artifacts[0].sha256,/artifact/],
 ['mutable provider source',m=>m.resources.podman.source_commit='main',/Podman source/],
 ['unsupported platform',m=>m.platform='windows/amd64',/platform/],
 ['mandatory optional',m=>m.optional_resources[0].required=true,/Optional/],
 ['paid optional',m=>m.optional_resources[0].paid_account=true,/Optional/],
 ['missing grammar rationale',m=>delete m.not_applicable.grammars,/not-applicable/],
 ['wrong node pin',m=>m.runtime.node='99.0.0',/pin mismatch/]
])test('C02 rejects '+name,()=>{const copy=structuredClone(m);edit(copy);assert.throws(()=>validateResources(copy,p,l,nvm),error);});
test('C02 rejects missing npm integrity and license',()=>{const copy=structuredClone(l);const key=Object.keys(copy.packages).find(k=>k);delete copy.packages[key].integrity;assert.throws(()=>validateResources(m,p,copy,nvm),/npm package/);copy.packages[key]=structuredClone(l.packages[key]);delete copy.packages[key].license;assert.throws(()=>validateResources(m,p,copy,nvm),/npm package/);});
test('C02 rejects artifact checksum mismatch using actual bytes',async t=>{const dir=await mkdtemp(join(tmpdir(),'rr-resource-'));t.after(()=>rm(dir,{recursive:true,force:true}));const path=join(dir,'sample');const bytes='synthetic licensed fixture';await writeFile(path,bytes);const digest=createHash('sha256').update(bytes).digest('hex');await verifyArtifact(path,digest);await writeFile(path,'modified');await assert.rejects(verifyArtifact(path,digest),/checksum mismatch/);});
test('C02 required unavailable provider and wrong platform are explicit blockers',()=>{const report=probeHost(m,{platform:'linux',arch:'x64',run:()=>{throw Object.assign(new Error('not found'),{code:'ENOENT'});}});assert.equal(report.passed,false);assert.equal(report.blockers.length,6);assert.equal(probeHost(m,{platform:'win32',arch:'x64'}).passed,false);});
test('C02 C01 fixture identity cannot be rewritten',async()=>{const copy=structuredClone(m);copy.c01_fixture_hashes[Object.keys(copy.c01_fixture_hashes)[0]]='0'.repeat(64);await assert.rejects(verifyMetadata(copy,p,l,nvm),/fixture evidence mismatch/);});
