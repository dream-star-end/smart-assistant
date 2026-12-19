# One-click cross-machine rehearsal · OCV5-1381

In the **personal** administration console, open 迁移与恢复 →
异机隔离演练 → 一键隔离演练. Check progress with 刷新状态. Keep the
downloaded report with the associated release. A later release makes
that result historical. Opening the page only reads status. 一键预检
is a separate, read-only inventory of the actual source.

## What runs

The verified personal owner can POST exactly `{"confirm":"synthetic-only"}`
to `/api/admin/governance/host-move/drill`. No URL arguments, shell
command, credentials, host, filesystem path, uploaded file, or restore
request are accepted. GET returns the latest public status only. The
host also supports `python3 -EsB scripts/host-move/rehearsal_ctl.py --status`
or `--start` from the installed selfhost live release. Do not run the
guest or the remote shell template directly.

The owner request creates a durable intent before dispatching a bounded
systemd unit. Closing the browser does not cancel it. Starts within 20
minutes share the existing run. There is an additional exclusive unit
name and remote lock. After a lost response **read the status**; do not
blindly replay. If the unit disappears mid-run, status becomes interrupted,
never passed. The worker accepts only the current intent on its pinned
release and peer. A fresh attempt uses a fresh temporary directory and
keys; it cannot resume a partially trusted lab as a recovery point.

The source estimates the configured personal R2 backup capacity once
using only the read-only capacity operation. No cloud objects or backups
are changed. This observation is independent of the synthetic result:
an unavailable or insufficient forecast is not backup approval.

Two fake users, ten role directories, a cold object, synthetic PG16
tables, signed artifacts and the built web application travel over the
pinned channel. The target receives public verification keys only.
Each profile (personal and commercial **drill**) restores an accounted
window and a missing-deliveries window. The latter must reject checkout
despite quiet PG and durable ledgers. Same identifiers from the other
user cannot cover a gap. Both profiles check wrong policy, bad signatures,
idempotent restarts and equal-size volume damage. Valid cases check
restore scope, **not** writer authorization.

## Pairing and resource policy

The feature is disabled without an independent root-owned 0600 file
`/etc/openclaude/host-move-lab.json` on the source. It contains no secret.
Only a trusted operator on the personal host may enroll a preapproved
site PG machine. Verify the SSH host public key and identity separately
first; never create a pairing from HTTP input or a user-supplied bundle.
The exact fields are:

* domain = oc-v5-synthetic-peer/v1; source and target are the respective
  machine_identity.identity() bindings.
* alias = an existing site-db-* SSH alias with strict known-host checking;
  registryId and address match the registered site host UUID and IPv4.
* machine and hostKey are SHA-256 hex digests of the target's exact
  /etc/machine-id and /etc/ssh/ssh_host_ed25519_key.pub file bytes.

No registration or host key changes occur. A valid unexpired ready
registration **and** fresh SSH-side checks are required. An old registry
heartbeat does not count as a health probe. Both PG and its pooler must
answer; PG, pooler, site agent and backup timer must remain active and
unchanged. Insufficient free space, memory, excessive I/O pressure,
nearby or active backups, unexpected hardware layout, changed factory
binary, occupied lab or identity drift prevent use. This profile is for
the designated Ubuntu 24.04 x86_64 guest host with a vda system disk;
it is not generic root access to other hosts.

The isolated PG machine runs a private 14 GiB filesystem with PID,
network (lo only), IPC and device isolation. The inner PG verifier runs
unprivileged with private Unix sockets. Limits: 1.5 CPUs, 3 GiB RAM
(2 GiB high), zero swap, 128 tasks, disk read/write 24/12 MB/s and 900 s.
The source throttles archive transfer to 3 MB/s and has its own limits.
A green result requires a final cleanup response from outside the guest,
unchanged services, verified metrics and successful SSH exit. Inspect
the host journal for oc-v5-selfhost-synthetic-drill.service on failure;
do not restart PG, prune shared files or bypass an occupied lab. An
orphaned scratch directory requires separate operator investigation.
The latest summary and per-run proof files live in the source's private
/var/lib/openclaude-v5-selfhost/host-move-lab directory. The SHA-256 is
of the private canonical proof, not of the downloaded summary.

## Acceptance boundaries

The shared PG machine is **not** a blank destination. No source user
volumes, production data, production permissions or private signing keys
are transferred. No business gateway, domain, account, billing, scheduled
delivery or external provider is activated. Every result has
`canCutover: false`. Do not retire a source or delete previous backups.
Real data movement needs separate enrollment, a verified full recovery
point, an approved window, fencing, ownership checks and the independent
[handoff](HANDOFF.md). A commercial drill does not enable a commercial
production endpoint.

Additional disjoint checks, not executed by the web worker:

* `python3 -B scripts/host-move/test_rehearsal_ctl.py -v` — control state,
  timeouts, coalescing, negative evidence and release changes.
* `python3 -B scripts/host-move/test_route_convergence.py -v` — offline
  dual-stack and old-connection receipts, TLS socketpair, synthetic routes.
* `python3 -B scripts/host-move/test_logical_catchup.py` — two new private
  PG16 servers, barrier, slot budget, sequence and data checks. Never
  enables logical WAL on the application cluster.
* [Application continuity fixtures](continuity-checks.md) — fresh isolated
  PG/Redis, never the business database or the lab recovery point.
