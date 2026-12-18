# Selfhost master barrier and restored-user admission

This is a necessary startup check, **not an instruction to open traffic**.
For an existing, unmarked selfhost database with no handoff history, the only
extra DB work is a read-only bootstrap query/transaction. There is no new
broker requirement for an ordinary host. The V5 selfhost path in
registerCommercial checks the admission before automatic migration, leader
registration, proxy startup and scheduler setup. A staging database named
oc_move_* is not a runnable master database. Never relax flavor or DB-name
verification to start one. Commercial production is not enabled by this path.

## Prerequisites

* The validated release must include the additive PG ledger. Merely having
  access to SQL or a volume with a familiar name does not authorize a move.
  Follow [the PG admission procedure](REBIND.md). A disposable test schema
  is not a substitute for an applied application migration.
* Both the old host and the new host must be subject to an independent,
  durable writer fence. Stop and inhibit all unguarded processes, Docker
  restart policies, maintenance writers and external side effects. The
  application guard cannot fence an offline disk, an older release,
  autonomous Docker restart, or unrelated services.
* The independent recovery authority must install its public key through a
  trusted administrative channel before promotion, not via the data bundle.
  On the target this is /etc/openclaude/host-move-authority.pem (root-owned
  Ed25519 SPKI PEM, not writable by group/others, real file not a symlink).
  Its DER digest must match the admitted issuer. Keep the key in place across
  upgrades. Never copy a private authority key to a V5 host.
* Use [offline publication](PUBLICATION.md) to preserve the PG system ID,
  target DB OID and consumed receipt. Only the dedicated staging database
  may be named; owner history and compute host status are not changed.
  A restored Master requires the restricted oc_v5_selfhost principal; the
  source's ownership of empty ledgers is not a valid target ACL. An earlier receipt
  without a signed bindingsSha256 is not eligible. Do not edit it to conform.
* Require an independently enrolled target compute host (v1), or the exact
  signed local slot and two [physical self endpoints](SELF_NODE.md) (v2). Prepare
  /run/openclaude-v5-selfhost/move as a root-owned private 0700 runtime
  directory on every boot. A missing/invalid key, incomplete ledger, wrong
  machine, read replica or missing control link leaves a restored master
  inhibited. Never delete a ledger or marker to repair a denied activation.

## Fresh start protocol

One bridge instance per master start. A trusted external controller adapter
runs activation_relay.py on the target, through an authenticated, protected
bidirectional administrative channel. Its stdin/stdout are protocol pipes.
The relay has no external network listener and no dynamic command execution.
The adapter itself, management network, authenticated hardware fencing,
signing service and OS-level restart interlocks must be supplied separately.

1. The relay exclusively binds the fixed private AF_UNIX path
   /run/openclaude-v5-selfhost/move/activation.sock. It accepts a single root
   peer. Never replace an occupied socket. The Master creates a new 256-bit
   nonce and sends one newline-delimited JSON request. Only IDs/digests are
   exchanged. The bridge independently checks its local SSH+machine binding.
2. The adapter must compare the request's instance, job, target fingerprint,
   authority epoch, receipt, and boot nonce with the committed external
   registry. Use the [startup-challenge and startup-check](REBIND.md) protocol.
   The three independent signers check their real evidence, including the
   current fence and OS boot lock. Use startup-check --master-proof to return
   a canonical unsigned decision **only after** the durable journal commit.
   An expired, uncommitted, already used, old epoch, old target, or
   commercial-drill challenge is never a valid master decision.
3. Before signing, the authority independently verifies the controller session
   and committed event, live fencing and exact decision. Sign the exact
   returned bytes with Ed25519, no added newline. Send the target relay one
   JSON line with body (base64 of the canonical decision) and signature
   (base64 detached signature). Never sign arbitrary bytes supplied by a
   target. No private key is needed by the relay.
4. Both relay and Master check the signature and request, including the
   process nonce, receipt and maximum 45 second validity. The master re-reads
   the full ledger after the external round trip. No SQL transaction is
   held while waiting for approval. A lost result requires a different boot
   nonce and current witnesses. There is no reusable local grant.

The independent controller must keep the physical fence held during and
after this procedure. There is no implicit lease extension, offline fallback,
source revival or traffic switch on broker disconnect.

## Per-user protection

The read-only master projection verifies the signed digest of the PG approval,
the full user count, the sorted previous row/host/time evidence, and the
ordered five-root binding digest. Device, inode and nanosecond ctime are
decimal strings across the Python/JSONB/JS boundary to avoid rounding.
The proof is in process memory, scoped to the exact PG pool; a restart must
rebuild it. No unsigned environment flag selects the restored-owner path.

Inside the existing lifecycle transaction a historical foreign host is only
accepted for the exact installed row ID, UID, owner and microsecond timestamp
certified at restore. An active foreign row is still refused. A later local
successful installation must have a newer ID and the correct target host.
Outside the transaction the normal Docker driver/labels/time checks still
apply. Additionally verify all five actual mountpoints, labels, creation
timestamps, real paths, device and inode. On first use require the certified
root ctime; later writes may legitimately update it. Never substitute a blank
directory, automatically create a missing volume or retire the old record.

## Evidence boundary

test_activation.py builds the real TypeScript entry helpers, runs Node and
the Python bridge on a private socket in an isolated namespace with synthetic
identity/keys, a simulated PG query projection and disposable role roots.
It proves protocol compatibility, rejection of a replaced directory and no
reuse after loss of the relay. It does not prove cross-host isolation.
The separate PG16 transaction tests exercise actual database locking,
test_publish.py exercises the real TypeScript reader on a named private PG
cluster and the V5 supervisor integration suite exercises legacy admission. None
substitutes for a full two-machine drill.
