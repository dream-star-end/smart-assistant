# Offline recovery kit and external writer register — OCV5-1381

These are operator tools, **not an instruction to promote a machine**. No command
here starts the V5 gateway, grants access to a database, moves DNS, changes a
system service, or enables Docker restart. The registry records the *intended*
owner proven by external witnesses. It is not a distributed lock on two copies
of PostgreSQL. A successful command or a registered writer is **not** proof
that the actual services have been fenced. Every status denies cutover.

## Deployment boundary

Use trusted code, root-owned private directories on encrypted local disks, a
clean environment and operator-pinned public keys from **outside** the inputs.
Never run an unverified installer from an inbound bundle. Do not mount the
data volume, machine credentials, or donor root filesystem as the factory.
The package signing key, target approval key and any live secrets stay separate.
Trusted operators choose all paths, hashes and keys. These CLI tools must not
be forwarded to an API accepting paths or arbitrary arguments. No concurrent
untrusted writers to a job directory, nested mounts or shared writable parents.

### 1. Factory: build the offline package

Use a checked Ubuntu 24.04 x86_64 build host with the matching PG16 packages,
pgcrypto, rsync and the exact frontend artifact for the approved release. The
builder collects fixed trusted executables, their shared objects (apart from
system glibc), PG16 modules/dictionaries, recovery agent sources and frontend.
It does not export the installed server, cluster, node_modules, /etc, Docker
images, private keys, user directories, active jobs, or host databases. Review
and lock the build image, package sources, release and redistribution licenses
independently. Only export a reviewed public web dist, never an arbitrary tree.

```sh
umask 077
cd scripts/host-move
python3 -B bootstrap.py build --output "$empty_private_kit" --web "$reviewed_dist" \
    --key "$factory_signing_key" --release "$full_source_commit"
```

The output is a detached Ed25519 signature and manifest over an unpacked tree.
Record kitSha256 via an independent trusted channel. It covers names, lengths,
SHA-256 hashes, frontend build and release. No archive extraction, install
hook or apt maintainer script. Sideload the complete directory using a protected
transport. The builder's metadata is not evidence that a release itself was
reviewed: approval must pin the intended kit digest.

### 2. Target: verify, install, smoke

Minimum OS: Ubuntu 24.04 x86_64, Python 3.12 with SQLite, OpenSSL, bubblewrap
with working user namespaces, standard glibc, valid machine-id and Ed25519 SSH
host key. A standby additionally requires a locally inspectable, empty-of-V5
Docker engine. This does not provision the OS, engine, network or system units.
The runtime lives under an empty root-owned 0700 private directory; no global
package replacement. Rehearsal allows other services but only in its isolated
namespace. Standby refuses occupied ports, an existing instance or PG cluster,
an uninspectable Docker engine, V5 volumes/containers or a matching source ID.

```bash
b=(--root "$empty_runtime" --mode rehearsal --kit "$received_kit" \
   --source "$source_fingerprint" --sha256 "$trusted_kit_sha256" \
   --publisher "$factory_public" --authority "$approval_public")
python3 -B bootstrap.py propose "${b[@]}" --expires "$expires_epoch" > "$approval"
# Review scope and sign the exact bytes including newline off-host.
python3 -B bootstrap.py install "${b[@]}" --request "$approval" --signature "$approval_sig"
```

The install is serialized. It checks authorization, directory identity, mode,
expiry (max 24 hours), source/target and both trust roots. It normalizes
executable permissions, verifies the staged bytes again, then boots a disposable
PG16 in a namespace with no external NIC, Docker or DB sockets. The probe tests
pgcrypto with a synthetic row, stops and restarts PG, checks persistence and
reads back the exact frontend index over loopback. No JavaScript is executed.
The recovery runtime is atomically published only on success. Repeating the
same unexpired request checks the installed copy and receipt without recopying.
Unexpected state, partial installs and changed bytes are not repaired in place;
quarantine them and replan in a new empty directory. Never erase other files.

Use a *different* private directory for the target restore described in
[README](README.md). Add the following arguments to both propose and rehearse:

```sh
--kit-root "$empty_runtime" --kit-publisher "$factory_public" --kit-sha256 "$trusted_kit_sha256"
```

Use the same approval authority, source, mode, and 40-hex release. The new
approval binds the installation and kit. The transfer uses the packaged rsync,
the archive check uses the packaged pg_restore, and the namespace overlays the
packaged PG16 and dependencies. No fallback from an explicitly supplied kit
to a local PG installation. The generic probe still reports OS-native tools.
The kit is **not** a self-contained bootable V5 host or a production DB restore.

## Independent management node

One authoritative local filesystem on a **third** admin machine, not on either
host, never a network mount, replicated SQLite file, per-host DB or automatic
failover. Maintain one canonical, protected registry per instance. Secure and
externally checkpoint the head; if rollback, duplication or loss is suspected,
keep both hosts inhibited and reconcile with the independent isolation service.
The event hash chain detects corruption; it cannot detect restoration of an
entire disk to a coherent earlier state without an external witness.

Use an independently trusted configuration JSON with exactly:

- instance: opaque instance digest; first and second: machine fingerprints;
  epoch: initial positive integer; edition: selfhost or commercial-drill.
- pins: five distinct Ed25519 public key digests (SHA-256 of DER), keyed by
  authority, first, second, isolation and edge. Place the independently
  provisioned PEM public keys in the protected keys directory as ROLE.pub.
  Do not accept configuration, key overrides or unsigned initial ownership
  from either participant. The authority signs the initial owner (first).
  Real commercial is deliberately not an allowed edition.

Each enrollment binds the controller identity, directory path/device/inode and
configuration. Keep the root and keys outside all data being moved. The CLI
prints canonical JSON **without** a newline for registry operations. This is
different from the bootstrap and restore approval requests above.

```bash
ctl=(python3 -B handoff.py --root "$registry" --keys "$keys" --config "$config")
"${ctl[@]}" propose > "$enrollment"
# Independent authority signs the exact file after verifying sole ownership.
"${ctl[@]}" enroll --signature "$enrollment_sig"
"${ctl[@]}" status
"${ctl[@]}" begin --action plan --previous "$current_head" --request "$fresh_id" --data "$plan"
# After the required independent actors return their signed readbacks:
"${ctl[@]}" finish --request "$fresh_id" --proofs "$proofs"
"${ctl[@]}" audit
```

A fresh request ID is 32 random bytes rendered as lowercase hex; use 64 zeroes
for the initial head only. Use the returned head on the next step. The plan is
a JSON object with instance, edition, source, target, epoch, 40-hex release,
kitSha256, scopeSha256 (reviewed asset/ownership/risk policy), job (unique
nonzero 64-hex ID), windowStart and windowEnd (Unix seconds, <=24h within the
next seven days). planSha256 is SHA-256 of snapshot.canonical(plan).

Sequence: **plan → prepare → seed → arm → drain → fence → seal → verify →
route → commit → observe**. Only plan and seal have data. Seal requires the
exact checkpoint (64 hex), manifestSha256 and the recorded fenceSha256 from
status. The fence receipt must be included in the snapshot context. A signed
readback must be fresh, not inferred from a timeout. Stages do not perform
the external actions: they require an authenticated report of their results.

The begin result is a challenge, not an authorization. Each witness reads the
actual effects independently and checks its role, expected instance, current
epoch, phase, job, resolved plan, deadline and the claims in handoff_policy.py.
The witness archives its evidence separately. Only when every claim is true,
sign the exact canonical bytes below with its own offline Ed25519 key:

```python
from handoff_policy import attestation
from snapshot import canonical
message = canonical(attestation(intent, role, evidence_sha256))
```

Proofs JSON maps each required role to exactly evidenceSha256 and signature
(base64). For verify, the target evidence digest **must** be the result of
admission_proof.admitted_restore(directory, authority_pub, config, plan, seal, intent).
Use the protected target readback containing request, signature, context,
baseline, state.json and the [checkout proof](CAPTURE.md) volumes.json and volumes.sig, plus the [PG admission readback](REBIND.md) admission.json, admission.sig and pg-receipt.json. Include --restore pointing to that directory on
verify finish. The controller verifies the approval signature, mode, plan, kit,
seal, issuer, installed user roster, baseline, content proof and target receipt.
For personal moves only standby is eligible; commercial-drill requires the
commercial synthetic profile and rehearsal mode. The readback is necessary but
not sufficient: the target must also check actual rebind and isolation claims.
Never put raw user files, unredacted credentials or private keys in the journal.

VERIFY also requires an explicit [settlement checkpoint](SETTLEMENT.md)
bound to the transfer request. A signed snapshot containing any Cursor API
pending record can be rehearsed, but cannot be used to claim reconciliation.
Reconcile at the source under the original authority and obtain a new seal;
never edit an old receipt to make a handoff pass.

Each operation uses BEGIN IMMEDIATE with synchronous=FULL. A committed intent
precedes readback. Repeating the same request after losing a reply returns the
historical result; never use that receipt as a current permission. Read status.
After expiry, issue a new request for the **same readback** against the latest
head. Never repeat the external operation blindly. Discard is only for an
unaccepted plan. Before ARM, cancel needs independent inhibition evidence. An
uncertain ARM or any later pre-grant abort needs an edge readback, authority,
target and independent isolation proofs, and advances the source epoch.
FENCE registers no writer; COMMIT advances the epoch again. Once committed,
abort is forbidden. Repair forward, observe, or use a newly reviewed reverse
plan with the new source and a fresh complete checkpoint. Observation requires
a new backup, scheduler, routing and event reconciliation evidence. No retirement.

The register validates signed assertions; it cannot manufacture real isolation,
perform credential escrow, enforce startup across all V5 processes, verify
external hardware, or attest to the truthfulness of a dishonest signer. Do not
use these tools alone to switch traffic. The source/target, ingress and
independent fencing adapters must be implemented and tested before enabling
any production operations.

## Isolated regressions

```sh
python3 -B test_bootstrap.py -v
python3 -B test_handoff.py -v
```

The former uses a signed synthetic frontend, real PG16 and rsync. The latter
exercises separate signing keys, concurrent processes, timeout and reply loss,
wrong epochs and roles, substituted readbacks, abort races and a reversed
**registry** handoff. These are not dual-VM tests or a transfer of live data.
