# In-flight work at a migration boundary (OCV5-1381, M-17 / M-25)

A byte-for-byte copy of a busy database is still busy. Do **not** start
dispatchers or timers, steal a lease or reissue a tool call to find out
whether it ran. Inspect the isolated restore first. The tool does not
cancel jobs or manufacture terminal states.

## Evidence

A new rehearsal reports `rehearsal.drain` (domain `oc-v5-pg-drain/v1`).
It binds the SQL policy digest and verified database content digest to
nine **counts**, not messages, capabilities, effect IDs or credentials.
These are blockers by relation, not counts of distinct user requests.
Read `blockers` even when the database restore itself succeeded.

| Blocker | What must be accounted for on the source |
| --- | --- |
| dispatches | Open/rejecting turns, incomplete terminal evidence, unnotified execution/rejection failures, or unresolved manual decisions. |
| queueHeads / queueItems | Active slot metadata and every remaining item, including blocked, queued or unknown delivery. No implicit permission to resume a queue. |
| controls / permissions | Stop, permission delivery and pending approval. Elapsed wall time alone does not resolve a record. |
| recoveries | Any attempt other than completed or cancelled, including forwarded, paused or leased. |
| finalizers | Usage/charge finalizers outside the committed or aborted states. This is not a balance audit. |
| processes | Processes without a terminal state and corresponding final step (root task, epoch, event and state must match). |
| effects | An INTENT, UNKNOWN, unrecognized outcome or broken association between the effect, producing RUNNING step and process. A terminal parent cannot close an unknown external effect. |

A lease timeout is not a receipt. If an external service supports status
queries, use the **original** idempotency identifier and its authorized
read-only reconciliation procedure. Verify the durable business result and
settlement with the source owner. If no authoritative answer is available,
keep the operation blocked for manual resolution. Never replay the request,
clear the queue or update a journal directly as a migration shortcut.
After any change obtain a **fresh** freeze, snapshot, approval and rehearsal.

## Enforcement

- The isolated PG16 worker inspects only its restored database. Missing
  relations or unrecognized columns fail the rehearsal. Existing cached
  receipts without this policy need a new rehearsal in a fresh directory.
- Checkout and the coordinator's restore check require a well-formed,
  matching zero-blocker report. The protected local receipt is not a
  substitute for target database verification.
- On the dedicated target, both admission and restricted publication
  recompute the predicates **under the same application table locks**
  as the content check. Even a correctly signed busy baseline is refused
  (`work_not_drained`). No ledger insertion, grant or rename is authorized
  by a failure. No automatic source fallback occurs.
- Keep the private target isolated. This is a point-in-time check, not an
  external fence. It does not freeze a live gateway, isolate a machine,
  verify cron deliveries in container volumes or authorize traffic. In
  particular, `cron_wake_index` is a derived wake index, **not** the
  authoritative record of execution. Keep all external producer, scheduler,
  payment and single-writer checks in force. Rehearsal never enables cutover.

## Offline regression

On a disposable lab host with the prerequisites from [README](README.md):

```sh
python3 -B scripts/host-move/test_drain.py -v
python3 -B scripts/host-move/test_rebind.py
python3 -B scripts/host-move/test_publish.py
```

The fixtures supply their own synthetic databases. Do not point them at
an application database. See also [database proof](DATABASE.md) and
[offline publication](PUBLICATION.md).
