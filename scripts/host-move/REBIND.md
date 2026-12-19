# Offline target admission and cold-start checks — OCV5-1381

This stage is **not a service installer or a promotion command**. The supported
test path restores synthetic data on PG16 in an isolated namespace. A machine
with an ordinary OS cluster or a restored application without the dedicated
ledger must fail closed. The additive application migration and [master barrier](MASTER.md) are
required. Do not run the test fixture against an instance. Ordinary
supervisor admission continues to refuse a foreign host.

## Assumptions and ordering

1. Keep both hosts inhibited and the target disconnected. Require an actual
   external isolation witness and control-plane FENCE, SEAL and VERIFY intent.
   Do not copy a PG cluster, use a shared database, let a restored scheduler
   start, or rely on an unreachable source.
2. Obtain the [volume checkout](CAPTURE.md) over all physical roots. The
   sole target DB is a dedicated restored PG16 cluster. The v1 frozen database
   must already contain both compute hosts, source broken/quarantined/draining
   and target bootstrapping/quarantined. A local-only installation uses the
   [single-self v2 profile](SELF_NODE.md), with a credential-free singleton,
   disabled target role and two distinct physical endpoints instead.
   In both profiles V5 Docker history is preserved and
   must be fully vanished, with at least one installed row per enrolled user.
   Active records, first-install-only records, unresolved deletions, extra or
   absent users and ambiguous history are blockers. No row is retired,
   relabeled or rewritten by this tool. Never edit history to satisfy a check.
3. PG must be Unix socket only, no TCP listener, fsync and full_page_writes
   enabled, no subscription, prepared transaction, other client session or
   additional non-template business database. The directory layout for this
   isolated target adapter is a private sibling of the approved stage:
   pg-oc_move_<16 lowercase hex digits>/, socket at its root with port 53218,
   data in db/, database oc_move_<same 16 hex digits>. Use local peer
   authentication for a trusted restoration principal. Never weaken pg_hba
   or give the application access to the owner connection. System sockets,
   production DB names, URLs and environment-supplied libpq options are not
   accepted. Pin the controller, keys and cluster independently of the data.
4. The application schema must include the versioned v5_move_batches and
   v5_move_bindings tables (20261218194624_v5_move_ledger). They are NOT
   created by the adapter. Apply the migration through the normal release
   process. Namespace drills load the same SQL through a read-only mount.
   The signed evidence is not a way around a missing schema or startup guard.

## Transcript for a prepared, authorized standby

Only use operator-controlled private, encrypted inputs. Start with the same
arguments as checkout.py check, without the check verb, including --batch
and --approval. This interface is local-only. Do not expose caller-controlled
paths, keys, SQL or operating system arguments as a network API.

```bash
umask 077
cd scripts/host-move
pg=(--socket "$private_socket" --database "$dedicated_name" --user "$restore_user")
auth=(--authority "$authority_pub" --batch "$evidence/volumes.json" \
      --approval "$evidence/volumes.sig")
# "c" is the standby checkout argument array, already includes --authority.
transfer=("${c[@]}" --batch "$evidence/volumes.json" --approval "$evidence/volumes.sig")
python3 -B rebind.py propose "${transfer[@]}" "${pg[@]}" > "$evidence/admission.json"
# Independently compare the exact target, PG system identifier, DB OID,
# paths, roster/row proof, job, epoch and expiry. Sign the file including LF.
grant=(--admission "$evidence/admission.json" --authorization "$evidence/admission.sig")
python3 -B rebind.py consume "${transfer[@]}" "${pg[@]}" "${grant[@]}"
# Always read back from a new session before reporting a successful admission.
python3 -B rebind.py status "${auth[@]}" "${pg[@]}" "${grant[@]}" > "$evidence/pg-receipt.json"
```

- Propose and consume independently re-read the signed approval and snapshot,
  kit, roster, target contents, Docker identity and controller challenge.
  The independent admission authority binds the system identifier, OID, data
  and socket paths, DB role, original approval, owners and expected PG digest.
  No Docker or remote work happens in the transaction.
- Consumption takes a serialized ledger lock, local table locks and the same
  two-int advisory keys as acquireUserLifecycleLock in the supervisor. It
  refuses contention. The locked [PG16 v2 fingerprint](DATABASE.md) covers
  persistent user tables, partitions, sequence state and extension versions,
  not complete DDL, extension binaries, ACLs, roles or external objects. Only if the fingerprint
  matches does the client send the insertion and COMMIT. Any mismatch rolls
  back. The remaining SQL verifies the exact PG identity, historical rows,
  host states, expiry, monotonic epoch and previous consumption. A per-user
  credential collision rolls back the whole batch.
- Status is strictly read-only. A missing or corrupt result is NOT safe to
  reissue. A durable old receipt can be inspected after expiry but never
  serves as a new grant. For a lost reply after the original verification
  TTL, retain the original volumes.json/.sig as consumed.json/.sig. Get a
  new VERIFY challenge and a newly authorized checkout. The controller can
  accept a previously committed admission only if all physical bindings,
  database, job, checkpoint, contents, host identities and epoch still match.
  Do not execute consume a second time. If proofs expire before the operation
  completes, stop. Do not stretch a live maintenance window automatically.
- The VERIFY witness signs the digest of
  admission_proof.admitted_restore(directory, authority_pub, config, plan,
  seal, intent). Include admission.json, admission.sig, pg-receipt.json and
  the full fresh checkout evidence. The target operator must actually read
  back the receipt. Any older unversioned verification is audit history only.

After successful offline consumption and readback, the separate
[selfhost publication step](PUBLICATION.md) requires an independently
approved scope and restricted target ownership. After naming, use its
status command, not a staging connection, to inspect the durable receipt.

## Management-plane cold-start gate

A readback is not permission to boot. Run on the independent controller,
using the ctl argument array from [HANDOFF](HANDOFF.md). A trusted external
actuator must hold a local exclusive startup lock and supply a new 32-byte
random boot nonce as lowercase hex. Use the current owner fingerprint and
epoch, not values from a disk snapshot.

```bash
"${ctl[@]}" startup-challenge --node "$machine" --epoch "$epoch" --boot "$boot_nonce" > "$challenge"
# Authority, independent isolation service and current target attest to the
# actual startup conditions. Use a new digest and detached signature per role.
"${ctl[@]}" startup-check --challenge "$challenge" --proofs "$startup_proofs"
```

Each witness uses startup_guard.witnesses(journal, challenge) to resolve its
claims, and signs canonical(startup_guard.witness(challenge, role, claims,
evidence_sha256)) with its own pinned Ed25519 key. Use the same proof map
format as the handoff journal. No secrets, raw user data, or passwords.

The register audits the endorsement chain, exact target/epoch, PG-bound
activation, current head, boot uniqueness, three distinct witnesses, no
pending operation and a 45-second limit. The decision is consumed atomically.
Concurrent plan changes invalidate it. A lost result means inhibit and use a
new boot nonce. There is no offline fallback. This is one necessary check,
not a transferable bearer token. It does not stop a service that is already
running, install a systemd hook, or implement external network isolation.
For the selfhost master only, startup-check --master-proof outputs the
canonical decision to be independently signed after commit. A service must
remain inhibited if the independent actuator is unavailable.

## Verification

```sh
python3 -B test_rebind.py
python3 -B test_bootstrap.py -v
python3 -B test_handoff.py -v
```

The rebind suite creates a fresh PG16 namespace for every transaction case.
The integrated bootstrap drill also restores the actual signed synthetic PG
dump into a new isolated cluster. Approval keys remain outside that namespace.
Tests do not write the source DB, a live PG socket, the real user volumes,
or production. The synthetic application rows are fixtures; the PG ledger
uses the real versioned application migration.
