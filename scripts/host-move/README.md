# V5 migration: offline source and recovery checks (OCV5-1381)

The migration tools have **no production mutation or routing authority**.
An explicitly paired personal host can launch a short-lived synthetic lab
(never a business service) using [the isolated rehearsal control](DRILL.md).
The commands never decide that an instance is safe to promote.

## One-click source preflight (personal only)

Open the admin console → 迁移与恢复 (`/admin.html#tab=hostMove`) as the
personal instance owner and press 一键预检. The page does not inspect volumes
on mount. Download the resulting **source observations**, not an executable
plan. Recheck before acting. The browser never supplies a command, host,
destination, credentials, private key or path. The existing admin verification,
owner and dogfood gates apply; commercial production has no handler enabled.
Do not send the report outside the authorized operations team.

For the same read-only report at the original selfhost host console, run
`/usr/bin/python3 -EsB /opt/openclaude/openclaude-v5-selfhost-live/scripts/host-move/source_plan.py --selfhost`.
This command requires a matching immutable live release and local host.
Exit 0 means a report was generated, even with blockers. Nonzero means
incomplete evidence, not an empty instance. The separate legacy inventory
below keeps its own exit codes. HTTP GET /api/admin/governance/host-move
takes no parameters; requests coalesce in flight. No successful response is
cached, and new inspections are limited to one start per five seconds per
master. Retry later after 429, or recheck local services after 503.

* The report contains counts, times, selected status codes and digests.
  It never includes raw user IDs, host fingerprints, object paths or command
  output. A missing full ciphertext receipt is distinct from a failed or old
  full backup. Receipt presence alone is NOT a decryption or restore test.
  The measured free space is local Docker space, not remote quota.
* scopeDigest detects selected source changes (release, machine, DB version,
  installed volume identity, ownership issues and dependency counts). It does
  **not** cover business content, utilization, every external dependency or
  a target. It is neither planSha256 nor a signature. Do not feed the report
  to the controller as an approval. canCutover is always false.
* The host must still be registered independently. Verify scope, dependencies,
  isolation, recovery, physical fencing, owner authorization and the actual
  maintenance window separately. The preflight neither changes any writer nor
  enables fast replication or disables services.

Run the fixture-only checks with `python3 -B scripts/host-move/test_source_plan.py`.

## Source metadata

On the original dogfood host, run `python3 -B scripts/host-move/inspect_source.py --selfhost`.
The restricted metadata report compares installed V5 Docker users with five roles per
user and checks creation dates and ownership. It uses fixed local sockets, no SSH,
and reads no user files. It includes the control host's commercial backup timer as
a separate responsibility. The migration freshness budget (8 days full, 36 hours
core) is independent of the watchdog threshold. Exit 3 means a source issue;
exit 1 is an incomplete inspection; exit 0 is **not** a cutover approval. No other
machine (including production) is inferred from the hostname.

## Trusted offline snapshot

Only operate on a **quiesced, private, encrypted, dedicated staging filesystem**.
No active writers, untrusted concurrent users, nested mounts or opaque archives.
Do not pass the Docker volumes directory or a live database directory. Never
upload the unpacked staging tree. The tool is not an encryption or isolation boundary.

The independent coordinator supplies a protected JSON context **outside** the
snapshot with version 1, checkpoint, edition (selfhost or commercial), source,
target, release, sorted positive integer uids, planSha256 and fenceSha256.
The latter two are references, NOT proof that isolation actually occurred. Verify
the real fence and approved plan independently. Supply the public key through a
different trusted channel from the bundle. Keep signing keys outside the tree.
Use a source tree containing exactly:

- db.dump: full PG custom archive; excludes core-only TOCs and walks the archive
  without executing SQL. This verifies required table entries, not business rows.
- host/: frozen instance state including consistent SQLite backups (no sidecars)
  and the actual [Cursor settlement inventory](SETTLEMENT.md), even when empty.
  For a commercial drill with the feature disabled, use the documented explicit
  declaration instead; never silently omit the directory.
- volumes/<uid>/{data,proj,codex,userlocal,userconfig}/ for every enlisted user.
- release/, handoff/: matched artifacts and externally collected transfer evidence.
- objects/: local copies or the pinned inventory of external objects, if any.

Use existing empty private parents (0700); use a fresh, isolated destination.
The signed copy is local to the encrypted staging filesystem; transport is separate.

```sh
python3 -B scripts/host-move/snapshot.py pack --context "$context" --root "$frozen" --output-parent "$private_parent" --key "$signing_key"
python3 -B scripts/host-move/snapshot.py verify --context "$context" --root "$bundle" --key "$trusted_public_key"
```

Receipt checks cover content, names, mode, owner, mtime, links, xattrs and
SQLite integrity. A failed pack may leave an unsigned private directory; never
consume it. Absolute links, special files, SQLite sidecars and cross-volume links
must be handled by an approved normalization plan, not silently dropped. Verify
before any restore. Data reconciliation, object reference completeness, secret
reissuance, rebind authorization, site routing, external checkpoints and single
writer control remain independent activation requirements.

## Rehearsal

Run from the repository on a Linux test machine with PostgreSQL 16, OpenSSL,
GPG, Python 3.11+, rsync and rclone. The Drive profile in the tests is a temporary
**local** backend; quota tests require at least 13 GiB free, not allocated.
The isolated disposable PG uses a private Unix socket and synthetic accounts,
no system cluster or real user data. No external network is required.

```sh
python3 -B scripts/host-move/test_inventory.py -v
python3 -B scripts/host-move/test_drive.py -v
node --import tsx --test scripts/__tests__/v5SelfhostPgBackup.test.ts scripts/__tests__/v5SelfhostWatchBackupProbe.test.ts
```

## Target agent: preflight → signed request → isolated restore (OCV5-1381)

This command is for trusted operators, not a remote command execution API.
The target is an already provisioned x86_64 Ubuntu 24.04 Linux host with PG16,
pgcrypto, rsync, OpenSSL, bubblewrap, Python 3.11+ and a registered Ed25519 SSH
host public key. Use the same signed release of this tool on both ends.
Use root-owned 0700 **encrypted** staging on the selected target, outside the
source data, secrets, OS service directories, running instances and other jobs.
The target agent does not install system packages, refresh credentials, run
the application, provision Docker workloads, or take ownership of a domain.

1. Run the local target probe. Verify the selected machine and its host key
   independently before adding its opaque target binding to the snapshot context.
   Use the source binding from the selfhost inventory, not a nickname. The target
   must keep this directory and its inode throughout the approval lifetime.
2. While the source is fenced, the authorized database operator can collect
   the baseline on a **frozen** PG16 instance. PGHOST must be a canonical
   absolute local socket path, not a URL. Never run the scan on an unfenced
   gateway: ordered hashes scan all supported persistent relations. Capture the matching
   archive in the same write-free interval. Sequence reads, files and PG are
   not atomically frozen by this helper. Protect the baseline separately.
3. Use the signed offline snapshot above. Include all referenced cold objects
   in objects/<first two hex digits>/<sha256>, including local fallbacks.
   If remote-only objects have not been materialized, the offline test must fail.
4. Pin the independent publisher and approval Ed25519 public keys **outside**
   the inputs. Produce and review the exact canonical request bytes, including
   the final newline. Sign externally, using the recovery authority, not the
   snapshot key. No private key is needed on the receiving machine.
5. Rehearse with one command (prepare is optional). The result is local
   evidence for an operator, never a transferable authorization to serve data.

Example arguments (placeholders, not deployment commands):

```bash
# Target, read only. Work on a separate operator-controlled staging area.
python3 -B scripts/host-move/target.py probe --root "$private_target"

# On the approved frozen source only. Use a fresh private file outside the payload.
(umask 077; set -C; python3 -B scripts/host-move/database_proof.py \
    --database "$frozen_db" --checkpoint "$checkpoint" > "$baseline")

# Target. Supply a verified local encrypted mount for the already signed bundle.
args=(--mode rehearsal --root "$private_target" --bundle "$bundle" \
      --publisher "$publisher_pub" --authority "$approver_pub" \
      --baseline "$baseline" --context "$context")
(umask 077; set -C; python3 -B scripts/host-move/target.py propose "${args[@]}" \
    --expires "$expires_epoch" > "$request")
# Approver checks scope and signs the exact request out of band (Ed25519 / raw).
python3 -B scripts/host-move/target.py rehearse "${args[@]}" \
    --request "$request" --signature "$approval_sig"
```

The request binds the mode, edition, release, source/target IDs, directory
device/inode, checkpoint, external proof references, manifest, content baseline,
both key fingerprints, capacity and expiry. Validity must be within 24 hours.
The target independently rechecks all bindings. Never accept keys or paths from
an untrusted request. Existing instances, service ports, Docker resources or
missing Docker inspection block **standby** even when the signature is valid.
Rehearsal permits unrelated services on the same machine, but only in a new
private directory. Neither mode changes service state or writes to the system DB.

A directory lock serializes prepares, copies and restores. A second invocation
of the same authorized request verifies the local copy, then reads back the
receipt. Changed or expired plans, foreign contents, tampered completed copies
or ambiguous job state are rejected. Resume copying with the **same request**
after interruption. No deletion or automatic reuse of a different stage. If a
hard crash leaves a private work tree or an expired approval, quarantine the
directory and prepare a fresh root and request.

The rehearsal passes the archive to pg_restore on stdin. A new Linux PID,
user, mount, IPC and network namespace has only loopback, a scratch directory,
a minimal runtime and read-only object access. No host PostgreSQL or Docker
socket is exposed. [The PG16 v2 proof](DATABASE.md) checks user table
contents across schemas and partitions, sequence state, extension versions,
and reports the eleven core business counts separately. It checks installed non-deleted Docker users,
invalid indexes/constraints and the bytes of every referenced CAS object.
A disposable cluster is stopped and discarded. No fallback to an ambient DB.

Inspect rehearsal.outbox.counts and rehearsal.outbox.clear. An unresolved file,
including a matched receipt awaiting cleanup, blocks checkout. Do not treat
a successful restore or a missing usage record as permission to retry a charge.

Check [per-owner cron records](CRON.md) in `rehearsal.cron`. Existing
delivery and retry records can veto checkout even with a quiet database.
For checkout, the separate [signed maintenance-window assessment](SCHEDULER_WINDOW.md)
must accompany the request, even if there are no durable pending records.
The minimal rehearsal above is for inspection, not checkout.

Inspect [in-flight work](DRAIN.md) in `rehearsal.drain` separately. A
clear Cursor outbox does not clear a pending external intent, dispatch,
queue item or finalizer. A signed busy database is refused even if all
row digests match. Rebuild the recovery kit for this policy.

The resulting state 'restored' **only** describes this rehearsal. It does not
prove complete schema or role/ACL equivalence (restore
uses --no-owner --no-acl), external service continuity, actual isolation of
a source, or permission to switch. The target is not started. A missing or
unreadable independent proof is a blocker, never a reason to skip checks.

Regression tests are intentionally separate from a real source scan:

```sh
python3 -B scripts/host-move/test_inventory.py -v
python3 -B scripts/host-move/test_target.py -v
```

The target test seeds synthetic data in a second, isolated namespace. It covers
partial copy restart, repeated invocation, foreign files, altered scope, wrong
keys, insufficient capacity, missing cold objects, a commercial synthetic
profile, and swapping two users' credit balances without changing row counts
or the total. No real credentials, payments, migrations or external calls.

## Optional portable recovery runtime and independent register

See [HANDOFF](HANDOFF.md) for signed offline kit creation, bootstrap and
controller readbacks. The original target CLI without kit options still uses
the OS-native prerequisites. Neither path can promote the host.

For cold preseed, WAL normalization and read-only target volume checkout,
see [CAPTURE](CAPTURE.md). It does not grant write access.
The separately authorized [new volume generation](MATERIALIZE.md) can populate
a dedicated blank selfhost target before checkout. It does not attach users.

For a local-only installation, read [single-self registration](SELF_NODE.md)
before attempting checkout. A logical host UUID is not physical authority.

[Target PG admission and startup evidence](REBIND.md) describes the next
operator gate, isolated test contract and remaining service-level blockers.

[Offline selfhost publication](PUBLICATION.md) names only the verified private
standby while the application role is disabled. The [selfhost master barrier](MASTER.md)
covers PG identity, read-only ledger access, the process nonce, private relay
and signed restored-owner baseline. External physical fencing remains mandatory.
