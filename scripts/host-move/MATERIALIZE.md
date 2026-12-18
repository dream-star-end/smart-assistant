# New local volume generation (selfhost target only)

This step sits **after** the signed, isolated target restore and **before**
the short-lived [volume checkout](CAPTURE.md). It only creates new local
volumes on an independently inhibited, dedicated blank target. It cannot
start an application, attach a volume to a container, activate a host,
change database history, claim an existing instance or switch traffic.
A partially materialized target is not bootable. The upstream kit and
transfer approvals alone never authorize a single Docker create.

## Prerequisites

* A private, encrypted and physically separate Ubuntu 24.04 recovery host.
  Keep the source frozen and the new host's master, schedulers, provisioners
  and autonomous restarts inhibited. Enforce exclusive operator access to
  the engine and filesystem throughout. A cooperating CLI flock is not
  a distributed fence or protection from a privileged concurrent writer.
* Fresh rootful, local Docker Engine supporting API v1.45 via the root-owned
  /run/docker.sock, local driver at /var/lib/docker, no Swarm, no userns
  remapping, zero containers (including stopped ones), no volumes or orphan
  directories. No remote endpoint, plugin driver or alternate data root.
  Require the local Docker CLI for a separate checkout readback.
* Pin the authority independently, as in [MASTER](MASTER.md). Stage and
  installed kit must match the signed selfhost **standby** restore. Restore
  the exact source roster; no commercial or rehearsal approvals.
* Prepare a separate, empty 0700 root-owned journal on durable local storage,
  disjoint from the installed kit, staging area and Docker tree. It must
  survive interruptions. Do not copy a journal or relabel existing data.
  Reserve capacity for the signed inventory, inodes and an 8 GiB floor.

## Procedure

Use trusted local absolute paths. Keep the emitted scope and approvals
private: they include the UID roster and local path. Do not send private
keys to the target. Within scripts/host-move:

```bash
umask 077
vol=(--stage "$stage" --journal "$journal" --kit-root "$kit_root"
     --kit-publisher "$kit_public" --publisher "$snapshot_public"
     --context "$evidence/context" --request "$evidence/request"
     --signature "$evidence/signature")
python3 -B materialize.py propose "${vol[@]}" --expires "$until" > "$evidence/materialize.json"
# Independently verify and sign this exact canonical file (including LF).
proof=(--permit "$evidence/materialize.json" --approval "$evidence/materialize.sig")
python3 -B materialize.py apply "${vol[@]}" "${proof[@]}" > "$evidence/materialize-result.json"
python3 -B materialize.py status "${vol[@]}" "${proof[@]}"
```

The independent authority must verify the plan, original signed restore
and manifest, source and target identities, maintenance window, durable
isolation, blank engine, ordered user list, volume-tree digest, journal
coordinates, nonce and purpose before signing. Do not sign an unchecked
proposal. The permit lasts at most four hours and never outlives the original
transfer. The target validates both signatures, the installed kit and the
entire restored snapshot again. A transfer or checkout signature cannot
be substituted. There is no remote arbitrary-command interface.

Each name comes from the five-role roster. Before a create, record intent
durably. Docker's create can return an existing object: require a new
generation-specific label in addition to the native supervisor labels, and
check the creation response, engine inventory, path, creation time, device
and inode before copying. Never modify an existing label. Copy only to the
empty, pinned directory through an inherited descriptor. Check metadata,
hardlinks, xattrs, content, SQLite and sparse holes against the signed source.
Empty data roots are invalid. Other roles may be empty only as captured.
No deletion, cleanup of partial data, filesystem swap or live-volume repair.

## Interruption handling

* Stop on ambiguity. Read **status** first with the original signed inputs.
  It is read-only, works after expiry and does not create a missing volume.
  A conflict or uncertain inventory is a blocker, never an order to retry.
* A matching in-flight create can continue only with its exact labelled,
  empty object. A missing create result without such an object is blocked.
  A lost copy response requires the complete signed tree. Never write into
  a partial or mismatched copy. Leave it inhibited for separate review.
* Under the same still-valid approval, after reconciling an interrupted
  response, apply can finish remaining roles without recopying completed
  ones. Completed roots must still match their identity and content.
  Expired incomplete generations require independent recovery review.
* The materialized result is NOT authorization. Verify every root again via
  the separate short-lived checkout, acquire independent attestations, and
  enforce [PG admission](REBIND.md). Never replace a missing role with an
  empty volume, bypass the lifecycle guard or abandon the old recovery copy.

## Verification scope

Run `python3 -B test_materialize.py` from an administrative test environment.
The namespace does not mount a host Docker socket, credentials or live user
volumes. It uses a synthetic local Engine protocol peer, real Docker CLI and
rsync. The signed CLI test uses a disposable PG archive, real signed kit and
synthetic upstream receipts. PG restore itself is exercised separately by
test_bootstrap.py. This is not a real Docker daemon or two-host acceptance.
