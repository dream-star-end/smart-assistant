# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (08-bootstrap-and-smoke.sh); do not execute directly.

assert_v5_master_inactive() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 $V5_UNIT inactive"
    return 0
  fi
  local state
  state="$(ssh "$KL_HOST" "systemctl is-active '$V5_UNIT' 2>/dev/null || true")"
  [[ "$state" == "inactive" || "$state" == "failed" ]] || {
    echo "✗ 要求 $V5_UNIT 已停机,当前 state=${state:-unknown}" >&2
    exit 1
  }
}

assert_v3_inactive_for_gpt_cutover() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 openclaude-v3 inactive(GPT-5.5 共享库退役前置)"
    return 0
  fi
  local state
  state="$(ssh "$KL_HOST" "systemctl is-active openclaude-v3 2>/dev/null || true")"
  [[ "$state" == "inactive" || "$state" == "failed" || "$state" == "unknown" ]] || {
    echo "✗ GPT-5.5 共享库切换要求 openclaude-v3 已退役停机,当前 state=${state:-unknown}" >&2
    exit 1
  }
  echo "  ✓ openclaude-v3 已停机(GPT-5.5 可安全退役)"
}

assert_clean_source_tree() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言本地部署树无 staged/unstaged/untracked 改动"
    return 0
  fi
  local dirty
  dirty="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all)"
  [[ -z "$dirty" ]] || {
    echo "✗ 拒绝从脏工作树 stage/activate:VERSION 与 runtime image 无法证明对应 HEAD" >&2
    printf '%s\n' "$dirty" >&2
    exit 1
  }
}

snapshot_and_sync_source() {
  echo "── 快照 $REMOTE_SRC → .prev.1(轮转 1..5)──"
  sshk "set -e; for n in 5 4 3 2 1; do m=\$((n+1)); if [ -d '$REMOTE_SRC.prev.'\$n ]; then if [ \$m -le 5 ]; then rm -rf '$REMOTE_SRC.prev.'\$m; mv '$REMOTE_SRC.prev.'\$n '$REMOTE_SRC.prev.'\$m; else rm -rf '$REMOTE_SRC.prev.'\$n; fi; fi; done; rm -rf '$REMOTE_SRC.prev.6'; rsync -a --delete ${RSYNC_EXCLUDES[*]} '$REMOTE_SRC/' '$REMOTE_SRC.prev.1/'"
  # 半同步窗口缓解(2026-07-11 并发部署崩溃循环事故;注意:缓解非根治,见下)。
  # 事故根因:systemd ExecStart 直接 tsx 解释 live 源码树(WorkingDirectory=$REMOTE_SRC)+
  # Restart=on-failure/RestartSec=5。旧实现裸 `--delete` in-place rsync 让 live 树在整个传输期
  # (秒级)处于半同步态;此窗口内 master 若被拉起(systemd 自动重启 / 并发 deploy 的 restart /
  # 运行中崩溃)就读到半同步树 → tsx import 报错 exit 1,每 5s 崩溃重启直到 rsync 完成
  # (实测 6 次/~60s,smoke 误判失败)。
  # 本改动:`--delay-updates`(更新先写临时名,传输末尾批量 rename)+ `--delete-after`(删除挪到
  # 传输之后)→ 传输期 live 树基本保持旧完整态,不一致窗口从"整段传输"**缩短**到"末尾 rename/
  # delete 逐项突发"(亚秒级,非事务原子)。因此**只显著降低概率、不能 100% 消除**:systemd 若恰在
  # 该突发窗口启动,仍可能失败一次(下次 5s 重启时同步已结束,不再 60s 循环)。
  # 未采用运行中整目录 swap:running master 的 cwd 与打开的 data/ SQLite 在 $REMOTE_SRC 内,搬目录
  # 会撕裂其相对路径写入/split-brain(rollback 路径能整目录 swap 是因为它先 systemctl stop)。
  # 若要 100% 保证不从混合源码启动:改 systemctl stop→rsync→start(几秒计划停机),或长期改
  # "外置持久数据 + 不可变 release 目录 + 原子 current 指针"架构(见 playbook §5 债)。
  echo "── rsync v5 源码(--delay-updates:缩短半同步窗口,非根治)──"
  run "rsync -az --delete-after --delay-updates ${RSYNC_EXCLUDES[*]} '$REPO_ROOT/' '$KL_HOST:$REMOTE_SRC/'"
  write_version
}

# dist 生效面的**单一权威**构建+同步实现(stage / --dist / deploy --with-dist 三处共用,
# 不许再复制)。副作用:设全局 DIST_BUILD_ID 供 dist_handshake_smoke 校验。不含 restart。
DIST_BUILD_ID=""
build_and_sync_dist() {
  echo "── web official build(tsc + vite) ──"
  run "(cd '$REPO_ROOT' && VITE_TASKBOARD_ENABLED=1 npm run build --workspace packages/web-react)"
  local dist="$REPO_ROOT/packages/web-react/dist"
  if [[ "$DRY" != 1 ]]; then
    DIST_BUILD_ID="$(grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' "$dist/index.html" | grep -o '[0-9a-f]\{8,32\}' | head -1)"
    [[ -n "$DIST_BUILD_ID" ]] || { echo "✗ dist/index.html 缺 oc-build meta(vite ocBuildMeta 插件失效?)" >&2; exit 1; }
    echo "  本地构建 oc-build: $DIST_BUILD_ID"
  fi
  echo "── rsync assets(加法,必须先于根文件)──"
  run "rsync -az '$dist/assets/' '$KL_HOST:$REMOTE_SRC/packages/web-react/dist/assets/'"
  echo "── rsync 根文件(--delete,排除 assets)──"
  run "rsync -az --delete --exclude assets '$dist/' '$KL_HOST:$REMOTE_SRC/packages/web-react/dist/'"
  echo "── GC:清 14 天未被任何构建 ship 的旧资产 ──"
  sshk "find '$REMOTE_SRC/packages/web-react/dist/assets' -type f -mtime +14 -delete"
}

# 版本握手 smoke:线上 oc-build 必须等于本地刚构建的 DIST_BUILD_ID(fail-closed)。
dist_handshake_smoke() {
  [[ "$DRY" == 1 ]] && return 0
  local sport="${1:-$V5_PORT}"
  echo "── 版本握手 smoke:线上 oc-build == 本地构建(fail-closed;port=$sport)──"
  local live_id
  if ! live_id="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:${sport}/" | grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' | grep -o '[0-9a-f]\{8,32\}' | head -1)"; then
    echo "✗ 无法读取线上 oc-build(port=$sport)" >&2
    return 1
  fi
  [[ -n "$DIST_BUILD_ID" && "$live_id" == "$DIST_BUILD_ID" ]] || {
    echo "✗ 线上 oc-build=${live_id:-空} ≠ 期望 ${DIST_BUILD_ID:-空}(release/dist 握手失败)" >&2
    return 1
  }
  echo "  ✓ 线上 oc-build: $live_id"
  # 2026-07-26(审计 8②③):版本字符串对上 ≠ 页面能加载。资产是**加法式** rsync 进 union 池的,
  # 一次部分失败就是用户白屏而握手照样绿;admin.html 更是 vite 第二入口且**故意不注入 oc-build**,
  # 只校验 index.html 时 admin 后台整体白屏可以带门全绿上线。故握手必须连带资产可达性一起判。
  verify_asset_surface "$sport" || return 1
}

# activate_release 最小就绪门(B2):只证明 master 进程活着且是 leader,不跑完整 smoke。
wait_for_master_healthz_ready() { # <port>
  local sport="${1:-$V5_PORT}"
  echo "── master healthz 就绪等待(activate 最小门;port=$sport)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 等待 /healthz ok=true + sessionsDb=ok + channel=v5 + leadership=leader"
    return 0
  fi
  local hz="" i
  for i in $(seq 1 10); do
    hz="$(ssh "$KL_HOST" "curl -fsS http://127.0.0.1:${sport}/healthz" 2>/dev/null || true)"
    if [[ -n "$hz" ]] && echo "$hz" | jq -e '.ok == true and .runtime.leadership.state == "leader"' >/dev/null 2>&1; then
      break
    fi
    echo "  /healthz/leadership 未就绪,重试 $i/10..."; sleep 2
  done
  [[ -z "$hz" ]] && { echo "✗ activate healthz 无响应(10 次重试后)" >&2; return 1; }
  echo "$hz" | grep -q '"ok":true' || { echo "✗ activate healthz ok != true" >&2; return 1; }
  echo "$hz" | grep -q '"sessionsDb":"ok"' || { echo "✗ activate healthz sessionsDb != ok" >&2; return 1; }
  echo "$hz" | grep -q '"channel":"v5"' || { echo "✗ activate healthz channel != v5" >&2; return 1; }
  local leadership
  leadership="$(jq -r '.runtime.leadership.state // empty' <<<"$hz" 2>/dev/null || true)"
  [[ "$leadership" == leader ]] || {
    echo "✗ activate healthz leadership=$leadership(必须为 leader)" >&2
    return 1
  }
  echo "  ✓ master healthz 就绪(leadership=leader);完整 smoke 留给 validation 链"
}

# ───────────────────────── smoke:健康 + 隔离断言 ─────────────────────────
# OCV5-391/411: egress serves from the legacy unit or from one of the blue-green slots
# (openclaude-v5-egress@{A,B}); after the slot migration the legacy unit is inactive by design.
egress_serving_unit_active() {
  ssh "$KL_HOST" "systemctl is-active --quiet openclaude-v5-egress.service || systemctl is-active --quiet openclaude-v5-egress@A.service || systemctl is-active --quiet openclaude-v5-egress@B.service"
}

assert_bootstrap_complete_env() {
  # Full candidate schema is bootstrap-only, never a repair/recovery lease gate.
  assert_mutation_lease_alive "bootstrap-env" || return 86
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] require complete pre-provisioned bootstrap V5 env"
    return 0
  fi
  local artifact digest compressed
  artifact="$(node "$REPO_ROOT/scripts/lib/build-v5-bootstrap-validator.mjs")" || return 79
  digest="${artifact%% *}"; compressed="${artifact#* }"
  [[ "$digest" =~ ^[0-9a-f]{64}$ && -n "$compressed" ]] || return 79
  ssh "$KL_HOST" bash -s -- "$V5_ENV" "$digest" "$compressed" <<'BOOTSTRAP_ENV'
set -Eeuo pipefail
env_file="$1"; expected_sha="$2"; compressed="$3"
[[ "$(id -u)" == 0 && -f "$env_file" && ! -L "$env_file" &&
   "$(stat -c '%u:%a' "$env_file")" == "0:600" ]] || exit 77
umask 077
tmp="$(mktemp)" || exit 77
trap 'rm -f "$tmp"' EXIT
printf '%s' "$compressed" | base64 -d | gzip -d >"$tmp" || exit 79
actual_sha="$(sha256sum "$tmp")"; actual_sha="${actual_sha%% *}"
[[ "$actual_sha" == "$expected_sha" ]] || { echo "bootstrap: validator SHA-256 mismatch" >&2; exit 79; }
# No public/live source, unit, env or dependency installation in validation.
timeout --signal=KILL --kill-after=1 20 bash -c '
  set -euo pipefail
  set -a; . "$1"; set +a
  export NODE_ENV=production
  exec node "$2"
' bootstrap-env "$env_file" "$tmp"
BOOTSTRAP_ENV
}

bootstrap() {
  assert_bootstrap_complete_env || return $?
  echo "══ v5 bootstrap on $KL_HOST ══"
  echo "── 守卫:overrides 不得含 REMOVE_KEYS ──"
  assert_overrides_no_remove_keys
  # bootstrap 也支持已有实例的恢复重跑。rsync 本身会改 baseline mode/内容，
  # 因而端口占位必须早于任何 live tree 写入，而不只是早于显式 harden。
  echo "── 0.5) live tree 写入前安装并实测 CCB 端口守卫 ──"
  install_v5_slot_units
  # 1) 源码树
  echo "── 1) rsync v5 源码 → $REMOTE_SRC ──"
  run "rsync -az --delete ${RSYNC_EXCLUDES[*]} '$REPO_ROOT/' '$KL_HOST:$REMOTE_SRC/'"
  write_version
  # 2) 依赖:从 v3 树硬拷(同机同 HEAD 同 lockfile;.ts 经 tsx 运行无需 build)
  echo "── 2) 拷贝 node_modules(root + commercial)从 v3 树 ──"
  sshk "test -d '$REMOTE_SRC/node_modules' || cp -a '$REMOTE_V3_SRC/node_modules' '$REMOTE_SRC/node_modules'"
  # commercial 包级 node_modules:dev worktree 可能有、kl-mirror prod 树通常没有(依赖 hoist 到 root)。
  # 仅当源存在且目标缺失才拷;否则跳过(root node_modules 已含全部依赖)。
  sshk "if [ ! -d '$REMOTE_SRC/packages/commercial/node_modules' ] && [ -d '$REMOTE_V3_SRC/packages/commercial/node_modules' ]; then cp -a '$REMOTE_V3_SRC/packages/commercial/node_modules' '$REMOTE_SRC/packages/commercial/node_modules' && echo '  ✓ commercial pkg node_modules 已拷'; else echo '  (commercial pkg node_modules 源不存在/目标已有 → 跳过;依赖在 root node_modules)'; fi"
  echo "── 2.5) 收紧并验证初始 CCB baseline(端口守卫已生效)──"
  harden_release_baseline "$REMOTE_SRC"
  # 3) HOME + openclaude.json(从 v3 派生:改 gateway.port/bind、清空 channels)
  #
  # 【存在性守卫,2026-07-11 事故】openclaude.json / env 一旦存在即为现网权威,
  # 重跑 bootstrap(如崩溃恢复)绝不重建 —— 07-11 事故恢复重跑 bootstrap,
  # env 从 v3 env(已退役、内容陈旧)回灌,冲掉 07-10 热修的 RESEND_API_KEY,
  # 验证邮件全断且无痕。派生逻辑只服务"文件不存在"的真·初装场景。
  echo "── 3) $V5_HOME/openclaude.json(port=$V5_PORT, channels 清空)──"
  sshk "mkdir -p '$V5_HOME'"
  # 从 v3 的 openclaude.json 派生:改 gateway.port/bind/accessToken、清空 channels(P0 壳不跑渠道)
  sshk "if [ -f '$V5_HOME/openclaude.json' ]; then echo '  ⚠ openclaude.json 已存在 → 保留现网文件(权威=现网),跳过派生'; else jq '.gateway.port=${V5_PORT} | .gateway.bind=\"127.0.0.1\" | .gateway.accessToken=\"commercial-v5-unused\" | .channels={}' /root/.openclaude/openclaude.json > '$V5_HOME/openclaude.json'; fi"
  # 4) env:拷 v3 env → 删 REMOVE_KEYS → 追加 v5 覆盖键(仅当 $V5_ENV 不存在)
  echo "── 4) $V5_ENV(派生自 v3 + 覆盖;已存在则保留现网)──"
  local rmpat; rmpat="$(IFS='|'; echo "${REMOVE_KEYS[*]}")"
  run "rsync -az '$REPO_ROOT/deploy/v5/commercial-v5.env.overrides' '$KL_HOST:/tmp/commercial-v5.env.overrides'"
  sshk "set -e; if [ -f '$V5_ENV' ]; then echo '  ⚠ $V5_ENV 已存在 → 保留现网 env(权威=现网文件,含热修密钥),跳过派生;如确要重建请先手动移走该文件'; exit 0; fi; preserved_secret=''; pid=\$(systemctl show -p MainPID --value openclaude-v5-egress 2>/dev/null || true); if [ -n \"\$pid\" ] && [ \"\$pid\" != 0 ] && [ -r /proc/\$pid/environ ]; then preserved_secret=\$(tr '\\0' '\\n' < /proc/\$pid/environ | sed -n 's/^OC_EGRESS_SECRET=//p' | tail -n 1 || true); fi; if [ -z \"\$preserved_secret\" ]; then preserved_secret=\$(openssl rand -hex 32); fi; grep -Ev '^[[:space:]]*(${rmpat})=' '$V3_ENV' > '$V5_ENV.tmp' && { echo ''; echo '# ===== v5 overrides (deploy-v5.sh) ====='; cat /tmp/commercial-v5.env.overrides; printf '\nOC_EGRESS_SECRET=%s\n' \"\$preserved_secret\"; } >> '$V5_ENV.tmp' && mv '$V5_ENV.tmp' '$V5_ENV' && chmod 600 '$V5_ENV'"
  echo "── 4.5) release metadata 数据库前置硬门 ──"
  assert_repo_required_migrations
  assert_0151_runtime_privileges
  # 5) A/B + baseline guard 已在首次 harden 前安装；此处补 egress unit。
  echo "── 5) 安装 $V5_EGRESS_UNIT(A/B + baseline guard 已验证)──"
  run "rsync -az '$REPO_ROOT/deploy/v5/$V5_EGRESS_UNIT' '$KL_HOST:/etc/systemd/system/$V5_EGRESS_UNIT'"
  # bootstrap 没有旧 egress release 可做 saga；先把独立指针绑定初始 A 源码。后续普通
  # deploy --egress 会把它钉到对应不可变 release，且失败自动回切。
  sshk "set -e; rm -f '$V5_EGRESS_SRC.newlink.bootstrap'; ln -s '$REMOTE_SRC' '$V5_EGRESS_SRC.newlink.bootstrap'; mv -Tf '$V5_EGRESS_SRC.newlink.bootstrap' '$V5_EGRESS_SRC'"
  sshk "systemctl daemon-reload"
  strip_shared_baseline_env_keys
  # 5.5) 部署顺序守卫:P1a channel-aware 代码需共享库已加 runtime_channel 列(0088)。
  echo "── 5.5) 部署顺序守卫:校验 runtime_channel 列(0088)已应用 ──"
  assert_runtime_channel_column
  # 5.6) 模型权威地板的 DR 守卫(方案 §7 步 5)。
  # bootstrap 是**唯一**会重新派生 env 的路径(从 v3 env + overrides),而 cutover marker 的
  # 进程侧信号就在 env 里 —— 不补回来,重建后的 master 会以 baked 判定**静默**起来(flag 丢了,
  # 地板断言也看不到 marker),正是 R3-B4 要根治的那类分叉。DB marker 是跨主机权威,故以它为准。
  echo "── 5.6) 模型权威:按 DB cutover marker 回填 env(flag + marker)──"
  restore_model_authority_env_after_bootstrap
  # 6) 启动 + 环境隔离断言(egress 先起:master split 模式依赖 18892 已有人监听)
  echo "── 6) 启动 openclaude-v5-egress + openclaude-v5 + 环境隔离断言 ──"
  sshk "systemctl enable --now $V5_EGRESS_UNIT"
  sshk "systemctl enable --now $V5_UNIT"
  echo "  等待起活..."; run "sleep 4"
  sshk "systemctl show $V5_UNIT -p Environment | grep -q 'OPENCLAUDE_HOME=$V5_HOME' && echo '  ✓ OPENCLAUDE_HOME 隔离' || echo '  ✗ HOME 未隔离'"
  sshk "grep -q 'COMMERCIAL_AUTO_MIGRATE=0' '$V5_ENV' && echo '  ✓ AUTO_MIGRATE=0' || echo '  ✗ AUTO_MIGRATE 未关'"
  [[ "$DRY" == 1 ]] || smoke
  echo "✓ bootstrap 完成。下一步:Caddy 标签分流(独立、人工、加法式)。"
}

# egress 是全局单实例，不能直接使用任何 master slot 的 WorkingDirectory。显式
# --egress 才把独立 symlink 原子切到本次不可变 release；restart/活体/进程 cwd 任一
# 失败都回切调用方在部署起手时钉住的旧 release。unit 本身也从目标 release 安装，
# 防止源码与 systemd 声明跨代。
EGRESS_READY_LAST_STATE=""; EGRESS_READY_LAST_PID=""; EGRESS_READY_LAST_CWD=""; EGRESS_READY_LAST_HEALTH=""

# egress 冷启动会先加载 pricing/catalog/host identity，再 bind 18892；固定 sleep 会在宿主
# 抖动时把“尚未 ready”误判成坏 release。单次探针把 systemd/PID/cwd/health 绑在同一轮，
# 整个 SSH+curl transport 由本地 timeout 钉死，供下面绝对截止轮询消费。
# OCV5-391: run scripts/v5-egress-slots.sh on the production host (streamed, like the baseline guard).
egress_slots_remote() { # <active|install <rel>|flip [predrain-sec]|legacy>
  local a q args=""
  for a in "$@"; do printf -v q '%q' "$a"; args+=" $q"; done
  if commercial_policy_enabled && [[ "$1" != active ]]; then
    commercial_policy_rmt commercial_policy_egress "$@"
    return $?
  fi
  ssh "$KL_HOST" "bash -s --$args" < "$SCRIPT_DIR/v5-egress-slots.sh"
}

# Release dir of the egress process serving new connections (legacy unit or active slot).
egress_running_cwd() {
  egress_slots_remote active 2>/dev/null | awk 'NR == 1 { print $3 }'
}

# Restart the serving egress on the same release (env change): a slot flip when the slot
# templates are installed, else the legacy unit's restart.
egress_restart_in_place() {
  if ssh "$KL_HOST" "test -f '/etc/systemd/system/$V5_EGRESS_SLOT_SERVICE_TPL'"; then
    if [[ "${CP_EGRESS_RESTORE:-0}" == 1 ]]; then egress_slots_remote restore "$EGRESS_SLOT_PREDRAIN_SEC"
    else egress_slots_remote flip "$EGRESS_SLOT_PREDRAIN_SEC"; fi
  else
    ssh "$KL_HOST" "systemctl restart '$V5_EGRESS_UNIT'"
  fi
}

egress_release_ready_once() { # <expected-release> <require-authority-cap:0|1> <request-timeout-seconds>
  local expected="$1" require_cap="$2" request_timeout="${3:-2}" raw health_b64
  raw="$(timeout --signal=KILL "${request_timeout}s" ssh "$KL_HOST" "set +e
    u='$V5_EGRESS_UNIT'; best_t=-1
    for c in '$V5_EGRESS_UNIT' openclaude-v5-egress@A.service openclaude-v5-egress@B.service; do
      [[ \"\$(systemctl is-active \"\$c\" 2>/dev/null)\" == active ]] || continue
      t=\$(systemctl show -p ActiveEnterTimestampMonotonic --value \"\$c\" 2>/dev/null || echo 0)
      (( \${t:-0} > best_t )) && { u=\"\$c\"; best_t=\${t:-0}; }
    done
    state=\$(systemctl is-active \"\$u\" 2>/dev/null || true)
    pid=\$(systemctl show -p MainPID --value \"\$u\" 2>/dev/null || true)
    cwd=''
    if [[ \"\$pid\" =~ ^[1-9][0-9]*\$ ]]; then cwd=\$(readlink -f \"/proc/\$pid/cwd\" 2>/dev/null || true); fi
    hz=\$(curl -fsS --max-time '$request_timeout' http://172.31.0.1:18892/internal/v5/egress-health 2>/dev/null || true)
    printf '%s\\n%s\\n%s\\n' \"\$state\" \"\$pid\" \"\$cwd\"
    printf '%s' \"\$hz\" | base64 -w0
    printf '\\n'" 2>/dev/null)" || raw=""

  local -a lines=()
  mapfile -t lines <<<"$raw"
  EGRESS_READY_LAST_STATE="${lines[0]:-}"
  EGRESS_READY_LAST_PID="${lines[1]:-}"
  EGRESS_READY_LAST_CWD="${lines[2]:-}"
  health_b64="${lines[3]:-}"
  EGRESS_READY_LAST_HEALTH=""
  if [[ -n "$health_b64" ]]; then
    EGRESS_READY_LAST_HEALTH="$(printf '%s' "$health_b64" | base64 -d 2>/dev/null || true)"
  fi

  [[ "$EGRESS_READY_LAST_STATE" == active \
    && "$EGRESS_READY_LAST_PID" =~ ^[1-9][0-9]*$ \
    && "$EGRESS_READY_LAST_CWD" == "$expected" ]] || return 1
  jq -e '.ok == true and .role == "egress"' >/dev/null 2>&1 \
    <<<"$EGRESS_READY_LAST_HEALTH" || return 1
  if [[ "$require_cap" == 1 ]]; then
    jq -e --arg cap "$MODEL_AUTHORITY_EGRESS_CAP" '.capabilities | index($cap) != null' \
      >/dev/null 2>&1 <<<"$EGRESS_READY_LAST_HEALTH" || return 1
  fi
  return 0
}

wait_for_egress_release_ready() { # <expected-release> <require-authority-cap:0|1> [timeout-seconds]
  local expected="$1" require_cap="$2" wait_seconds="${3:-30}" deadline remaining request_timeout
  [[ "$require_cap" =~ ^[01]$ && "$wait_seconds" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ egress readiness 参数非法(require_cap=$require_cap timeout=$wait_seconds)" >&2
    return 2
  }
  deadline=$((SECONDS + wait_seconds))
  EGRESS_READY_LAST_STATE=""; EGRESS_READY_LAST_PID=""; EGRESS_READY_LAST_CWD=""; EGRESS_READY_LAST_HEALTH=""
  echo "── 有界轮询等待 egress release ready(≤${wait_seconds}s,cwd=$expected,cap=$require_cap)──"
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    request_timeout="$remaining"; (( request_timeout > 2 )) && request_timeout=2
    (( request_timeout < 1 )) && request_timeout=1
    if egress_release_ready_once "$expected" "$require_cap" "$request_timeout"; then
      echo "  ✓ egress ready(state=$EGRESS_READY_LAST_STATE pid=$EGRESS_READY_LAST_PID cwd=$EGRESS_READY_LAST_CWD)"
      return 0
    fi
    (( SECONDS >= deadline )) && break
    sleep 1
  done
  echo "✗ egress 在 ${wait_seconds}s 内未从预期 release 就绪:$expected" >&2
  echo "  last state=${EGRESS_READY_LAST_STATE:-<empty>} pid=${EGRESS_READY_LAST_PID:-<empty>} cwd=${EGRESS_READY_LAST_CWD:-<empty>}" >&2
  echo "  last egress health: ${EGRESS_READY_LAST_HEALTH:-<empty>}" >&2
  return 1
}

# 2026-07-17 goal 事故门禁补强:激活后真跑一个 codex 引擎聊天 turn(canary 账号,
# WS 全链路,PUT 建会话→inbound.message→text 判成)。背景:goal bug 致 codex 引擎
# 100% turn 必挂时,健康端点/调度器 smoke 全绿——没有任何门跑过真 turn。
# 失败 = 与 full smoke 同级的强校验失败(走对称补偿回滚)。V5_SMOKE_TURN=0 可跳过
# (紧急场景明示豁免;默认必跑)。
verify_candidate_ccb_ledger_cost() { # <session-id> <model>
  local session_id="$1" model="$2" proof i
  [[ "$session_id" =~ ^smoketurn[a-z0-9]+$ ]] || {
    echo "✗ candidate CCB ledger proof session 非法:$session_id" >&2
    return 1
  }
  [[ "$model" == deepseek-v4-flash ]] || {
    echo "✗ candidate CCB ledger proof model 非法:$model" >&2
    return 1
  }
  # 0% candidate 的 CCB 请求仍经单例 egress 出站；egress cost-event 固定投递
  # deploy_state.desired_control_slot 对应的 18894（此时仍是旧 active），所以真实
  # debit 会落 PG、live cost frame 却只会在旧 active 广播。按本次 smoke 生成的
  # 唯一 client session + 精确 model + canary 邮箱核对 tape/cost/usage/ledger 同一
  # 事务结果。usage_records.session_id 是 engine session，不能拿它匹配 client
  # session；不允许用“最近一条 DeepSeek usage”之类模糊证据放宽门禁。
  for i in $(seq 1 10); do
    proof="$(remote_model_authority_psql_app "
SELECT CASE WHEN COUNT(*) = 1 THEN 'ok' ELSE 'missing' END
  FROM client_session_turn_tapes t
  JOIN users u ON t.user_id = 'c:' || u.id::text
  JOIN turn_tape_cost_components tc
    ON tc.user_id = t.user_id
   AND tc.session_id = t.session_id
   AND tc.tape_id = t.tape_id
   AND tc.billing_anchor_id = t.billing_anchor_id
  JOIN usage_records ur
    ON ur.user_id = u.id
   AND ur.request_id = tc.request_id
   AND ur.turn_key = t.turn_key
  JOIN credit_ledger cl ON cl.id = ur.ledger_id
 WHERE u.email = 'v5-canary@claudeai.chat'
   AND t.session_id = '$session_id'
   AND t.status = 'completed'
   AND ur.model = '$model'
   AND ur.status = 'success'
   AND ur.cost_credits > 0
   AND tc.cost_credits = ur.cost_credits
   AND ur.created_at >= clock_timestamp() - interval '10 minutes'
   AND cl.user_id = ur.user_id
   AND cl.reason = 'chat'
   AND cl.ref_type = 'usage_record'
   AND cl.ref_id = ur.id::text
   AND cl.delta = -ur.cost_credits
" 2>/dev/null || true)"
    if [[ "$proof" == ok ]]; then
      echo "turn-canary: TURN_OK model=$model exact_text=2 final=true cost_evidence=ledger session=$session_id"
      return 0
    fi
    sleep 1
  done
  echo "✗ candidate CCB ledger proof 未在截止时间内形成精确 usage+ledger 闭环(session=$session_id model=$model)" >&2
  return 1
}

# 真 turn 矩阵默认 antigravity-gemini-4-neon(Antigravity 引擎)+ deepseek-v4-flash(CCB)。
# grok-build 已在商业版下线隐藏；不再默认消耗 GPT 额度，Codex 引擎覆盖改由显式 V5_TURN_MODELS 打开。
# 稳定 lane 每个 turn 仍严格要求三信号(exactText='2' + isFinal + cost_charged)。
# 只有 0% candidate/promote-candidate 的 deepseek-v4-flash 因 cost-event 必然投旧 active，
# 才允许用同一 smoke session 的精确 usage+ledger 闭环替代 live cost frame；finalize
# 交接 control VIP 后仍必须回到 live frame，不能把 candidate 拓扑例外扩散到稳定态。
V5_TURN_ENGINE_MATRIX_DEFAULT="antigravity-gemini-4-neon deepseek-v4-flash"
smoke_turn_matrix() { # <pinned master release> [port] [lane]
  local release="$1" port="${2:-$ACTIVE_PORT}" lane="${3:-stable}" model models cost_evidence_mode
  local turn_model_rc=0 quota_degraded=0 deepseek_passed=0 primary_passed=0 ran_count=0 fallback_cost_mode=live
  local -a model_list=()
  SMOKE_TURN_QUOTA_FALLBACK_MODEL=""
  SMOKE_TURN_QUOTA_FALLBACK_REASON=""
  SMOKE_TURN_DUAL_ENGINE_PASSED=0
  if [[ "${V5_SMOKE_TURN:-1}" != 1 ]]; then
    record_gate_waiver smoke-turn "V5_SMOKE_TURN=0 关闭了双引擎真 turn 矩阵(mode=$MODE release=$release)" || return 1
    echo "  · 双引擎真 turn 矩阵已显式豁免(V5_SMOKE_TURN=0;已登记 durable debt,下次普通发布必须真跑)"
    return 0
  fi
  if [[ "${V5_CANARY_REQUIRE_COST:-1}" == 0 ]]; then
    record_gate_waiver canary-turn-cost "V5_CANARY_REQUIRE_COST=0 关闭了真 turn 的计费到账断言(mode=$MODE)" || return 1
  fi
  if [[ "$VALIDATION_PROFILE" == skip-grok ]]; then
    [[ -z "${V5_TURN_MODELS+x}" ]] || { echo '✗ scoped matrix rejects ambient model override' >&2; return 1; }
    local -a filtered=()
    local m saw_grok=0
    for m in $V5_TURN_ENGINE_MATRIX_DEFAULT; do
      if [[ "$m" == grok-build ]]; then
        saw_grok=1
      else
        filtered+=("$m")
      fi
    done
    if [[ "$saw_grok" != 1 ]]; then
      echo "✗ skip-grok 仅可排除 grok-build，当前默认矩阵($V5_TURN_ENGINE_MATRIX_DEFAULT)已不含 grok-build，拒绝借旧豁免跳过其它引擎。" >&2
      return 1
    fi
    model_list=("${filtered[@]}")
    models="${model_list[*]}"
    echo "── batch validation profile=skip-grok: Grok matrix SKIPPED; DeepSeek true turn required(models=$models,port=$port,lane=$lane)──"
  else
    models="${V5_TURN_MODELS:-$V5_TURN_ENGINE_MATRIX_DEFAULT}"
    local normalized_models="${models//$'\r'/ }"
    normalized_models="${normalized_models//$'\n'/ }"
    read -ra model_list <<<"$normalized_models"
    echo "── 双引擎真 turn 矩阵(models=${model_list[*]},port=$port,lane=$lane)──"
  fi
  if [[ "${#model_list[@]}" -eq 0 ]]; then
    echo "✗ 真 turn 矩阵模型列表为空(V5_TURN_MODELS=${V5_TURN_MODELS:-<unset>})，拒绝空跑通过或销账。" >&2
    return 1
  fi
  for model in "${model_list[@]}"; do
    cost_evidence_mode=live
    if [[ ( "$lane" == canary-ready || "$lane" == promote-candidate ) && "$model" == deepseek-v4-flash ]]; then
      cost_evidence_mode=candidate-ledger
    fi
    turn_model_rc=0
    smoke_turn_canary "$release" "$port" "$model" "$cost_evidence_mode" || turn_model_rc=$?
    if [[ "$turn_model_rc" == 0 ]]; then
      ran_count=$((ran_count + 1))
      case "$model" in
        antigravity-gemini-4-neon|antigravity-gemini-4-hydrogen|grok-build) primary_passed=1 ;;
        deepseek-v4-flash) deepseek_passed=1 ;;
      esac
      continue
    fi
    if [[ "$turn_model_rc" == 4 ]] && declare -F v5_handle_smoke_turn_quota_fallback >/dev/null 2>&1 \
      && v5_handle_smoke_turn_quota_fallback "$model" "$lane" "$release" "$port"; then
      quota_degraded=1
      continue
    fi
    echo "✗ 真 turn 矩阵失败(model=$model port=$port rc=$turn_model_rc):引擎未出正文/未收尾/未计费。" >&2
    return 1
  done
  if [[ "$quota_degraded" == 1 && "$deepseek_passed" != 1 ]]; then
    [[ "$lane" == canary-ready || "$lane" == promote-candidate ]] && fallback_cost_mode=candidate-ledger
    smoke_turn_canary "$release" "$port" "deepseek-v4-flash" "$fallback_cost_mode" || {
      echo "✗ 真 turn 矩阵降级兜底失败(model=deepseek-v4-flash port=$port)" >&2; return 1; }
    ran_count=$((ran_count + 1))
    deepseek_passed=1
  fi
  if [[ "$ran_count" -eq 0 ]]; then
    echo "✗ 真 turn 矩阵未实际执行任何有效模型探针，拒绝判定通过。" >&2
    return 1
  fi
  if [[ "$quota_degraded" == 1 ]]; then
    echo "  ✓ 真 turn 矩阵软降级通过(grok-build=上游429软告警,未落阻断债; deepseek-v4-flash=通过)"
  elif [[ "$VALIDATION_PROFILE" == normal ]]; then
    if [[ "$primary_passed" == 1 && "$deepseek_passed" == 1 ]]; then
      SMOKE_TURN_DUAL_ENGINE_PASSED=1
      if [[ -n "${SMOKE_TURN_DUAL_ENGINE_STATE_FILE:-}" ]]; then
        printf '1\n' >"$SMOKE_TURN_DUAL_ENGINE_STATE_FILE" || return 1
      fi
      clear_gate_waiver smoke-turn
      [[ "${V5_CANARY_REQUIRE_COST:-1}" == 0 ]] || clear_gate_waiver canary-turn-cost
      echo "  ✓ 双引擎真 turn 矩阵全部通过(${model_list[*]})"
    else
      echo "  ✓ 自定义真 turn 探针通过(${model_list[*]}；未同时覆盖双引擎，不自动销账完整矩阵债)"
    fi
  else
    echo '  ✓ DeepSeek true turn passed; Grok matrix SKIPPED by recorded batch scope'
  fi
}

# ══════════ 最小功能核(2026-07-26 出口矩阵整改;审计 1)══════════
# 【判据】任何一条会改变用户流量走向的 lane,过门之后必须能证明同一组用户可见事实:
#   ① 真 turn:双引擎(codex + ccb)各一条,三信号判成(正文精确、干净收尾、计费到账);
#   ② 真浏览器旅程 J1-J5:UI 登录 / 附件全链 / 目标入口 / 发送 / 送达上屏。
# 旧状态是出口矩阵残缺:journey 只挂 deploy 与 dist 的成功出口,candidate 回归矩阵只挂
# canary lane,于是「canary→promote→finalize」这条 playbook 声明的普通发布通道全程不跑
# journey,而日常首选的 deploy/--with-dist 完全不跑 candidate 回归矩阵 —— 每次上线都有
# 一半 E2E 没执行过。此处收口成**一个函数**,各 lane 复用,禁止各 lane 各写一套。
# 适用 lane:deploy / --dist / canary READY / promote / finalize / activate-emergency-tuple(非阻断)。
minimum_functional_core() { # <lane-label> <pinned release> <port>
  local lane="$1" release="$2" port="$3"
  SMOKE_TURN_QUOTA_FALLBACK_MODEL=""
  SMOKE_TURN_QUOTA_FALLBACK_REASON=""
  SMOKE_TURN_DUAL_ENGINE_PASSED=0
  validation_scope_bind || return 1
  if [[ "$VALIDATION_PROFILE" == skip-grok ]]; then
    [[ -z "${V5_TURN_MODELS+x}" && "${V5_SMOKE_TURN:-1}" == 1 && "${V5_SMOKE_E2E:-1}" == 1 && "${V5_CANARY_REQUIRE_COST:-1}" == 1 ]] || return 1
    echo "══ minimum functional core(profile=skip-grok,lane=$lane,release=$release,port=$port): Grok SKIPPED; full DeepSeek checks required ══"
  else
    echo "══ 最小功能核(lane=$lane,release=$release,port=$port)══"
  fi
  validation_scope_receipt running "$release" pending pending || return 1
  # B3:默认 turn 组 ∥ E2E。两条真 turn 共用 v5-canary@claudeai.chat,并发会撞配额/会话,
  # 故矩阵内部保持串行;E2E 与 turn 无数据依赖才并行。OC_V5_SMOKE_PARALLEL=0 回退全串行。
  if [[ "${OC_V5_SMOKE_PARALLEL:-1}" != 1 ]]; then
    echo "  · OC_V5_SMOKE_PARALLEL=0 → 全串行(kill-switch)"
    smoke_turn_matrix "$release" "$port" "$lane" || {
      validation_scope_receipt failed "$release" failed not-run || return 1
      echo "✗ 最小功能核失败(lane=$lane):真 turn 矩阵未通过。" >&2; return 1; }
    smoke_e2e_journey "$port" || {
      validation_scope_receipt failed "$release" passed failed || return 1
      echo "✗ 最小功能核失败(lane=$lane):E2E 用户旅程未通过。" >&2; return 1; }
    validation_scope_receipt passed "$release" passed passed || return 1
    [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]] || validation_scope_clear_repaid
    if [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]]; then
      echo "  JOURNEY_FALLBACK_RECEIPT release=$release port=$port model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON"
      echo "  ✓ 最小功能核软降级通过(lane=$lane):deepseek-v4-flash 真 turn + 完整 J1-J5(grok-build=上游429软告警,未落阻断债)"
    elif [[ "$VALIDATION_PROFILE" == normal ]]; then echo "  ✓ 最小功能核通过(lane=$lane):双引擎真 turn + J1-J5 旅程"
    else echo "  ✓ scoped functional core passed(lane=$lane): DeepSeek true turn + full J1-J5; Grok SKIPPED"; fi
    return 0
  fi
  echo "  · smoke 并行:真 turn 矩阵 ∥ E2E J1-J5(双引擎 turn 仍串行;同 canary 账号)"
  local turn_log e2e_log fb_file dual_file turn_rc=0 e2e_rc=0 turn_pid e2e_pid errexit_was_on=0 fb_line="" fb_model="" fb_reason=""
  turn_log="$(mktemp "${TMPDIR:-/tmp}/oc-v5-smoke-turn.XXXXXX")" || return 1
  e2e_log="$(mktemp "${TMPDIR:-/tmp}/oc-v5-smoke-e2e.XXXXXX")" || { rm -f "$turn_log"; return 1; }
  fb_file="$(mktemp "${TMPDIR:-/tmp}/oc-v5-smoke-fb.XXXXXX")" || { rm -f "$turn_log" "$e2e_log"; return 1; }
  dual_file="$(mktemp "${TMPDIR:-/tmp}/oc-v5-smoke-dual.XXXXXX")" || { rm -f "$turn_log" "$e2e_log" "$fb_file"; return 1; }
  [[ $- == *e* ]] && errexit_was_on=1
  set +e
  QUOTA_FALLBACK_STATE_FILE="$fb_file" SMOKE_TURN_DUAL_ENGINE_STATE_FILE="$dual_file" \
    smoke_turn_matrix "$release" "$port" "$lane" >"$turn_log" 2>&1 &
  turn_pid=$!
  smoke_e2e_journey "$port" >"$e2e_log" 2>&1 &
  e2e_pid=$!
  wait "$turn_pid"; turn_rc=$?
  wait "$e2e_pid"; e2e_rc=$?
  [[ -r "$dual_file" && "$(cat "$dual_file")" == "1" ]] && SMOKE_TURN_DUAL_ENGINE_PASSED=1
  rm -f "$dual_file"
  local fb_read_ok=1
  [[ -r "$fb_file" ]] && fb_line="$(cat "$fb_file")" || fb_read_ok=0
  rm -f "$fb_file"
  if [[ "$fb_read_ok" != 1 ]] || { [[ -z "$fb_line" ]] && grep -q 'QUOTA_FALLBACK_AUDIT' "$turn_log" 2>/dev/null; }; then
    echo "✗ 并行降级状态文件读取失败或缺失，拒绝跳过 DeepSeek J1-J5 验收" >&2
    e2e_rc=1
  elif [[ -n "$fb_line" ]]; then
    fb_model="${fb_line%%|*}"
    fb_reason="${fb_line#*|}"
    SMOKE_TURN_QUOTA_FALLBACK_MODEL="$fb_model"
    SMOKE_TURN_QUOTA_FALLBACK_REASON="$fb_reason"
  fi
  if [[ "$turn_rc" == 0 && -n "$fb_model" && -n "$fb_reason" ]]; then
    if [[ "${V5_SMOKE_E2E:-1}" != 1 ]]; then
      echo "✗ 并行模式检测到外部渠道配额耗尽软降级，但 V5_SMOKE_E2E!=1 禁止豁免 DeepSeek J1-J5 旅程收据" >&2
      e2e_rc=1
    else
      echo "  ⚠ 检测到上游配额耗尽软降级(初轮 e2e_rc=$e2e_rc)，强制使用 $fb_model($fb_reason) 跑完并取得完整 DeepSeek J1-J5 收据" >&2
      SMOKE_TURN_QUOTA_FALLBACK_MODEL="$fb_model" SMOKE_TURN_QUOTA_FALLBACK_REASON="$fb_reason" smoke_e2e_journey "$port" >"$e2e_log" 2>&1
      e2e_rc=$?
    fi
  fi
  [[ "$errexit_was_on" == 1 ]] && set -e
  echo "── 真 turn 矩阵日志 ──"
  sed 's/^/  [turn] /' "$turn_log" || true
  echo "── E2E 旅程日志 ──"
  sed 's/^/  [e2e] /' "$e2e_log" || true
  rm -f "$turn_log" "$e2e_log"
  validation_scope_receipt "$([[ "$turn_rc" == 0 && "$e2e_rc" == 0 ]] && echo passed || echo failed)" "$release"     "$([[ "$turn_rc" == 0 ]] && echo passed || echo failed)" "$([[ "$e2e_rc" == 0 ]] && echo passed || echo failed)" || return 1
  if [[ "$turn_rc" != 0 || "$e2e_rc" != 0 ]]; then
    echo "✗ 最小功能核失败(lane=$lane):turn_rc=$turn_rc e2e_rc=$e2e_rc" >&2
    return 1
  fi
  [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]] || validation_scope_clear_repaid
  if [[ -n "${SMOKE_TURN_QUOTA_FALLBACK_MODEL:-}" ]]; then
    echo "  JOURNEY_FALLBACK_RECEIPT release=$release port=$port model=$SMOKE_TURN_QUOTA_FALLBACK_MODEL reason=$SMOKE_TURN_QUOTA_FALLBACK_REASON"
    echo "  ✓ 最小功能核软降级通过(lane=$lane):deepseek-v4-flash 真 turn ∥ 完整 J1-J5(grok-build=上游429软告警,未落阻断债)"
  elif [[ "$VALIDATION_PROFILE" == normal ]]; then echo "  ✓ 最小功能核通过(lane=$lane):双引擎真 turn ∥ J1-J5 旅程"
  else echo "  ✓ scoped functional core passed(lane=$lane): DeepSeek true turn ∥ full J1-J5; Grok SKIPPED"; fi
}

# ══════════ 公网面 + 资产面验证(2026-07-26;审计 8)══════════
# 背景三个盲区:
#  ① deploy/--dist 的成功出口没有任何一层经 Caddy 公网入口验证 —— smoke 全程 ssh 打
#     127.0.0.1:port,journey 走 ssh 隧道直连 master 端口。Caddy 落错 slot / 配置漂移
#     不会被任何门发现。verify_routing 现成(带 Host 头打 CADDY_HTTP_PORT,断言 ok:true
#     且响应 slot == 期望 slot),接上即可。
#  ② dist_handshake_smoke 只 curl `/` 抓 index.html 的 oc-build meta,不证明它引用的
#     哈希 JS 能 200。资产是加法式 rsync 进 union 池,一次部分失败 = 用户白屏而握手照样绿。
#  ③ admin.html 是 vite 第二入口且**故意不注入 oc-build**,dist 握手只校验 index.html
#     → admin 后台整体白屏可以带门全绿上线。
# ②③ 的修法收在 verify_asset_surface,并**并入 dist_handshake_smoke** —— 那样 deploy/--dist/
# finalize 三个握手点一次到位,不用每条 lane 各记得挂一遍。
verify_public_surface() { # <lane-label>
  local lane="$1"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 公网面验证(Caddy Host 头 → 期望 slot)+ 资产面验证(index.html 首个 /assets/*.js + /admin.html)"
    return 0
  fi
  echo "── 公网面验证(经 Caddy $CADDY_HTTP_PORT,断言 ok:true ∧ slot=期望;lane=$lane)──"
  KL_HOST="$KL_HOST" V5_ENV="$V5_ENV" ASSETS_POOL="$V5_ASSETS_POOL" CADDY_HTTP_PORT="$CADDY_HTTP_PORT" \
    bash "$SCRIPT_DIR/v5-caddy-apply.sh" --verify || {
    echo "✗ 公网面验证失败:Caddy 入口未确认落到期望 slot(公网用户看到的可能不是刚部署的这一份)。" >&2
    return 1
  }
  # 资产面通常并在 dist_handshake_smoke 里(它有 DIST_BUILD_ID 权威);不带 --with-dist 的普通
  # deploy 不跑握手,资产可达性就落在这里补上(release 里那份 dist 仍是用户真正加载的那份)。
  [[ "$WITH_DIST" == 1 ]] || verify_asset_surface "${ACTIVE_PORT:-$V5_PORT}" || return 1
}

# 资产可达性:解析线上 index.html 首个 /assets/*.js → GET 断言 200 + JS Content-Type;
# 再断言 /admin.html 200 且其首个 /assets/*.js 可达(admin 是第二入口,不带 oc-build)。
verify_asset_surface() { # <port>
  local port="$1"
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 资产可达性断言(index.html + admin.html 各自首个 /assets/*.js)"; return 0; }
  echo "── 资产面验证(哈希 chunk 真能 200;union 池加法同步的部分失败=白屏但握手绿)──"
  local page asset code ctype
  for page in / /admin.html; do
    local html
    html="$(ssh -n "$KL_HOST" "curl -fsS --max-time 10 'http://127.0.0.1:${port}${page}'" 2>/dev/null)" || {
      echo "✗ 资产面验证:GET $page 失败(port=$port)——入口 HTML 不可达。" >&2
      return 1
    }
    asset="$(grep -o '/assets/[A-Za-z0-9._-]*\.js' <<<"$html" | head -1)"
    [[ -n "$asset" ]] || {
      echo "✗ 资产面验证:$page 未引用任何 /assets/*.js(vite 产物残缺/入口 HTML 不是构建产物)。" >&2
      return 1
    }
    code="$(ssh -n "$KL_HOST" "curl -s -o /dev/null -w '%{http_code}' --max-time 10 'http://127.0.0.1:${port}${asset}'" 2>/dev/null || true)"
    [[ "$code" == 200 ]] || {
      echo "✗ 资产面验证:$page 引用的 $asset HTTP=$code(≠200)—— 用户拿到 HTML 但 JS 404 = 白屏。" >&2
      return 1
    }
    ctype="$(ssh -n "$KL_HOST" "curl -s -o /dev/null -w '%{content_type}' --max-time 10 'http://127.0.0.1:${port}${asset}'" 2>/dev/null || true)"
    grep -qiE 'javascript|ecmascript' <<<"$ctype" || {
      echo "✗ 资产面验证:$asset Content-Type=$ctype 不是 JS —— SPA fallback 把 404 兜成了 index.html。" >&2
      return 1
    }
    echo "  ✓ $page → $asset 200 ($ctype)"
  done
}

# 2026-07-26 安全整改:sourcemap 封堵活体门(第四层)。前三层是"配置对了应该没事"
# (vite hidden / rsync --exclude / Caddy 404),这一层是**活体证明**:真的从 Caddy
# 取一次 .map,断言拿不到 200。为什么必须有:三层里任意一层被后人改回去(改 vite、
# 改池子同步、重生成 Caddyfile 时漏了 handle 顺序)都不会有任何报错,只会静默重新
# 泄漏全量源码 —— 正是 2026-07-26 之前的状态。
#
# 探测对象取**池子里真实存在的一个 .map**(存量 7312 个),没有则回退到一个必然不
# 存在的路径:两种情况都必须非 200。前者证明"拦截生效",后者至少证明"没有目录遍历"。
# 走 Caddy(带 Host 头 + $CADDY_HTTP_PORT),不走 master 端口 —— 拦截规则在 Caddy 层。
#
# 铁律遵循:远端 heredoc 退出码必须接(不接 = fail-open,requiredMigrations 就这样漏过);
# 不硬编码 :80;curl 失败(连不上)与"拿到 200"分开判 —— 前者是探测本身坏了,同样 fail-loud。
smoke_sourcemap_sealed() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] sourcemap 封堵活体门:经 Caddy 取 *.map 断言非 200"
    return 0
  fi
  echo "── smoke:sourcemap 封堵活体门(经 Caddy:${CADDY_HTTP_PORT})──"
  if ! ssh "$KL_HOST" bash -s -- "$V5_ASSETS_POOL" "$CADDY_HTTP_PORT" <<'REMOTE'
set -euo pipefail
POOL="$1"; PORT="$2"
# ① 配置层断言:live Caddyfile 必须真的有拦截块。
#    没这一条,池子被清空后 curl 探测会退化成"文件本来就不存在 → 404",门变空断言。
#    注意 caddy_render_reload 只在 canary/finalize/abort 流程调 —— 普通 deploy 不重渲染,
#    所以改了模板必须显式跑 scripts/v5-caddy-apply.sh --apply,本断言就是那一步的活体回执。
#
#    【断言形态的由来,别再改回去】守卫**嵌在** handle /assets/* 内、被 route 包住:
#      handle /assets/* { root * POOL; route { @sourcemap path *.map; respond @sourcemap 404; file_server } }
#    早期版本把它写成独立 handle 排在 /assets 之前,并在这里断言"文本行号更小"——
#    那个前提是错的:Caddyfile adapter 会按路径特异性给同组 handle 重排,/assets/* 反而
#    排到前面,*.map 永不命中,而文本断言照样绿(2026-07-26 实测线上仍 200)。
#    所以这里**不再断言文本行号**,只断言"守卫在 /assets 块内、route 内、respond 早于 file_server"。
CADDYFILE=/etc/caddy/Caddyfile
if [ ! -r "$CADDYFILE" ]; then
  echo "✗ 读不到 $CADDYFILE,无法确认 sourcemap 拦截已生效" >&2
  exit 1
fi
assets_block="$(awk '/^\thandle \/assets\/\*/{f=1} f{print} f&&/^\t}/{exit}' "$CADDYFILE")"
if [ -z "$assets_block" ]; then
  echo "✗ live Caddyfile 找不到 handle /assets/* 块 —— 需先跑 scripts/v5-caddy-apply.sh --apply" >&2
  exit 1
fi
for needle in 'route {' '@sourcemap path *.map' 'respond @sourcemap 404'; do
  if ! printf '%s\n' "$assets_block" | grep -qF "$needle"; then
    echo "✗ live Caddyfile 的 /assets 块内缺 [$needle] —— 需先跑 scripts/v5-caddy-apply.sh --apply" >&2
    exit 1
  fi
done
r_line="$(printf '%s\n' "$assets_block" | grep -nF 'respond @sourcemap 404' | head -1 | cut -d: -f1)"
f_line="$(printf '%s\n' "$assets_block" | grep -nF 'file_server'            | head -1 | cut -d: -f1)"
if [ -z "$r_line" ] || [ -z "$f_line" ] || [ "$r_line" -ge "$f_line" ]; then
  echo "✗ live Caddyfile 的 route 内 respond(${r_line:-<none>})未排在 file_server(${f_line:-<none>})之前 —— 拦不住" >&2
  exit 1
fi

# ② 活体断言:取池内任意一个真实 .map 探测;池已清空则用必然不存在的哨兵路径。
#    两种情况都必须非 200(前者证明拦截生效,后者至少证明没有目录遍历)。
probe="$(find "$POOL/assets" -maxdepth 1 -name '*.map' -printf '%f\n' 2>/dev/null | head -1)"
[ -n "$probe" ] || probe="oc-sourcemap-seal-probe.js.map"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
  -H 'Host: claudeai.chat' "http://127.0.0.1:${PORT}/assets/${probe}" 2>/dev/null || echo "000")"
if [ "$code" = "000" ]; then
  echo "✗ sourcemap 探测本身失败(curl 连不上 Caddy:${PORT}) probe=${probe}" >&2
  exit 1
fi
if [ "$code" = "200" ]; then
  echo "✗ sourcemap 仍可公网获取:/assets/${probe} → HTTP 200(源码泄漏)" >&2
  exit 1
fi
echo "  · sourcemap 已封堵:/assets/${probe} → HTTP ${code}"
REMOTE
  then
    echo "✗✗ sourcemap 封堵门失败 —— 前端源码可能正经公网泄漏。" >&2
    echo "   排查:①Caddyfile 是否含 @sourcemap 且排在 handle /assets/* 之前" >&2
    echo "        (bash scripts/v5-caddy-apply.sh 重生成并看 self-check)" >&2
    echo "        ②资产池同步是否漏了 --exclude='*.map'" >&2
    echo "        ③vite.config.ts 的 build.sourcemap 是否被改回 true" >&2
    return 1
  fi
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

# C5:rollback 收尾后的 real-turn canary —— **非阻断**。回滚本体必须能落地,故这里
# 的真 turn 只做"回滚后引擎是否真能出正文"的健康观测:失败只大声告警,**绝不**反向翻回
# 已成功的回滚(回滚往往正是在引擎已坏时执行,再拿 turn 结果当门会把救援自我否决)。
# V5_SMOKE_TURN=0 显式豁免(与 deploy 侧同一开关)。
# 2026-07-26(审计 10)第二参数化 lane 标签:逃生/单轴翻转通道(emergency tuple、model
# authority epoch fence、runtime tape batching)改的正是「agent turn 能不能出正文」这条链,
# 但它们此前只有健康端点级证据(master 的 /healthz 根本不经过容器)。给它们挂**非阻断**真 turn:
# 逃生通道不该被新门挡住(那会把救援自我否决),但「逃生成功」本身必须留下证据而不是全凭健康端点。
smoke_turn_canary_advisory() { # <pinned master release> [lane-label]
  local release="$1" lane="${2:-rollback}"
  [[ "${V5_SMOKE_TURN:-1}" == 1 ]] || { echo "  · real-turn canary 已显式豁免(V5_SMOKE_TURN=0)"; return 0; }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] real-turn canary($lane 后·非阻断)@ $release"
    return 0
  fi
  echo "── $lane 后 real-turn canary(非阻断观测,port=$ACTIVE_PORT)──"
  if smoke_turn_canary "$release"; then
    echo "  ✓ $lane 后 real-turn canary 通过(引擎可出正文且计费到账)。"
  else
    echo "⚠⚠ $lane 后 real-turn canary 未通过(非阻断:$lane 已落地,不翻回)。引擎可能仍不健康,请人工核查 turn 主链路。" >&2
    echo "   健康端点绿 ≠ agent turn 能出正文(2026-07-17 goal 事故正是这一对);release=$release port=$ACTIVE_PORT。" >&2
  fi
  return 0
}

