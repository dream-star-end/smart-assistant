# Cursor API settlements at a migration boundary

A database dump does not contain the master's pending Cursor API-key outbox.
A record can be written **before** a model call or remain on disk **after**
the ledger transaction commits. Reading only one side could lose a charge or
repeat an external request. This check never calls a provider, submits a
charge, changes a balance, starts the outbox scanner or removes a file.

## Required source evidence

Identify the deployed instance and the configured outbox with the operator
before freezing. On the personal host its default StateDirectory entry is
`/var/lib/openclaude-v5-selfhost/cursor-external-api-outbox/`. This path is
not a commercial default. Do **not** run these scripts on a live outbox.

1. Stop new requests. Drain or account for existing model calls in the original
   system. Keep the single-writer, maintenance and external side-effect fences
   active. Stop the recovery scanner and all file/PG writers before freezing.
2. Preserve the **entire** actual cold directory, including when empty, at
   `host/cursor-external-api-outbox/` in the same encrypted view as the
   frozen database. Check the file inventory independently at the source.
   The code cannot prove that an operator supplied the correct real directory.
3. Only for an independently verified **disabled** commercial-drill profile:
   include `handoff/cursor-external-api-disabled.json` with exactly
   `{"domain":"oc-v5-cursor-outbox/v1","edition":"commercial","checkpoint":"<exact checkpoint>","enabled":false}`.
   No directory may coexist. Never infer “disabled” from an absent path,
   an empty result or an access error. Actual commercial deployment is not
   supported by the writer register.
4. Pack/verify and approve a fresh target request. A new transfer binds the
   disposition, edition, checkpoint, count, names and byte digests. Legacy
   archives remain verifiable but cannot claim a missing outbox approval.
   Reject unknown files including in-progress temp files, links, invalid
   names, duplicate JSON fields, mixed IDs or unsupported schema. Review and
   re-plan beyond 64 KiB per entry, 4096 files or 16 MiB total. Never truncate.

## What the isolated rehearsal checks

The isolated PG16 restore receives a read-only projection, not the source
filesystem. A read-only query compares each billingId with usage_records
and credit_ledger. Match the user, model account, API key, session, turn,
delegation, cost/status, usage counters and frozen price snapshot; for debit
evidence also check amount, member, organization, bucket uniqueness and
primary ledger linkage. Do not recompute charges from today's prices.
Turn waivers, partial debits, later adjustments and conflicting records
may need manual review, not automatic repairs.

The output is in `rehearsal.outbox`. Keep it private. In addition to counts
and a digest, `ordered` contains one character per frozen filename, sorted
by lowercase ASCII billing ID. Only compare it to the exact approved inventory.
No raw billing IDs, prompts or credentials are included in this report.

| Code | Count | Interpretation |
| --- | --- | --- |
| i | intent | Initial intent only, no matching usage found. External outcome unknown. |
| r | ready | Sealed settlement plan, no usage found. Absence is not proof of failure. |
| m | matched | Exact usage and applicable ledger evidence; file still present. Do not debit again. |
| c | conflict | Ambiguous ID, contradictory phase, ownership, amount, snapshot or ledger evidence. |

**All non-empty inventories inhibit checkout**, even if all commits match.
A successful PG restore is diagnostic only. Materialization, admission and
controller verification require a signed, empty or explicitly disabled
inventory and matching readback. The source operator must separately prove
the original outcomes, reconcile through the original idempotent service
under the authorized writer, then freeze again and obtain new approvals.
Never replay an unknown model call, delete pending records or switch writers
to bypass this check. This is not a payment webhook, Redis hold, scheduler
or full tenant-account reconciliation.

## Regression

Run `python3 -B scripts/host-move/test_outbox.py -v` from the matching build
checkout with Node/tsx and the normal isolated PG16 rehearsal dependencies.
The test uses the actual TypeScript file writer against a new temporary
directory, synthetic requests and an isolated database. No live credentials
or recovery jobs are needed.
