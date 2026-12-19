# Offline cron delivery reconciliation (OCV5-1381, M-25)

The PG wake index is a derived aid for waking containers, not a dispatch
ledger. For **every** installed owner in the signed snapshot, inspect
`volumes/<uid>/data/cron/` without consulting the live home. Keep the whole
volume, including cron.yaml, history, retry data, delivery destinations, output
files and tapes. Do not start the restored gateway or a timer for this check.

## Evidence and enforcement

The target recomputes the inventory on proposal, authorization, the staging
copy, receipt reuse and volume checkout. The signed request and the rehearsal
must agree on the manifest-bound report. The independent restore verifier
requires the same report. Old requests without it require a fresh proposal.
For each owner separately, v1 occurrence IDs must be the gateway's stable
hash of job ID, NUL and the original due minute. An identical ID in a
different owner's volume does not settle this owner's work.

The report contains counts and a digest, not job text, destination, session,
delivery ID, output, credentials or tool events. Counts may overlap.

- `active`: any active record, including a deferred job, ambiguous submit,
  pending delivery or partial rename. `both` is the subset with a same-owner
  settled record as well. Never replay it based on a lease timeout.
- `needsConfirmation`, `notices`: unresolved decisions and undelivered
  confirmation notices. A notice is **not** evidence of a successful effect.
- `watermarkBehind`: a settled receipt has no corresponding job watermark
  in last-run.json, or the watermark predates its due minute.
- `retryExecution`, `retryDelivery`: all retry entries. A stale retry with
  an existing receipt is included in `settledRetries`; do not redeliver it.
  The authoritative gateway on the source, not this inspector, owns repair.
- `orphanTapes`: a tape lacks both active and settled records. A settled
  occurrence may legitimately lack its old tape after GC. Tape **contents**
  stay covered by the signed tree; this inspector never parses tool output.
- Unreadable or ambiguous evidence (including duplicate JSON keys, unsupported
  identities, an old aggregate index or unexpected entries in the inspected
  record directories) refuses the proposal. Bounds are 4 MiB per ledger
  document, 64 MiB total document bytes and 65,536 artifacts. An incomplete
  scan cannot report success.

An unresolved but readable ledger can be rehearsed, never used for checkout.
Use the original delivery ID at the authorized source to look up the external
receipt; do not guess an outcome, reset a watermark or rerun a tool. If
the result cannot be established, retain it for explicit adjudication.
Any repair requires a new freeze, capture, signature and rehearsal.

## Limits

`durableClear` refers only to the persisted records above. It **never**
proves a live scheduler stopped, every cron definition was captured, or
that all jobs which fell due during downtime were decided. In particular
an absent cron directory may be normal for an unused installation.
`windowVerified` remains false: this module does not parse schedules,
enumerate missed minutes, open a network connection, send a notice, edit
the source, acknowledge an external tool or grant startup authority.
See the separate [signed window check](SCHEDULER_WINDOW.md) required for
checkout. Independent scheduler fencing is still mandatory before resuming.

Tests: `python3 -B scripts/host-move/test_cron.py -v` uses the real TypeScript
writer with a fresh synthetic home. The target suite exercises an independent
signed restore, cached-result tampering and a refused volume checkout.
