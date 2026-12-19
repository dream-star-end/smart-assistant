"""PG-side drain proof. Never executes, retries or resolves a request.

This file is mounted alone in the isolated PG16 rehearsal. Keep the predicates
identical for that snapshot and both locked transactions on the private target.
"""
import hashlib
import json
import re

DOMAIN = "oc-v5-pg-drain/v1"
# Explicit allowlists: no implicit success on a new state, NULL, timeout,
# stale lease or a terminal parent whose effect is still uncertain.
RULES = {
    "dispatches": """public.turn_dispatches WHERE (
      (status='terminal' AND terminal_at IS NOT NULL AND (
        outcome IN ('completed','interrupted','crashed')
        OR (outcome IN ('executed_error','not_accepted') AND client_notified IS TRUE)))
      OR (status='manual_reconcile' AND resolved_at IS NOT NULL
          AND nullif(btrim(resolution),'') IS NOT NULL)) IS NOT TRUE""",
    "queueHeads": """public.prompt_queue_heads WHERE active_turn_id IS NOT NULL
       OR active_item_id IS NOT NULL OR active_started_at IS NOT NULL
       OR active_trace_id IS NOT NULL OR steer_delivery IS NOT NULL""",
    # Even a queued/blocked request requires a separate resumption decision.
    "queueItems": "public.prompt_queue_items",
    "controls": """public.turn_control_requests
       WHERE (status IN ('applied','terminal','cancelled')) IS NOT TRUE""",
    "permissions": """public.turn_permission_requests
       WHERE (status IN ('responded','expired','cancelled')) IS NOT TRUE""",
    "recoveries": """public.turn_recovery_jobs
       WHERE (status IN ('completed','cancelled')) IS NOT TRUE""",
    "finalizers": """public.request_finalize_journal
       WHERE (state IN ('committed','aborted')) IS NOT TRUE""",
    "processes": """public.ocp_agent_processes p
       LEFT JOIN public.ocp_step_journal s
         ON (s.process_id,s.step_seq)=(p.process_id,p.step_seq)
       WHERE (p.state IN ('COMPLETED','FAILED','CANCELLED')
         AND (p.root_task_id,p.lease_epoch,p.event_seq,p.state)=
             (s.root_task_id,s.lease_epoch,s.event_seq,s.state)) IS NOT TRUE""",
    "effects": """public.ocp_effect_intents e
       LEFT JOIN public.ocp_step_journal s
         ON (s.process_id,s.step_seq)=(e.process_id,e.step_seq)
       LEFT JOIN public.ocp_agent_processes p ON p.process_id=e.process_id
       WHERE (e.status IN ('COMMITTED','FAILED') AND s.state='RUNNING'
         AND e.root_task_id=s.root_task_id AND e.root_task_id=p.root_task_id
         AND e.lease_epoch=s.lease_epoch AND e.lease_epoch<=p.lease_epoch
         AND e.step_seq<=p.step_seq) IS NOT TRUE""",
}

SQL = "SELECT json_build_object(" + ",\n".join(
    f"'{key}', (SELECT count(*) FROM {clause})" for key, clause in RULES.items()) + ")"
POLICY = hashlib.sha256(SQL.encode()).hexdigest()
# Run only after all restored application tables have been locked. Never
# trust a claimed zero, not even when the whole DB matches a signed baseline.
FENCE = f"""
DO $drain$
BEGIN
 IF EXISTS (SELECT FROM json_each_text(({SQL})) WHERE value::bigint <> 0)
 THEN RAISE EXCEPTION 'work_not_drained'; END IF;
END $drain$;
"""


def report(content, counts):
    if not (isinstance(content, str) and re.fullmatch("[0-9a-f]{64}", content)
            and isinstance(counts, dict) and counts.keys() == RULES.keys()
            and all(type(v) is int and 0 <= v < 2**63 for v in counts.values())):
        raise ValueError("invalid drain proof")
    return {"domain": DOMAIN, "policySha256": POLICY, "contentSha256": content,
            "blockers": counts, "clear": not any(counts.values())}


def collect(query, content):
    row, = query(SQL)
    return report(content, json.loads(row))


def validate(evidence, *, require_clear=False):
    from snapshot import Refused
    try:
        actual = evidence["drain"]
        expected = report(evidence["contentSha256"], actual["blockers"])
        if actual != expected or actual["clear"] is not expected["clear"]:
            raise ValueError
    except (KeyError, ValueError, TypeError):
        raise Refused("missing or invalid PG drain proof; rehearse again") from None
    if require_clear and not expected["clear"]:
        raise Refused("work_not_drained: reconcile on the source, never replay on the target")
