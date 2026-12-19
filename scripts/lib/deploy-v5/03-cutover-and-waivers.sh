# shellcheck shell=bash
# Sourced by scripts/deploy-v5.sh (03-cutover-and-waivers.sh); do not execute directly.

# ───────────────────────── dangerous offline cutover guard ────────────────
# 普通 deploy/smoke/dist/rollback 永远不会调用本段。只有显式离线三步需要一次性
# nonce；prepare 必须在服务在线健康、目标镜像已构建后执行，确保构建时间不可能
# 再落入停机窗口。离线三步严禁 migration/DDL/DML。
cutover_break_glass() {
  [[ "${OC_BREAK_GLASS_OFFLINE_RECYCLE:-}" == "I_ACCEPT_V5_OUTAGE" ]]
}

cutover_require_args() {
  if cutover_break_glass; then
    echo "⚠ BREAK-GLASS: I_ACCEPT_V5_OUTAGE（仅本次显式离线子命令）" >&2
    return 0
  fi
  [[ -n "$CUTOVER_NONCE" ]] || {
    echo "✗ 危险离线操作缺 --cutover-nonce；先在 v5 在线健康时运行 --prepare-offline-cutover" >&2
    return 1
  }
}

prepare_offline_cutover() {
  echo "══ prepare v5 offline cutover（服务保持在线）══"
  assert_clean_source_tree
  [[ -n "$CUTOVER_TARGET_IMAGE" ]] || {
    echo "✗ --prepare-offline-cutover 必须带 --target-image=不可变构建对应的TAG" >&2
    return 2
  }
  [[ "$CUTOVER_TARGET_IMAGE" =~ ^[A-Za-z0-9._/:@-]+$ ]] || {
    echo "✗ target image 格式非法" >&2; return 2;
  }
  [[ -r "$RELEASE_METADATA" ]] || { echo "✗ 缺 release metadata: $RELEASE_METADATA" >&2; return 1; }
  [[ "$(jq -r '.databaseCompatibility' "$RELEASE_METADATA")" == "backward-compatible" ]] || {
    echo "✗ 离线自动切换只接受 backward-compatible 数据库变更；不可用 break-glass 绕过" >&2
    return 1
  }

  local target_commit required_csv migration_tree_hash expected_host nonce
  target_commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  required_csv="$(jq -er '.requiredMigrations | join(",")' "$RELEASE_METADATA")"
  migration_tree_hash="$(cd "$REPO_ROOT/packages/commercial/src/db/migrations" && find . -maxdepth 1 -type f -name '*.sql' -printf '%f\n' | sort | while read -r f; do sha256sum "$f"; done | sha256sum | awk '{print $1}')"
  expected_host="$(ssh "$KL_HOST" 'hostname -f')"
  nonce="${CUTOVER_NONCE:-$(openssl rand -hex 16)}"

  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] validate active+internal/public health, target image immutable ID/labels/binary, required migrations"
    echo "  [dry-run] create $CUTOVER_ROOT/$nonce complete rollback bundle + one-shot manifest"
    echo "CUTOVER_NONCE=$nonce"
    return 0
  fi

  ssh "$KL_HOST" bash -s -- \
    "$CUTOVER_ROOT" "$CUTOVER_LOCK" "$nonce" "$expected_host" "$target_commit" \
    "$CUTOVER_TARGET_IMAGE" "$required_csv" "$migration_tree_hash" "$REMOTE_SRC" \
    "$V5_ENV" "$V5_UNIT" "$V5_PORT" <<'REMOTE'
set -Eeuo pipefail
root="$1"; lock="$2"; nonce="$3"; expected_host="$4"; target_commit="$5"
target_image="$6"; required_csv="$7"; migration_tree_hash="$8"; remote_src="$9"
env_file="${10}"; unit="${11}"; port="${12}"
mkdir -p "$root"; chmod 700 "$root"; touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9

[[ "$(hostname -f)" == "$expected_host" ]] || { echo 'FATAL: host binding mismatch' >&2; exit 1; }
systemctl is-active --quiet "$unit" || { echo 'FATAL: prepare requires v5 active' >&2; exit 1; }
internal="$(curl -fsS --max-time 5 "http://127.0.0.1:${port}/healthz")"
jq -e '.ok == true and .channel == "v5"' <<<"$internal" >/dev/null || { echo 'FATAL: internal health is not v5/ok' >&2; exit 1; }
public="$(curl -fsS --max-time 5 -H 'Host: claudeai.chat' http://127.0.0.1/healthz)"
jq -e '.ok == true and .channel == "v5"' <<<"$public" >/dev/null || { echo 'FATAL: public route health is not v5/ok' >&2; exit 1; }

target_image_id="$(docker image inspect --format '{{.Id}}' "$target_image")"
image_commit="$(docker image inspect --format '{{ index .Config.Labels "oc.runtime.source_commit" }}' "$target_image_id")"
image_codex="$(docker image inspect --format '{{ index .Config.Labels "oc.runtime.codex_version" }}' "$target_image_id")"
image_grok="$(docker image inspect --format '{{ index .Config.Labels "oc.runtime.include_grok" }}' "$target_image_id")"
[[ "$image_commit" =~ ^[0-9a-f]{7,40}$ && "$target_commit" == "$image_commit"* ]] || { echo "FATAL: image source_commit is not a prefix of target commit" >&2; exit 1; }
[[ "$image_codex" == "0.177.3" ]] || { echo "FATAL: image codex label mismatch (expected 0.177.3, got ${image_codex:-<none>})" >&2; exit 1; }
[[ "$image_grok" == 1 ]] || { echo 'FATAL: image missing official Grok runtime (oc.runtime.include_grok=1)' >&2; exit 1; }
actual_codex="$(docker run --rm --entrypoint codex "$target_image_id" --version)" || { echo 'FATAL: image codex --version failed' >&2; exit 1; }
[[ "$actual_codex" == "codex-cli 0.177.3" ]] || { echo "FATAL: image codex binary mismatch (expected codex-cli 0.177.3, got ${actual_codex:-<none>})" >&2; exit 1; }
actual_grok="$(docker run --rm --entrypoint grok-native "$target_image_id" --version)" || { echo 'FATAL: image grok-native --version failed' >&2; exit 1; }
[[ "$actual_grok" == grok\ 1.0.106\ * ]] || { echo 'FATAL: image Grok binary mismatch (expected grok 1.0.106 (...))' >&2; exit 1; }

dburl="$(grep '^DATABASE_URL=' "$env_file" | tail -n 1 | cut -d= -f2-)"
[[ -n "$dburl" ]] || { echo 'FATAL: DATABASE_URL missing' >&2; exit 1; }
IFS=',' read -ra required <<<"$required_csv"
for migration in "${required[@]}"; do
  [[ "$migration" =~ ^([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*$ ]] || { echo 'FATAL: invalid migration id in metadata' >&2; exit 1; }
  applied="$(psql "$dburl" -X -v ON_ERROR_STOP=1 -tAc "SELECT count(*) FROM schema_migrations WHERE version='${migration}'" | tr -d '[:space:]')"
  [[ "$applied" == 1 ]] || { echo "FATAL: required migration not applied: $migration" >&2; exit 1; }
done
applied_set="$(psql "$dburl" -X -v ON_ERROR_STOP=1 -tAc "SELECT COALESCE(string_agg(version,',' ORDER BY version),'') FROM schema_migrations")"
applied_hash="$(printf '%s' "$applied_set" | sha256sum | awk '{print $1}')"

final="$root/$nonce"; tmp="$root/.tmp-$nonce"
[[ ! -e "$final" && ! -e "$tmp" ]] || { echo 'FATAL: nonce already exists/replay' >&2; exit 1; }
mkdir -m 700 "$tmp" "$tmp/source"
rsync -a --delete \
  --exclude '.git' --exclude 'node_modules' --exclude 'data' --exclude '*.log' \
  --exclude '.codex' --exclude 'packages/desktop' \
  "$remote_src/" "$tmp/source/"
install -m 600 "$env_file" "$tmp/commercial-v5.env"
for f in "/etc/systemd/system/$unit" "/etc/systemd/system/$unit.d/override.conf"; do
  if [[ -f "$f" ]]; then mkdir -p "$tmp$(dirname "$f")"; install -m 600 "$f" "$tmp$f"; fi
done
old_image="$(grep '^OC_RUNTIME_IMAGE=' "$env_file" | tail -n 1 | cut -d= -f2-)"
old_image_id="$(docker image inspect --format '{{.Id}}' "$old_image")"
old_commit="$(jq -r '.commit // "unknown"' "$remote_src/VERSION.json" 2>/dev/null || echo unknown)"
now="$(date +%s)"; expires="$((now + 1800))"
jq -n \
  --arg host "$expected_host" --arg nonce "$nonce" --arg target_commit "$target_commit" \
  --arg target_image "$target_image" --arg target_image_id "$target_image_id" \
  --arg old_commit "$old_commit" --arg old_image "$old_image" --arg old_image_id "$old_image_id" \
  --arg migration_tree_hash "$migration_tree_hash" --arg applied_migrations_hash "$applied_hash" \
  --argjson created_at "$now" --argjson expires_at "$expires" \
  '{schema:1,host:$host,nonce:$nonce,target_commit:$target_commit,target_image:$target_image,
    target_image_id:$target_image_id,old_commit:$old_commit,old_image:$old_image,
    old_image_id:$old_image_id,database_compatibility:"backward-compatible",
    migration_tree_hash:$migration_tree_hash,applied_migrations_hash:$applied_migrations_hash,
    created_at:$created_at,expires_at:$expires_at,
    operation_sequence:["offline-recycle","stage","activate-staged"]}' >"$tmp/manifest.json"
jq -n --argjson at "$now" '{state:"prepared",updated_at:$at}' >"$tmp/state.json"
chmod 600 "$tmp/manifest.json" "$tmp/state.json"
sync -f "$tmp" || sync
mv "$tmp" "$final"
sync -f "$root" || sync
echo "  ✓ prepared nonce=$nonce target_image_id=$target_image_id expires_at=$expires"
REMOTE
  echo "CUTOVER_NONCE=$nonce"
  echo "✓ 目标镜像已在服务在线期间验证，完整旧激活面已快照；现在才允许进入离线窗口。"
}

recover_cutover() {
  local reason="${1:-offline cutover failed}"
  require_mutation_lease_for_compensation "offline-cutover-recovery" || exit 86
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] recover old activation and start $V5_UNIT ($reason)"; return 0; }
  echo "⚠ 离线步骤失败，恢复旧激活面并启动旧服务：$reason" >&2
  ssh "$KL_HOST" bash -s -- "$CUTOVER_ROOT" "$CUTOVER_LOCK" "$CUTOVER_NONCE" "$REMOTE_SRC" "$V5_ENV" "$V5_UNIT" "$V5_PORT" "$MAINTENANCE_MARKER" "$MAINTENANCE_LOCK" "$DIRECT_TURN_TIMELINE_CAP" <<'REMOTE'
set -Eeuo pipefail
root="$1"; lock="$2"; nonce="$3"; remote_src="$4"; env_file="$5"; unit="$6"; port="$7"; marker="$8"; maintenance_lock="$9"; direct_cap="${10}"
mkdir -p "$(dirname "$lock")"; touch "$lock"; chmod 600 "$lock"; exec 9>"$lock"; flock -x 9
mkdir -p -m 700 "$(dirname "$marker")"; touch "$maintenance_lock"; chmod 600 "$maintenance_lock"
exec 8>"$maintenance_lock"; flock -x 8
clear_own_marker() {
  if [[ -f "$marker" ]] && jq -e --arg nonce "$nonce" \
      '.schema == 1 and .nonce == $nonce' "$marker" >/dev/null 2>&1; then
    rm -f "$marker"
  fi
}
bundle="$root/$nonce"
secure=0
if [[ "$nonce" =~ ^[0-9a-f]{32}$ && -d "$bundle" && -f "$bundle/manifest.json" &&
      "$(stat -c '%U:%G' "$bundle")" == 'root:root' && "$(stat -c '%a' "$bundle")" == 700 &&
      "$(stat -c '%a' "$bundle/manifest.json")" == 600 &&
      "$(jq -r '.host // empty' "$bundle/manifest.json" 2>/dev/null)" == "$(hostname -f)" ]]; then
  secure=1
fi
if [[ "$secure" != 1 ]]; then
  clear_own_marker || true
  echo 'FATAL: no trusted rollback bundle; refusing to start an unverified/mixed activation' >&2
  exit 1
fi
if [[ "$secure" == 1 ]]; then
  manifest="$bundle/manifest.json"
  old_image="$(jq -r '.old_image' "$manifest")"; old_image_id="$(jq -r '.old_image_id' "$manifest")"
  [[ -f "$bundle/commercial-v5.env" && -d "$bundle/source" ]] || { echo 'FATAL: rollback bundle incomplete' >&2; exit 1; }
  [[ "$(docker image inspect --format '{{.Id}}' "$old_image")" == "$old_image_id" ]] || { echo 'FATAL: old runtime image identity missing/drifted' >&2; exit 1; }

  txn="$root/.recovery-$nonce"; restore_dir="${remote_src}.restore-$nonce"; live_backup="${remote_src}.failed-$nonce"
  rm -rf "$txn" "$restore_dir" "$live_backup"; mkdir -m 700 "$txn" "$restore_dir"
  cp -a "$env_file" "$txn/current.env"
  had_current_unit=0; had_current_override=0
  [[ -f "/etc/systemd/system/$unit" ]] && { cp -a "/etc/systemd/system/$unit" "$txn/current.unit"; had_current_unit=1; }
  [[ -f "/etc/systemd/system/$unit.d/override.conf" ]] && { cp -a "/etc/systemd/system/$unit.d/override.conf" "$txn/current.override"; had_current_override=1; }
  source_moved=0; source_installed=0; env_installed=0
  rollback_partial() {
    local rc=$? restore_failed=0
    [[ $# -eq 0 ]] || rc="$1"
    trap - ERR
    if [[ "$source_moved" == 1 ]]; then
      if [[ "$source_installed" == 1 && -d "$remote_src" ]]; then
        mv "$remote_src" "${restore_dir}.broken" || restore_failed=1
      fi
      if [[ -d "$live_backup" ]]; then
        mv "$live_backup" "$remote_src" || restore_failed=1
      else
        restore_failed=1
      fi
    fi
    if [[ "$env_installed" == 1 && -f "$txn/current.env" ]]; then
      install -m 600 "$txn/current.env" "$env_file" || restore_failed=1
    fi
    if [[ "$had_current_unit" == 1 ]]; then
      install -m 644 "$txn/current.unit" "/etc/systemd/system/$unit" || restore_failed=1
    else
      rm -f "/etc/systemd/system/$unit" || restore_failed=1
    fi
    if [[ "$had_current_override" == 1 ]]; then
      mkdir -p "/etc/systemd/system/$unit.d" || restore_failed=1
      install -m 644 "$txn/current.override" "/etc/systemd/system/$unit.d/override.conf" || restore_failed=1
    else
      rm -f "/etc/systemd/system/$unit.d/override.conf" || restore_failed=1
    fi
    if [[ "$restore_failed" == 0 ]]; then
      systemctl daemon-reload || restore_failed=1
    fi
    if [[ "$restore_failed" == 0 ]]; then
      systemctl start "$unit" || restore_failed=1
    fi
    clear_own_marker || true
    if [[ "$restore_failed" == 0 ]]; then
      echo 'FATAL: old activation restore failed before commit; verified pre-recovery activation restored and started' >&2
      exit "$rc"
    else
      echo 'FATAL: rollback of pre-recovery activation also failed; service deliberately remains stopped' >&2
      exit 70
    fi
  }
  trap rollback_partial ERR

  # Freeze the failed/new activation before cloning its preserved runtime-only
  # paths (node_modules/data). The old tracked activation is overlaid in an
  # isolated sibling directory; no live file changes until the directory swap.
  systemctl stop "$unit"
  candidate_start_attempted="$(jq -er '
    if .candidate_start_attempted == true then "true"
    elif (.candidate_start_attempted // false) == false then "false"
    else error("invalid candidate_start_attempted") end
  ' "$bundle/state.json")"
  # Once the candidate may have served, direct timeline is an irreversible UI
  # data floor. If the trusted old source is legacy but the stopped current
  # source is capable, restore/restart current rather than hide statuses that
  # were written without legacy shadow rows.
  old_metadata="$bundle/source/deploy/v5/release-metadata.json"
  old_direct_capability="$(jq -er --arg c "$direct_cap" '(.capabilities // []) as $caps
    | if ($caps | type) != "array" then error("capabilities must be an array")
      elif (($caps | index($c)) != null) then "capable" else "incapable" end' "$old_metadata")"
  if [[ "$candidate_start_attempted" == true && "$old_direct_capability" == incapable ]]; then
    current_metadata="$remote_src/deploy/v5/release-metadata.json"
    current_direct_capability="$(jq -er --arg c "$direct_cap" '(.capabilities // []) as $caps
      | if ($caps | type) != "array" then error("capabilities must be an array")
        elif (($caps | index($c)) != null) then "capable" else "incapable" end' "$current_metadata")"
    if [[ "$current_direct_capability" != incapable ]]; then
      echo "FATAL: refusing irreversible direct turn timeline downgrade during offline recovery" >&2
      rollback_partial 1
    fi
  fi
  cp -al "$remote_src/." "$restore_dir/"
  rsync -a --delete \
    --exclude '.git' --exclude 'node_modules' --exclude 'data' --exclude '*.log' \
    --exclude '.codex' --exclude 'packages/desktop' \
    "$bundle/source/" "$restore_dir/"
  install -m 600 "$bundle/commercial-v5.env" "$txn/old.env"

  mv "$remote_src" "$live_backup"; source_moved=1
  mv "$restore_dir" "$remote_src"; source_installed=1
  mv "$txn/old.env" "$env_file"; env_installed=1
  for saved in "$bundle"/etc/systemd/system/* "$bundle"/etc/systemd/system/*.d/override.conf; do
    [[ -f "$saved" ]] || continue
    dest="/${saved#"$bundle"/}"
    mkdir -p "$(dirname "$dest")"; install -m 644 "$saved" "$dest.tmp"; mv "$dest.tmp" "$dest"
  done
  systemctl daemon-reload
  now="$(date +%s)"; jq -n --argjson at "$now" '{state:"recovered",updated_at:$at}' >"$bundle/state.json.tmp"
  chmod 600 "$bundle/state.json.tmp"; mv "$bundle/state.json.tmp" "$bundle/state.json"
  trap - ERR
fi

# Once the old activation is committed, never stop it again merely because
# start/health is slow. Alerting is re-enabled and manual repair can continue.
start_rc=0; systemctl start "$unit" || start_rc=$?
clear_own_marker
[[ "$start_rc" == 0 ]] || { echo 'FATAL: restored activation could not be started' >&2; exit "$start_rc"; }
for _ in $(seq 1 10); do
  body="$(curl -fsS --max-time 3 "http://127.0.0.1:${port}/healthz" 2>/dev/null)"
  if jq -e '.ok == true and .channel == "v5"' <<<"$body" >/dev/null 2>&1; then
    [[ "$secure" == 1 ]] && rm -rf "$live_backup" "$txn" "${restore_dir}.broken"
    echo '  ✓ old v5 activation healthy'; exit 0
  fi
  sleep 2
done
echo 'FATAL: old service was started but recovery smoke timed out; service intentionally left running for manual repair' >&2
exit 1
REMOTE
}

set_cutover_maintenance() {
  cutover_break_glass && return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] set planned-maintenance marker for nonce=$CUTOVER_NONCE"; return 0; }
  ssh "$KL_HOST" bash -s -- "$CUTOVER_ROOT" "$CUTOVER_NONCE" "$MAINTENANCE_MARKER" "$MAINTENANCE_LOCK" <<'REMOTE'
set -Eeuo pipefail
root="$1"; nonce="$2"; marker="$3"; lock="$4"; manifest="$root/$nonce/manifest.json"
[[ -f "$manifest" && "$(jq -r '.host' "$manifest")" == "$(hostname -f)" ]] || exit 1
mkdir -p -m 700 "$(dirname "$marker")"; touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9
if [[ -f "$marker" ]]; then
  existing_schema="$(jq -r '.schema // empty' "$marker" 2>/dev/null || true)"
  existing_nonce="$(jq -r '.nonce // empty' "$marker" 2>/dev/null || true)"
  [[ "$existing_schema" == 1 && "$existing_nonce" == "$nonce" ]] \
    || { echo 'FATAL: another planned-maintenance marker exists' >&2; exit 1; }
fi
deadline="$(jq -r '.expires_at' "$manifest")"; mkdir -p -m 700 "$(dirname "$marker")"
jq -n --arg host "$(hostname -f)" --arg nonce "$nonce" --argjson deadline "$deadline" \
  '{schema:1,host:$host,nonce:$nonce,deadline:$deadline}' >"$marker.tmp"
chmod 600 "$marker.tmp"; mv "$marker.tmp" "$marker"
REMOTE
}

clear_cutover_maintenance() {
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] clear planned-maintenance marker"; return 0; }
  ssh "$KL_HOST" bash -s -- "$MAINTENANCE_MARKER" "$MAINTENANCE_LOCK" "$CUTOVER_NONCE" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; lock="$2"; nonce="$3"
mkdir -p -m 700 "$(dirname "$marker")"; touch "$lock"; chmod 600 "$lock"
exec 9>"$lock"; flock -x 9
if [[ -f "$marker" ]] && jq -e --arg nonce "$nonce" \
    '.schema == 1 and .nonce == $nonce' "$marker" >/dev/null 2>&1; then
  rm -f "$marker"
fi
REMOTE
}

install_cutover_target_image_env() {
  cutover_break_glass && return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] atomically install manifest target image into $V5_ENV"; return 0; }
  ssh "$KL_HOST" bash -s -- "$CUTOVER_ROOT" "$CUTOVER_LOCK" "$CUTOVER_NONCE" "$V5_ENV" <<'REMOTE'
set -Eeuo pipefail
root="$1"; lock="$2"; nonce="$3"; env_file="$4"; bundle="$root/$nonce"
exec 9>"$lock"; flock -x 9
[[ "$(jq -r '.state' "$bundle/state.json")" == activating ]] || { echo 'FATAL: target env install requires activating state' >&2; exit 1; }
target_image="$(jq -r '.target_image' "$bundle/manifest.json")"
target_id="$(jq -r '.target_image_id' "$bundle/manifest.json")"
[[ "$(docker image inspect --format '{{.Id}}' "$target_image")" == "$target_id" ]] || { echo 'FATAL: target image identity drift before env install' >&2; exit 1; }
[[ "$(grep -c '^OC_RUNTIME_IMAGE=' "$env_file")" == 1 ]] || { echo 'FATAL: env must contain exactly one OC_RUNTIME_IMAGE' >&2; exit 1; }
awk -v image="$target_image" '/^OC_RUNTIME_IMAGE=/{print "OC_RUNTIME_IMAGE=" image; next} {print}' "$env_file" >"$env_file.tmp"
chmod --reference="$env_file" "$env_file.tmp"; chown --reference="$env_file" "$env_file.tmp"
mv "$env_file.tmp" "$env_file"
[[ "$(grep '^OC_RUNTIME_IMAGE=' "$env_file" | cut -d= -f2-)" == "$target_image" ]] || { echo 'FATAL: target image env verification failed' >&2; exit 1; }
[[ "$(docker image inspect --format '{{.Id}}' "$target_image")" == "$target_id" ]] || { echo 'FATAL: target image drift after env install' >&2; exit 1; }
REMOTE
}

mark_cutover_candidate_start_attempted() {
  cutover_break_glass && return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] persist candidate_start_attempted before staged start"; return 0; }
  ssh "$KL_HOST" bash -s -- "$CUTOVER_ROOT" "$CUTOVER_LOCK" "$CUTOVER_NONCE" <<'REMOTE'
set -Eeuo pipefail
root="$1"; lock="$2"; nonce="$3"; bundle="$root/$nonce"; state_file="$bundle/state.json"
exec 9>"$lock"; flock -x 9
[[ "$(jq -r '.state' "$state_file")" == activating ]] \
  || { echo 'FATAL: candidate start marker requires activating state' >&2; exit 1; }
now="$(date +%s)"
jq --argjson at "$now" \
  '.candidate_start_attempted=true | .candidate_start_attempted_at=$at | .updated_at=$at' \
  "$state_file" >"$state_file.tmp"
chmod 600 "$state_file.tmp"; sync -f "$state_file.tmp" || sync
mv "$state_file.tmp" "$state_file"; sync -f "$bundle" || sync
REMOTE
}

cutover_transition() {
  local expected="$1" next="$2"
  cutover_require_args || return 1
  cutover_break_glass && return 0
  local target_commit
  target_commit="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] cutover $expected → $next (nonce=$CUTOVER_NONCE)"; return 0; fi
  ssh "$KL_HOST" bash -s -- "$CUTOVER_ROOT" "$CUTOVER_LOCK" "$CUTOVER_NONCE" "$target_commit" "$expected" "$next" "$V5_ENV" <<'REMOTE'
set -Eeuo pipefail
root="$1"; lock="$2"; nonce="$3"; target_commit="$4"; expected="$5"; next="$6"; env_file="$7"
exec 9>"$lock"; flock -x 9
bundle="$root/$nonce"; manifest="$bundle/manifest.json"; state_file="$bundle/state.json"
[[ -d "$bundle" && -f "$manifest" && -f "$state_file" ]] || { echo 'FATAL: cutover manifest missing' >&2; exit 1; }
[[ "$(stat -c '%U:%G' "$bundle")" == 'root:root' && "$(stat -c '%a' "$bundle")" == 700 ]] || { echo 'FATAL: insecure cutover directory' >&2; exit 1; }
[[ "$(stat -c '%U:%G' "$manifest")" == 'root:root' && "$(stat -c '%a' "$manifest")" == 600 ]] || { echo 'FATAL: insecure manifest' >&2; exit 1; }
[[ "$(jq -r '.host' "$manifest")" == "$(hostname -f)" ]] || { echo 'FATAL: host binding mismatch' >&2; exit 1; }
[[ "$(jq -r '.nonce' "$manifest")" == "$nonce" ]] || { echo 'FATAL: nonce binding mismatch' >&2; exit 1; }
[[ "$(jq -r '.target_commit' "$manifest")" == "$target_commit" ]] || { echo 'FATAL: target commit mismatch' >&2; exit 1; }
[[ "$(jq -r '.database_compatibility' "$manifest")" == 'backward-compatible' ]] || { echo 'FATAL: DB compatibility is not safe' >&2; exit 1; }
(( $(date +%s) <= $(jq -r '.expires_at' "$manifest") )) || { echo 'FATAL: cutover manifest expired' >&2; exit 1; }
image="$(jq -r '.target_image' "$manifest")"; expected_id="$(jq -r '.target_image_id' "$manifest")"
[[ "$(docker image inspect --format '{{.Id}}' "$image")" == "$expected_id" ]] || { echo 'FATAL: target image tag drift' >&2; exit 1; }
dburl="$(grep '^DATABASE_URL=' "$env_file" | tail -n 1 | cut -d= -f2-)"
applied_set="$(psql "$dburl" -X -v ON_ERROR_STOP=1 -tAc "SELECT COALESCE(string_agg(version,',' ORDER BY version),'') FROM schema_migrations")"
applied_hash="$(printf '%s' "$applied_set" | sha256sum | awk '{print $1}')"
[[ "$applied_hash" == "$(jq -r '.applied_migrations_hash' "$manifest")" ]] || { echo 'FATAL: applied migration set changed after prepare' >&2; exit 1; }
[[ "$(jq -r '.state' "$state_file")" == "$expected" ]] || { echo 'FATAL: invalid/replayed cutover state' >&2; exit 1; }
now="$(date +%s)"
jq --arg state "$next" --argjson at "$now" '.state=$state | .updated_at=$at' \
  "$state_file" >"$state_file.tmp"
chmod 600 "$state_file.tmp"; sync -f "$state_file.tmp" || sync; mv "$state_file.tmp" "$state_file"; sync -f "$bundle" || sync
REMOTE
}

begin_cutover_step() {
  local expected="$1" next="$2"
  if [[ -n "${BUILT_RELEASE:-}" ]]; then
    assert_commercial_flavor_on_target "$BUILT_RELEASE" || return 1
  fi
  if cutover_transition "$expected" "$next"; then
    if [[ "$next" == recycling ]] && ! set_cutover_maintenance; then
      recover_cutover "failed to create planned-maintenance marker"
      return 1
    fi
    return 0
  fi
  local state
  state="$(ssh "$KL_HOST" "systemctl is-active '$V5_UNIT' 2>/dev/null || true")"
  [[ "$state" == active ]] || recover_cutover "hard gate rejected ${expected}->${next}"
  return 1
}

# 部署顺序守卫(Codex 铁律):引用 runtime_channel 的 P1a 代码上线前,共享库必须先 apply 0088
# 加列(v5 AUTO_MIGRATE=0,须 v3 控制面/人工先迁)。否则 channel-aware 查询会报 "column
# runtime_channel does not exist"。本守卫【只读】校验列存在,缺失即拒部署 + 提示,绝不自行迁移。
assert_runtime_channel_column() {
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] 跳过 runtime_channel 列前置校验"; return 0; fi
  local has
  has="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null; psql \"\$DATABASE_URL\" -tAc \"SELECT 1 FROM information_schema.columns WHERE table_name='agent_containers' AND column_name='runtime_channel' LIMIT 1\"" 2>/dev/null | tr -d '[:space:]')"
  if [[ "$has" != "1" ]]; then
    echo "✗ 部署中止:共享库 agent_containers 缺 runtime_channel 列(迁移 0088 未应用)。" >&2
    echo "  P1a channel-aware 代码依赖该列;请先在受控窗口应用 0088(加列,additive 安全),再重试部署。" >&2
    echo "  (v5 AUTO_MIGRATE=0 不会自动迁移;DR=0,迁移前先备份。)" >&2
    exit 1
  fi
  echo "  ✓ runtime_channel 列已存在(0088 已应用),部署顺序前置满足。"
}

assert_gpt56_migration_ready() {
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 断言 migration 0123 + GPT-5.6 三型号已就绪、GPT-5.5 已退役"
    return 0
  fi
  local ready
  ready="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null; psql \"\$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -tAc \"SELECT (EXISTS (SELECT 1 FROM schema_migrations WHERE version='0123_gpt56_models') AND (SELECT count(*) FROM model_pricing WHERE model_id IN ('gpt-5.6-sol','gpt-5.6-terra','gpt-5.6-luna') AND enabled IS TRUE) = 3 AND EXISTS (SELECT 1 FROM model_pricing WHERE model_id='gpt-5.5' AND enabled IS FALSE AND visibility='hidden') AND NOT EXISTS (SELECT 1 FROM account_group_models WHERE model_id='gpt-5.5') AND NOT EXISTS (SELECT 1 FROM user_preferences WHERE prefs->>'default_model'='gpt-5.5'))::text\"" 2>/dev/null)" || {
    echo "✗ 无法验证 0123 GPT-5.6 数据迁移状态" >&2
    exit 1
  }
  ready="${ready//[[:space:]]/}"
  [[ "$ready" == "true" ]] || {
    echo "✗ 0123 GPT-5.6 数据迁移未完整就绪；保持 $V5_UNIT 停机" >&2
    exit 1
  }
  echo "  ✓ migration 0123 + GPT-5.6 数据切换已就绪"

  # 仅 target checkout 自带 0124 时，离线 activate 才要求该 migration。普通
  # deploy/smoke/dist/rollback 不调用本函数，因此旧 release 回滚不会被新迁移误杀。
  if [[ -f "$REPO_ROOT/packages/commercial/src/db/migrations/0124_gpt56_xhigh_defaults.sql" ]]; then
    local defaults_ready
    defaults_ready="$(ssh "$KL_HOST" "set -a; . '$V5_ENV' 2>/dev/null; psql \"\$DATABASE_URL\" -X -v ON_ERROR_STOP=1 -tAc \"SELECT (EXISTS (SELECT 1 FROM schema_migrations WHERE version='0124_gpt56_xhigh_defaults') AND (SELECT count(*) FROM model_pricing WHERE model_id IN ('gpt-5.6-sol','gpt-5.6-terra') AND default_effort='xhigh') = 2)::text\"" 2>/dev/null)" || {
      echo "✗ 无法验证 target release 的 0124 默认深度迁移" >&2; return 1;
    }
    defaults_ready="${defaults_ready//[[:space:]]/}"
    [[ "$defaults_ready" == true ]] || {
      echo "✗ target release 包含 0124，但数据库尚未在线完成 Sol/Terra=xhigh；拒绝激活" >&2
      return 1
    }
    echo "  ✓ target release 所需 0124 已在线应用"
  fi
}

RSYNC_EXCLUDES=(--exclude '.git' --exclude 'node_modules' --exclude 'data'
  --exclude '*.log' --exclude 'dist' --exclude '.codex' --exclude 'packages/desktop'
  --exclude 'VERSION.json')

# 写 VERSION.json(gateway /version 读 cwd/VERSION.json)—— 灰度归属:channel + commit + builtAt。
write_version() {
  local target="${1:-$REMOTE_SRC}"   # 蓝绿:可写入 release 目录;默认 $REMOTE_SRC(向后兼容)
  local commit builtAt tag
  # P0#2(Codex):commit 由调用方**显式钉死**(蓝绿传 build_release 捕获的 sha),不再重读 HEAD
  # —— 否则并发会话移动 HEAD 时 VERSION 与 archive 源码会不同 sha。缺省才回退读 HEAD。
  commit="${2:-$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo unknown)}"
  builtAt="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tag="v5-$commit"
  local json="{\"tag\":\"$tag\",\"commit\":\"$commit\",\"channel\":\"v5\",\"builtAt\":\"$builtAt\"}"
  if [[ "$DRY" == 1 ]]; then echo "  [dry-run] write VERSION.json → $target: $json"; return; fi
  # 原子写(temp + mv):裸 `cat > VERSION.json` 传输期可能短暂为空/半写,master /version 读到空。
  ssh "$KL_HOST" "cat > '$target/VERSION.json.tmp' && mv -f '$target/VERSION.json.tmp' '$target/VERSION.json'" <<<"$json"
  echo "  ✓ VERSION.json ($target): $json"
}

# ═══════════════════════ 蓝绿部署(release 目录 + 原子 symlink)═══════════════════════
# 根治并发部署崩溃循环 + 部署树 HEAD 被并发会话移走(2026-07-11 事故)。原理:
#   - REMOTE_SRC=/opt/openclaude/openclaude-v5 是 **symlink** → RELEASES_ROOT/rel-<sha>-<ts>
#   - 部署 = 从**锁定 sha** 的 `git archive`(不读共用工作树活状态)建**不可变** release 目录
#     (硬链 node_modules,package-lock 变才 npm ci;dist 构建进 reldir 或硬链继承)→ **原子
#     symlink 翻转**(mv -T)→ restart。master 永远只从完整不可变 release 启动 → 无半同步树、
#     无崩溃循环;VERSION/源码/dist 永远同 sha 自洽;并发部署=串行原子翻转,各发布 canonical 超集。
#   - sessions.db 早已外置 /root/.openclaude-v5/,data/ 空 → 无"运行中 master 数据在树内"问题。
RELEASES_ROOT="/opt/openclaude/openclaude-v5-releases"
DEPLOY_RECOVERY_MARKER="$RELEASES_ROOT/.manual-recovery-required"
MUTATION_LANE_INFLIGHT_MARKER="${OC_V5_MUTATION_LANE_MARKER:-$RELEASES_ROOT/.mutation-lane-inflight}"
RELEASES_KEEP="${RELEASES_KEEP:-6}"

arm_mutation_lane_inflight() { # parent-only; called while lease is live
  [[ "$DRY" == 1 || "$MUTATION_LEASE_BYPASSED" == 1 ]] && return 0
  local nonce source_commit result
  nonce="$(openssl rand -hex 16)"
  source_commit="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  [[ "$nonce" =~ ^[0-9a-f]{32}$ && "$source_commit" =~ ^[0-9a-f]{40}$ ]] || {
    echo "✗ 无法生成 mutation lane in-flight 身份" >&2
    return 1
  }
  if ! result="$(ssh "$KL_HOST" bash -s -- "$MUTATION_LANE_INFLIGHT_MARKER" \
      "$nonce" "$MODE" "$source_commit" "$$" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; nonce="$2"; mode="$3"; source_commit="$4"; outer_pid="$5"
[[ "$nonce" =~ ^[0-9a-f]{32}$ && "$source_commit" =~ ^[0-9a-f]{40}$ && "$outer_pid" =~ ^[1-9][0-9]*$ ]] || exit 2
dir="$(dirname "$marker")"
mkdir -p -m 700 "$dir"
tmp="${marker}.tmp.$$"
umask 077
jq -n --arg nonce "$nonce" --arg mode "$mode" --arg source_commit "$source_commit" \
  --argjson outer_pid "$outer_pid" --argjson started_at "$(date +%s)" \
  '{schema:1,nonce:$nonce,mode:$mode,source_commit:$source_commit,outer_pid:$outer_pid,started_at:$started_at}' >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
if ! ln "$tmp" "$marker" 2>/dev/null; then rm -f "$tmp"; echo EXISTS; exit 20; fi
sync -f "$dir" || sync
jq -e --arg nonce "$nonce" --arg mode "$mode" --arg source_commit "$source_commit" \
  '.schema == 1 and .nonce == $nonce and .mode == $mode and .source_commit == $source_commit' \
  "$marker" >/dev/null
rm -f "$tmp"
sync -f "$dir" || sync
echo "ARMED:$nonce"
REMOTE
  )"; then
    echo "✗ mutation lane in-flight marker 已存在或无法原子预置:$KL_HOST:$MUTATION_LANE_INFLIGHT_MARKER" >&2
    return 1
  fi
  [[ "$result" == "ARMED:$nonce" ]] || { echo "✗ mutation lane marker 返回异常:$result" >&2; return 1; }
  MUTATION_LANE_INFLIGHT_NONCE="$nonce"
  MUTATION_LANE_INFLIGHT_ACTIVE=1
  echo "  ✓ mutation lane in-flight 已预置(mode=$MODE nonce=$nonce)"
}

clear_mutation_lane_inflight_exact() { # child-only; last mutation before controlled exit
  [[ "$MUTATION_LANE_INFLIGHT_ACTIVE" == 1 && -n "$MUTATION_LANE_INFLIGHT_NONCE" ]] || return 0
  [[ "$DRY" == 1 || "$MUTATION_LEASE_BYPASSED" == 1 ]] && return 0
  local result
  if ! result="$(ssh "$KL_HOST" bash -s -- "$MUTATION_LANE_INFLIGHT_MARKER" \
      "$MUTATION_LANE_INFLIGHT_NONCE" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; nonce="$2"; dir="$(dirname "$marker")"
if [[ -f "$marker" ]] && jq -e --arg nonce "$nonce" '.schema == 1 and .nonce == $nonce' "$marker" >/dev/null 2>&1; then
  rm -f "$marker"
  sync -f "$dir" || sync
  [[ ! -e "$marker" ]]
  echo CLEARED
else
  echo PRESERVED
fi
REMOTE
  )"; then
    echo "✗ mutation lane in-flight marker exact clear 失败；保留供人工恢复" >&2
    return 1
  fi
  [[ "$result" == CLEARED ]] || { echo "✗ mutation lane marker nonce 已变化/不存在；拒绝宣告收尾:$result" >&2; return 1; }
  MUTATION_LANE_INFLIGHT_ACTIVE=0
  MUTATION_LANE_INFLIGHT_NONCE=""
}

mutation_lane_inflight_absent() { # read-only parent verification
  [[ "$DRY" == 1 || "$MUTATION_LEASE_BYPASSED" == 1 ]] && return 0
  ssh "$KL_HOST" "test ! -e '$MUTATION_LANE_INFLIGHT_MARKER'"
}

# C4:官方 inflight marker 回收。只清 .mutation-lane-inflight,不碰 .manual-recovery-required。
# 全部证据满足才清;任一缺失 fail-closed 并打印缺哪条。
reclaim_mutation_lane_inflight() {
  local min_age="${OC_V5_INFLIGHT_RECLAIM_MIN_AGE_SECONDS:-1800}"
  local missing="" phase candidate_slot candidate_release
  local lease_free=0 manual_absent=0 units_idle=0 nonce_idle=0 age_ok=0
  local marker_json nonce outer_pid started_at age now
  echo "══ mutation lane in-flight marker 官方回收(reclaim)══"
  [[ "$min_age" =~ ^[1-9][0-9]*$ ]] || min_age=1800
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] 核验 deploy_state.phase=stable+candidate 空 / lease 无 holder / 无 openclaude-v5-deploy-*.service / nonce 无活进程 / 年龄≥${min_age}s 后才 rm marker"
    return 0
  fi
  if ! ds_load; then
    echo "✗ reclaim-inflight:无法读取 deploy_state(fail-closed,未清 marker)" >&2
    return 1
  fi
  phase="$DS_phase"
  candidate_slot="${DS_candidate_slot:-}"
  candidate_release="${DS_candidate_release:-}"
  if [[ "$phase" == stable && -z "$candidate_slot" && -z "$candidate_release" ]]; then
    echo "  ✓ deploy_state phase=stable 且 candidate 为空"
  else
    missing+=" deploy_state(phase=${phase:-?} candidate_slot=${candidate_slot:-<none>} candidate_release=${candidate_release:-<none>})"
    echo "  ✗ deploy_state 未收敛:phase=$phase candidate_slot=${candidate_slot:-<none>} candidate_release=${candidate_release:-<none>}" >&2
  fi

  local lease_probe
  lease_probe="$(ssh "$KL_HOST" bash -s -- "$PRODUCTION_MUTATION_LOCK" "$PRODUCTION_MUTATION_LEASE_META" <<'REMOTE'
set -e
lock="$1"; meta="$2"; manual="${lock}.manual-holder"
if [ -f "$manual" ]; then echo MANUAL; exit 0; fi
exec 8>"$lock" 2>/dev/null || { echo LOCKOPEN; exit 0; }
if flock -n 8 2>/dev/null; then
  flock -u 8 2>/dev/null || true
  exec 8>&- 2>/dev/null || true
  echo FREE
  exit 0
fi
exec 8>&- 2>/dev/null || true
echo HELD
REMOTE
  )" || lease_probe="SSHFAIL"
  case "$lease_probe" in
    FREE) lease_free=1; manual_absent=1; echo "  ✓ mutation lease 无 holder 且无 manual-holder" ;;
    MANUAL) missing+=" manual-holder"; echo "  ✗ 存在 ${PRODUCTION_MUTATION_LOCK}.manual-holder" >&2 ;;
    HELD) missing+=" lease-held"; echo "  ✗ production-mutation lease 仍被持有" >&2 ;;
    *) missing+=" lease-probe"; echo "  ✗ lease 探测失败:$lease_probe" >&2 ;;
  esac

  if systemctl list-units --type=service --state=activating,active,reloading,deactivating \
      --no-legend --plain 'openclaude-v5-deploy-*.service' 2>/dev/null | grep -q '[^[:space:]]'; then
    missing+=" deploy-unit-running"
    echo "  ✗ 仍有 openclaude-v5-deploy-*.service 在跑" >&2
  else
    units_idle=1
    echo "  ✓ 无 openclaude-v5-deploy-*.service 在跑"
  fi

  if ! marker_json="$(ssh "$KL_HOST" "test -f '$MUTATION_LANE_INFLIGHT_MARKER' && cat '$MUTATION_LANE_INFLIGHT_MARKER'")"; then
    echo "✗ reclaim-inflight:marker 不存在或不可读:$MUTATION_LANE_INFLIGHT_MARKER" >&2
    return 1
  fi
  nonce="$(jq -r '.nonce // empty' <<<"$marker_json")"
  outer_pid="$(jq -r '.outer_pid // empty' <<<"$marker_json")"
  started_at="$(jq -r '.started_at // empty' <<<"$marker_json")"
  [[ "$nonce" =~ ^[0-9a-f]{32}$ && "$outer_pid" =~ ^[1-9][0-9]*$ && "$started_at" =~ ^[1-9][0-9]*$ ]] || {
    echo "✗ reclaim-inflight:marker 字段不可解析(nonce/outer_pid/started_at)" >&2
    return 1
  }
  if kill -0 "$outer_pid" 2>/dev/null; then
    missing+=" outer_pid-live"
    echo "  ✗ marker outer_pid=$outer_pid 仍存活" >&2
  elif grep -Rqs -- "$nonce" /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null; then
    missing+=" nonce-live"
    echo "  ✗ marker nonce 仍出现在存活进程 environ/cmdline" >&2
  else
    nonce_idle=1
    echo "  ✓ marker nonce/outer_pid 不属于任何存活进程(outer_pid=$outer_pid)"
  fi
  now="$(date +%s)"
  age=$(( now - started_at ))
  if (( age >= min_age )); then
    age_ok=1
    echo "  ✓ marker 年龄 ${age}s ≥ 阈值 ${min_age}s"
  else
    missing+=" age<${min_age}s"
    echo "  ✗ marker 年龄 ${age}s < 阈值 ${min_age}s(OC_V5_INFLIGHT_RECLAIM_MIN_AGE_SECONDS)" >&2
  fi

  if [[ -n "$missing" ]]; then
    echo "✗ reclaim-inflight 拒绝:缺证据$missing;未清 marker,也未碰 .manual-recovery-required" >&2
    return 4
  fi
  [[ "$lease_free" == 1 && "$manual_absent" == 1 && "$units_idle" == 1 && "$nonce_idle" == 1 && "$age_ok" == 1 ]] || {
    echo "✗ reclaim-inflight 内部证据位不一致;未清 marker" >&2
    return 1
  }
  local result
  result="$(ssh "$KL_HOST" bash -s -- "$MUTATION_LANE_INFLIGHT_MARKER" "$nonce" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; nonce="$2"; dir="$(dirname "$marker")"
if [[ ! -e "$marker" ]]; then echo ALREADY; exit 0; fi
if jq -e --arg nonce "$nonce" '.schema == 1 and .nonce == $nonce' "$marker" >/dev/null 2>&1; then
  rm -f "$marker"
  sync -f "$dir" || sync
  [[ ! -e "$marker" ]]
  echo CLEARED
else
  echo PRESERVED
fi
REMOTE
  )" || { echo "✗ reclaim-inflight:远端清除失败" >&2; return 1; }
  case "$result" in
    CLEARED|ALREADY)
      echo "  ✓ 已清除 $MUTATION_LANE_INFLIGHT_MARKER(未碰 .manual-recovery-required)"
      return 0
      ;;
    *)
      echo "✗ reclaim-inflight:nonce 已变化/清除未确认:$result" >&2
      return 1
      ;;
  esac
}

# 状态提交回执无法裁决时，绝不能继续猜测并翻另一生效面。落一个远端持久标记，后续所有
# 写 lane 起手即拒；人工核对 deploy_state / A/B symlink / unit / tuple history 后才能移除。
mark_deploy_recovery_required() {  # $1=reason
  local reason="$1" encoded
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] mark manual recovery required:$reason"; return 0; }
  encoded="$(printf '%s' "$reason" | base64 -w0)"
  if ! ssh "$KL_HOST" bash -s -- "$DEPLOY_RECOVERY_MARKER" "$encoded" <<'REMOTE'
set -Eeuo pipefail
marker="$1"; encoded="$2"; dir="$(dirname "$marker")"; tmp="${marker}.tmp.$$"
umask 077
mkdir -p -m 700 "$dir"
printf '%s' "$encoded" | base64 -d >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
mv -f "$tmp" "$marker"
sync -f "$dir" || sync
[[ "$(base64 -w0 <"$marker")" == "$encoded" ]]
REMOTE
  then
    echo "FATAL:人工恢复标记写入/回读失败:$DEPLOY_RECOVERY_MARKER；保留 mutation in-flight 证据并 crash-stop" >&2
    exit 86
  fi
  echo "FATAL:部署进入人工恢复态:$reason" >&2
  echo "  标记:$KL_HOST:$DEPLOY_RECOVERY_MARKER（核对并修复 state/runtime 后人工移除）" >&2
  return 0
}

assert_no_deploy_recovery_marker() {
  [[ "$DRY" == 1 ]] && return 0
  local policy_rollback=0
  if [[ "$MODE" == rollback ]] && commercial_policy_enabled; then
    commercial_policy_rollback_preflight || return $?
    policy_rollback=1
  fi
  if [[ "$MODE" != recover && "$policy_rollback" != 1 ]] && ! ssh "$KL_HOST" "test ! -e '$CP_ROOT/active.json' && test ! -L '$CP_ROOT/active.json'"; then
    echo '✗ unresolved commercial release policy context; exact-context recover required' >&2
    return 79
  fi
  if [[ "$MODE" == recover ]] && ! commercial_policy_enabled && ! ssh "$KL_HOST" "test ! -e '$CP_ROOT/active.json' && test ! -L '$CP_ROOT/active.json'"; then
    echo '✗ typed context requires --recover --failure-policy=user-impact-only' >&2
    return 79
  fi
  if [[ "$MODE" != "recover" && "$policy_rollback" != 1 ]] && ! ssh "$KL_HOST" "test ! -e '$DEPLOY_RECOVERY_MARKER'"; then
    echo "✗ 检测到未收敛的人工恢复标记:$KL_HOST:$DEPLOY_RECOVERY_MARKER" >&2
    ssh "$KL_HOST" "sed -n '1,20p' '$DEPLOY_RECOVERY_MARKER'" 2>/dev/null | sed 's/^/  /' >&2 || true
    echo "  禁止任何新写 lane；先核对 deploy_state、A/B symlink/unit 与 runtime tuple，再走官方 --recover 收敛并清除。" >&2
    return 1
  fi
  if ! ssh "$KL_HOST" "test ! -e '$MUTATION_LANE_INFLIGHT_MARKER'"; then
    echo "✗ 检测到未收敛的 mutation lane in-flight 标记:$KL_HOST:$MUTATION_LANE_INFLIGHT_MARKER" >&2
    ssh "$KL_HOST" "cat '$MUTATION_LANE_INFLIGHT_MARKER'" 2>/dev/null | sed 's/^/  /' >&2 || true
    echo "  上次 lane 可能因 lease/parent 丢失被 crash-stop；禁止自动补偿或新写。先核对 deploy_state、symlink/unit/runtime 后人工移除。" >&2
    return 1
  fi
}


clear_deploy_recovery_marker_after_stable_recover() {
  [[ "$MODE" == "recover" ]] || return 2
  require_mutation_lease_for_compensation "stable-recover-marker-clear" || return 86
  ssh "$KL_HOST" "set -e
    marker='$DEPLOY_RECOVERY_MARKER'
    if [ -e \"\$marker\" ]; then
      rm -f -- \"\$marker\"
      python3 -c 'import os; d=os.open(\"$RELEASES_ROOT\",os.O_RDONLY); os.fsync(d); os.close(d)'
    fi
    test ! -e \"\$marker\"
  "
}

# ═══════════════ durable gate waiver:门禁豁免 = 一次性可记账债务 ═══════════════
# 2026-07-26 出口矩阵审计的架构主线。此前 V5_SMOKE_TURN=0 / V5_SMOKE_E2E=0 /
# OC_FINALIZE_SKIP_EGRESS_GATE / OC_CAPMATRIX_COMPAT / V5_CANARY_REQUIRE_COST=0 这五个
# 豁免都是「一条 env + 一句 echo」就把门整个关掉:不落任何持久证据、monitor 看不见、
# 下一次发布照跑不误 —— 豁免强度比门本身还高,方向是反的。
#
# 仓内已有正确形态:emergency lane 跳过回归矩阵会写 emergency_containment_debts,并由
# assert_emergency_debt_gate 阻断后续所有普通生产写 lane。本机制与之同构,只是载体用
# 远端持久 marker(与 DEPLOY_RECOVERY_MARKER 同一 idiom:root-only 目录 + base64 回读校验),
# 不引入新表/新迁移:
#   ① 用掉豁免 → record_gate_waiver 在 kl-mirror 写持久 marker(写不成功 = 不给豁免);
#   ② monitor 的 check_gate_waivers 看得见并告警;
#   ③ assert_no_open_gate_waivers 阻断下一次普通生产写 lane —— 只放行"能真跑该门把债
#      还上"的 lane,且那条 lane 不许再次带同一豁免 env(禁止连环跳);
#   ④ 门真跑并通过 → clear_gate_waiver 自动销账。
# 【红线】恢复 lane(abort/rollback/recover/reclaim/smoke/hide-luna/emergency containment)
# 永不被本机制阻断 —— 回退路径永远优先于任何新门。
GATE_WAIVER_DIR="$RELEASES_ROOT/.gate-waivers"
GATE_WAIVER_KEYS="smoke-turn e2e-journey finalize-egress-gate capmatrix-compat canary-turn-cost ci-verification grok-live-validation"

# 每个 key 的「还债 lane」= 会真跑该门的 mode。不在此列的普通写 lane 一律被阻断。
gate_waiver_repay_modes() { # <key>
  case "$1" in
    smoke-turn)           echo "deploy dist canary promote finalize" ;;
    grok-live-validation) echo "deploy dist canary finalize" ;;
    e2e-journey)          echo "deploy dist canary finalize" ;;
    canary-turn-cost)     echo "deploy dist canary promote finalize" ;;
    finalize-egress-gate) echo "canary promote finalize" ;;
    capmatrix-compat)     echo "canary" ;;
    ci-verification)      echo "deploy dist canary" ;;
    *) return 1 ;;
  esac
}

# 本次调用是否仍带着该豁免(带着 = 禁止用它来还债)。
gate_waiver_env_active() { # <key>
  case "$1" in
    smoke-turn)           [[ "${V5_SMOKE_TURN:-1}" != 1 ]] ;;
    grok-live-validation) [[ "$VALIDATION_PROFILE" == skip-grok ]] ;;
    e2e-journey)          [[ "${V5_SMOKE_E2E:-1}" != 1 ]] ;;
    canary-turn-cost)     [[ "${V5_CANARY_REQUIRE_COST:-1}" == 0 ]] ;;
    finalize-egress-gate) [[ "${OC_FINALIZE_SKIP_EGRESS_GATE:-0}" == 1 ]] ;;
    capmatrix-compat)     [[ -n "${OC_CAPMATRIX_COMPAT:-}" ]] ;;
    # ci-verification 有意**不**参与「禁止连环跳过」:CI 证据取不到的常见原因是 gh 未装/
    # 未认证/网络不通,那是环境故障而非操作者偷懒。若把它也纳入连环跳禁令,一次 gh 故障就会
    # 让「必须带 --allow-unverified-ci 才能发」与「带了就被闸挡住」互锁,连热修都发不出去。
    # 债务照样落库、照样在 monitor 常驻、照样阻断不跑该门的 lane,只是不制造死锁。
    ci-verification)      return 1 ;;
    *) return 1 ;;
  esac
}

# 登记豁免债务。写入/回读失败 = fail-closed 返回非零 → 调用方把门当成"没被豁免"处理并失败,
# 绝不出现"豁免生效但没人记账"的静默洞。
record_gate_waiver() { # <key> <reason>
  local key="$1" reason="$2" payload encoded write_status=""
  gate_waiver_repay_modes "$key" >/dev/null || {
    echo "✗ 未注册的门禁豁免 key=$key(必须先登记进 GATE_WAIVER_KEYS + gate_waiver_repay_modes)" >&2
    return 1
  }
  if [[ "$DRY" == 1 ]]; then
    echo "  [dry-run] record durable gate waiver key=$key reason=$reason"
    return 0
  fi
  payload="$(printf 'key=%s\nmode=%s\nreason=%s\nrecorded_at=%s\nhost=%s\ndeploy_id=%s\ncommit=%s\nrepay_modes=%s\n' \
    "$key" "$MODE" "$reason" "$(date -Is)" "$(hostname -f 2>/dev/null || hostname)" \
    "${MUTATION_DEPLOY_ID:-<none>}" "$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo '<unknown>')" \
    "$(gate_waiver_repay_modes "$key")")"
  encoded="$(printf '%s' "$payload" | base64 -w0)"
  track_candidate_gate_waiver "$key"
  if ! write_status="$(ssh "$KL_HOST" bash -s -- "$GATE_WAIVER_DIR" "$key" "$encoded" <<'REMOTE'
set -Eeuo pipefail
dir="$1"; key="$2"; encoded="$3"; marker="$dir/$key"; tmp="$marker.tmp.$$"
umask 077
mkdir -p -m 700 "$dir"
if [[ -e "$marker" ]]; then
  printf 'PREEXISTING\n'
  exit 0
fi
printf '%s' "$encoded" | base64 -d >"$tmp"
chmod 600 "$tmp"
sync -f "$tmp" || sync
mv -f "$tmp" "$marker"
sync -f "$dir" || sync
[[ "$(base64 -w0 <"$marker")" == "$encoded" ]]
printf 'NEW\n'
REMOTE
  )"; then
    echo "✗ 门禁豁免债务写入/回读失败:$KL_HOST:$GATE_WAIVER_DIR/$key —— 豁免不成立,门保持强制。" >&2
    return 1
  fi
  track_newly_written_gate_waiver "$key" "$write_status"
  echo "  ⚠ 门禁豁免已登记为 durable debt:key=$key($reason)" >&2
  echo "    marker=$KL_HOST:$GATE_WAIVER_DIR/$key;下一次普通发布必须真跑该门才能销账。" >&2
  return 0
}

# 门真跑并通过后销账。清理失败只告警:残留 marker 只会**多**阻断普通 lane(永不影响回退),
# 属安全方向,不因此判部署失败。
clear_gate_waiver() { # <key>
  local key="$1"
  [[ "$DRY" == 1 ]] && return 0
  ssh -n "$KL_HOST" "test -e '$GATE_WAIVER_DIR/$key'" 2>/dev/null || return 0
  if ssh -n "$KL_HOST" "rm -f '$GATE_WAIVER_DIR/$key'"; then
    echo "  ✓ 门禁豁免债务已销账(门真跑通过):key=$key"
  else
    echo "⚠ 门禁豁免债务销账失败(marker 残留,只会多阻断普通 lane):$GATE_WAIVER_DIR/$key" >&2
  fi
  return 0
}

# 单点闸:与 assert_emergency_debt_gate 同一位置挂载(lease 取得之后)。
assert_no_open_gate_waivers() {
  [[ "$DRY" == 1 ]] && return 0
  local open_keys key modes blocked=0
  if ! open_keys="$(ssh -n "$KL_HOST" "ls -1 '$GATE_WAIVER_DIR' 2>/dev/null || true")"; then
    echo "✗ 无法读取门禁豁免债务目录 $KL_HOST:$GATE_WAIVER_DIR(ssh/远端故障);fail-closed 拒绝发布。" >&2
    return 1
  fi
  [[ -n "$open_keys" ]] || return 0
  while read -r key; do
    [[ -n "$key" ]] || continue
    if ! modes="$(gate_waiver_repay_modes "$key")"; then
      echo "✗ 未知门禁豁免债务 key=$key(marker 被手写?)。人工核对后移除:$KL_HOST:$GATE_WAIVER_DIR/$key" >&2
      blocked=1; continue
    fi
    ssh -n "$KL_HOST" "sed -n '1,8p' '$GATE_WAIVER_DIR/$key'" 2>/dev/null | sed 's/^/    /' >&2 || true
    if ! grep -qw -- "$MODE" <<<"$modes"; then
      echo "✗ 未偿还的门禁豁免债务 key=$key:本 lane($MODE)不会真跑该门,禁止发布。" >&2
      echo "  先走能还债的 lane($modes)让门真跑一次;回退 lane(abort/rollback/recover)不受本闸影响。" >&2
      blocked=1; continue
    fi
    if { [[ "$VALIDATION_PROFILE" == skip-grok && "$key" =~ ^(smoke-turn|e2e-journey|canary-turn-cost)$ ]]; }       || { [[ "$key" == grok-live-validation ]] && ! validation_scope_grok_matrix_planned; }; then
      echo "✗ current validation scope cannot repay existing complete-gate debt key=$key" >&2
      blocked=1; continue
    fi
    if gate_waiver_env_active "$key"; then
      echo "✗ 未偿还的门禁豁免债务 key=$key,而本次调用仍带着同一豁免 env —— 禁止连环跳过。" >&2
      echo "  去掉豁免 env 让门真跑一次即自动销账。" >&2
      blocked=1; continue
    fi
    echo "  · 门禁豁免债务 key=$key 待偿还;本 lane($MODE)将真跑该门,通过后自动销账。"
  done <<<"$open_keys"
  [[ "$blocked" == 0 ]]
}

# 入口单点记账:本次调用声明了哪些豁免 env,就在**任何构建/翻转副作用之前**把债记上。
# 为什么不在每个使用点分别记:OC_FINALIZE_SKIP_EGRESS_GATE 与 OC_CAPMATRIX_COMPAT 分散在
# 5+ 个只读 helper(_egress_num_or_die 一次 finalize 会被调 10 次、_capmatrix_version_compat
# 每个 key 一次),分别记 = 重复 ssh + 权威分裂。豁免的权威语义是「操作者声明要跳过这道门」,
# 所以记账点就是声明点 = lane 入口。fail-closed:记不上就不给跑(否则又回到"豁免无痕")。
record_declared_gate_waivers() {
  local key modes rc=0
  for key in $GATE_WAIVER_KEYS; do
    gate_waiver_env_active "$key" || continue
    # 本 lane 根本不跑该门时,豁免它是空操作(如在 deploy lane 设 OC_CAPMATRIX_COMPAT ——
    # capability matrix 只在 canary 跑)。空操作不该欠债,否则一次操作者笔误会凭空阻断下次发布。
    modes="$(gate_waiver_repay_modes "$key")" || { rc=1; continue; }
    if ! grep -qw -- "$MODE" <<<"$modes"; then
      echo "  · 忽略与本 lane 无关的豁免声明 key=$key(本 lane=$MODE 不跑该门;它只在 $modes 生效)"
      continue
    fi
    if [[ "$key" == grok-live-validation ]]; then
      validation_scope_bind || return 1
      validation_scope_receipt declared "" not-run not-run || return 1
      record_gate_waiver "$key" "SKIPPED by explicit batch scope $VALIDATION_SCOPE_JSON" || rc=1
    else
      record_gate_waiver "$key" "lane 入口声明豁免(mode=$MODE)" || rc=1
    fi
  done
  if [[ -n "${PENDING_CI_WAIVER_REASON:-}" ]]; then
    record_gate_waiver ci-verification "$PENDING_CI_WAIVER_REASON" || rc=1
    PENDING_CI_WAIVER_REASON=""
  fi
  [[ "$rc" == 0 ]] || {
    echo "✗ 门禁豁免债务登记失败 —— 拒绝以「无痕豁免」的方式发布。去掉豁免 env 让门真跑,或修复 $KL_HOST 记账通路。" >&2
    return 1
  }
}

# Normal runs retain their exact historical policy shape. A scope is bound to the
# official pinned source and real mutation owner; recovery restores the saved scope.
validation_scope_preflight() { # pinned source (read only)
  [[ "$VALIDATION_PROFILE" == skip-grok ]] || return 0
  local m saw_grok=0
  for m in ${V5_TURN_ENGINE_MATRIX_DEFAULT:-antigravity-gemini-4-neon deepseek-v4-flash}; do
    [[ "$m" == grok-build ]] && saw_grok=1
  done
  if [[ "$saw_grok" != 1 ]]; then
    echo "✗ skip-grok 仅可排除 grok-build，当前默认矩阵(${V5_TURN_ENGINE_MATRIX_DEFAULT:-})已不含 grok-build，拒绝借旧豁免跳过其它引擎。" >&2
    return 1
  fi
  python3 -B "$SCRIPT_DIR/lib/v5-validation-profile.py" normalize \
    --profile "$VALIDATION_PROFILE" --authorization-ref "$VALIDATION_AUTHORIZATION_REF" \
    --queue-id "${OC_V5_RELEASE_QUEUE_ID:-}" --source-sha "$1" >/dev/null
}
validation_scope_restore() { # JSON read from the verified operation descriptor
  VALIDATION_SCOPE_JSON="$(printf '%s' "$1" | python3 -B "$SCRIPT_DIR/lib/v5-validation-profile.py" validate)" || return 1
  VALIDATION_PROFILE="$(jq -r '.profile // "normal"' <<<"$VALIDATION_SCOPE_JSON")"
  VALIDATION_AUTHORIZATION_REF="$(jq -r '.authorizationRef // ""' <<<"$VALIDATION_SCOPE_JSON")"
  VALIDATION_SCOPE_RESTORED=1
}
validation_scope_bind() {
  if [[ "$VALIDATION_SCOPE_RESTORED" == 1 ]]; then
    printf '%s' "$VALIDATION_SCOPE_JSON" | python3 -B "$SCRIPT_DIR/lib/v5-validation-profile.py" validate >/dev/null
    return $?
  fi
  [[ "$VALIDATION_PROFILE" == skip-grok ]] || { VALIDATION_SCOPE_JSON=null; return 0; }
  local sha operation
  "$RELEASE_QUEUE_SCRIPT" check --id "${OC_V5_RELEASE_QUEUE_ID:-}" >/dev/null || return 1
  sha="$("$RELEASE_QUEUE_SCRIPT" pinned-sha --id "${OC_V5_RELEASE_QUEUE_ID:-}")" || return 1
  [[ "${BUILT_RELEASE_SOURCE_COMMIT:-$sha}" == "$sha" ]] || { echo '✗ validation scope source differs from built candidate' >&2; return 1; }
  operation="${MUTATION_DEPLOY_ID:-}"
  [[ "$DRY" == 1 ]] && operation=dry-run-only
  [[ -n "$operation" ]] || { echo '✗ validation scope lacks actual operation owner' >&2; return 1; }
  VALIDATION_SCOPE_JSON="$(python3 -B "$SCRIPT_DIR/lib/v5-validation-profile.py" normalize \
    --profile "$VALIDATION_PROFILE" --authorization-ref "$VALIDATION_AUTHORIZATION_REF" \
    --queue-id "${OC_V5_RELEASE_QUEUE_ID:-}" --source-sha "$sha" --operation-id "$operation")" || return 1
}
validation_scope_grok_matrix_planned() {
  [[ "$VALIDATION_PROFILE" == normal && "${V5_SMOKE_TURN:-1}" == 1 && "${V5_SMOKE_E2E:-1}" == 1 ]] || return 1
  local raw="${V5_TURN_MODELS:-${V5_TURN_ENGINE_MATRIX_DEFAULT:-antigravity-gemini-4-neon deepseek-v4-flash}}"
  local normalized="${raw//$'\r'/ }"
  normalized="${normalized//$'\n'/ }"
  local -a model_list=()
  read -ra model_list <<<"$normalized"
  [[ "${#model_list[@]}" -gt 0 ]] || return 1
  local model has_primary=0 has_ccb=0
  for model in "${model_list[@]}"; do
    case "$model" in
      antigravity-gemini-4-neon|antigravity-gemini-4-hydrogen|grok-build) has_primary=1 ;;
      deepseek-v4-flash) has_ccb=1 ;;
    esac
  done
  [[ "$has_primary" == 1 && "$has_ccb" == 1 ]]
}
validation_scope_clear_repaid() {
  # Called only after BOTH complete matrix and journey actually succeeded.
  [[ "${SMOKE_TURN_DUAL_ENGINE_PASSED:-0}" == 1 ]] && validation_scope_grok_matrix_planned && clear_gate_waiver grok-live-validation
  return 0
}
validation_scope_receipt() { # phase, release under test, actual matrix/journey status
  [[ "$VALIDATION_PROFILE" == skip-grok ]] || return 0
  [[ "$DRY" == 1 ]] && { echo "  [dry-run] validation scope $1 (Grok SKIPPED)"; return 0; }
  local payload encoded
  assert_mutation_lease_alive validation-scope-receipt || return 86
  payload="$(jq -cn --argjson scope "$VALIDATION_SCOPE_JSON" --arg operation "${MUTATION_DEPLOY_ID:-}" \
    --arg phase "$1" --arg release "$2" --arg turn "$3" --arg journey "$4" \
    '{schemaVersion:1,executingDeploymentId:$operation,scope:$scope,phase:$phase,releaseUnderTest:$release,
      grokMatrix:"SKIPPED",grokJourney:"SKIPPED",deepseekMatrix:$turn,deepseekJourney:$journey}')" || return 1
  encoded="$(printf '%s' "$payload" | base64 -w0)" || return 1
  ssh "$KL_HOST" python3 - "$RELEASES_ROOT/.validation-scopes" "$MUTATION_DEPLOY_ID" \
    "$PRODUCTION_MUTATION_LOCK" "${MUTATION_ADMISSION_NONCE:-}" "$encoded" \
    <"$SCRIPT_DIR/lib/v5-validation-receipt.py" || return 1
  assert_mutation_lease_alive validation-scope-receipt || return 86
}

# ── 传统 deploy/dist/rollback 的严格状态快照 ──
# 0135 必须先于 P3 基建版部署 apply；从此 deploy_state 是 active slot/release 的唯一权威。
# 查询失败、零行、非法字段一律在 build/symlink/systemd 等副作用前拒绝，绝不再把“PG 故障”
# 误判成“未 seed”并默认 A。一次快照同时钉 phase/slot/candidate/lock/release，后续 CAS 用同一
# lock_version，防部署期间有人绕过全局 flock 推进状态。
ACTIVE_SLOT="A"; ACTIVE_SRC="$REMOTE_SRC"; ACTIVE_UNIT="$V5_UNIT"; ACTIVE_PORT="$V5_PORT"
ACTIVE_STATE_LOADED=0; ACTIVE_STATE_PHASE=""; ACTIVE_STATE_CANDIDATE_SLOT=""; ACTIVE_STATE_CANDIDATE_RELEASE=""
ACTIVE_STATE_LOCK_VERSION=""; ACTIVE_STATE_RELEASE=""; ACTIVE_STATE_PREVIOUS_RELEASE=""
load_active_lane_state_strict() {
  [[ "$ACTIVE_STATE_LOADED" == 1 ]] && return 0
  if [[ "$DRY" == 1 ]]; then
    ACTIVE_STATE_PHASE="${DRY_DS_PHASE:-stable}"
    ACTIVE_SLOT="${DRY_DS_ACTIVE:-A}"
    ACTIVE_STATE_CANDIDATE_SLOT="${DRY_DS_CANDIDATE:-}"
    ACTIVE_STATE_CANDIDATE_RELEASE="${DRY_DS_CANDIDATE_RELEASE:-}"
    ACTIVE_STATE_LOCK_VERSION="${DRY_DS_LOCK_VERSION:-1}"
    ACTIVE_STATE_RELEASE="${DRY_DS_ACTIVE_RELEASE:-}"
    ACTIVE_STATE_PREVIOUS_RELEASE="${DRY_DS_PREV_RELEASE:-}"
  else
    if ! ds_load; then
      echo "✗ 无法读取 deploy_state 严格快照(PG 不可达/0135 未 apply/单行缺失)。" >&2
      echo "  传统 deploy/dist/rollback 在权威不明时禁止任何 release、symlink 或 systemd 副作用。" >&2
      return 1
    fi
    ACTIVE_STATE_PHASE="$DS_phase"
    ACTIVE_SLOT="$DS_active_slot"
    ACTIVE_STATE_CANDIDATE_SLOT="$DS_candidate_slot"
    ACTIVE_STATE_CANDIDATE_RELEASE="$DS_candidate_release"
    ACTIVE_STATE_LOCK_VERSION="$DS_lock_version"
    ACTIVE_STATE_RELEASE="$DS_active_release"
    ACTIVE_STATE_PREVIOUS_RELEASE="$DS_previous_active_release"
  fi
  [[ "$ACTIVE_SLOT" == A || "$ACTIVE_SLOT" == B ]] || { echo "✗ deploy_state.active_slot 非法:$ACTIVE_SLOT" >&2; return 1; }
  [[ "$ACTIVE_STATE_PHASE" =~ ^(stable|canary|finalizing|aborting)$ ]] || { echo "✗ deploy_state.phase 非法:$ACTIVE_STATE_PHASE" >&2; return 1; }
  [[ "$ACTIVE_STATE_LOCK_VERSION" =~ ^[1-9][0-9]*$ ]] || { echo "✗ deploy_state.lock_version 非法:$ACTIVE_STATE_LOCK_VERSION" >&2; return 1; }
  ACTIVE_SRC="$(slot_src "$ACTIVE_SLOT")"
  ACTIVE_UNIT="$(slot_unit "$ACTIVE_SLOT")"
  ACTIVE_PORT="$(slot_port "$ACTIVE_SLOT")"
  ACTIVE_STATE_LOADED=1
}

resolve_active_lane() {
  load_active_lane_state_strict || return 1
  echo "  · active lane: slot=$ACTIVE_SLOT src=$ACTIVE_SRC unit=$ACTIVE_UNIT port=$ACTIVE_PORT state_lock=$ACTIVE_STATE_LOCK_VERSION"
}

# 传统 deploy/dist/rollback lane 起手闸:cohort rollout 进行中拒绝旁路；candidate 两字段也必须为空。
assert_no_rollout_in_progress() {
  load_active_lane_state_strict || return 1
  if [[ "$ACTIVE_STATE_PHASE" != stable || -n "$ACTIVE_STATE_CANDIDATE_SLOT" || -n "$ACTIVE_STATE_CANDIDATE_RELEASE" ]]; then
    echo "✗ cohort rollout/候选状态未收敛(phase=$ACTIVE_STATE_PHASE candidate_slot=${ACTIVE_STATE_CANDIDATE_SLOT:-<none>} candidate_release=${ACTIVE_STATE_CANDIDATE_RELEASE:-<none>})。" >&2
    echo "  传统 deploy/dist/rollback 会绕过状态机；请先 --finalize 或 --abort 收敛到 stable。" >&2
    return 1
  fi
  [[ "$DRY" == 1 ]] && echo "  [dry-run] 严格 deploy_state 快照通过(phase=stable,candidate=NULL)"
  return 0
}

# 当前 release 目录(active slot symlink 的 target);未迁移(实目录)或无 symlink → 空。
bg_current_release() {
  local src="${1:-${ACTIVE_SRC:-$REMOTE_SRC}}"
  ssh "$KL_HOST" "test -L '$src' && readlink -f '$src' || true" 2>/dev/null || true
}

# Release 完整标记 v2。旧 `{sha,builtAt}` 标记从来没有绑定源码 full SHA、metadata 或
# 实际制品；因此不能继续作为任意 rollback/canary 的信任根。唯一兼容例外是：本次
# invocation 已同时持有 deploy lock + production-mutation lease 后、任何 release 写入前
# 精确捕获并验证的 serving predecessor。这个例外只活在当前进程内，不落盘、不泛化。
RELEASE_COMPLETE_SCHEMA_VERSION=2
CAPTURED_RELEASE_PREDECESSOR=""
TRUSTED_LEGACY_PREDECESSOR=""
TRUSTED_LEGACY_SOURCE_COMMIT=""
TRUSTED_LEGACY_ARTIFACT_SHA256=""
CAPTURED_EGRESS_PREDECESSOR=""
TRUSTED_LEGACY_EGRESS_PREDECESSOR=""
TRUSTED_LEGACY_EGRESS_SOURCE_COMMIT=""
TRUSTED_LEGACY_EGRESS_ARTIFACT_SHA256=""

