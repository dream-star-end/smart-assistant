import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const deployScript = path.join(root, 'scripts/deploy-v5.sh')
const caddyApplyScript = path.join(root, 'scripts/v5-caddy-apply.sh')
const unitAService = path.join(root, 'deploy/v5/openclaude-v5.service')

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function runBash(script: string, extraEnv: NodeJS.ProcessEnv = {}) {
  return spawnSync('bash', ['-c', script], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      ALLOW_ANY_BRANCH: '1',
      ...extraEnv,
    },
  })
}

describe('P2-A commercial blue-green staged cutover (OCV5-963)', () => {
  test('CLI parses --stage=prewarm / --stage=cutover / --keep-old-standby-sec / --help and rejects invalid args', () => {
    const help = runBash(`bash '${deployScript}' --help`)
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--stage=prewarm/)
    assert.match(help.stdout, /--stage=cutover/)
    assert.match(help.stdout, /--keep-old-standby-sec=<N>/)

    const prewarmVars = runBash(`
set -euo pipefail
set -- --stage=prewarm --with-dist --egress
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s DIST=%s EGRESS=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$WITH_DIST" "$RESTART_EGRESS" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(prewarmVars.status, 0, prewarmVars.stderr)
    assert.equal(
      prewarmVars.stdout.trim(),
      'MODE=canary STAGE=prewarm DIST=1 EGRESS=1 STANDBY=0',
    )

    const cutoverDefault = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(cutoverDefault.status, 0, cutoverDefault.stderr)
    assert.equal(cutoverDefault.stdout.trim(), 'MODE=finalize STAGE=cutover STANDBY=900')

    const cutoverZero = runBash(`
set -euo pipefail
set -- --stage=cutover --keep-old-standby-sec=0
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(cutoverZero.status, 0, cutoverZero.stderr)
    assert.equal(cutoverZero.stdout.trim(), 'MODE=finalize STAGE=cutover STANDBY=0')

    const legacyFinalize = runBash(`
set -euo pipefail
set -- --finalize
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
printf 'MODE=%s STAGE=%s STANDBY=%s\n' "$MODE" "$DEPLOY_STAGE" "$KEEP_OLD_STANDBY_SEC"
`)
    assert.equal(legacyFinalize.status, 0, legacyFinalize.stderr)
    assert.equal(legacyFinalize.stdout.trim(), 'MODE=finalize STAGE= STANDBY=0')

    for (const badArgs of [
      '--stage=bogus',
      '--stage=cutover --keep-old-standby-sec=-1',
      '--stage=cutover --keep-old-standby-sec=abc',
      '--stage=prewarm --keep-old-standby-sec=300',
    ]) {
      const bad = runBash(`
set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
bash '${deployScript}' ${badArgs}
`)
      assert.equal(bad.status, 2, `expected exit 2 for ${badArgs}, got ${bad.status}: ${bad.stderr}`)
    }
  })

  test('--stage=prewarm --dry-run runs L0 prewarm flow and emits structured CANDIDATE_READY summary', () => {
    const res = runBash(`bash '${deployScript}' --stage=prewarm --with-dist --dry-run`)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /--stage=prewarm\(L0 真蓝绿空闲槽预热/)
    assert.match(res.stdout, /CANDIDATE_READY slot=B port=18795 priv_port=18897/)
    assert.match(res.stdout, /phase=canary step=10 cohort_percent=0/)
    assert.match(res.stdout, /--stage=cutover --keep-old-standby-sec=900/)
  })

  test('--stage=cutover --dry-run fences old slot, checks readiness, syncs preview-host, refreshes desired, and schedules hot standby', () => {
    const cutoverDefault = runBash(`bash '${deployScript}' --stage=cutover --dry-run`)
    assert.equal(cutoverDefault.status, 0, cutoverDefault.stderr || cutoverDefault.stdout)
    const combined = `${cutoverDefault.stdout}\n${cutoverDefault.stderr}`
    assert.match(combined, /\/internal\/v5\/cutover-fence.*enabled":true.*x-oc-egress-secret/)
    assert.match(combined, /\/internal\/v5\/cutover-readiness.*x-oc-egress-secret/)
    assert.match(combined, /同步预览宿主配置/)
    assert.match(combined, /\/internal\/v5\/deploy\/refresh-desired.*x-oc-egress-secret/)
    assert.match(combined, /systemd-run --unit=openclaude-v5-standby-stop-A --on-active=900s/)
    assert.match(combined, /保持热备 900s/)

    const cutoverImmediate = runBash(
      `bash '${deployScript}' --stage=cutover --keep-old-standby-sec=0 --dry-run`,
    )
    assert.equal(cutoverImmediate.status, 0, cutoverImmediate.stderr || cutoverImmediate.stdout)
    assert.match(cutoverImmediate.stdout, /stop 旧 unit openclaude-v5\.service/)
    assert.doesNotMatch(cutoverImmediate.stdout, /openclaude-v5-standby-stop-/)
  })

  test('cutover-fence sends x-oc-egress-secret and ALWAYS unfences on error or abort', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-fence-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'trace.log')

    const res = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
KL_HOST=fake-host
V5_ENV=/etc/openclaude/commercial-v5.env
OC_V5_CUTOVER_DRAIN_WAIT_SEC=4
OC_V5_CUTOVER_DRAIN_POLL_SEC=1
DS_transition_step=1
DS_candidate_release=/rel/cand-1
DS_active_slot=A
DS_candidate_slot=B
ssh() {
  local _host="$1" cmd="$2"
  printf '%s\n' "$cmd" >> '${traceFile}'
  case "$cmd" in
    *"grep -E '^OC_EGRESS_SECRET=' "*)
      printf 'secret-token-xyz\n'
      ;;
    *'enabled":true'*'/internal/v5/cutover-fence'*)
      printf '{"ok":true,"slot":"A","fencing":true}\n'
      ;;
    *'enabled":false'*'/internal/v5/cutover-fence'*)
      printf '{"ok":true,"slot":"A","fencing":false}\n'
      ;;
    *"/internal/v5/cutover-readiness"*)
      # Simulate readiness endpoint error after fence=true
      return 22
      ;;
    *'name="oc-build"'*)
      printf 'deadbeef1234\n'
      ;;
    *)
      printf '{"ok":true}\n'
      ;;
  esac
}
assert_mutation_lease_alive() { return 0; }
require_mutation_lease_for_compensation() { return 0; }
ds_cas_or_die() { printf 'CAS:%s\n' "$1" >> '${traceFile}'; }
abort_continue() { printf 'ABORT_CONTINUE:%s->%s\n' "$1" "$2" >> '${traceFile}'; }
set +e
( finalize_run_steps B A )
rc=$?
echo "FINALIZE_RC=$rc"
`)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.match(res.stdout, /FINALIZE_RC=1/)
    const trace = await readFile(traceFile, 'utf8')
    assert.match(
      trace,
      /-H 'x-oc-egress-secret: secret-token-xyz' .*\/internal\/v5\/cutover-fence/,
    )
    assert.match(trace, /"enabled":true.*\/internal\/v5\/cutover-fence/)
    assert.match(trace, /"enabled":false.*\/internal\/v5\/cutover-fence/)
    const fenceOnIdx = trace.indexOf('"enabled":true')
    const fenceOffIdx = trace.indexOf('"enabled":false')
    const abortIdx = trace.indexOf('ABORT_CONTINUE:A->B')
    assert.ok(
      fenceOnIdx >= 0 && fenceOffIdx > fenceOnIdx && abortIdx > fenceOffIdx,
      `expected fence(true) -> unfence(false) -> abort_continue, got:\n${trace}`,
    )
  })

  test('cutover-readiness proceeds immediately in 0s when nonSurvivableInFlight==0, and polls when >0', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-readiness-'))
    tempDirs.push(dir)
    const countFile = path.join(dir, 'count')

    const immediate = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
KL_HOST=fake-host
V5_ENV=/etc/openclaude/commercial-v5.env
OC_V5_CUTOVER_DRAIN_WAIT_SEC=600
OC_V5_CUTOVER_DRAIN_POLL_SEC=5
sleep() { echo "UNEXPECTED_SLEEP:$*"; return 99; }
ssh() {
  local _host="$1" cmd="$2"
  case "$cmd" in
    *"grep -E '^OC_EGRESS_SECRET=' "*) printf 'sec-1\n' ;;
    *"/internal/v5/cutover-readiness"*)
      printf '{"ok":true,"slot":"A","fencing":true,"nonSurvivableInFlight":0,"activeBrowserWs":3}\n'
      ;;
  esac
}
wait_for_cutover_readiness_drain A 600
`)
    assert.equal(immediate.status, 0, immediate.stderr || immediate.stdout)
    assert.doesNotMatch(immediate.stdout, /UNEXPECTED_SLEEP/)
    assert.match(immediate.stdout, /nonSurvivableInFlight=0.*等待 0s/)

    await writeFile(countFile, '0')
    const drained = runBash(`
set -euo pipefail
set -- --stage=cutover
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
KL_HOST=fake-host
V5_ENV=/etc/openclaude/commercial-v5.env
OC_V5_CUTOVER_DRAIN_WAIT_SEC=10
OC_V5_CUTOVER_DRAIN_POLL_SEC=1
sleep() { echo "SLEPT:$1"; }
ssh() {
  local _host="$1" cmd="$2"
  case "$cmd" in
    *"grep -E '^OC_EGRESS_SECRET=' "*) printf 'sec-1\n' ;;
    *"/internal/v5/cutover-readiness"*)
      local n
      n="$(cat '${countFile}')"
      n=$((n + 1))
      printf '%s' "$n" > '${countFile}'
      if (( n == 1 )); then
        printf '{"ok":true,"slot":"A","fencing":true,"nonSurvivableInFlight":2,"activeBrowserWs":1}\n'
      else
        printf '{"ok":true,"slot":"A","fencing":true,"nonSurvivableInFlight":0,"activeBrowserWs":1}\n'
      fi
      ;;
  esac
}
wait_for_cutover_readiness_drain A 10
`)
    assert.equal(drained.status, 0, drained.stderr || drained.stdout)
    assert.match(drained.stdout, /SLEPT:1/)
    assert.match(drained.stdout, /nonSurvivableInFlight=0/)
  })

  test('drain-ws includes x-oc-egress-secret and hot standby schedules non-blocking timer without stopping old slot immediately', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-standby-'))
    tempDirs.push(dir)
    const traceFile = path.join(dir, 'trace.log')
    const binDir = path.join(dir, 'bin')
    await mkdtemp(path.join(tmpdir(), 'v5-bg-noop-')).then((d) => tempDirs.push(d))
    await rm(binDir, { recursive: true, force: true })
    await writeFile(path.join(dir, 'noop'), '')

    // Test slot_drain_ws + schedule_old_slot_standby_stop + full finalize_run_steps with standby=900 and drain-ws fallback
    const res = runBash(`
set -euo pipefail
set -- --stage=cutover --keep-old-standby-sec=900
export V5_DEPLOY_SOURCE_ONLY=1
source '${deployScript}'
unset V5_DEPLOY_SOURCE_ONLY
DRY=0
KL_HOST=fake-host
V5_ENV=/etc/openclaude/commercial-v5.env
DS_transition_step=1
DS_candidate_release=/rel/cand-2
DS_active_slot=A
DS_candidate_slot=B
OC_V5_CUTOVER_DRAIN_WAIT_SEC=1
OC_V5_CUTOVER_DRAIN_POLL_SEC=1
ssh() {
  local _host="$1" cmd="$2"
  printf 'SSH:%s\n' "$cmd" >> '${traceFile}'
  case "$cmd" in
    *"grep -E '^OC_EGRESS_SECRET=' "*) printf 'egress-secret-999\n' ;;
    *'name="oc-build"'*) printf '1234abcd\n' ;;
    *'enabled":true'*'/internal/v5/cutover-fence'*) printf '{"ok":true,"slot":"A","fencing":true}\n' ;;
    *'enabled":false'*'/internal/v5/cutover-fence'*) printf '{"ok":true,"slot":"A","fencing":false}\n' ;;
    *"/internal/v5/cutover-readiness"*)
      # Force graceful drain timeout to verify drain-ws fallback triggers with x-oc-egress-secret
      printf '{"ok":true,"slot":"A","fencing":true,"nonSurvivableInFlight":1,"activeBrowserWs":2}\n'
      ;;
    *"/internal/v5/drain-ws"*) printf '{"ok":true,"slot":"A","closedCount":2}\n' ;;
    *"/internal/v5/deploy/refresh-desired"*) printf '{"ok":true}\n' ;;
    *) printf '{"ok":true}\n' ;;
  esac
}
sshk() { printf 'SSHK:%s\n' "$*" >> '${traceFile}'; }
assert_mutation_lease_alive() { return 0; }
caddy_render_reload() { printf 'CADDY_RELOAD\n' >> '${traceFile}'; }
bash() {
  if [[ "$*" == *"v5-caddy-apply.sh"*"--verify"* ]]; then
    printf 'CADDY_VERIFY\n' >> '${traceFile}'
    return 0
  fi
  command bash "$@"
}
ds_cas_or_die() { printf 'CAS:%s\n' "$1" >> '${traceFile}'; }
wait_for_slot_leadership() { return 0; }
vip_control_gate() { return 0; }
egress_gate_conservation() { return 0; }
smoke() { return 0; }
minimum_functional_core() { return 0; }
dist_handshake_smoke() { return 0; }
finalize_run_steps B A
`)
    assert.equal(res.status, 0, res.stderr || res.stdout)
    const trace = await readFile(traceFile, 'utf8')
    // Verify drain-ws carried x-oc-egress-secret
    assert.match(
      trace,
      /SSH:curl -fsS --max-time '5' -X 'POST' -H 'x-oc-egress-secret: egress-secret-999' 'http:\/\/127\.0\.0\.1:18896\/internal\/v5\/drain-ws'/,
    )
    // Verify refresh-desired called on both slots with x-oc-egress-secret
    assert.match(trace, /127\.0\.0\.1:18896\/internal\/v5\/deploy\/refresh-desired/)
    assert.match(trace, /127\.0\.0\.1:18897\/internal\/v5\/deploy\/refresh-desired/)
    // Verify old slot was unfenced for standby and scheduled via non-blocking systemd-run (not stopped immediately)
    assert.match(trace, /"enabled":false.*\/internal\/v5\/cutover-fence/)
    assert.match(
      trace,
      /SSHK:systemd-run --quiet --unit='openclaude-v5-standby-stop-A' --on-active='900s'/,
    )
    assert.doesNotMatch(trace, /^SSHK:systemctl stop openclaude-v5\.service$/m)
    assert.match(trace, /CAS:active_slot='B'.*phase='stable'/)
  })

  test('v5-caddy-apply.sh syncs preview-host.caddy ports across A<->B and openclaude-v5.service declares OC_SLOT=A + 18896', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'v5-bg-caddy-'))
    tempDirs.push(dir)
    const previewFile = path.join(dir, 'openclaude-v5-preview-host.caddy')
    await writeFile(
      previewFile,
      [
        'http://preview.claudeai.chat {',
        '\treverse_proxy localhost:18790 {',
        '\t\theader_up Host {host}',
        '\t}',
        '}',
        '',
      ].join('\n'),
    )

    const syncRes = runBash(`
set -euo pipefail
source '${caddyApplyScript}'
sync_preview_host_caddy_local '${previewFile}' B
cat '${previewFile}'
echo '---SWITCH-BACK---'
sync_preview_host_caddy_local '${previewFile}' A
cat '${previewFile}'
`)
    assert.equal(syncRes.status, 0, syncRes.stderr || syncRes.stdout)
    const [afterB, afterA] = syncRes.stdout.split('---SWITCH-BACK---')
    assert.match(afterB, /reverse_proxy localhost:18795 \{/)
    assert.doesNotMatch(afterB, /:18790/)
    assert.match(afterA, /reverse_proxy localhost:18790 \{/)
    assert.doesNotMatch(afterA, /:18795/)
    const backup = await readFile(`${previewFile}.pre-v5-p3.bak`, 'utf8')
    assert.match(backup, /localhost:18795/)

    const selfCheck = runBash(`bash '${caddyApplyScript}' --self-check`)
    assert.equal(selfCheck.status, 0, selfCheck.stderr || selfCheck.stdout)
    assert.match(selfCheck.stdout, /preview-host\.caddy A\(18790\)↔B\(18795\) 原子同步断言通过/)

    const unitA = await readFile(unitAService, 'utf8')
    assert.match(unitA, /^Environment="OC_SLOT=A"$/m)
    assert.match(unitA, /^Environment="OC_PRIVATE_CONTROL_PORT=18896"$/m)
  })
})
