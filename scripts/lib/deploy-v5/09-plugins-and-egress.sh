# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (09-plugins-and-egress.sh); do not execute directly.

# 2026-07-17 架构纠偏(goal 事故复盘产物):插件审批状态不再阻断平台部署。
# 插件信任的强制点在**运行时**(三表 pin + plugin-v2 验签 + 摘要派生 driver 匹配,
# 全部 fail-closed)——未审批制品在任何 release 下都没有执行入口,部署门的旧职责
# (挡住未验证候选)是纵深防御的冗余层,却把整个平台的部署/回滚锁在单个插件的
# 扫码审批后面(07-17 故障期间紧急 hotfix 与回滚双双被拦)。
# 本咨询门只判定:本次部署是否会做插件版本迁移(KP_PLUGIN_PROMOTE),以及不迁移
# 时插件是继续服务还是休眠,打印告知后放行。stdout 单行 JSON 契约 + jq 校验,
# 不依赖 tsx 退出码(fail-open 历史教训);基础设施故障(读不到状态)仍 fail-closed。
KP_PLUGIN_PROMOTE=0
knowledge_planet_plugin_advisory_gate() { # <pinned master release>
  local release="$1"
  KP_PLUGIN_PROMOTE=0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] Knowledge Planet advisory status(非阻断;判定是否做插件迁移)@ $release"
    return 0
  fi
  local source_commit output
  source_commit="$(knowledge_planet_candidate_commit)" || return 1
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    export OC_KNOWLEDGE_PLANET_SOURCE_COMMIT='$source_commit'
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts --advisory-status")" || {
    echo "✗ Knowledge Planet advisory status 执行失败(基础设施:镜像/DB/ssh)" >&2
    return 1
  }
  local line
  line="$(printf '%s\n' "$output" | grep -a '"advisory":"knowledge-planet"' | tail -1)"
  if [[ -z "$line" ]] || ! jq -e '
      .advisory == "knowledge-planet"
      and (.approvedForDeploy | type == "boolean")
      and (.handoffPresent | type == "boolean")
      and (.artifactMatchesCurrentApproved | type == "boolean")' >/dev/null 2>&1 <<<"$line"; then
    echo "✗ Knowledge Planet advisory status 输出不符合 JSON 契约:$(printf '%s' "$output" | head -c 200)" >&2
    return 1
  fi
  local approved handoff matches
  approved="$(jq -r '.approvedForDeploy' <<<"$line")"
  handoff="$(jq -r '.handoffPresent' <<<"$line")"
  matches="$(jq -r '.artifactMatchesCurrentApproved' <<<"$line")"
  if [[ "$approved" == true || "$handoff" == true ]]; then
    KP_PLUGIN_PROMOTE=1
    echo "  · Knowledge Planet:候选已审批/持有 handoff → 本次部署执行插件版本迁移段"
  elif [[ "$matches" == true ]]; then
    echo "  · Knowledge Planet:插件制品与线上已审批版本一致 → 零接触(插件不受影响继续服务;运行时按已审批版本 pin 执行)"
  else
    echo "⚠ Knowledge Planet:插件制品有改动且未验证 → 零接触部署;新 release 下该插件将 RUNTIME_UNAVAILABLE(运行时 fail-closed 拒未审批制品),直至 --verify-knowledge-planet-user=<id> 验证晋升。平台部署不因此阻断。" >&2
  fi
  return 0
}

# One-shot setup-first deploy guard. It permits exactly the currently signed
# platform v1.0 predecessor, identical encrypted browser-account semantics,
# exact active installs, and zero persisted accounts. The post phase repeats
# the proof after the old gateway process has drained while the listing gate is
# still closed, so a late QR completion cannot race the source cutover.
knowledge_planet_plugin_assert_setup_first_safe() { # <pinned master release> <pre|post>
  local release="$1" phase="$2"
  KNOWLEDGE_PLANET_SETUP_VERSION_ID=""
  [[ "$phase" == pre || "$phase" == post ]] || {
    echo "✗ Knowledge Planet setup-first phase 非法:$phase" >&2
    return 2
  }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] assert Knowledge Planet setup-first $phase: exact signed v1.0 + exact installs + zero accounts @ $release"
    KNOWLEDGE_PLANET_SETUP_VERSION_ID=1
    return 0
  fi
  local output result
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--assert-setup-first-safe=$phase'")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e --arg phase "$phase" '
    .safe == true and .phase == $phase and
    (.currentVersionId | type == "string" and test("^[0-9]+$")) and
    (.currentArtifactHash | type == "string" and test("^[0-9a-f]{64}$")) and
    (.targetArtifactHash | type == "string" and test("^[0-9a-f]{64}$")) and
    .currentArtifactHash != .targetArtifactHash and
    (.activeInstalls | type == "number" and . > 0) and
    .activeAccounts == 0' >/dev/null <<<"$result" || {
    echo "✗ Knowledge Planet setup-first $phase 返回非法结果" >&2
    return 1
  }
  KNOWLEDGE_PLANET_SETUP_VERSION_ID="$(jq -r '.currentVersionId' <<<"$result")"
}

knowledge_planet_plugin_seed() { # <active master release>
  local release="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] consume encrypted handoff when present → bind user before gate open → official seed/migration @ $release"
    return 0
  fi
  local source_commit
  source_commit="$(knowledge_planet_candidate_commit)" || return 1
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    export OC_KNOWLEDGE_PLANET_SOURCE_COMMIT='$source_commit'
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts --seed-only"
}

# Close only the Knowledge Planet execution/install/setup surface while source
# and encrypted account pins are on different versions. Unlike the monitor's
# maintenance marker, listing.state=unlisted is enforced by every runtime trust
# load and is therefore a real cross-process fail-closed gate.
knowledge_planet_plugin_close_gate() { # <release containing transition helper>
  local runner="$1"
  KNOWLEDGE_PLANET_GATE_VERSION_ID=""
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] close Knowledge Planet listing execution gate @ $runner"
    return 0
  fi
  local output result
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts --close-listing-gate")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e '(.changed | type == "boolean") and
         (.currentVersionId == null or
          (.currentVersionId | type == "string" and test("^[0-9]+$")))' \
    >/dev/null <<<"$result" || {
    echo "✗ Knowledge Planet gate close 返回非法结果" >&2
    return 1
  }
  KNOWLEDGE_PLANET_GATE_VERSION_ID="$(jq -r '.currentVersionId // ""' <<<"$result")"
}

# Decide whether the previous source has an exact approved platform Plugin
# version that compensation can actually transition back to. The current DB
# pointer alone is insufficient after a partial first publication: it may point
# at the new candidate while the previous source never had a published version.
knowledge_planet_plugin_classify_previous_release() { # <helper> <previous-release> <expected-current-version-or-empty>
  local runner="$1" previous="$2" expected_current="$3"
  KNOWLEDGE_PLANET_PREVIOUS_RELEASE_AVAILABLE=0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] classify exact approved Knowledge Planet version for previous release @ $previous"
    return 0
  fi
  local output result actual_current available
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--classify-current-for-release=$previous'")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e '(.available | type == "boolean") and
         (.versionId == null or (.versionId | type == "string" and test("^[0-9]+$"))) and
         (.currentVersionId == null or
          (.currentVersionId | type == "string" and test("^[0-9]+$")))' \
    >/dev/null <<<"$result" || {
    echo "✗ Knowledge Planet previous-release classifier 返回非法结果" >&2
    return 1
  }
  actual_current="$(jq -r '.currentVersionId // ""' <<<"$result")"
  [[ "$actual_current" == "$expected_current" ]] || {
    echo "✗ Knowledge Planet current version 在 close/classify 间变化(expected=${expected_current:-<none>} actual=${actual_current:-<none>})" >&2
    return 1
  }
  available="$(jq -r '.available' <<<"$result")"
  if [[ "$available" == true ]]; then
    KNOWLEDGE_PLANET_PREVIOUS_RELEASE_AVAILABLE=1
  fi
}

knowledge_planet_plugin_transition_to_release() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] transition Knowledge Planet installs/accounts → $target (gate stays closed) @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--transition-to-release=$target'"
}

knowledge_planet_plugin_open_gate_to_release() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] verify $target exact official contract → open Knowledge Planet listing gate @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--open-listing-gate-to-release=$target'"
}

# 兜底重开:把执行门恢复到 listing 当前已审批版本(DB 行身份,与 release 无关)。
# release 身份钉死的 open-to-release 在"目标 release 早于插件审批"(紧急回滚)时
# 无版本可解(2026-07-17 rollback 实测被它打进 manual-recovery);本兜底恒可执行,
# 无已审批版本时 TS 侧如实上报 no-approved-version 且退出 0(无门可开≠失败)。
knowledge_planet_plugin_open_gate_current() { # <helper release>
  local runner="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] open Knowledge Planet listing gate to current approved version @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts --open-listing-gate-current"
}

knowledge_planet_plugin_open_setup_first_gate_to_version() { # <helper release> <exact predecessor version ID>
  local runner="$1" version_id="$2"
  [[ "$version_id" =~ ^[1-9][0-9]{0,15}$ ]] || {
    echo "✗ Knowledge Planet setup-first version ID 非法:${version_id:-<empty>}" >&2
    return 2
  }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] verify/open exact signed Knowledge Planet setup-first predecessor version=$version_id @ $runner"
    return 0
  fi
  local output result
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--open-setup-first-gate-to-version=$version_id'")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e --arg version_id "$version_id" '
    .setupFirst == true and (.changed | type == "boolean") and
    .currentVersionId == $version_id' >/dev/null <<<"$result" || {
    echo "✗ Knowledge Planet setup-first exact gate open 返回非法结果" >&2
    return 1
  }
}

# Non-normal activation lanes are not allowed to change the global managed
# browser account contract: two masters cannot safely execute different driver
# pins against one shared account table. A mismatch must go through deploy(),
# which performs QR/action verification and an atomic account/install cutover.
knowledge_planet_plugin_assert_release_compatible() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] assert Knowledge Planet target contract == DB current @ $target"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--assert-current-release-compatible=$target'"
}

# Unified compensation after a new master has been activated while the
# Knowledge Planet listing gate is closed. It restores an explicitly switched
# egress first, then restores the master source + encrypted account/install pins
# + listing gate as one fail-closed sequence. Callers mark recovery-required if
# this returns non-zero. First publication has no old Plugin pins to restore, so
# a partially created new listing deliberately remains globally unlisted.
knowledge_planet_compensate_deploy() { # <helper/new> <previous> <hotcfg:0|1> <egress-switched:0|1> <previous-egress> [had-previous-plugin:0|1]
  local helper="$1" previous="$2" hotcfg="$3" egress_switched="$4" previous_egress="$5"
  local had_previous_plugin="${6:-1}"
  local failed=0
  require_mutation_lease_for_compensation "knowledge-planet-deploy-compensation" || exit 86
  [[ "$had_previous_plugin" =~ ^[01]$ ]] || {
    echo "✗ Knowledge Planet compensation previous-plugin flag 非法:$had_previous_plugin" >&2
    return 2
  }
  if [[ "$egress_switched" == 1 ]]; then
    activate_egress_release "$previous_egress" "$helper" || failed=1
  fi
  if [[ "$hotcfg" == 1 ]]; then
    if ! rollback_runtime_tuple 1 1 "$helper" "$had_previous_plugin"; then
      failed=1
    elif ! smoke "$ACTIVE_PORT"; then
      failed=1
    elif [[ "$had_previous_plugin" == 1 ]] \
      && ! knowledge_planet_plugin_open_gate_to_release "$helper" "$previous"; then
      failed=1
    fi
  elif [[ "$had_previous_plugin" == 0 ]]; then
    # Fresh-install compensation has no approved previous Plugin version to
    # transition to. Close a listing if the failed seed created one, leave it
    # globally inert, and restore only the source. The legacy Skill is retired
    # last, so partial per-user migration remains usable through that old entry.
    if ! knowledge_planet_plugin_close_gate "$helper" \
      || ! activate_release "$previous" \
      || ! smoke "$ACTIVE_PORT"; then
      failed=1
    fi
  else
    if ! knowledge_planet_plugin_close_gate "$helper" \
      || ! knowledge_planet_plugin_transition_to_release "$helper" "$previous" \
      || ! activate_release "$previous" \
      || ! smoke "$ACTIVE_PORT" \
      || ! knowledge_planet_plugin_open_gate_to_release "$helper" "$previous"; then
      failed=1
    fi
  fi
  return "$failed"
}

# setup-first never changes the Plugin/install/account version pin. Compensation
# therefore restores only source/tuple/egress while the gate stays closed, then
# reopens the exact signed predecessor captured by the pre-cutover DB guard.
knowledge_planet_compensate_setup_first() { # <helper/new> <previous> <hotcfg:0|1> <egress-switched:0|1> <previous-egress> <predecessor-version-id>
  local helper="$1" previous="$2" hotcfg="$3" egress_switched="$4" previous_egress="$5"
  local predecessor_version_id="$6" failed=0 source_restored=0
  require_mutation_lease_for_compensation "knowledge-planet-setup-first-compensation" || exit 86
  [[ "$predecessor_version_id" =~ ^[1-9][0-9]{0,15}$ ]] || {
    echo "✗ Knowledge Planet setup-first compensation version ID 非法:${predecessor_version_id:-<empty>}" >&2
    return 2
  }
  if [[ "$egress_switched" == 1 ]]; then
    activate_egress_release "$previous_egress" "$helper" || failed=1
  fi
  if [[ "$hotcfg" == 1 ]]; then
    if rollback_runtime_tuple 1 1 "$helper" 0 && smoke "$ACTIVE_PORT"; then
      source_restored=1
    else
      failed=1
    fi
  elif knowledge_planet_plugin_close_gate "$helper" \
    && activate_release "$previous" \
    && smoke "$ACTIVE_PORT"; then
    source_restored=1
  else
    failed=1
  fi
  if [[ "$source_restored" == 1 ]] \
    && ! knowledge_planet_plugin_open_setup_first_gate_to_version \
      "$helper" "$predecessor_version_id"; then
    failed=1
  fi
  return "$failed"
}

# Official Weibo Plugin publication is a deploy-time operation. Human cookie
# verification stays on seed-weibo-plugin.ts --verify-and-upgrade-user.
# Unattended deploy:
#   pin-aligned active listing → zero-write no-op (skip close/seed)
#   approved leftover (unlisted+matching pin) → promote (close/classify fail-closed, seed after activate)
#   unverified pin drift → refuse promote, skip listing writes; platform deploy continues
#     (KP 2026-07-17 isomorphic: plugin approval does not block the platform)
# Seed after activation is required (mutating listing before cutover races the old pin).
# Seed failure fails the deploy loud and compensates.
WB_PLUGIN_PROMOTE=0
WB_PIN_ALIGNED=0
WEIBO_DEPLOY_BRACKET=0
WEIBO_HAD_PREVIOUS_PLUGIN=0
weibo_plugin_advisory_gate() { # <pinned master release>
  local release="$1"
  WB_PLUGIN_PROMOTE=0
  WB_PIN_ALIGNED=0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] Weibo advisory status(live pin classify skipped; no listing writes)@ $release"
    return 0
  fi
  local output
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts --advisory-status")" || {
    echo "✗ Weibo advisory status 执行失败(基础设施:镜像/DB/ssh)" >&2
    return 1
  }
  local line
  line="$(printf '%s\n' "$output" | grep -a '"advisory":"weibo"' | tail -1)"
  if [[ -z "$line" ]] || ! jq -e '
      .advisory == "weibo"
      and (.approvedForDeploy | type == "boolean")
      and (.handoffPresent | type == "boolean")
      and (.artifactMatchesCurrentApproved | type == "boolean")
      and (.pinAligned | type == "boolean")
      and (.decision == "noop" or .decision == "promote" or .decision == "unverified")' >/dev/null 2>&1 <<<"$line"; then
    echo "✗ Weibo advisory status 输出不符合 JSON 契约:$(printf '%s' "$output" | head -c 200)" >&2
    return 1
  fi
  local decision
  decision="$(jq -r '.decision' <<<"$line")"
  if [[ "$decision" == noop ]]; then
    WB_PIN_ALIGNED=1
    echo "  · Weibo: listing version/artifact/exec 与代码 pin 字节级一致且 active → 零写 no-op"
  elif [[ "$decision" == promote ]]; then
    WB_PLUGIN_PROMOTE=1
    echo "  · Weibo:候选已审批(含 unlisted 残留) → 本次部署执行 close/classify/seed"
  else
    echo "⚠ Weibo:未审批候选拒绝晋升;跳过 listing 写入。新 release 下该插件将 RUNTIME_UNAVAILABLE,直至 packages/commercial/scripts/seed-weibo-plugin.ts --verify-and-upgrade-user=<id>。平台部署不因此阻断(与 KP 2026-07-17 同构)。" >&2
  fi
  return 0
}

weibo_plugin_close_gate() { # <release containing transition helper>
  local runner="$1"
  WEIBO_GATE_VERSION_ID=""
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] close Weibo listing execution gate @ $runner"
    return 0
  fi
  local output result
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts --close-listing-gate")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e '(.changed | type == "boolean") and
         (.currentVersionId == null or
          (.currentVersionId | type == "string" and test("^[0-9]+$")))' \
    >/dev/null <<<"$result" || {
    echo "✗ Weibo gate close 返回非法结果" >&2
    return 1
  }
  WEIBO_GATE_VERSION_ID="$(jq -r '.currentVersionId // ""' <<<"$result")"
}

weibo_plugin_classify_previous_release() { # <helper> <previous-release> <expected-current-version-or-empty>
  local runner="$1" previous="$2" expected_current="$3"
  WEIBO_PREVIOUS_RELEASE_AVAILABLE=0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] classify exact approved Weibo version for previous release @ $previous"
    return 0
  fi
  local output result actual_current available
  output="$(ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts '--classify-current-for-release=$previous'")" || {
    [[ -n "$output" ]] && printf '%s\n' "$output"
    return 1
  }
  printf '%s\n' "$output"
  result="$(tail -n 1 <<<"$output")"
  jq -e '(.available | type == "boolean") and
         (.versionId == null or (.versionId | type == "string" and test("^[0-9]+$"))) and
         (.currentVersionId == null or
          (.currentVersionId | type == "string" and test("^[0-9]+$")))' \
    >/dev/null <<<"$result" || {
    echo "✗ Weibo previous-release classifier 返回非法结果" >&2
    return 1
  }
  actual_current="$(jq -r '.currentVersionId // ""' <<<"$result")"
  [[ "$actual_current" == "$expected_current" ]] || {
    echo "✗ Weibo current version 在 close/classify 间变化(expected=${expected_current:-<none>} actual=${actual_current:-<none>})" >&2
    return 1
  }
  available="$(jq -r '.available' <<<"$result")"
  if [[ "$available" == true ]]; then
    WEIBO_PREVIOUS_RELEASE_AVAILABLE=1
  fi
}

weibo_plugin_transition_to_release() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] transition Weibo installs/accounts → $target (gate stays closed) @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts '--transition-to-release=$target'"
}

weibo_plugin_open_gate_to_release() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] verify $target exact official contract → open Weibo listing gate @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts '--open-listing-gate-to-release=$target'"
}

weibo_plugin_open_gate_current() { # <helper release>
  local runner="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] open Weibo listing gate to current approved version @ $runner"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts --open-listing-gate-current"
}

weibo_plugin_assert_release_compatible() { # <helper release> <target release>
  local runner="$1" target="$2"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] assert Weibo target contract == DB current @ $target"
    return 0
  fi
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    cd '$runner'
    npx --no-install tsx packages/commercial/scripts/seed-weibo-plugin.ts '--assert-current-release-compatible=$target'"
}

# Pre-activation Weibo bracket. Fail-closed when promoting; zero listing writes
# on no-op / unverified. Must run before activate_release.
weibo_plugin_pre_activation_bracket() { # <helper release> <previous release>
  local release="$1" previous="$2"
  WEIBO_DEPLOY_BRACKET=0
  WEIBO_HAD_PREVIOUS_PLUGIN=0
  if [[ "$WB_PIN_ALIGNED" == 1 ]]; then
    echo "  · Weibo: pin 对齐,跳过 close/classify/seed(零写库)"
    return 0
  fi
  if [[ "$WB_PLUGIN_PROMOTE" != 1 ]]; then
    echo "  · Weibo:未审批候选拒绝晋升,跳过 close/classify/seed(零写库)"
    return 0
  fi
  echo "── Weibo Plugin:关闭跨版本执行门──"
  if ! weibo_plugin_close_gate "$release"; then
    require_mutation_lease_for_compensation "weibo-close-gate-recovery" || exit 86
    weibo_plugin_open_gate_current "$release" \
      || mark_deploy_recovery_required "Weibo gate close failed and current-version gate restore also failed"
    echo "✗ Weibo 执行门关闭失败,拒绝切流量" >&2
    return 1
  fi
  local current_version="$WEIBO_GATE_VERSION_ID"
  if ! weibo_plugin_classify_previous_release "$release" "$previous" "$current_version"; then
    require_mutation_lease_for_compensation "weibo-classify-recovery" || exit 86
    weibo_plugin_open_gate_to_release "$release" "$previous" \
      || weibo_plugin_open_gate_current "$release" \
      || mark_deploy_recovery_required "Weibo previous-release classification failed and gate restore was not confirmed"
    echo "✗ Weibo previous-release classify 失败,拒绝切流量" >&2
    return 1
  fi
  WEIBO_DEPLOY_BRACKET=1
  WEIBO_HAD_PREVIOUS_PLUGIN="$WEIBO_PREVIOUS_RELEASE_AVAILABLE"
  echo "  · Weibo closed current=${current_version:-<none>} previous-exact-available=$WEIBO_HAD_PREVIOUS_PLUGIN"
  return 0
}

# Plugin-pin restoration only. Source / egress / tuple restore stays in
# knowledge_planet_compensate_deploy / knowledge_planet_compensate_setup_first.
weibo_compensate_deploy() { # <helper/new> <previous> <hotcfg:0|1> <egress-switched:0|1> <previous-egress> [had-previous-plugin:0|1]
  local helper="$1" previous="$2" hotcfg="$3" egress_switched="$4" previous_egress="$5"
  local had_previous_plugin="${6:-1}"
  local failed=0
  : "$hotcfg" "$egress_switched" "$previous_egress"
  require_mutation_lease_for_compensation "weibo-deploy-compensation" || exit 86
  [[ "$had_previous_plugin" =~ ^[01]$ ]] || {
    echo "✗ Weibo compensation previous-plugin flag 非法:$had_previous_plugin" >&2
    return 2
  }
  if [[ "$had_previous_plugin" == 0 ]]; then
    if ! weibo_plugin_close_gate "$helper"; then
      failed=1
    fi
  else
    if ! weibo_plugin_close_gate "$helper" \
      || ! weibo_plugin_transition_to_release "$helper" "$previous"; then
      failed=1
    elif ! weibo_plugin_open_gate_to_release "$helper" "$previous" \
      && ! weibo_plugin_open_gate_current "$helper"; then
      failed=1
    fi
  fi
  return "$failed"
}

weibo_plugin_finish_or_seed() { # <release> <previous> <hotcfg:0|1> <egress-switched:0|1> <previous-egress> <wb-bracket:0|1> <wb-had-previous:0|1> <kp-had-previous:0|1> [setup-first-version-id]
  local release="$1" previous="$2" hotcfg="$3" egress_switched="$4" previous_egress="$5"
  local wb_bracket="$6" wb_had_previous="$7" kp_had_previous="$8"
  local setup_first_version="${9:-}"
  [[ "$wb_bracket" =~ ^[01]$ && "$wb_had_previous" =~ ^[01]$ && "$kp_had_previous" =~ ^[01]$ ]] || {
    echo "✗ Weibo finish flags 非法:bracket=$wb_bracket had=$wb_had_previous kp=$kp_had_previous" >&2
    return 2
  }
  if [[ "$WB_PIN_ALIGNED" == 1 ]]; then
    echo "  · Weibo: pin 对齐 no-op,跳过 seed(零写库)"
    return 0
  fi
  if [[ "$wb_bracket" != 1 ]]; then
    echo "  · Weibo:未晋升,跳过 seed"
    return 0
  fi
  echo "── Weibo Plugin:官方 listing seed/transition──"
  if weibo_plugin_seed "$release"; then
    return 0
  fi
  commercial_policy_failure weibo-seed || return $?
  echo "✗ Weibo Plugin 发布/迁移失败；执行门保持关闭，开始 source+DB 对称补偿" >&2
  require_mutation_lease_for_compensation "weibo-seed-compensation" || exit 86
  weibo_compensate_deploy "$release" "$previous" "$hotcfg" "$egress_switched" "$previous_egress" "$wb_had_previous" \
    || { mark_deploy_recovery_required "Weibo Plugin seed failed and listing compensation failed"; return 1; }
  if [[ -n "$setup_first_version" ]]; then
    knowledge_planet_compensate_setup_first "$release" "$previous" "$hotcfg" \
      "$egress_switched" "$previous_egress" "$setup_first_version" \
      || { mark_deploy_recovery_required "Weibo Plugin seed failed and Knowledge Planet setup-first compensation failed"; return 1; }
  else
    knowledge_planet_compensate_deploy "$release" "$previous" "$hotcfg" "$egress_switched" "$previous_egress" "$kp_had_previous" \
      || { mark_deploy_recovery_required "Weibo Plugin seed failed and Knowledge Planet compensation failed"; return 1; }
  fi
  end_planned_maintenance || true
  echo "✗ Weibo Plugin seed 失败；已确认回到旧 source/账号版本，部署未生效" >&2
  return 1
}

activate_egress_release() {
  local reldir="$1" prev="$2" tmplink="$V5_EGRESS_SRC.newlink.$$" caps running_cwd require_cap=0 slots=0
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] egress 独立指针 $V5_EGRESS_SRC:$prev→$reldir;目标 release 带双槽模板 → 起空闲槽→私有健康→关旧槽 listener→旧槽后台 drain(无模板 → legacy 单 unit restart);health/cwd;失败回切"
    return 0
  fi
  assert_release_marker "$reldir" egress || return 1
  assert_release_marker "$prev" egress || return 1
  running_cwd="$(egress_running_cwd)"
  [[ "$running_cwd" == "$prev" ]] || {
    echo "✗ egress 激活前进程 cwd 已漂移(expected=$prev actual=${running_cwd:-<none>})" >&2; return 1;
  }
  ssh "$KL_HOST" "test -f '$reldir/deploy/v5/$V5_EGRESS_UNIT'" || {
    echo "✗ egress 目标 release 不完整或缺 unit:$reldir" >&2; return 1;
  }
  # OCV5-391: a release that ships the slot templates is served by a slot flip (no window in
  # which the shared port is closed); an older release (rollback) goes back to the legacy unit.
  ssh "$KL_HOST" "test -f '$reldir/deploy/v5/$V5_EGRESS_SLOT_SERVICE_TPL'" && slots=1
  if ! ssh "$KL_HOST" "set -Eeuo pipefail
    rm -f '$tmplink'
    ln -s '$reldir' '$tmplink'
    mv -T '$tmplink' '$V5_EGRESS_SRC'
    install -m 0644 '$reldir/deploy/v5/$V5_EGRESS_UNIT' '/etc/systemd/system/$V5_EGRESS_UNIT'
    systemctl daemon-reload"; then
    echo "✗ egress 指针/unit 安装失败，尝试回切 $prev" >&2
  elif { if (( slots )); then
           egress_slots_remote install "$reldir" && egress_slots_remote flip "$EGRESS_SLOT_PREDRAIN_SEC"
         else
           egress_slots_remote legacy
         fi; }; then
    caps="$(release_declared_caps "$reldir" 2>/dev/null || true)"
    caps_contain "$caps" "$MODEL_AUTHORITY_EGRESS_CAP" && require_cap=1
    if wait_for_egress_release_ready "$reldir" "$require_cap" 30; then
      echo "  ✓ egress 已从独立指针运行目标 release:$reldir$( (( slots )) && echo '(双槽翻转)')"
      return 0
    fi
    echo "✗ egress 新 release 活体/进程 cwd/capability 未就绪，尝试回切 $prev" >&2
  else
    local egress_rc=$?; [[ "$egress_rc" != 86 ]] || return 86
    echo "✗ egress 新 release 启动失败（双槽:新槽未就绪时旧槽仍在服务），尝试回切 $prev" >&2
  fi

  local egress_user_impairment=1
  if commercial_policy_enabled; then if commercial_policy_rmt commercial_policy_egress_unavailable "$reldir"; then egress_user_impairment=0; else egress_user_impairment=$?; fi; else egress_user_impairment=0; fi
  [[ "$egress_user_impairment" != 86 ]] || return 86
  [[ "$egress_user_impairment" == 0 ]] || commercial_policy_failure egress-activation || return $?

  local COMMERCIAL_FAILURE_POLICY="" CP_EGRESS_RESTORE=1 # scoped confirmed-impairment restoration
  # 新 unit 的 WorkingDirectory 是稳定独立指针，所以回切先原子翻回旧 release。
  # 旧进程仍在服务时(新槽没起来)指针翻回即可；否则在旧 release 上再翻一次槽(或 legacy restart)。
  require_mutation_lease_for_compensation "egress-release-compensation" || exit 86
  if ssh "$KL_HOST" "set -Eeuo pipefail
    rm -f '$tmplink'
    ln -s '$prev' '$tmplink'
    mv -T '$tmplink' '$V5_EGRESS_SRC'
    systemctl daemon-reload"; then
    if [[ "$(egress_running_cwd)" == "$prev" ]] && wait_for_egress_release_ready "$prev" 0 30; then
      echo "  ✓ egress 仍由旧 release 服务，指针已回切:$prev" >&2
      return 1
    fi
    if egress_restart_in_place && wait_for_egress_release_ready "$prev" 0 60; then
      echo "  ✓ egress 已回切旧 release:$prev" >&2
      return 1
    fi
  fi
  mark_deploy_recovery_required "egress release 切换失败且旧 release 回切未确认(target=$reldir prev=$prev)"
  return 1
}

# Official managed-browser Plugin publication is a deploy-time operation, never a
# gateway-startup side effect. Human verification is an explicit pre-deploy lane:
# it exercises the exact pinned image and all declared actions, then leaves only a
# short-lived encrypted, candidate-bound account handoff. Normal deploy is strictly
# noninteractive and fails fast before activation when a new candidate lacks it.
knowledge_planet_candidate_commit() {
  [[ "$BUILT_RELEASE_SOURCE_COMMIT" =~ ^[0-9a-f]{40}$ ]] || {
    echo "✗ Knowledge Planet candidate source commit is not pinned" >&2
    return 1
  }
  printf '%s' "$BUILT_RELEASE_SOURCE_COMMIT"
}

KNOWLEDGE_PLANET_BUILD_STATE_FILE=""
knowledge_planet_build_release_mutation() {
  [[ -n "$KNOWLEDGE_PLANET_BUILD_STATE_FILE" ]] || return 2
  build_release || return $?
  printf '%s\n%s\n' "$BUILT_RELEASE" "$BUILT_RELEASE_SOURCE_COMMIT" \
    >"$KNOWLEDGE_PLANET_BUILD_STATE_FILE"
}

knowledge_planet_plugin_verify_user() {
  echo "══ Knowledge Planet Plugin preverification(user=$KNOWLEDGE_PLANET_VERIFY_USER)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] clean pinned release → exact-image existing-account reuse or one QR → 15 actions → encrypted handoff"
    return 0
  fi
  assert_no_rollout_in_progress
  resolve_active_lane
  assert_bluegreen_layout "$ACTIVE_SRC"
  # C7:全局 production-mutation lease 只围绕 build_release(唯一写共享不可变 release 命名空间的段)窄取窄放;
  # 下方 ssh --verify-user 的**人工扫码轮询窗(≤4min)**只是浏览器登录 + 写 /run 加密 handoff 文件,
  # 不动任何生产共享状态,故**不持全局 lease**——避免像旧实现那样跨扫码窗焊住 lease、饿死紧急自愈 host-action。
  # "同一时刻至多一个 verifier / 不与部署对撞"仍由入口的 KP-verify 专用锁(fd 9)+ 全局 deploy lock(fd 8)保证。
  # 锁序:deploy lock(fd 8)→ KP-verify lock(fd 9)→ 全局 lease(此处,先本地后远端,与既有约定一致)。
  # B1:绿门含轮询,必须在窄窗 lease 之前跑完,否则扫码前的 CI 等待会焊死全局写锁。
  run_ci_green_gate_before_lease || { echo "✗ Knowledge Planet 验证 release 未过 CI 绿门" >&2; return 1; }
  acquire_production_mutation_lease || { echo "✗ 未取得 production-mutation lease;拒绝构建 Knowledge Planet 验证 release" >&2; return 3; }
  if ! assert_ci_green_process_local "$CI_GREEN_PASSED_SHA" "kp-post-lease"; then
    release_production_mutation_lease
    echo "✗ Knowledge Planet build 前 CI 绿门廉价复核失败" >&2
    return 1
  fi
  if ! capture_trusted_release_predecessor; then
    release_production_mutation_lease
    echo "✗ 无法在 Knowledge Planet build 首写前捕获可信 serving predecessor" >&2
    return 3
  fi
  local build_rc=0 kp_errexit_was_on=0
  local -a build_state=()
  KNOWLEDGE_PLANET_BUILD_STATE_FILE="$(mktemp "${TMPDIR:-/tmp}/oc-v5-kp-build-state.XXXXXX")" || {
    release_production_mutation_lease
    return 3
  }
  [[ $- == *e* ]] && kp_errexit_was_on=1
  set +e
  run_mutation_lane_supervised knowledge_planet_build_release_mutation
  build_rc=$?
  [[ "$kp_errexit_was_on" == 1 ]] && set -e
  release_production_mutation_lease
  if [[ "$build_rc" == 0 ]]; then
    mapfile -t build_state <"$KNOWLEDGE_PLANET_BUILD_STATE_FILE"
  fi
  rm -f -- "$KNOWLEDGE_PLANET_BUILD_STATE_FILE"
  KNOWLEDGE_PLANET_BUILD_STATE_FILE=""
  [[ "$build_rc" == 0 ]] || { echo "✗ Knowledge Planet verification release build failed/crash-stopped(rc=$build_rc)" >&2; return "$build_rc"; }
  [[ "${#build_state[@]}" == 2 && "${build_state[0]}" == "$RELEASES_ROOT"/rel-* \
    && "${build_state[1]}" =~ ^[0-9a-f]{40}$ ]] || {
    echo "✗ Knowledge Planet supervised build state missing/invalid" >&2
    return 1
  }
  BUILT_RELEASE="${build_state[0]}"
  BUILT_RELEASE_SOURCE_COMMIT="${build_state[1]}"
  local source_commit
  source_commit="$(knowledge_planet_candidate_commit)" || return 1
  echo "── 人工扫码验证窗(不持全局 lease;紧急自愈 host-action 此窗内可正常抢锁)──"
  ssh -o ControlMaster=no -o ControlPath=none "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    export OC_KNOWLEDGE_PLANET_SOURCE_COMMIT='$source_commit'
    cd '$BUILT_RELEASE'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts '--verify-user=$KNOWLEDGE_PLANET_VERIFY_USER'"
}

knowledge_planet_plugin_smoke_gate() { # <pinned master release>
  local release="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] noninteractive exact-image Knowledge Planet approval/handoff gate @ $release"
    return 0
  fi
  local source_commit
  source_commit="$(knowledge_planet_candidate_commit)" || return 1
  ssh "$KL_HOST" "set -a; . '$V5_ENV'; set +a
    export OC_KNOWLEDGE_PLANET_SOURCE_COMMIT='$source_commit'
    cd '$release'
    npx --no-install tsx packages/commercial/scripts/seed-knowledge-planet-plugin.ts --smoke-only"
}


