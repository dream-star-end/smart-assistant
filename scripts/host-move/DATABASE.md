# Frozen database evidence (PG16 v2)

This is a completeness check, not a write fence. Never start it on an active
service. Pin the same tool generation on the source, rehearsal host, target,
kit and independent verifier. An older eleven-table baseline cannot be upgraded
by adding fields. Keep old backups; create a new proof and approvals on the
newly frozen source. A missing original source requires a separate disaster
recovery decision, never a fabricated source baseline.

## What is measured

* In one repeatable-read snapshot, require PG16, the core public relations
  and all relevant privileges. Disable row filtering (row_security=off
  fails if an access policy would filter rows). Do not supply a URL, role
  password, arbitrary SQL or any new database endpoint to the helper.
* Walk regular and partitioned user tables in all non-system schemas including
  empty relations, unlogged tables and partition leaves. Read ONLY each heap,
  preserving duplicate rows. Bind schema/name, partition keys and bounds,
  parent links, column order/types/defaults, structural key/index metadata,
  extension identities/versions and sequence definitions, last_value and
  is_called. Both a missing leaf and equal counts with different rows matter.
  Unsupported foreign tables, materialized views and PG large objects stop
  verification. External objects and file-backed SQLite require separate checks.
* The portable dataSha256 covers relation frames and ordered row fingerprints.
  contentSha256 additionally binds the exact server rendering of constraint
  and index definitions. sourceContentSha256 preserves the frozen original.
  The v2 scope counts tables (including partitioned parents), partition
  children, records, sequences and extensions. The eleven existing counters
  and the sequence count remain visible. The proof contains no raw rows,
  database connection strings or table names outside the fixed counters.
* PG JSON output is the comparison representation, **not** a byte-for-byte
  cluster copy. No claim is made for extension binaries, functions, all type
  definitions, views, triggers, policies, grants, owners, tablespaces, sequence
  ownership or external service behavior. Separately review those and exercise
  representative inserts in a disposable copy, not on the source. Restoring
  with --no-owner --no-acl is not permission to open the resulting database.

## When an exact definition changes

First use the standard [frozen source procedure](README.md). The default
requires an exact match. PostgreSQL 16 can flatten nested ANDs or render
an array cast as element casts after a dump/restore. Do not remove casts
with regexes, disable a check, sign the receiving host's own answer, or infer
equivalence from matching totals.

Only after independent review of the SQL differences, an operator may use
a separate, verified reference restore of the *same sealed archive*. It must
be a fresh isolated PG16 cluster with no network, other jobs or live sockets.
Do not use received code, production secrets, the proposed target or a shared
host DB. Use the same checkpoint and pinned engine/toolchain. Protect all
files below outside the bundle. Commands run at two separate operator
consoles with previously verified local Unix socket environments:

```bash
# Independent disposable restore, after review of its release and archive.
(umask 077; set -C; python3 -B scripts/host-move/database_proof.py \
  --database "$review_db" --checkpoint "$checkpoint" > "$reference")
# Original, still frozen source. Verify the reference's origin separately.
(umask 077; set -C; python3 -B scripts/host-move/database_proof.py \
  --database "$frozen_db" --checkpoint "$checkpoint" --reference "$reference" > "$new_baseline")
```

The second command produces an **unsigned proposal** only. It refuses mixed
checkpoints, different portable data, coverage, core counts or chained
substitutions. It retains the source digest and separately pins the expected
exact restored digest. The operator and signing authority must review both
proofs, the original source and archive identity, differences, and the new
baseline hash before signing a fresh request. A grant for the old hash does
not apply. Never approve unknown differences. A separate target must
reproduce both the portable and the expected exact digest; neither is
optional. There is no automatic fallback on mismatch.

## Budget and target locks

Budget for reading and sorting all tables, WAL and scratch space. A large
table can exceed the existing timeouts; stop and replan. Source scans do
not stop writes. Table locks on the dedicated private target protect existing
heaps during admission and publication. Sequences are non-transactional,
and new DDL, privileged users or a different cluster require external fencing.
Keep the isolated target quiet, reset no sequence, and retain NOLOGIN.
Publication compares the original image except for the *exact new receipt*
in the two application ledgers. Inside the same locks it also reads the
omitted receipt and validates every signed binding. Older receipts are
part of the original image and may not be removed or rewritten.

## Isolated regressions

```bash
python3 -B scripts/host-move/test_target.py -v
python3 -B scripts/host-move/test_rebind.py -v
python3 -B scripts/host-move/test_publish.py -v
python3 -B scripts/host-move/test_bootstrap.py -v
python3 -B scripts/host-move/test_handoff.py -v
```

The publication suite includes a second-generation exercise: after the first
offline admission it writes a synthetic turn, attachment and SQLite state,
stops that postmaster and uses a fresh private PG16 cluster and directory
tree for the return. It checks both ledger generations, all ten role trees,
the new row and file, sequence continuity and rejection of the old receipt.
No real reverse promotion, users, second Docker daemon, private key escrow,
billing traffic, routing, or hardware fencing is involved.
