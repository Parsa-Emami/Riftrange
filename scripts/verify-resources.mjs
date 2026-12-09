import { readFile, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../',import.meta.url));
const ids = ['node','go','podman','image'];
const sha = /^[a-f0-9]{64}$/;
const gitSha = /^[a-f0-9]{40}$/;
const version = /^\d+\.\d+\.\d+(?:-musl)?$/;
const allowedLicenses = ['MIT','Apache-2.0','MPL-2.0','ISC','BSD-3-Clause'];
const text = x => typeof x === 'string' && x.trim().length > 0;
const check = (ok,message) => { if (!ok) throw new Error(message); };
const read = async path => JSON.parse(await readFile(resolve(root,path),'utf8'));
function official(url,hosts) {
  try { const u=new URL(url); return u.protocol==='https:' && hosts.includes(u.hostname) && !u.username && !u.password && !u.port; } catch { return false; }
}
const hosts = ['nodejs.org','go.dev','go.googlesource.com','github.com','hub.docker.com','podman.io'];
export async function hashFile(path) {
  const info=await stat(path);
  check(info.isFile() && info.size <= 512*1024*1024,'Invalid artifact size or type');
  const digest=createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
export async function verifyArtifact(path,expected) {
  check(sha.test(expected),'Missing immutable SHA256');
  check(await hashFile(path)===expected,'Artifact checksum mismatch: '+basename(path));
}
export function validateResources(m,p,l,nvm) {
  check(m.schema_version===2 && m.platform==='linux/amd64','Unsupported resource schema/platform');
  check(Object.keys(m.resources??{}).sort().join(',')===ids.slice().sort().join(','),'Missing or unexpected required resources');
  for (const id of ids) {
    const r=m.resources[id];
    check(r.required===true && r.platform===m.platform && version.test(r.version),'Missing exact required version/platform: '+id);
    check(text(r.license)&&text(r.redistribution)&&official(r.license_url,hosts)&&official(r.source_url,hosts)&&text(r.source_build),'Missing official source/license/build evidence: '+id);
    check(Array.isArray(r.artifacts),'Missing artifact inventory: '+id);
    if (id==='node'||id==='go') {
      check(r.artifacts.length===2,'Missing source/binary artifacts: '+id);
      for(const a of r.artifacts) check(text(a.filename)&&basename(a.filename)===a.filename&&/^[a-zA-Z0-9._-]+$/.test(a.filename)&&sha.test(a.sha256)&&official(a.url,id==='node'?['nodejs.org']:['go.dev'])&&official(a.checksum_source,id==='node'?['nodejs.org']:['go.dev'])&&new URL(a.url).pathname.endsWith('/'+a.filename),'Missing immutable artifact or official checksum: '+id);
      check(new Set(r.artifacts.map(a=>a.filename)).size===2,'Duplicate artifact');
      const prefix=id==='node'?'node-v':'go';
      check(r.artifacts.every(a=>a.filename.startsWith(prefix+r.version)),'Version/artifact mismatch');
    }
  }
  const pod=m.resources.podman,img=m.resources.image;
  check(gitSha.test(pod.source_commit)&&gitSha.test(pod.source_tree)&&pod.source_url.endsWith('/'+pod.source_commit)&&official(pod.release_url,['github.com']),'Missing immutable Podman source');
  check(sha.test(img.sha256)&&img.reference==='docker.io/library/busybox@sha256:'+img.sha256&&official(img.checksum_source,['hub.docker.com'])&&img.checksum_source.endsWith('sha256-'+img.sha256),'Floating or invalid image digest');
  check(m.runtime.node===m.resources.node.version&&nvm.trim()===m.runtime.node&&m.engine_toolchain===m.resources.go.version,'Toolchain pin mismatch');
  check(m.npm_policy.package_manager===p.packageManager&&m.npm_policy.package_manager==='npm@'+m.runtime.npm&&l.lockfileVersion===m.npm_policy.lockfile_version&&m.npm_policy.registry==='https://registry.npmjs.org/'&&isDeepStrictEqual(m.npm_policy.allowed_licenses,allowedLicenses),'npm policy mismatch');
  for(const key of ['dependencies','devDependencies']) check(isDeepStrictEqual(m[key],p[key])&&isDeepStrictEqual(l.packages[''][key],p[key]),'Direct dependency lock mismatch: '+key);
  const packages=Object.entries(l.packages).filter(([k])=>k!=='');
  check(packages.length===m.npm_policy.package_count,'npm package count mismatch');
  for(const [name,v] of packages) {
    check(/^node_modules\//.test(name)&&version.test(v.version)&&official(v.resolved,['registry.npmjs.org'])&&/^sha512-[A-Za-z0-9+/]{86}==$/.test(v.integrity)&&allowedLicenses.includes(v.license),'Unpinned or unlicensed npm package: '+name);
  }
  check(['grammars','rules','datasets'].every(k=>text(m.not_applicable?.[k])),'Missing not-applicable justification');
  check(Array.isArray(m.optional_resources)&&m.optional_resources.length>0&&m.optional_resources.every(r=>r.required===false&&r.paid_account===false&&text(r.reason)),'Optional resource cannot be required or paid');
  return {scope:'C02 metadata only',packages:packages.length,resources:ids};
}
export async function verifyMetadata(m,p,l,nvm) {
  const result=validateResources(m,p,l,nvm);
  const c01=await read('docs/evidence/C01.json');
  check(c01.passed===true&&isDeepStrictEqual(m.c01_fixture_hashes,c01.fixture_sha256),'C01 fixture evidence mismatch');
  for(const [path,digest] of Object.entries(c01.fixture_sha256)) {
    check(/^tests\/fixtures\/riftrange\/C01\/(?:positive|invalid|expected)\.json$/.test(path),'Unsafe fixture reference');
    await verifyArtifact(resolve(root,path),digest);
  }
  return result;
}
export function probeHost(m,{platform=process.platform,arch=process.arch,run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']})}={}) {
  const result={scope:'Host version and rootless capability probes only',passed:false,observed:{},blockers:[]};
  if(platform!=='linux'||arch!=='x64'){result.blockers.push('Unsupported required host platform');return result;}
  const probe=(key,cmd,args,accept)=>{try{const out=run(cmd,args).trim();result.observed[key]=out.slice(0,2000);if(!accept(out))result.blockers.push(key+': required exact version/capability not observed');}catch(e){result.blockers.push(key+': required probe unavailable ('+(e.code??'error')+')');}};
  probe('node',process.execPath,['--version'],s=>s==='v'+m.resources.node.version);
  probe('npm','npm',['--version'],s=>s===m.runtime.npm);
  probe('go','go',['version'],s=>s==='go version go'+m.resources.go.version+' linux/amd64');
  probe('podman','podman',['--version'],s=>s==='podman version '+m.resources.podman.version);
  probe('rootless','podman',['info','--format','{{.Host.Security.Rootless}}'],s=>s==='true');
  probe('image','podman',['image','inspect','--format','{{json .RepoDigests}}',m.resources.image.reference],s=>{try{return JSON.parse(s).includes(m.resources.image.reference);}catch{return false;}});
  result.passed=result.blockers.length===0;return result;
}
export async function verifyDownloads(m,dir) {
  const results=[];
  for(const a of [...m.resources.node.artifacts,...m.resources.go.artifacts]) {
    const response=await fetch(a.checksum_source,{signal:AbortSignal.timeout(30000)});
    check(response.ok,'Official checksum unavailable: '+a.filename);
    let upstream;
    if(a.filename.startsWith('go')) {const releases=await response.json();upstream=releases.flatMap(r=>r.files).find(f=>f.filename===a.filename)?.sha256;}
    else upstream=(await response.text()).split(/\r?\n/).map(l=>l.trim().split(/\s+/)).find(([,n])=>n===a.filename)?.[0];
    check(upstream===a.sha256,'Official checksum mismatch: '+a.filename);
    await verifyArtifact(resolve(dir,a.filename),a.sha256);results.push({filename:a.filename,sha256:a.sha256});
  }
  return results;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const [m,p,l,nvm]=await Promise.all([read('docs/engineering/toolchain-lock.json'),read('package.json'),read('package-lock.json'),readFile(resolve(root,'.nvmrc'),'utf8')]);
    const metadata=await verifyMetadata(m,p,l,nvm);
    const args=process.argv.slice(2);
    if(args.length===0)console.log(JSON.stringify(metadata));
    else if(args.length===1&&args[0]==='--probe-host'){const report=probeHost(m);console.log(JSON.stringify(report));if(!report.passed)process.exitCode=2;}
    else if(args.length===2&&args[0]==='--verify-downloads')console.log(JSON.stringify(await verifyDownloads(m,resolve(args[1]))));
    else throw new Error('Usage: node scripts/verify-resources.mjs [--probe-host | --verify-downloads DIR]');
  }catch(e){console.error('RESOURCE VALIDATION FAILED: '+e.message);process.exitCode=1;}
}
