# shellcheck shell=bash
# Sourced by scripts/deploy-v5-selfhost.sh (01-preflight-and-bootstrap.sh); do not execute directly.

# ── 只读检查 ─────────────────────────────────────────────────────────────

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令 $1。补救: 安装后再跑。"
}

port_in_use() {
  local port="$1"
  ss -H -ltn "sport = :$port" 2>/dev/null | grep -q .
}

PERSONAL_UNIT_RETIRED=0
assert_personal_alive() {
  local st en code
  PERSONAL_UNIT_RETIRED=0
  st="$(systemctl is-active "$PERSONAL_UNIT" 2>/dev/null || true)"
  en="$(systemctl is-enabled "$PERSONAL_UNIT" 2>/dev/null || true)"
  if [[ "$st" == inactive ]] && [[ "$en" == disabled || "$en" == masked || "$en" == not-found ]]; then
    PERSONAL_UNIT_RETIRED=1
    log "  - 个人版 $PERSONAL_UNIT 已停用退役(enabled=$en, active=$st)，跳过旧个人版存活检查"
    return 0
  fi
  [[ "$st" == active ]] || die "个人版 $PERSONAL_UNIT 不是 active(当前=${st:-<none>}, enabled=${en:-<none>})。部署不得在个人版掉线时继续。补救: systemctl start $PERSONAL_UNIT 并确认 127.0.0.1:$PERSONAL_PORT/healthz 为 200。"
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${PERSONAL_PORT}/healthz" || true)"
  [[ "$code" == 200 ]] || die "个人版 127.0.0.1:${PERSONAL_PORT}/healthz 不是 200(got=${code:-<empty>})。补救: 先恢复个人版再部署。"
}

assert_secrets() {
  [[ -f "$SECRETS_ENV" ]] || die "缺少 $SECRETS_ENV。补救: 确认本机模型密钥文件存在。"
  grep -qE '^ARK_CODING_PLAN_KEY=.+' "$SECRETS_ENV" \
    || die "$SECRETS_ENV 未包含非空 ARK_CODING_PLAN_KEY(glm-5.2 必需)。补救: 写入该键后再跑(脚本不会把密钥打印到 stdout)。"
}

assert_runtime_image() {
  local id
  id="$(docker image inspect --format '{{.Id}}' "$RUNTIME_IMAGE" 2>/dev/null || true)"
  [[ -n "$id" ]] || die "本机没有 runtime 镜像 $RUNTIME_IMAGE。本方案不 build 镜像。补救: 先把该 slim 镜像 load/tag 到本机 docker。"
  log "  ✓ runtime image $RUNTIME_IMAGE id=${id:0:19}…"
}

subnet_conflict() {
  local nets info subnet
  nets="$(docker network ls -q 2>/dev/null || true)"
  [[ -n "$nets" ]] || return 1
  while IFS= read -r id; do
    [[ -n "$id" ]] || continue
    info="$(docker network inspect -f '{{.Name}} {{range .IPAM.Config}}{{.Subnet}}{{end}}' "$id" 2>/dev/null || true)"
    subnet="${info##* }"
    [[ "$subnet" == 172.31.0.0/16 ]] || continue
    [[ "$info" == openclaude-v5-net* ]] && continue
    echo "$info"
    return 0
  done <<<"$nets"
  return 1
}

preflight_residue() {
  local leftover
  if docker network inspect openclaude-v5-net >/dev/null 2>&1; then
    die "发现 docker 网络 openclaude-v5-net。视为 V5 残留,拒绝自动 adopt/删除。补救: 人工确认来源后自行 docker network rm,或若这是本 selfhost 实例请改跑 --deploy。"
  fi
  leftover="$(docker ps -a --filter label=com.openclaude.v3.runtime_channel=v5 --format '{{.ID}} {{.Names}}' 2>/dev/null || true)"
  [[ -z "$leftover" ]] || die "发现 channel=v5 容器:
$leftover
拒绝自动 adopt/删除。补救: 人工确认后 docker rm,或改跑 --deploy。"
  leftover="$(docker volume ls --filter label=com.openclaude.v3.runtime_channel=v5 --format '{{.Name}}' 2>/dev/null || true)"
  [[ -z "$leftover" ]] || die "发现 channel=v5 volume:
$leftover
拒绝自动 adopt/删除。补救: 人工确认后 docker volume rm。"
  leftover="$(docker volume ls --format '{{.Name}}' 2>/dev/null | grep '^oc-v5-' || true)"
  [[ -z "$leftover" ]] || die "发现 oc-v5-* volume:
$leftover
拒绝自动 adopt/删除。补救: 人工确认后 docker volume rm。"
}

preflight_ports_idle() {
  local p
  for p in "$V5_PORT" "$V5_EGRESS_PORT" "$V5_BASELINE_PORT"; do
    if port_in_use "$p"; then
      die "端口 $p 已被占用。补救: ss -ltnp sport = :$p 查占用进程;本实例 master=$V5_PORT egress=$V5_EGRESS_PORT,18893 必须空闲。"
    fi
  done
  if port_in_use "$V5_CONTROL_PORT"; then
    die "端口 $V5_CONTROL_PORT 已被占用(OC_EGRESS_SPLIT 控制口 INTERNAL_CONTROL_PORT)。补救: ss -ltnp sport = :$V5_CONTROL_PORT。"
  fi
}

preflight_common() {
  require_cmd docker
  require_cmd psql
  require_cmd jq
  require_cmd curl
  require_cmd openssl
  require_cmd rsync
  require_cmd git
  require_cmd ss
  require_cmd systemctl
  require_cmd iptables
  require_cmd npm
  [[ -x "$OC_BUN_BIN" ]] || die "找不到 bun($OC_BUN_BIN)。release 构建的 ccb dist 需要它。补救: 安装 bun 到 /usr/local/bin/bun。"
  [[ -x "$SETUP_HOST_NET" ]] || die "缺 setup-host-net.sh: $SETUP_HOST_NET"
  [[ -f "$RUNTIME_LIB" ]] || die "缺 runtime release lib: $RUNTIME_LIB"
  [[ -f "$EXCLUDES" ]] || die "缺 runtime-src-excludes.txt: $EXCLUDES"
  [[ -d "$PLATFORM_SRC" ]] || die "缺 platform-runtime 源: $PLATFORM_SRC"
  [[ -f "$SEED_CLI" ]] || die "缺 seed 校验 CLI: $SEED_CLI"
  [[ -f "$UNIT_DIR/$V5_UNIT" ]] || die "缺 unit 模板: $UNIT_DIR/$V5_UNIT"
  assert_secrets
  assert_personal_alive
  assert_runtime_image
  local conflict
  conflict="$(subnet_conflict || true)"
  [[ -z "$conflict" ]] || die "网段 172.31.0.0/16 被其它 docker 网络占用: $conflict。补救: 人工处理冲突网络,不要改 selfhost 网段。"
}

cmd_preflight() {
  log "══ selfhost preflight(只读) ══"
  if declare -F v5_selfhost_load_runtime_image_pin_for_commit >/dev/null 2>&1; then v5_selfhost_load_runtime_image_pin_for_commit "$(source_commit)"; fi; preflight_common
  preflight_residue
  preflight_ports_idle
  log "✓ preflight 通过:无 V5 残留,端口空闲,密钥在,个人版仍 active。"
}

# ── PG / migration ───────────────────────────────────────────────────────

psql_as_postgres() {
  sudo -u postgres psql -X -v ON_ERROR_STOP=1 "$@"
}

pg_role_exists() {
  [[ "$(psql_as_postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='${PG_ROLE}'")" == 1 ]]
}

pg_db_exists() {
  [[ "$(psql_as_postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${PG_DB}'")" == 1 ]]
}

assert_connected_db() {
  local url="$1" got
  got="$(psql "$url" -X -tAc "SELECT current_database();" | tr -d '[:space:]')"
  log "  current_database()=${got}"
  [[ "$got" == "$PG_DB" ]] || die "连库闸失败: current_database()='${got}' 不等于 '${PG_DB}'。拒绝继续,防止误连生产/个人版库。补救: 检查 DATABASE_URL 只指向 127.0.0.1:5432/${PG_DB}。"
}

ensure_pg() {
  local pass="$1"
  log "── 建 PG role/库 ${PG_ROLE}/${PG_DB} ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] CREATE/ALTER ROLE $PG_ROLE + CREATE DATABASE $PG_DB (已存在则跳过;密码不打印)"
    return 0
  fi
  if pg_role_exists; then
    log "  ⚠ role $PG_ROLE 已存在 → 跳过 CREATE ROLE,按本次密码 ALTER。"
    psql_as_postgres -c "ALTER ROLE ${PG_ROLE} WITH LOGIN PASSWORD '${pass}'"
  else
    psql_as_postgres -c "CREATE ROLE ${PG_ROLE} LOGIN PASSWORD '${pass}'"
    log "  ✓ 已创建 role $PG_ROLE"
  fi
  if pg_db_exists; then
    log "  ⚠ 库 $PG_DB 已存在 → 跳过 CREATE DATABASE"
  else
    psql_as_postgres -c "CREATE DATABASE ${PG_DB} OWNER ${PG_ROLE}"
    log "  ✓ 已创建库 $PG_DB"
  fi
}

run_migrations() {
  local url="$1" migration_pgoptions
  log "── 跑 commercial 全量 migration(仓库既有 runner) ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 current_database()=$PG_DB; migration_profile=v5-selfhost; DATABASE_URL=<redacted> REDIS_URL=$REDIS_URL npx --no-install tsx packages/commercial/src/db/migrate.ts"
    return 0
  fi
  assert_connected_db "$url"
  [[ -d "$REPO_ROOT/node_modules" ]] || die "worktree 无 node_modules,无法跑 migration runner。补救: 先 npm ci。"
  # 0210 的生产 users 1/4 grant 契约不适用于独立 selfhost 用户 ID 空间。
  # 只把 exact profile 绑到本 migration 子进程；不得 export 到 deploy 的其它步骤。
  # 0210 的生产 users 1/4 grant 契约不适用于独立 selfhost/dogfood 用户 ID 空间，
  # 必须保持 openclaude.migration_profile=v5-selfhost；同时注入有界锁等待与语句超时。
  migration_pgoptions="${PGOPTIONS:+${PGOPTIONS} }-c openclaude.migration_profile=v5-selfhost -c lock_timeout=15s -c statement_timeout=300s"
  env PGOPTIONS="$migration_pgoptions" DATABASE_URL="$url" REDIS_URL="$REDIS_URL" \
    COMMERCIAL_ENABLED=1 COMMERCIAL_AUTO_MIGRATE=1 \
    npx --no-install tsx packages/commercial/src/db/migrate.ts \
    || die "migration 失败。补救: 看上方 [commercial/migrate] 日志;确认连的是 ${PG_DB} 且 pgcrypto 可由库 owner 创建。"
}

enable_registration() {
  local url="$1"
  log "── 打开 system_settings.allow_registration ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 current_database()=$PG_DB; INSERT allow_registration=true ON CONFLICT UPDATE"
    return 0
  fi
  assert_connected_db "$url"
  psql "$url" -X -v ON_ERROR_STOP=1 -c \
    "INSERT INTO system_settings(key, value, updated_at)
     VALUES ('allow_registration','true'::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW();" \
    || die "写 allow_registration 失败。补救: 确认 migration 已建 system_settings 且连的是 ${PG_DB}。"
  log "  ✓ allow_registration=true"
}

# ── model authority ──────────────────────────────────────────────────────
#
# 不开 OC_MODEL_AUTHORITY,master 不处理容器 attest → containerHasDurableDispatch 恒 false
# → 永不 admitUserTurn → turn_dispatches 空 → liveTurnFrames 的 streamKey 退化成
# legacy:<容器>:<会话>(不含 clientMessageId)→ 同一会话第二条消息撞上第一条建的
# client_session_live_streams 行 → "live frame stream identity conflict" → 整条连接断。
# 生产这个键由 deploy-v5.sh --enable-model-authority 单独写入,不在 commercial-v5.env.overrides
# 里,照抄 overrides 就会漏(2026-08-14 本实例即因此每个会话只能发一条消息)。
#
# 开 flag 后 master 启动期 fail-closed 要求 MODEL_CATALOG_ADMIN_DATABASE_URL 指向一个与
# app role **不同名**的角色(modelCatalogAdmin.ts:26),所以角色与 flag 必须同一步写齐,
# 否则 master 拒启。授权只走 0144 定义的 fn_model_authority_grant_admin_role:它先撤直写
# 权限再授 SELECT + 受控 mutation procedure + admin_audit,手工授表权限既过宽又会漏审计权限。
#
# 回滚不是「删掉 flag 重启」:已带 flag 的容器仍要求签名 envelope,而关掉的 master 不再
# 签发,清退完成前用户消息会被 runtime 拒(modelAuthorityRollback.ts:4-8)。正确顺序是
# ① 保持 OC_MODEL_AUTHORITY=1,先把 OC_MODEL_AUTHORITY_PROVISION_REQUIRED 改 0 并重启,
# 停止制造新强制容器;② authenticated drain 掉所有 flagged/provisioning/unknown 容器并
# 满足 quiet window;③ 最后才关总 flag,且仍按 egress→master 顺序切。

ensure_model_authority() {
  local pass admin_url cur got migrated_counts
  log "── 启用 model authority(durable turn dispatch 的前置)──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 建 role ${CATALOG_ADMIN_ROLE} + fn_model_authority_grant_admin_role();upsert MODEL_CATALOG_ADMIN_DATABASE_URL / OC_MODEL_AUTHORITY=1 / OC_MODEL_AUTHORITY_PROVISION_REQUIRED=1"
    return 0
  fi
  [[ -f "$V5_ENV" ]] || die "缺 $V5_ENV。补救: write_env_file 应先跑。"

  # 已有可连的 admin URL 就不轮换密码,避免每次 deploy 无谓改密。
  cur="$(oc_hotcfg_env_get "$V5_ENV" MODEL_CATALOG_ADMIN_DATABASE_URL)"
  if [[ -n "$cur" ]] && psql "$cur" -X -tAc 'SELECT 1' >/dev/null 2>&1; then
    admin_url="$cur"
    log "  ⚠ catalog admin 连接已可用 → 保留现有密码"
  else
    # hex 密码:URL 里无需 percent-encode。
    pass="$(openssl rand -hex 24)"
    psql_as_postgres -d "$PG_DB" -c "
      DO \$\$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${CATALOG_ADMIN_ROLE}') THEN
          ALTER ROLE ${CATALOG_ADMIN_ROLE} WITH LOGIN PASSWORD '${pass}';
        ELSE
          CREATE ROLE ${CATALOG_ADMIN_ROLE} LOGIN PASSWORD '${pass}';
        END IF;
      END
      \$\$;
      GRANT CONNECT ON DATABASE ${PG_DB} TO ${CATALOG_ADMIN_ROLE};
      GRANT USAGE ON SCHEMA public TO ${CATALOG_ADMIN_ROLE};" \
      || die "建 catalog admin role 失败。补救: 确认能 sudo -u postgres 且库 ${PG_DB} 可连。"
    admin_url="postgres://${CATALOG_ADMIN_ROLE}:${pass}@127.0.0.1:5432/${PG_DB}"
    log "  ✓ role ${CATALOG_ADMIN_ROLE} 就绪"
  fi

  # 幂等,且后续 migration 新增受控 procedure 后能补授权,所以每次都重跑。
  psql_as_postgres -d "$PG_DB" -c "SELECT fn_model_authority_grant_admin_role('${CATALOG_ADMIN_ROLE}')" >/dev/null \
    || die "fn_model_authority_grant_admin_role 执行失败。补救: 确认 0144_model_authority_guards 已 apply(run_migrations 应先跑)。"

  # 启动期断言等价校验:角色解析正确 + 真拿到 catalog 读与审计写。
  got="$(psql "$admin_url" -X -tAc "SELECT current_user || ':' || has_table_privilege('model_catalog','SELECT')::text || ':' || has_table_privilege('admin_audit','INSERT')::text" | tr -d '[:space:]')"
  # boolean::text 是 'true'/'false',不是 psql 布尔列显示的 t/f。
  [[ "$got" == "${CATALOG_ADMIN_ROLE}:true:true" ]] \
    || die "catalog admin 权限校验失败(得到 '${got}',期望 '${CATALOG_ADMIN_ROLE}:true:true')。补救: 检查 fn_model_authority_grant_admin_role 是否覆盖 model_catalog/admin_audit。"

  ensure_env_kv "$V5_ENV" MODEL_CATALOG_ADMIN_DATABASE_URL "$admin_url"
  ensure_env_kv "$V5_ENV" OC_MODEL_AUTHORITY 1
  ensure_env_kv "$V5_ENV" OC_MODEL_AUTHORITY_PROVISION_REQUIRED 1
  log "  ✓ OC_MODEL_AUTHORITY=1 / PROVISION_REQUIRED=1 / MODEL_CATALOG_ADMIN_DATABASE_URL"
  migrated_counts="$(psql_as_postgres -d "$PG_DB" -tAc "WITH session_targets AS (SELECT cs.id, CASE WHEN cs.model_id LIKE 'claude-sonnet-%' THEN 'box-claude-sonnet-5' WHEN cs.model_id LIKE 'claude-haiku-%' THEN 'box-claude-haiku-5-5' ELSE 'box-claude-opus-5-5' END AS target_box_id FROM client_sessions cs WHERE cs.deleted_at IS NULL AND cs.model_id LIKE 'claude-%' AND cs.model_id NOT LIKE '%-remote' AND cs.model_id NOT LIKE '%-go'), updated_sessions AS (UPDATE client_sessions cs SET model_id = st.target_box_id FROM session_targets st WHERE cs.id = st.id AND EXISTS (SELECT 1 FROM model_catalog mc WHERE mc.model_id = st.target_box_id AND mc.state = 'active') RETURNING cs.id), hidden_pricing AS (UPDATE model_pricing mp SET enabled = FALSE, visibility = 'hidden' WHERE mp.model_id LIKE 'claude-%' AND mp.model_id NOT LIKE '%-remote' AND mp.model_id NOT LIKE '%-go' AND (mp.enabled IS TRUE OR mp.visibility <> 'hidden') RETURNING mp.model_id) SELECT (SELECT count(*) FROM updated_sessions)::text || ':' || (SELECT count(*) FROM hidden_pricing)::text;" | tr -d '[:space:]')" || die "下线 local Claude Code 模型失败。"; log "  ✓ local CC 下线收敛(sessions=${migrated_counts%%:*}, pricing_hidden=${migrated_counts##*:})"
}

# ── env / HOME ───────────────────────────────────────────────────────────

ensure_home_config() {
  local json="$V5_HOME/openclaude.json" token
  log "── HOME $V5_HOME / openclaude.json ──"
  run "mkdir -p '$V5_HOME'"
  if [[ -f "$json" ]]; then
    log "  ⚠ openclaude.json 已存在 → 保留(权威=现网 HOME)"
    return 0
  fi
  token="$(openssl rand -hex 24)"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 写 $json (bind=127.0.0.1 port=$V5_PORT model=glm-5.2 channels.webchat only)"
    return 0
  fi
  local old_umask
  old_umask="$(umask)"
  umask 077
  cat >"$json" <<EOF
{
  "version": 1,
  "gateway": {
    "bind": "127.0.0.1",
    "port": ${V5_PORT},
    "accessToken": "${token}"
  },
  "auth": {
    "mode": "custom_platform",
    "claudeCodePath": "${MASTER_LIVE_LINK}/claude-code-best",
    "claudeCodeEntry": "src/entrypoints/cli.tsx",
    "claudeCodeRuntime": "bun"
  },
  "defaults": {
    "model": "glm-5.2",
    "permissionMode": "acceptEdits"
  },
  "channels": {
    "webchat": { "enabled": true }
  }
}
EOF
  chmod 600 "$json"
  umask "$old_umask"
  log "  ✓ 已写 $json (accessToken 不打印;默认模型 glm-5.2;未启用 telegram/wechat)"
}

ensure_worktree_complete() {
  local sha marker tmp uid mode perm
  sha="$(source_commit)"
  marker="$REPO_ROOT/.complete"
  log "── 写 $marker (sourceCommit=$sha) ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] jq {sourceCommit:$sha} → $marker (root:root 644)"
    return 0
  fi
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || die "HEAD 不是 40 位 hex: $sha"
  uid="$(stat -c '%u' "$REPO_ROOT")"
  perm="$(stat -c '%a' "$REPO_ROOT")"
  [[ "$uid" == 0 ]] || die "worktree $REPO_ROOT 属主 uid=$uid 不是 root。readSyntheticEvalReleaseSourceCommit 会 lstat cwd 并要求 root 拥有。补救: chown root:root $REPO_ROOT"
  if (( (8#$perm & 8#022) != 0 )); then
    die "worktree $REPO_ROOT mode=$perm 对 group/other 可写。assertRootOwnedSafe 会拒。补救: chmod go-w $REPO_ROOT(不要对子树乱 chmod)。"
  fi
  tmp="$REPO_ROOT/.complete.tmp.$$"
  jq -n --arg sourceCommit "$sha" '{sourceCommit:$sourceCommit}' >"$tmp" \
    || { rm -f "$tmp"; die "写 $tmp 失败"; }
  chmod 644 "$tmp"
  chown root:root "$tmp"
  mv -f "$tmp" "$marker"
  read -r uid mode < <(stat -Lc '%u %a' "$marker")
  [[ "$uid" == 0 && "$mode" == 644 ]] \
    || die "$marker 属主/权限不可信(uid=$uid mode=$mode,期望 uid=0 mode=644)。"
  [[ "$(jq -er '.sourceCommit' "$marker")" == "$sha" ]] \
    || die "$marker sourceCommit 与 HEAD 不一致。"
  log "  ✓ $marker sourceCommit=$sha uid=0 mode=644"
}

assert_selfhost_master_stopped() {
  local st
  st="$(systemctl is-active "$V5_UNIT" 2>/dev/null || true)"
  if [[ "$st" == "active" || "$st" == "activating" ]]; then
    die "$V5_UNIT 仍在运行(is-active=$st)。会话割接要求 master 已停(工具默认查的是生产 unit 名,本机等于假通过,所以这里查我们自己的 unit)。补救: systemctl stop $V5_UNIT 后再跑 --bootstrap。"
  fi
  log "  ✓ $V5_UNIT 已停(is-active=${st:-unknown})"
}

ensure_sessions_sqlite() {
  local sqlite="$V5_HOME/sessions.db"
  if [[ -f "$sqlite" ]]; then
    log "  ✓ $sqlite 已存在"
    return 0
  fi
  log "  sessions.db 不存在 → 用官方 getSessionsDb() 建空库 schema(割接工具要求文件+六表存在)"
  env OPENCLAUDE_HOME="$V5_HOME" npx --no-install tsx -e \
    'import { getSessionsDb, closeSessionsDb } from "@openclaude/storage"; await getSessionsDb(); await closeSessionsDb();' \
    || die "初始化 $sqlite 失败。补救: 确认 node_modules 与 @openclaude/storage 可 import。"
  [[ -f "$sqlite" ]] || die "getSessionsDb 跑完仍无 $sqlite"
  log "  ✓ 已建空 $sqlite"
}

cutover_sessions_to_pg() {
  local url="$1" sqlite manifest auth gen cutover mf_auth mf_gen mf_cut nonempty
  sqlite="$V5_HOME/sessions.db"
  manifest="$V5_HOME/sessions-store-authority.json"
  log "── 会话权威割接 SQLite → PG ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 $V5_UNIT 已停; 若尚未 pg_authoritative 则 v5-sessions-backfill-pg.ts initial --yes"
    return 0
  fi
  assert_connected_db "$url"
  assert_selfhost_master_stopped
  auth="$(psql "$url" -X -tAc "SELECT authority FROM sessions_store_migration_state WHERE singleton = true;" | tr -d '[:space:]')"
  gen="$(psql "$url" -X -tAc "SELECT generation::text FROM sessions_store_migration_state WHERE singleton = true;" | tr -d '[:space:]')"
  cutover="$(psql "$url" -X -tAc "SELECT cutover_id FROM sessions_store_migration_state WHERE singleton = true;" | tr -d '[:space:]')"
  if [[ "$auth" == "pg_authoritative" ]]; then
    [[ -f "$manifest" ]] || die "PG 已是 pg_authoritative 但缺 $manifest。补救: npx tsx scripts/v5-sessions-backfill-pg.ts repair-manifest --cutover-id $cutover --manifest $manifest"
    mf_auth="$(jq -er '.authority' "$manifest")"
    mf_gen="$(jq -er '.generation|tostring' "$manifest")"
    mf_cut="$(jq -er '.cutoverId' "$manifest")"
    if [[ "$mf_auth" == "pg_authoritative" && "$mf_gen" == "$gen" && "$mf_cut" == "$cutover" ]]; then
      log "  ✓ 已是 pg_authoritative(generation=$gen)且 manifest 一致 → 跳过 initial"
      return 0
    fi
    die "PG 已是 pg_authoritative 但 manifest 不一致(manifest={authority:$mf_auth,generation:$mf_gen,cutover:$mf_cut} PG={generation:$gen,cutover:$cutover})。补救: repair-manifest,不要重跑 initial。"
  fi
  if [[ -n "$auth" ]]; then
    die "sessions_store_migration_state.authority=$auth,不是首次无行态,bootstrap 不自动 retry/disaster。补救: 按官方工具子命令人工处理(retry-initial / re-cutover-from-sqlite)。"
  fi
  nonempty="$(psql "$url" -X -tAc "
    SELECT string_agg(format('%s(%s)', t, n), ', ')
    FROM (
      SELECT 'client_sessions' AS t, count(*) AS n FROM client_sessions
      UNION ALL SELECT 'client_session_archive_chunks', count(*) FROM client_session_archive_chunks
      UNION ALL SELECT 'client_session_archived_ids', count(*) FROM client_session_archived_ids
      UNION ALL SELECT 'server_authored_request_map', count(*) FROM server_authored_request_map
      UNION ALL SELECT 'pending_usage_patches', count(*) FROM pending_usage_patches
      UNION ALL SELECT 'wechat_bindings', count(*) FROM wechat_bindings
    ) s WHERE n > 0;
  " | tr -d '\n')"
  if [[ -n "$nonempty" ]]; then
    die "会话六表非空: ${nonempty}。这是全新库首次 bootstrap 才应执行的步骤,若表非空说明已有数据,请人工确认。本脚本不会自动 DELETE。"
  fi
  ensure_sessions_sqlite
  [[ -f "$REPO_ROOT/scripts/v5-sessions-backfill-pg.ts" ]] \
    || die "缺 scripts/v5-sessions-backfill-pg.ts"
  log "  跑官方 initial --yes (DATABASE_URL 不打印;OC_V5_UNIT=$V5_UNIT)"
  env DATABASE_URL="$url" OPENCLAUDE_HOME="$V5_HOME" OC_V5_UNIT="$V5_UNIT" \
    npx --no-install tsx "$REPO_ROOT/scripts/v5-sessions-backfill-pg.ts" initial \
      --sqlite "$sqlite" \
      --manifest "$manifest" \
      --yes \
    || die "会话割接 initial 失败。状态可能留在 prepared(master 会拒起)。补救: 看上方工具输出;不要手写状态行。"
  log "  ✓ 会话权威已割接到 PG"
}

ensure_node_modules() {
  log "── worktree node_modules ──"
  if [[ -d "$REPO_ROOT/node_modules" ]]; then
    # OCV5-549:之后新增的工作区包(如 @openclaude/kernel)在已有 node_modules 里没有链接
    ws_links_ensure "$REPO_ROOT" || die "worktree node_modules 缺工作区链接且无法安全补上。补救: 在 $REPO_ROOT 跑 npm ci。"
    log "  ✓ node_modules 已存在,跳过 npm ci"
    return 0
  fi
  [[ -f "$REPO_ROOT/package-lock.json" ]] || die "缺 package-lock.json,无法 npm ci。"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] npm ci --no-audit --no-fund (worktree 无 node_modules,gateway/migrate 都需要)"
    return 0
  fi
  ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --no-audit --no-fund || die "npm ci 失败。补救: 检查网络/npm registry 后重跑。"
  log "  ✓ npm ci 完成"
}

build_frontend() {
  # master 在 OC_RUNTIME_CHANNEL=v5 时从 packages/cli/src/commands/gateway.ts
  # resolve(..., '../../../web-react/dist') 即本 worktree 的 packages/web-react/dist
  # 自己 serve SPA(Gateway spa 模式 + index.html fallback)。无 Caddy;产物不必进
  # runtime-releases(那是容器源,runtime-src-excludes 排除 /dist/)。
  local dist="$REPO_ROOT/packages/web-react/dist"
  log "── 构建 web-react SPA (npm run build → tsc -b && vite build) ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] NODE_OPTIONS=--max-old-space-size=4096 npm run build --workspace packages/web-react"
    return 0
  fi
  # 本机 ~15GiB 且个人版在跑。max-old-space-size 是堆上限不是预留;vite/tsc 通常 1-2GiB。
  NODE_OPTIONS='--max-old-space-size=4096' npm run build --workspace packages/web-react \
    || die "web-react 构建失败。补救: 看上方 tsc/vite 输出;内存紧张时确认个人版未把 RAM 吃满。"
  [[ -f "$dist/index.html" ]] || die "构建后缺 $dist/index.html。master 从该路径 serve SPA(无 Caddy)。"
  local build_id
  build_id="$(grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' "$dist/index.html" | grep -o '[0-9a-f]\{8,32\}' | head -1 || true)"
  [[ -n "$build_id" ]] || die "dist/index.html 缺 oc-build meta(vite ocBuildMeta 插件失效?)"
  log "  ✓ web-react dist oc-build=$build_id"
}

# ── 网络 / unit / release ────────────────────────────────────────────────

setup_v5_net() {
  log "── setup-host-net.sh v5(完整执行,含 iptables egress guard) ──"
  [[ -x "$SETUP_HOST_NET" ]] || die "setup-host-net.sh 不可执行"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] bash $SETUP_HOST_NET v5   # 不用 SETUP_NET_ONLY=1"
    return 0
  fi
  bash "$SETUP_HOST_NET" v5 || die "setup-host-net.sh v5 失败。补救: 看其 [ABORT] 输出;网络已存在但配置不符时需人工 docker network rm。"
}

install_unit() {
  local src="$1" name
  name="$(basename "$src")"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] install $src → /etc/systemd/system/$name"
    return 0
  fi
  install -m 0644 "$src" "/etc/systemd/system/$name" || return 1
}

# 双槽 egress 模板 unit + sysctl。<src-dir> 是候选 release 的 deploy/v5-selfhost 或其
# root-owned snapshot。旧 release(无模板)→ 跳过并返回 2,调用方按 legacy 走。
install_egress_slot_units_from() { # <src-dir>
  local dir="$1" f
  if [[ ! -f "$dir/$V5_EGRESS_SLOT_SERVICE_TPL" || ! -f "$dir/$V5_EGRESS_SLOT_SOCKET_TPL" ]]; then
    return 2
  fi
  for f in "$V5_EGRESS_SLOT_SOCKET_TPL" "$V5_EGRESS_SLOT_SERVICE_TPL"; do
    install_unit "$dir/$f" || return 1
  done
  if [[ -f "$dir/$V5_EGRESS_SYSCTL_FILE" ]]; then
    if [[ "$DRY" == 1 ]]; then
      echo "  [dry-run] install $dir/$V5_EGRESS_SYSCTL_FILE → /etc/sysctl.d/ && sysctl -w net.ipv4.tcp_migrate_req=1"
    else
      install -m 0644 "$dir/$V5_EGRESS_SYSCTL_FILE" "/etc/sysctl.d/$V5_EGRESS_SYSCTL_FILE" || return 1
      sysctl -q -w net.ipv4.tcp_migrate_req=1 || return 1
    fi
  fi
}

# 把开机 oneshot 脚本拷到固定目录。ExecStart 不跟 rel-* 变,也不钉 git 工作树。
sync_boot_scripts_from() {
  local src="$1" hostnet_src sshgate_src flavor_lib_src flavor_rules_src tmp have_flavor=0
  [[ -n "$src" && -d "$src" ]] || die "sync_boot_scripts_from: 缺源目录 $src"
  hostnet_src="$src/packages/commercial/scripts/setup-host-net.sh"
  sshgate_src="$src/deploy/v5-selfhost/sshgate-insert.sh"
  flavor_lib_src="$src/scripts/lib/assert-flavor.sh"
  flavor_rules_src="$src/scripts/lib/flavor-rules.json"
  [[ -f "$hostnet_src" && ! -L "$hostnet_src" ]] || die "缺 setup-host-net.sh: $hostnet_src"
  [[ -f "$sshgate_src" && ! -L "$sshgate_src" ]] || die "缺 sshgate-insert.sh: $sshgate_src"
  if [[ -f "$flavor_lib_src" && ! -L "$flavor_lib_src" && -f "$flavor_rules_src" && ! -L "$flavor_rules_src" ]]; then
    have_flavor=1
  fi
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] install $hostnet_src + $sshgate_src + flavor helper → $BOOT_SCRIPT_DIR"
    return 0
  fi
  mkdir -p -- "$BOOT_SCRIPT_DIR/scripts/lib" || return 1
  tmp="$(mktemp -d -- "$BOOT_SCRIPT_DIR/.staging.XXXXXX")" || return 1
  mkdir -p -- "$tmp/scripts/lib" || return 1
  install -m 0755 "$hostnet_src" "$tmp/setup-host-net.sh" || return 1
  install -m 0755 "$sshgate_src" "$tmp/sshgate-insert.sh" || return 1
  mv -f -- "$tmp/setup-host-net.sh" "$BOOT_SCRIPT_DIR/setup-host-net.sh" || return 1
  mv -f -- "$tmp/sshgate-insert.sh" "$BOOT_SCRIPT_DIR/sshgate-insert.sh" || return 1
  if [[ "$have_flavor" == 1 ]]; then
    install -m 0755 "$flavor_lib_src" "$tmp/scripts/lib/assert-flavor.sh" || return 1
    install -m 0644 "$flavor_rules_src" "$tmp/scripts/lib/flavor-rules.json" || return 1
    mv -f -- "$tmp/scripts/lib/assert-flavor.sh" "$BOOT_SCRIPT_DIR/scripts/lib/assert-flavor.sh" || return 1
    mv -f -- "$tmp/scripts/lib/flavor-rules.json" "$BOOT_SCRIPT_DIR/scripts/lib/flavor-rules.json" || return 1
    log "  ✓ 已同步开机脚本 → $BOOT_SCRIPT_DIR (from $src; flavor helper included)"
  else
    log "  ⚠ src $src 无 flavor helper, boot 仅同步 hostnet/sshgate (setup-host-net will skip flavor check)"
  fi
  rm -rf -- "$tmp" || return 1
}

# OCV5-404:08-18 装上的 watch.sh 一直没被替换,9 月的双槽改动从没到过宿主,停用后也没人发现。
# committed 之后从新 live 原子同步:同目录临时文件,内容一致且语法通过才 mv -T。
# OCV5-410 起 alert.sh 同样随 release 同步(仓库 scripts/v5-selfhost-watch-alert.sh)。
# watch.env、告警配置 /etc/openclaude/selfhost-watch-alert.env、停用标记一律不动,
# 重新武装只走人工 watch.sh --rearm。
WATCH_SYNC_FILES=("v5-selfhost-watch.sh:watch.sh" "v5-selfhost-watch-alert.sh:alert.sh")

watch_install_state() { # <release-root> → same|drift|missing-src|not-installed
  local rel="$1" pair src dst state=same
  [[ -f "$V5_WATCH_DIR/watch.sh" ]] || { echo not-installed; return 0; }
  for pair in "${WATCH_SYNC_FILES[@]}"; do
    src="$rel/scripts/${pair%%:*}"
    dst="$V5_WATCH_DIR/${pair##*:}"
    if [[ ! -f "$src" || -L "$src" ]]; then echo missing-src; return 0; fi
    if [[ ! -f "$dst" ]] || ! cmp -s -- "$src" "$dst"; then state=drift; fi
  done
  echo "$state"
}

install_watch_file() { # <src> <dst>  同目录临时文件 + cmp + bash -n + mv -T;失败不动 dst
  local src="$1" dst="$2" tmp
  if [[ -f "$dst" ]] && cmp -s -- "$src" "$dst"; then return 0; fi
  if ! bash -n -- "$src"; then
    log "  ⚠ 看护同步拒绝: $src 语法检查失败,$dst 未变"
    return 1
  fi
  tmp="$(mktemp -- "$V5_WATCH_DIR/$(basename -- "$dst").XXXXXX")" || { log "  ⚠ 看护同步失败: 无法建临时文件"; return 1; }
  if ! { cp -- "$src" "$tmp" && cmp -s -- "$src" "$tmp" && bash -n -- "$tmp" \
      && chmod 0755 -- "$tmp" && mv -T -- "$tmp" "$dst"; }; then
    rm -f -- "$tmp"
    log "  ⚠ 看护同步失败,$dst 未变"
    return 1
  fi
}

sync_watch_from() { # <release-root>  失败只 return 1,已安装副本保持原样
  local rel="$1" pair rc=0
  case "$(watch_install_state "$rel")" in
    same) log "  ✓ 看护已是本 release 版本 ($(sha256sum <"$V5_WATCH_DIR/watch.sh" | cut -c1-12))"; return 0 ;;
    not-installed) log "  ⚠ 本机未安装看护($V5_WATCH_DIR/watch.sh 不存在),不同步"; return 0 ;;
    missing-src) log "  ⚠ 看护同步跳过: release 缺看护脚本"; return 1 ;;
  esac
  if [[ "$DRY" == 1 ]]; then
    log "  [dry-run] 原子安装 watch.sh / alert.sh → $V5_WATCH_DIR(不动 watch.env / 告警配置 / 停用标记)"
    return 0
  fi
  # alert.sh 先装:新 watch.sh 依赖它的参数;反过来旧 watch.sh 不调用 alert.sh,先换无害。
  for pair in "${WATCH_SYNC_FILES[@]}"; do
    [[ "${pair##*:}" == alert.sh ]] || continue
    install_watch_file "$rel/scripts/${pair%%:*}" "$V5_WATCH_DIR/alert.sh" || rc=1
  done
  if ((rc == 0)); then
    install_watch_file "$rel/scripts/v5-selfhost-watch.sh" "$V5_WATCH_DIR/watch.sh" || rc=1
  fi
  if ((rc != 0)); then return 1; fi
  log "  ✓ 看护已同步 → $V5_WATCH_DIR watch.sh $(sha256sum <"$V5_WATCH_DIR/watch.sh" | cut -c1-12) alert.sh $(sha256sum <"$V5_WATCH_DIR/alert.sh" | cut -c1-12) (from $rel)"
}

# OCV5-1408: committed 后及 --bootstrap 幂等同步声明式宿主 unit 与 tmpfiles.d：
#   - openclaude-v5-selfhost-watch.service
#   - openclaude-v5-selfhost-lease-worker.timer
#   - tmpfiles.d/openclaude-v5-selfhost.conf
# cmp -s 相同则跳过；不同才同目录 mktemp + chmod 0644 + mv -Tf 原子替换；
# 仅单元有变更时执行一次 daemon-reload（不重启 timer、不动 watch.env / watch-disarmed），
# 仅 tmpfiles 有变更时执行 systemd-tmpfiles --create。失败只 return 1（不触发回滚）。
sync_declarative_host_units_from() { # <release-root>
  local rel="${1:-}"
  local unit_dst_dir="${V5_SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
  local tmpfiles_dst_dir="${V5_TMPFILES_DIR:-/etc/tmpfiles.d}"
  local systemctl_bin="${V5_SYSTEMCTL_BIN:-systemctl}"
  local tmpfiles_bin="${V5_TMPFILES_BIN:-systemd-tmpfiles}"
  local dry="${DRY:-0}"
  local rc=0 units_changed=0 tmpfiles_changed=0
  local kind src dst dst_dir tmp
  local tmpfiles_dst="$tmpfiles_dst_dir/openclaude-v5-selfhost.conf"

  if [[ -z "$rel" || ! -d "$rel" ]]; then
    log "  ⚠ 声明式宿主单元同步跳过: 缺源目录 ${rel:-<empty>}"
    return 1
  fi

  local -a specs=(
    "watch-unit:$rel/deploy/v5-selfhost/openclaude-v5-selfhost-watch.service:$unit_dst_dir/openclaude-v5-selfhost-watch.service"
    "worker-timer:$rel/deploy/v5-selfhost/openclaude-v5-selfhost-lease-worker.timer:$unit_dst_dir/openclaude-v5-selfhost-lease-worker.timer"
    "tmpfiles:$rel/deploy/v5-selfhost/tmpfiles.d/openclaude-v5-selfhost.conf:$tmpfiles_dst"
  )
  local spec rest
  for spec in "${specs[@]}"; do
    kind="${spec%%:*}"
    rest="${spec#*:}"
    src="${rest%%:*}"
    dst="${rest#*:}"
    dst_dir="$(dirname -- "$dst")"

    if [[ ! -f "$src" || -L "$src" ]]; then
      log "  ⚠ 声明式同步拒绝($kind): 源文件缺失或为 symlink ($src), $dst 未变"
      rc=1
      continue
    fi
    case "$kind" in
      watch-unit)
        if ! { grep -qxF '[Unit]' "$src" && grep -qxF '[Service]' "$src" \
            && grep -qxF 'ExecStart=/opt/openclaude/v5-selfhost-watch/watch.sh' "$src"; }; then
          log "  ⚠ 声明式同步拒绝($kind): $src 缺少必要字段([Unit]/[Service]/ExecStart), $dst 未变"
          rc=1
          continue
        fi
        ;;
      worker-timer)
        if ! { grep -qxF '[Timer]' "$src" && grep -qE '^OnUnitActiveSec=.+' "$src"; }; then
          log "  ⚠ 声明式同步拒绝($kind): $src 缺少必要字段([Timer]/OnUnitActiveSec=), $dst 未变"
          rc=1
          continue
        fi
        ;;
      tmpfiles)
        if ! grep -qxF 'd /run/openclaude-v5-selfhost 0700 root root -' "$src"; then
          log "  ⚠ 声明式同步拒绝($kind): $src 缺少 /run/openclaude-v5-selfhost 0700 声明, $dst 未变"
          rc=1
          continue
        fi
        ;;
    esac

    if [[ -f "$dst" && ! -L "$dst" ]] && cmp -s -- "$src" "$dst"; then
      continue
    fi
    if [[ "$dry" == 1 ]]; then
      log "  [dry-run] 声明式原子同步($kind): $src → $dst (mode 0644)"
      continue
    fi
    if [[ -L "$dst_dir" ]] || ! mkdir -p -- "$dst_dir" || [[ ! -d "$dst_dir" || -L "$dst_dir" ]]; then
      log "  ⚠ 声明式同步失败($kind): 目标目录不可用 ($dst_dir), $dst 未变"
      rc=1
      continue
    fi
    tmp="$(mktemp -- "$dst_dir/.$(basename -- "$dst").XXXXXX")" || {
      log "  ⚠ 声明式同步失败($kind): 无法在 $dst_dir 建临时文件"
      rc=1
      continue
    }
    if ! { cp -- "$src" "$tmp" && cmp -s -- "$src" "$tmp" && chmod 0644 -- "$tmp" && mv -Tf -- "$tmp" "$dst"; }; then
      rm -f -- "$tmp"
      log "  ⚠ 声明式同步失败($kind): 原子替换失败, $dst 未变"
      rc=1
      continue
    fi
    if [[ "$kind" == tmpfiles ]]; then
      tmpfiles_changed=1
    else
      units_changed=1
    fi
    log "  ✓ 声明式已同步($kind) → $dst ($(sha256sum <"$dst" | cut -c1-12))"
  done

  if (( units_changed == 1 )); then
    if ! "$systemctl_bin" daemon-reload; then
      log "  ⚠ 声明式同步: $systemctl_bin daemon-reload 失败"
      rc=1
    fi
  fi
  if (( tmpfiles_changed == 1 )); then
    if ! "$tmpfiles_bin" --create "$tmpfiles_dst"; then
      log "  ⚠ 声明式同步: $tmpfiles_bin --create $tmpfiles_dst 失败"
      rc=1
    fi
  fi
  if (( units_changed == 0 && tmpfiles_changed == 0 && rc == 0 )); then
    if [[ "$dry" == 1 ]]; then
      log "  ✓ [dry-run] 声明式宿主单元校验完成"
    else
      log "  ✓ 声明式宿主单元已是本 release 版本(无变更)"
    fi
  fi
  return "$rc"
}

# --status / --smoke 用:安装副本对 live、停用标记、看护最近一次状态。
watch_summary() { # <live-root-or-empty>
  local live_root="$1" state="no-live" marker="absent" st="$V5_WATCH_RUN_STATUS" armed health checked
  [[ -n "$live_root" ]] && state="$(watch_install_state "$live_root")"
  if [[ -e "$V5_WATCH_DIR/watch-disarmed" ]]; then
    marker="present($(sed -n 's/^reason=//p' "$V5_WATCH_DIR/watch-disarmed" 2>/dev/null | head -n1 | tr -cd 'A-Za-z0-9._:,+-'))"
  fi
  armed="$(sed -n 's/^recovery_armed=//p' "$st" 2>/dev/null | head -n1)"
  health="$(sed -n 's/^health=//p' "$st" 2>/dev/null | head -n1)"
  checked="$(sed -n 's/^checked_at=//p' "$st" 2>/dev/null | head -n1)"
  local alert="absent"
  # 旧 alert.sh 把任何参数当单元名写一行假告警,只对带 OCV5-410 标识的新版调 --status。
  if [[ -f "$V5_WATCH_DIR/alert.sh" ]]; then
    alert="legacy"
    if [[ -x "$V5_WATCH_DIR/alert.sh" ]] && grep -q 'OCV5-410' "$V5_WATCH_DIR/alert.sh" 2>/dev/null; then
      alert="$(timeout 10 "$V5_WATCH_DIR/alert.sh" --status 2>/dev/null | head -n1 | tr ' ' ',' || true)"
      [[ -n "$alert" ]] || alert="status-unavailable"
    fi
  fi
  echo "install=$state disarm=$marker recovery_armed=${armed:-?} health=${health:-?} checked_at=${checked:-?} alert=${alert}"
}

assert_watch_matches_live() { # <live-root>
  local live_root="$1" state
  if [[ -z "$live_root" ]]; then
    log "  ⚠ 看护比对跳过: 无 live release"
    return 0
  fi
  state="$(watch_install_state "$live_root")"
  case "$state" in
    same) log "  ✓ 看护安装副本 = live release 版本 ($(watch_summary "$live_root"))" ;;
    not-installed) log "  ⚠ 本机未安装看护($V5_WATCH_DIR/watch.sh 不存在)" ;;
    *) die "看护安装副本与 live release 不一致(state=$state)。timer 执行的是 $V5_WATCH_DIR/watch.sh,不是 release。
  补救: 按 scripts/v5-selfhost-watch-install.md 原子安装,或重跑 --deploy(committed 后会同步)。" ;;
  esac
}

# 优先当前 live;尚未翻转时用工作树(仅 bootstrap)。
sync_boot_scripts_best_effort() {
  local live_root=""
  if [[ -L "$MASTER_LIVE_LINK" ]]; then
    live_root="$(readlink -f "$MASTER_LIVE_LINK" 2>/dev/null || true)"
  fi
  if [[ -n "$live_root" && -d "$live_root" ]]; then
    sync_boot_scripts_from "$live_root"
  else
    sync_boot_scripts_from "$REPO_ROOT"
  fi
}

assert_aux_execstart_not_worktree() {
  local u line
  [[ "$DRY" == 1 ]] && return 0
  for u in "$V5_HOSTNET_UNIT" "$V5_CCB_PROXY_UNIT" "$V5_SSHGATE_UNIT"; do
    line="$(grep -E '^ExecStart=' "/etc/systemd/system/$u" || true)"
    [[ -n "$line" ]] || die "aux unit $u 缺 ExecStart"
    if [[ "$line" == *"/opt/openclaude/openclaude-v5-selfhost/"* && "$line" != *"-live"* ]]; then
      die "aux unit $u ExecStart 仍钉工作树: $line"
    fi
  done
}

# OCV5-306: proxy units whose unit file this deploy actually changed. Only these
# may be bounced; a running proxy carries every in-flight Box/CCB stream.
AUX_PROXY_UNITS_CHANGED=()

install_aux_units() {
  log "── 安装辅助 systemd unit(hostnet/ccb-proxy/sshgate/tunnel;master/egress 只从候选 release snapshot 装) ──"
  sync_boot_scripts_best_effort
  install_unit "$UNIT_DIR/$V5_HOSTNET_UNIT"
  local u
  for u in "$V5_CCB_PROXY_UNIT"; do
    cmp -s -- "$UNIT_DIR/$u" "/etc/systemd/system/$u" || AUX_PROXY_UNITS_CHANGED+=("$u")
  done
  install_unit "$UNIT_DIR/$V5_CCB_PROXY_UNIT"
  install_unit "$UNIT_DIR/$V5_SSHGATE_UNIT"
  install_unit "$UNIT_DIR/$V5_TUNNEL_UNIT"
  run "systemctl daemon-reload"
  run "systemctl enable '$V5_HOSTNET_UNIT' '$V5_CCB_PROXY_UNIT' '$V5_SSHGATE_UNIT'"
  assert_aux_execstart_not_worktree
}

install_units() {
  log "── 安装 systemd unit ──"
  assert_unit_templates_live_wd "$UNIT_DIR"
  sync_boot_scripts_best_effort
  install_unit "$UNIT_DIR/$V5_HOSTNET_UNIT"
  install_unit "$UNIT_DIR/$V5_CCB_PROXY_UNIT"
  install_unit "$UNIT_DIR/$V5_SSHGATE_UNIT"
  install_unit "$UNIT_DIR/$V5_EGRESS_UNIT"
  install_egress_slot_units_from "$UNIT_DIR" || [[ $? == 2 ]] || die "安装双槽 egress unit 失败"
  install_remote_relay_slot_unit_from "$UNIT_DIR" || [[ $? == 2 ]] || die "安装双槽 remote-relay unit 失败"
  install_unit "$UNIT_DIR/$V5_UNIT"
  install_unit "$UNIT_DIR/$V5_TUNNEL_UNIT"
  sync_declarative_host_units_from "$REPO_ROOT" || log "  ⚠ 声明式宿主单元同步失败(不中断 bootstrap)"
  run "systemctl daemon-reload"
  run "systemctl enable '$V5_HOSTNET_UNIT' '$V5_CCB_PROXY_UNIT' '$V5_SSHGATE_UNIT'"
  assert_aux_execstart_not_worktree
}

restart_sshgate() {
  log "── 显式 restart $V5_SSHGATE_UNIT(setup-host-net 会 flush V5_EGRESS_IN,oneshot 不会自己再跑) ──"
  run "systemctl enable '$V5_HOSTNET_UNIT' '$V5_SSHGATE_UNIT'"
  run "systemctl restart '$V5_SSHGATE_UNIT'"
}

refresh_ccb_proxy_path() {
  log "── 刷新 CCB 日本 HTTPS proxy listener + V5_EGRESS_IN ──"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] sync setup-host-net.sh from HEAD; re-apply it in place (no $V5_HOSTNET_UNIT restart); enable --now $V5_CCB_PROXY_UNIT; restart $V5_SSHGATE_UNIT"
    return 0
  fi
  # install_aux_units intentionally prefers the old live boot script. This
  # pre-cutover step installs the committed HEAD script so port 18991 exists
  # before any new runtime container can receive the proxy env.
  sync_boot_scripts_from "$REPO_ROOT"
  # OCV5-306 (#2ee979cd): never `systemctl restart` hostnet here. ccb-proxy
  # and sshgate Require= it, so a restart also bounces the HTTPS proxy and
  # cuts every in-flight Box/CCB stream mid-turn ("任务执行失败" right after a
  # tool succeeded). setup-host-net.sh is idempotent, so re-apply it in place
  # and only start what is not running.
  bash "$BOOT_SCRIPT_DIR/setup-host-net.sh" v5 \
    || die "setup-host-net.sh v5 failed while enabling CCB proxy path"
  systemctl start "$V5_HOSTNET_UNIT" \
    || die "$V5_HOSTNET_UNIT failed to start"
  systemctl enable --now "$V5_CCB_PROXY_UNIT" \
    || die "$V5_CCB_PROXY_UNIT failed to start"
  local changed
  for changed in "${AUX_PROXY_UNITS_CHANGED[@]}"; do
    log "  ⚠ $changed unit 文件已变 → try-restart(会中断其上在飞的连接)"
    systemctl try-restart "$changed" || die "$changed restart failed after unit change"
  done
  systemctl restart "$V5_SSHGATE_UNIT" \
    || die "$V5_SSHGATE_UNIT restart failed after hostnet flush"
  iptables -C V5_EGRESS_IN -d 172.31.0.1 -p tcp --dport 18991 \
    -m comment --comment "v5 CCB -> stable HTTPS proxy" -j RETURN \
    || die "V5_EGRESS_IN missing 172.31.0.1:18991 RETURN"
  timeout 10 bash -c 'exec 3<>/dev/tcp/172.31.0.1/18991' \
    || die "CCB HTTPS proxy listener 172.31.0.1:18991 is unreachable"
  log "  ✓ CCB HTTPS proxy listener + firewall ready"
}
