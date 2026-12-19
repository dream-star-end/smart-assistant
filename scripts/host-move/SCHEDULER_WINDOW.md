# Signed maintenance-window check (OCV5-1381 / M-25)

A quiet [cron ledger](CRON.md) does not imply that nothing fell due while a
gateway was inhibited. Before checkout, require a **separate**, signed
accounting for the approved interval. No replay, enqueue, notification,
external lookup or timer mutation is performed by these commands.

## Source / trusted factory

Use the trusted, matching source release with Node 20, tsx, yaml, the
gateway source and the PG16 tools. Never load a module or configuration
from an incoming bundle. Run outside the source and target data roots.
The input is an **already sealed**, immutable snapshot, not a live volume.
The plan is the exact [registry plan](HANDOFF.md) whose canonical digest
is in the context. The window uses Unix **seconds**, includes its start,
excludes its end, and is limited to 24 hours.

Record effective settings in a private JSON array in the context's exact
UID order. Collect the source and intended target profiles independently.
Each owner needs all four fields; do not guess the time zone, derive it
from the operator's clock, or set seedDefaults=false just to pass.
`catchupMinutes` is the resolved gateway setting (0–1440 here).
`seedDefaults` describes whether an absent cron.yaml creates defaults.

```json
[{"uid":2,"timeZone":"Asia/Taipei","catchupMinutes":15,"seedDefaults":false}]
```

Generate unsigned evidence. Use a **new** path and check the exit code
before reviewing or signing. A successful command may report blockers.

```bash
( set -euC; umask 077
  python3 -B scripts/host-move/cron_window.py \
    --bundle "$sealed" --publisher "$publisher_public" --context "$ctx" \
    --plan "$plan" --policy "$source_profiles" >"$window"
)
```

The helper verifies the publisher's manifest before and after reading.
Only the local matcher receives the frozen YAML and projected ledger
information over stdin. The response contains aggregate counts and
commitments, not job IDs, session identifiers, prompts or destinations.
Inspect the plan, release, checkpoint binding, settings, counts and
`accounted`. The trusted publisher signs the **exact** output, including
its final newline, off the target; the bootstrap authority remains separate.
Never copy the private key to the receiving machine.

```bash
( set -euC; umask 077
  openssl pkeyutl -sign -rawin -inkey "$publisher_key" -in "$window" >"$window_sig"
)
```

## Target and controller

Use the same three additional options for **propose**, **prepare** and
**rehearse**, together with the original context, bundle, keys and kit.

```bash
args+=(--cron-window "$window" --cron-signature "$window_sig" --cron-policy "$target_profiles")
```

Keep all three files outside the snapshot and staging directory. The
target checks the independent policy digest and publisher signature before
requesting approval. The authority signs the resulting exact request, not
a standalone "all clear". The portable kit needs no Node or YAML parser.
The controller and volume verifier recheck the publisher's certificate,
manifest, ledger, kit and plan bindings against the approved request.
A receipt without this check remains usable for **inspection only**. Rebuild
the kit and issue a new request before attempting checkout. Historical
evidence is not retroactively upgraded.

## Interpretation

- `rehearsal.cron` is still the durable ledger check. Its
  `windowVerified:false` never changes. The separate
  `rehearsal.cronWindow.accounted` addresses this window **only**.
- Calendar matches use the actual gateway matcher at the owner's local
  time. Include partial boundary minutes, a preceding catch-up owned by
  the first omitted tick, and outstanding catch-up candidates at resume.
  The next minute is not charged to this interval if it starts exactly
  at the exclusive end. Multiple missed minutes are never collapsed into
  the last one. No extra triggers are generated for retries; pending
  retries or active records already veto the durable check.
- Require a matching per-owner delivery ID, schedule, terminal delivered
  record and last-run watermark. A watermark alone cannot certify
  execution. Missing delivery, confirmation, terminal failure, stale or
  mismatched evidence, or an outstanding resume candidate blocks checkout.
  An absent definition file with auto-seeding or residual ledger state
  requires review. Invalid or ambiguous input, alias expansion, different
  effective profiles and offset changes within the coverage range fail
  closed. The evaluator bounds owner count, input size and work.
- This is deliberately conservative. If an enabled schedule would fire
  during a proposed outage, choose another interval or obtain an explicit
  source-side resolution and a **new** sealed checkpoint and approval.
  The evidence never authorizes dropping an occurrence or retrying a tool.
  It cannot prove live fencing, the effective settings after restart,
  external side effects, or actual service readiness. Keep the external
  scheduler inhibit and independent singleton verification in force.
