# Register a single-self recovery pair (OCV5-1381)

Use this only for a V5 **personal**, local-only installation. There are two
different identities:

* The logical local slot is the one public.compute_hosts row named self.
  Its UUID is a foreign key in installed container history and other tables.
  It is not a machine credential. Do not rename or disable it, insert another
  self, invent SSH/agent material or rewrite old container records.
* The two physical machines have different machine-id + SSH host key digests.
  The independent controller must pin both in its registry, bind them to
  the signed plan and prove the real source fence. A reachable machine or
  matching logical UUID alone confers no write or startup permission.

## Read-only mapping

On the original source, after verifying the scope, record the candidate
during the approved freeze. The command accepts no DB, key, SQL or host
overrides. Its output is a private proposal, **not** authorization.

```bash
umask 077
python3 -B scripts/host-move/self_node.py --context "$evidence/context" \
  --instance "$registered_instance_sha256" > "$evidence/hosts.json"
```

Require one ready loopback self, no SSH credentials, PSK, cert, remote
bridge, expiry, egress override or remote account/user pins, and no unfinished
container migrations. A ready logical slot means only that the source
used the ordinary local configuration. It is **not** an indication that a
writer may run. Offline admission requires a dedicated isolated PG16 target,
NOLOGIN for oc_v5_selfhost, restricted ACLs and the existing quiet checks.
The physical source still must be fenced outside this DB. Do not enable
login as part of restore. Single-self is neither a fallback for a failed
two-host checkout nor a way to authorize a shared compute pool.

## Signed registration and compatibility

Use the proposal as the --hosts input to [checkout](CAPTURE.md) on the
isolated target. The controller and target both reconstruct the same three
fields. The logicalSelf value must exactly equal the source/frozen self UUID.
sourceHost and targetHost are distinct, deterministic UUIDv8 physical
endpoint keys. Take the first 16 bytes of SHA-256 over canonical JSON
["oc-v5-self-node/v2", instance, logicalSelf, machineFingerprint], set
the version nibble to 8 and the RFC variant bits to 10. Neither endpoint
can equal the logical slot. Both full machine fingerprints remain signed.

* The new checkout domain is oc-v5-single-self-checkout/v2. The new
  [admission](REBIND.md) domain is oc-v5-single-self-admission/v2.
  The original two-UUID domains still require two distinct compute hosts.
  Missing/mixed fields, commercial and rehearsal requests are ineligible.
* Registration is committed with the existing one-use, whole-roster PG
  transaction, **not** by editing compute_hosts. For v2 the source_host
  and target_host ledger columns identify physical endpoints. Query the
  approval domain first; never join those v2 fields to compute_hosts.
  The signed logicalSelf is the FK used in the prior-owner evidence.
  The exact previous installed row, user, timestamp, inactive state, and
  five signed physical underlays are still mandatory. Additional topology
  predicates are locked and rechecked before admission and publication.
* A later move must continue from the most recent admitted target for that
  instance and logical slot. A reverse move is a new job, new sealed
  generation and new epoch, never a revival of the prior receipt.
* [Publication](PUBLICATION.md) never makes the restored role a writer.
  [Master](MASTER.md) verifies the actual cluster, logical singleton,
  restricted role, committed binding and fingerprints, then asks the
  independent authority for a fresh decision bound to this exact machine.
  Older releases cannot consume a v2 admission. Keep old binaries and
  Docker auto-restarts inhibited. No binary rollback after data transfer
  may implicitly return ownership to a previous host.

## Test boundary

test_publish.py exercises v1 and v2 with synthetic fixtures and disposable
PG16 plus the actual Node ledger reader. It checks source history preservation,
rejection of wrong predecessors, credentials, extra hosts, in-flight moves,
live roles and invalid endpoint pairs. test_handoff.py tests signed single-self
controller commitment and denial of the old endpoint. These tests do not
perform physical isolation, provide a remote transport, or run a second host.
