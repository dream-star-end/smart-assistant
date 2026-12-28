import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

// Each checkpoint starts a clean Bash process. No real deployment, database,
// network or service calls: only the simulated PG row, cwd and trace survive.
const stage = join(process.cwd(), 'scripts/lib/v5-commercial-bluegreen-stage.sh')
const releases = '/opt/openclaude/openclaude-v5-releases'
const previous = releases + '/rel-111111111-20261220-034500'
const target = releases + '/rel-222222222-20261220-044500'
const alien = releases + '/rel-333333333-20261220-054500'
const row = status => [target, previous, status].join('|')
const program = String.raw`
set -euo pipefail
source "$STAGE"
source "$(dirname "$STAGE")/deploy-v5/12-p3-cohort-lanes.sh"
for fn in strict_egress_precommit strict_egress_commit strict_egress_restore; do
  declare -F "$fn" >/dev/null || { echo "missing $fn" >&2; exit 127; }
done
DRY=0; RESTART_EGRESS=1; REQUIRE_DUAL_SLOT=1; WITH_DIST=1
MODE=recover; KL_HOST=isolated.invalid; MUTATION_LEASE_ACTIVE=1; MUTATION_LEASE_BYPASSED=0
DS_operation_id=p3-deploy-bg-rt-joint-test; DS_generation=81; DS_transition_step=6
DS_phase=finalizing; DS_active_slot=A; DS_candidate_slot=B
DS_active_release="$PREV"; DS_previous_active_release=""; DS_candidate_release="$NEXT"
DS_desired_leader_slot=B; DS_desired_control_slot=B
KEEP_OLD_STANDBY_SEC=900
if [[ "$ACTION" == fresh ]]; then DS_transition_step=5; fi
if [[ "$ACTION" == resume-abort ]]; then
  DS_phase=aborting; DS_transition_step=3; DS_desired_leader_slot=A; DS_desired_control_slot=A
fi
ACTIVE_SLOT=A; ACTIVE_PORT=18790; ACTIVE_SRC=/opt/openclaude/openclaude-v5; ACTIVE_UNIT=openclaude-v5.service
CAPTURED_EGRESS_PREDECESSOR="$PREV"
if [[ "$ACTION" == commit ]]; then
  DS_phase=stable; DS_transition_step=0; DS_active_slot=B; DS_candidate_slot=""
  DS_active_release="$NEXT"; DS_previous_active_release="$PREV"; DS_candidate_release=""
  ACTIVE_SLOT=B; ACTIVE_PORT=18795; ACTIVE_SRC=/opt/openclaude/openclaude-v5-b; ACTIVE_UNIT=openclaude-v5-b.service
elif [[ "$ACTION" == abort ]]; then
  DS_phase=aborting; DS_transition_step=0
fi

event() { printf '%s\n' "$1" >> trace; }
deny() { event "forbidden:$1"; exit 99; }
if [[ "$FLOW" == 1 ]]; then
  source "$(dirname "$STAGE")/v5-commercial-flow-rollout.sh"
  DS_operation_id=p3-deploy-bg-rt-joint-flow-test
  _studio_flow_batch() { echo legacy; }
  OP=$DS_operation_id
  KL_HOST=kl-mirror
  REPO_ROOT=$PWD
  MUTATION_LANE_INFLIGHT_ACTIVE=1
  git() { [[ "$*" == "-C $PWD rev-parse HEAD" ]] || deny git; printf '%040d\n' 2; }
  _v5_image_verify_source() {
    if [[ "$1" == "$NEXT" ]]; then [[ "$2" == "$(printf '%040d' 2)" ]] || deny wrong-source
    else [[ "$1" == "$PREV" && "$2" == ffb18a719efbfa92304d9efeb4e0210ab286eb65 ]] || deny wrong-old; fi
  }
  commercial_assert_no_active_flow_jobs() { event "idle-$1"; [[ "$FAULT:$1" != 'busy:B' ]]; }
  _studio_flow_worker() {
    case "$1:$2" in
      refresh:B)
        [[ "$3" == "$NEXT" && "$(cat actual)" == "$NEXT" && "$DS_transition_step" == 6 ]] || deny early-refresh
        event refresh
        [[ "$FAULT" != lost-flow-lease ]] || return 86
        [[ "$FAULT" != bad-hello ]] ;;
      rollback:A)
        [[ "$3" == "$PREV" && "$(cat actual)" == "$PREV" && "$DS_transition_step" == 3 ]] || deny early-rollback
        event old-bridge
        [[ "$FAULT" != bad-restore ]] ;;
      *) deny wrong-bridge ;;
    esac
  }
fi
for fn in rollback rollback_runtime_tuple ssh sshk systemctl curl psql scp ds_cas_or_die; do
  eval "$fn() { deny $fn; }"
done
ds_lit() { printf '%s' "$1"; }
ds_exec() {
  local query compact
  query="$(cat)"
  compact="$(tr -d '[:space:]' <<< "$query")"
  [[ "$compact" == *release_egress_transitions* ]] || deny unrelated-sql
  [[ "$compact" == *"generation=81"* ]] || { event bad-generation; return 1; }
  if [[ "$compact" == *UPDATErelease_egress_transitions* ]]; then
    if [[ "$compact" == *"SETstatus='rolled_back'"* ]]; then
      [[ "$DS_phase" == aborting && "$DS_transition_step" == 3 &&
        "$compact" == *"operation_id='$DS_operation_id'"* && "$compact" == *"candidate_release='$NEXT'"* &&
        "$compact" == *"predecessor_release='$PREV'"* && "$compact" == *"status='ready'"* ]] || deny unsafe-abort
      event receipt
      if [[ "$FAULT" == abort-cas ]]; then echo 0; return 0; fi
      if [[ "$(cat ledger)" == "$NEXT|$PREV|ready" ]]; then
        printf '%s|%s|rolled_back\n' "$NEXT" "$PREV" >ledger
      else
        [[ "$(cat ledger)" == "$NEXT|$PREV|rolled_back" ]] || deny abort-state
      fi
      echo 1; return 0
    fi
    [[ "$compact" == *"release_id='$NEXT'"* && "$compact" == *"SETstatus='active'"* &&
       "$compact" == *"WHERE"*"status='ready'"* ]] || deny unsafe-cas
    [[ "$DS_phase" == stable ]] || deny premature-cas
    event cas
    if [[ "$FAULT" == cas-miss || "$(cat ledger)" != "$NEXT|$PREV|ready" ]]; then echo 0; return 0; fi
    printf '%s|%s|active\n' "$NEXT" "$PREV" > ledger
    echo 1
    return 0
  fi
  [[ "$compact" == SELECT* ]] || deny unexpected-sql
  event read
  [[ "$FAULT" != db ]] || return 1
  cat ledger
}
assert_mutation_lease_alive() { event lease; [[ "$FAULT" != lease ]]; }
require_mutation_lease_for_compensation() { assert_mutation_lease_alive "$@"; }
mark_deploy_recovery_required() { event recovery; }
current_egress_release() { cat actual; }
strict_egress_transport() { [[ "$FAULT" != ambiguous && "$(cat actual)" == "$1" ]]; }
egress_running_cwd() { cat actual; }
slot_port() { case "$1" in A) echo 18790;; B) echo 18795;; *) return 1;; esac; }
slot_unit() { case "$1" in A) echo openclaude-v5.service;; B) echo openclaude-v5-b.service;; *) return 1;; esac; }
slot_src() { case "$1" in A) echo /opt/openclaude/openclaude-v5;; B) echo /opt/openclaude/openclaude-v5-b;; *) return 1;; esac; }
assert_release_marker() { [[ "$1" == "$NEXT" || "$1" == "$PREV" ]]; }
verify_slot_running_release() { [[ ( "$1" == B && "$2" == "$NEXT" ) || ( "$1" == A && "$2" == "$PREV" ) ]]; }
wait_for_egress_release_ready() { [[ "$(cat actual)" == "$1" ]]; }
activate_egress_release() {
  [[ "$(cat actual)" == "$2" ]] || deny blind-switch
  if [[ "$1" == "$NEXT" && "$2" == "$PREV" ]]; then
    event flip
  elif [[ "$1" == "$PREV" && "$2" == "$NEXT" ]]; then
    event restore
  else
    deny unexpected-release
  fi
  [[ "$FAULT" != switch ]] || return 1
  [[ "$FAULT" == false-ack ]] || printf '%s\n' "$1" > actual
}
smoke() {
  if [[ "$DS_phase" == aborting && "$1" == 18790 && "$(cat actual)" == "$PREV" ]]; then
    event old-smoke; return 0
  fi
  if [[ "$1" == 18795 && "$DS_phase" == finalizing && "$(cat actual)" == "$PREV" ]]; then
    event pre-smoke; return 0
  fi
  [[ "$1" == 18795 && "$(cat actual)" == "$NEXT" ]] || deny wrong-smoke
  event smoke
  [[ "$FAULT" != smoke ]]
}
minimum_functional_core() {
  if [[ "$1" == finalize-precommit ]]; then event pre-core; return 0; fi
  [[ "$2" == "$NEXT" && "$3" == 18795 && "$(cat actual)" == "$NEXT" ]] || deny wrong-core
  event core
  [[ "$FAULT" != core ]]
}
dist_handshake_smoke() { [[ "$1" == 18795 ]] || deny wrong-dist; event dist; }
verify_public_surface() { event public; [[ "$FAULT" != public ]]; }

# Exercise real finalize/abort code; mock host I/O and DS CAS only.
ssh() {
  case "$2" in
    *"$NEXT/packages/web-react/dist/index.html"*) echo a1b2c3d4 ;;
    *127.0.0.1:18001/healthz) echo '{"ok":true}' ;;
    *"show --value -p ActiveState 'openclaude-v5-b.service'")
      if [[ "$FAULT" == not-stopped ]]; then echo active; else echo inactive; fi ;;
    *) deny ssh ;;
  esac
}
sshk() {
  case "$1" in
    "systemctl start openclaude-v5.service "*) event old-ensure ;;
    "systemctl stop openclaude-v5-b.service "*) event stop-b ;;
    "rm -f '/opt/openclaude/openclaude-v5-b.newlink.'"*) : ;;
    *) deny sshk ;;
  esac
}
slot_priv() { echo 18001; }
run() { [[ "$1" == 'sleep 4' ]] || deny run; }
ds_snapshot() { :; }
ds_assert_phase() { [[ " $* " == *" $DS_phase "* ]] || deny phase; }
ds_cas_or_die() {
  case "$DS_phase:$2" in
    finalizing:6) DS_transition_step=6; event held ;;
    finalizing:0) DS_phase=aborting; DS_transition_step=0; event aborting ;;
    aborting:2) DS_desired_leader_slot=A; DS_desired_control_slot=A; DS_transition_step=2; event old-leader ;;
    aborting:3) DS_transition_step=3; event stopped ;;
    aborting:4)
      [[ "$(cat ledger)" == "$NEXT|$PREV|rolled_back" && "$(cat actual)" == "$PREV" ]] || deny early-stable
      DS_phase=stable; DS_operation_id=""; DS_candidate_slot=""; DS_candidate_release=""; event stable-a ;;
    finalizing:7)
      [[ "$(cat actual)" == "$NEXT" ]] || deny early-switch
      DS_phase=stable; DS_active_slot=B; DS_active_release="$NEXT"; DS_candidate_slot=""; DS_candidate_release=""
      DS_transition_step=0; event stable-b ;;
    *) deny unknown-cas ;;
  esac
}
bg_current_release() { echo "$PREV"; }
remote_env_get() { echo mock; }
_read_remote_dual_slot_bundle_transition() { event bundle; echo ABSENT; }
_dual_slot_bundle_transition_file() { echo mock; }
schedule_old_slot_standby_stop() {
  [[ "$*" == "A 900 81 $PREV" ]] || deny timer
  event timer; [[ "$FAULT" != timer ]]
}
caddy_render_reload() { event "route-$DS_phase"; }
finalize_graceful_drain_or_abort() { event drain-a; }
abort_drain_candidate_before_stop() { event drain-b; }
for fn in wait_for_slot_leadership vip_control_gate egress_gate_conservation verify_pending_runtime_candidate \
    apply_dual_slot_bundle_transition_if_pending commit_dual_slot_bundle_transition_history \
    _clear_prewarm_only_state mark_gate_waivers_committed cancel_slot_standby_stop_timer \
    assert_release_required_migrations unfence_cutover_slot_if_needed assert_web_storage_rollback_transition \
    assert_lossless_turn_tape_floor assert_lossless_runtime_tuple_floor abort_fence_candidate_before_revert \
    _clear_remote_cutover_fence_state mark_gate_waivers_revoked cleanup_uncommitted_gate_waivers; do
  eval "$fn() { :; }"
done

case "$ACTION" in
  fresh|resume) finalize_run_steps B A; strict_egress_commit "$NEXT" "$GEN" ;;
  resume-abort) abort ;;
  precommit) strict_egress_precommit B "$NEXT" "$GEN" ;;
  commit) strict_egress_commit "$NEXT" "$GEN" ;;
  restore|abort) strict_egress_restore "$NEXT" "$GEN" ;;
  *) deny unknown-action ;;
esac
`

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ocv5-strict-egress-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const get = key => readFileSync(join(dir, key), 'utf8').trim()
  const put = (key, value) => writeFileSync(join(dir, key), value + '\n')
  put('actual', previous)
  put('ledger', row('ready'))
  function run(action, { fault = '', fail = false, gen = 81, flow = false } = {}) {
    put('trace', '')
    const r = spawnSync('/bin/bash', ['-c', program], {
      cwd: dir, timeout: 15000, encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: dir, RELEASES_ROOT: releases,
        NEXT: target, PREV: previous, STAGE: stage, ACTION: action, GEN: String(gen), FAULT: fault,
        FLOW: flow ? '1' : '0' },
    })
    assert.ifError(r.error)
    const trace = get('trace')
    const info = [action, fault, trace, r.stdout, r.stderr].join('\n')
    assert.equal(r.signal, null, info)
    assert.doesNotMatch(trace, /forbidden:/, info)
    assert.doesNotMatch(r.stderr, /unbound variable|command not found|No such file or directory|syntax error|missing strict_egress_/, info)
    if (fail) assert.notEqual(r.status, 0, info)
    else assert.equal(r.status, 0, info)
    return trace.split('\n').filter(Boolean)
  }
  return { run, put, get }
}

test('strict egress: crash before commit repeats live checks, never a second forward flip', t => {
  const { run, get } = fixture(t)
  const first = run('precommit')
  assert.equal(first.filter(k => k === 'flip').length, 1)
  assert.ok(first.includes('lease') && first.indexOf('lease') < first.indexOf('flip'))
  assert.equal(get('ledger'), row('ready'))
  assert.equal(get('actual'), target)
  const resumed = run('precommit')
  assert.equal(resumed.includes('flip'), false)
  for (const step of ['smoke', 'core', 'public']) {
    assert.ok(first.indexOf(step) > first.indexOf('flip'), step)
    assert.ok(resumed.includes(step), step)
  }
  assert.equal(get('ledger'), row('ready'))
  assert.equal(run('commit').filter(k => k === 'cas').length, 1)
  assert.equal(get('ledger'), row('active'))
  assert.equal(run('commit').includes('cas'), false)
  run('commit',{fault:'ambiguous',fail:true})
  assert.equal(get('actual'), target)
})

for (const fault of ['smoke', 'core', 'public']) {
  test('strict egress: ' + fault + ' failure keeps ready; explicit restore is idempotent', t => {
    const { run, get } = fixture(t)
    const trace = run('precommit', { fault, fail: true })
    assert.ok(trace.includes('flip') && trace.includes(fault))
    assert.equal(get('actual'), target)
    assert.equal(get('ledger'), row('ready'))
    assert.ok(run('restore').includes('restore'))
    assert.equal(get('actual'), previous)
    assert.equal(run('abort').includes('restore'), false)
    assert.equal(get('ledger'), row('ready'))
  })
}

test('strict egress: missing/duplicate/wrong row, lost lease or switch failure cannot publish', t => {
  const { run, get, put } = fixture(t)
  for (const malformed of ['', row('testing'), row('ready') + '\n' + row('ready'), [alien, previous, 'ready'].join('|')]) {
    put('ledger', malformed)
    run('precommit', { fail: true })
    assert.equal(get('actual'), previous)
    assert.equal(get('ledger'), malformed)
  }
  put('ledger', row('ready'))
  for (const fault of ['db', 'lease', 'switch']) {
    run('precommit', { fault, fail: true })
    assert.equal(get('actual'), previous)
    assert.equal(get('ledger'), row('ready'))
  }
  run('precommit', { gen: 82, fail: true })
  assert.equal(get('actual'), previous)
})

test('strict egress: refuse unrelated cwd, false activation ack and mismatched CAS', t => {
  const { run, get, put } = fixture(t)
  put('actual', alien)
  for (const action of ['precommit', 'restore', 'commit']) {
    run(action, { fail: true })
    assert.equal(get('actual'), alien)
    assert.equal(get('ledger'), row('ready'))
  }
  put('actual', previous)
  run('precommit', { fault: 'false-ack', fail: true })
  assert.equal(get('actual'), previous)
  run('precommit')
  run('commit', { fault: 'cas-miss', fail: true })
  assert.equal(get('ledger'), row('ready'))
  run('restore', { fault: 'false-ack', fail: true })
  assert.equal(get('actual'), target)
  assert.ok(run('abort').includes('restore'))
  assert.equal(get('actual'), previous)
})

function ordered(trace, ...keys) {
  let last = -1
  for (const key of keys) {
    const next = trace.indexOf(key, last + 1)
    assert.ok(next > last, key + ': ' + trace.join(','))
    last = next
  }
}

test('joint finalize: real step 5 through stable validates before arming standby', t => {
  const { run, get } = fixture(t)
  const trace = run('fresh')
  ordered(trace, 'drain-a', 'held', 'flip', 'public', 'timer', 'stable-b', 'cas')
  assert.equal(get('ledger'), row('active'))
})

test('Flow joint handoff: old master stays available until the new worker has proved its registration', t => {
  const { run, get } = fixture(t)
  ordered(run('fresh', {flow:true}), 'drain-a', 'held', 'flip', 'public', 'idle-B',
    'refresh', 'timer', 'stable-b', 'cas')
  assert.equal(get('ledger'), row('active'))
})

for (const fault of ['bad-hello', 'busy']) {
  test('Flow joint handoff: ' + fault + ' compensates before old stable, even on --recover', t => {
    const { run, get } = fixture(t)
    const trace = run('resume', {flow:true, fault, fail:true})
    ordered(trace, 'flip', 'public', 'idle-B', 'aborting', 'restore', 'old-smoke',
      'drain-b', 'stop-b', 'stopped', 'idle-A', 'old-bridge', 'receipt', 'stable-a')
    assert.equal(trace.includes('refresh'), fault === 'bad-hello')
    assert.ok(!trace.some(k => ['stable-b','timer','cas'].includes(k)))
    assert.equal(get('ledger'), row('rolled_back'))
  })
}

test('Flow joint handoff: failed rollback cannot record a stable receipt', t => {
  const { run, get } = fixture(t)
  const trace = run('resume-abort', {flow:true, fault:'bad-restore', fail:true})
  ordered(trace, 'old-smoke', 'idle-A', 'old-bridge', 'recovery')
  assert.ok(!trace.includes('stable-a'))
  assert.equal(get('ledger'),row('ready'))
})

test('Flow joint handoff: lost lease crash-stops, never tries an unfenced rollback', t => {
  const { run } = fixture(t)
  const trace = run('fresh', {flow:true, fault:'lost-flow-lease', fail:true})
  ordered(trace, 'public', 'idle-B', 'refresh')
  assert.ok(!trace.some(k => ['aborting', 'restore', 'stable-b', 'timer'].includes(k)))
})

test('joint finalize: step 6 interruption keeps both slots and resumes without re-flipping', t => {
  const { run, get } = fixture(t)
  const first = run('fresh', { fault: 'timer', fail: true })
  ordered(first, 'flip', 'public', 'timer')
  assert.ok(!first.includes('stable-b'))
  assert.equal(get('ledger'), row('ready'))
  const trace = run('resume')
  assert.ok(!trace.includes('flip'))
  ordered(trace, 'public', 'timer', 'stable-b', 'cas')
})

test('joint finalize: failed public validation returns to hot master without restart', t => {
  const { run, get } = fixture(t)
  const trace = run('resume', { fault: 'public', fail: true })
  ordered(trace, 'flip', 'public', 'aborting', 'restore', 'bundle', 'route-aborting',
    'old-leader', 'old-smoke', 'drain-b', 'stop-b', 'stopped', 'receipt', 'stable-a')
  assert.ok(!trace.some(k => ['timer', 'stable-b', 'cas'].includes(k)))
  assert.equal(get('actual'), previous)
  assert.equal(get('ledger'), row('rolled_back'))
})

test('joint abort: crash either side of receipt is recoverable only on the original healthy tuple', t => {
  const { run, get, put } = fixture(t)
  for (const fault of ['not-stopped', 'abort-cas']) {
    const trace = run('resume-abort', { fault, fail: true })
    assert.ok(!trace.includes('stable-a'))
    assert.equal(get('ledger'), row('ready'))
  }
  ordered(run('resume-abort'), 'old-smoke', 'receipt', 'stable-a')
  const replay = run('resume-abort')
  ordered(replay, 'old-smoke', 'receipt', 'stable-a')
  assert.ok(!replay.some(k => ['restore', 'flip', 'stop-b'].includes(k)))
  put('actual', target)
  for (const action of ['resume-abort', 'precommit', 'commit']) {
    const failed = run(action, { fail: true })
    assert.ok(!failed.some(k => ['restore', 'flip', 'stable-a', 'stable-b', 'cas'].includes(k)))
    assert.equal(get('actual'), target)
    assert.equal(get('ledger'), row('rolled_back'))
  }
})

test('1705: B master and A egress are independent; prove both before flip, recovery and rollback', () => {
  // With no actual network or system units, exercise the production checkpoint,
  // transition and record readers, including a fresh process with no CLI switch.
  const probe = String.raw`
set -euo pipefail
source "$1"
source "$2"
REPO_ROOT=$PWD
KL_HOST=kl-mirror; DRY=0; DS_generation=219; MODE=recover
MUTATION_LEASE_ACTIVE=1; MUTATION_LEASE_BYPASSED=0; MUTATION_LANE_INFLIGHT_ACTIVE=1
DS_operation_id=p3-deploy-bg-rt-joint-flow-test; OP=$DS_operation_id
prefix=/opt/openclaude/openclaude-v5-releases
master=$prefix/rel-39bec9f09-20261225-070000
egress=$prefix/rel-72b871f61-20261225-060000
next=$prefix/rel-222222222-20261228-070000
sha=$(printf '2%.0s' {1..40})
git(){ printf '%s\n' "$sha"; }
_studio_flow_product_scope(){ [[ "$1:$2" == "batch:$sha" && "$FAULT" != unsigned ]] || return 1; echo 1705; }
_v5_image_verify_source(){
  case "$1:$2" in
    "$master:39bec9f0916edf1cec6478b2508f9301fa9dab86") [[ "$FAULT" != master-sha ]] ;;
    "$egress:72b871f61862f0334770bf710bc823a8fb22d5ed") [[ "$FAULT" != egress-sha ]] ;;
    "$next:$sha") [[ "$FAULT" != target-sha ]] ;;
    *) return 1 ;;
  esac
}
assert_release_marker(){ :; }
ds_exec(){ cat >/dev/null; printf '%s|%s|ready\n' "$next" "$egress"; }
strict_egress_transport(){ [[ "$1" == "$fixtureCwd" && "$FAULT" != duplicate ]]; }
egress_slots_remote(){ echo "openclaude-v5-egress@$eslot.service 334 $fixtureCwd"; }
current_egress_release(){ echo "$fixtureCwd"; }
verify_slot_running_release(){ [[ "$1:$2" == "B:$master" || "$1:$2" == "A:$next" ]]; }
assert_mutation_lease_alive(){ :; }
commercial_assert_no_active_flow_jobs(){ [[ "$FAULT" != busy ]]; }
_studio_flow_worker(){
  case "$1:$2:$3:$4" in
    "preflight:B:$master:39bec9f0916edf1cec6478b2508f9301fa9dab86") echo preflight ;;
    "refresh:A:$next:$sha") echo refresh ;;
    "rollback:B:$master:39bec9f0916edf1cec6478b2508f9301fa9dab86") echo rollback ;;
    *) return 1 ;;
  esac
}
ACTIVE_SLOT=B; DS_active_slot=B; DS_active_release=$master; CAPTURED_EGRESS_PREDECESSOR=$egress
DS_desired_leader_slot=B; DS_desired_control_slot=B; DS_candidate_slot=; DS_candidate_release=
DS_phase=stable; DS_transition_step=0; BUILT_RELEASE_SOURCE_COMMIT=$sha
fixtureCwd=$egress; eslot=A
if [[ "$FAULT" == wrong-slot ]]; then eslot=B; fi
if [[ "$FAULT" == master-slot ]]; then DS_active_slot=A; fi
studio_flow_transition preflight B "$master"
DS_phase=finalizing; DS_transition_step=6; DS_candidate_slot=A; DS_candidate_release=$next
DS_desired_leader_slot=A; DS_desired_control_slot=A
_strict_egress_record "$next" 219 >/dev/null
fixtureCwd=$next; eslot=B
if [[ "$FAULT" == candidate-slot ]]; then eslot=A; fi
_strict_egress_record "$next" 219 >/dev/null
if [[ "$FAULT" == late-slot ]]; then eslot=A; fi
studio_flow_transition refresh A "$next"
(
  DS_phase=stable; DS_transition_step=0; DS_active_slot=A; DS_active_release=$next
  DS_previous_active_release=$master; DS_candidate_slot=; DS_candidate_release=
  _strict_egress_record "$next" 219 >/dev/null
)
DS_phase=aborting; DS_transition_step=3; DS_desired_leader_slot=B; DS_desired_control_slot=B
_strict_egress_record "$next" 219 >/dev/null
fixtureCwd=$egress; eslot=A
if [[ "$FAULT" == restore ]]; then eslot=B; fi
_strict_egress_record "$next" 219 >/dev/null
studio_flow_transition rollback B "$master"
`
  const invoke = fault => spawnSync('/bin/bash',['-c',probe,'_',stage,
    join(process.cwd(),'scripts/lib/v5-commercial-flow-rollout.sh')],
    {env:{PATH:'/usr/bin:/bin',FAULT:fault},encoding:'utf8',timeout:10000})
  const good = invoke('')
  assert.equal(good.status,0,good.stdout+good.stderr)
  assert.equal(good.stdout.trim(),'preflight\nrefresh\nrollback')
  for (const fault of ['unsigned','master-sha','egress-sha','target-sha','duplicate','wrong-slot',
    'master-slot','candidate-slot','late-slot','busy','restore']) {
    const r = invoke(fault)
    assert.equal(r.status,1,fault + ': ' + r.stdout+r.stderr)
    assert.doesNotMatch(r.stdout,/rollback/)
  }
})
