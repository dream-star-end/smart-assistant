import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DUAL_SLOT_LIB = join(REPO_ROOT, "scripts/v5-selfhost-dual-slot-lib.sh");
const RUNTIME_LIB = join(REPO_ROOT, "scripts/v5-runtime-release-lib.sh");

function runBash(
  script: string,
  envOverrides: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("bash", ["-Eeuo", "pipefail", "-c", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

function buildDualSlotHarnessPrelude(tmp: string): string {
  return `
    source ${JSON.stringify(DUAL_SLOT_LIB)}
    export TMP=${JSON.stringify(tmp)}
    export PG_DB="openclaude_v5_selfhost"
    export DRY=0
    export ALLOW_INFLIGHT=0
    export OC_SELFHOST_DUAL_SLOT_ACTIVE=1
    export OC_SELFHOST_IDLE_WAIT_TIMEOUT_SEC=2
    export OC_SELFHOST_IDLE_WAIT_POLL_SEC=0.05
    export OC_SELFHOST_DRAIN_POLL_SEC=0.05
    export OC_SELFHOST_OLD_SLOT_DRAIN_TIMEOUT_SEC=3
    export OC_SELFHOST_POST_FALLBACK_DRAIN_TIMEOUT_SEC=2
    export OC_SELFHOST_FRONTDOOR_WAIT_POLL_SEC=0.05
    export OC_SELFHOST_STANDBY_POLL_SEC=0.05
    export V5_SLOT_LINK_PREFIX="$TMP/slot"
    export V5_DUAL_SLOT_RECOVERY_LOCK="$TMP/recovery-lock.json"
    export V5_WARM_STANDBY_STATE_FILE="$TMP/warm-standby-slot.json"
    export V5_WARM_STOP_PID_FILE="$TMP/warm-standby-stop.pid"

    mkdir -p "$TMP/rel-old/scripts" "$TMP/rel-new/scripts" "$TMP/rel-v3/scripts"
    touch "$TMP/rel-old/scripts/v5-selfhost-frontdoor.mjs" \
          "$TMP/rel-new/scripts/v5-selfhost-frontdoor.mjs" \
          "$TMP/rel-v3/scripts/v5-selfhost-frontdoor.mjs"
    ln -sfn "$TMP/rel-old" "$TMP/slot-A"
    printf 'A\\n' >"$TMP/fd-slot"
    printf 'active\\n' >"$TMP/unit-A.state"
    printf 'inactive\\n' >"$TMP/unit-B.state"
    printf 'A|A|A|stable|10|%s|1|\\n' "$TMP/rel-old" >"$TMP/ds-row"
    : >"$TMP/flip.trace"
    : >"$TMP/gate.log"

    cutover_clog() { printf '%s\\n' "$*" >>"$TMP/gate.log"; }

    mock_fd_cmd() {
      local method="$1" path="$2" body="\${3:-}" cur next
      cur="$(cat "$TMP/fd-slot")"
      if [[ "$method" == "GET" && "$path" == "/status" ]]; then
        printf '{"ok":true,"slot":"%s"}\\n' "$cur"; return 0
      fi
      if [[ "$method" == "POST" && "$path" == "/switch" ]]; then
        next="$(printf '%s' "$body" | jq -r '.slot')"
        printf '%s\\n' "$next" >"$TMP/fd-slot"
        printf 'SWITCH:%s\\n' "$next" >>"$TMP/flip.trace"
        printf '{"ok":true,"slot":"%s"}\\n' "$next"; return 0
      fi
      return 1
    }
    export OC_SELFHOST_FRONTDOOR_HTTP_CMD=mock_fd_cmd

    selfhost_deploy_state_read_override() { cat "$TMP/ds-row"; }
    selfhost_psql_rw_override() {
      local sql row a dl dc ph lv ar gen op expect_lv new_slot new_ph next_lv new_rel
      sql="$(cat)"
      row="$(cat "$TMP/ds-row")"
      IFS='|' read -r a dl dc ph lv ar gen op <<<"$row"
      expect_lv="$(printf '%s' "$sql" | sed -nE "s/.*lock_version *= *([0-9]+).*/\\1/p" | tail -n 1)"
      if [[ "$expect_lv" != "$lv" ]]; then return 0; fi
      next_lv=$(( lv + 1 ))
      new_slot="$(printf '%s' "$sql" | sed -nE "s/.*active_slot *= *'([AB])'.*/\\1/p" | head -n 1)"
      new_ph="$(printf '%s' "$sql" | sed -nE "s/.*phase *= *'([a-z]+)'.*/\\1/p" | head -n 1)"
      new_rel="$(printf '%s' "$sql" | sed -nE "s/.*active_release *= *'([^']+)'.*/\\1/p" | head -n 1)"
      [[ -n "$new_slot" ]] || new_slot="$a"
      [[ -n "$new_ph" ]] || new_ph="$ph"
      [[ -n "$new_rel" ]] || new_rel="$ar"
      printf '%s|%s|%s|%s|%s|%s|%s|\\n' "$new_slot" "$new_slot" "$new_slot" "$new_ph" "$next_lv" "$new_rel" "$((gen + 1))" >"$TMP/ds-row"
      printf 'DS_CAS:%s:%s->%s\\n' "$new_ph" "$lv" "$next_lv" >>"$TMP/flip.trace"
      printf '%s\\n' "$next_lv"
    }

    systemctl() {
      local cmd="$1" unit="\${2:-}"
      if [[ "$cmd" == "is-active" ]]; then
        case "$unit" in
          *frontdoor*) echo active; return 0 ;;
          *@A.service) cat "$TMP/unit-A.state"; [[ "$(cat "$TMP/unit-A.state")" == "active" ]] && return 0 || return 3 ;;
          *@B.service) cat "$TMP/unit-B.state"; [[ "$(cat "$TMP/unit-B.state")" == "active" ]] && return 0 || return 3 ;;
        esac
        echo inactive; return 3
      fi
      printf 'SYSTEMCTL:%s\\n' "$*" >>"$TMP/flip.trace"
      if [[ "$cmd" == "start" ]]; then
        [[ "$unit" == *@A.service ]] && printf 'active\\n' >"$TMP/unit-A.state"
        [[ "$unit" == *@B.service ]] && printf 'active\\n' >"$TMP/unit-B.state"
      elif [[ "$cmd" == "stop" ]]; then
        [[ "$unit" == *@A.service ]] && printf 'inactive\\n' >"$TMP/unit-A.state"
        [[ "$unit" == *@B.service ]] && printf 'inactive\\n' >"$TMP/unit-B.state"
      fi
      return 0
    }

    selfhost_wait_slot_standby_ready() { printf 'STANDBY_READY:%s\\n' "$1" >>"$TMP/flip.trace"; return 0; }
    selfhost_wait_slot_leader_vip() { return 0; }
    mock_hz_cmd() { return 0; }
    export OC_SELFHOST_HEALTHZ_CMD=mock_hz_cmd
    mock_docker_inspect() { printf 'true\\n'; }
    export OC_SELFHOST_DOCKER_INSPECT_CMD=mock_docker_inspect
    selfhost_query_tiered_idle_pg() { printf '0|0|0|0|0|\\n'; }
  `;
}

describe("P1 graceful drain & warm standby (v5-selfhost-dual-slot-lib.sh)", () => {
  test("zero in-flight turns and 0 activeBrowserWs skips POST /internal/v5/drain-ws (4509) in 0s and keeps old slot warm", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-zero-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=60
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_warm_spawn() { printf 'WARM_SPAWN:%s:%s:%s\\n' "$1" "$3" "$4" >>"$TMP/flip.trace"; }
        export OC_SELFHOST_WARM_STOP_SPAWN_CMD=mock_warm_spawn

        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":0,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s","closedCount":0}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        t0=$SECONDS
        selfhost_master_dual_slot_flip "$TMP/rel-new"
        elapsed=$((SECONDS - t0))
        printf 'OUTCOME=%s\\nELAPSED=%d\\n' "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME" "$elapsed"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /OUTCOME=immediate_zero/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.equal(
        trace.includes("/internal/v5/drain-ws"),
        false,
        "must NOT send 4509 drain-ws when 0 in-flight and 0 activeBrowserWs",
      );
      assert.equal(
        trace.includes("SYSTEMCTL:stop openclaude-v5-selfhost@A.service"),
        false,
        "old slot A must stay warm, not stopped synchronously",
      );
      assert.match(trace, /WARM_SPAWN:A:300:openclaude-v5-selfhost@A\.service/);
      assert.equal(readFileSync(join(tmp, "unit-A.state"), "utf8").trim(), "active");
      const warmState = JSON.parse(readFileSync(join(tmp, "warm-standby-slot.json"), "utf8")) as {
        slot: string;
        activeSlot: string;
        warmSec: number;
      };
      assert.equal(warmState.slot, "A");
      assert.equal(warmState.activeSlot, "B");
      assert.equal(warmState.warmSec, 300);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("zero in-flight turns with idle activeBrowserWs > 0 immediately migrates WS via POST /internal/v5/drain-ws (4509) and keeps old slot warm", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-zero-idle-ws-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=60
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_warm_spawn() { printf 'WARM_SPAWN:%s:%s:%s\\n' "$1" "$3" "$4" >>"$TMP/flip.trace"; }
        export OC_SELFHOST_WARM_STOP_SPAWN_CMD=mock_warm_spawn

        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":2,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          if [[ "$path" == "/internal/v5/drain-ws" ]]; then
            printf '200\\n{"ok":true,"slot":"%s","closedCount":2}\\n' "$slot"; return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        selfhost_master_dual_slot_flip "$TMP/rel-new"
        printf 'OUTCOME=%s\\n' "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /OUTCOME=immediate_zero/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      const drainCalls = trace.split("\n").filter((l) => l === "PRIV:A:POST:/internal/v5/drain-ws");
      assert.equal(drainCalls.length, 1, "must immediately migrate idle WS via drain-ws exactly once");
      assert.equal(
        trace.includes("SYSTEMCTL:stop openclaude-v5-selfhost@A.service"),
        false,
        "old slot A must stay warm after migrating idle WS",
      );
      assert.match(trace, /WARM_SPAWN:A:300:openclaude-v5-selfhost@A\.service/);
      const gateLog = readFileSync(join(tmp, "gate.log"), "utf8");
      assert.match(gateLog, /已无在飞回合.*4509 迁移 2 条空闲 WS/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("zero in-flight turns with idle activeBrowserWs > 0 fails closed (rc=79) if POST /internal/v5/drain-ws fails", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-idle-ws-fail-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=10
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":3,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          if [[ "$path" == "/internal/v5/drain-ws" ]]; then
            printf '500\\n{"ok":false,"error":"boom"}\\n'; return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        rc=0
        selfhost_master_dual_slot_flip "$TMP/rel-new" || rc=$?
        printf 'RC=%d\\nOUTCOME=%s\\n' "$rc" "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /RC=79/);
      assert.match(res.stdout, /OUTCOME=drain_ws_failed/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.equal(
        trace.includes("SYSTEMCTL:stop openclaude-v5-selfhost@A.service"),
        false,
        "must not stop old slot A on drain-ws failure",
      );
      const lock = JSON.parse(readFileSync(join(tmp, "recovery-lock.json"), "utf8")) as { reason: string };
      assert.equal(lock.reason, "drain_ws_failed");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("active in-flight turns drain naturally within grace window without sending 4509 when activeBrowserWs == 0", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-natural-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=10
        export SELFHOST_OLD_SLOT_WARM_SEC=0
        printf '0\\n' >"$TMP/drain-polls"

        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            if [[ "$slot" == "A" && "$(cat "$TMP/fd-slot")" == "B" ]]; then
              local c=$(( $(cat "$TMP/drain-polls") + 1 ))
              printf '%s\\n' "$c" >"$TMP/drain-polls"
              if (( c <= 3 )); then
                printf '200\\n{"ok":true,"slot":"A","role":"standby","vipOwner":false,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":1,"nonSurvivableInFlight":2}\\n'
                return 0
              fi
              printf '200\\n{"ok":true,"slot":"A","role":"standby","vipOwner":false,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":0,"nonSurvivableInFlight":0}\\n'
              return 0
            fi
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        selfhost_master_dual_slot_flip "$TMP/rel-new"
        printf 'OUTCOME=%s\\nPOLLS=%s\\n' "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME" "$(cat "$TMP/drain-polls")"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /OUTCOME=natural_zero/);
      assert.match(res.stdout, /POLLS=4/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.equal(trace.includes("/internal/v5/drain-ws"), false, "must NOT kick 4509 when turns drain naturally and activeBrowserWs == 0");
      assert.match(trace, /SYSTEMCTL:stop openclaude-v5-selfhost@A\.service/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("active in-flight turns wait without 4509, then migrate remaining idle activeBrowserWs > 0 once in-flight reaches 0", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-natural-idle-ws-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=10
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_warm_spawn() { printf 'WARM_SPAWN:%s:%s:%s\\n' "$1" "$3" "$4" >>"$TMP/flip.trace"; }
        export OC_SELFHOST_WARM_STOP_SPAWN_CMD=mock_warm_spawn
        printf '0\\n' >"$TMP/drain-polls"

        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            if [[ "$slot" == "A" && "$(cat "$TMP/fd-slot")" == "B" ]]; then
              local c=$(( $(cat "$TMP/drain-polls") + 1 ))
              printf '%s\\n' "$c" >"$TMP/drain-polls"
              if (( c <= 2 )); then
                printf 'POLL_INFLIGHT:%d\\n' "$c" >>"$TMP/flip.trace"
                printf '200\\n{"ok":true,"slot":"A","role":"standby","vipOwner":false,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":2,"nonSurvivableInFlight":1}\\n'
                return 0
              fi
              printf 'POLL_ZERO:%d\\n' "$c" >>"$TMP/flip.trace"
              printf '200\\n{"ok":true,"slot":"A","role":"standby","vipOwner":false,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":2,"nonSurvivableInFlight":0}\\n'
              return 0
            fi
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          if [[ "$path" == "/internal/v5/drain-ws" ]]; then
            printf '200\\n{"ok":true,"slot":"%s","closedCount":2}\\n' "$slot"; return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        selfhost_master_dual_slot_flip "$TMP/rel-new"
        printf 'OUTCOME=%s\\nPOLLS=%s\\n' "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME" "$(cat "$TMP/drain-polls")"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /OUTCOME=natural_zero/);
      assert.match(res.stdout, /POLLS=3/);
      const lines = readFileSync(join(tmp, "flip.trace"), "utf8").split("\n");
      const idxZero = lines.indexOf("POLL_ZERO:3");
      const idxDrain = lines.indexOf("PRIV:A:POST:/internal/v5/drain-ws");
      const drainCount = lines.filter((l) => l === "PRIV:A:POST:/internal/v5/drain-ws").length;
      assert.ok(idxZero >= 0, "expected POLL_ZERO:3 in trace");
      assert.ok(idxDrain > idxZero, "drain-ws must ONLY fire AFTER in-flight reaches 0");
      assert.equal(drainCount, 1, "drain-ws must fire exactly once");
      assert.match(lines.join("\n"), /WARM_SPAWN:A:300:openclaude-v5-selfhost@A\.service/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("grace period timeout triggers fallback POST /internal/v5/drain-ws (4509) and completes drain", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-graceful-fallback-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=1
        export SELFHOST_OLD_SLOT_WARM_SEC=0
        printf '0\\n' >"$TMP/kicked"

        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/drain-ws" ]]; then
            printf '1\\n' >"$TMP/kicked"
            printf '200\\n{"ok":true,"slot":"%s","closedCount":1}\\n' "$slot"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            if [[ "$slot" == "A" && "$(cat "$TMP/fd-slot")" == "B" && "$(cat "$TMP/kicked")" == "0" ]]; then
              printf '200\\n{"ok":true,"slot":"A","role":"standby","vipOwner":false,"fencing":true,"containerLinkEnabled":true,"activeBrowserWs":1,"nonSurvivableInFlight":1}\\n'
              return 0
            fi
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"nonSurvivableInFlight":0}\\n' "$slot"
            return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        selfhost_master_dual_slot_flip "$TMP/rel-new"
        printf 'OUTCOME=%s\\n' "$SELFHOST_LAST_GRACEFUL_DRAIN_OUTCOME"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /OUTCOME=fallback_4509/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.match(trace, /PRIV:A:POST:\/internal\/v5\/drain-ws/);
      assert.match(trace, /SYSTEMCTL:stop openclaude-v5-selfhost@A\.service/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("warm standby supports fast rollback, warm reuse, safe reclaim on next deploy, and guarded delayed stop", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-warm-standby-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=1
        export SELFHOST_GRACEFUL_DRAIN_MAX_SEC=10
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_warm_spawn() { printf 'WARM_SPAWN:%s:%s:%s\\n' "$1" "$2" "$3" >>"$TMP/flip.trace"; }
        export OC_SELFHOST_WARM_STOP_SPAWN_CMD=mock_warm_spawn

        printf 'false\\n' >"$TMP/a-fencing"
        printf 'false\\n' >"$TMP/b-fencing"
        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            [[ "$slot" == "A" ]] && printf '%s\\n' "$en" >"$TMP/a-fencing"
            [[ "$slot" == "B" ]] && printf '%s\\n' "$en" >"$TMP/b-fencing"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          if [[ "$path" == "/internal/v5/cutover-readiness" ]]; then
            local f="false"
            [[ "$slot" == "A" ]] && f="$(cat "$TMP/a-fencing")"
            [[ "$slot" == "B" ]] && f="$(cat "$TMP/b-fencing")"
            printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":%s,"containerLinkEnabled":true,"nonSurvivableInFlight":0}\\n' "$slot" "$f"
            return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s"}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv

        # 1) Flip A -> B: A stays warm standby
        selfhost_master_dual_slot_flip "$TMP/rel-new"
        tok1="$(jq -r '.token' "$V5_WARM_STANDBY_STATE_FILE")"
        [[ "$(cat "$TMP/fd-slot")" == "B" && "$(cat "$TMP/unit-A.state")" == "active" ]]

        # 2) Next forward deploy B -> A (rel-v3): must safely reclaim (stop warm A before starting rel-v3)
        : >"$TMP/flip.trace"
        selfhost_master_dual_slot_flip "$TMP/rel-v3"
        trace_fwd="$(cat "$TMP/flip.trace")"
        l_stop="$(grep -n '^SYSTEMCTL:stop openclaude-v5-selfhost@A.service$' "$TMP/flip.trace" | head -n1 | cut -d: -f1)"
        l_start="$(grep -n '^SYSTEMCTL:start openclaude-v5-selfhost@A.service$' "$TMP/flip.trace" | head -n1 | cut -d: -f1)"
        (( l_stop > 0 && l_start > l_stop ))
        [[ "$(cat "$TMP/fd-slot")" == "A" && "$(readlink -f "$TMP/slot-A")" == "$TMP/rel-v3" ]]
        [[ "$(cat "$TMP/unit-B.state")" == "active" ]]

        # 3) Stale delayed-stop token from step 1 MUST be a no-op (never stops active A!)
        selfhost_warm_standby_stop_if_matching A "$tok1"
        [[ "$(cat "$TMP/unit-A.state")" == "active" ]]

        # 4) Fast rollback from A (rel-v3) back to warm standby B (rel-new)
        : >"$TMP/flip.trace"
        selfhost_warm_standby_fast_rollback
        [[ "$(cat "$TMP/fd-slot")" == "B" ]]
        [[ "$(cat "$TMP/b-fencing")" == "false" ]]
        [[ "$(cat "$TMP/unit-A.state")" == "inactive" ]]
        [[ "$(cat "$TMP/unit-B.state")" == "active" ]]
        [[ ! -e "$V5_WARM_STANDBY_STATE_FILE" ]]

        # 5) Flip B -> A (rel-v3), then test real delayed-stop matching token stops warm B
        selfhost_master_dual_slot_flip "$TMP/rel-v3"
        tok2="$(jq -r '.token' "$V5_WARM_STANDBY_STATE_FILE")"
        selfhost_warm_standby_stop_if_matching B "$tok2"
        [[ "$(cat "$TMP/unit-B.state")" == "inactive" ]]
        [[ ! -e "$V5_WARM_STANDBY_STATE_FILE" ]]

        # 6) Flip A -> B (rel-new), then flip back to A (rel-v3) -> reuses warm A without cold systemctl start!
        selfhost_master_dual_slot_flip "$TMP/rel-new"
        : >"$TMP/flip.trace"
        selfhost_master_dual_slot_flip "$TMP/rel-v3"
        ! grep -q '^SYSTEMCTL:start openclaude-v5-selfhost@A.service$' "$TMP/flip.trace"
        [[ "$(cat "$TMP/fd-slot")" == "A" && "$(cat "$TMP/a-fencing")" == "false" ]]
        printf 'ALL_WARM_CHECKS_OK\\n'
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /ALL_WARM_CHECKS_OK/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("SELFHOST_GRACEFUL_DRAIN=0 preserves legacy immediate drain-ws + immediate stop behavior", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-legacy-drain-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        export SELFHOST_GRACEFUL_DRAIN=0
        export SELFHOST_OLD_SLOT_WARM_SEC=300
        mock_priv() {
          local slot="$1" method="$2" path="$3" body="\${4:-}"
          printf 'PRIV:%s:%s:%s\\n' "$slot" "$method" "$path" >>"$TMP/flip.trace"
          if [[ "$path" == "/internal/v5/cutover-fence" ]]; then
            local en; en="$(printf '%s' "$body" | jq -r '.enabled')"
            printf '200\\n{"ok":true,"slot":"%s","fencing":%s}\\n' "$slot" "$en"; return 0
          fi
          printf '200\\n{"ok":true,"slot":"%s","role":"leader","vipOwner":true,"fencing":true,"containerLinkEnabled":true,"nonSurvivableInFlight":0}\\n' "$slot"
        }
        export OC_SELFHOST_PRIV_CONTROL_CMD=mock_priv
        selfhost_master_dual_slot_flip "$TMP/rel-new"
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.match(trace, /PRIV:A:POST:\/internal\/v5\/drain-ws/);
      assert.match(trace, /SYSTEMCTL:stop openclaude-v5-selfhost@A\.service/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("warm-standby schedule/cancel uses independent systemd-run transient timer and cancels via systemctl", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-warm-systemd-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        unset OC_SELFHOST_WARM_STOP_SPAWN_CMD
        export OC_SELFHOST_WARM_STOP_BACKEND=systemd
        export V5_WARM_STOP_UNIT="openclaude-v5-selfhost-warm-stop-test"

        mkdir -p "$TMP/fakebin"
        cat >"$TMP/fakebin/systemd-run" <<'EOF'
#!/usr/bin/env bash
printf 'SYSTEMD_RUN:%s\n' "$*" >>"$TMP/flip.trace"
if [[ "\${MOCK_SYSTEMD_RUN_FAIL:-0}" == "1" ]]; then
  exit 1
fi
exit 0
EOF
        chmod +x "$TMP/fakebin/systemd-run"
        export PATH="$TMP/fakebin:$PATH"

        selfhost_warm_standby_schedule_stop A B "$TMP/rel-old" 300
        pid_marker="$(cat "$V5_WARM_STOP_PID_FILE")"
        tok="$(jq -r '.token' "$V5_WARM_STANDBY_STATE_FILE")"
        [[ "$pid_marker" == "systemd-timer:openclaude-v5-selfhost-warm-stop-test.timer $tok" ]]

        selfhost_warm_standby_cancel
        [[ ! -e "$V5_WARM_STOP_PID_FILE" && ! -e "$V5_WARM_STANDBY_STATE_FILE" ]]

        # Failure path: systemd-run fails -> returns non-zero and cleans up state files
        rc=0
        MOCK_SYSTEMD_RUN_FAIL=1 selfhost_warm_standby_schedule_stop A B "$TMP/rel-old" 300 || rc=$?
        [[ "$rc" != "0" && ! -e "$V5_WARM_STOP_PID_FILE" && ! -e "$V5_WARM_STANDBY_STATE_FILE" ]]
        printf 'WARM_SYSTEMD_OK\\n'
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /WARM_SYSTEMD_OK/);
      const trace = readFileSync(join(tmp, "flip.trace"), "utf8");
      assert.match(
        trace,
        /SYSTEMD_RUN:.*--collect.*--unit=openclaude-v5-selfhost-warm-stop-test.*--on-active=300s.*--timer-property=AccuracySec=1s/,
      );
      assert.match(
        trace,
        /SYSTEMCTL:stop openclaude-v5-selfhost-warm-stop-test\.timer openclaude-v5-selfhost-warm-stop-test\.service/,
      );
      assert.match(
        trace,
        /SYSTEMCTL:reset-failed openclaude-v5-selfhost-warm-stop-test\.timer openclaude-v5-selfhost-warm-stop-test\.service/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("warm-standby schedule/cancel falls back cleanly to detached setsid process when systemd is unavailable", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-warm-setsid-"));
    try {
      const script = `
        ${buildDualSlotHarnessPrelude(tmp)}
        unset OC_SELFHOST_WARM_STOP_SPAWN_CMD
        export OC_SELFHOST_WARM_STOP_BACKEND=setsid

        selfhost_warm_standby_schedule_stop A B "$TMP/rel-old" 30
        read -r bg_pid tok <"$V5_WARM_STOP_PID_FILE"
        [[ "$bg_pid" =~ ^[1-9][0-9]*$ ]]
        kill -0 "$bg_pid"

        selfhost_warm_standby_cancel
        [[ ! -e "$V5_WARM_STOP_PID_FILE" && ! -e "$V5_WARM_STANDBY_STATE_FILE" ]]
        for _ in 1 2 3 4 5 6 7 8 9 10; do
          kill -0 "$bg_pid" 2>/dev/null || break
          sleep 0.05
        done
        ! kill -0 "$bg_pid" 2>/dev/null
        printf 'WARM_SETSID_OK\\n'
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /WARM_SETSID_OK/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("P1 atomic runtime symlink switching & rollback (v5-runtime-release-lib.sh)", () => {
  test("v5_runtime_atomic_switch_symlink performs POSIX atomic relative switch and v5_runtime_rollback_symlink reverts", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-rt-symlink-"));
    try {
      const releasesRoot = join(tmp, "runtime-releases");
      const rel1 = join(releasesRoot, "rel-111111111111");
      const rel2 = join(releasesRoot, "rel-222222222222");
      const outside = join(tmp, "rel-999999999999");
      const badName = join(releasesRoot, "not-a-release");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(badName, { recursive: true });
      symlinkSync("rel-111111111111", join(releasesRoot, "rel-cccccccccccc"));

      const script = `
        source ${JSON.stringify(RUNTIME_LIB)}
        ROOT=${JSON.stringify(releasesRoot)}

        # 1) Initial switch using basename
        v5_runtime_atomic_switch_symlink "$ROOT" "rel-111111111111"
        [[ "$(readlink "$ROOT/runtime-current")" == "rel-111111111111" ]]
        [[ "$(v5_runtime_read_current_symlink "$ROOT")" == "$ROOT/rel-111111111111" ]]

        # 2) Atomic switch to rel2 using absolute path -> records runtime-previous
        v5_runtime_atomic_switch_symlink "$ROOT" "$ROOT/rel-222222222222"
        [[ "$(readlink "$ROOT/runtime-current")" == "rel-222222222222" ]]
        [[ "$(readlink "$ROOT/runtime-previous")" == "rel-111111111111" ]]

        # 3) Fast rollback restores rel1
        v5_runtime_rollback_symlink "$ROOT"
        [[ "$(readlink "$ROOT/runtime-current")" == "rel-111111111111" ]]
        [[ "$(readlink "$ROOT/runtime-previous")" == "rel-222222222222" ]]

        # 4) Explicit target rollback
        v5_runtime_rollback_symlink "$ROOT" "rel-222222222222"
        [[ "$(readlink "$ROOT/runtime-current")" == "rel-222222222222" ]]

        # 5) Fail-closed rejections: missing dir, traversal, outside dir, symlink target, non-rel name
        ! v5_runtime_atomic_switch_symlink "$ROOT" "rel-000000000000" 2>/dev/null
        ! v5_runtime_atomic_switch_symlink "$ROOT" "../rel-999999999999" 2>/dev/null
        ! v5_runtime_atomic_switch_symlink "$ROOT" ${JSON.stringify(outside)} 2>/dev/null
        ! v5_runtime_atomic_switch_symlink "$ROOT" "rel-cccccccccccc" 2>/dev/null
        ! v5_runtime_atomic_switch_symlink "$ROOT" "not-a-release" 2>/dev/null

        # runtime-current remains untouched at rel2 after all rejected calls
        [[ "$(readlink "$ROOT/runtime-current")" == "rel-222222222222" ]]
        printf 'SYMLINK_SWITCH_OK\\n'
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /SYMLINK_SWITCH_OK/);
      assert.equal(lstatSync(join(releasesRoot, "runtime-current")).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(releasesRoot, "runtime-current")), "rel-222222222222");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("oc_hotcfg_activate_saga flips runtime-current when OC_RUNTIME_SYMLINK_MOUNT=1 and reverts on smoke failure", () => {
    const tmp = mkdtempSync(join(tmpdir(), "oc-rt-saga-symlink-"));
    try {
      const releasesRoot = join(tmp, "rt");
      const platRoot = join(tmp, "plat");
      const rel1 = join(releasesRoot, "rel-111111111111");
      const rel2 = join(releasesRoot, "rel-222222222222");
      const bun1 = join(platRoot, "bundles/aaaaaaaaaaaa");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });
      mkdirSync(bun1, { recursive: true });
      const envFile = join(tmp, "v5.env");
      const histFile = join(tmp, "history.jsonl");
      writeFileSync(
        envFile,
        `OC_RUNTIME_IMAGE=img:v1\nOC_RUNTIME_IMAGE_ID=sha256:111\nOC_RUNTIME_RELEASE=${rel1}\nOC_PLATFORM_BUNDLE=${bun1}\n`,
      );
      writeFileSync(histFile, "");
      symlinkSync("bundles/aaaaaaaaaaaa", join(platRoot, "current"));
      symlinkSync("rel-111111111111", join(releasesRoot, "runtime-current"));

      const script = `
        source ${JSON.stringify(RUNTIME_LIB)}
        export OC_HOTCFG_RELEASES_ROOT=${JSON.stringify(releasesRoot)}
        export OC_HOTCFG_PLATFORM_ROOT=${JSON.stringify(platRoot)}
        export OC_HOTCFG_ENV_FILE=${JSON.stringify(envFile)}
        export OC_RUNTIME_SYMLINK_MOUNT=1
        oc_hotcfg_assert_tuple_viable() { return 0; }
        oc_hotcfg_canary_boot() { return 0; }
        oc_hotcfg_assert_master_runtime_batch_pair() { return 0; }
        oc_hotcfg_probe_master_lossless_capability() { return 1; }

        # Fail smoke only on forward (HOTCFG_SAGA_ROLLING_BACK unset); pass on rollback smoke
        smoke_hook() { [[ "\${HOTCFG_SAGA_ROLLING_BACK:-0}" == "1" ]]; }
        rc=0
        oc_hotcfg_activate_saga ${JSON.stringify(envFile)} ${JSON.stringify(platRoot)} "" ${JSON.stringify(histFile)} \
          "img:v1" "sha256:111" ${JSON.stringify(rel2)} ${JSON.stringify(bun1)} \
          "true" "smoke_hook" "" "" ${JSON.stringify(rel2)} ${JSON.stringify(rel1)} || rc=$?
        [[ "$rc" == "1" ]]
        [[ "$(readlink ${JSON.stringify(join(releasesRoot, "runtime-current"))})" == "rel-111111111111" ]]
        printf 'SAGA_ROLLBACK_OK\\n'
      `;
      const res = runBash(script);
      assert.equal(res.status, 0, `stderr=${res.stderr}\nstdout=${res.stdout}`);
      assert.match(res.stdout, /SAGA_ROLLBACK_OK/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
