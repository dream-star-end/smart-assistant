# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (05-release-capabilities.sh); do not execute directly.

# sessions-store-pg 割接后的 capability 门(RFC-v5-sessions-pg §D4,R2 MAJOR#5)。
# 会话权威割接到 PG 后,PG 即唯一权威。此时激活/回滚只能翻到**声明 sessions-store-pg-v1
# capability 的 release**;旧蓝绿目录里割接前的老 release 缺 PG sessions backend,一次普通
# rollback 误启它 → master 以 SQLite 语义起(拒起或权威分叉)。
#
# "已割接"判定 = (远端 env OC_SESSIONS_STORE=pg) OR (远端本地权威 manifest 存在且
# authority=pg_authoritative)。env 与 manifest 是 PG 权威的两个独立信号:割接窗先写 PG 状态行 +
# manifest(双写),再补 env=pg;env 同步可能滞后,若只看 env 会在"manifest 已 pg_authoritative 但
# env 尚未同步"的窗口误放行无 cap 的老 release。故两者任一成立即要求 cap。
#
# 不确定即拒(fail-closed):仅"env≠pg 且 manifest 确认不存在"= 未割接(基建先行期)才放行任意 release;
# ssh 探测失败(连不上)= 无法判定 → 拒绝激活。用 ssh 退出码区分"文件不存在(远端明确回报)"与
# "探测本身失败(传输错误)":单次 ssh 内 [ -f manifest ] 判存在并回传 authority,remote 恒以 printf
# 收尾(exit 0),故 ssh rc≠0 只可能是传输失败。
assert_release_capability_for_sessions_pg() {
  local reldir="$1" store home manifest probe rc has cutover_done=0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 跳过 sessions-store-pg capability 门"; return 0; }
  # 读远端 master env 的实际生效值(与 assert_runtime_channel_column 同法 source env 文件)。
  store="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null; printf '%s' \"\${OC_SESSIONS_STORE:-}\"" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$store" == "pg" ]]; then
    cutover_done=1
  else
    # env≠pg:从远端 env 推导 OPENCLAUDE_HOME(默认 $V5_HOME),拼 manifest 路径再探。
    home="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null; printf '%s' \"\${OPENCLAUDE_HOME:-$V5_HOME}\"" 2>/dev/null | tr -d '[:space:]')"
    [[ -n "$home" ]] || home="$V5_HOME"
    manifest="$home/sessions-store-authority.json"
    # 单次 ssh 回传"文件是否存在 + authority";remote 恒以 printf 收尾(exit 0),ssh rc≠0=传输失败。
    # 用 if 捕获退出码(set -e 下命令替换失败会误杀脚本;if 条件豁免 set -e)。
    if probe="$(ssh "$KL_HOST" "if [ -f '$manifest' ]; then printf 'EXISTS:'; jq -r '.authority // empty' '$manifest' 2>/dev/null || true; else printf 'ABSENT:'; fi")"; then rc=0; else rc=$?; fi
    if [[ $rc -ne 0 ]]; then
      echo "✗ 激活中止:无法探测远端 sessions manifest(ssh 探测失败 rc=$rc):$manifest" >&2
      echo "  且 OC_SESSIONS_STORE≠pg → 无法判定会话权威是否已割接到 PG。" >&2
      echo "  fail-closed 拒绝激活(不确定即拒);请确认 $KL_HOST 可达 / 割接状态后重试。" >&2
      return 1
    fi
    probe="$(printf '%s' "$probe" | tr -d '[:space:]')"   # 归一化 jq 输出末尾换行
    case "$probe" in
      ABSENT:)
        echo "  ✓ capability 门:OC_SESSIONS_STORE≠pg 且远端无 sessions manifest(未割接,基建先行期),放行任意 release。"
        return 0 ;;
      EXISTS:pg_authoritative)
        cutover_done=1
        echo "  · 远端 manifest.authority=pg_authoritative(会话权威已在 PG)→ 要求 capability。" ;;
      EXISTS:*)
        # manifest 存在但 authority≠pg_authoritative(prepared / sqlite_disaster_recovered / 空 / 异常)。
        # 权威链已进入 PG 生命周期,回退到无 PG backend 的 release 会拒起 / 分叉 → fail-closed 要求 cap。
        cutover_done=1
        echo "  · 远端 manifest 存在但 authority='${probe#EXISTS:}'≠pg_authoritative(割接生命周期中/异常态)→ fail-closed 要求 capability。" ;;
    esac
  fi

  [[ "$cutover_done" == 1 ]] || return 0
  has="$(ssh "$KL_HOST" "jq -r '(.capabilities // []) | index(\"sessions-store-pg-v1\") // empty' '$reldir/deploy/v5/release-metadata.json' 2>/dev/null" 2>/dev/null | tr -d '[:space:]')"
  if [[ -z "$has" ]]; then
    echo "✗ 激活中止:会话权威已割接到 PG(env=pg 或 manifest.authority=pg_authoritative),但目标 release 未声明 capability 'sessions-store-pg-v1':" >&2
    echo "    $reldir/deploy/v5/release-metadata.json" >&2
    echo "  该 release 缺 PG sessions backend,激活会让 master 以 SQLite 语义起(拒起或权威分叉)。" >&2
    echo "  回滚只能翻到同样声明该 capability 的前序 release;禁止回退到 PG 割接前的旧 release。" >&2
    return 1
  fi
  echo "  ✓ capability 门:目标 release 声明 sessions-store-pg-v1(已割接前置满足)。"
}

# Lossless turn-tape compatibility floor. A finalized v2 tape is represented
# in client_sessions by a textless constant-size anchor; an older master would
# return that anchor verbatim and make an already-paid reply disappear after
# login. Likewise, an older runtime would resume lossy v1 writes. Therefore the
# first finalized tape makes reader+writer capability irreversible.
LOSSLESS_TURN_TAPE_CAP="lossless-turn-tape-v2"
LOSSLESS_RUNTIME_BATCH_CAP="lossless-turn-runtime-batch-v1"
LOSSLESS_RUNTIME_BATCH_ENV="LOSSLESS_TURN_TAPE_RUNTIME_BATCHING"
DIRECT_TURN_TIMELINE_CAP="direct-turn-timeline-v1"
WEB_STORAGE_ROLLBACK_CAP="web-storage-rollback-safe-v1"

# Browser-local schema changes outlive a release rollback. The bridge release
# keeps the monolithic session DB versionless and moves the dispatch journal to
# a separate DB. After two bridge generations are both in the official
# active/previous lineage, never activate an older frontend that explicitly
# opens the session DB at a lower version.
probe_release_web_storage_rollback_capability() { # $1=release; 0=present,1=absent,2=unknown
  local reldir="$1" result="" rc=0
  if result="$(ssh "$KL_HOST" "set -e
      metadata='$reldir/deploy/v5/release-metadata.json'
      [ -r \"\$metadata\" ]
      jq -er --arg c '$WEB_STORAGE_ROLLBACK_CAP' '(.capabilities // []) as \$caps
        | if (\$caps | type) != \"array\" then error(\"capabilities must be an array\")
          elif ((\$caps | index(\$c)) != null) then \"capable\"
          else \"incapable\"
          end' \"\$metadata\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  result="$(printf '%s' "$result" | tr -d '[:space:]')"
  [[ $rc -eq 0 ]] || return 2
  case "$result" in
    capable) return 0 ;;
    incapable) return 1 ;;
    *) return 2 ;;
  esac
}

assert_web_storage_rollback_transition() { # $1=current $2=official previous $3=target $4=context
  local current="$1" previous="$2" target="$3" context="${4:-activation}"
  local current_rc=0 previous_rc=1 target_rc=0
  [[ "$DRY" == 1 ]] && {
    echo "  [dry-run] 跳过 browser storage rollback 地板($context)"
    return 0
  }
  probe_release_web_storage_rollback_capability "$current" || current_rc=$?
  probe_release_web_storage_rollback_capability "$target" || target_rc=$?
  if [[ $current_rc -eq 2 || $target_rc -eq 2 ]]; then
    echo "✗ $context 无法核验 $WEB_STORAGE_ROLLBACK_CAP(current=$current_rc target=$target_rc),fail-closed。" >&2
    return 1
  fi
  if [[ $target_rc -eq 0 ]]; then
    echo "  ✓ browser storage rollback 地板:target 声明 '$WEB_STORAGE_ROLLBACK_CAP'(无代际降级风险)。"
    return 0
  fi
  if [[ -n "$previous" ]]; then
    previous_rc=0
    probe_release_web_storage_rollback_capability "$previous" || previous_rc=$?
  fi
  if [[ $previous_rc -eq 2 ]]; then
    echo "✗ $context 无法核验 $WEB_STORAGE_ROLLBACK_CAP(current=$current_rc previous=$previous_rc target=$target_rc),fail-closed。" >&2
    return 1
  fi
  if [[ $current_rc -eq 0 && $previous_rc -eq 0 ]]; then
    echo "✗ $context 拒绝 browser storage 代际降级:active+previous 已建立安全地板，目标缺 '$WEB_STORAGE_ROLLBACK_CAP':$target" >&2
    return 1
  fi
  echo "  · browser storage bridge 地板尚未建立(active_rc=$current_rc previous_rc=$previous_rc)；保留首轮官方回退路径。"
}

# A direct-timeline master records verified failures only in turn_dispatches
# and serves immutable process rows directly from the tape. A projection-era
# master cannot display failures created after that switch, so mixed masters or
# rollback after the new reader/writer may serve would restore the broken UX.
# First adoption is therefore single-master and this floor is irreversible.
probe_release_direct_turn_timeline() { # $1=release; 0=present,1=absent,2=unknown
  local reldir="$1" result="" rc=0
  if result="$(ssh "$KL_HOST" "set -e
      metadata='$reldir/deploy/v5/release-metadata.json'
      [ -r \"\$metadata\" ]
      jq -er --arg c '$DIRECT_TURN_TIMELINE_CAP' '(.capabilities // []) as \$caps
        | if (\$caps | type) != \"array\" then error(\"capabilities must be an array\")
          elif ((\$caps | index(\$c)) != null) then \"capable\"
          else \"incapable\"
          end' \"\$metadata\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  result="$(printf '%s' "$result" | tr -d '[:space:]')"
  [[ $rc -eq 0 ]] || return 2
  case "$result" in
    capable) return 0 ;;
    incapable) return 1 ;;
    *) return 2 ;;
  esac
}

assert_direct_turn_timeline_pair() { # $1=live $2=target $3=context
  local live="$1" target="$2" context="${3:-transition}" live_rc=0 target_rc=0
  [[ "$DRY" == 1 ]] && {
    echo "  [dry-run] 跳过 direct-turn-timeline 代际兼容核验($context)"
    return 0
  }
  probe_release_direct_turn_timeline "$live" || live_rc=$?
  probe_release_direct_turn_timeline "$target" || target_rc=$?
  if [[ $live_rc -eq 2 || $target_rc -eq 2 ]]; then
    echo "✗ $context 无法核验 $DIRECT_TURN_TIMELINE_CAP(live_rc=$live_rc target_rc=$target_rc),fail-closed。" >&2
    return 1
  fi
  if [[ $live_rc -ne $target_rc ]]; then
    echo "✗ $context 的 live/target direct timeline 代际不一致；禁止双 master 或自动 saga 回切(live_rc=$live_rc target_rc=$target_rc)。" >&2
    return 1
  fi
  echo "  ✓ $context 的 live/target direct timeline 代际一致。"
}

assert_direct_turn_timeline_offline_target() { # $1=target $2=previous; caller proved master inactive
  prepare_direct_turn_timeline_activation "$1" "$2"
}

prepare_direct_turn_timeline_activation() { # $1=target $2=current
  local target="$1" current="$2" target_rc=0 current_rc=0
  probe_release_direct_turn_timeline "$target" || target_rc=$?
  case "$target_rc" in
    0) return 0 ;;
    2)
      echo "✗ 目标 release 的 $DIRECT_TURN_TIMELINE_CAP 状态不可核验:$target" >&2
      return 1 ;;
  esac
  probe_release_direct_turn_timeline "$current" || current_rc=$?
  [[ $current_rc -eq 1 ]] && return 0
  echo "✗ 拒绝不可逆 direct turn timeline 降级:current_rc=$current_rc；旧 master 无法显示新 direct 状态（即使当前没有失败行也存在首写竞态）。" >&2
  return 1
}

# Tri-state artifact probe. Return codes are part of the safety contract:
#   0 = capability is explicitly present
#   1 = immutable metadata was read successfully and explicitly lacks it
#   2 = transport/read/parse/output failure, so capability is unknown
# Missing/unreadable/malformed metadata is unknown (2); only a successfully
# parsed artifact that lacks the token is definitive absence (1). Callers that
# decide whether a writer may have served MUST treat 2 like 0; collapsing both
# to false re-opens a fail-open compensation path.
probe_release_lossless_capability_field() {  # $1=release $2=capabilities|runtimeCapabilities
  local reldir="$1" field="$2" result="" rc=0
  [[ "$field" == capabilities || "$field" == runtimeCapabilities ]] || return 2
  if result="$(ssh "$KL_HOST" "set -e
      metadata='$reldir/deploy/v5/release-metadata.json'
      [ -r \"\$metadata\" ]
      jq -er --arg c '$LOSSLESS_TURN_TAPE_CAP' '(.$field // []) as \$caps
        | if (\$caps | type) != \"array\" then error(\"capability field must be an array\")
          elif ((\$caps | index(\$c)) != null) then \"capable\"
          else \"incapable\"
          end' \"\$metadata\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  result="$(printf '%s' "$result" | tr -d '[:space:]')"
  [[ $rc -eq 0 ]] || return 2
  case "$result" in
    capable) return 0 ;;
    incapable) return 1 ;;
    *) return 2 ;;
  esac
}

probe_release_lossless_master_capability() {
  probe_release_lossless_capability_field "$1" capabilities
}

probe_release_lossless_runtime_capability() {
  probe_release_lossless_capability_field "$1" runtimeCapabilities
}

# Compressed runtime-event rows are a master-only storage format. Keep their
# declaration separate from the container v2 wire capability so an older
# master cannot pass the floor merely because it understands tape uploads.
probe_release_lossless_runtime_batch_capability() {
  local reldir="$1" result="" rc=0
  if result="$(ssh "$KL_HOST" "set -e
      metadata='$reldir/deploy/v5/release-metadata.json'
      [ -r \"\$metadata\" ]
      jq -er --arg c '$LOSSLESS_RUNTIME_BATCH_CAP' '(.capabilities // []) as \$caps
        | if (\$caps | type) != \"array\" then error(\"capability field must be an array\")
          elif ((\$caps | index(\$c)) != null) then \"capable\"
          else \"incapable\"
          end' \"\$metadata\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  result="$(printf '%s' "$result" | tr -d '[:space:]')"
  [[ $rc -eq 0 ]] || return 2
  case "$result" in
    capable) return 0 ;;
    incapable) return 1 ;;
    *) return 2 ;;
  esac
}

assert_lossless_runtime_batch_capability() {
  local reldir="$1" rc=0
  probe_release_lossless_runtime_batch_capability "$reldir" || rc=$?
  if [[ $rc -eq 0 ]]; then return 0; fi
  if [[ $rc -eq 2 ]]; then
    echo "✗ 目标 master release 的 runtime-batch capability 状态不可核验(探测失败):" >&2
  else
    echo "✗ 目标 master release 未声明 reader capability '$LOSSLESS_RUNTIME_BATCH_CAP':" >&2
  fi
  echo "    $reldir/deploy/v5/release-metadata.json" >&2
  return 1
}

# Tri-state storage floor. The explicit opt-in closes the first-write race;
# any format-3 pin keeps the floor irreversible after the flag is ever removed
# or an env file is restored, including an unfinalized tape that must resume
# with the same writer format. 0=armed, 1=definitively inactive,
# 2=unknown (production callers fail closed).
probe_lossless_runtime_batch_floor() {
  local state="" rc=0
  if state="$(ssh "$KL_HOST" "test -r '$V5_ENV' || exit 20
      set -a; . '$V5_ENV' 2>/dev/null || exit 21
      case \"\${$LOSSLESS_RUNTIME_BATCH_ENV:-}\" in 1|true|TRUE|on|ON) printf true; exit 0 ;; esac
      test -n \"\${DATABASE_URL:-}\" || exit 22
      psql \"\$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -tAc \"SELECT EXISTS (
        SELECT 1 FROM client_session_turn_tapes
         WHERE record_storage_format >= 3
      )::text\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  state="$(printf '%s' "$state" | tr -d '[:space:]')"
  if [[ $rc -eq 0 && "$state" == true ]]; then return 0; fi
  if [[ $rc -eq 0 && "$state" == false ]]; then return 1; fi
  return 2
}

assert_lossless_runtime_batch_floor() {
  local reldir="$1" rc=0
  probe_lossless_runtime_batch_floor || rc=$?
  if [[ $rc -eq 1 ]]; then
    echo "  · runtime-event batch 地板尚未启用且无 format-3 tape。"
    return 0
  fi
  if [[ $rc -eq 2 ]]; then
    echo "  · runtime-event batch 地板状态不可核验 → 对旧 master fail-closed。" >&2
  else
    echo "  · runtime-event batch 地板生效(opt-in 已开或已有 format-3 tape)。"
  fi
  assert_lossless_runtime_batch_capability "$reldir" || return 1
  echo "  ✓ runtime-event batch 地板:目标 master 声明 $LOSSLESS_RUNTIME_BATCH_CAP。"
}

# True when a candidate may have accepted v2 writes. Only a successfully read
# explicit absence proves it could not; probe failure is conservatively armed.
lossless_release_may_have_served() {
  local rc=0
  probe_release_lossless_master_capability "$1" || rc=$?
  [[ $rc -ne 1 ]]
}

assert_lossless_master_release_capability() {
  local reldir="$1" rc=0
  probe_release_lossless_master_capability "$reldir" || rc=$?
  if [[ $rc -eq 0 ]]; then return 0; fi
  if [[ $rc -eq 2 ]]; then
    echo "✗ 目标 master release 的 lossless capability 状态不可核验(探测失败):" >&2
  else
    echo "✗ 目标 master release 未声明 reader capability '$LOSSLESS_TURN_TAPE_CAP':" >&2
  fi
  echo "    $reldir/deploy/v5/release-metadata.json" >&2
  return 1
}

assert_lossless_release_capability() {
  local reldir="$1" master_rc=0 runtime_rc=0
  probe_release_lossless_master_capability "$reldir" || master_rc=$?
  probe_release_lossless_runtime_capability "$reldir" || runtime_rc=$?
  if [[ $master_rc -ne 0 || $runtime_rc -ne 0 ]]; then
    if [[ $master_rc -eq 2 || $runtime_rc -eq 2 ]]; then
      echo "✗ 目标 release 的 lossless reader/writer capability 状态不可核验(探测失败):" >&2
    else
      echo "✗ 目标 release 未同时声明 reader/writer capability '$LOSSLESS_TURN_TAPE_CAP':" >&2
    fi
    echo "    $reldir/deploy/v5/release-metadata.json" >&2
    echo "  finalized tape 的 hot row 只有 textless anchor;旧 master 重登会丢回复,旧 runtime 会恢复有损写入。" >&2
    return 1
  fi
  return 0
}

# Close the explicit-rollback check-then-first-write race. When the live master
# is capable (or its declaration cannot be read), a concurrent turn may finalize
# immediately after any DB floor query. Therefore prove the rollback target
# reader and the actual target runtime tuple unconditionally, before maintenance
# or any symlink/env/state mutation. Only a successfully read legacy live master
# can use the DB floor alone: it cannot finalize v2 concurrently.
assert_lossless_explicit_rollback_target() {  # $1=live master $2=target master $3=image id $4=runtime release
  local live_master="$1" target_master="$2" image_id="$3" runtime_release="$4" live_rc=0
  assert_lossless_runtime_batch_floor "$target_master" || return 1
  probe_release_lossless_master_capability "$live_master" || live_rc=$?
  if [[ $live_rc -eq 1 ]]; then
    echo "  · 当前 master 明确不具备 $LOSSLESS_TURN_TAPE_CAP；显式回滚继续由 finalized tape 地板裁决。"
    return 0
  fi
  if [[ $live_rc -eq 2 ]]; then
    echo "  · 当前 master capability 不可核验 → 按可能正在写 v2 tape fail-closed。" >&2
  else
    echo "  · 当前 master 已具备 $LOSSLESS_TURN_TAPE_CAP → 回滚目标须无条件兼容。"
  fi
  assert_lossless_master_release_capability "$target_master" || return 1
  assert_lossless_runtime_tuple_capability "$image_id" "$runtime_release" || return 1
  echo "  ✓ 显式回滚目标 master/runtime 均具备 $LOSSLESS_TURN_TAPE_CAP(不查询 DB,无首写竞态)。"
}

assert_lossless_turn_tape_floor() {
  local reldir="$1" finalized rc
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 跳过 lossless turn-tape 兼容地板"; return 0; }
  assert_lossless_runtime_batch_floor "$reldir" || return 1
  if finalized="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null
      test -n \"\${DATABASE_URL:-}\"
      psql \"\$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -tAc \"SELECT EXISTS (SELECT 1 FROM client_session_turn_tapes WHERE finalized_at IS NOT NULL)::text\"" 2>/dev/null)"; then
    rc=0
  else
    rc=$?
  fi
  finalized="$(printf '%s' "$finalized" | tr -d '[:space:]')"
  if [[ $rc -eq 0 && "$finalized" == "false" ]]; then
    echo "  · lossless turn-tape 地板:尚无 finalized v2 tape,暂不设限。"
    return 0
  fi
  if [[ $rc -ne 0 || "$finalized" != "true" ]]; then
    echo "  · lossless turn-tape 状态不可核验(rc=$rc result=${finalized:-<empty>})→ 对旧目标 fail-closed。"
  else
    echo "  · lossless turn-tape 地板生效:已存在 finalized v2 tape。"
  fi
  if ! assert_lossless_release_capability "$reldir"; then
    echo "  数据库不可读时也只允许激活明确具备该 capability 的目标。" >&2
    return 1
  fi
  echo "  ✓ lossless turn-tape 地板:目标 release reader+writer 均声明 $LOSSLESS_TURN_TAPE_CAP。"
}

# 核验**实际** runtime tuple，而不是仅看 master release metadata 里的期望声明。
# release 非空读其 MANIFEST；空 release 读 immutable image label。
assert_lossless_runtime_tuple_capability() {
  local image_id="$1" release="$2"
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 核验实际 runtime tuple 声明 $LOSSLESS_TURN_TAPE_CAP"; return 0; }
  hotcfg_rmt oc_hotcfg_assert_tuple_lossless_capability "$image_id" "$release" \
    || { echo "✗ 实际 runtime tuple 未证明 capability '$LOSSLESS_TURN_TAPE_CAP'(image_id=${image_id:-<none>} release=${release:-<embedded>})" >&2; return 1; }
  echo "  ✓ 实际 runtime tuple 声明 $LOSSLESS_TURN_TAPE_CAP。"
}

# 仅在首个 finalized tape 后要求实际 tuple；DB 不可读由 runtime lib fail-closed。
assert_lossless_runtime_tuple_floor() {
  local image_id="$1" release="$2"
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 核验实际 runtime tuple 的 lossless 不可逆地板"; return 0; }
  hotcfg_rmt oc_hotcfg_assert_tuple_lossless_floor "$image_id" "$release" \
    || { echo "✗ lossless 不可逆地板拒绝实际 runtime tuple(image_id=${image_id:-<none>} release=${release:-<embedded>})" >&2; return 1; }
}

# Canary 一旦可见，candidate 可能接受由 lossless runtime 产生的 v2 tape。为消除
# “查询时尚无 tape → candidate 写入首条 → abort 回旧 reader”的竞态，READY 前无条件
# 要求 active/candidate 两个 master release 及其 runtime 声明都具备 capability，并核验
# 当前真实 runtime tuple。首批引入该协议应走原子全量 deploy，不能拿旧 active 做 canary。
assert_lossless_canary_pair() {
  local active_rel="$1" candidate_rel="$2" rel kind has image_id runtime_release
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 核验 active+candidate master/runtime 与实际 tuple 的 lossless capability"; return 0; }
  assert_lossless_runtime_batch_floor "$active_rel" || return 1
  assert_lossless_runtime_batch_floor "$candidate_rel" || return 1
  for rel in "$active_rel" "$candidate_rel"; do
    for kind in capabilities runtimeCapabilities; do
      has="$(ssh "$KL_HOST" "jq -r --arg c '$LOSSLESS_TURN_TAPE_CAP' '(.${kind} // []) | index(\$c) // empty' '$rel/deploy/v5/release-metadata.json' 2>/dev/null" 2>/dev/null | tr -d '[:space:]')"
      [[ -n "$has" ]] || {
        echo "✗ canary 拒绝:$rel 的 $kind 未声明 '$LOSSLESS_TURN_TAPE_CAP'。首批协议升级须先走原子全量 deploy。" >&2
        return 1
      }
    done
  done
  image_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
  runtime_release="$(remote_env_get OC_RUNTIME_RELEASE)"
  assert_lossless_runtime_tuple_capability "$image_id" "$runtime_release" || return 1
  echo "  ✓ canary active/candidate reader+writer 与实际 runtime tuple 均具备 lossless capability。"
}

