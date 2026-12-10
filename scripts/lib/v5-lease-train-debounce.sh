#!/usr/bin/env bash
# v5-lease-train-debounce.sh — OCV5-903/904 列车合流防抖 + 当前远端 tip CI 三态分类 + planned 安全 FF CAS + 宿主 Governor 模式总闸。
# 由 scripts/v5-lease-worker.sh source；无阻塞 sleep，完全兼容 30s systemd oneshot tick 与隔离沙箱单测。

OC_V5_TRAIN_DEBOUNCE_SEC="${OC_V5_TRAIN_DEBOUNCE_SEC:-45}"
V5_TRAIN_FAST_DEBOUNCE_SEC="${V5_TRAIN_FAST_DEBOUNCE_SEC:-}"
OC_V5_CI_PENDING_GRACE_SEC="${OC_V5_CI_PENDING_GRACE_SEC:-2700}"
# OCV5-1165 单主干:唯一主干 CI = v5-ci.yml(旧三件套可经 OC_V5_CI_REQUIRED_WORKFLOWS 显式指定)。
WORKER_CI_REQUIRED_WORKFLOWS_DEFAULT=".github/workflows/v5-ci.yml"

_worker_governor_mode_file() {
  printf '%s\n' "${OC_V5_GOVERNOR_MODE_FILE:-${OC_GOVERNOR_ROOT:-/opt/openclaude/harness-gate}/control/mode.json}"
}

# 检查宿主物理总闸 mode.json：
# - 返回 0 表示阻断发车(emergency_stop 或损坏/符号链接 fail-closed)
# - 返回 1 表示允许继续发车(文件不存在向后兼容、autonomous、或 debt_first 交由 deploy 验提交前缀)
worker_governor_blocks_dispatch() {
  local mode_file mode reason
  mode_file="$(_worker_governor_mode_file)"
  if [[ ! -e "$mode_file" && ! -L "$mode_file" ]]; then
    return 1
  fi
  if [[ -L "$mode_file" || ! -f "$mode_file" ]]; then
    wlog "🛑 宿主 Governor mode.json 非普通文件或为符号链接($mode_file)，fail-closed 暂停发车"
    return 0
  fi
  mode="$(jq -er '.mode // empty' "$mode_file" 2>/dev/null || true)"
  reason="$(jq -r '.reason // ""' "$mode_file" 2>/dev/null | tr '\n\r\t' '   ' | cut -c1-200 || true)"
  case "$mode" in
    autonomous)
      return 1
      ;;
    debt_first)
      wlog "  [governor] mode=debt_first(reason=${reason:-<未说明>})，放行至 deploy 校验清债提交前缀"
      return 1
      ;;
    emergency_stop)
      wlog "🛑 宿主 Governor 处于 emergency_stop 模式(reason=${reason:-<未说明>})，暂停自动发车"
      return 0
      ;;
    *)
      wlog "🛑 宿主 Governor mode.json 非法或损坏(mode=${mode:-<empty>}, file=$mode_file)，fail-closed 暂停发车"
      return 0
      ;;
  esac
}

# 按车道计算合流防抖窗口（秒）：
# - fast lane: 默认 15s（由 V5_TRAIN_FAST_DEBOUNCE_SEC 控制；若未显式设置且 OC_V5_TRAIN_DEBOUNCE_SEC < 15 如单测设 0，则沿用更小值）。
# - full / auto: 默认 45s（由 OC_V5_TRAIN_DEBOUNCE_SEC 控制）。
worker_debounce_window_for_lane() { # [lane: fast|full|auto] -> stdout seconds
  local lane="${1:-full}" win=""
  if [[ "$lane" == "fast" ]]; then
    if [[ -n "${V5_TRAIN_FAST_DEBOUNCE_SEC:-}" ]]; then
      win="$V5_TRAIN_FAST_DEBOUNCE_SEC"
    elif [[ -n "${OC_V5_TRAIN_DEBOUNCE_SEC:-}" && "$OC_V5_TRAIN_DEBOUNCE_SEC" =~ ^(0|[1-9][0-9]*)$ ]] \
         && (( OC_V5_TRAIN_DEBOUNCE_SEC < 15 )); then
      win="$OC_V5_TRAIN_DEBOUNCE_SEC"
    else
      win=15
    fi
    if [[ ! "$win" =~ ^(0|[1-9][0-9]*)$ ]]; then
      wlog "  ⚠ V5_TRAIN_FAST_DEBOUNCE_SEC=$win 非法，回退默认 15s"
      win=15
    fi
  else
    win="${OC_V5_TRAIN_DEBOUNCE_SEC:-45}"
    if [[ ! "$win" =~ ^(0|[1-9][0-9]*)$ ]]; then
      wlog "  ⚠ OC_V5_TRAIN_DEBOUNCE_SEC=$win 非法，回退默认 45s"
      win=45
    fi
  fi
  printf '%s\n' "$win"
}

# 列车合流防抖窗口（Full 默认 45s，Fast 默认 15s）：
# 收到首个待发 ride lease 后等待窗口内的后续连推合流为同一趟车。
# 返回 0 表示仍在防抖等待窗口内(本 tick 暂缓发车)；返回 1 表示窗口已满(或防抖=0)可立即发车。
worker_train_debounce_waiting() { # [lane: fast|full|auto]
  local lane="${1:-full}" win row first_epoch now_epoch pending_cnt age remain
  win="$(worker_debounce_window_for_lane "$lane")"
  (( win > 0 )) || return 1

  row="$(lease_sql "SELECT COALESCE(CAST(strftime('%s', MIN(COALESCE(json_extract(CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END,'$.prResolution.resolvedAt'), created_at))) AS INTEGER),0)||'|'||CAST(strftime('%s','now') AS INTEGER)||'|'||COUNT(*) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';")" || return 1
  IFS='|' read -r first_epoch now_epoch pending_cnt <<<"$row"
  if [[ -n "${OC_V5_NOW_EPOCH:-}" && "$OC_V5_NOW_EPOCH" =~ ^[0-9]+$ ]]; then
    now_epoch="$OC_V5_NOW_EPOCH"
  fi
  [[ "$first_epoch" =~ ^[1-9][0-9]*$ && "$now_epoch" =~ ^[0-9]+$ ]] || return 1

  age=$(( now_epoch - first_epoch ))
  (( age < 0 )) && age=0
  if (( age < win )); then
    remain=$(( win - age ))
    wlog "⏳ 列车合流防抖窗口中(lane=${lane}): 首个待发 ride 已等 ${age}s / ${win}s (剩余 ${remain}s, 待合流 rides=${pending_cnt:-?})，等待后续连推合流"
    return 0
  fi
  wlog "✓ 列车合流防抖窗口已满(lane=${lane}, ${age}s >= ${win}s, 合流 rides=${pending_cnt:-?})，放行发车"
  return 1
}

_worker_detect_gh_repo() {
  if [[ -n "${OC_V5_GH_REPO:-}" ]]; then
    printf '%s\n' "$OC_V5_GH_REPO"
    return 0
  fi
  local url="" slug=""
  url="$(git -C "$LEASE_REPO_ROOT" remote get-url origin 2>/dev/null || true)"
  if [[ "$url" =~ github\.com[:/]([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)(\.git)?$ ]]; then
    slug="${BASH_REMATCH[1]}"
    slug="${slug%.git}"
    printf '%s\n' "$slug"
    return 0
  fi
  return 1
}

# 判断当前 worker 环境是否启用 CI 三态门（生产 GitHub 仓库或显式配置测试 hook 时必启；
# 离线本地 bare repo 单测无 GitHub remote 且未显式开启时跳过，不阻塞既有离线单测）。
worker_ci_precheck_applicable() {
  if [[ "${OC_V5_WORKER_CI_REQUIRED:-0}" == 1 ]]; then
    return 0
  fi
  if [[ -n "${OC_V5_WORKER_CI_STATUS_CMD:-}" || -n "${OC_V5_WORKER_CI_CHECK_CMD:-}" || -n "${OC_V5_GH_REPO:-}" ]]; then
    return 0
  fi
  _worker_detect_gh_repo >/dev/null 2>&1
}

# 计算当前最早待发 ride 的等待时长（秒），用于有界 pending 宽限判断。
_worker_oldest_pending_ride_age_sec() {
  if [[ -n "${OC_V5_CI_PENDING_AGE_SEC:-}" && "$OC_V5_CI_PENDING_AGE_SEC" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$OC_V5_CI_PENDING_AGE_SEC"
    return 0
  fi
  local row="" first_epoch="" now_epoch="" age=0
  row="$(lease_sql "SELECT COALESCE(CAST(strftime('%s', MIN(COALESCE(json_extract(CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END,'$.prResolution.resolvedAt'), created_at))) AS INTEGER),0)||'|'||CAST(strftime('%s','now') AS INTEGER) FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride';" 2>/dev/null || true)"
  IFS='|' read -r first_epoch now_epoch <<<"$row"
  if [[ -n "${OC_V5_NOW_EPOCH:-}" && "$OC_V5_NOW_EPOCH" =~ ^[0-9]+$ ]]; then
    now_epoch="$OC_V5_NOW_EPOCH"
  fi
  if [[ "$first_epoch" =~ ^[1-9][0-9]*$ && "$now_epoch" =~ ^[0-9]+$ ]]; then
    age=$(( now_epoch - first_epoch ))
    (( age < 0 )) && age=0
  fi
  printf '%s\n' "$age"
}

# B5: 对指定 40-hex SHA 的必需 CI 状态做严格三分类（只认受信任事件 push / pull_request / merge_group，拒 workflow_dispatch！）：
# stdout:
#   success\t<detail>          — 全部必需 workflow 均有受信任事件且最新为 completed/success
#   pending\t<detail>          — 无任一必需 workflow 终态失败，且至少一个为 queued/in_progress/waiting/尚未登记（在宽限期内）
#   pending_timeout\t<detail>  — 仍无终态失败但已超出有界宽限期（报警且仍明确区分于真红！）
#   failed\t<detail>           — 至少一个必需 workflow 终态失败（failure/cancelled/timed_out/startup_failure/action_required/stale）
worker_sha_ci_status() { # <40-hex-sha>
  local sha="$1" gh_bin="${OC_V5_GH_BIN:-gh}" gh_repo="" req_csv="" resp=""
  local grace="${OC_V5_CI_PENDING_GRACE_SEC:-2700}" age=0 out="" st="" detail=""
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    printf 'failed\tinvalid-sha:%s\n' "$sha"
    return 0
  fi
  [[ "$grace" =~ ^(0|[1-9][0-9]*)$ ]] || grace=2700
  age="$(_worker_oldest_pending_ride_age_sec)"

  if [[ -n "${OC_V5_WORKER_CI_STATUS_CMD:-}" ]]; then
    out="$(bash -c "$OC_V5_WORKER_CI_STATUS_CMD" -- "$sha" 2>/dev/null || true)"
    IFS=$'\t' read -r st detail <<<"$out"
    if [[ -z "$detail" && "$st" == *" "* ]]; then
      detail="${st#* }"
      st="${st%% *}"
    fi
    case "$st" in
      success) printf 'success\t%s\n' "${detail:-custom-cmd}" ;;
      pending)
        if (( grace > 0 && age > grace )); then
          printf 'pending_timeout\t%s (age=%ss > grace=%ss)\n' "${detail:-pending}" "$age" "$grace"
        else
          printf 'pending\t%s\n' "${detail:-pending}"
        fi
        ;;
      pending_timeout) printf 'pending_timeout\t%s\n' "${detail:-pending-timeout}" ;;
      failed) printf 'failed\t%s\n' "${detail:-custom-cmd-failed}" ;;
      *) printf 'pending\tunexpected-status:%s\n' "${st:-empty}" ;;
    esac
    return 0
  fi

  if [[ -n "${OC_V5_WORKER_CI_CHECK_CMD:-}" ]]; then
    local rc=0
    bash -c "$OC_V5_WORKER_CI_CHECK_CMD" -- "$sha" >/dev/null 2>&1 || rc=$?
    if (( rc == 0 )); then
      printf 'success\tlegacy-check-cmd\n'
    elif (( rc == 10 )); then
      if (( grace > 0 && age > grace )); then
        printf 'pending_timeout\tlegacy-check-cmd-pending (age=%ss > grace=%ss)\n' "$age" "$grace"
      else
        printf 'pending\tlegacy-check-cmd-pending\n'
      fi
    else
      printf 'failed\tlegacy-check-cmd-rc=%s\n' "$rc"
    fi
    return 0
  fi

  if ! command -v "$gh_bin" >/dev/null 2>&1; then
    printf 'pending\tgh-cli-missing:%s\n' "$gh_bin"
    return 0
  fi
  if ! gh_repo="$(_worker_detect_gh_repo)"; then
    printf 'pending\tgh-repo-undetected\n'
    return 0
  fi
  req_csv="${OC_V5_CI_REQUIRED_WORKFLOWS:-$WORKER_CI_REQUIRED_WORKFLOWS_DEFAULT}"
  if ! resp="$("$gh_bin" api "repos/${gh_repo}/actions/runs?head_sha=${sha}&per_page=100" 2>&1)"; then
    if (( grace > 0 && age > grace )); then
      printf 'pending_timeout\tgh-api-error:%s\n' "$(printf '%s' "${resp:0:180}" | tr '\n\r\t' '   ')"
    else
      printf 'pending\tgh-api-error:%s\n' "$(printf '%s' "${resp:0:180}" | tr '\n\r\t' '   ')"
    fi
    return 0
  fi

  # OCV5-994: GitHub's head_sha= filter on /actions/runs can lag and return 0 or only a
  # subset of workflows while unfiltered recent runs already contain the exact head_sha.
  # Fall back once whenever any required workflow is absent, piping via a temp file
  # (100 runs is ~1MB and would exceed Linux MAX_ARG_STRLEN in an env var) and merging
  # matching head_sha runs from both responses.
  if V5_CI_RUNS_JSON="$resp" python3 - "$req_csv" "$sha" <<'PY' >/dev/null 2>&1
import json, os, sys
req_csv, sha = sys.argv[1], sys.argv[2]
required = [x.strip() for x in req_csv.split(",") if x.strip()]
if not required:
    sys.exit(1)
try:
    runs = json.loads(os.environ.get("V5_CI_RUNS_JSON", "")).get("workflow_runs")
except Exception:
    sys.exit(1)
if not isinstance(runs, list):
    sys.exit(1)
present = {r.get("name") for r in runs if isinstance(r, dict) and r.get("head_sha") == sha}
sys.exit(0 if any(wf not in present for wf in required) else 1)
PY
  then
    local fb_tmp="" fb_filtered=""
    fb_tmp="$(mktemp 2>/dev/null || true)"
    if [[ -n "$fb_tmp" ]]; then
      if "$gh_bin" api "repos/${gh_repo}/actions/runs?per_page=100" >"$fb_tmp" 2>/dev/null; then
        fb_filtered="$(V5_CI_RUNS_JSON="$resp" python3 - "$sha" "$fb_tmp" <<'PY' 2>/dev/null || true
import json, os, sys
sha, path = sys.argv[1], sys.argv[2]
keep = ("id", "name", "path", "workflow_id", "head_sha", "event", "status", "conclusion", "created_at")
merged = {}
def add_runs(items):
    if not isinstance(items, list):
        return
    for r in items:
        if isinstance(r, dict) and r.get("head_sha") == sha:
            rid = r.get("id")
            key = ("id", rid) if rid is not None else ("fb", r.get("name"), r.get("created_at"), r.get("status"), r.get("conclusion"))
            merged[key] = {k: r.get(k) for k in keep}
try:
    add_runs(json.loads(os.environ.get("V5_CI_RUNS_JSON", "")).get("workflow_runs"))
except Exception:
    pass
with open(path, "r", encoding="utf-8") as fh:
    fb_runs = json.load(fh).get("workflow_runs")
if not isinstance(fb_runs, list):
    sys.exit(1)
add_runs(fb_runs)
if not merged:
    sys.exit(1)
print(json.dumps({"workflow_runs": list(merged.values())}, separators=(",", ":")))
PY
)"
        [[ -n "$fb_filtered" ]] && resp="$fb_filtered"
      fi
      rm -f "$fb_tmp" 2>/dev/null || true
    fi
  fi

  V5_CI_RUNS_JSON="$resp" python3 - "$req_csv" "$sha" "$age" "$grace" <<'PY'
import json, os, sys

req_csv, sha = sys.argv[1], sys.argv[2]
age = int(sys.argv[3])
grace = int(sys.argv[4])

TRUSTED_EVENTS = {"push", "pull_request", "merge_group"}
CANONICAL_PATHS = {
    "V5 selfhost gates": ".github/workflows/v5-selfhost-gates.yml",
    "V5 selfhost release gates": ".github/workflows/v5-selfhost-release-gates.yml",
    "V5 selfhost commercial": ".github/workflows/v5-selfhost-commercial.yml",
    "Aurora v5 CI": ".github/workflows/v5-ci.yml",
}
PENDING_STATUSES = {"queued", "in_progress", "waiting", "requested", "pending"}

required = [x.strip() for x in req_csv.split(",") if x.strip()]
if not required:
    print("failed\trequired-workflows-empty")
    sys.exit(0)

try:
    data = json.loads(os.environ.get("V5_CI_RUNS_JSON", ""))
except Exception as exc:
    st = "pending_timeout" if (grace > 0 and age > grace) else "pending"
    print(f"{st}\tinvalid-json:{exc}")
    sys.exit(0)

runs = data.get("workflow_runs")
if not isinstance(runs, list):
    st = "pending_timeout" if (grace > 0 and age > grace) else "pending"
    print(f"{st}\tmissing-workflow_runs")
    sys.exit(0)

def matches_req(run: dict, spec: str) -> bool:
    r_path = str(run.get("path") or "").strip()
    r_name = str(run.get("name") or "").strip()
    r_wfid = str(run.get("workflow_id") or "").strip()
    if spec.isdigit():
        return r_wfid == spec
    if spec.startswith(".github/workflows/"):
        return r_path == spec
    if r_name != spec:
        return False
    expected_path = CANONICAL_PATHS.get(spec)
    if expected_path and r_path and r_path != expected_path:
        return False
    return True

trusted_best: dict[str, tuple[tuple[str, int], dict]] = {}
untrusted_seen: dict[str, set[str]] = {}

for r in runs:
    if not isinstance(r, dict):
        continue
    r_sha = r.get("head_sha")
    if r_sha and r_sha != sha:
        continue
    event = str(r.get("event") or "").strip()
    key = (str(r.get("created_at") or ""), int(r.get("id") or 0))
    for spec in required:
        if not matches_req(r, spec):
            continue
        if event not in TRUSTED_EVENTS:
            untrusted_seen.setdefault(spec, set()).add(event or "unknown")
            continue
        prev = trusted_best.get(spec)
        if prev is None or key > prev[0]:
            trusted_best[spec] = (key, r)

failed_items: list[str] = []
pending_items: list[str] = []
success_items: list[str] = []

for spec in required:
    ent = trusted_best.get(spec)
    if ent is None:
        ev_note = ""
        if spec in untrusted_seen:
            ev_note = f"(ignored untrusted event={','.join(sorted(untrusted_seen[spec]))})"
        pending_items.append(f"{spec}=unregistered{ev_note}")
        continue
    r = ent[1]
    status = str(r.get("status") or "unknown")
    conc = str(r.get("conclusion") or "")
    event = str(r.get("event") or "")
    if status == "completed":
        if conc == "success":
            success_items.append(f"{spec}=success({event})")
        else:
            failed_items.append(f"{spec}=completed/{conc or 'unknown'}({event})")
    elif status in PENDING_STATUSES:
        pending_items.append(f"{spec}={status}({event})")
    else:
        pending_items.append(f"{spec}={status}/{conc or 'none'}({event})")

if failed_items:
    print("failed\t" + "; ".join(failed_items))
elif pending_items:
    state = "pending_timeout" if (grace > 0 and age > grace) else "pending"
    extra = f" [age={age}s > grace={grace}s]" if state == "pending_timeout" else ""
    print(f"{state}\t" + "; ".join(pending_items) + extra)
else:
    print("success\t" + "; ".join(success_items))
PY
}

# 向后兼容布尔封装：仅当三态严格为 success 时返回 0。
worker_sha_ci_green() { # <40-hex-sha>
  local out="" st=""
  out="$(worker_sha_ci_status "$1")" || return 1
  IFS=$'\t' read -r st _ <<<"$out"
  [[ "$st" == "success" ]]
}

# 将非终态 CI gate 通知按显式 dedupe_key 写入 outbox（不改变 ride 的 registered 状态；使用白名单 kind=alert）。
# 可选 session_dedupe_like 用于按 (session_key, tip) 维度去重，防止同会话多条 ride 重复唤醒。
_worker_enqueue_ci_gate_alert() { # <lease_id> <dedupe_key> <body> [session_dedupe_like]
  local rid="$1" key="$2" body="$3" session_like="${4:-}" tk="" tt=""
  if declare -F enqueue_lease_outbox >/dev/null 2>&1; then
    enqueue_lease_outbox "$rid" alert "$body" "$key" "$session_like" || true
    return 0
  fi
  if declare -F lease_callback_target >/dev/null 2>&1 && declare -F lease_tx >/dev/null 2>&1; then
    IFS=$'\t' read -r tk tt < <(lease_callback_target "$rid")
    local insert_sql=""
    if declare -F lease_outbox_deduped_sql >/dev/null 2>&1; then
      insert_sql="$(lease_outbox_deduped_sql "$key" "$rid" alert "$tk" "$tt" "$body" "$session_like")"
    elif declare -F lease_outbox_sql >/dev/null 2>&1; then
      insert_sql="$(lease_outbox_sql "$key" "$rid" alert "$tk" "$tt" "$body")"
    else
      return 0
    fi
    lease_tx <<SQL || { wlog "_worker_enqueue_ci_gate_alert $rid 写失败"; return 0; }
.bail on
BEGIN IMMEDIATE;
$insert_sql
COMMIT;
SQL
  fi
}

# 发车前对当前远端 tip 执行三态 CI 分类门：
# - success         → 返回 0，作废残留 pending CI 告警，放行建 train / 发车
# - pending         → 返回 1，作废过时 pending CI 告警，绝不建 train、绝不结算 ride 为 failed，保持 registered 等待下一 30s tick
# - pending_timeout → 返回 1，定向发告警（白名单 kind=alert，按 session+tip+hour 去重），绝不误杀 ride 为 CI 红，等待下一 tick
# - failed          → 返回 1，作废旧 tip pending 告警并定向归因写入 alert outbox（按 session+tip 去重），保持 ride=registered，不启动注定失败的 deploy
worker_pre_dispatch_ci_gate() { # <40-hex-tip-sha>
  local tip="$1" out="" st="" detail="" res="${RESOURCE:-deploy:selfhost}"
  worker_ci_precheck_applicable || return 0
  out="$(worker_sha_ci_status "$tip")"
  IFS=$'\t' read -r st detail <<<"$out"
  case "$st" in
    success)
      if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
        lease_expire_stale_pending_alerts "$tip" 1
      fi
      wlog "✓ [ci-gate] tip ${tip:0:12} 全部必需 CI 已绿灯: $detail"
      return 0
      ;;
    pending)
      if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
        lease_expire_stale_pending_alerts "$tip" 1
      fi
      wlog "⏳ [ci-gate] tip ${tip:0:12} CI 仍在运行/排队 ($detail)，保持 ride=registered，不建 train、不误判失败，下 30s tick 重查"
      return 1
      ;;
    pending_timeout)
      if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
        lease_expire_stale_pending_alerts "$tip" 0
      fi
      wlog "⚠ [ci-gate] tip ${tip:0:12} CI pending 超出宽限 ($detail；区别于终态红，保持 ride=registered 暂不发车)"
      if declare -F lease_sql >/dev/null 2>&1; then
        local rid="" hour="" targets=""
        hour="$(lease_sql "SELECT strftime('%Y%m%d%H','now');" 2>/dev/null || date -u +%Y%m%d%H)"
        if declare -F lease_select_failure_target_ids >/dev/null 2>&1; then
          targets="$(lease_select_failure_target_ids "$res" "$tip" 2>/dev/null || true)"
        else
          targets="$(lease_sql "SELECT id FROM lease WHERE resource='$(lease_q "$res")' AND status='registered' AND mode='ride';" 2>/dev/null || true)"
        fi
        while read -r rid; do
          [[ -n "$rid" ]] || continue
          _worker_enqueue_ci_gate_alert "$rid" "lease:${rid}:ci-pending-timeout:${tip}:${hour}" \
            "⏰ [CI pending 超时提醒] tip ${tip:0:12} 必需 CI 仍处于 pending 状态（未报终态失败）：${detail}。你的 ride(${rid}) 仍保持 registered 排队，绿灯后自动发车。" \
            "lease:%:ci-pending-timeout:${tip}:${hour}"
        done <<<"$targets"
      fi
      return 1
      ;;
    failed)
      if declare -F lease_expire_stale_pending_alerts >/dev/null 2>&1; then
        lease_expire_stale_pending_alerts "$tip" 0
      fi
      wlog "✗ [ci-gate] tip ${tip:0:12} 必需 CI 终态失败 ($detail)，拒绝启动注定失败的 deploy（等待修复推送新 tip）"
      if declare -F lease_sql >/dev/null 2>&1; then
        local rid="" detail_text="${detail:-unknown}" targets=""
        if declare -F lease_select_failure_target_ids >/dev/null 2>&1; then
          targets="$(lease_select_failure_target_ids "$res" "$tip" 2>/dev/null || true)"
        else
          targets="$(lease_sql "SELECT id FROM lease WHERE resource='$(lease_q "$res")' AND status='registered' AND mode='ride';" 2>/dev/null || true)"
        fi
        while read -r rid; do
          [[ -n "$rid" ]] || continue
          _worker_enqueue_ci_gate_alert "$rid" "lease:${rid}:ci-failed:${tip}" \
            "❌ [CI 终态失败] 远端 tip ${tip:0:12} 必需 CI 终态失败（${detail_text}），列车已暂缓发车。你的 ride(${rid}) 仍保持 registered 排队，修复并推送新 tip 过绿后自动发车。" \
            "lease:%:ci-failed:${tip}"
        done <<<"$targets"
      fi
      return 1
      ;;
    *)
      wlog "⚠ [ci-gate] tip ${tip:0:12} CI 状态未知 (${st:-empty}: $detail)，暂缓发车并保持 ride=registered"
      return 1
      ;;
  esac
}

# 原子撤销/延期尚未 spawn 的 planned train（不触碰已注册 rides 与精确 policy 请求，仅解除该未派班 train 的 binding 占位）
_worker_defer_unspawned_planned_train() { # <train_id> <cur_tip> <latest_tip> <reason>
  local train_id="$1" cur_tip="$2" latest_tip="$3" reason="$4" now=""
  now="$(lease_now)"
  lease_tx <<SQL
.bail on
CREATE TEMP TABLE IF NOT EXISTS _defer_cas_guard(ok INTEGER NOT NULL CHECK(ok = 1));
DELETE FROM _defer_cas_guard;
BEGIN IMMEDIATE;
UPDATE lease
   SET result_json=json_remove(result_json,'$.releasePolicyBinding'),
       updated_at='$now'
 WHERE resource='$RESOURCE'
   AND status='registered'
   AND json_extract(COALESCE(result_json,'{}'),'$.releasePolicyBinding.trainId')='$(lease_q "$train_id")';
DELETE FROM train
 WHERE id='$(lease_q "$train_id")'
   AND status='planned'
   AND target_sha='$(lease_q "$cur_tip")'
   AND (executor_pid IS NULL OR executor_pid=0);
INSERT INTO _defer_cas_guard(ok) VALUES(changes());
$(lease_event_sql "$train_id" train-deferred "$ACTOR" "from=$cur_tip latest_tip=$latest_tip reason=$reason")
COMMIT;
SQL
}

# B5 安全 FF CAS 与三态返回（planned 阶段启动 deploy-v5-selfhost.sh 前）：
# - 设置 PLANNED_FF_OUTCOME 并返回对应退出码：
#     * unchanged (rc=0) : 远端 tip 未前进，按原 target 正常 spawn
#     * advanced  (rc=0) : 远端最新 tip 是快进后代且 CI=success，已完成工作树快进与 SQLite CAS (changes()==1)
#     * defer     (rc=10): 远端已前进到新 tip 但新 tip 非绿/不可快进/原班绑定精确源不再为 tip → 绝不 spawn 必死旧班！
#                          原子撤回未 spawn 的 planned train，完整保留 registered rides 与精确策略请求，待新 tip 绿后再排！
worker_planned_fast_forward_green_tip() { # <train_id> <tip_var_name>
  local train_id="$1" tip_var="$2" cur_tip="" latest_tip="" ev_doc=""
  local ci_out="" ci_st="" ci_detail="" head="" now="" rid rsha covered_count=0
  local -a covered_ids=()
  PLANNED_FF_OUTCOME="unchanged"
  cur_tip="${!tip_var}"
  [[ "$cur_tip" =~ ^[0-9a-f]{40}$ ]] || return 0

  git -C "$LEASE_REPO_ROOT" fetch -q origin "$LEASE_BRANCH" 2>/dev/null || true
  latest_tip="$(lease_remote_tip 2>/dev/null || true)"
  [[ -n "$latest_tip" && "$latest_tip" != "$cur_tip" ]] || return 0

  if ! git -C "$LEASE_REPO_ROOT" merge-base --is-ancestor "$cur_tip" "$latest_tip" 2>/dev/null; then
    wlog "train $train_id planned 检测到 origin tip ${latest_tip:0:12} 与 ${cur_tip:0:12} 非快进血缘，原子延期不派必死旧班"
    _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "non-ff-tip-advanced" || true
    PLANNED_FF_OUTCOME="defer"
    return 10
  fi

  # 若已绑定精确源 releasePolicy 或 allow-inflight，绝不漂移 target_sha；且远端已推进导致旧 tip 不可 prepare，原子延期保留精确请求！
  ev_doc="$(train_field "$train_id" evidence_json 2>/dev/null || true)"
  [[ -n "$ev_doc" ]] || ev_doc='{}'
  if jq -e 'type=="object" and (has("releasePolicy") or has("cutover"))' <<<"$ev_doc" >/dev/null 2>&1; then
    wlog "train $train_id 已绑定精确源 policy/inflight(${cur_tip:0:12})，但远端已前进至 ${latest_tip:0:12}，禁止漂移且原子延期保留精确策略绑定"
    _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "exact-source-policy-superseded-by-new-tip" || true
    PLANNED_FF_OUTCOME="defer"
    return 10
  fi

  # OCV5-957: Fast Lane 列车不阻塞等 CI，但若新提交命中 Full Lane 高危路径则必须延期升级为 Full Lane。
  local train_lane=""
  train_lane="$(train_field "$train_id" "COALESCE(lane,'auto')" 2>/dev/null || echo auto)"
  if [[ "$train_lane" == "fast" ]]; then
    if declare -F selfhost_classify_lane_range >/dev/null 2>&1; then
      local ff_lane=""
      ff_lane="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_range "$LEASE_REPO_ROOT" "$cur_tip" "$latest_tip" 2>/dev/null || echo full)"
      if [[ "$ff_lane" == "full" ]]; then
        wlog "train $train_id (fast) 检测到远端新 tip ${latest_tip:0:12} 命中 Full Lane 高危路径，原子延期升级为 full lane 重排"
        _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "fast-lane-escalated-to-full" || true
        PLANNED_FF_OUTCOME="defer"
        return 10
      fi
    fi
  else
    # Full / legacy auto: 仅评估远端最新实际 tip，绝不派发已非 tip 的旧班 C3！
    ci_out="$(worker_sha_ci_status "$latest_tip")"
    IFS=$'\t' read -r ci_st ci_detail <<<"$ci_out"
    if [[ "$ci_st" != "success" ]]; then
      wlog "train $train_id planned 检测到远端新 tip ${latest_tip:0:12} CI=${ci_st} (${ci_detail})，不派必死旧班 ${cur_tip:0:12}，原子延期保留 rides 待新 tip 绿后再排"
      _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "new-tip-ci-${ci_st:-unknown}" || true
      PLANNED_FF_OUTCOME="defer"
      return 10
    fi
  fi

  # 在持 deploy.lock(fd 8) 内将发版工作树快进到最新绿灯 tip
  head="$(git -C "$LEASE_REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  if [[ "$head" != "$latest_tip" ]]; then
    if ! canonical_fast_forward "$head" "$latest_tip"; then
      wlog "train $train_id planned 快进工作树到 ${latest_tip:0:12} 失败，原子延期不派必死旧班 ${cur_tip:0:12}"
      _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "worktree-ff-failed" || true
      PLANNED_FF_OUTCOME="defer"
      return 10
    fi
  fi

  # 统计期间所有被 latest_tip 覆盖的祖先 ride leases
  while IFS='|' read -r rid rsha; do
    [[ -n "$rid" && "$rsha" =~ ^[0-9a-f]{40}$ ]] || continue
    if lease_sha_contained "$rsha" "$latest_tip"; then
      covered_ids+=("$rid")
      covered_count=$((covered_count + 1))
    fi
  done < <(lease_sql "SELECT id||'|'||want_sha FROM lease WHERE resource='$RESOURCE' AND status='registered' AND mode='ride' ORDER BY seq;")

  local ids_json ev_patch ev_merge
  if (( covered_count > 0 )); then
    ids_json="$(printf '%s\n' "${covered_ids[@]}" | jq -R . | jq -cs .)"
  else
    ids_json='[]'
  fi
  now="$(lease_now)"
  ev_patch="$(jq -cn --arg from "$cur_tip" --arg to "$latest_tip" --arg at "$now" --argjson rides "$ids_json" \
    '{plannedFastForward:{from:$from,to:$to,at:$at,coveredLeaseIds:$rides}}')" || {
    _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "ev-patch-failed" || true
    PLANNED_FF_OUTCOME="defer"
    return 10
  }
  ev_merge="$(lease_json_object_merge_sql evidence_json "$ev_patch")" || {
    _worker_defer_unspawned_planned_train "$train_id" "$cur_tip" "$latest_tip" "ev-merge-failed" || true
    PLANNED_FF_OUTCOME="defer"
    return 10
  }

  # 硬 CAS 校验：UPDATE train 必须严格命中 1 行 (changes() == 1)，否则事务回滚、不写事件、不改内存 tip_var 并 defer！
  if lease_tx <<SQL
.bail on
CREATE TEMP TABLE IF NOT EXISTS _ff_cas_guard(ok INTEGER NOT NULL CHECK(ok = 1));
DELETE FROM _ff_cas_guard;
BEGIN IMMEDIATE;
UPDATE train
   SET target_sha='$(lease_q "$latest_tip")',
       evidence_json=$ev_merge,
       updated_at='$now'
 WHERE id='$(lease_q "$train_id")' AND status='planned' AND target_sha='$(lease_q "$cur_tip")';
INSERT INTO _ff_cas_guard(ok) VALUES(changes());
$(lease_event_sql "$train_id" train-fast-forward "$ACTOR" "from=$cur_tip to=$latest_tip covered_rides=$covered_count")
COMMIT;
SQL
  then
    printf -v "$tip_var" '%s' "$latest_tip"
    PLANNED_FF_OUTCOME="advanced"
    wlog "train $train_id planned 自动快进: ${cur_tip:0:12} → ${latest_tip:0:12} (远端最新 tip CI 绿灯, CAS=1, 合并覆盖祖先 rides=$covered_count)"
    return 0
  else
    wlog "train $train_id planned 快进 CAS 失败(changes()!=1 或写库失败)，回滚并原子延期不派旧班 ${cur_tip:0:12}"
    PLANNED_FF_OUTCOME="defer"
    return 10
  fi
}
