# Cold file capture and five-volume verification

This procedure does not quiesce a server. It takes **private, immutable,
already isolated filesystem views**. Never point it at a live cluster, an
active workspace, /var/lib/docker/volumes, a symlink farm, or a shared
database. Keep the view, outputs, approvals and controller evidence on
encrypted local storage. Use trusted, individually pinned tooling outside the
input. The operator supplies the explicit user roster and external fence;
these commands neither create nor prove the external fence.

## 1. Optional preseed

Build a private input view containing only host/ and volumes/. For each
approved installed UID, require volumes/UID/{data,proj,codex,userlocal,userconfig}.
Include dormant accounts. Exclude deleted accounts **only** when explicitly
reconciled by the approved plan. Reject unresolved installations. All
directories are real, not symlinks. There must be no foreign mounts, special
files, links across boundaries or external hard links. The work directory
must be a separate, private, initially empty 0700 directory.

The preseed scope is the snapshot context minus checkpoint and fenceSha256.
It contains version=1, source and target machine digests, edition, sorted
positive uids, full 40-hex release and planSha256. A preseed is reusable
data, not a recovery point and never an authorization.

```bash
umask 077
cd scripts/host-move
python3 -B capture.py seed --source "$cold_seed" --work "$work" \
    --context "$scope" --kib 32768
```

## 2. Final view

Preserve [the entire frozen settlement directory](SETTLEMENT.md) under host/.
Never remove a pending file or fabricate an empty directory for the final seal.
The seed is not an inventory. Final capture accounts for the outbox before
transferring user data; a missing source declaration is a blocker.

Only after an independently confirmed stop of all writers, take a new cold
view with all six [snapshot sections](README.md): db.dump, host, volumes,
objects, release, handoff. The PG dump, database proof, SQLite files (including
WAL), user data, external objects and handoff evidence must all belong to the
same frozen interval. Include a nonempty handoff tree; file-capture.json is
reserved. Add the real checkpoint and fenceSha256 to the scope. Signing key
and contexts are private operator inputs outside both view and work area.

```bash
python3 -B capture.py seal --source "$cold_final" --work "$work" \
    --context "$context" --key "$publisher_private" --kib 32768
python3 -B snapshot.py verify --root "$work/seal" --context "$context" --key "$publisher_public"
```

- A seed is optional. If present, the scope, UID roster and complete preseed
  digest must still match. A separate new copy uses rsync --copy-dest,
  --no-whole-file and checksums; no hard-link reuse or --delete. Renames
  and removals in the final source are reflected without modifying the seed.
  The resulting seal/ is a normal signed target bundle.
- This is local staging and delta reuse, **not** an SSH transport. Rate limits
  are KiB/s for rsync, not for verification scans or disk writes. The reserve
  check accounts for the logical copy, SQLite reconstruction and 8 GiB floor.
  It deliberately overestimates on resume. Use an external volume if needed;
  never free space by dropping the last valid backup.
- During the copy phase only, repeat the identical command to resume an
  interrupted copy. Different source root, content, context, signer, ambiguous
  residue or an already completed capture is refused. From normalization
  onwards quarantine a failed workspace and start fresh. No rollback writes
  to the source. Successful outputs are not automatically deleted.
- Names, owner, permissions, timestamps, xattrs, bytes and link groups are
  verified by SHA-256 before normalization. Large source holes are checked
  via SEEK_HOLE and SEEK_DATA at 64 KiB granularity. Some rsync versions
  densify unchanged files reused from --copy-dest. A sparse whole-file pass
  repairs just sparse members in the private copy; missing holes still fail.
  This is not a guarantee of bit-identical physical disk allocation.
- SQLite conversion is only on a disposable cold copy of host/ and volumes/.
  Validate frame boundaries, salts and checksums. Open a fresh SQLite index
  without inheriting the copied shared-memory index. SQLite's recovered
  commit boundary must match the WAL. Use the SQLite backup API, integrity
  and FK checks, compare pages excluding SQLite-maintained header counters
  and journal/version fields, and preserve permissions, ownership and xattrs.
  Unknown sidecars, hot rollback journals, mixed WAL generations, encrypted
  or nonstandard engines needing an adapter, or hard-linked DB files are not
  silently repaired. Prove external formats and database discovery separately;
  opaque encrypted content cannot be identified by a SQLite header alone.

## 3. Target checkout

First perform a fresh [kit-bound rehearsal](HANDOFF.md) against the signed
final bundle. The restore receipt includes volumeSha256. Older reports are
not sufficient for checkout. After the register is sealed, request a verify
intent. The registered writer must be absent. The challenge expires within
five minutes. A timeout requires a fresh challenge; do not relax the clock.

The original mapping JSON contains exactly sourceHost and targetHost:
independently checked, distinct canonical compute_hosts UUIDs. A dedicated
single-self installation instead requires the separate, three-field
[physical node registration](SELF_NODE.md). Machine identities in both
profiles are SSH-bound SHA-256 values in the signed context. For selfhost
standby the target administrator must already have restored all **new** V5
Docker volumes through a separately approved procedure. No old container
or other container may reference them. This read-only checker does not
create volumes, labels, users, ownership history, or containers. Rehearsal
is limited to the commercial-drill synthetic profile and a separately
materialized private directory. Never reuse the archive directory itself as
the target.

```bash
c=(--stage "$target_root" --request "$approved_target_request" \
   --signature "$target_request_signature" --context "$context" \
   --publisher "$publisher_public" --authority "$authority_public" \
   --kit-root "$runtime" --kit-publisher "$factory_public" \
   --intent "$verify_intent" --hosts "$confirmed_hosts")
# For commercial-drill synthetic copies only, append:
# c+=(--volumes "$separate_rehearsal_volumes")
python3 -B checkout.py propose "${c[@]}" > "$evidence/volumes.json"
# The independent authority reviews and signs the exact bytes including newline.
python3 -B checkout.py check "${c[@]}" --batch "$evidence/volumes.json" \
    --approval "$evidence/volumes.sig"
```

The target rereads the independently approved installation and signed
snapshot; changing the mutable receipt is insufficient. The Docker path uses
only local driver/scope, exact managed V5 labels and generated names, no
options, default Docker data root, matching UID, distinct root inodes,
creation time, ctime, and per-role content proof. Docker inventory is checked
before and after hashing. This supports neither remote volume drivers nor
active containers. Concurrent writes are prohibited, not automatically fenced.

The batch contains one credential digest per user bound to all five roles,
physical target identity, both hosts, manifest, checkpoint, scope, epoch,
intent and expiry. Keep it protected: it contains identifiers. Approval
replay across intents, epochs or changed installations is rejected.
The controller now requires both volumes.json and volumes.sig alongside
the five restore readbacks. Its target witness signs the combined digest
from [admitted_restore](REBIND.md), not just a successful lab result.

**This is validation, not redemption.** The read-only result deliberately
says consumed=false and canCutover=false. No user lifecycle row is written
and no existing continuity guard is relaxed. The target must not attest to
actual rebind until the PG ledger is provisioned, one-time consumption is independently
verified and activation guards are enforced on the actual service path. If the five-minute window
does not cover a full rescan, stop; do not approve stale evidence.

## Tests

```sh
python3 -B test_capture.py -v
python3 -B test_checkout.py -v
python3 -B test_bootstrap.py -v
python3 -B test_handoff.py -v
```

The integrated test consumes a real disposable PG archive, checks a transaction
still uncommitted when the SQLite view was taken, and validates the signed
copy in a separate network namespace. Docker metadata is synthetic. This is
not evidence of completed dual-host service migration.
