# Sourced only inside the disposable OCV5-1022 PG fixture; never use an operator DB.
[[ "$PG_DB" == oc_test_ocv5_1022_* && "$PG_DB" == "$ZOMBIE_DB" ]] || exit 90
source "$ROOT/scripts/lib/v5-selfhost-flip-capacity.sh"
# Capacity always supplies the production DB name. Pin transport to the
# disposable fixture for both the worker and cutover callers.
psql_as_postgres() {
  [[ "$1" == -d && "$ZOMBIE_DB" == oc_test_ocv5_1022_* ]] || return 1
  shift 2
  PGHOST=127.0.0.1 PGPORT=55432 PGUSER=test PGPASSWORD=test PGOPTIONS='-c default_transaction_read_only=on' \
    psql -X -v ON_ERROR_STOP=1 -d "$ZOMBIE_DB" "$@"
}
z_sql "
DELETE FROM remote_agent_bindings;
DELETE FROM request_finalize_journal;
DELETE FROM turn_dispatches;
ALTER TABLE turn_dispatches ADD COLUMN attempt_no int, ADD COLUMN billing_request_id text,
 ADD COLUMN turn_key text, ADD COLUMN client_message_id text, ADD COLUMN conflict_reason text,
 ADD COLUMN producer_fenced_at timestamptz, ADD COLUMN lease_until timestamptz,
 ADD COLUMN outcome text, ADD COLUMN resolution text, ADD COLUMN resolved_at timestamptz;
ALTER TABLE agent_containers ADD COLUMN updated_at timestamptz;
UPDATE agent_containers SET docker_id=NULL, container_internal_id=repeat('a',64), updated_at=NOW()-interval '1 hour' WHERE id=7400;
ALTER TABLE request_finalize_journal ADD COLUMN user_id bigint, ADD COLUMN container_id bigint, ADD COLUMN attempt_no int,
 ADD COLUMN ledger_id bigint, ADD COLUMN usage_id bigint, ADD COLUMN final_credits bigint;
CREATE TABLE turn_recovery_jobs (dispatch_id uuid, status text);
CREATE TABLE client_session_turn_tapes (dispatch_id uuid,attempt_no int,user_id text,session_id text,turn_key text,client_message_id text,
 tape_id text,status text,finalized_at bigint,materialization_status text,settlement_verified_at timestamptz,waive_reason text,
 settlement_hash text,billing_anchor_id text,engine_billings jsonb);
CREATE TABLE turn_tape_settlement_jobs (user_id text,session_id text,tape_id text,dispatch_id uuid,kind text,request_id text,
 created_at timestamptz,status text,last_error text,lease_owner text,lease_until timestamptz,settlement_hash text,billing_anchor_id text,payload jsonb);
INSERT INTO turn_dispatches VALUES ('10220009-1111-4111-8111-111111111111',3,'s','manual_reconcile',NOW(),7400,'docker',
 1,'req','tk','msg','late_tape_after_fence',NOW(),NULL,'interrupted',NULL,NULL);
INSERT INTO request_finalize_journal SELECT 'req','inflight',
 jsonb_build_object('source','codex_bridge','durableBillingRecovery','lossless_turn_tape_v2','authorityKind','bridge_signed',
 'billingRequestId','req','dispatchId',dispatch_id,'turnKey','tk','attemptNo',1),dispatch_id,3,7400,1,NULL,NULL,NULL FROM turn_dispatches;
INSERT INTO client_session_turn_tapes SELECT dispatch_id,1,'c:3','s','tk','msg','t','crashed',1,'complete',NOW(),NULL,
 repeat('c',64),'anchor',jsonb_build_array(jsonb_build_object('requestId','req','turnKey','tk')) FROM turn_dispatches;
INSERT INTO turn_tape_settlement_jobs SELECT user_id,session_id,tape_id,dispatch_id,'billing','req',NOW(),'held',
 'late_tape_after_fence',NULL,NULL,settlement_hash,billing_anchor_id,jsonb_build_object('engineBillings',engine_billings)
 FROM client_session_turn_tapes;
" || exit 91

# Docker transport is isolated. A present *stopped* container is not a removal proof.
timeout() {
  [[ "$*" == '5 docker --host unix:///var/run/docker.sock container ls --all --no-trunc --format {{.ID}}' ]] || return 2
  case "$inventory" in
    absent) printf '%064d\n' 0 ;;
    present) printf 'a%.0s' {1..64}; echo ;;
    damaged) echo 'partial' ;;
    *) return 1 ;;
  esac
}
check_handoff() {
  local rc=0
  selfhost_capacity_journal || rc=$?
  [[ "$rc" == "$1" ]] || { echo "handoff: got $rc wanted $1 ($inventory)" >&2; exit 92; }
}
inventory=absent
check_handoff 0
selfhost_eval_pg_blocking_once && [[ "$SELFHOST_PG_BLOCKING_STRICT" == 0 ]] || exit 93
for inventory in present damaged unavailable; do check_handoff 79; done
inventory=absent
# Each broken proof must independently restore the strict block.
while IFS='|' read -r table changed original; do
  z_sql "UPDATE $table SET $changed" || exit 94
  check_handoff 81
  z_sql "UPDATE $table SET $original" || exit 95
done <<'PROOFS'
request_finalize_journal|state='finalizing'|state='inflight'
request_finalize_journal|usage_id=1|usage_id=NULL
request_finalize_journal|ctx=jsonb_set(ctx,'{settlementClaimId}','true')|ctx=ctx-'settlementClaimId'
request_finalize_journal|attempt_no=2|attempt_no=1
turn_dispatches|producer_fenced_at=NULL|producer_fenced_at=terminal_at
turn_dispatches|conflict_reason='other'|conflict_reason='late_tape_after_fence'
turn_dispatches|lease_until=NOW()|lease_until=NULL
turn_dispatches|outcome='completed'|outcome='interrupted'
turn_tape_settlement_jobs|status='leased'|status='held'
turn_tape_settlement_jobs|settlement_hash=repeat('b',64)|settlement_hash=repeat('c',64)
turn_tape_settlement_jobs|user_id='c:5'|user_id='c:3'
client_session_turn_tapes|materialization_status='pending'|materialization_status='complete'
client_session_turn_tapes|settlement_verified_at=NULL|settlement_verified_at=NOW()
agent_containers|updated_at=NOW()|updated_at=NOW()-interval '1 hour'
PROOFS
z_sql "INSERT INTO turn_recovery_jobs SELECT dispatch_id,'running' FROM turn_dispatches" || exit 96
check_handoff 81
z_sql "UPDATE turn_recovery_jobs SET status='completed'" || exit 97
check_handoff 0
[[ "$(z_sql "SELECT j.state,b.status,d.status FROM request_finalize_journal j JOIN turn_dispatches d USING(dispatch_id) JOIN turn_tape_settlement_jobs b USING(dispatch_id)" | tr -d ' ')" == *'inflight|held|manual_reconcile'* ]] || exit 98
