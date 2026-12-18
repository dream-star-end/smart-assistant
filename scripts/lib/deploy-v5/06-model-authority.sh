# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (06-model-authority.sh); do not execute directly.

# ═════════════════ 模型权威:四面 capability 守卫(方案 §7 步 4/5,R3-B4 + R4-M2)═════════════
#
# 四面 = {DB schema, master, egress, 容器 runtime}。判定单点化后 master 签发签名 execution
# descriptor、容器验签消费、egress 每请求 epoch fence —— 任一面回到 legacy/baked 判定 =
# 判定源分叉(签发的人与执行的人不同源),轻则模型不可用,重则按已撤销的价格/能力执行。
#
# 两个不同强度的门:
#   ① **preflight**(开 flag / 走 cutover 前):四面**活体**全绿才允许 —— 活体证据来自
#      /healthz.runtime.capabilities(master)、egress-health.capabilities(egress)、
#      schema_migrations(DB)、env tuple 指向的 release MANIFEST / 镜像 label(容器)。
#   ② **地板**(cutover marker 置位后,不可逆):**每一次**激活/回滚都要求目标制品声明
#      capability —— master release 看 deploy/v5/release-metadata.json;容器 tuple 由
#      v5-runtime-release-lib.sh 的 assert_tuple_viable ③ 覆盖(release MANIFEST / 镜像 label)。
#      egress 与 master 同源同树(同一 release symlink),故 master release 的声明同时覆盖
#      egress 制品面;egress **进程**是否真的带上了新代码,由 smoke 的活体断言兜底。
#
# marker 双源(env 键 + DB 单行):env 让 DB 不可达时也能判定地板已生效,DB 让主机重建/DR 后
# marker 不丢(它和它保护的 model_catalog 同库同命运)。任一为真即地板生效(OR)。
MODEL_AUTHORITY_CAP="model_authority_v1"
MODEL_AUTHORITY_EGRESS_CAP="model_authority_v1-egress"
MODEL_AUTHORITY_CUTOVER_KEY="OC_MODEL_AUTHORITY_CUTOVER"
MODEL_AUTHORITY_FLAG_KEY="OC_MODEL_AUTHORITY"
MODEL_AUTHORITY_PROVISION_FLAG_KEY="OC_MODEL_AUTHORITY_PROVISION_REQUIRED"
MODEL_AUTHORITY_CATALOG_MIGRATION="0143_model_catalog"
MODEL_AUTHORITY_GUARDS_MIGRATION="0144_model_authority_guards"
MODEL_AUTHORITY_SETTING_KEY="cutover"
MODEL_AUTHORITY_OBSERVATION_KEY="observation"
MODEL_AUTHORITY_CANARY_MODEL="oc-catalog-canary-glm52"
MODEL_AUTHORITY_CANARY_ALIAS="oc-catalog-canary"
MODEL_AUTHORITY_MIN_OBSERVE_SECONDS=900
MODEL_AUTHORITY_MIN_REQUESTS=10
# long-turn rollout 证据:同一 lease 须有一条短 authority TTL 内的早期请求，且 5min 后
# 仍有另一条请求通过 egress 验签并提交。前者须与 protocol AUTHORITY_TTL_MS(120s)同步。
MODEL_AUTHORITY_EARLY_REQUEST_MAX_MS=120000
MODEL_AUTHORITY_LONG_TURN_MIN_MS=300000

# 远端 env 取键值(末行为准,与 hotcfg env_get 同法)。缺失 → 空。
remote_env_get() {
  ssh "$KL_HOST" "grep -E '^[[:space:]]*$1=' '$V5_ENV' 2>/dev/null | tail -n1 | cut -d= -f2-" 2>/dev/null | tr -d '[:space:]' || true
}

# 远端 env 原子写单键(备份 + tmp + mv;值只允许 [0-9A-Za-z_.-])。
remote_env_set() {
  local key="$1" val="$2"
  [[ "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || { echo "✗ remote_env_set: 非法键 '$key'" >&2; return 1; }
  [[ "$val" =~ ^[0-9A-Za-z_.-]*$ ]] || { echo "✗ remote_env_set: 非法值 '$val'" >&2; return 1; }
  ssh "$KL_HOST" "set -Eeuo pipefail
    ts=\$(date -u +%Y%m%d%H%M%S)
    cp -a '$V5_ENV' '$V5_ENV.bak-\$ts'
    tmp='$V5_ENV.keyset.\$\$'
    cp -a '$V5_ENV' \"\$tmp\"
    if grep -Eq '^[[:space:]]*$key=' \"\$tmp\"; then
      sed -i 's|^[[:space:]]*$key=.*|$key=$val|' \"\$tmp\"
    else
      printf '%s=%s\n' '$key' '$val' >> \"\$tmp\"
    fi
    chmod --reference='$V5_ENV' \"\$tmp\" 2>/dev/null || true
    mv -f \"\$tmp\" '$V5_ENV'" || { echo "✗ 写 env 键 $key 失败" >&2; return 1; }
  echo "  ✓ env $key=$val(已备份 $V5_ENV.bak-<ts>)"
}

# 模型权威 DB 三角色。任何 URL 缺失都 fail-closed，绝不回退 DATABASE_URL/owner。
remote_model_authority_psql_as() {
  local url_var="$1" sql="$2"
  ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null
    name='$url_var'; url=\"\${!name:-}\"; test -n \"\$url\"
    psql \"\$url\" -X -v ON_ERROR_STOP=1 -tAc \"$sql\"" 2>/dev/null | tr -d '[:space:]'
}

remote_model_authority_psql() {
  remote_model_authority_psql_as MODEL_AUTHORITY_DEPLOY_DATABASE_URL "$1"
}

remote_model_authority_psql_app() {
  remote_model_authority_psql_as DATABASE_URL "$1"
}

remote_model_authority_psql_admin() {
  remote_model_authority_psql_as MODEL_CATALOG_ADMIN_DATABASE_URL "$1"
}

remote_model_authority_psql_script() {
  ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null
    test -n \"\${MODEL_AUTHORITY_DEPLOY_DATABASE_URL:-}\"
    psql \"\$MODEL_AUTHORITY_DEPLOY_DATABASE_URL\" -X -v ON_ERROR_STOP=1 -q"
}

model_authority_release_sha() {
  local sha
  [[ "$ACTIVE_STATE_LOADED" == 1 ]] || assert_no_rollout_in_progress || return 1
  sha="$(ssh "$KL_HOST" "jq -er '.commit' '$ACTIVE_SRC/VERSION.json'" 2>/dev/null || true)"
  [[ "$sha" =~ ^[0-9a-f]{7,40}$ ]] || {
    echo "✗ 无法从 live VERSION.json 取得 release sha(实收 '${sha:-<empty>}')" >&2
    return 1
  }
  printf '%s' "$sha"
}

model_authority_runtime_tuple() {
  jq -cn \
    --arg image "$(remote_env_get OC_RUNTIME_IMAGE)" \
    --arg image_id "$(remote_env_get OC_RUNTIME_IMAGE_ID)" \
    --arg release "$(remote_env_get OC_RUNTIME_RELEASE)" \
    --arg bundle "$(remote_env_get OC_PLATFORM_BUNDLE)" \
    '{image:$image,image_id:$image_id,release:$release,bundle:$bundle}'
}

model_authority_b64() { printf '%s' "$1" | base64 -w0; }

# release 制品声明的 capabilities(空格分隔)。文件缺失/无法解析 → 非 0(fail-closed)。
release_declared_caps() {
  local reldir="$1"
  ssh "$KL_HOST" "jq -er '(.capabilities // []) | join(\" \")' '$reldir/deploy/v5/release-metadata.json'" 2>/dev/null
}

caps_contain() { case " $1 " in *" $2 "*) return 0 ;; *) return 1 ;; esac; }

# DB 面就绪不只看 schema_migrations 记账行。0144 里的 grants epoch /
# epoch 单调守卫 / 受控过程才是安全边界；记账误写但对象缺失时必须拒绝开启。
model_authority_db_ready() {
  local schema app admin deploy app_user admin_user deploy_user app_ok admin_ok deploy_ok
  schema="$(remote_model_authority_psql "SELECT (
    EXISTS (SELECT 1 FROM schema_migrations WHERE version='$MODEL_AUTHORITY_CATALOG_MIGRATION')
    AND EXISTS (SELECT 1 FROM schema_migrations WHERE version='$MODEL_AUTHORITY_GUARDS_MIGRATION')
    AND EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgname='trg_model_grants_security_after' AND NOT tgisinternal
    )
    AND EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgname='trg_users_model_role_security_after' AND NOT tgisinternal
    )
    AND EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgname='trg_model_security_epoch_guard' AND NOT tgisinternal
    )
    AND to_regprocedure('fn_model_activate_entry(bigint,integer,bigint)') IS NOT NULL
    AND to_regprocedure('fn_model_stage_version(text,text,text,text,integer,jsonb,integer,bigint)') IS NOT NULL
    AND to_regprocedure('fn_model_authority_grant_admin_role(text)') IS NOT NULL
    AND to_regprocedure('fn_model_authority_grant_deploy_role(text)') IS NOT NULL
    AND to_regprocedure('fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)') IS NOT NULL
    AND to_regclass('model_authority_deploy_state') IS NOT NULL
    AND to_regclass('model_runtime_requirements') IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgname='trg_model_runtime_requirements_catalog' AND NOT tgisinternal
    )
    AND EXISTS (
      SELECT 1 FROM pg_trigger
       WHERE tgname='trg_model_runtime_requirements_pricing' AND NOT tgisinternal
    )
  )::text")" || { printf false; return 1; }
  [[ "$schema" == "true" ]] || { printf false; return 0; }

  app="$(remote_model_authority_psql_app "SELECT current_user || '|' || (
    has_table_privilege(current_user,'model_catalog','SELECT')
    AND NOT has_table_privilege(current_user,'model_catalog','INSERT,UPDATE,DELETE')
    AND NOT has_function_privilege(current_user,'fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)','EXECUTE')
    AND NOT has_table_privilege(current_user,'model_authority_deploy_state','SELECT,INSERT,UPDATE')
  )::text")" || { printf false; return 1; }
  admin="$(remote_model_authority_psql_admin "SELECT current_user || '|' || (
    has_table_privilege(current_user,'model_catalog','SELECT')
    AND NOT has_table_privilege(current_user,'model_catalog','INSERT,UPDATE,DELETE')
    AND has_function_privilege(current_user,'fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)','EXECUTE')
    AND has_table_privilege(current_user,'model_authority_deploy_state','SELECT')
    AND NOT has_table_privilege(current_user,'model_authority_deploy_state','INSERT,UPDATE')
    AND has_table_privilege(current_user,'admin_audit','INSERT')
  )::text")" || { printf false; return 1; }
  deploy="$(remote_model_authority_psql "SELECT current_user || '|' || (
    has_table_privilege(current_user,'model_catalog','SELECT')
    AND NOT has_table_privilege(current_user,'model_catalog','INSERT,UPDATE,DELETE')
    AND has_function_privilege(current_user,'fn_model_switch_version(text,text,text,text,integer,jsonb,integer,bigint,integer)','EXECUTE')
    AND has_table_privilege(current_user,'model_authority_deploy_state','SELECT')
    AND has_table_privilege(current_user,'model_authority_deploy_state','INSERT')
    AND has_table_privilege(current_user,'model_authority_deploy_state','UPDATE')
    AND has_table_privilege(current_user,'model_security_epoch','UPDATE')
    AND has_table_privilege(current_user,'model_visibility_grants','SELECT')
    AND has_table_privilege(current_user,'model_visibility_grants','INSERT')
    AND has_table_privilege(current_user,'model_visibility_grants','UPDATE')
    AND has_table_privilege(current_user,'model_visibility_grants','DELETE')
    AND has_table_privilege(current_user,'model_pricing','SELECT')
    AND has_table_privilege(current_user,'model_pricing','INSERT')
    AND has_table_privilege(current_user,'model_pricing','UPDATE')
    AND has_table_privilege(current_user,'model_pricing','DELETE')
  )::text")" || { printf false; return 1; }
  IFS='|' read -r app_user app_ok <<<"$app"
  IFS='|' read -r admin_user admin_ok <<<"$admin"
  IFS='|' read -r deploy_user deploy_ok <<<"$deploy"
  if [[ "$app_ok" == true && "$admin_ok" == true && "$deploy_ok" == true \
        && -n "$app_user" && -n "$admin_user" && -n "$deploy_user" \
        && "$app_user" != "$admin_user" && "$app_user" != "$deploy_user" \
        && "$admin_user" != "$deploy_user" ]]; then
    printf true
  else
    printf false
  fi
}

# cutover marker 是否置位(env OR DB)。**fail-closed**:env≠1 且 DB 探测失败 → 视为置位并拒
# (不确定即拒;与 sessions-pg capability 门同口径)。返回 0=已置位 / 1=未置位。
model_authority_cutover_done() {
  local env_marker db_marker
  env_marker="$(remote_env_get "$MODEL_AUTHORITY_CUTOVER_KEY")"
  [[ "$env_marker" == "1" ]] && return 0
  if ! db_marker="$(remote_model_authority_psql "SELECT EXISTS (SELECT 1 FROM model_authority_deploy_state WHERE key='$MODEL_AUTHORITY_SETTING_KEY')::text")"; then
    echo "✗ 无法探测 cutover marker(psql 失败;env $MODEL_AUTHORITY_CUTOVER_KEY≠1)" >&2
    echo "  fail-closed:无法证明步骤 5 尚未执行 → 按已置位处理(拒绝激活缺 capability 的版本)。" >&2
    echo "  请先恢复 DB 连通性,或直接在 $V5_ENV 写 $MODEL_AUTHORITY_CUTOVER_KEY=0/1 明示状态。" >&2
    return 0
  fi
  [[ "$db_marker" == "true" ]]
}

# 地板:cutover 后任何 master release 激活/回滚都必须声明 master + egress 两个 capability,
# 且 catalog + guards 两条迁移与关键 DB 对象已就绪。容器面在 lib 的
# assert_tuple_viable ③(release MANIFEST / 镜像 label)。
assert_model_authority_floor() {
  local reldir="$1" caps db_ready
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 跳过模型权威兼容地板"; return 0; }
  if ! model_authority_cutover_done; then
    echo "  · 模型权威地板:cutover marker 未置位(步骤 5 之前)→ 不设限。"
    return 0
  fi
  echo "  · 模型权威地板生效(步骤 5 已 cutover):校验目标 release 与 DB schema。"
  # ① DB schema 面
  db_ready="$(model_authority_db_ready)" \
    || { echo "✗ 激活中止:无法核验模型权威 DB 边界(DB 不可达)—— 不确定即拒。" >&2; return 1; }
  [[ "$db_ready" == "true" ]] || {
    echo "✗ 激活中止:cutover 已置位但 DB 未就绪(需 $MODEL_AUTHORITY_CATALOG_MIGRATION + $MODEL_AUTHORITY_GUARDS_MIGRATION 及关键 trigger/procedure)。" >&2
    return 1
  }
  # ②③ master / egress 制品面(同一 release 树,一个文件两个 token)
  caps="$(release_declared_caps "$reldir")" || {
    echo "✗ 激活中止:目标 release 无法读取 deploy/v5/release-metadata.json:$reldir" >&2
    echo "  cutover 后必须能自证 capability;不确定即拒。" >&2
    return 1
  }
  caps_contain "$caps" "$MODEL_AUTHORITY_CAP" || {
    echo "✗ 激活中止:目标 release 未声明 '$MODEL_AUTHORITY_CAP'(caps=[$caps]):$reldir" >&2
    echo "  步骤 5 后 catalog 里已有 baked 判定不认识的行,回退到 legacy master = 判定源分叉。" >&2
    echo "  回滚只能翻到同样声明该 capability 的前序 release。" >&2
    return 1
  }
  caps_contain "$caps" "$MODEL_AUTHORITY_EGRESS_CAP" || {
    echo "✗ 激活中止:目标 release 未声明 '$MODEL_AUTHORITY_EGRESS_CAP'(caps=[$caps]):$reldir" >&2
    echo "  egress 与 master 同树同源:该 release 的 egress 进程没有每请求 epoch fence," >&2
    echo "  下线/收窄一个模型后出站面仍会放行(安全变更有 stale window)。" >&2
    return 1
  }
  echo "  ✓ 模型权威地板:release 声明 [$caps],catalog+guards DB 边界已就绪。"
}

# ── 活体四面探测(preflight:开 flag / cutover 前)──────────────────────────────
# 打印每一面的结论;全绿 → 0,任一红 → 1。**只读**,不改现场。
model_authority_preflight() {
  local ok=1 hz caps rt_release rt_image_id eg
  echo "── 模型权威四面 preflight(活体)──"
  # P3 后 serving master 不再恒为 A；同时模型权威开关/cutover 不能与 cohort rollout
  # 交错，否则两个 slot 会读同一 env 却只重启其中一个，形成 split authority。
  assert_no_rollout_in_progress || return 1
  echo "  · 稳定 active lane:slot=$ACTIVE_SLOT unit=$ACTIVE_UNIT port=$ACTIVE_PORT"
  # ① DB schema
  local db_ready
  if db_ready="$(model_authority_db_ready)" && [[ "$db_ready" == "true" ]]; then
    echo "  ✓ ① DB:$MODEL_AUTHORITY_CATALOG_MIGRATION + $MODEL_AUTHORITY_GUARDS_MIGRATION 及关键 trigger/procedure 已就绪"
  else
    echo "  ✗ ① DB:$MODEL_AUTHORITY_CATALOG_MIGRATION + $MODEL_AUTHORITY_GUARDS_MIGRATION 或关键 trigger/procedure 未就绪(psql 结果='${db_ready:-<err>}')" >&2; ok=0
  fi
  # ② master 活体 capability(/healthz.runtime.capabilities —— commercial 广播,gateway 透传)
  hz="$(ssh "$KL_HOST" "curl -fsS --max-time 5 http://127.0.0.1:${ACTIVE_PORT}/healthz" 2>/dev/null || true)"
  caps="$(printf '%s' "$hz" | jq -r '(.runtime.capabilities // []) | join(" ")' 2>/dev/null || true)"
  if caps_contain "$caps" "$MODEL_AUTHORITY_CAP"; then
    echo "  ✓ ② master:/healthz runtime.capabilities=[$caps]"
  else
    echo "  ✗ ② master:/healthz 未广播 '$MODEL_AUTHORITY_CAP'(caps=[${caps:-<none>}])—— 现网 master 版本不认模型权威协议" >&2; ok=0
  fi
  # ③ egress 活体 capability(独立进程:deploy 默认不重启它 → 必须单独证明)
  eg="$(ssh "$KL_HOST" "curl -fsS --max-time 5 http://172.31.0.1:18892/internal/v5/egress-health" 2>/dev/null || true)"
  caps="$(printf '%s' "$eg" | jq -r '(.capabilities // []) | join(" ")' 2>/dev/null || true)"
  if caps_contain "$caps" "$MODEL_AUTHORITY_EGRESS_CAP"; then
    echo "  ✓ ③ egress:capabilities=[$caps]"
  else
    echo "  ✗ ③ egress:未广播 '$MODEL_AUTHORITY_EGRESS_CAP'(caps=[${caps:-<none>}])—— 旧 egress 进程无 epoch fence" >&2
    echo "      修法:scripts/deploy-v5.sh --egress(把 egress 重启到当前 release)" >&2; ok=0
  fi
  # ④ 容器 runtime:env tuple 指向的 release MANIFEST(release 轴启用)或镜像 features label
  rt_release="$(remote_env_get OC_RUNTIME_RELEASE)"
  rt_image_id="$(remote_env_get OC_RUNTIME_IMAGE_ID)"
  if [[ -n "$rt_release" ]]; then
    caps="$(ssh "$KL_HOST" "jq -r '(.capabilities // []) | join(\" \")' '$rt_release/MANIFEST.json'" 2>/dev/null || true)"
    if caps_contain "$caps" "$MODEL_AUTHORITY_CAP"; then
      echo "  ✓ ④ runtime release:$rt_release capabilities=[$caps]"
    else
      echo "  ✗ ④ runtime release:$rt_release 未声明 '$MODEL_AUTHORITY_CAP'(caps=[${caps:-<none>}])" >&2
      echo "      修法:scripts/deploy-v5.sh(带 runtime release 轴)重建 release 并激活" >&2; ok=0
    fi
  else
    [[ -n "$rt_image_id" ]] || rt_image_id="$(remote_env_get OC_RUNTIME_IMAGE)"
    caps="$(ssh "$KL_HOST" "docker image inspect --format '{{index .Config.Labels \"oc.runtime.features\"}}' '$rt_image_id'" 2>/dev/null || true)"
    if caps_contain "$caps" "$MODEL_AUTHORITY_CAP"; then
      echo "  ✓ ④ runtime 镜像(内嵌源码):$rt_image_id features=[$caps]"
    else
      echo "  ✗ ④ runtime 镜像:$rt_image_id 的 oc.runtime.features=[${caps:-<none>}] 不含 '$MODEL_AUTHORITY_CAP'" >&2
      echo "      修法:用带该能力的 commit 重建镜像(build-image.sh 写 label)后写入 env" >&2; ok=0
    fi
  fi
  [[ "$ok" == 1 ]]
}

# bootstrap 专用:DB marker(跨主机权威)存在 → 把 flag + marker 回写到**新派生**的 env。
# 不确定即拒(DB 探不到 → 拒绝 bootstrap:宁可不起,也不让一个判定源不明的 master 上线)。
restore_model_authority_env_after_bootstrap() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] 查 DB cutover marker → 必要时回写 env(flag + marker)"; return 0; }
  local db_marker
  db_marker="$(remote_model_authority_psql "SELECT EXISTS (SELECT 1 FROM model_authority_deploy_state WHERE key='$MODEL_AUTHORITY_SETTING_KEY')::text")" \
    || { echo "✗ bootstrap 中止:无法探测 cutover marker(DB 不可达)—— 不确定即拒。" >&2; exit 1; }
  if [[ "$db_marker" != "true" ]]; then
    echo "  · DB 无 cutover marker(步骤 5 之前)→ env 不动。"
    return 0
  fi
  echo "  · DB cutover marker 已置位 → 回写 env(否则重建实例会以 baked 判定静默起来)。"
  remote_env_set "$MODEL_AUTHORITY_FLAG_KEY" 1 || exit 1
  remote_env_set "$MODEL_AUTHORITY_CUTOVER_KEY" 1 || exit 1
}

install_model_authority_canary() {
  echo "── 安装受限 catalog canary($MODEL_AUTHORITY_CANARY_MODEL)──"
  remote_model_authority_psql_script <<'SQL'
DO $do$
DECLARE
  v_entry BIGINT;
  v_uid BIGINT;
  v_bad BOOLEAN;
BEGIN
  SELECT id INTO v_uid FROM users
   WHERE role = 'admin' AND status = 'active' ORDER BY id LIMIT 1;
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'model authority canary requires one active admin user';
  END IF;

  SELECT entry_id,
         NOT (engine='ccb' AND provider_id='ark' AND upstream_model_id='glm-5.2'
              AND context_window=1000000 AND capability_schema_version=1)
    INTO v_entry, v_bad
    FROM model_catalog
   WHERE model_id='oc-catalog-canary-glm52' AND state='active'
   ORDER BY entry_id DESC LIMIT 1;
  IF v_entry IS NOT NULL AND v_bad THEN
    RAISE EXCEPTION 'existing model authority canary has unexpected execution descriptor';
  END IF;

  IF v_entry IS NULL THEN
    v_entry := fn_model_stage_version(
      'oc-catalog-canary-glm52', 'ccb', 'ark', 'glm-5.2', 1000000,
      '{"supports_vision":false,"reasoning":{"supported":["high","max"],"codex_model_default":null},"ccb":{"capability_zero":true,"supports_thinking":true}}'::jsonb,
      1, NULL
    );
    INSERT INTO model_pricing(
      model_id, display_name, input_per_mtok, output_per_mtok,
      cache_read_per_mtok, cache_write_per_mtok, multiplier,
      enabled, sort_order, visibility, default_effort
    )
    SELECT 'oc-catalog-canary-glm52', 'Catalog Canary (restricted)', input_per_mtok,
           output_per_mtok, cache_read_per_mtok, cache_write_per_mtok, multiplier,
           FALSE, 9999, 'hidden', default_effort
      FROM model_pricing WHERE model_id='glm-5.2'
    ON CONFLICT (model_id) DO UPDATE SET
      display_name=EXCLUDED.display_name,
      input_per_mtok=EXCLUDED.input_per_mtok,
      output_per_mtok=EXCLUDED.output_per_mtok,
      cache_read_per_mtok=EXCLUDED.cache_read_per_mtok,
      cache_write_per_mtok=EXCLUDED.cache_write_per_mtok,
      multiplier=EXCLUDED.multiplier,
      enabled=FALSE,
      sort_order=EXCLUDED.sort_order,
      visibility=EXCLUDED.visibility,
      default_effort=EXCLUDED.default_effort;
    PERFORM fn_model_activate_entry(v_entry, NULL, NULL);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM model_pricing WHERE model_id='oc-catalog-canary-glm52' AND enabled) THEN
    RAISE EXCEPTION 'model authority canary is not priced/enabled';
  END IF;
  PERFORM fn_model_alias_set('oc-catalog-canary', 'oc-catalog-canary-glm52', NULL);
  INSERT INTO model_visibility_grants(user_id, model_id)
  VALUES (v_uid, 'oc-catalog-canary-glm52') ON CONFLICT DO NOTHING;
END $do$;
SQL
  echo "  ✓ canary active + hidden + alias + 单 admin grant"
}

start_model_authority_observation() {
  local release tuple epoch rel64 tuple64 out
  release="$(model_authority_release_sha)" || return 1
  tuple="$(model_authority_runtime_tuple)" || return 1
  epoch="$(remote_model_authority_psql "SELECT epoch::text FROM model_security_epoch WHERE id")" || return 1
  [[ "$epoch" =~ ^[0-9]+$ ]] || { echo "✗ 无法读取 observation epoch" >&2; return 1; }
  rel64="$(model_authority_b64 "$release")"; tuple64="$(model_authority_b64 "$tuple")"
  out="$(remote_model_authority_psql "WITH f AS (
    SELECT convert_from(decode('$rel64','base64'),'UTF8') AS release_sha,
           convert_from(decode('$tuple64','base64'),'UTF8')::jsonb AS runtime_tuple,
           '$epoch'::text AS security_epoch,
           (SELECT user_id::text FROM model_visibility_grants WHERE model_id='$MODEL_AUTHORITY_CANARY_MODEL' ORDER BY user_id LIMIT 1) AS canary_uid,
           (SELECT count(*)::text FROM usage_records WHERE authority_kind='bridge_signed') AS request_baseline
  ), persisted AS (
    INSERT INTO model_authority_deploy_state(key,value,description)
    SELECT '$MODEL_AUTHORITY_OBSERVATION_KEY', jsonb_build_object(
      'release_sha',release_sha,'runtime_tuple',runtime_tuple,'security_epoch',security_epoch,
      'canary_model','$MODEL_AUTHORITY_CANARY_MODEL','canary_alias','$MODEL_AUTHORITY_CANARY_ALIAS',
      'canary_uid',canary_uid,'started_at',NOW()::text,'request_baseline',request_baseline,
      'seed_census',NULL,'emergency_drill',NULL
    ), 'model authority reversible observation evidence; cutover locks this row + security epoch'
    FROM f WHERE canary_uid IS NOT NULL
    ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,description=EXCLUDED.description,updated_at=NOW()
    RETURNING 1
  )
  SELECT 'ok' FROM persisted")" || return 1
  [[ "$out" == "ok" ]] || { echo "✗ observation 未写入(canary grant 缺失?)" >&2; return 1; }
  echo "  ✓ observation 已开始(release=$release epoch=$epoch;最短 ${MODEL_AUTHORITY_MIN_OBSERVE_SECONDS}s / ${MODEL_AUTHORITY_MIN_REQUESTS} requests)"
}

model_authority_fleet_census() {
  ssh "$KL_HOST" 'ids=$(docker ps -aq --filter label=com.openclaude.runtime_channel=v5); if [ -z "$ids" ]; then printf "[]\n"; else docker inspect $ids | jq -c '\''[.[] | {id:.Id,name:(.Name|ltrimstr("/")),status:.State.Status,bundle_rev:(.Config.Labels["com.openclaude.runtime.bundle_rev"] // "")} ] | sort_by(.id)'\''; fi'
}

rollback_seed_authority_by_rev() { # <reason>
  local reason="$1" live
  require_mutation_lease_for_compensation "seed-authority-rollback" || exit 86
  if ! remote_env_set OC_SEED_AUTHORITY_BY_REV 0; then
    live="$(remote_env_get OC_SEED_AUTHORITY_BY_REV)"
    [[ "$live" == 0 ]] || {
      echo "FATAL:seed authority 补偿无法确认 env=0(reason=$reason,live=${live:-<unreadable>})" >&2
      return 1
    }
    echo "  · seed=0 写回执丢失，但 env 回读已确认 0"
  fi
  ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'" || {
    echo "FATAL:seed authority 补偿 master 重启失败(reason=$reason)" >&2
    return 1
  }
  wait_for_model_authority_master_ready "$ACTIVE_UNIT" 1 1 0 60 || {
    echo "FATAL:seed authority 补偿未活体确认 authority=1/provision=1/seed=0(reason=$reason)" >&2
    return 1
  }
  echo "  ✓ seed authority 已验证回滚(reason=$reason):live authority=1/provision=1/seed=0"
}

enable_seed_authority_by_rev() {
  echo "══ seed authority 阶段 B:全 fleet bundle-rev census(含 stopped)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 枚举 docker ps -aq runtime_channel=v5 → 全部 bundle_rev=current → 校验 seed → env OC_SEED_AUTHORITY_BY_REV=1 → restart master → observation 留证"
    return 0
  fi
  assert_no_rollout_in_progress || exit 1
  local bundle rev census count bad release tuple epoch rel64 tuple64 census64 out
  bundle="$(remote_env_get OC_PLATFORM_BUNDLE)"; rev="${bundle##*/}"
  [[ "$bundle" == "$OC_HOTCFG_PLATFORM_ROOT/bundles/$rev" && "$rev" =~ ^[0-9a-f]{12}$ ]] || {
    echo "✗ current OC_PLATFORM_BUNDLE 不是 canonical bundles/<12hex>:$bundle" >&2; exit 1;
  }
  ssh "$KL_HOST" "test -f '$bundle/MANIFEST.json'" || { echo "✗ current bundle 缺 MANIFEST:$bundle" >&2; exit 1; }
  census="$(model_authority_fleet_census)" || { echo "✗ fleet census 失败" >&2; exit 1; }
  count="$(jq -r 'length' <<<"$census")"
  [[ "$count" =~ ^[0-9]+$ && "$count" -gt 0 ]] || { echo "✗ fleet census 为空,不能把零容器当作已验证覆盖" >&2; exit 1; }
  bad="$(jq -r --arg rev "$rev" '[.[] | select(.bundle_rev != $rev)] | map(.name+":"+.status+":"+(.bundle_rev|if .=="" then "<missing>" else . end)) | join(",")' <<<"$census")"
  [[ -z "$bad" ]] || { echo "✗ fleet 含旧/缺 bundle_rev 容器(含 stopped):$bad" >&2; echo "  先 recycle/remove 后重试;禁止部分 fleet 开 seed 阶段 B。" >&2; exit 1; }
  ssh "$KL_HOST" "cd '$ACTIVE_SRC' && npx --no-install tsx packages/commercial/agent-sandbox/platform-runtime/entrypoint/validatePlatformSeedCli.ts '$bundle'" \
    || { echo "✗ current bundle seed 声明校验失败" >&2; exit 1; }

  if ! remote_env_set OC_SEED_AUTHORITY_BY_REV 1; then
    rollback_seed_authority_by_rev "seed=1 env 写回执失败(commit-unknown)" || exit 1
    echo "✗ seed=1 env 写入未确认，已完成活体回滚；未登记 census 证据" >&2
    exit 1
  fi
  if ! ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'"; then
    rollback_seed_authority_by_rev "seed=1 master restart failed" || exit 1
    echo "✗ seed=1 master 重启失败，已完成活体回滚" >&2; exit 1
  fi
  if ! wait_for_model_authority_master_ready "$ACTIVE_UNIT" 1 1 1 60; then
    rollback_seed_authority_by_rev "seed=1 master readiness failed" || exit 1
    echo "✗ seed=1 未在当前 MainPID 活体生效，已完成活体回滚" >&2; exit 1
  fi
  if ! smoke "$ACTIVE_PORT"; then
    rollback_seed_authority_by_rev "seed=1 full smoke failed" || exit 1
    echo "✗ seed 阶段 B smoke 失败，已完成活体回滚" >&2; exit 1
  fi

  if ! release="$(model_authority_release_sha)"; then
    rollback_seed_authority_by_rev "seed census release binding read failed" || exit 1
    echo "✗ seed census 无法读取 live release，seed 已完成活体回滚" >&2; exit 1
  fi
  if ! tuple="$(model_authority_runtime_tuple)"; then
    rollback_seed_authority_by_rev "seed census runtime tuple read failed" || exit 1
    echo "✗ seed census 无法读取 runtime tuple，seed 已完成活体回滚" >&2; exit 1
  fi
  if ! epoch="$(remote_model_authority_psql "SELECT epoch::text FROM model_security_epoch WHERE id")" \
    || [[ ! "$epoch" =~ ^[0-9]+$ ]]; then
    rollback_seed_authority_by_rev "seed census security epoch read failed" || exit 1
    echo "✗ seed census 无法读取 security epoch，seed 已完成活体回滚" >&2; exit 1
  fi
  rel64="$(model_authority_b64 "$release")"; tuple64="$(model_authority_b64 "$tuple")"; census64="$(model_authority_b64 "$census")"
  out="$(remote_model_authority_psql "WITH persisted AS (
  UPDATE model_authority_deploy_state SET value=jsonb_set(value,'{seed_census}',jsonb_build_object(
    'recorded_at',NOW()::text,'bundle_rev','$rev','container_count','$count',
    'fleet',convert_from(decode('$census64','base64'),'UTF8')::jsonb
  )),updated_at=NOW()
  WHERE key='$MODEL_AUTHORITY_OBSERVATION_KEY'
    AND value->>'release_sha'=convert_from(decode('$rel64','base64'),'UTF8')
    AND value->'runtime_tuple'=convert_from(decode('$tuple64','base64'),'UTF8')::jsonb
    AND value->>'security_epoch'='$epoch'
  RETURNING 1
  )
  SELECT 'ok' FROM persisted")" || true
  if [[ "$out" != "ok" ]]; then
    rollback_seed_authority_by_rev "seed census observation binding drift" || exit 1
    echo "✗ observation 绑定漂移，seed 已完成活体回滚；重新开启 observation" >&2; exit 1
  fi
  echo "✓ seed authority by rev 已开启并留证(bundle=$rev fleet=$count,含 stopped)。"
}

record_model_authority_emergency_drill() {
  echo "══ 登记 emergency 激活→恢复实跑证据══"
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] history last=third=current,second=emergency → observation 留证"; return 0; }
  assert_no_rollout_in_progress || exit 1
  local last emergency before registered current norm_last norm_emergency norm_before norm_registered release epoch rel64 tuple64 image64 out
  last="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" 1)"
  emergency="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" 2)"
  before="$(hotcfg_rmt oc_hotcfg_history_nth_committed "$OC_HOTCFG_HISTORY" 3)"
  registered="$(ssh "$KL_HOST" "grep '^OC_RUNTIME_EMERGENCY_TUPLE=' '$V5_ENV' | tail -n1 | cut -d= -f2-")"
  current="$(model_authority_runtime_tuple)"
  norm_last="$(jq -c '{image,image_id,release,bundle}' <<<"$last")"
  norm_emergency="$(jq -c '{image,image_id,release,bundle}' <<<"$emergency")"
  norm_before="$(jq -c '{image,image_id,release,bundle}' <<<"$before")"
  norm_registered="$(jq -c '{image,image_id,release:"",bundle}' <<<"$registered")"
  [[ "$norm_last" == "$norm_before" && "$norm_last" == "$current" ]] || {
    echo "✗ history 不证明已恢复原 tuple(last != third/current)" >&2; exit 1;
  }
  [[ "$norm_emergency" == "$norm_registered" ]] || {
    echo "✗ history 倒数第 2 条不是当前登记的 emergency tuple" >&2; exit 1;
  }
  release="$(model_authority_release_sha)"; epoch="$(remote_model_authority_psql "SELECT epoch::text FROM model_security_epoch WHERE id")"
  rel64="$(model_authority_b64 "$release")"; tuple64="$(model_authority_b64 "$current")"; image64="$(model_authority_b64 "$norm_emergency")"
  out="$(remote_model_authority_psql "WITH persisted AS (
  UPDATE model_authority_deploy_state SET value=jsonb_set(value,'{emergency_drill}',jsonb_build_object(
    'recorded_at',NOW()::text,'activated_and_restored',true,
    'emergency_tuple',convert_from(decode('$image64','base64'),'UTF8')::jsonb
  )),updated_at=NOW()
  WHERE key='$MODEL_AUTHORITY_OBSERVATION_KEY'
    AND value->>'release_sha'=convert_from(decode('$rel64','base64'),'UTF8')
    AND value->'runtime_tuple'=convert_from(decode('$tuple64','base64'),'UTF8')::jsonb
    AND value->>'security_epoch'='$epoch'
  RETURNING 1
  )
  SELECT 'ok' FROM persisted")" || true
  [[ "$out" == "ok" ]] || { echo "✗ observation 绑定漂移,拒绝登记 emergency drill" >&2; exit 1; }
  echo "✓ emergency 激活与原 tuple 恢复已由三条 committed history 交叉核验并留证。"
}

model_authority_observation_status() {
  local raw
  raw="$(remote_model_authority_psql "WITH o AS (SELECT value FROM model_authority_deploy_state WHERE key='$MODEL_AUTHORITY_OBSERVATION_KEY'),
  lease_requests AS (
    SELECT j.request_id,j.ctx->>'authorityTurnId' AS authority_turn_id,
      CASE WHEN jsonb_typeof(j.ctx->'turnLeaseIssuedAtMs')='number'
           THEN (j.ctx->>'turnLeaseIssuedAtMs')::numeric END AS issued_ms,
      CASE WHEN jsonb_typeof(j.ctx->'turnLeaseVerifiedAtMs')='number'
           THEN (j.ctx->>'turnLeaseVerifiedAtMs')::numeric END AS verified_ms,
      floor(extract(epoch FROM (o.value->>'started_at')::timestamptz)*1000)::numeric AS observation_started_ms
    FROM request_finalize_journal j,o
    WHERE j.created_at >= (o.value->>'started_at')::timestamptz
      AND j.state='committed' AND j.user_id::text=o.value->>'canary_uid'
      AND j.ctx->>'model'=o.value->>'canary_model'
      AND j.ctx->>'source'='ccb_proxy' AND j.ctx->>'authorityKind'='bridge_signed'
      AND NULLIF(j.ctx->>'executionRevision','') IS NOT NULL
      AND j.ctx->>'securityEpoch'=o.value->>'security_epoch'
  ), long_turns AS (
    SELECT DISTINCT late.authority_turn_id
    FROM lease_requests early JOIN lease_requests late
      ON late.authority_turn_id=early.authority_turn_id
     AND late.request_id<>early.request_id AND late.issued_ms=early.issued_ms
    WHERE early.authority_turn_id ~ '^[0-9a-f]{32}$'
      AND early.verified_ms>=early.observation_started_ms
      AND late.verified_ms>=late.observation_started_ms
      AND early.verified_ms>=early.issued_ms
      AND early.verified_ms<early.issued_ms+$MODEL_AUTHORITY_EARLY_REQUEST_MAX_MS
      AND late.verified_ms>=late.issued_ms+$MODEL_AUTHORITY_LONG_TURN_MIN_MS
  )
  SELECT jsonb_build_object(
    'observation',(SELECT value FROM o),
    'elapsed_seconds',COALESCE((SELECT floor(extract(epoch FROM (NOW()-(value->>'started_at')::timestamptz)))::bigint FROM o),0),
    'signed_requests',COALESCE((SELECT count(*) FROM usage_records u,o WHERE u.created_at >= (o.value->>'started_at')::timestamptz AND u.authority_kind='bridge_signed' AND u.execution_revision IS NOT NULL AND u.security_epoch::text=o.value->>'security_epoch'),0),
    'canary_requests',COALESCE((SELECT count(*) FROM usage_records u,o WHERE u.created_at >= (o.value->>'started_at')::timestamptz AND u.model=o.value->>'canary_model' AND u.authority_kind='bridge_signed'),0),
    'long_ccb_turns',COALESCE((SELECT count(*) FROM long_turns),0),
    'minimums',jsonb_build_object('elapsed_seconds',$MODEL_AUTHORITY_MIN_OBSERVE_SECONDS,'signed_requests',$MODEL_AUTHORITY_MIN_REQUESTS,'canary_requests',1,'long_ccb_turns',1)
  )::text")" || { echo "✗ observation status 查询失败" >&2; return 1; }
  jq . <<<"$raw"
}

# systemd restart 后禁止固定 sleep/单点探测。每轮把 unit active + 同一个非零 MainPID
# 的 live env/health 绑成一个样本，并在 health 后重读 PID；本地 timeout 钉死整次 SSH。
MODEL_AUTHORITY_MASTER_LAST_STATE_BEFORE=""; MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE=""
MODEL_AUTHORITY_MASTER_LAST_AUTHORITY=""; MODEL_AUTHORITY_MASTER_LAST_PROVISION=""
MODEL_AUTHORITY_MASTER_LAST_SEED=""; MODEL_AUTHORITY_MASTER_LAST_HEALTH=""
MODEL_AUTHORITY_MASTER_LAST_STATE_AFTER=""; MODEL_AUTHORITY_MASTER_LAST_PID_AFTER=""

model_authority_master_ready_once() { # <unit> <authority> <provision> <seed:0|1|-> <request-timeout-seconds>
  local unit="$1" authority="$2" provision="$3" seed="$4" request_timeout="${5:-2}" raw health_b64
  raw="$(timeout --signal=KILL "${request_timeout}s" ssh "$KL_HOST" bash -s -- \
    "$unit" "$ACTIVE_PORT" "$request_timeout" <<'REMOTE'
set +e
unit="$1"; port="$2" request_timeout="$3"
state_before="$(systemctl is-active "$unit" 2>/dev/null || true)"
pid_before="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
authority=""; provision=""; seed=""; health=""
if [[ "$state_before" == active && "$pid_before" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid_before" 2>/dev/null; then
  env_file="/proc/$pid_before/environ"
  if test -r "$env_file"; then
    authority="$(tr '\0' '\n' <"$env_file" | sed -n 's/^OC_MODEL_AUTHORITY=//p' | tail -n1)"
    provision="$(tr '\0' '\n' <"$env_file" | sed -n 's/^OC_MODEL_AUTHORITY_PROVISION_REQUIRED=//p' | tail -n1)"
    seed="$(tr '\0' '\n' <"$env_file" | sed -n 's/^OC_SEED_AUTHORITY_BY_REV=//p' | tail -n1)"
  fi
  health="$(curl -fsS --max-time "$request_timeout" "http://127.0.0.1:${port}/healthz" 2>/dev/null || true)"
fi
state_after="$(systemctl is-active "$unit" 2>/dev/null || true)"
pid_after="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
[[ "$pid_after" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid_after" 2>/dev/null || pid_after=""
printf '%s\n%s\n%s\n%s\n%s\n' "$state_before" "$pid_before" "$authority" "$provision" "$seed"
printf '%s' "$health" | base64 -w0; printf '\n'
printf '%s\n%s\n' "$state_after" "$pid_after"
REMOTE
)" || raw=""

  local -a lines=()
  mapfile -t lines <<<"$raw"
  MODEL_AUTHORITY_MASTER_LAST_STATE_BEFORE="${lines[0]:-}"
  MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE="${lines[1]:-}"
  MODEL_AUTHORITY_MASTER_LAST_AUTHORITY="${lines[2]:-}"
  MODEL_AUTHORITY_MASTER_LAST_PROVISION="${lines[3]:-}"
  MODEL_AUTHORITY_MASTER_LAST_SEED="${lines[4]:-}"
  health_b64="${lines[5]:-}"
  MODEL_AUTHORITY_MASTER_LAST_STATE_AFTER="${lines[6]:-}"
  MODEL_AUTHORITY_MASTER_LAST_PID_AFTER="${lines[7]:-}"
  MODEL_AUTHORITY_MASTER_LAST_HEALTH=""
  if [[ -n "$health_b64" ]]; then
    MODEL_AUTHORITY_MASTER_LAST_HEALTH="$(printf '%s' "$health_b64" | base64 -d 2>/dev/null || true)"
  fi

  [[ "$MODEL_AUTHORITY_MASTER_LAST_STATE_BEFORE" == active \
    && "$MODEL_AUTHORITY_MASTER_LAST_STATE_AFTER" == active \
    && "$MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE" =~ ^[1-9][0-9]*$ \
    && "$MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE" == "$MODEL_AUTHORITY_MASTER_LAST_PID_AFTER" \
    && "$MODEL_AUTHORITY_MASTER_LAST_AUTHORITY" == "$authority" \
    && "$MODEL_AUTHORITY_MASTER_LAST_PROVISION" == "$provision" ]] || return 1
  [[ "$seed" == - || "$MODEL_AUTHORITY_MASTER_LAST_SEED" == "$seed" ]] || return 1
  jq -e '.ok == true and .runtime.leadership.state == "leader"' \
    <<<"$MODEL_AUTHORITY_MASTER_LAST_HEALTH" >/dev/null 2>&1 \
    && grep -q '"sessionsDb":"ok"' <<<"$MODEL_AUTHORITY_MASTER_LAST_HEALTH"
}

wait_for_model_authority_master_ready() { # <unit> <authority> <provision> <seed:0|1|-> [timeout-seconds]
  local unit="$1" authority="$2" provision="$3" seed="$4" wait_seconds="${5:-60}"
  local deadline remaining request_timeout sleep_for
  [[ "$authority" =~ ^[01]$ && "$provision" =~ ^[01]$ && "$seed" =~ ^[01-]$ \
    && "$wait_seconds" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ master readiness 参数非法(authority=$authority provision=$provision seed=$seed timeout=$wait_seconds)" >&2
    return 2
  }
  deadline=$((SECONDS + wait_seconds))
  MODEL_AUTHORITY_MASTER_LAST_STATE_BEFORE=""; MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE=""
  MODEL_AUTHORITY_MASTER_LAST_AUTHORITY=""; MODEL_AUTHORITY_MASTER_LAST_PROVISION=""
  MODEL_AUTHORITY_MASTER_LAST_SEED=""; MODEL_AUTHORITY_MASTER_LAST_HEALTH=""
  MODEL_AUTHORITY_MASTER_LAST_STATE_AFTER=""; MODEL_AUTHORITY_MASTER_LAST_PID_AFTER=""
  echo "── 有界轮询等待 master ready(≤${wait_seconds}s,authority=$authority provision=$provision seed=$seed)──"
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    request_timeout="$remaining"; (( request_timeout > 2 )) && request_timeout=2
    (( request_timeout < 1 )) && request_timeout=1
    if model_authority_master_ready_once "$unit" "$authority" "$provision" "$seed" "$request_timeout"; then
      echo "  ✓ master ready(pid=$MODEL_AUTHORITY_MASTER_LAST_PID_AFTER authority=$authority provision=$provision seed=$seed)"
      return 0
    fi
    (( SECONDS >= deadline )) && break
    remaining=$((deadline - SECONDS)); sleep_for="$remaining"; (( sleep_for > 1 )) && sleep_for=1
    (( sleep_for > 0 )) && sleep "$sleep_for"
  done
  echo "✗ master 在 ${wait_seconds}s 内未就绪(authority=$authority provision=$provision seed=$seed)" >&2
  echo "  last state/pid=${MODEL_AUTHORITY_MASTER_LAST_STATE_BEFORE:-<empty>}/${MODEL_AUTHORITY_MASTER_LAST_PID_BEFORE:-<empty>}→${MODEL_AUTHORITY_MASTER_LAST_STATE_AFTER:-<empty>}/${MODEL_AUTHORITY_MASTER_LAST_PID_AFTER:-<empty>}" >&2
  echo "  last live env:authority=${MODEL_AUTHORITY_MASTER_LAST_AUTHORITY:-<empty>} provision=${MODEL_AUTHORITY_MASTER_LAST_PROVISION:-<empty>} seed=${MODEL_AUTHORITY_MASTER_LAST_SEED:-<empty>}" >&2
  echo "  last master health:${MODEL_AUTHORITY_MASTER_LAST_HEALTH:-<empty>}" >&2
  return 1
}

MODEL_AUTHORITY_EGRESS_LAST_STATE_BEFORE=""; MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE=""
MODEL_AUTHORITY_EGRESS_LAST_STATE_AFTER=""; MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER=""
MODEL_AUTHORITY_EGRESS_LAST_HEALTH=""

model_authority_egress_ready_once() { # <true|false> <request-timeout-seconds>
  local expected="$1" request_timeout="${2:-2}" raw health_b64
  raw="$(timeout --signal=KILL "${request_timeout}s" ssh "$KL_HOST" bash -s -- \
    "$V5_EGRESS_UNIT" "$request_timeout" <<'REMOTE'
set +e
unit="$1"; request_timeout="$2"
# OCV5-391: after the slot migration the serving egress is the newest active slot.
if [[ "$(systemctl is-active "$unit" 2>/dev/null)" != active ]]; then
  best_t=-1
  for c in openclaude-v5-egress@A.service openclaude-v5-egress@B.service; do
    [[ "$(systemctl is-active "$c" 2>/dev/null)" == active ]] || continue
    t="$(systemctl show -p ActiveEnterTimestampMonotonic --value "$c" 2>/dev/null || echo 0)"
    (( ${t:-0} > best_t )) && { unit="$c"; best_t=${t:-0}; }
  done
fi
state_before="$(systemctl is-active "$unit" 2>/dev/null || true)"
pid_before="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
health=""
if [[ "$state_before" == active && "$pid_before" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid_before" 2>/dev/null; then
  health="$(curl -fsS --max-time "$request_timeout" http://172.31.0.1:18892/internal/v5/egress-health 2>/dev/null || true)"
fi
state_after="$(systemctl is-active "$unit" 2>/dev/null || true)"
pid_after="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || true)"
[[ "$pid_after" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid_after" 2>/dev/null || pid_after=""
printf '%s\n%s\n' "$state_before" "$pid_before"
printf '%s' "$health" | base64 -w0; printf '\n'
printf '%s\n%s\n' "$state_after" "$pid_after"
REMOTE
)" || raw=""

  local -a lines=()
  mapfile -t lines <<<"$raw"
  MODEL_AUTHORITY_EGRESS_LAST_STATE_BEFORE="${lines[0]:-}"
  MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE="${lines[1]:-}"
  health_b64="${lines[2]:-}"
  MODEL_AUTHORITY_EGRESS_LAST_STATE_AFTER="${lines[3]:-}"
  MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER="${lines[4]:-}"
  MODEL_AUTHORITY_EGRESS_LAST_HEALTH=""
  if [[ -n "$health_b64" ]]; then
    MODEL_AUTHORITY_EGRESS_LAST_HEALTH="$(printf '%s' "$health_b64" | base64 -d 2>/dev/null || true)"
  fi

  [[ "$MODEL_AUTHORITY_EGRESS_LAST_STATE_BEFORE" == active \
    && "$MODEL_AUTHORITY_EGRESS_LAST_STATE_AFTER" == active \
    && "$MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE" =~ ^[1-9][0-9]*$ \
    && "$MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE" == "$MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER" ]] || return 1
  jq -e --argjson expected "$expected" \
    '.ok == true and .role == "egress" and .modelAuthority.enforced == $expected' \
    <<<"$MODEL_AUTHORITY_EGRESS_LAST_HEALTH" >/dev/null 2>&1
}

wait_for_model_authority_egress_ready() { # <true|false> [timeout-seconds]
  local expected="$1" wait_seconds="${2:-60}" deadline remaining request_timeout sleep_for
  [[ "$expected" == true || "$expected" == false ]] && [[ "$wait_seconds" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ egress authority readiness 参数非法(expected=$expected timeout=$wait_seconds)" >&2
    return 2
  }
  deadline=$((SECONDS + wait_seconds))
  MODEL_AUTHORITY_EGRESS_LAST_STATE_BEFORE=""; MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE=""
  MODEL_AUTHORITY_EGRESS_LAST_STATE_AFTER=""; MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER=""
  MODEL_AUTHORITY_EGRESS_LAST_HEALTH=""
  echo "── 有界轮询等待 egress authority ready(≤${wait_seconds}s,enforced=$expected)──"
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    request_timeout="$remaining"; (( request_timeout > 2 )) && request_timeout=2
    (( request_timeout < 1 )) && request_timeout=1
    if model_authority_egress_ready_once "$expected" "$request_timeout"; then
      echo "  ✓ egress authority ready(pid=$MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER enforced=$expected)"
      return 0
    fi
    (( SECONDS >= deadline )) && break
    remaining=$((deadline - SECONDS)); sleep_for="$remaining"; (( sleep_for > 1 )) && sleep_for=1
    (( sleep_for > 0 )) && sleep "$sleep_for"
  done
  echo "✗ egress 在 ${wait_seconds}s 内未就绪(enforced=$expected)" >&2
  echo "  last state/pid=${MODEL_AUTHORITY_EGRESS_LAST_STATE_BEFORE:-<empty>}/${MODEL_AUTHORITY_EGRESS_LAST_PID_BEFORE:-<empty>}→${MODEL_AUTHORITY_EGRESS_LAST_STATE_AFTER:-<empty>}/${MODEL_AUTHORITY_EGRESS_LAST_PID_AFTER:-<empty>}" >&2
  echo "  last egress health:${MODEL_AUTHORITY_EGRESS_LAST_HEALTH:-<empty>}" >&2
  return 1
}

run_model_authority_container_rollback() {
  local active_home
  active_home="$(slot_home "$ACTIVE_SLOT")"
  ssh "$KL_HOST" "set -Eeuo pipefail
    set -a; . '$V5_ENV'; set +a
    export OPENCLAUDE_HOME='$active_home' OC_RUNTIME_CHANNEL=v5
    cd '$ACTIVE_SRC'
    ./node_modules/.bin/tsx scripts/v5-model-authority-container-rollback.ts --timeout-seconds 2700"
}

model_authority_rollback_diagnostics() { # <reason>
  local reason="$1"
  echo "FATAL:模型权威回滚未完成:$reason" >&2
  echo "  安全态可能仍为 flag=1 + egress enforce=true；不要手工只关一面。" >&2
  echo "  修复故障后原命令重跑:scripts/deploy-v5.sh --disable-model-authority" >&2
  ssh "$KL_HOST" "systemctl --no-pager --full status '$ACTIVE_UNIT' '$V5_EGRESS_UNIT' openclaude-v5-egress@A.service openclaude-v5-egress@B.service 2>&1 | tail -n 60" >&2 || true
}

# 步骤 4 的统一回滚闭环。关键顺序：
#   停止制造 flagged 容器 → **无条件**重启 active master 并验 live env → authenticated
#   drain + 20s quiet census →（若仍为 1）关总 flag → master 先回 legacy → egress 后撤
#   enforce → full smoke。若上次已写 flag=0 后失败，重跑会在 live flag0 下重做 census 并前滚。
# 任一步失败立即短路；尤其 census/CLI 失败时总 flag 与 egress 均保持开启，fail-closed。
rollback_model_authority_before_cutover() { # <reason>
  local reason="${1:-manual disable}" current_flag
  require_mutation_lease_for_compensation "model-authority-rollback" || exit 86
  assert_no_rollout_in_progress || { model_authority_rollback_diagnostics "deploy_state 非 stable"; return 1; }
  current_flag="$(remote_env_get "$MODEL_AUTHORITY_FLAG_KEY")" \
    || { model_authority_rollback_diagnostics "无法读取总 flag"; return 1; }
  [[ "$current_flag" == 0 || "$current_flag" == 1 ]] \
    || { model_authority_rollback_diagnostics "总 flag 非规范值:${current_flag:-<empty>}"; return 1; }
  remote_env_set "$MODEL_AUTHORITY_PROVISION_FLAG_KEY" 0 \
    || { model_authority_rollback_diagnostics "无法停止新 flagged provision"; return 1; }
  ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'" \
    || { model_authority_rollback_diagnostics "provision=0 后 active master 重启失败"; return 1; }
  wait_for_model_authority_master_ready "$ACTIVE_UNIT" "$current_flag" 0 - 60 \
    || { model_authority_rollback_diagnostics "active master 未就绪 flag=$current_flag/provision=0"; return 1; }
  # current_flag=0 是上次已过 census、但后续 master/egress/smoke 失败留下的可恢复状态。
  # 仍重跑 Docker+DB census：既让 documented retry 真正前滚，也覆盖人工误写 0 时可能
  # 残留的 flagged 容器；绝不因为 flag 已 0 就跳过清退证据。
  run_model_authority_container_rollback \
    || { model_authority_rollback_diagnostics "容器 drain/census 未在时限内收敛"; return 1; }

  if [[ "$current_flag" == 1 ]]; then
    # census 收敛后才允许写 0。写失败时不重启任何进程，避免 env 与活体面进一步分叉。
    remote_env_set "$MODEL_AUTHORITY_FLAG_KEY" 0 \
      || { model_authority_rollback_diagnostics "总 flag 写 0 失败（未执行后续重启）"; return 1; }
    ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'" \
      || { model_authority_rollback_diagnostics "flag=0 后 active master 重启失败（egress 尚未后撤）"; return 1; }
    wait_for_model_authority_master_ready "$ACTIVE_UNIT" 0 0 - 60 \
      || { model_authority_rollback_diagnostics "active master legacy 未就绪 flag=0/provision=0"; return 1; }
  fi
  egress_restart_in_place \
    || { model_authority_rollback_diagnostics "egress 后撤重启失败"; return 1; }
  wait_for_model_authority_egress_ready false 60 \
    || { model_authority_rollback_diagnostics "egress 未活体确认 enforce=false"; return 1; }
  smoke "$ACTIVE_PORT" \
    || { model_authority_rollback_diagnostics "回滚后 full smoke 失败"; return 1; }
  echo "✓ 模型权威已完整回滚(reason=$reason):容器 census 收敛，master→egress 顺序回到 legacy。"
}

# enable 尚未重启 master 时的窄补偿：此时没有新签发面，只需先写 flag=0，再重启
# egress 并活体确认 enforce=false；写 0 失败时禁止任何重启。
rollback_model_authority_egress_only() {
  require_mutation_lease_for_compensation "model-authority-egress-rollback" || exit 86
  remote_env_set "$MODEL_AUTHORITY_FLAG_KEY" 0 || return 1
  egress_restart_in_place || return 1
  wait_for_model_authority_egress_ready false 60
}

# --enable-model-authority:四面全绿 → 写 OC_MODEL_AUTHORITY=1 → 重启 master + egress → smoke。
# (方案 §7 步 4:判定源切换。egress 也读该 flag —— /v1/messages 在 egress 进程,必须一起重启。)
enable_model_authority() {
  echo "══ 开启模型权威 flag(方案 §7 步 4)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] preflight → 安装受限 canary → provision-required=1 + flag=1 → egress enforce → master → smoke → 持久 observation"
    return 0
  fi
  model_authority_preflight || { echo "✗ preflight 未全绿,拒绝开启 flag(见上方逐面结论)" >&2; exit 1; }
  install_model_authority_canary || { echo "✗ canary 安装失败,flag 尚未改动" >&2; exit 1; }
  remote_env_set "$MODEL_AUTHORITY_PROVISION_FLAG_KEY" 1 || exit 1
  if ! remote_env_set "$MODEL_AUTHORITY_FLAG_KEY" 1; then
    # 写失败的远端状态不确定：只做 env 补偿并验证，不重启任何进程。
    require_mutation_lease_for_compensation "model-authority-flag-write-compensation" || exit 86
    remote_env_set "$MODEL_AUTHORITY_FLAG_KEY" 0 || true
    [[ "$(remote_env_get "$MODEL_AUTHORITY_FLAG_KEY")" == 0 ]] \
      || { echo "FATAL:flag=1 写失败且无法确认补偿为 0；禁止重启，人工核查 $V5_ENV" >&2; exit 1; }
    echo "✗ flag=1 写失败，已确认 env 补偿为 0（未重启任何进程）" >&2
    exit 1
  fi
  echo "── 先重启 egress 并确认 enforce=true(允许短暂 fail-closed,禁止新 master+旧 egress fail-open)──"
  if ! egress_restart_in_place; then
    rollback_model_authority_egress_only \
      || { model_authority_rollback_diagnostics "egress enable 失败后的窄补偿未确认"; exit 1; }
    echo "✗ egress 重启失败,已窄补偿为 flag=0/enforce=false" >&2
    exit 1
  fi
  if ! wait_for_model_authority_egress_ready true 60; then
    rollback_model_authority_egress_only \
      || { model_authority_rollback_diagnostics "egress enforce 探测失败后的窄补偿未确认"; exit 1; }
    echo "✗ egress 未活体确认 enforce=true,已窄补偿为 flag=0/enforce=false" >&2
    exit 1
  fi
  echo "  ✓ egress 已 enforce=true;现在才允许 master 开始签发"
  if ! ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'"; then
    rollback_model_authority_before_cutover "enable master restart failed" || exit 1
    echo "✗ master 开启重启失败，已完成全量安全回滚" >&2
    exit 1
  fi
  if ! wait_for_model_authority_master_ready "$ACTIVE_UNIT" 1 1 - 60; then
    rollback_model_authority_before_cutover "post-enable master readiness failed" || exit 1
    echo "✗ master 开启后未在当前 MainPID 就绪，已完成全量安全回滚" >&2
    exit 1
  fi
  if ! smoke "$ACTIVE_PORT"; then
    rollback_model_authority_before_cutover "post-enable smoke failed" || exit 1
    echo "✗ 开启后 smoke 失败，已完成全量安全回滚" >&2
    exit 1
  fi
  if ! start_model_authority_observation; then
    rollback_model_authority_before_cutover "observation persistence failed" || exit 1
    echo "✗ observation 无法持久化，已完成全量安全回滚；禁止无证据运行后 cutover" >&2
    exit 1
  fi
  # 审计 10:enable 只有 smoke,不证明「请求能穿过 epoch fence 出正文」—— 而这条 flag 改的正是
  # 模型判定源。非阻断真 turn:失败不自动回滚(observation 已开始,回滚有自身流程),但必须留证据。
  smoke_turn_canary_advisory "$(bg_current_release "$ACTIVE_SRC")" "model-authority enable"
  echo "✓ $MODEL_AUTHORITY_FLAG_KEY=1 已生效(判定源 = catalog),observation 已开始。"
}

# --disable-model-authority:关 flag(步骤 4 的回滚)。**cutover 后禁用**(地板不可逆)。
disable_model_authority() {
  echo "══ 关闭模型权威 flag(步骤 4 回滚)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 校验 cutover marker 未置位 → provision=0 → restart master → drain+census quiet → flag=0 → restart master→egress → smoke"
    return 0
  fi
  if model_authority_cutover_done; then
    echo "✗ 拒绝:cutover marker 已置位(步骤 5 已执行),兼容地板不可逆。" >&2
    echo "  catalog 里可能已有 baked 判定不认识的行,关 flag = 容器按旧表执行 → 判定源分叉。" >&2
    echo "  合法退路(方案 §7 步 5 回滚列):事务性把 catalog 恢复到 baked 等价值 + bump epoch +" >&2
    echo "  等全部快照与运行容器收敛,再清 marker(env 键 + model_authority_deploy_state 行),才允许关 flag。" >&2
    exit 1
  fi
  rollback_model_authority_before_cutover "manual disable" || exit 1
}

# --model-authority-cutover:步骤 5 的持久化 marker。置位后地板不可逆(见 assert_model_authority_floor)。
# 前置:flag 已开 + 四面活体全绿。写 DB 单行(权威)+ env 键(DB 不可达时的本地信号)。
model_authority_cutover() {
  echo "══ 步骤 5:置位模型权威 cutover marker(不可逆兼容地板)══"
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 flag/preflight + fleet/seed → DB 原子锁 observation+epoch 并验证 15m/请求/canary/长 CCB/emergency → marker → env"
    return 0
  fi
  local flag db_marker release tuple rel64 tuple64 census observation current_fp observed_fp rev
  flag="$(remote_env_get "$MODEL_AUTHORITY_FLAG_KEY")"
  [[ "$flag" == "1" ]] || {
    echo "✗ 拒绝:$MODEL_AUTHORITY_FLAG_KEY≠1(当前='${flag:-<unset>}')—— 步骤 5 必须在步骤 4 之后。" >&2
    exit 1
  }
  model_authority_preflight || { echo "✗ preflight 未全绿,拒绝 cutover" >&2; exit 1; }
  db_marker="$(remote_model_authority_psql "SELECT EXISTS(SELECT 1 FROM model_authority_deploy_state WHERE key='$MODEL_AUTHORITY_SETTING_KEY')::text")" || exit 1
  if [[ "$db_marker" == "true" ]]; then
    echo "  · DB marker 已存在(上次可能只差 env),跳过不可逆事务重放。"
    remote_env_set "$MODEL_AUTHORITY_CUTOVER_KEY" 1 || exit 1
    model_authority_cutover_done || exit 1
    return 0
  fi
  [[ "$(remote_env_get OC_SEED_AUTHORITY_BY_REV)" == "1" ]] || {
    echo "✗ seed 阶段 B 尚未开启;先 --enable-seed-authority-by-rev" >&2; exit 1;
  }
  tuple="$(model_authority_runtime_tuple)"; release="$(model_authority_release_sha)"
  rev="$(jq -r '.bundle|split("/")[-1]' <<<"$tuple")"
  census="$(model_authority_fleet_census)"; observation="$(remote_model_authority_psql "SELECT value::text FROM model_authority_deploy_state WHERE key='$MODEL_AUTHORITY_OBSERVATION_KEY'")"
  [[ -n "$observation" ]] || { echo "✗ 缺 observation;重新 --enable-model-authority" >&2; exit 1; }
  [[ "$(jq -r 'length' <<<"$census")" -gt 0 ]] || { echo "✗ cutover fleet census 为空" >&2; exit 1; }
  [[ "$(jq -r --arg rev "$rev" '[.[]|select(.bundle_rev!=$rev)]|length' <<<"$census")" == "0" ]] || {
    echo "✗ cutover 瞬时 census 出现旧 bundle_rev;重新完成 seed census" >&2; exit 1;
  }
  current_fp="$(jq -c '[.[]|{id,bundle_rev}]|sort_by(.id)' <<<"$census")"
  observed_fp="$(jq -c '[.seed_census.fleet[]|{id,bundle_rev}]|sort_by(.id)' <<<"$observation")"
  [[ "$current_fp" == "$observed_fp" ]] || {
    echo "✗ fleet 在 seed census 后发生增删/换 rev;重新跑 --enable-seed-authority-by-rev 取得新证据" >&2; exit 1;
  }
  rel64="$(model_authority_b64 "$release")"; tuple64="$(model_authority_b64 "$tuple")"
  echo "── DB 原子线性化:锁 observation + security epoch → 全证据校验 → marker ──"
  remote_model_authority_psql_script <<SQL
DO \$cutover\$
DECLARE
  v_obs JSONB;
  v_epoch BIGINT;
  v_n BIGINT;
BEGIN
  SELECT value INTO v_obs FROM model_authority_deploy_state
   WHERE key='$MODEL_AUTHORITY_OBSERVATION_KEY' FOR UPDATE;
  IF v_obs IS NULL THEN RAISE EXCEPTION 'model authority observation missing'; END IF;
  SELECT epoch INTO v_epoch FROM model_security_epoch WHERE id FOR UPDATE;
  IF v_obs->>'release_sha' <> convert_from(decode('$rel64','base64'),'UTF8')
     OR v_obs->'runtime_tuple' <> convert_from(decode('$tuple64','base64'),'UTF8')::jsonb
     OR v_obs->>'security_epoch' <> v_epoch::text THEN
    RAISE EXCEPTION 'observation binding drifted (release/runtime tuple/security epoch)';
  END IF;
  IF NOW() - (v_obs->>'started_at')::timestamptz < interval '${MODEL_AUTHORITY_MIN_OBSERVE_SECONDS} seconds' THEN
    RAISE EXCEPTION 'observation window shorter than ${MODEL_AUTHORITY_MIN_OBSERVE_SECONDS}s';
  END IF;
  IF COALESCE((v_obs->'seed_census'->>'container_count')::int,0) < 1 THEN
    RAISE EXCEPTION 'seed fleet census evidence missing';
  END IF;
  IF COALESCE((v_obs->'emergency_drill'->>'activated_and_restored')::boolean,FALSE) IS NOT TRUE THEN
    RAISE EXCEPTION 'emergency activate/restore drill evidence missing';
  END IF;
  SELECT count(*) INTO v_n FROM usage_records
   WHERE created_at >= (v_obs->>'started_at')::timestamptz
     AND authority_kind='bridge_signed' AND execution_revision IS NOT NULL
     AND security_epoch::text=v_epoch::text;
  IF v_n < $MODEL_AUTHORITY_MIN_REQUESTS THEN
    RAISE EXCEPTION 'signed request evidence % < ${MODEL_AUTHORITY_MIN_REQUESTS}', v_n;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM usage_records
     WHERE created_at >= (v_obs->>'started_at')::timestamptz
       AND model=v_obs->>'canary_model' AND authority_kind='bridge_signed'
  ) THEN RAISE EXCEPTION 'catalog canary has no signed usage'; END IF;
  IF NOT EXISTS (
    WITH lease_requests AS (
      SELECT request_id,ctx->>'authorityTurnId' AS authority_turn_id,
        CASE WHEN jsonb_typeof(ctx->'turnLeaseIssuedAtMs')='number'
             THEN (ctx->>'turnLeaseIssuedAtMs')::numeric END AS issued_ms,
        CASE WHEN jsonb_typeof(ctx->'turnLeaseVerifiedAtMs')='number'
             THEN (ctx->>'turnLeaseVerifiedAtMs')::numeric END AS verified_ms
      FROM request_finalize_journal
      WHERE created_at >= (v_obs->>'started_at')::timestamptz
        AND state='committed' AND user_id::text=v_obs->>'canary_uid'
        AND ctx->>'model'=v_obs->>'canary_model'
        AND ctx->>'source'='ccb_proxy' AND ctx->>'authorityKind'='bridge_signed'
        AND NULLIF(ctx->>'executionRevision','') IS NOT NULL
        AND ctx->>'securityEpoch'=v_epoch::text
    )
    SELECT 1 FROM lease_requests early JOIN lease_requests late
      ON late.authority_turn_id=early.authority_turn_id
     AND late.request_id<>early.request_id AND late.issued_ms=early.issued_ms
    WHERE early.authority_turn_id ~ '^[0-9a-f]{32}$'
      AND early.verified_ms>=floor(extract(epoch FROM (v_obs->>'started_at')::timestamptz)*1000)::numeric
      AND late.verified_ms>=floor(extract(epoch FROM (v_obs->>'started_at')::timestamptz)*1000)::numeric
      AND early.verified_ms>=early.issued_ms
      AND early.verified_ms<early.issued_ms+$MODEL_AUTHORITY_EARLY_REQUEST_MAX_MS
      AND late.verified_ms>=late.issued_ms+$MODEL_AUTHORITY_LONG_TURN_MIN_MS
  ) THEN RAISE EXCEPTION 'no committed multi-request CCB turn continuing on a verified lease after 5m'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM model_catalog c
    JOIN model_aliases a ON a.entry_id=c.entry_id
    JOIN model_visibility_grants g ON g.model_id=c.model_id
     WHERE c.model_id='$MODEL_AUTHORITY_CANARY_MODEL' AND c.state='active'
       AND a.alias='$MODEL_AUTHORITY_CANARY_ALIAS' AND g.user_id::text=v_obs->>'canary_uid'
  ) THEN RAISE EXCEPTION 'catalog canary active/alias/grant invariant failed'; END IF;
  IF EXISTS (
    SELECT 1 FROM model_runtime_requirements r
     WHERE NOT EXISTS (SELECT 1 FROM model_catalog c WHERE c.model_id=r.model_id AND c.state='active')
        OR NOT EXISTS (SELECT 1 FROM model_pricing p WHERE p.model_id=r.model_id AND p.enabled)
  ) THEN RAISE EXCEPTION 'required runtime model invariant failed'; END IF;
  INSERT INTO model_authority_deploy_state(key,value,description)
  VALUES ('$MODEL_AUTHORITY_SETTING_KEY',jsonb_build_object(
    'at',NOW()::text,'by','deploy-v5.sh','release_sha',v_obs->>'release_sha',
    'runtime_tuple',v_obs->'runtime_tuple','security_epoch',v_epoch::text,
    'observation',v_obs
  ),'model authority step-5 cutover: atomic observation+epoch evidence; baked rollback forbidden');
END \$cutover\$;
SQL
  echo "  ✓ DB marker 与 observation/epoch 锁在同一事务提交"
  echo "── 写 env marker ──"
  remote_env_set "$MODEL_AUTHORITY_CUTOVER_KEY" 1 || {
    echo "✗ env marker 写失败(DB marker 已置位 → 地板已生效);重试本命令即可补齐 env" >&2; exit 1
  }
  model_authority_cutover_done || { echo "✗ 复核失败:marker 写完却读不到" >&2; exit 1; }
  echo "✓ cutover marker 已置位(DB + env)。此后:"
  echo "   · deploy/rollback 拒绝激活缺 capability 的 master release / runtime tuple;"
  echo "   · master 与 egress 在 flag 关闭态下**拒启**(runtimeCapabilities.ts 地板断言);"
  echo "   · admin catalog 状态机(/api/admin/model-catalog)即为开放状态。"
}

# Runtime-event physical batching is deliberately dark by default. Enabling is
# a separate locked rollout only after both the live and immediate rollback
# masters can hydrate format 3. A failed restart/smoke reverts only the flag and
# restarts the same capable release; it never falls through to an old reader.
enable_runtime_tape_batching() {
  echo "══ 开启 lossless runtime-event batching(format 3)══"
  assert_no_rollout_in_progress
  resolve_active_lane
  local active previous current
  active="$(bg_current_release "$ACTIVE_SRC")"
  previous="$ACTIVE_STATE_PREVIOUS_RELEASE"
  [[ -n "$active" && -n "$previous" ]] || {
    echo "✗ 缺当前/previous release 权威，无法证明安全回滚。先完成两代含新 reader 的正常部署。" >&2
    return 1
  }
  assert_release_required_migrations "$active" || return 1
  assert_lossless_runtime_batch_capability "$active" || return 1
  assert_lossless_runtime_batch_capability "$previous" || {
    echo "✗ previous release 不支持 format 3；保持 batching 关闭。再完成一轮正常部署后重试。" >&2
    return 1
  }
  current="$(remote_env_get "$LOSSLESS_RUNTIME_BATCH_ENV")"
  if [[ "$current" =~ ^(1|true|TRUE|on|ON)$ ]]; then
    assert_lossless_runtime_batch_floor "$active" || return 1
    smoke "$ACTIVE_PORT"
    echo "✓ runtime-event batching 已开启且健康。"
    return 0
  fi
  begin_planned_maintenance deploy 0
  if ! remote_env_set "$LOSSLESS_RUNTIME_BATCH_ENV" 1 \
      || ! ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'" \
      || ! smoke "$ACTIVE_PORT" \
      || ! assert_lossless_runtime_batch_floor "$active"; then
    echo "✗ batching 开启未通过健康门；恢复 flag=0 并重启同一 capable release。" >&2
    require_mutation_lease_for_compensation "runtime-batching-compensation" || exit 86
    # 2026-07-26(审计 10):这三步此前各挂一个 `|| true`,把恢复结果整个吞掉 —— 操作者只看到
    # 一句「未通过健康门」+ rc=1,无法区分「已安全回到 flag=0 且服务健康」与「回退了但服务已挂」。
    # 改法:逐步取回退出码 + 明确判词;恢复本体绝不因此被阻断(每一步都跑完,不 early return),
    # 但恢复未确认时落 durable recovery marker,让下一次普通发布停在现场而不是往损坏态上叠新版本。
    local batch_recover_failed=""
    remote_env_set "$LOSSLESS_RUNTIME_BATCH_ENV" 0 || batch_recover_failed="env flag 未能置回 0"
    ssh "$KL_HOST" "systemctl restart '$ACTIVE_UNIT'" \
      || batch_recover_failed="${batch_recover_failed:+$batch_recover_failed; }restart $ACTIVE_UNIT 失败"
    smoke "$ACTIVE_PORT" \
      || batch_recover_failed="${batch_recover_failed:+$batch_recover_failed; }恢复后 smoke 未通过"
    end_planned_maintenance
    if [[ -n "$batch_recover_failed" ]]; then
      echo "✗✗ batching 恢复未确认:$batch_recover_failed" >&2
      echo "   现网可能处于 flag/进程状态未知态,须人工核对后再发布。" >&2
      mark_deploy_recovery_required "runtime tape batching enable failed and recovery unconfirmed: $batch_recover_failed"
    else
      echo "  ✓ 已确认回到 flag=0 且服务健康(batching 未开启,现网与操作前一致)"
    fi
    return 1
  fi
  end_planned_maintenance
  # 审计 10:本 flag 改的是**会话正文的物理存储格式**,smoke 只证明进程起来了。非阻断真 turn
  # 至少证明「新格式下还能写出并读回一条完整 turn」。
  smoke_turn_canary_advisory "$active" "runtime-tape-batching enable"
  echo "✓ runtime-event batching 已安全开启(active+previous reader 均兼容 format 3)。"
}

