#!/usr/bin/env bash
# v5-selfhost-lane-policy.sh — OCV5-957 个人版 Fast / Full 双车道唯一权威判定库。
#
# 被 scripts/oc-selfhost-land.sh、scripts/oc-lease.sh、scripts/v5-lease-worker.sh、
# scripts/deploy-v5-selfhost.sh 共用。
#
# 规则（fail-closed）：
#   - 纯文档（*.md / *.mdx）与纯测试文件（*/__tests__/*、__tests__/*、*.test.*、*.spec.*，
#     严禁排除 *.sql / *.json / *.yml / *.yaml / 非 .test.sh 的 *.sh）允许走 fast。
#   - 其余命中以下任一高危路径模式 → full：
#       * migrations/**（含 packages/*/migrations/**、packages/commercial/src/db/migrations/** 等）
#       * packages/protocol/**
#       * package-lock.json、bun.lock（含子目录 lockfile）、claude-code-best/package.json
#       * runtime-image-pin.json（含 deploy/v5/runtime-image-pin.json）、deploy/**
#   - 其余日常功能 / UI / Bug / 脚本改动 → fast。
#   - 支持 OC_V5_SELFHOST_LANE=fast|full|auto 显式覆盖；非法值 fail-closed 报错返回 2。
#   - 商业分支锁（feat/v5-aurora-rewrite）、破坏性 DDL 硬拦截、密钥 SAST、日成本上限
#     由各调用方与底线门禁无条件强制，绝不因 fast lane 或 OC_V5_SELFHOST_LANE 绕过。

[[ -n "${__OC_V5_SELFHOST_LANE_POLICY_LOADED:-}" ]] && return 0
__OC_V5_SELFHOST_LANE_POLICY_LOADED=1

SELFHOST_LANE_LAST_REASON=""
SELFHOST_LANE_LAST_MATCHES=""

selfhost_lane_normalize() { # <raw> -> auto|fast|full (rc=2 on invalid)
  local raw="${1:-}"
  raw="$(printf '%s' "$raw" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  case "$raw" in
    ''|auto) printf 'auto\n'; return 0 ;;
    fast|full) printf '%s\n' "$raw"; return 0 ;;
    *)
      echo "✗ 非法 selfhost 车道值: '${1:-}' (仅支持 auto|fast|full)" >&2
      return 2
      ;;
  esac
}

selfhost_is_commercial_branch() { # <branch-or-ref> -> rc=0 if commercial branch (forbidden)
  local br="${1:-}"
  case "$br" in
    feat/v5-aurora-rewrite|refs/heads/feat/v5-aurora-rewrite|origin/feat/v5-aurora-rewrite|refs/remotes/origin/feat/v5-aurora-rewrite)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# 给定仓库相对路径，判定是否必须走 Full Lane（返回 0 = 命中高危路径需 full；返回 1 = fast 允许）。
selfhost_path_requires_full_lane() { # <repo-relative-path>
  local p="${1:-}"
  p="${p#./}"
  [[ -n "$p" ]] || return 1

  # 纯文档与纯测试文件不进入生产运行时，也不改变迁移/协议线缆/部署配置；
  # 显式守护 *.sql（即使命名含 .test.sql 或位于 __tests__ 下也绝不豁免），
  # 且不豁免 .json / .yml / .yaml / 非 .test.sh 的 .sh 等生产配置。
  case "$p" in
    *.sql)
      ;;
    *.md|*.mdx|*/__tests__/*|__tests__/*|*.test.ts|*.test.tsx|*.test.js|*.test.mjs|*.test.cjs|*.test.sh|*.test.py|*.spec.ts|*.spec.tsx|*.spec.js|*.spec.mjs)
      return 1 ;;
  esac

  case "$p" in
    migrations/*|*/migrations/*)
      return 0 ;;
    packages/protocol|packages/protocol/*)
      return 0 ;;
    package-lock.json|*/package-lock.json)
      return 0 ;;
    bun.lock|*/bun.lock)
      return 0 ;;
    claude-code-best/package.json)
      return 0 ;;
    runtime-image-pin.json|*/runtime-image-pin.json)
      return 0 ;;
    deploy/*)
      return 0 ;;
    *)
      return 1 ;;
  esac
}

# 判定一组文件路径（位置参数，或无参 / "-" 时从 stdin 逐行读取）应走 fast 还是 full。
# stdout: fast | full
# 附带更新 SELFHOST_LANE_LAST_REASON 与 SELFHOST_LANE_LAST_MATCHES（调用方若在子 shell 调则只看 stdout）。
selfhost_classify_lane_files() { # [path1 path2 ...] or stdin when no args / "-"
  local env_lane=""
  SELFHOST_LANE_LAST_REASON=""
  SELFHOST_LANE_LAST_MATCHES=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  local -a paths=()
  if [[ $# -eq 0 || ( $# -eq 1 && "$1" == "-" ) ]]; then
    local line=""
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      [[ -n "$line" ]] && paths+=("$line")
    done
  else
    local arg=""
    for arg in "$@"; do
      [[ -n "$arg" ]] && paths+=("$arg")
    done
  fi

  local p="" first_match="" matches=""
  for p in "${paths[@]}"; do
    if selfhost_path_requires_full_lane "$p"; then
      [[ -n "$first_match" ]] || first_match="$p"
      matches="${matches:+${matches}$'\n'}${p}"
    fi
  done

  if [[ -n "$first_match" ]]; then
    SELFHOST_LANE_LAST_REASON="high-risk-path:${first_match}"
    SELFHOST_LANE_LAST_MATCHES="$matches"
    printf 'full\n'
    return 0
  fi

  SELFHOST_LANE_LAST_REASON="default-fast"
  printf 'fast\n'
  return 0
}

# 判定 git 仓库内 <base>..<head> diff 应走 fast 还是 full。
# 无法可靠获取 diff 时 fail-closed 返回 full。
selfhost_classify_lane_range() { # <repo> <base> <head>
  local repo="${1:-}" base="${2:-}" head="${3:-}" env_lane=""
  SELFHOST_LANE_LAST_REASON=""
  SELFHOST_LANE_LAST_MATCHES=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  if [[ -z "$repo" || ! -d "$repo" || -z "$base" || -z "$head" ]]; then
    SELFHOST_LANE_LAST_REASON="fail-closed:missing-range-args"
    printf 'full\n'
    return 0
  fi

  local -a g=(env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory 'GIT_CONFIG_VALUE_0=*' git -C "$repo")
  if ! "${g[@]}" rev-parse --verify --quiet "${base}^{commit}" >/dev/null 2>&1 \
     || ! "${g[@]}" rev-parse --verify --quiet "${head}^{commit}" >/dev/null 2>&1; then
    SELFHOST_LANE_LAST_REASON="fail-closed:unresolvable-commits"
    printf 'full\n'
    return 0
  fi

  local diff_out=""
  if ! diff_out="$("${g[@]}" diff --no-renames --name-only "$base" "$head" 2>/dev/null)"; then
    SELFHOST_LANE_LAST_REASON="fail-closed:git-diff-error"
    printf 'full\n'
    return 0
  fi

  if [[ -z "$diff_out" ]]; then
    SELFHOST_LANE_LAST_REASON="empty-diff-fast"
    printf 'fast\n'
    return 0
  fi

  local lane=""
  lane="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_files - <<<"$diff_out")" || return $?
  if [[ "$lane" == full ]]; then
    local first_hit=""
    while IFS= read -r line; do
      if selfhost_path_requires_full_lane "$line"; then
        first_hit="$line"
        break
      fi
    done <<<"$diff_out"
    SELFHOST_LANE_LAST_REASON="high-risk-path:${first_hit:-diff}"
  else
    SELFHOST_LANE_LAST_REASON="default-fast"
  fi
  printf '%s\n' "$lane"
  return 0
}

# 统一解析有效车道：
#   1. 若环境 OC_V5_SELFHOST_LANE 显式为 fast|full，直接生效（非法值返回 2）；
#   2. 否则若 requested_lane 显式为 fast|full，采用之；
#   3. 否则（auto）按 <repo> <base> <head> 真实 diff 分类。
selfhost_resolve_effective_lane() { # <requested_lane> <repo> <base> <head>
  local req_raw="${1:-auto}" repo="${2:-}" base="${3:-}" head="${4:-}"
  local env_lane="" req_lane=""

  if [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    env_lane="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || return 2
    if [[ "$env_lane" == fast || "$env_lane" == full ]]; then
      SELFHOST_LANE_LAST_REASON="env:OC_V5_SELFHOST_LANE=${env_lane}"
      printf '%s\n' "$env_lane"
      return 0
    fi
  fi

  req_lane="$(selfhost_lane_normalize "$req_raw")" || return 2
  if [[ "$req_lane" == fast || "$req_lane" == full ]]; then
    SELFHOST_LANE_LAST_REASON="explicit:${req_lane}"
    printf '%s\n' "$req_lane"
    return 0
  fi

  selfhost_classify_lane_range "$repo" "$base" "$head"
}

# 解析是否启用全量历史治理/并行门（1=显式全量历史门，0=默认 P0 精简保命门）。
# 注意：Full Lane 负责前置 GH Actions CI 绿门 + 45s 防抖 + 完整外部金丝雀验收，不复活 P0 已废除的 A0/Arch Steward/棘轮门。
selfhost_lane_uses_full_gates() {
  printf '%s\n' "${V5_SELFHOST_FULL_GOVERNANCE_GATES:-0}"
}

# OCV5-957: Fast Lane 跳过前置 GitHub Actions 阻塞等待（改为 Post-push 异步巡检），
# 同时 100% 保留 Governor/日成本熔断/商业分支锁/破坏性 DDL 爆破半径/保留集预检与禁止 OC_V5_SKIP_CI_GATE=1 绕过。
v5_selfhost_wrap_ci_green_for_fast_lane() {
  if declare -F v5_selfhost_verify_ci_green >/dev/null 2>&1; then
    local _orig_v5_ci_green_fn=""
    _orig_v5_ci_green_fn="$(declare -f v5_selfhost_verify_ci_green)"
    eval "${_orig_v5_ci_green_fn/v5_selfhost_verify_ci_green/_v5_selfhost_verify_ci_green_full}"
    v5_selfhost_verify_ci_green() { # <40-hex-sha>
      local sha="$1"
      if [[ "${SELFHOST_EFFECTIVE_LANE:-}" == "fast" && "${OC_V5_SKIP_CI_GATE:-0}" != 1 ]]; then
        log "  · [ci-green] fast lane 跳过前置 GitHub Actions 阻塞等待 (${sha:0:12}; 改为 post-push 异步巡检，商业分支/DDL/成本熔断/SAST 仍硬阻断)"
        tsum_note ciGreen "fast-lane-async:${sha:0:12}" 2>/dev/null || :
        return 0
      fi
      _v5_selfhost_verify_ci_green_full "$@"
    }
  fi
}

# OCV5-957: 解析本次 deploy/cutover 的有效车道（fast|full），并导出 OC_V5_SELFHOST_LANE。
# 优先级：CLI --lane=fast|full > 环境变量 OC_V5_SELFHOST_LANE=fast|full > live..target diff 自动判定。
resolve_selfhost_deploy_lane() { # <target-sha>
  local target_sha="$1" live_root="" live_sha="" lane=""
  if [[ "${SELFHOST_LANE_ARG:-}" == fast || "${SELFHOST_LANE_ARG:-}" == full ]]; then
    lane="$SELFHOST_LANE_ARG"
  elif [[ -n "${OC_V5_SELFHOST_LANE:-}" ]]; then
    local norm_env=""
    norm_env="$(selfhost_lane_normalize "$OC_V5_SELFHOST_LANE")" || die "非法 OC_V5_SELFHOST_LANE=${OC_V5_SELFHOST_LANE}"
    if [[ "$norm_env" == fast || "$norm_env" == full ]]; then
      lane="$norm_env"
    fi
  fi
  if [[ -z "$lane" ]]; then
    if [[ -L "${MASTER_LIVE_LINK:-}" ]]; then
      live_root="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
      if [[ -n "$live_root" && -f "$live_root/.complete" ]]; then
        live_sha="$(jq -er '.sourceCommit | select(test("^[0-9a-f]{40}$"))' "$live_root/.complete" 2>/dev/null || true)"
      fi
    fi
    lane="$(OC_V5_SELFHOST_LANE="" selfhost_classify_lane_range "$REPO_ROOT" "$live_sha" "$target_sha" 2>/dev/null || echo full)"
  fi
  SELFHOST_EFFECTIVE_LANE="$lane"
  export OC_V5_SELFHOST_LANE="$lane"
  if [[ "$lane" == "full" ]]; then
    export V5_SELFHOST_GATE_RECEIPT_CONSUME="${V5_SELFHOST_GATE_RECEIPT_CONSUME:-1}"
  fi
  tsum_note lane "$lane" 2>/dev/null || :
  log "  ✓ [lane] 有效车道=${SELFHOST_EFFECTIVE_LANE} (graceful_drain=${SELFHOST_GRACEFUL_DRAIN:-1}, old_slot_warm=${SELFHOST_OLD_SLOT_WARM_SEC:-300}s, receipt_consume=${V5_SELFHOST_GATE_RECEIPT_CONSUME:-auto})"
}

# OCV5-957: Fast Lane 本地确定性验收（替代 3.5 分钟外部 LLM 金丝雀 C3）。
# 校验项：/healthz(200 + ok + controlPlaneEnabled + leader) + GET /(200 + oc-build 匹配)
#       + 15s 进程存活与 0 5xx 稳定性观察；任一失败立即返回非 0 触发 0.1s 自动秒退旧槽！
fast_lane_deterministic_smoke_gate() { # <candidate-release>
  local rel="$1" expected_build="" base_url="" soak_sec="" poll_sec=""
  local started now elapsed probes=0 first_pid="" cur_pid="" check_pid=""
  local hz_raw="" hz_code="" hz_body="" spa_raw="" spa_code="" spa_body="" got_build=""

  expected_build="$(dist_oc_build "$rel")"
  [[ -n "$expected_build" ]] || { cutover_fail "fast-lane smoke: release dist 缺 oc-build"; return 1; }

  base_url="${OC_V5_FAST_SMOKE_BASE_URL:-http://127.0.0.1:${V5_PORT}}"
  soak_sec="${OC_V5_FAST_SMOKE_SOAK_SEC:-15}"
  poll_sec="${OC_V5_FAST_SMOKE_POLL_SEC:-3}"
  [[ "$soak_sec" =~ ^(0|[1-9][0-9]*)$ ]] || soak_sec=15
  [[ "$poll_sec" =~ ^[1-9][0-9]*$ ]] || poll_sec=3
  check_pid="${OC_V5_FAST_SMOKE_CHECK_PID:-}"

  cutover_clog "  ⚡ [fast-lane] 启动本地确定性验收: /healthz + oc-build=${expected_build} + ${soak_sec}s 进程存活 0 5xx 校验（跳过 3.5 分钟外部 LLM 金丝雀 C3）"
  tsum_mark F.fast-deterministic 2>/dev/null || :

  started="$(date +%s)"
  while :; do
    probes=$((probes + 1))

    if [[ -n "$check_pid" ]] && ! kill -0 "$check_pid" 2>/dev/null; then
      cutover_fail "fast-lane smoke: 进程存活校验失败(pid=${check_pid} 在第 ${probes} 次探测时已退出)"
      return 1
    fi

    hz_raw="$(curl -sS --max-time 5 -w $'\n%{http_code}' "${base_url}/healthz" 2>/dev/null || printf '\n000')"
    hz_code="${hz_raw##*$'\n'}"
    hz_body="${hz_raw%$'\n'*}"
    if [[ "$hz_code" =~ ^5[0-9][0-9]$ ]]; then
      cutover_fail "fast-lane smoke: /healthz 返回 5xx (http=${hz_code}, probe=${probes})"
      return 1
    fi
    if [[ "$hz_code" != "200" ]]; then
      cutover_fail "fast-lane smoke: /healthz 状态异常 (http=${hz_code}, probe=${probes})"
      return 1
    fi
    if ! printf '%s' "$hz_body" | jq -e '.ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state=="leader"' >/dev/null 2>&1; then
      cutover_fail "fast-lane smoke: /healthz 负载未达 ok+controlPlaneEnabled+leader (probe=${probes})"
      return 1
    fi
    cur_pid="$(printf '%s' "$hz_body" | jq -r '.pid // empty' 2>/dev/null || true)"
    if [[ -n "$cur_pid" ]]; then
      if [[ -z "$first_pid" ]]; then
        first_pid="$cur_pid"
      elif [[ "$cur_pid" != "$first_pid" ]]; then
        cutover_fail "fast-lane smoke: 进程在观察期内发生崩溃重启 (pid ${first_pid} -> ${cur_pid}, probe=${probes})"
        return 1
      fi
    fi

    spa_raw="$(curl -sS --max-time 5 -w $'\n%{http_code}' "${base_url}/" 2>/dev/null || printf '\n000')"
    spa_code="${spa_raw##*$'\n'}"
    spa_body="${spa_raw%$'\n'*}"
    if [[ "$spa_code" =~ ^5[0-9][0-9]$ ]]; then
      cutover_fail "fast-lane smoke: GET / 返回 5xx (http=${spa_code}, probe=${probes})"
      return 1
    fi
    if [[ "$spa_code" != "200" ]]; then
      cutover_fail "fast-lane smoke: GET / 状态异常 (http=${spa_code}, probe=${probes})"
      return 1
    fi
    got_build="$(printf '%s' "$spa_body" | grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
    if [[ "$got_build" != "$expected_build" ]]; then
      cutover_fail "fast-lane smoke: GET / oc-build=${got_build:-<empty>} 不等于 release dist ${expected_build} (probe=${probes})"
      return 1
    fi

    now="$(date +%s)"
    elapsed=$((now - started))
    if (( elapsed >= soak_sec )); then
      break
    fi
    local remain=$((soak_sec - elapsed))
    local sleep_s="$poll_sec"
    (( remain < sleep_s )) && sleep_s="$remain"
    sleep "$sleep_s"
  done

  tsum_note smokeMode "fast-deterministic" 2>/dev/null || :
  tsum_note fastSmokeProbes "$probes" 2>/dev/null || :
  cutover_clog "  ✓ [fast-lane] 本地确定性验收通过: /healthz + oc-build=${expected_build} + ${soak_sec}s 进程存活 0 5xx (probes=${probes})"
  return 0
}

selfhost_deploy_usage() {
  cat <<'EOF'
用法: scripts/deploy-v5-selfhost.sh --preflight|--bootstrap|--deploy|--build-master-only|--cutover|--rollback|--smoke|--status [--dry-run] [--force-env] [--allow-dirty] [--platform-from-head] [--force-npm-ci] [--release=PATH] [--lane=auto|fast|full]

日常发布(另一位 agent 请看这里):
  scripts/deploy-v5-selfhost.sh --deploy
  scripts/deploy-v5-selfhost.sh --deploy --allow-dirty --platform-from-head

  --preflight           只读硬门(残留/端口/密钥/个人版)。任何一条不满足即非 0 退出
  --bootstrap           仅首次安装。本机已有 live symlink / env 时请改用 --deploy
  --deploy              --platform-from-head 时先无锁 prepare、再持锁 flip;否则保持旧锁边界。构建不可变 master release(staging 内 vite)+容器制品,再走 --cutover 同一套翻转状态机
  --prepare             --target-sha=SHA: 无 deploy.lock 构建并封存三面制品;不登记列车、不改 live
  --prewarm-artifacts   idle worker 专用:锁外预热 tip 制品,不建列车/不切 live
  --build-master-only   只建一份不可变 master rel-*(不迁库/不装 unit/不切 symlink/不重启)
  --cutover             手动逃生:已有 rel-* 时只做翻转(静态门+迁移门+备份+survivor+装 unit+symlink+重启+smoke)
  --rollback            退回 .prev-release 及它当时的运行四元组(一次一步;不跑迁移、不回滚 schema;
                        上一版之后有破坏性迁移、history 血缘断开、制品已回收时拒绝)。走同一套 joint
                        状态机与门禁,登记 manual train;先 --rollback --dry-run 看计划
  --smoke               只读健康检查(含个人版回归;live 存在时比对 release dist oc-build)
  --status              打印当前状态(含 live / .prev-release / 四元组)
  --dry-run             与上述组合:打印将执行的命令,不改任何东西
  --release=PATH        仅配合 --cutover:指定候选 rel-* 绝对路径(默认=sourceCommit 等于 HEAD 的最新完整 release)
  --allow-inflight      仅selfhost正式列车的精确源授权:跳过600s空闲检查,接受在途回合中断;其余门不变
  --allow-dirty         仅配合 --deploy:工作区有未提交改动时仍部署(默认拒绝,防脏 platform 进全员容器)
  --platform-from-head  仅配合 --deploy/--bootstrap:平台 bundle 从 git archive 取已提交的 platform-runtime(默认仍拷工作树)
  --resume-release-policy --lease-train=ID --target-sha=SHA
                        仅核对/补齐同 operation 历史与验收;不切应用流量、不重启 master/egress,
                        finalizer 可补齐独立采样器;未知现场保持阻塞
  --restore-host-memory 仅与上述 resume 同用:由原 operation 回执选择首次 snapshot,
                        只恢复独立采样器;保留应用 hold,返回79,不继续 forward 或写成功
  --lease-train=ID --target-sha=SHA
                        仅配合 --deploy:由 v5-lease-worker 发车时传入;HEAD 必须精确等于 SHA,否则拒绝。
                        人工直跑 --deploy 会自动登记 manual train(有 open train 时拒绝并行发布)。见 scripts/oc-lease.sh
  --lane=auto|fast|full 个人版双车道(OCV5-957;也可通过 OC_V5_SELFHOST_LANE 传入):
                        fast = 3 道秒级硬门 + 本地确定性验收(/healthz + oc-build + 15s 进程存活 0 5xx，跳过外部 LLM 金丝雀 C3)；
                        full = 全量门 + 默认启用 CI 签名门禁回执消费(V5_SELFHOST_GATE_RECEIPT_CONSUME=1，未命中安全降级本地) + 完整金丝雀
  break-glass (仅宿主机 root): /opt/openclaude/harness-gate/control/{ci,trailer}-breakglass-<40hex> (禁止环境变量绕过)
  --force-env           仅配合 --bootstrap:覆盖已存在的 env 文件
  --force-npm-ci        配合 --build-master-only 或 --deploy:跳过硬链,在 staging 内冷装
  --p0-web --target-sha=SHA
                        P0 纯前端热修(OCV5-489):只换前端构建目录,不重启 master/不动 runtime。相对 live
                        只改前端静态面才放行;切换后握手+UI 门 C1+C2,失败自动切回。构建在锁外,切换持锁
  --p0-web-revert       切回上一份前端构建目录(秒级,不重启)
  --p0-web-status       打印 overlay 指针、生效的 P0-Web sourceCommit 与最近 history

脏工作树三面:
  master live     = git archive HEAD → 脏文件不会上线
  runtime-release = git archive HEAD → 脏文件不会进容器 bind
  platform bundle = 默认拷工作树(可能带脏);加 --platform-from-head 则干净
  别人在树上改文件时推荐: --deploy --allow-dirty --platform-from-head

  写路径(--deploy/--bootstrap/--build-master-only/--cutover,非 dry-run)会在 /run/openclaude-v5-selfhost/deploy.lock 上排队等锁,默认 2400s。
  覆盖: OC_V5_SELFHOST_DEPLOY_LOCK / OC_V5_SELFHOST_DEPLOY_LOCK_WAIT / OC_V5_SELFHOST_DEPLOY_LOCK_POLL
  覆盖路径同样校验(普通文件、root 所有、目录非世界可写、拒绝跟随符号链接)。

示例:
  scripts/deploy-v5-selfhost.sh --deploy
  scripts/deploy-v5-selfhost.sh --deploy --allow-dirty --platform-from-head
  scripts/deploy-v5-selfhost.sh --build-master-only
  scripts/deploy-v5-selfhost.sh --cutover --dry-run
  scripts/deploy-v5-selfhost.sh --rollback --dry-run
  scripts/deploy-v5-selfhost.sh --cutover --release=/opt/openclaude/openclaude-v5-selfhost-releases/rel-...
  scripts/deploy-v5-selfhost.sh --smoke
EOF
}
