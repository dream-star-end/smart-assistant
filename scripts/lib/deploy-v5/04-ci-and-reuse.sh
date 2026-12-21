# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (04-ci-and-reuse.sh); do not execute directly.

ci_same_tree_candidate_shas() { # <target-sha>
  local sha="$1" tree cand ct seen=""
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || return 0
  tree="$(git -C "$REPO_ROOT" rev-parse "${sha}^{tree}" 2>/dev/null)" || return 0
  [[ "$tree" =~ ^[0-9a-f]{40}$ ]] || return 0
  while IFS= read -r cand; do
    [[ "$cand" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$cand" != "$sha" ]] || continue
    [[ " $seen " == *" $cand "* ]] && continue
    ct="$(git -C "$REPO_ROOT" rev-parse "${cand}^{tree}" 2>/dev/null)" || continue
    [[ "$ct" == "$tree" ]] || continue
    seen+=" $cand"
    printf '%s\n' "$cand"
  done < <(
    git -C "$REPO_ROOT" rev-parse "${sha}^@" 2>/dev/null
    git -C "$REPO_ROOT" rev-list --max-count=40 HEAD 2>/dev/null
  )
  # Squash-merged PRs: pull head.sha via GitHub API; do not require local tree pre-match
  # because pull_request CI tests the GitHub merge commit whose tree is verified byte-for-byte
  # against target_tree via the ci-tested-tree artifact in commercial_verify_same_tree_ci_evidence.
  while IFS= read -r cand; do
    [[ "$cand" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "$cand" != "$sha" ]] || continue
    [[ " $seen " == *" $cand "* ]] && continue
    seen+=" $cand"
    printf '%s\n' "$cand"
  done < <(_ci_gh_api_retry "repos/{owner}/{repo}/commits/${sha}/pulls" 2>/dev/null \
    | jq -r --arg sha "$sha" '.[]? | select(.merged_at != null and (.merge_commit_sha == null or .merge_commit_sha == "" or .merge_commit_sha == $sha)) | .head.sha // empty' 2>/dev/null || true)
}

# ══════════ 部署与 CI 绿的机械绑定(2026-07-26;审计 9)══════════
# 背景:`grep -n "gh run|gh api|check-runs|conclusion" scripts/deploy-v5.sh` 此前**零命中** ——
# 分支保护只管「能不能合进 canonical」,完全不管「部署的是哪个 commit」。仓内已有走 hotfix
# 分支绕过 CI 直接部署的先例(2026-07-17 kimi-k3 上线)。本门把两者机械绑定:即将被 build 成
# release 的那个 commit,其**必需** check 必须全 success,否则要显式 --allow-unverified-ci 并记账。
#
# 判定口径故意只认 required_status_checks.contexts(分支保护的权威必需集),不把可选/实验 job
# 的红当成阻断 —— 否则一个 flaky 可选 job 就能卡死正常发布。
CI_PROTECTED_BRANCH="${CI_PROTECTED_BRANCH:-feat/v5-aurora-rewrite}"

_gh_api() { env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy gh api "$@"; }
assert_ci_green_for_source_commit() { # <full sha>
  local sha="$1" required missing="" pending="" bad="" unverifiable=""
  local ctx evidence_sha waited poll_budget poll_iv
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "✗ CI 门:source commit 非法:$sha" >&2; return 1; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 校验 $sha 的 required checks(分支保护 $CI_PROTECTED_BRANCH 的 contexts)全 success"
    echo "  [dry-run] flake ledger record $sha"
    return 0
  fi
  # 【绝不挡住止血】dx-declared emergency containment lane 天然是「CI 还没跑完就要上」的场景,
  # 它已有更强的独立约束(canonical clean + exact HEAD + 已 push 到 origin + dx 审批证据 +
  # emergency_containment_debts 阻断后续所有普通发布)。在这里再加一道 CI 门只会把止血拦死。
  if [[ -n "$EMERGENCY_INCIDENT" ]]; then
    echo "  · dx-declared emergency containment lane:跳过 CI 绿门(止血优先;containment debt 已阻断后续普通发布)"
    return 0
  fi
  echo "── CI 绿门:$sha 的必需 check 必须全 success ──"

  # GitHub 5xx/网络失败必须整次作废,禁止 `cmd || true` 留下部分 stdout 再当成 check 名。
  _ci_gh_api_retry() {
    local attempt=1 max delay=2 out rc
    max="${OC_V5_CI_GH_RETRIES:-3}"
    [[ "$max" =~ ^[1-9][0-9]*$ ]] || max=3
    (( max > 6 )) && max=6
    while (( attempt <= max )); do
      rc=0
      out="$(_gh_api "$@" 2>/dev/null)" || rc=$?
      if (( rc == 0 )); then
        printf '%s\n' "$out"
        return 0
      fi
      echo "  · GitHub API rc=$rc attempt=$attempt/$max" >&2
      if (( attempt == max )); then
        return 1
      fi
      sleep "$delay"
      delay=$(( delay * 2 ))
      (( delay > 8 )) && delay=8
      attempt=$(( attempt + 1 ))
    done
    return 1
  }

  # 对 $1=sha 比对 required contexts。拆 pending(in_progress|queued|waiting) 与真红。
  # 成功查询但缺页/失败 → unverifiable,绝不把错误 JSON 写进 missing。
  _ci_eval_required_checks() {
    local sha="$1" runs line name status conclusion
    missing=""; pending=""; bad=""
    local runs_err=""
    runs="$(_ci_gh_api_retry --paginate "repos/{owner}/{repo}/commits/$sha/check-runs" \
      --jq '.check_runs[] | [.name, .status, (.conclusion // "")] | @tsv')" || runs_err=1
    if [[ -n "$runs_err" ]]; then
      unverifiable="commit $sha 的 check-runs 查询失败(GitHub 5xx/网络;未采信部分页)"
      return 0
    fi
    if [[ -z "$runs" ]]; then
      unverifiable="commit $sha 上查不到任何 check-run(未 push?未触发 CI?)"
      return 0
    fi
    unverifiable=""
    while IFS= read -r ctx; do
      [[ -n "$ctx" ]] || continue
      line="$(awk -F'\t' -v n="$ctx" '$1==n{print; exit}' <<<"$runs")"
      if [[ -z "$line" ]]; then missing="$missing $ctx"; continue; fi
      IFS=$'\t' read -r name status conclusion <<<"$line"
      if [[ "$status" != completed ]]; then
        case "$status" in
          in_progress|queued|waiting) pending="$pending $ctx(status=$status)" ;;
          *) bad="$bad $ctx(status=$status)" ;;
        esac
      # skipped 不算绿:v5-ci.yml 在合并后 push 上会按 same-tree 证据跳过全部 job(2026-10-08),
      # 被构建 commit 上的 required check 因此可能是 skipped。那不是这次 commit 自己的绿证据 ——
      # 走下方 same-tree 复用,由本门自己核对父提交的 tree 与 required check。
      elif [[ ! "$conclusion" =~ ^(success|neutral)$ ]]; then
        bad="$bad $ctx(conclusion=$conclusion)"
      fi
    done <<<"$required"
  }

  _ci_same_tree_candidate_shas() {
    ci_same_tree_candidate_shas "$sha"
  }

  _ci_accept_green() {
    local why="$1"
    echo "  ✓ required checks 全绿($why; $(tr '\n' ' ' <<<"$required"))"
    clear_gate_waiver ci-verification
    # OCV5-119 observe-only: must not change this function's return value.
    bash "$REPO_ROOT/scripts/v5-ci-flake-ledger.sh" record "$sha" || echo "⚠ flake ledger record failed (non-fatal)"
  }

  if ! required="$(_ci_gh_api_retry "repos/{owner}/{repo}/branches/$(printf '%s' "$CI_PROTECTED_BRANCH" | sed 's|/|%2F|g')/protection/required_status_checks" --jq '.contexts[]')"; then
    unverifiable="无法取得分支保护的 required contexts(GitHub 5xx/gh 未装/未认证/无权限/网络不通)"
    required=""
  elif [[ -z "$required" ]]; then
    unverifiable="无法取得分支保护的 required contexts(gh 未装/未认证/无权限/网络不通)"
  fi

  if [[ -z "$unverifiable" ]]; then
    _ci_eval_required_checks "$sha"
    if [[ -z "$unverifiable" && -z "$missing" && -z "$pending" && -z "$bad" ]]; then
      _ci_accept_green "commit=$sha"
      return 0
    fi

    # 同 tree 复用(OCV5-962 B1):与 ci-same-tree-evidence.sh 共用证据规则——必须核验
    # 候选父/PR 的最新 pull_request run 为 completed/success、ci-tested-tree 证明
    # tested_tree == target_tree 且 coverage=full(绑定 run/attempt),且该 run/attempt 的
    # 全部 required jobs 均 completed 且 success|neutral。裁剪 PR(coverage=filtered)绝不放行。
    {
      local saved_un="$unverifiable" saved_missing="$missing" saved_pending="$pending" saved_bad="$bad"
      while IFS= read -r evidence_sha; do
        [[ "$evidence_sha" =~ ^[0-9a-f]{40}$ ]] || continue
        if commercial_verify_same_tree_ci_evidence "$sha" "$evidence_sha" "$required"; then
          echo "  · same-tree 复用 CI 证据:evidence=$evidence_sha tree=$(git -C "$REPO_ROOT" rev-parse --short "${sha}^{tree}")"
          _ci_accept_green "same-tree evidence=$evidence_sha"
          return 0
        fi
      done < <(_ci_same_tree_candidate_shas)
      unverifiable="$saved_un"; missing="$saved_missing"; pending="$saved_pending"; bad="$saved_bad"
    }

    # in_progress/尚未建 run:有界轮询本 SHA,超时不假装绿。真红不轮询。
    if [[ -z "$bad" && ( -n "$pending" || -n "$missing" || -n "$unverifiable" ) ]]; then
      poll_budget="${OC_V5_CI_GREEN_POLL_SECONDS:-1200}"
      poll_iv="${OC_V5_CI_GREEN_POLL_INTERVAL:-20}"
      [[ "$poll_budget" =~ ^[0-9]+$ ]] || poll_budget=1200
      [[ "$poll_iv" =~ ^[1-9][0-9]*$ ]] || poll_iv=20
      (( poll_budget > 1800 )) && poll_budget=1800
      (( poll_iv > 30 )) && poll_iv=30
      if (( poll_budget > 0 )); then
        echo "  · required check 未齐(pending=${pending:-none} missing=${missing:-none} unverifiable=${unverifiable:-none});最多等 ${poll_budget}s"
        waited=0
        while (( waited < poll_budget )); do
          sleep "$poll_iv"
          waited=$(( waited + poll_iv ))
          unverifiable=""
          _ci_eval_required_checks "$sha"
          if [[ -z "$unverifiable" && -z "$missing" && -z "$pending" && -z "$bad" ]]; then
            _ci_accept_green "commit=$sha after ${waited}s poll"
            return 0
          fi
          if [[ -n "$bad" ]]; then
            echo "  · 轮询中变为真红,停止等待"
            break
          fi
          echo "  · 仍未齐 waited=${waited}s"
        done
        # 轮询后再试一次 same-tree(父提交 CI 可能刚绿;同样要求 coverage=full + run/attempt 绑定)。
        if [[ -z "$bad" ]]; then
          local saved_un="$unverifiable" saved_missing="$missing" saved_pending="$pending" saved_bad="$bad"
          while IFS= read -r evidence_sha; do
            [[ "$evidence_sha" =~ ^[0-9a-f]{40}$ ]] || continue
            if commercial_verify_same_tree_ci_evidence "$sha" "$evidence_sha" "$required"; then
              echo "  · same-tree 复用 CI 证据:evidence=$evidence_sha (after poll)"
              _ci_accept_green "same-tree evidence=$evidence_sha"
              return 0
            fi
          done < <(_ci_same_tree_candidate_shas)
          unverifiable="$saved_un"; missing="$saved_missing"; pending="$saved_pending"; bad="$saved_bad"
        fi
      fi
    fi
  fi

  echo "✗ CI 绿门未通过(commit=$sha)" >&2
  [[ -z "$unverifiable" ]] || echo "   · 证据不可得:$unverifiable" >&2
  [[ -z "$missing" ]] || echo "   · 缺失的必需 check:$missing" >&2
  [[ -z "$pending" ]] || echo "   · 仍在跑的必需 check:$pending" >&2
  [[ -z "$bad" ]] || echo "   · 未成功的必需 check:$bad" >&2
  if [[ "$ALLOW_UNVERIFIED_CI" != 1 ]]; then
    echo "   分支保护只管「合进 canonical」,不管「部署哪个 commit」—— 本门是第二道。" >&2
    echo "   先把 CI 跑绿再部署;确需带红上线(热修/CI 自身故障)用 --allow-unverified-ci(会登记 durable debt)。" >&2
    return 1
  fi
  local ci_waiver_reason="--allow-unverified-ci 放行未验证 CI 的 commit=$sha(${unverifiable:-未绿:${missing}${pending}${bad}})"
  if [[ "${MUTATION_LEASE_ACTIVE:-0}" == 1 ]]; then
    record_gate_waiver ci-verification "$ci_waiver_reason" || return 1
  else
    PENDING_CI_WAIVER_REASON="$ci_waiver_reason"
  fi
  echo "  ⚠ --allow-unverified-ci 已放行,债务将在持锁后登记;CI 恢复后重跑一次普通发布即自动销账。" >&2
  return 0
}

# B1:绿门(含 in_progress 有界轮询)在 mutation lease 外跑完,避免默认 20min 轮询焊死全局写锁。
# 本进程记 pinned SHA + 结论时间戳;持锁后 / build_release 内只做廉价复核,禁止留下完全无门路径。
CI_GREEN_PASSED_SHA=""
CI_GREEN_PASSED_AT=""

run_ci_green_gate_before_lease() { # [explicit-sha]
  local sha="${1:-}"
  if [[ -z "$sha" ]]; then
    sha="$(resolve_release_source_commit)" || return 1
  fi
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "✗ CI 绿门:无法解析发布源 commit" >&2; return 1; }
  echo "── CI 绿门(mutation lease 外):$sha ──"
  assert_ci_green_for_source_commit "$sha" || return 1
  CI_GREEN_PASSED_SHA="$sha"
  CI_GREEN_PASSED_AT="$(date +%s)"
  [[ "$CI_GREEN_PASSED_AT" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ CI 绿门:无法记录本进程结论时间戳" >&2
    return 1
  }
  echo "  ✓ CI 绿门已在 mutation lease 外通过并记入本进程(sha=$sha at=$CI_GREEN_PASSED_AT)"
}

# 廉价复核:本进程已通过绿门 ∧ pinned SHA 未漂 ∧ 工作树 clean。不重新打 GitHub。
assert_ci_green_process_local() { # <expected-sha> <ctx>
  local expected="$1" ctx="${2:-recheck}" now head_sha pinned_sha dirty
  [[ "$expected" =~ ^[0-9a-f]{40}$ ]] || { echo "✗ [$ctx] CI 绿门复核:SHA 非法:$expected" >&2; return 1; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] [$ctx] 复核本进程绿门结论(sha=$expected)"
    return 0
  fi
  if [[ -z "$CI_GREEN_PASSED_SHA" || -z "$CI_GREEN_PASSED_AT" ]]; then
    echo "✗ [$ctx] CI 绿门未在本进程通过(禁止无门进入 build_release)" >&2
    return 1
  fi
  [[ "$CI_GREEN_PASSED_SHA" == "$expected" ]] || {
    echo "✗ [$ctx] CI 绿门 pinned SHA 已漂(passed=$CI_GREEN_PASSED_SHA now=$expected)" >&2
    return 1
  }
  now="$(date +%s)"
  [[ "$now" =~ ^[1-9][0-9]*$ && "$now" -ge "$CI_GREEN_PASSED_AT" ]] || {
    echo "✗ [$ctx] CI 绿门结论时间戳不可信(at=$CI_GREEN_PASSED_AT now=$now)" >&2
    return 1
  }
  pinned_sha="$(resolve_release_source_commit)" || return 1
  [[ "$pinned_sha" == "$expected" ]] || {
    echo "✗ [$ctx] 发布源 commit 已漂(expected=$expected resolved=$pinned_sha)" >&2
    return 1
  }
  if [[ -n "${PENDING_CI_WAIVER_REASON:-}" && "${MUTATION_LEASE_ACTIVE:-0}" == 1 ]]; then
    record_gate_waiver ci-verification "$PENDING_CI_WAIVER_REASON" || return 1
    PENDING_CI_WAIVER_REASON=""
  fi
  head_sha="$(git -C "$REPO_ROOT" rev-parse HEAD)" || {
    echo "✗ [$ctx] 无法读取 checkout HEAD" >&2
    return 1
  }
  if [[ -n "${OC_V5_RELEASE_QUEUE_ID:-}" ]]; then
    git -C "$REPO_ROOT" merge-base --is-ancestor "$expected" HEAD || {
      echo "✗ [$ctx] queue pinned SHA 不再是 checkout HEAD 的祖先(HEAD=${head_sha:-<none>})" >&2
      return 1
    }
  else
    [[ "$head_sha" == "$expected" ]] || {
      echo "✗ [$ctx] checkout HEAD 已漂(HEAD=${head_sha:-<none>} pinned=$expected)" >&2
      return 1
    }
  fi
  dirty="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all 2>/dev/null || echo DIRTY)"
  [[ -z "$dirty" ]] || {
    echo "✗ [$ctx] 工作树已脏,拒绝沿用本进程绿门结论" >&2
    printf '%s\n' "$dirty" >&2
    return 1
  }
  echo "  ✓ [$ctx] CI 绿门廉价复核通过(sha=$expected at=$CI_GREEN_PASSED_AT)"
}

# --canary=<release> 的源 SHA 只能来自该 release 的可信 strong .complete。
# legacy / 短 SHA / 缺字段一律 fail-closed;--allow-unverified-ci 仍是唯一显式豁免口。
resolve_specified_canary_release_dir() {
  local requested
  [[ -n "$CANARY_RELEASE" ]] || { echo "✗ 指定 canary 未提供 CANARY_RELEASE" >&2; return 1; }
  requested="$RELEASES_ROOT/$CANARY_RELEASE"
  [[ "$CANARY_RELEASE" == /* ]] && requested="$CANARY_RELEASE"
  [[ "$requested" == /* && "$requested" != *..* ]] || {
    echo "✗ 指定 canary release 路径非法:$CANARY_RELEASE" >&2
    return 1
  }
  printf '%s\n' "$requested"
}

resolve_specified_canary_source_commit() {
  local reldir probe kind source
  reldir="$(resolve_specified_canary_release_dir)" || return 1
  probe="$(release_marker_probe "$reldir")" || {
    echo "✗ 指定 canary release 的 .complete marker 不可信/不可解析:$reldir" >&2
    return 1
  }
  IFS=$'\t' read -r kind source _ <<<"$probe"
  if [[ "$kind" == legacy ]]; then
    echo "✗ 指定 canary release 是 legacy .complete,拒绝无完整 sourceCommit 的绿门路径:$reldir" >&2
    return 1
  fi
  [[ "$kind" == strong && "$source" =~ ^[0-9a-f]{40}$ ]] || {
    echo "✗ 指定 canary release 缺完整 40-hex sourceCommit(kind=${kind:-?}):$reldir" >&2
    return 1
  }
  printf '%s\n' "$source"
}

# 指定 canary release 的廉价复核:本进程绿门戳 + marker SHA 未漂。
# 不要求 checkout HEAD==该 SHA——复用旧 release 时工作树本来就可以不等于制品源。
assert_ci_green_specified_release_local() { # <expected-sha> <ctx>
  local expected="$1" ctx="${2:-canary-recheck}" now marker_sha
  [[ "$expected" =~ ^[0-9a-f]{40}$ ]] || { echo "✗ [$ctx] 指定 canary SHA 非法:$expected" >&2; return 1; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] [$ctx] 复核指定 canary release 绿门结论(sha=$expected)"
    return 0
  fi
  if [[ -z "$CI_GREEN_PASSED_SHA" || -z "$CI_GREEN_PASSED_AT" ]]; then
    echo "✗ [$ctx] CI 绿门未在本进程通过(禁止 --canary=<release> 无门启动 candidate)" >&2
    return 1
  fi
  [[ "$CI_GREEN_PASSED_SHA" == "$expected" ]] || {
    echo "✗ [$ctx] CI 绿门 pinned SHA 已漂(passed=$CI_GREEN_PASSED_SHA now=$expected)" >&2
    return 1
  }
  now="$(date +%s)"
  [[ "$now" =~ ^[1-9][0-9]*$ && "$now" -ge "$CI_GREEN_PASSED_AT" ]] || {
    echo "✗ [$ctx] CI 绿门结论时间戳不可信(at=$CI_GREEN_PASSED_AT now=$now)" >&2
    return 1
  }
  marker_sha="$(resolve_specified_canary_source_commit)" || return 1
  [[ "$marker_sha" == "$expected" ]] || {
    echo "✗ [$ctx] 指定 canary .complete sourceCommit 已漂(expected=$expected marker=$marker_sha)" >&2
    return 1
  }
  echo "  ✓ [$ctx] 指定 canary release CI 绿门廉价复核通过(sha=$expected at=$CI_GREEN_PASSED_AT)"
}

maybe_run_ci_green_gate_for_mode() {
  local sha
  case "$MODE" in
    deploy|dist)
      run_ci_green_gate_before_lease || return 1
      ;;
    canary)
      if [[ -n "$CANARY_RELEASE" ]]; then
        sha="$(resolve_specified_canary_source_commit)" || return 1
        run_ci_green_gate_before_lease "$sha" || return 1
      else
        run_ci_green_gate_before_lease || return 1
      fi
      ;;
  esac
}

maybe_recheck_ci_green_after_lease() {
  local sha
  case "$MODE" in
    deploy|dist)
      assert_ci_green_process_local "$CI_GREEN_PASSED_SHA" "post-lease" || return 1
      ;;
    canary)
      if [[ -n "$CANARY_RELEASE" ]]; then
        sha="$(resolve_specified_canary_source_commit)" || return 1
        assert_ci_green_specified_release_local "$sha" "post-lease" || return 1
      else
        assert_ci_green_process_local "$CI_GREEN_PASSED_SHA" "post-lease" || return 1
      fi
      ;;
  esac
}

# 「这次发布的源 commit」的单一权威。
#
# 2026-07-26 角色分离:此前直接取 `rev-parse HEAD`,于是 $REPO_ROOT 这棵树同时是
# (a) 所有会话共享、随 base 不断 fast-forward 的开发 checkout,和 (b) 必须钉死在 pinned
# SHA 的发布源。两个角色冲突的后果是 release queue 的 assert 必须要求 HEAD 逐字节等于
# pinned,任何人合一个 PR 就让 active job 作废并堵住唯一 active 槽(今天真实死锁一次)。
#
# 现在:有 queue job 时,发布源 = 该 job 的 **pinned canonical SHA**;没有 queue 的
# 豁免 lane 回落 HEAD(行为不变)。git archive 按任意 sha 取源、不读工作树活状态,
# 所以开发树前进不再影响"发什么"。queue 侧 assert 相应放宽为"pinned 是 HEAD 的祖先"
# —— 两处必须成对存在:只放宽 assert 而不在这里按 pinned 取源,就等于允许发出未 pin 的代码。
resolve_release_source_commit() {
  local pinned
  if [[ -n "${OC_V5_RELEASE_QUEUE_ID:-}" ]] && [[ -x "$RELEASE_QUEUE_SCRIPT" ]]; then
    pinned="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "$OC_V5_RELEASE_QUEUE_ID" 2>/dev/null || true)"
    if [[ "$pinned" =~ ^[0-9a-f]{40}$ ]]; then
      git -C "$REPO_ROOT" cat-file -e "${pinned}^{commit}" 2>/dev/null \
        || { echo "✗ queue pinned SHA 在本地不可达:$pinned" >&2; return 1; }
      printf '%s\n' "$pinned"
      return 0
    fi
  fi
  git -C "$REPO_ROOT" rev-parse HEAD
}

# P3 canary only replaces master/web and deliberately preserves the active
# container runtime tuple.  Before it consumes emergency authorization or
# mutates deploy_state, prove that the preserved runtime/platform artifacts
# already contain every candidate change mapped to those surfaces.
p3_tuple_axis_source_commit() { # runtime-source|platform-runtime
  local surface="$1" artifact="" manifest_source="" image="" expected_id="" inspect=""
  local actual_id="" image_source="" embed_source=""
  case "$surface" in
    runtime-source) artifact="$(remote_env_get OC_RUNTIME_RELEASE)" ;;
    platform-runtime) artifact="$(remote_env_get OC_PLATFORM_BUNDLE)" ;;
    *) echo "✗ P3 tuple surface 非法:$surface" >&2; return 1 ;;
  esac
  if [[ -n "$artifact" ]]; then
    manifest_source="$(ssh "$KL_HOST" bash -s -- "$artifact" <<'REMOTE'
set -Eeuo pipefail
artifact="$1"
test -d "$artifact" && test -f "$artifact/MANIFEST.json"
jq -er '.sourceCommit | select(type == "string" and test("^[0-9a-f]{40}$"))' "$artifact/MANIFEST.json"
REMOTE
)" || {
      echo "✗ P3 无法从 $surface active artifact 读取可信 sourceCommit:$artifact" >&2
      return 1
    }
    printf '%s\n' "$manifest_source"
    return 0
  fi

  # Empty axes fall back to files baked into the immutable image.  The tag and
  # configured ID must still identify the same image.  Runtime source additionally
  # requires embed_source!=0; a slim image's source label is provenance only.
  image="$(remote_env_get OC_RUNTIME_IMAGE)"
  expected_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
  [[ -n "$image" && "$expected_id" =~ ^sha256:[0-9a-f]{64}$ ]] || {
    echo "✗ P3 $surface 空轴且 runtime image/tag identity 不完整" >&2
    return 1
  }
  inspect="$(ssh "$KL_HOST" "docker image inspect --format '{{.Id}}|{{ index .Config.Labels \"oc.runtime.source_commit\" }}|{{ index .Config.Labels \"oc.runtime.embed_source\" }}' '$image'" 2>/dev/null)" || {
    echo "✗ P3 $surface 空轴无法 inspect immutable runtime image:$image" >&2
    return 1
  }
  IFS='|' read -r actual_id image_source embed_source <<<"$inspect"
  [[ "$actual_id" == "$expected_id" && "$image_source" =~ ^[0-9a-f]{40}$ ]] || {
    echo "✗ P3 $surface baked fallback 的 image ID/sourceCommit 不可信" >&2
    return 1
  }
  if [[ "$surface" == runtime-source && ! "$embed_source" =~ ^[1-9][0-9]*$ ]]; then
    echo "✗ P3 runtime-source 空轴却没有 embedded-source image 证明(embed_source=${embed_source:-<missing>}):source label 不代表容器内源码" >&2
    return 1
  fi
  printf '%s\n' "$image_source"
}

p3_surface_plan_or_die() { # <base commit> <target commit> <label>
  local base="$1" target="$2" label="$3" plan
  if ! plan="$(node "$DEPLOY_SURFACE_CHECK" --repo "$REPO_ROOT" --base "$base" --target "$target")"; then
    echo "✗ P3 $label 生效面分类失败(fail-closed)" >&2
    return 1
  fi
  jq -e '
    (.surfaces | type == "array") and (.manual | type == "array")
    and (.matches | type == "object")
  ' >/dev/null <<<"$plan" || {
    echo "✗ P3 $label 生效面分类输出非法(fail-closed)" >&2
    return 1
  }
  if jq -e '.manual | length > 0' >/dev/null <<<"$plan"; then
    echo "✗ P3 $label 基准到 candidate 含 manual/unmatched/unsupported diff，不能证明保留 tuple 可生效:" >&2
    jq -r '.manual[0:12][] | "   · \(.path):\(.reason)"' <<<"$plan" >&2
    return 1
  fi
  printf '%s\n' "$plan"
}

resolve_web_dist_reuse_paths() { # <full-sha>
  local sha="$1" listing entry name dir pkg json deps extra
  local -A name_to_dir=() seen=()
  local -a queue=('@openclaude/web-react') dirs=() extras=()
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "  · dist 复用拒绝:SHA 非法,无法解析 web workspace 闭包" >&2; return 1; }
  listing="$(git -C "$REPO_ROOT" ls-tree -r --full-tree --name-only "$sha" -- packages)" || {
    echo "  · dist 复用拒绝:无法列出 $sha 的 packages 树" >&2
    return 1
  }
  while IFS= read -r entry; do
    [[ "$entry" == packages/*/package.json || "$entry" == packages/*/*/package.json ]] || continue
    name="$(git -C "$REPO_ROOT" show "${sha}:${entry}" | jq -er '.name | select(type=="string" and startswith("@openclaude/"))')" || continue
    name_to_dir["$name"]="${entry%/package.json}"
  done <<<"$listing"
  [[ -n "${name_to_dir['@openclaude/web-react']:-}" ]] || {
    echo "  · dist 复用拒绝:pinned SHA 找不到 @openclaude/web-react 包目录" >&2
    return 1
  }
  while ((${#queue[@]} > 0)); do
    pkg="${queue[0]}"
    queue=("${queue[@]:1}")
    [[ -z "${seen[$pkg]:-}" ]] || continue
    seen["$pkg"]=1
    dir="${name_to_dir[$pkg]:-}"
    [[ -n "$dir" ]] || { echo "  · dist 复用拒绝:无法解析 workspace 依赖 $pkg 的 packages/<dir>" >&2; return 1; }
    dirs+=("$dir")
    json="$(git -C "$REPO_ROOT" show "${sha}:${dir}/package.json")" || {
      echo "  · dist 复用拒绝:读不到 ${dir}/package.json" >&2
      return 1
    }
    deps="$(jq -r '[.dependencies,.devDependencies,.peerDependencies,.optionalDependencies] | map(select(. != null)) | add // {} | keys[]? | select(startswith("@openclaude/"))' <<<"$json")" || {
      echo "  · dist 复用拒绝:解析 ${dir}/package.json 的 @openclaude/* 依赖失败" >&2
      return 1
    }
    while IFS= read -r extra; do
      [[ -n "$extra" ]] || continue
      queue+=("$extra")
    done <<<"$deps"
  done
  ((${#dirs[@]} > 0)) || { echo "  · dist 复用拒绝:web workspace 闭包为空" >&2; return 1; }
  read -r -a extras <<<"$WEB_DIST_REUSE_ROOT_PATHS"
  for extra in "${extras[@]}"; do
    git -C "$REPO_ROOT" cat-file -e "${sha}:${extra}" || {
      echo "  · dist 复用拒绝:构建输入缺失 $extra" >&2
      return 1
    }
    dirs+=("$extra")
  done
  # 仅排除已证实不参与 packages/web-react/tsconfig.json("include":["src"]) 与 vite build 的路径。
  WEB_DIST_REUSE_TEST_EXCLUDES=(
    ':!packages/web-react/browser-tests/**'
  )
  {
    printf '%s\n' "${dirs[@]}" | awk 'NF && !seen[$0]++' | sort
    printf '%s\n' "${WEB_DIST_REUSE_TEST_EXCLUDES[@]}"
  }
}

try_reuse_web_dist() { # <staging> <current-release> <full-sha>
  local staging="$1" cur="$2" full_sha="$3" old_sha paths cand cand_sha="" matched=""
  local -a pathspecs=()
  DIST_REUSE_FROM=""; DIST_REUSE_OLD_SHA=""; DIST_REUSE_PATHS=""
  [[ "${OC_V5_DIST_REUSE:-1}" == 1 ]] || { echo "  · OC_V5_DIST_REUSE=0 → 跳过 dist 复用,全量 tsc -b && vite build" >&2; return 1; }
  [[ -n "$cur" ]] || { echo "  · dist 复用拒绝:无当前 release" >&2; return 1; }
  paths="$(resolve_web_dist_reuse_paths "$full_sha")" || return 1
  [[ -n "$paths" ]] || { echo "  · dist 复用拒绝:web 输入面路径为空" >&2; return 1; }
  mapfile -t pathspecs <<<"$paths"
  if ssh "$KL_HOST" "test -f '$cur/.complete' && test -d '$cur/packages/web-react/dist' && test -f '$cur/packages/web-react/dist/index.html'" \
    && old_sha="$(ssh "$KL_HOST" "jq -er 'select(.schema==\"oc.v5.commercial.web-dist-provenance/1\" and .viteTaskboardEnabled==\"1\") | .webDistSourceCommit | select(type==\"string\" and test(\"^[0-9a-f]{40}$\"))' '$cur/packages/web-react/.web-dist-provenance.json'" 2>/dev/null)" \
    && git -C "$REPO_ROOT" cat-file -e "${old_sha}^{commit}" 2>/dev/null; then
    if git -C "$REPO_ROOT" diff-tree --quiet -r "$old_sha" "$full_sha" -- "${pathspecs[@]}"; then
      if commercial_verify_and_copy_web_dist "$cur" "$staging" "$old_sha"; then
        matched="$cur"; cand_sha="$old_sha"
      else
        echo "  · dist 复用拒绝:当前 release dist 全树摘要校验失败 → 尝试扫描最近历史 release" >&2
      fi
    else
      echo "  · dist 复用拒绝:web workspace 闭包/lock/构建配置相对 $old_sha 有差异 → 尝试扫描最近历史 release" >&2
    fi
  else
    echo "  · dist 复用拒绝:当前 release .complete/dist 不完整或缺少可信 webDistSourceCommit → 尝试扫描最近历史 release" >&2
  fi
  if [[ -z "$matched" ]]; then
    while IFS=$'\t' read -r cand old_sha; do
      [[ -n "$cand" && "$old_sha" =~ ^[0-9a-f]{40}$ ]] || continue
      git -C "$REPO_ROOT" cat-file -e "${old_sha}^{commit}" 2>/dev/null || continue
      git -C "$REPO_ROOT" diff-tree --quiet -r "$old_sha" "$full_sha" -- "${pathspecs[@]}" || continue
      commercial_verify_and_copy_web_dist "$cand" "$staging" "$old_sha" || continue
      matched="$cand"; cand_sha="$old_sha"; break
    done < <(commercial_list_web_dist_fallback_donors "$RELEASES_ROOT" "$cur" "${RELEASES_KEEP:-6}")
  fi
  [[ -n "$matched" ]] || return 1
  DIST_REUSE_FROM="$matched"; DIST_REUSE_OLD_SHA="$cand_sha"
  DIST_REUSE_PATHS="$(printf '%s' "$paths" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  echo "  · web dist 复用自 $matched (webDistSourceCommit=$cand_sha; 比对路径: $DIST_REUSE_PATHS; VITE_TASKBOARD_ENABLED=1 硬编码未另比 env)" >&2
  return 0
}

record_dist_reuse_in_complete() { # <final-release-dir>
  local reldir="$1" paths_enc
  [[ -n "$DIST_REUSE_FROM" && "$DIST_REUSE_OLD_SHA" =~ ^[0-9a-f]{40}$ ]] || return 1
  # OCV5-962 (B4): Join space-separated paths with "|" AND %q-quote every argument inside
  # a single remote command string so OpenSSH remote shell escapes "|" and never parses a pipe.
  [[ "$DIST_REUSE_PATHS" != *"|"* ]] || { echo "✗ dist reuse paths contain delimiter" >&2; return 1; }
  paths_enc="$(printf '%s' "$DIST_REUSE_PATHS" | sed 's/ /|/g')"
  ssh "$KL_HOST" "bash -s -- $(printf '%q ' "$reldir" "$DIST_REUSE_FROM" "$DIST_REUSE_OLD_SHA" "$paths_enc")" <<'REMOTE'
set -Eeuo pipefail
reldir="$1"; from="$2"; old_sha="$3"; paths="$4"
marker="$reldir/.complete"
test -f "$marker"
tmp="${marker}.reuse.$$"
jq --arg from "$from" --arg sha "$old_sha" --arg paths "$paths" '
  .distReuse = {
    fromRelease: $from,
    fromSourceCommit: $sha,
    comparedPaths: ($paths | split("|") | map(select(length > 0))),
    viteTaskboardEnabled: "1"
  }
' "$marker" >"$tmp"
chmod 0644 "$tmp"
chown 0:0 "$tmp"
mv -f -- "$tmp" "$marker"
read -r uid gid mode < <(stat -Lc '%u %g %a' -- "$marker")
[[ "$uid" == 0 && "$gid" == 0 && "$mode" == 644 ]]
REMOTE
}


