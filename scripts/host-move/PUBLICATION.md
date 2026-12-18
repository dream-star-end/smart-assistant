# Offline database publication — selfhost only

This is the naming step **inside an isolated target** after [PG admission](REBIND.md).
It does not enable an application login, change host records, connect to the
source, open an ingress path, grant the writer epoch or activate a service.
Both endpoints must already be independently inhibited. Do not use a shared
cluster, the existing selfhost socket, a production DB or a live backup as a
test fixture. Commercial drills cannot publish. There is no overwrite mode.

## Preconditions

* Trusted operator, private authenticated transport and encrypted target storage.
  Maintain the external fence, stop all other administrators and background
  writers, and keep all app units disabled across reboot. The directory flock
  serializes this tool; it cannot serialize a privileged external operator.
* The authority's root-owned Ed25519 public key at
  /etc/openclaude/host-move-authority.pem must be installed separately.
  Verify the pinned machine identity and the restore attestation, including
  the complete authorized volume roster and still-current fence.
* Keep the dedicated PG16 cluster at the signed path and Unix socket, with
  PGDATA in its db subdirectory. Both directories must be private and owned
  by the postgres OS account. Configure restricted local peer authentication
  for the recovery principal. Never enable network listeners or trust auth.
  The only application DB must be the signed oc_move_<16 hex> database.
  The maintenance DB is postgres. No other client sessions, prepared
  transactions, enabled subscriptions, foreign target or database name collision.
* The offline recovery principal must own both ledger tables. Prepare the
  target with an independent role/ownership map, not an unmodified copy of
  the source ACLs. A source can run as the owner of its own empty tables;
  testing openclaude_app alone is not proof about oc_v5_selfhost. On the
  target the runtime role oc_v5_selfhost must exist but be NOLOGIN, not
  own any database, not have privileged attributes or role memberships,
  and have no ledger writes, column grants or ability to delegate SELECT.
  No other non-owner (including PUBLIC) may have a grant on these tables.
  It needs USAGE on public, SELECT on compute_hosts and EXECUTE on
  pg_catalog.pg_control_system(). Review all other application grants,
  schema ownership, extensions, SECURITY DEFINER functions and trusted
  roles separately. These checks are not an audit of arbitrary restored SQL.
* For v1, target enrollment must have independently established the correct self
  UUID and inactive host states. A source snapshot with only the original
  self row is not sufficient. Do not edit history, invent SSH credentials
  or manufacture a second self row. For a dedicated local-only installation,
  use [single-self registration](SELF_NODE.md) at checkout and admission.
  Publication rechecks that registration and cannot enroll a new host.

## Protocol

Use the original, already consumed volumes.json, volumes.sig, admission.json
and admission.sig in a private root-owned evidence directory. A renewed
checkout is not the consumed one. Use the same fixed administrator account
as for admission. Run from scripts/host-move:

```sh
umask 077
python3 -B publish.py propose --evidence "$evidence" > "$evidence/scope.json"
# Independently check the scope and the current fenced state. Do not sign
# arbitrary files sent to the authority. See below for the envelope.
python3 -B publish.py apply --evidence "$evidence" > "$evidence/apply-result.json"
python3 -B publish.py status --evidence "$evidence" > "$evidence/naming-status.json"
```

An independent authority verifies the outstanding job, actual machine and
cluster, exact prior receipt, plan, latest physical witnesses and both boot
inhibitors. It adds exactly three fields to the approved scope: issued and
expires (integer UTC seconds, lifetime at most 300 seconds) and nonce
(32 random bytes in lowercase hex). It signs canonical sorted compact ASCII
JSON plus one LF with Ed25519. Store that as publication.json with the
detached 64-byte publication.sig. Neither a checkout nor a prior admission
authorizes this operation. An old receipt is only historical evidence.

The operator rechecks the signed scope and latest receipt, all bindings,
inactive Docker records and host IDs. Under admission locks it repeats the
business content and sequence check, then grants SELECT on the pair to
the disabled runtime role. In a separate maintenance transaction PostgreSQL
renames only the signed staging DB to openclaude_v5_selfhost, with checks
of system ID, database OID, layout, expiry and silence before and after.
The ID and the data stay in place. No DELETE, DROP, ACL repair, session
termination, transfer of ownership or change of login authority is performed.

## Lost response and failure handling

Stop on any uncertainty. Do not repeat apply. Read status (works after
expiry with the exact signed evidence). **staged** can include a committed
SELECT grant but no naming; keep inhibited, reconcile, and require a fresh
decision before proceeding. **named** requires the same PG identity and
receipt and effective SELECT with NOLOGIN. A repeated apply cannot rename
a named DB. No status authorizes writes or retroactive rollback. Missing,
ambiguous, concurrent or drifted state requires independent investigation.
Read back while the service is still disabled, before any role activation.
Preserve the signed packet and result off-host.

Before a separate trusted actuator can ever enable a login, complete the
external handoff, fresh route and single-writer checks. The [Master](MASTER.md)
checks the actual PG system ID as well as the OID and the restricted runtime
principal on every restored startup. A copied database with a matching OID
alone cannot satisfy the guard. These checks do not replace physical fencing.

## Drill

Run `python3 -B test_publish.py` on an isolated administrative test host
with the repository development dependencies. Four disposable PG16 clusters
exercise the real ledger migration, signed packet validation, two users,
row checksums, atomic naming, name conflict, owner/column/role errors,
expiry, lost replies and replay. The synthetic-only harness enables the role
in one private namespace and runs the real TypeScript ledger reader using
node-postgres, including a denied UPDATE and corrupted-header test. This is
not a run of the privileged root CLI on a second OS, a real enrolment or a
full Master boot. The private socket authority handshake is tested separately.
