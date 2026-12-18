# V5 migration: offline source and recovery checks (OCV5-1381)

This slice has **no service, routing, startup, or production mutation authority**.
The commands never decide that an instance is safe to promote.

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
- host/: frozen instance state including consistent SQLite backups (no sidecars).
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
