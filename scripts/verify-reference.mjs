import { readFile, realpath, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = 'tests/fixtures/riftrange/C01/';
const scenarioPath = 'tests/scenarios/clone-to-value.json';
const requiredSteps = ["validate-template","acquire-lease","start-nodes","restart-reconcile","prove-egress-deny","heartbeat","run-safe-scenario","stop","repeat-stop","restore"];
const requiredStates = ["READY","PROVISIONING","PROVISIONING","PROVISIONING","RUNNING","RUNNING","RUNNING","TERMINATED","TERMINATED","TERMINATED"];
const invariants = ["Only allowlisted scenario capabilities","Lease/fencing ownership before side effects","RUNNING requires observed healthy resources","Termination is idempotent and converges even after orchestrator restart"];
const negativeIds = ["unknown-capability","host-mount","internet-target","stale-fence","unhealthy-node","cross-workspace","foreign-resource"];
const negativeErrors = ["REJECT_CAPABILITY","REJECT_HOST_MOUNT","REJECT_EGRESS","REJECT_LEASE","REJECT_RUNNING","REJECT_SCOPE","REJECT_OWNERSHIP"];
const refs = {positive: dir + 'positive.json', invalid: dir + 'invalid.json', expected: dir + 'expected.json'};
const nonempty = v => typeof v === 'string' && v.trim().length > 0;
const same = (a,b) => isDeepStrictEqual(a,b);
function requireThat(ok, message) { if (!ok) throw new Error(message); }
function metadata(value) {
  requireThat(value?.schema_version === 1, 'Unsupported scenario/fixture version');
  requireThat(value.license === 'Apache-2.0' && nonempty(value.provenance), 'Missing provenance/license');
  requireThat(value.engine_executed === undefined || value.engine_executed === false, 'Engine execution claim is not permitted');
  requireThat(!('passed' in value) && !('engine_passed' in value), 'Engine pass claim is not permitted');
}
async function loadInside(base, path) {
  requireThat(nonempty(path) && !isAbsolute(path) && !path.includes('\\') && !path.split('/').some(p => p === '..' || p === '.' || !p), 'Unsafe repository path');
  const actualRoot = await realpath(base);
  const file = resolve(actualRoot, path);
  const rel = relative(actualRoot, file);
  requireThat(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep), 'Outside repository');
  requireThat(await realpath(file) === file, 'Symlink fixture path is not permitted');
  const stat = await lstat(file);
  requireThat(stat.isFile() && stat.size <= 256 * 1024, 'Invalid fixture file');
  const bytes = await readFile(file);
  return {value: JSON.parse(bytes.toString('utf8')), sha256: createHash('sha256').update(bytes).digest('hex')};
}
export async function verifyReference(base = root, override) {
  const scenario = override ?? (await loadInside(base, scenarioPath)).value;
  metadata(scenario);
  requireThat(scenario.project === 'RiftRange' && scenario.engine_executed === false && scenario.status === 'planned acceptance contract; not executed domain proof', 'Invalid scope or engine execution claim');
  requireThat(same(scenario.fixtures, refs), 'Missing or unsafe fixture reference');
  requireThat(same(scenario.expected_invariants, invariants), 'Missing or changed invariant');
  requireThat(same(scenario.steps?.map(s => s.id), requiredSteps), 'Missing, duplicated or reordered action');
  requireThat(same(scenario.negative_uat, negativeIds), 'Missing negative case');
  requireThat(same(scenario.requires_at_C30, ['real engine and required local providers','the entire workflow','restart and restore','no paid/cloud account or sibling clone']), 'Missing C30 requirements');
  requireThat(same(scenario.clean_host_commands, ['git clone https://github.com/Parsa-Emami/Riftrange.git','cd Riftrange','npm run setup','npm start']), 'Missing clean-host commands');
  const entries = await Promise.all(Object.entries(refs).map(async ([key,path]) => [key, await loadInside(base,path)]));
  const fixtures = Object.fromEntries(entries);
  for (const {value} of Object.values(fixtures)) metadata(value);
  const p = fixtures.positive.value, e = fixtures.expected.value, n = fixtures.invalid.value;
  requireThat(['project','workspace','lab','template','agent','lease','scenario','run','correlation'].every(k => nonempty(p.identities?.[k])), 'Missing domain identity');
  requireThat(p.identities.project === 'riftrange' && p.actor?.role === 'operator' && p.actor.workspace === p.identities.workspace && p.template?.id === p.identities.template && e.lab === p.identities.lab, 'Invalid domain ownership');
  requireThat(same(p.ownership,{project:p.identities.project,workspace:p.identities.workspace,lab:p.identities.lab,lease:p.identities.lease,fencing:'required before side effects'}), 'Invalid lease ownership');
  requireThat(p.template.ttl_seconds === 1800 && p.template.nodes?.length === 1 && nonempty(p.template.nodes[0].id) && p.template.nodes[0].role === 'health-observer' && same(p.template.network_policy,{egress:'deny',external_targets:[],host_mounts:[]}) && same(p.template.capabilities,['observe-health']) && same(p.limits,{active_labs:1,nodes_per_lab:3,job_concurrency:1,lab_ttl_minutes:30}), 'Unsafe or missing fixed template bounds');
  requireThat(same(e.steps?.map(s => s.id),requiredSteps), 'Missing expected step');
  for (const [i,step] of scenario.steps.entries()) {
    const out = step.expected;
    requireThat(nonempty(step.action) && out?.state === requiredStates[i] && ['observable','event_type','audit_action','projection','cleanup'].every(k => nonempty(out[k])) && Array.isArray(out.metrics) && out.metrics.length > 0 && out.metrics.every(nonempty), 'Missing expected output for ' + step.id);
    requireThat(out.event_type === 'none' ? out.event_id === null : nonempty(out.event_id), 'Missing event identity');
    requireThat(same({id:step.id,...out},e.steps[i]), 'Expected fixture mismatch for ' + step.id);
  }
  requireThat(same(n.cases?.map(c => c.id),negativeIds) && same(n.cases.map(c => c.expected_error),negativeErrors) && n.cases.every(c => nonempty(c.input) && c.expected_side_effect === 'none; authoritative state preserved'), 'Missing or unsafe negative outcome');
  requireThat(same(e.final,{lab_state:'TERMINATED',run_state:'COMPLETED',owned_containers_delta:0,owned_networks_delta:0,owned_mounts_delta:0,lease:'released',report:'same digest after restore',unrelated_resources:'unchanged'}), 'Missing final cleanup/restore outcome');
  return {scope:'C01 specification only; engine not executed', steps:requiredSteps.length, negative_cases:negativeIds.length, fixture_sha256:Object.fromEntries(entries.map(([key,v]) => [refs[key],v.sha256]))};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await verifyReference(),null,2)); }
  catch (error) { console.error('REFERENCE CONTRACT FAILED: ' + error.message); process.exitCode = 1; }
}
