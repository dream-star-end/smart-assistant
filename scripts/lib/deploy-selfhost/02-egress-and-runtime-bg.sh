# shellcheck shell=bash
# Sourced by scripts/deploy-v5-selfhost.sh (02-egress-and-runtime-bg.sh); do not execute directly.

RUNTIME_BG_PID=""
RUNTIME_BG_LOG=""
RUNTIME_BG_RESULT=""
RUNTIME_BG_RC=""

start_runtime_release_bg() { # <sha>
  local sha="$1"
  if [[ "$DRY" == 1 || "${OC_V5_SERIAL_RUNTIME_BUILD:-0}" == 1 ]]; then
    return 0   # dry-run / 显式串行:由 collect_runtime_release_bg 就地构建
  fi
  RUNTIME_BG_LOG="$(mktemp "${TMPDIR:-/tmp}/ocv5-runtime-release-bg.XXXXXX.log")" || die "mktemp runtime bg log 失败"
  RUNTIME_BG_RESULT="$(mktemp "${TMPDIR:-/tmp}/ocv5-runtime-release-bg.XXXXXX.env")" || die "mktemp runtime bg result 失败"
  log "  runtime release 后台并行构建 → $RUNTIME_BG_LOG"
  (
    trap - EXIT
    build_runtime_release "$sha"
    printf 'BUILT_RUNTIME_RELEASE=%q\nRUNTIME_IMAGE_ID=%q\n' "$BUILT_RUNTIME_RELEASE" "$RUNTIME_IMAGE_ID" >"$RUNTIME_BG_RESULT"
  ) >"$RUNTIME_BG_LOG" 2>&1 &
  RUNTIME_BG_PID=$!
}

# OCV5-557:Box 门不和后台段并行。build_master_release 在 Box 门前调这里,只等它结束、记下退出码;
# 日志回放、结果读取、失败处理仍由 collect_runtime_release_bg 照旧做。
await_runtime_release_bg() {
  [[ -n "${RUNTIME_BG_PID:-}" && -z "${RUNTIME_BG_RC:-}" ]] || return 0
  # build_master_release's local full_gates controls the Box and CCB jobs.
  # Only that caller, with an explicit slim decision, has no work requiring
  # this early barrier. Seal the independent master tree while runtime finishes.
  # Both deploy and prepare still collect (or fail) before platform/activation.
  if [[ "${FUNCNAME[1]:-}" == build_master_release && "${full_gates:-}" == 0 &&
        "${V5_SELFHOST_FULL_GOVERNANCE_GATES:-0}" == 0 && "${MASTER_RUNTIME_BG_AFTER_ADMISSION:-0}" == 1 ]]; then
    log "  [release-slim] runtime 与 master 封存并行，平台构建前统一核验结果"
    return 0
  fi
  local rc=0
  log "  Box 门前先等后台 runtime release 构建结束(不与之并行)pid=$RUNTIME_BG_PID"
  wait "$RUNTIME_BG_PID" || rc=$?
  RUNTIME_BG_RC="$rc"
  return 0
}

collect_runtime_release_bg() { # <sha>
  local sha="$1" rc=0 line
  if [[ -z "${RUNTIME_BG_PID:-}" ]]; then
    build_runtime_release "$sha"
    return 0
  fi
  if [[ -n "${RUNTIME_BG_RC:-}" ]]; then
    rc="$RUNTIME_BG_RC"
  else
    wait "$RUNTIME_BG_PID" || rc=$?
  fi
  RUNTIME_BG_PID=""
  RUNTIME_BG_RC=""
  log "── runtime release(后台段日志回放)──"
  cat "$RUNTIME_BG_LOG" 2>/dev/null || true
  if [[ "$rc" != 0 ]]; then
    rm -f "$RUNTIME_BG_LOG" "$RUNTIME_BG_RESULT"   # 日志已回放进本次输出
    die "runtime release 后台构建失败 rc=$rc(live 未改;日志见上)"
  fi
  BUILT_RUNTIME_RELEASE=""
  RUNTIME_IMAGE_ID=""
  while IFS= read -r line; do
    case "$line" in
      BUILT_RUNTIME_RELEASE=*|RUNTIME_IMAGE_ID=*) eval "$line" ;;
      *) die "runtime bg 结果文件含非法行: $line" ;;
    esac
  done <"$RUNTIME_BG_RESULT"
  [[ "$BUILT_RUNTIME_RELEASE" == "$OC_HOTCFG_RELEASES_ROOT"/rel-* && -d "$BUILT_RUNTIME_RELEASE" ]] \
    || die "runtime bg 结果非法: BUILT_RUNTIME_RELEASE=$BUILT_RUNTIME_RELEASE"
  [[ "$RUNTIME_IMAGE_ID" == sha256:* ]] || die "runtime bg 结果非法: RUNTIME_IMAGE_ID=$RUNTIME_IMAGE_ID"
  rm -f "$RUNTIME_BG_LOG" "$RUNTIME_BG_RESULT"
  RUNTIME_BG_LOG=""
  RUNTIME_BG_RESULT=""
}

# EXIT 清理用:父 shell 提前失败时,等后台段自然结束(它自己的失败路径会清 staging),再回放日志。
reap_runtime_release_bg() {
  [[ -n "${RUNTIME_BG_PID:-}" ]] || return 0
  if [[ -z "${RUNTIME_BG_RC:-}" ]]; then
    echo "  等待后台 runtime release 构建收尾(pid=$RUNTIME_BG_PID)…" >&2
    wait "$RUNTIME_BG_PID" 2>/dev/null || true
  fi
  RUNTIME_BG_PID=""
  RUNTIME_BG_RC=""
  [[ -n "${RUNTIME_BG_LOG:-}" ]] && cat "$RUNTIME_BG_LOG" >&2 2>/dev/null || true
  rm -f "${RUNTIME_BG_LOG:-}" "${RUNTIME_BG_RESULT:-}"
}

hotcfg_smoke_cmd() {
  # 该字符串稍后由 oc_hotcfg_activate_saga eval;单引号是故意的,让 $hz/$i 在 eval 时展开。
  # shellcheck disable=SC2016
  printf '%s' 'hz=""; for i in $(seq 1 30); do hz=$(curl -fsS --max-time 5 http://127.0.0.1:'"$V5_PORT"'/healthz 2>/dev/null||true); echo "$hz" | jq -e ".ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state==\"leader\"" >/dev/null 2>&1 && break; sleep 2; done; echo "$hz" | jq -e ".ok==true and .runtime.controlPlaneEnabled==true and .runtime.leadership.state==\"leader\"" >/dev/null'
}

# egress 必须先于 master 就绪:反过来会出现「新 master 已签发 authority envelope、
# 旧 egress 还没 enforce」的 fail-open 窗口(尤其 ensure_model_authority 刚把 flag 从
# 无写到有的那次 deploy)。一次 systemctl 传两个 unit 是并行提交 job,不保证顺序,
# 两个 unit 之间也没有 Before/After 依赖,所以这里显式串行 + 就绪断言。
#
# 判据用端口而不是解析 append-only 日志:egress/main.ts 里 model_catalog_ready(:189)
# 早于 egress_listening(:493),所以「端口可连」即「catalog 已就绪且 enforce 已定」。
#
# 2026-09-05 蓝绿双槽:egress 不再 `systemctl restart`(单 unit 停机 = 关监听 + 等 drain
# ≤31min,期间容器 ECONNREFUSED 18892,grok 报「unknown model id」)。改为槽翻转:
# 起空闲槽 → 私有健康口就绪 → stop --no-block 旧槽(旧槽只 drain 自己的在飞流)。
# restart_cmd 由 oc_hotcfg_activate_saga 在本 shell eval,所以可以直接引用函数名。
egress_then_master_restart_cmd() {
  printf '%s' "egress_slot_flip_then_master_restart"
}

egress_slot_unit() { # <A|B> <socket|service>
  local tpl
  if [[ "$2" == socket ]]; then tpl="$V5_EGRESS_SLOT_SOCKET_TPL"; else tpl="$V5_EGRESS_SLOT_SERVICE_TPL"; fi
  printf '%s' "${tpl/@./@$1.}"
}

egress_slot_private_port() { # <A|B>
  if [[ "$1" == A ]]; then printf '%s' "$V5_EGRESS_SLOT_A_PORT"; else printf '%s' "$V5_EGRESS_SLOT_B_PORT"; fi
}

egress_slot_is_active() { # <A|B>
  [[ "$(systemctl is-active "$(egress_slot_unit "$1" service)" 2>/dev/null || true)" == active ]]
}

# 当前 live release 是否自带双槽 unit 模板。回滚到旧 release 时为假 → 走 legacy 单 unit。
egress_live_release_has_slots() {
  local live
  live="$(readlink -f -- "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  [[ -n "$live" && -f "$live/deploy/v5-selfhost/$V5_EGRESS_SLOT_SERVICE_TPL" \
     && -f "$live/deploy/v5-selfhost/$V5_EGRESS_SLOT_SOCKET_TPL" ]]
}

egress_wait_shared_port() {
  timeout 90 bash -c "until (exec 3<>/dev/tcp/$V5_EGRESS_BIND/$V5_EGRESS_PORT) 2>/dev/null; do sleep 1; done"
}

# 等某槽私有健康口回 ok 且 slot 字段吻合(不能拿共享口判定:共享口可能由旧槽应答)。
egress_wait_slot_ready() { # <A|B>
  local s="$1" port body i
  port="$(egress_slot_private_port "$s")"
  for i in $(seq 1 90); do
    body="$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/internal/v5/egress-slot-health" 2>/dev/null || true)"
    if echo "$body" | jq -e --arg s "$s" '.ok==true and .slot==$s and .listenMode=="sd_activation"' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "  ✗ egress slot $s 私有健康口 90s 未就绪: ${body:0:200}" >&2
  return 1
}

# legacy 单 unit 路径(live release 无双槽模板,即回滚到旧 release)。先把槽全停
# (Conflicts= 也会做,这里显式化便于日志),再 restart legacy 并等端口。
egress_restart_legacy_single_unit() {
  local s
  echo "  egress: live release 无双槽模板 → legacy 单 unit 路径(会有 drain 停机窗口)" >&2
  for s in A B; do
    systemctl stop "$(egress_slot_unit "$s" socket)" "$(egress_slot_unit "$s" service)" 2>/dev/null || true
  done
  systemctl restart "$V5_EGRESS_UNIT" && egress_wait_shared_port
}

# 槽翻转主体。幂等:任何一步失败 return 1(saga 会回滚并重跑本函数,彼时 live 已翻回)。
egress_slot_flip() {
  local cur="" target old_sock old_svc new_sock new_svc legacy_state
  if ! egress_live_release_has_slots; then
    egress_restart_legacy_single_unit
    return
  fi
  # sysctl:旧槽 close() 时 accept 队列半开连接迁到另一槽,而不是 RST。
  if [[ "$(sysctl -n net.ipv4.tcp_migrate_req 2>/dev/null || echo 0)" != 1 ]]; then
    sysctl -w net.ipv4.tcp_migrate_req=1 >/dev/null || { echo "  ✗ sysctl tcp_migrate_req=1 失败" >&2; return 1; }
  fi
  # Age cannot prove which of two live slots is healthy. Never block on a
  # natural drain or evict a serving slot after a failed/interrupted start.
  if egress_slot_is_active A && egress_slot_is_active B; then
    echo "  egress: A/B 同时 active，归属不明，不按启动时间停槽" >&2
    return 79
  fi
  if egress_slot_is_active A; then cur=A; target=B
  elif egress_slot_is_active B; then cur=B; target=A
  else target=A
  fi
  new_sock="$(egress_slot_unit "$target" socket)"
  new_svc="$(egress_slot_unit "$target" service)"
  # 首次迁移:legacy 单 unit 还在跑,持有 18892 普通 bind。必须先停它(这一次仍会
  # 等 drain ≤31min;之后再没有这种窗口)。
  legacy_state="$(systemctl is-active "$V5_EGRESS_UNIT" 2>/dev/null || true)"
  if [[ "$legacy_state" == active || "$legacy_state" == activating || "$legacy_state" == deactivating ]]; then
    echo "  egress: 首次迁移 legacy→双槽,阻塞 stop $V5_EGRESS_UNIT(等其 drain,最后一次停机窗口)" >&2
    systemctl stop "$V5_EGRESS_UNIT" || return 1
    systemctl disable "$V5_EGRESS_UNIT" >/dev/null 2>&1 || true
  fi
  # 若目标槽残留(deactivating 中的旧进程)则等它真正退出,否则 start 会排在 stop 之后无谓等待。
  local st
  st="$(systemctl is-active "$new_svc" 2>/dev/null || true)"
  if [[ "$st" == deactivating ]]; then
    echo "  egress: 目标槽 $target 仍在 deactivating,等待其退出…" >&2
    timeout 1900 bash -c "while [[ \"\$(systemctl is-active '$new_svc' 2>/dev/null)\" == deactivating ]]; do sleep 2; done" || return 1
  fi
  echo "  egress: 起槽 $target ($new_sock + $new_svc)${cur:+,当前槽 $cur}" >&2
  local launch_stamp=""
  if [[ "$st" == inactive ]] && declare -F v5_relay_env_stamp >/dev/null; then
    launch_stamp="$(v5_relay_env_stamp "$new_svc" 2>/dev/null)" || launch_stamp=""
  fi
  systemctl start "$new_sock" || return 1
  if ! systemctl start "$new_svc"; then
    journalctl -u "$new_svc" -n 20 --no-pager >&2 || true
    tail -n 40 /var/log/openclaude-v5-selfhost-egress.log >&2 || true
    egress_withdraw_candidate "$new_sock" "$new_svc" || return 79
    return 1
  fi
  if ! egress_wait_slot_ready "$target"; then
    tail -n 40 /var/log/openclaude-v5-selfhost-egress.log >&2 || true
    # 新槽没起来:旧槽(若有)仍在服务,撤回新槽,保持现网不动。
    egress_withdraw_candidate "$new_sock" "$new_svc" || return 79
    return 1
  fi
  egress_wait_shared_port || return 1
  if [[ "$launch_stamp" == *" v2" ]]; then
    v5_relay_env_proof record "$new_svc" "$launch_stamp" ||
      echo '  · egress: launch proof unavailable; next release must recheck capacity' >&2
  fi
  # 新槽已接管共享口 → 摘旧槽。socket 与 service 都要停:只停 service 会留下一个
  # 没人 accept 的 listener(systemd 会按需再拉起),连接会卡在它的 backlog 里。
  #
  # 2026-09-07 实发(tr-…081722Z / tr-…091334Z 两班 `cutover smoke: egress-health 失败`):
  # `systemctl stop --no-block old.socket old.service` 一条命令下去,service 有
  # Requires=socket,systemd 把 socket 的 stop job **排在 service stop 之后**;service 收到
  # SIGTERM 后 server.close() 摘掉自己的 fd,但 .socket 单元在 service 整个 drain 期间
  # (≤31min)仍持有同一 reuseport 组里的 listener → 内核继续按哈希把约一半新连接分给这个
  # 没人 accept 的 fd(ss 里 users:(("systemd",pid=1)) 独占、Recv-Q 递增),连接卡到超时。
  # 沙箱复现:drain 期 12 次探活 5 成功 7 超时;先关 socket 再停 service 则 12/12。
  # 所以必须**先阻塞关旧 .socket**(--job-mode=ignore-dependencies 绕开 Requires 反向传播,
  # 关 socket 是毫秒级、不等 drain),再 --no-block 停 service 让它只 drain 在飞流。
  if [[ -n "$cur" ]]; then
    old_sock="$(egress_slot_unit "$cur" socket)"
    old_svc="$(egress_slot_unit "$cur" service)"
    echo "  egress: 新槽 $target 就绪,先关旧槽 $cur 的共享 listener(.socket),再 stop --no-block 其 service(后台 drain)" >&2
    systemctl stop --job-mode=ignore-dependencies "$old_sock" || return 1
    systemctl stop --no-block "$old_svc" || return 1
    systemctl disable "$old_sock" "$old_svc" >/dev/null 2>&1 || true
  fi
  systemctl enable "$new_sock" "$new_svc" >/dev/null 2>&1 || true
  # 旧槽 close() 后共享口必须仍可连(reuseport 组里还有新槽),且 reuseport 组里不得再有
  # 只由 systemd 持有(无 service 进程 accept)的孤儿 listener —— 那正是上面的黑洞形态。
  egress_wait_shared_port || return 1
  egress_assert_no_orphan_listener
}

# A candidate can already have accepted requests even if its private probe
# failed. Apply the same listener-first ordering used on a successful flip.
egress_withdraw_candidate() {
  systemctl stop --job-mode=ignore-dependencies "$1" || return 1
  systemctl stop --no-block "$2" || return 1
}

# reuseport 组里「只有 systemd(pid 1)持有、没有任何 service 进程 accept」的 listener =
# 黑洞:内核仍会把新连接哈希到它,永远没人 accept。翻转后必须为 0。
# ss 非 0 / 空输出 / 无法解析的 listener 集合一律 fail-closed:不能先过滤再把
# 「零孤儿」当成成功(OCV5-161:ss rc=2 或空表曾让 HTTP 重试在黑洞上假绿)。
egress_assert_no_orphan_listener() {
  local ss_out ss_rc=0 line listeners=0
  ss_out="$(ss -Hltnp "sport = :${V5_EGRESS_PORT}" 2>/dev/null)" || ss_rc=$?
  if (( ss_rc != 0 )); then
    echo "  ✗ egress 共享口 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} ss 失败 rc=${ss_rc},无法证明无孤儿 listener" >&2
    return 1
  fi
  if [[ -z "${ss_out//[$' \t\r\n']/}" ]]; then
    echo "  ✗ egress 共享口 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} ss 输出为空,无法证明无孤儿 listener" >&2
    return 1
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "${line//[$' \t\r']/}" ]] && continue
    if ! grep -q '^LISTEN' <<<"$line" || ! grep -Eq ":${V5_EGRESS_PORT}([[:space:]]|$)" <<<"$line"; then
      echo "  ✗ egress 共享口 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} ss 输出不是有效 listener 集合" >&2
      printf '%s\n' "$ss_out" >&2
      return 1
    fi
    if ! grep -Eq 'users:\((\([^)]*\),)*\("node",pid=[0-9]+' <<<"$line"; then
      echo "  ✗ egress 共享口 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} 存在无 node 持有者的 listener" >&2
      ss -ltnp "sport = :${V5_EGRESS_PORT}" >&2 || true
      return 1
    fi
    listeners=$((listeners + 1))
  done <<<"$ss_out"
  if (( listeners < 1 )); then
    echo "  ✗ egress 共享口 ${V5_EGRESS_BIND}:${V5_EGRESS_PORT} ss 未解析出有效 listener,无法证明无孤儿" >&2
    return 1
  fi
  return 0
}

egress_slot_flip_then_master_restart() {
  # Fail closed before any service effect unless the two-key receipt proves safety.
  cc5_activation_restart_guard || return "$?"
  if [[ -n "${V5_DUAL_SLOT_RECOVERY_LOCK:-}" && ( -f "$V5_DUAL_SLOT_RECOVERY_LOCK" || -L "$V5_DUAL_SLOT_RECOVERY_LOCK" ) ]]; then
    if declare -F cutover_clog >/dev/null 2>&1; then
      cutover_clog "  ✗ 检测到双槽恢复锁 ${V5_DUAL_SLOT_RECOVERY_LOCK}，禁止执行 egress/relay/master 翻槽，透传 79"
    else
      echo "  ✗ 检测到双槽恢复锁 ${V5_DUAL_SLOT_RECOVERY_LOCK}，禁止执行 egress/relay/master 翻槽，透传 79" >&2
    fi
    return 79
  fi
  if [[ -n "${MASTER_RELEASES_ROOT:-}" && ( -f "$MASTER_RELEASES_ROOT/.manual-recovery-required" || -L "$MASTER_RELEASES_ROOT/.manual-recovery-required" ) ]]; then
    if declare -F cutover_clog >/dev/null 2>&1; then
      cutover_clog "  ✗ 检测到人工恢复标记 ${MASTER_RELEASES_ROOT}/.manual-recovery-required，禁止执行 egress/relay/master 翻槽，透传 79"
    else
      echo "  ✗ 检测到人工恢复标记 ${MASTER_RELEASES_ROOT}/.manual-recovery-required，禁止执行 egress/relay/master 翻槽，透传 79" >&2
    fi
    return 79
  fi
  if declare -F selfhost_flip_egress_relay_and_master >/dev/null 2>&1; then
    selfhost_flip_egress_relay_and_master
  else
    egress_slot_flip && selfhost_master_restart_or_flip
  fi
}

# 当前对外服务的 egress 描述(status / 日志用)。
egress_describe_topology() {
  local out="" s
  for s in A B; do
    egress_slot_is_active "$s" && out="${out:+$out,}slot$s"
  done
  [[ "$(systemctl is-active "$V5_EGRESS_UNIT" 2>/dev/null || true)" == active ]] && out="${out:+$out,}legacy"
  printf '%s' "${out:-none}"
}

activate_tuple() {
  local image_id bundle_val restart_cmd smoke_cmd
  log "── 激活 runtime tuple saga ──"
  image_id="$RUNTIME_IMAGE_ID"
  bundle_val="$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV"
  restart_cmd="$(egress_then_master_restart_cmd)"
  smoke_cmd="$(hotcfg_smoke_cmd)"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] oc_hotcfg_activate_saga env=$V5_ENV image=$RUNTIME_IMAGE release=$BUILT_RUNTIME_RELEASE bundle=$bundle_val restart='$restart_cmd'"
    return 0
  fi
  mkdir -p "$(dirname "$OC_HOTCFG_HISTORY")"
  oc_hotcfg_activate_saga \
    "$V5_ENV" "$OC_HOTCFG_PLATFORM_ROOT" "$BUILT_BUNDLE_REV" "$OC_HOTCFG_HISTORY" \
    "$RUNTIME_IMAGE" "$image_id" "$BUILT_RUNTIME_RELEASE" "$bundle_val" \
    "$restart_cmd" "$smoke_cmd" \
    "" "" "$REPO_ROOT" "$REPO_ROOT" \
    "" "" "" "tuple-only" \
    || die "激活 saga 失败(已按 lib 回滚 env/current)。补救: 看 FATAL[hotcfg] 与 journalctl -u $V5_UNIT。"
  log "  ✓ tuple 已原子写入 $V5_ENV"
}

# joint: 四元组 + masterRelease=候选 rel 绝对路径 + transitionKind=joint。
# 失败只 return,由 cutover 统一补偿(symlink/unit 两级)。不 die。
activate_tuple_joint() { # <master-rel> <prev-master-or-none>
  local master_rel="$1" prev_master="$2" image_id bundle_val restart_cmd smoke_cmd prev_arg policy_adapter="" extra_apply="" extra_revert="" saga_rc=0
  local wait_budget="${OC_REMOTE_RELAY_DEACTIVATING_WAIT_SEC:-1900}"
  [[ "$wait_budget" =~ ^[0-9]+$ ]] || wait_budget=1900
  CUTOVER_RELAY_FLIPPED_FROM=""
  CUTOVER_RELAY_FLIPPED_TO=""
  CUTOVER_RELAY_WAIT_DEADLINE=$((SECONDS + wait_budget))
  CUTOVER_INNER_COMPENSATED=0
  CUTOVER_INNER_MANUAL_RECOVERY=0
  CUTOVER_COMPENSATING=0
  CUTOVER_LIVE_FLIPPED=0
  HOTCFG_SAGA_RESTART_ATTEMPTED=0
  HOTCFG_SAGA_ROLLBACK_STATE=""
  export CUTOVER_RELAY_FLIPPED_FROM CUTOVER_RELAY_FLIPPED_TO CUTOVER_RELAY_WAIT_DEADLINE
  image_id="${RUNTIME_IMAGE_ID:-}"
  bundle_val="${CUTOVER_TUPLE_BUNDLE:-$OC_HOTCFG_PLATFORM_ROOT/bundles/$BUILT_BUNDLE_REV}"
  [[ -n "$image_id" ]] || { cutover_clog "joint: 缺 RUNTIME_IMAGE_ID"; return 1; }
  [[ -n "$BUILT_RUNTIME_RELEASE" ]] || { cutover_clog "joint: 缺 BUILT_RUNTIME_RELEASE"; return 1; }
  [[ -n "$BUILT_BUNDLE_REV" ]] || { cutover_clog "joint: 缺 BUILT_BUNDLE_REV"; return 1; }
  restart_cmd="$(egress_then_master_restart_cmd)"
  # 正向 smoke 比新 rel dist;saga 回滚时 lib 置 HOTCFG_SAGA_ROLLING_BACK=1,
  # 只验旧现场 healthz(不得拿新 dist 比已回滚的旧进程)。
  # 正向走 cutover_gate_against_release:policy=stay 时门禁失败返回 0 并置 CUTOVER_GATE_FAILED,
  # saga 因此保留新运行面(lib 不改,商业版不受影响),cmd_cutover 随后走 cutover_keep_failed。
  smoke_cmd="if [[ \"\${HOTCFG_SAGA_ROLLING_BACK:-}\" == 1 ]]; then cutover_smoke_healthz_only; else cutover_gate_against_release $(printf '%q' "$master_rel"); fi"
  prev_arg="$prev_master"
  if [[ "$prev_arg" == "none" || "$prev_arg" == "NONE" ]]; then
    prev_arg=""
  fi
  cutover_clog "  oc_hotcfg_activate_saga transitionKind=joint masterRelease=$master_rel prev=${prev_arg:-<empty>}"
  mkdir -p "$(dirname "$OC_HOTCFG_HISTORY")"
  if release_policy_enabled; then
    policy_adapter=release_policy_saga_adapter
    # Keep policy source hooks and the fixed two-key carrier in one compensated
    # extra step. The generic saga marks it attempted before invoking the wrapper.
    extra_apply="cc5_activation_extra_apply $(printf '%q' "$master_rel") $(printf '%q' "$prev_arg")"
    extra_revert="cc5_activation_extra_revert $(printf '%q' "$prev_arg")"
  else
    # Legacy joint defers live symlink flip into the saga extra step (after slot
    # reusability recheck) so pre-saga failures or drain races never mutate live first.
    extra_apply="_cap_rc=0; if declare -F selfhost_flip_capacity >/dev/null 2>&1; then selfhost_flip_capacity || _cap_rc=\$?; fi; if (( _cap_rc == 0 )); then CUTOVER_LIVE_FLIPPED=1; atomic_flip_live_symlink $(printf '%q' "$master_rel") && { ! declare -F cutover_persist_phase >/dev/null 2>&1 || cutover_persist_phase symlink-flipped; } && cc5_activation_extra_apply $(printf '%q' "$master_rel") $(printf '%q' "$prev_arg"); else (exit \"\$_cap_rc\"); fi"
    extra_revert="if [[ \"\${CUTOVER_LIVE_FLIPPED:-0}\" == 1 ]]; then cc5_activation_extra_revert $(printf '%q' "$prev_arg"); else cc5_activation_revert; fi"
  fi
  oc_hotcfg_activate_saga \
    "$V5_ENV" "$OC_HOTCFG_PLATFORM_ROOT" "$BUILT_BUNDLE_REV" "$OC_HOTCFG_HISTORY" \
    "$RUNTIME_IMAGE" "$image_id" "$BUILT_RUNTIME_RELEASE" "$bundle_val" \
    "$restart_cmd" "$smoke_cmd" \
    "$extra_apply" "$extra_revert" "$master_rel" "$prev_arg" \
    "" "" "" "joint" "$policy_adapter" \
    || saga_rc=$?
  if [[ "$saga_rc" != 0 ]]; then
    if [[ "${HOTCFG_SAGA_ROLLBACK_STATE:-}" == "recovered" ]]; then
      CUTOVER_INNER_COMPENSATED=1
    elif [[ "${HOTCFG_SAGA_ROLLBACK_STATE:-}" == "manual_recovery" || "$saga_rc" == 79 ]]; then
      CUTOVER_INNER_MANUAL_RECOVERY=1
    fi
    cutover_clog "joint activate_saga failed rc=$saga_rc policy=${RELEASE_POLICY_MODE:-legacy} restart_attempted=${HOTCFG_SAGA_RESTART_ATTEMPTED:-0} rollback_state=${HOTCFG_SAGA_ROLLBACK_STATE:-none}"
    if [[ "$CUTOVER_INNER_MANUAL_RECOVERY" == 1 && "$saga_rc" != 86 && "$saga_rc" != 78 ]]; then
      return 79
    fi
    return "$saga_rc"
  fi
  cutover_clog "  ✓ joint tuple 已写入 $V5_ENV masterRelease=$master_rel"
}
