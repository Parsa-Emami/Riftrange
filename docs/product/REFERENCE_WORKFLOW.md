# RiftRange: reference workflow (C01)

Status: frozen synthetic specification; engine execution is **not implemented or tested** by this contract. The current web UI only inspects top-level JSON fields in tab memory; it cannot validate, provision, run or restore a lab. C02 resolves real image/provider pins; C04 defines actual engine input/error contracts. Error labels below are specification expectations, not existing API codes.

## Scope and ownership

One local Linux host, rootless Podman, one workspace, one lab, one harmless health-observation node. No external destination, arbitrary shell, host mount, paid account or sibling clone. Maximum 1 active lab, 3 nodes, 1 concurrent job, 30-minute TTL. The fixture is repository-authored and Apache-2.0. IDs and ownership labels are explicit; template/image digests are resolved in later phases, not fabricated here. The provider must enforce ownership and fencing before any side effect. This does not certify public multi-tenant isolation.

## Reference sequence

| Step | Expected authoritative state | Observable result |
|---|---|---|
| validate-template: Validate repository-owned fixed template | READY | Template accepted; exactly one synthetic node; deny-by-default network. |
| acquire-lease: Acquire ownership and fencing token before side effects | PROVISIONING | Lease bound to workspace and lab; stale token cannot create resources. |
| start-nodes: Start rootless nodes; interrupt after first observed resource | PROVISIONING | Owned node and isolated network observed; no RUNNING transition before health checks. |
| restart-reconcile: Restart orchestrator during provisioning and reconcile | PROVISIONING | Recover authoritative lab and lease; adopt only matching owned resources; no duplicate nodes or networks. |
| prove-egress-deny: Verify egress denial and observed node health | RUNNING | Controlled synthetic denied probe; required node and policy healthy before RUNNING. |
| heartbeat: Observe agent heartbeat; expire and recover heartbeat | RUNNING | Agent becomes DEGRADED on expiry; authoritative lab is retained; fresh authorized heartbeat restores agent ONLINE. |
| run-safe-scenario: Execute fixed health observation capability | RUNNING | Run COMPLETED with one bounded health observation and portable synthetic report; no arbitrary execution. |
| stop: Stop lab and release owned resources | TERMINATED | Owned containers, networks and mounts return to baseline; lease released; unrelated resources unchanged. |
| repeat-stop: Repeat stop after restart | TERMINATED | Idempotent outcome; no new resources or duplicate terminal transition. |
| restore: Restore authoritative metadata and rebuild projections in disposable environment | TERMINATED | Same lab identity, terminal state, report digest and audit history; zero owned resource leaks; measure RPO/RTO. |

Each step defines expected audit action, projection, event type/identity where applicable, metrics and cleanup in the machine contract. Event IDs are synthetic expectations, not recorded events. During restore preserve authoritative metadata/report hashes, rebuild derived projections, compare identity/count/hash and record measured RPO/RTO; no timings claimed here.

## Invariants

- Only allowlisted scenario capabilities
- Lease/fencing ownership before side effects
- RUNNING requires observed healthy resources
- Termination is idempotent and converges even after orchestrator restart

## Negative acceptance

- unknown-capability: Unlisted capability, including arbitrary shell — REJECT_CAPABILITY; none; authoritative state preserved.
- host-mount: Host filesystem mount requested — REJECT_HOST_MOUNT; none; authoritative state preserved.
- internet-target: Arbitrary external target or egress exception requested — REJECT_EGRESS; none; authoritative state preserved.
- stale-fence: Stale or missing lease fencing token — REJECT_LEASE; none; authoritative state preserved.
- unhealthy-node: Required node or policy not observed healthy — REJECT_RUNNING; none; authoritative state preserved.
- cross-workspace: Operator from unrelated workspace accesses lab — REJECT_SCOPE; none; authoritative state preserved.
- foreign-resource: Reconcile encounters mismatched ownership labels — REJECT_OWNERSHIP; none; authoritative state preserved.

Original UAT: fixed template teardown leaves no extra containers/networks/mounts; interruption during provisioning converges after restart; arbitrary shell, host mounts and Internet targets are refused. Cross-workspace access and stale lease/foreign resources fail closed.

## Verification

Machine contract: `tests/scenarios/clone-to-value.json`; fixtures: `tests/fixtures/riftrange/C01/`. Run `node scripts/verify-reference.mjs`, `node --test tests/web/reference-contract.test.mjs` and `npm run validate:plan`. These verify metadata only, not runtime safety or domain execution. C30 must execute the whole sequence on a clean supported host with actual engine/store/provider, restart and restore.
