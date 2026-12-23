# shellcheck shell=bash
# Sourced inside the private selfhost-flip-capacity harness only.
states[remote-relay@B.service]=inactive
free_kb=8388608
# OCV5-1570: only replace the read transports. The production planner
# and E1 must both distinguish a busy leader from missing evidence.
selfhost_master_dual_slot_active() { return 0; }
selfhost_frontdoor_read_slot() { printf '%s' "${FRONT_SLOT-A}"; }
selfhost_deploy_state_read() { printf '%s' "${DEPLOY_ROW-A|A|A|stable|7|rel-test|9|}"; }
selfhost_priv_control_call() {
  [[ "$*" == 'A GET /internal/v5/cutover-readiness' ]] || { echo mutation >>"$t/bad"; return 1; }
  printf '%s\n{"ok":true,"slot":"%s","role":"%s","vipOwner":true,"fencing":false,"nonSurvivableInFlight":%s}\n' \
    "${MASTER_CODE-200}" "${MASTER_SLOT-A}" "${MASTER_ROLE-leader}" "${MASTER_BUSY-0}"
}
(
  lease_sql ".backup '$t/inflight-plan.db'"
  LEASE_DB="$t/inflight-plan.db"
  MASTER_BUSY=1
  expect 83 selfhost_capacity_master_requests
  FRONT_SLOT='' expect 79 selfhost_capacity_master_requests
  DEPLOY_ROW='B|B|B|stable|4|x|6|' expect 79 selfhost_capacity_master_requests
  DEPLOY_ROW='A|A|B|stable|4|x|6|' expect 79 selfhost_capacity_master_requests
  MASTER_CODE=503 expect 79 selfhost_capacity_master_requests
  MASTER_ROLE=standby expect 79 selfhost_capacity_master_requests
  MASTER_SLOT=B expect 79 selfhost_capacity_master_requests
  for bad in -1 1.25 null '"0"' '0}{}' invalid; do
    MASTER_BUSY="$bad" expect 79 selfhost_capacity_master_requests
  done
  # The receipt is a negative scheduling hint only. A cold train can
  # build in parallel; the stub records rather than starts an executor.
  prewarm_quiesce() { echo next >>"$t/master-ready"; return 1; }
  dispatch_train
  [[ "$(wc -l <"$t/master-ready")" == 1 ]]
  touch "$OC_V5_SELFHOST_PREPARED_ROOT/$sha.json"
  dispatch_train
  dispatch_train
  flock -xn "$LEASE_DEPLOY_LOCK" true
  [[ "$(wc -l <"$t/master-ready")" == 1 && ! -e "$t/bad" ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE detail='master-inflight' AND event='capacity-held';")" == 1 ]]
  [[ "$(lease_sql "SELECT phase FROM release_notice_v1 ORDER BY revision DESC LIMIT 1;")" == blocked:draining ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  [[ "$(lease_sql 'SELECT count(*) FROM train;')" == 0 ]]
  MASTER_BUSY=0 dispatch_train
  [[ "$(wc -l <"$t/master-ready")" == 2 ]]
  rm "$OC_V5_SELFHOST_PREPARED_ROOT/$sha.json"
  echo '1570: sealed retry yields to in-flight master requests without blocking a cold build'
)

init_cutover_fixture
(
  lease_sql ".backup '$t/inflight-cutover.db'"
  LEASE_DB="$t/inflight-cutover.db"
  states[remote-relay@B.service]=inactive
  MASTER_BUSY=2
  CUTOVER_ROLLBACK=1 expect 0 selfhost_require_flip_capacity "$sha"
  SELFHOST_SPLIT_PREPARED=0 expect 0 selfhost_require_flip_capacity "$sha"
  LEASE_TRAIN_ACTIVE=0 expect 0 selfhost_require_flip_capacity "$sha"
  CUTOVER_MUTATED=1 expect 79 selfhost_require_flip_capacity "$sha"
  LEASE_CAPACITY_OWNER=worker:98 expect 86 cmd_cutover
  MASTER_ROLE=standby expect 79 cmd_cutover
  [[ "$(train_field "$LEASE_TRAIN_ID" status)" == building ]]
  expect 75 cmd_cutover
  lease_train_on_exit 75
  [[ ! -e "$t/bad" && "$LEASE_TRAIN_ACTIVE" == 0 ]]
  [[ "$(train_field "$LEASE_TRAIN_ID" reason)" == 'deferred: master requests in flight' ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-capacity-deferred';")" == 1 ]]
  [[ "$(lease_sql "SELECT count(*) FROM event WHERE event='train-failed';")" == 0 ]]
  [[ "$(lease_sql "SELECT status FROM lease WHERE id='ride';")" == registered ]]
  [[ "$(lease_sql 'SELECT count(*) FROM outbox;')" == 0 ]]
  echo '1570: late master request retained the ride before any live setup'
)
