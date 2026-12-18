# shellcheck shell=bash
# A fenced producer is not a settlement worker. Identify only a fully durable
# manual handoff; never change its dispatch, journal or billing job. The caller
# separately confirms physical removal on the local Docker daemon.
selfhost_manual_handoff_sql() {
  cat <<'SQL'
CASE WHEN j.state='inflight' AND j.dispatch_id IS NOT NULL AND j.container_id IS NOT NULL
      AND j.ledger_id IS NULL AND j.usage_id IS NULL AND j.final_credits IS NULL
      AND j.ctx->>'source'='codex_bridge'
      AND j.ctx->>'durableBillingRecovery'='lossless_turn_tape_v2'
      AND j.ctx->>'authorityKind'='bridge_signed'
      AND j.ctx->>'billingRequestId'=j.request_id
      AND j.ctx->>'dispatchId'=j.dispatch_id::text
      AND j.ctx->>'attemptNo'=j.attempt_no::text
      AND NOT (j.ctx ?| ARRAY['settlementClaimId','remoteNativeBillingRecovery','boxInvocationRecovery'])
THEN (
  SELECT COALESCE(NULLIF(ac.docker_id,''), ac.container_internal_id)
    FROM turn_dispatches d
    JOIN public.agent_containers ac ON ac.id=d.agent_container_id AND ac.user_id=d.user_id
    JOIN public.client_session_turn_tapes t
      ON t.dispatch_id=d.dispatch_id AND t.attempt_no=d.attempt_no
     AND t.user_id='c:'||d.user_id::text AND t.session_id=d.session_id
     AND t.turn_key=d.turn_key AND t.client_message_id=d.client_message_id
    JOIN public.turn_tape_settlement_jobs b
      ON b.user_id=t.user_id AND b.session_id=t.session_id AND b.tape_id=t.tape_id
     AND b.dispatch_id=d.dispatch_id AND b.kind='billing' AND b.request_id=j.request_id
   WHERE d.dispatch_id=j.dispatch_id AND d.user_id=j.user_id AND d.attempt_no=j.attempt_no
     AND d.billing_request_id=j.request_id AND d.turn_key=j.ctx->>'turnKey'
     AND d.status='manual_reconcile' AND d.conflict_reason='late_tape_after_fence'
     AND d.outcome='interrupted' AND d.resolved_at IS NULL AND d.resolution IS NULL
     AND d.producer_fenced_at <= d.terminal_at AND d.terminal_at <= b.created_at
     AND d.lease_until IS NULL AND d.runtime_kind='docker'
     AND ac.id=j.container_id AND ac.state='vanished' AND ac.runtime_kind='docker'
     AND ac.runtime_channel='v5' AND ac.host_id IS NULL
     AND (ac.host_uuid IS NULL OR EXISTS (SELECT 1 FROM public.compute_hosts ch WHERE ch.id=ac.host_uuid AND ch.name='self'))
     AND ac.updated_at <= NOW()-INTERVAL '10 minutes'
     AND COALESCE(NULLIF(ac.docker_id,''), ac.container_internal_id) ~ '^[0-9a-f]{64}$'
     AND (NULLIF(ac.docker_id,'') IS NULL OR NULLIF(ac.container_internal_id,'') IS NULL OR ac.docker_id=ac.container_internal_id)
     AND t.status IN ('crashed','interrupted') AND t.finalized_at IS NOT NULL
     AND t.materialization_status='complete' AND t.settlement_verified_at IS NOT NULL
     AND t.waive_reason IS NULL AND t.settlement_hash ~ '^[a-f0-9]{64}$'
     AND b.status='held' AND b.last_error='late_tape_after_fence'
     AND b.lease_owner IS NULL AND b.lease_until IS NULL
     AND b.settlement_hash=t.settlement_hash AND b.billing_anchor_id=t.billing_anchor_id
     AND b.payload->'engineBillings'=t.engine_billings
     AND jsonb_array_length(t.engine_billings)=1
     AND t.engine_billings#>>'{0,requestId}'=j.request_id
     AND t.engine_billings#>>'{0,turnKey}'=d.turn_key
     AND NOT EXISTS (SELECT 1 FROM public.turn_tape_settlement_jobs sibling
       WHERE sibling.user_id=t.user_id AND sibling.session_id=t.session_id
         AND sibling.tape_id=t.tape_id AND sibling.kind<>'billing')
     AND NOT EXISTS (SELECT 1 FROM public.turn_recovery_jobs r
       WHERE r.dispatch_id=d.dispatch_id AND r.status IS DISTINCT FROM 'completed')
     AND NOT EXISTS (SELECT 1 FROM open_dispatches x
       WHERE x.user_id=d.user_id AND x.agent_container_id=ac.id)
) END
SQL
}

# A successful full inventory (not a failed inspect) is the negative proof.
# Use the local socket even if a caller has a remote Docker context selected.
selfhost_prove_handoff_containers_removed() {
  local refs="$1" ids id
  [[ "$refs" =~ ^[0-9a-f]{64}(,[0-9a-f]{64})*$ ]] || return 1
  ids="$(timeout 5 docker --host unix:///var/run/docker.sock container ls --all --no-trunc --format '{{.ID}}')" || return 1
  if [[ -n "$ids" ]]; then
    while IFS= read -r id; do
      [[ "$id" =~ ^[a-f0-9]{64}$ && ",$refs," != *",$id,"* ]] || return 1
    done <<<"$ids"
  fi
  return 0
}
