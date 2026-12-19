# shellcheck shell=bash
# Sourced by scripts/v5-selfhost-master-release-lib.sh (03-cutover-and-migrations.sh); do not execute directly.

# ── 阶段 2 静态门 + 不起 HTTP 的 tsx 自检 ────────────────────────────────

unit_template_working_directory() { # <unit-file>
  awk -F= '/^WorkingDirectory=/{print $2; exit}' "$1"
}

assert_unit_templates_live_wd() { # <dir-with-unit-files>
  local dir="${1:-}" f wd
  [[ -n "$dir" && -d "$dir" ]] \
    || die "assert_unit_templates_live_wd 必须传入目录(候选 release 内 deploy/v5-selfhost 或 snapshot),禁止默认读工作树"
  for f in "${dir}/${V5_UNIT}" "${dir}/${V5_EGRESS_UNIT}"; do
    [[ -f "$f" && ! -L "$f" ]] || die "缺 unit 模板普通文件: $f"
    wd="$(unit_template_working_directory "$f")"
    [[ "$wd" == *-live ]] || die "unit 模板 $f WorkingDirectory='$wd' 必须以 -live 结尾。禁止改回工作树。"
    [[ "$wd" == "$MASTER_LIVE_LINK" ]] \
      || die "unit 模板 $f WorkingDirectory='$wd' 必须等于 $MASTER_LIVE_LINK"
  done
  # 双槽 egress 模板(可选,旧 release 没有):存在则同样必须钉 live WD,且 service 必须
  # 直跑 node --import tsx(npx 会 fork,LISTEN_PID 不匹配 → fd 丢失 → 槽自 bind EADDRINUSE)。
  f="${dir}/${V5_EGRESS_SLOT_SERVICE_TPL:-openclaude-v5-selfhost-egress@.service}"
  if [[ -f "$f" ]]; then
    [[ ! -L "$f" ]] || die "双槽 egress 模板不能是 symlink: $f"
    wd="$(unit_template_working_directory "$f")"
    [[ "$wd" == "$MASTER_LIVE_LINK" ]] \
      || die "双槽 egress 模板 $f WorkingDirectory='$wd' 必须等于 $MASTER_LIVE_LINK"
    grep -Eq '^ExecStart=/usr/bin/node (dist/egress\.mjs|--import tsx )' "$f" \
      || die "双槽 egress 模板 $f ExecStart 必须是 /usr/bin/node dist/egress.mjs 或 /usr/bin/node --import tsx …(不可经 npx)"
    [[ -f "${dir}/${V5_EGRESS_SLOT_SOCKET_TPL:-openclaude-v5-selfhost-egress@.socket}" ]] \
      || die "有双槽 service 模板却缺 .socket 模板: $dir"
  fi
  f="${dir}/${V5_REMOTE_RELAY_SLOT_SERVICE_TPL:-openclaude-v5-selfhost-remote-relay@.service}"
  if [[ -f "$f" ]]; then
    [[ ! -L "$f" ]] || die "双槽 remote-relay 模板不能是 symlink: $f"
    wd="$(unit_template_working_directory "$f")"
    [[ "$wd" == "$MASTER_LIVE_LINK" ]] \
      || die "双槽 remote-relay 模板 $f WorkingDirectory='$wd' 必须等于 $MASTER_LIVE_LINK"
    grep -Eq '^ExecStart=/usr/bin/node (dist/remote-relay\.mjs|--import tsx )' "$f" \
      || die "双槽 remote-relay 模板 $f ExecStart 必须是 /usr/bin/node dist/remote-relay.mjs 或 /usr/bin/node --import tsx …"
  fi
}

assert_old_deploy_fail_closed() {
  die "仓库 master/egress unit 模板已改指 $MASTER_LIVE_LINK。旧 --$MODE 会装 live WD 但仍走 tuple-only+工作树 saga(审计 blocker 2)。已 fail-closed。
补救: 用 --cutover 完成不可分割翻转;或 --build-master-only 只建不切。禁止 --deploy/--bootstrap 直至 joint saga 合入。"
}

assert_master_release_static_gate() { # <rel> [expected-full-sha]
  local rel="$1" expected="${2:-}" marker schema commit built meta art got ver_commit root_uid root_gid root_mode
  [[ -d "$rel" && ! -L "$rel" ]] || die "静态门: release 不是普通目录: $rel"
  if release_dir_is_poisoned "$rel"; then
    die "静态门: 拒绝有毒 release: $rel"
  fi
  marker="$rel/.complete"
  [[ -f "$marker" && ! -L "$marker" ]] || die "静态门: 缺 .complete: $rel"
  schema="$(jq -er '.schemaVersion' "$marker")"
  commit="$(jq -er '.sourceCommit' "$marker")"
  built="$(jq -er '.builtAt' "$marker")"
  meta="$(jq -er '.metadataSha256' "$marker")"
  art="$(jq -er '.artifactSha256' "$marker")"
  [[ "$schema" == "$MASTER_RELEASE_COMPLETE_SCHEMA_VERSION" ]] \
    || die "静态门: schemaVersion=$schema 期望 $MASTER_RELEASE_COMPLETE_SCHEMA_VERSION"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "静态门: sourceCommit 不是 40 位 hex"
  [[ "$built" =~ ^[0-9]{8}-[0-9]{6}$ ]] || die "静态门: builtAt 非法: $built"
  [[ "$meta" =~ ^[0-9a-f]{64}$ && "$art" =~ ^[0-9a-f]{64}$ ]] \
    || die "静态门: digest 字段非法"
  if [[ -n "$expected" ]]; then
    [[ "$commit" == "$expected" ]] || die "静态门: sourceCommit=$commit 与预期 $expected 不一致"
  fi
  [[ -d "$rel/node_modules/tsx" ]] || die "静态门: 缺 node_modules/tsx"
  [[ -f "$rel/packages/web-react/dist/index.html" ]] || die "静态门: 缺 dist/index.html"
  grep -q 'name="oc-build"' "$rel/packages/web-react/dist/index.html" \
    || die "静态门: dist/index.html 缺 oc-build"
  [[ -f "$rel/deploy/v5/release-metadata.json" ]] || die "静态门: 缺 release-metadata.json"
  [[ -f "$rel/VERSION.json" ]] || die "静态门: 缺 VERSION.json"
  ver_commit="$(jq -er '.commit | select(type == "string")' "$rel/VERSION.json")"
  [[ "$commit" == "$ver_commit"* ]] || die "静态门: VERSION.commit=$ver_commit 不是 sourceCommit 前缀"
  read -r root_uid root_gid root_mode < <(stat -Lc '%u %g %a' -- "$rel")
  [[ "$root_uid" == 0 && "$root_gid" == 0 && $((8#$root_mode & 8#22)) -eq 0 ]] \
    || die "静态门: release 根 ownership/mode 不可信 uid=$root_uid gid=$root_gid mode=$root_mode"
  if [[ -n "$rel" \
     && "$rel" == "${DEPLOY_BUILT_RELEASE:-}" \
     && "$rel" == "${BUILT_MASTER_RELEASE_DIR:-}" \
     && -n "${BUILT_MASTER_RELEASE_ARTIFACT_SHA256:-}" \
     && "$art" == "$BUILT_MASTER_RELEASE_ARTIFACT_SHA256" \
     && "${OC_V5_FORCE_E1_DIGEST:-0}" != "1" ]]; then
    mlog "  · E1: same-process freshly-sealed release verified, skipping redundant full-tree digest ($rel digest=${art:0:12}…)"
  else
    got="$(release_artifact_digest "$rel")"
    [[ "$got" == "$art" ]] || die "静态门: artifactSha256 复算不匹配 expected=$art got=$got"
  fi
  host_log_policy_generation "$rel" >/dev/null || die "静态门: host log policy generation/bundle 不合法"
  model_policy_generation "$rel" >/dev/null || die "静态门: model policy generation/bundle 不合法"
  mlog "  ✓ 静态门通过 $rel sourceCommit=${commit:0:9} digest=${art:0:12}…"
}

# 不起 HTTP、不 import gateway/registerCommercial。只证明该树自带的 tsx 能跑,
# 并对入口文件做 --check(语法/transform,不执行 top-level)。
assert_master_release_tsx_selfcheck() { # <rel>
  local rel="$1" out _bundle
  if [[ -f "$rel/dist/master.mjs" && ! -L "$rel/dist/master.mjs" \
     && -f "$rel/dist/egress.mjs" && ! -L "$rel/dist/egress.mjs" \
     && -f "$rel/dist/remote-relay.mjs" && ! -L "$rel/dist/remote-relay.mjs" ]]; then
    for _bundle in "$rel/dist/master.mjs" "$rel/dist/egress.mjs" "$rel/dist/remote-relay.mjs"; do
      node --check "$_bundle" || die "预编译 bundle 语法自检失败: $_bundle"
    done
    mlog "  ✓ 预编译 bundle 语法自检通过(node --check dist/{master,egress,remote-relay}.mjs)"
    return 0
  fi
  [[ -d "$rel/node_modules/tsx" ]] || die "tsx 自检: 缺 $rel/node_modules/tsx"
  out="$(cd "$rel" && npx --no-install tsx -e 'console.log("tsx-ok")')"
  [[ "$out" == "tsx-ok" ]] || die "tsx 自检失败(期望 tsx-ok): $out"
  # 只 transform、不 import 入口(cli/src/index.ts 会 parseAsync, commercial 会连 PG)。
  # node --import tsx --check 在 Node 20 对 .ts 报 ERR_UNKNOWN_FILE_EXTENSION,不用。
  out="$(cd "$rel" && npx --no-install tsx -e '
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
for (const f of [
  "packages/cli/src/index.ts",
  "packages/cli/src/commands/gateway.ts",
  "packages/commercial/src/index.ts",
  "packages/commercial/src/egress/main.ts",
  "packages/commercial/src/db/pgSessionsBackend.ts",
]) {
  transformSync(readFileSync(f, "utf8"), { loader: "ts", format: "esm", target: "es2022" });
}
console.log("transform-ok");
')"
  [[ "$out" == "transform-ok" ]] || die "tsx transform 自检失败: $out"
  mlog "  ✓ tsx 自检通过(无 HTTP)"
}

# git object 必须存在;diff 非 0 必须 fail-closed。禁止 || true 把坏 SHA 变成「无 migration」。
git_migration_name_diff() { # <from-commit> <to-commit>
  local from="$1" to="$2"
  [[ "$from" =~ ^[0-9a-f]{7,40}$ ]] || { mlog "迁移门: from 非法"; return 1; }
  [[ "$to" =~ ^[0-9a-f]{7,40}$ ]] || { mlog "迁移门: to 非法"; return 1; }
  git -c safe.directory='*' -C "$REPO_ROOT" cat-file -e "${from}^{commit}" \
    || { mlog "迁移门: from 不是存在的 commit: $from"; return 1; }
  git -c safe.directory='*' -C "$REPO_ROOT" cat-file -e "${to}^{commit}" \
    || { mlog "迁移门: to 不是存在的 commit: $to"; return 1; }
  git -c safe.directory='*' -C "$REPO_ROOT" diff --name-only "$from" "$to" -- '**/migrations/**'
}

# 只读比对 DB schema_migrations.version 与候选 requiredMigrations。不 apply。
# stdout: 缺失的 version 名,一行一个。查询失败 → rc 1。
read_required_migration_gap() { # <rel>
  local rel="$1" meta applied required
  meta="$rel/deploy/v5/release-metadata.json"
  [[ -f "$meta" ]] || { mlog "迁移门: 缺 $meta"; return 1; }
  if ! jq -e '.requiredMigrations | type == "array"' "$meta" >/dev/null 2>&1; then
    mlog "迁移门: requiredMigrations 不是数组(或字段缺失)。fail-closed。"
    return 1
  fi
  required="$(jq -er '.requiredMigrations[]' "$meta")" || {
    mlog "迁移门: 读取 requiredMigrations 失败"
    return 1
  }
  if ! command -v psql >/dev/null 2>&1; then
    mlog "迁移门: 缺 psql,无法只读查 schema_migrations"
    return 1
  fi
  if ! applied="$(sudo -u postgres psql -X -d "${PG_DB:-openclaude_v5_selfhost}" -tAc \
    "SELECT version FROM schema_migrations" 2>/dev/null)"; then
    mlog "迁移门: 只读查询 schema_migrations 失败(fail-closed)"
    return 1
  fi
  python3 - "$required" "$applied" <<'PY'
import sys
required = [x.strip() for x in sys.argv[1].splitlines() if x.strip()]
applied = set(x.strip() for x in sys.argv[2].splitlines() if x.strip())
missing = [x for x in required if x not in applied]
sys.stdout.write("\n".join(missing))
if missing:
    sys.stdout.write("\n")
PY
}

classify_pending_migration_file() { # <rel> <path-or-basename>
  local rel="$1" f="$2" base hit meta
  meta="$rel/deploy/v5/release-metadata.json"
  case "$f" in
    packages/commercial/src/db/migrations/*.sql)
      base="$(basename "$f" .sql)"
      ;;
    *.sql)
      base="$(basename "$f" .sql)"
      f="packages/commercial/src/db/migrations/${base}.sql"
      ;;
    *)
      if [[ "$f" == *_* && "$f" != */* ]]; then
        base="$f"
        f="packages/commercial/src/db/migrations/${base}.sql"
      else
        mlog "  迁移门: 跳过非 commercial runner 路径 $f"
        return 0
      fi
      ;;
  esac
  jq -e --arg n "$base" '.requiredMigrations | index($n) != null' "$meta" >/dev/null \
    || die "迁移门: $base 未列入 $meta requiredMigrations。拒绝 apply/翻转。"
  if [[ -f "$rel/$f" ]]; then
    if hit="$(sql_file_has_breaking_ddl "$rel/$f")"; then
      if [[ "${OC_V5_ALLOW_BREAKING_MIGRATION:-0}" == 1 ]]; then
        mlog "  ⚠ 破坏性 DDL 被 OC_V5_ALLOW_BREAKING_MIGRATION=1 放行: $f ($hit)"
      else
        die "迁移门: $f 命中破坏性 DDL($hit)。默认拒绝。确要放行设 OC_V5_ALLOW_BREAKING_MIGRATION=1(会写入日志)。"
      fi
    fi
  fi
}

# 显式判定本批次是否含 migration;破坏性 DDL 默认拒绝。
# 权威: DB schema_migrations 与候选 requiredMigrations 的缺口(不依赖工作树 .complete)。
# git diff 仅在存在 live 运行身份时做,且 fail-closed。
# 设置 CUTOVER_HAS_MIGRATION / CUTOVER_MIGRATION_FILES。
gate_cutover_migrations() { # <rel>
  local rel="$1" from_commit to_commit changed f gap live_root
  CUTOVER_HAS_MIGRATION=0
  CUTOVER_MIGRATION_FILES=""
  to_commit="$(jq -er '.sourceCommit' "$rel/.complete")"
  [[ "$to_commit" =~ ^[0-9a-f]{40}$ ]] || die "迁移门: to_commit 非法"
  git -c safe.directory='*' -C "$REPO_ROOT" cat-file -e "${to_commit}^{commit}" \
    || die "迁移门: to_commit 不是存在的 commit: $to_commit"

  if ! gap="$(read_required_migration_gap "$rel")"; then
    die "迁移门: requiredMigrations↔schema_migrations 缺口比对失败。fail-closed,不翻转。"
  fi
  if [[ -n "$gap" ]]; then
    CUTOVER_HAS_MIGRATION=1
    CUTOVER_MIGRATION_FILES="$gap"
    mlog "  迁移门: DB 缺口 HAS_MIGRATION=1 missing:"
    mlog "$gap"
    while IFS= read -r f; do
      [[ -n "$f" ]] || continue
      classify_pending_migration_file "$rel" "$f"
    done <<<"$gap"
  else
    mlog "  迁移门: requiredMigrations 均已在 schema_migrations"
  fi

  from_commit=""
  if [[ -L "$MASTER_LIVE_LINK" ]]; then
    live_root="$(readlink -f "$MASTER_LIVE_LINK" 2>/dev/null || true)"
    if [[ -n "$live_root" && -f "$live_root/.complete" ]]; then
      from_commit="$(jq -er '.sourceCommit' "$live_root/.complete")"
    fi
  fi
  # 禁止把工作树 .complete 当运行证明。无 live 时只信 DB 缺口。
  if [[ -n "$from_commit" ]]; then
    [[ "$from_commit" =~ ^[0-9a-f]{40}$ ]] || die "迁移门: live sourceCommit 非法"
    git -c safe.directory='*' -C "$REPO_ROOT" cat-file -e "${from_commit}^{commit}" \
      || die "迁移门: live sourceCommit 不是存在的 commit: $from_commit"
    if ! changed="$(git_migration_name_diff "$from_commit" "$to_commit")"; then
      die "迁移门: git diff $from_commit..$to_commit 失败。fail-closed,禁止当成无 migration。"
    fi
    if [[ -n "$changed" ]]; then
      local applied_versions="" pending_changed=""
      if ! applied_versions="$(sudo -u postgres psql -X -d "${PG_DB:-openclaude_v5_selfhost}" -tAc \
        "SELECT version FROM schema_migrations" 2>/dev/null)"; then
        die "迁移门: 只读查询 schema_migrations 失败(fail-closed)"
      fi
      while IFS= read -r f; do
        [[ -n "$f" ]] || continue
        # Retired/deleted migration files do not exist in candidate release and cannot be applied.
        [[ -f "$rel/$f" ]] || continue
        # Commercial migrations already recorded in live schema_migrations will never be re-executed by migrate.ts.
        if [[ "$f" == packages/commercial/src/db/migrations/*.sql ]]; then
          local base_v
          base_v="$(basename "$f" .sql)"
          if grep -qxF -- "$base_v" <<<"$applied_versions"; then
            continue
          fi
        fi
        pending_changed="${pending_changed:+${pending_changed}$'\n'}$f"
      done <<<"$changed"
      if [[ -n "$pending_changed" ]]; then
        CUTOVER_HAS_MIGRATION=1
        if [[ -n "$CUTOVER_MIGRATION_FILES" ]]; then
          CUTOVER_MIGRATION_FILES="${CUTOVER_MIGRATION_FILES}"$'\n'"$pending_changed"
        else
          CUTOVER_MIGRATION_FILES="$pending_changed"
        fi
        mlog "  迁移门: live..候选 git diff 含未应用 **/migrations/**"
        mlog "$pending_changed"
        while IFS= read -r f; do
          [[ -n "$f" ]] || continue
          classify_pending_migration_file "$rel" "$f"
        done <<<"$pending_changed"
      else
        mlog "  迁移门: live..候选 git diff 中的迁移文件均已应用或已退役,跳过重扫"
      fi
    fi
  else
    mlog "  迁移门: 无 live 运行身份,不以工作树 .complete 当 from;HAS_MIGRATION 只由 DB 缺口决定"
  fi

  if [[ "$CUTOVER_HAS_MIGRATION" == 1 ]]; then
    mlog "  ✓ 迁移门: 分类通过(含 migration 时 apply 必须与翻转同一把锁、同一窗口)"
  else
    mlog "  迁移门: HAS_MIGRATION=0"
  fi
}

resolve_cutover_release() { # uses CUTOVER_RELEASE / HEAD
  local head cand
  head="$(git -c safe.directory='*' -C "$REPO_ROOT" rev-parse HEAD)"
  if [[ -n "${CUTOVER_RELEASE:-}" ]]; then
    [[ "$CUTOVER_RELEASE" == /* ]] || die "--release 必须是绝对路径"
    [[ -d "$CUTOVER_RELEASE" && ! -L "$CUTOVER_RELEASE" ]] || die "--release 不是普通目录: $CUTOVER_RELEASE"
    if release_dir_is_poisoned "$CUTOVER_RELEASE"; then
      die "拒绝有毒 --release: $CUTOVER_RELEASE"
    fi
    printf '%s\n' "$CUTOVER_RELEASE"
    return 0
  fi
  [[ -d "$MASTER_RELEASES_ROOT" ]] || die "无 releases 根: $MASTER_RELEASES_ROOT"
  cand=""
  while IFS= read -r cand; do
    [[ -n "$cand" ]] || continue
    if release_dir_is_poisoned "$cand"; then
      continue
    fi
    [[ -f "$cand/.complete" ]] || continue
    if [[ "$(jq -er '.sourceCommit' "$cand/.complete" 2>/dev/null || true)" == "$head" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done < <(find "$MASTER_RELEASES_ROOT" -mindepth 1 -maxdepth 1 -type d \
    -name 'rel-*' ! -name '*.poisoned' -printf '%T@\t%p\n' | sort -nr | cut -f2-)
  die "找不到 sourceCommit==HEAD($head) 的完整 master release。补救: 先 --build-master-only。"
}

atomic_flip_live_symlink() { # <target-abs-rel>  失败只 return,不 exit
  local target="$1" tmp
  [[ "$target" == "$MASTER_RELEASES_ROOT"/rel-* ]] || { mlog "live 目标不在 releases 根下: $target"; return 1; }
  [[ -d "$target" && ! -L "$target" ]] || { mlog "live 目标不是普通目录: $target"; return 1; }
  tmp="${MASTER_LIVE_LINK}.newlink.$$"
  rm -f -- "$tmp"
  ln -s -- "$target" "$tmp" || return 1
  if ! mv -T -- "$tmp" "$MASTER_LIVE_LINK"; then
    rm -f -- "$tmp"
    return 1
  fi
}

write_prev_release_file() { # <path-or-none>
  local val="$1" tmp
  tmp="$MASTER_RELEASES_ROOT/.prev-release.tmp.$$"
  mkdir -p -- "$MASTER_RELEASES_ROOT" || return 1
  printf '%s\n' "$val" >"$tmp" || { rm -f -- "$tmp"; return 1; }
  mv -f -- "$tmp" "$MASTER_RELEASES_ROOT/.prev-release" || { rm -f -- "$tmp"; return 1; }
}

write_cutover_grace() {
  local until_ts
  until_ts=$(( $(date +%s) + CUTOVER_GRACE_SEC ))
  mkdir -p -- "$(dirname -- "$CUTOVER_GRACE_FILE")" || return 1
  printf 'until=%s\n' "$until_ts" >"$CUTOVER_GRACE_FILE" || return 1
}

# 一级回滚目标:canonicalize 真实路径、必须在 releases 根内、复算 strong digest。
canonicalize_prev_release() { # <raw> → stdout canon
  local raw="$1" canon root expected got
  [[ -n "$raw" && "$raw" != "none" && "$raw" != "NONE" ]] || return 1
  canon="$(readlink -f -- "$raw" 2>/dev/null || true)"
  [[ -n "$canon" && -d "$canon" && ! -L "$canon" ]] || return 1
  root="$(readlink -f -- "$MASTER_RELEASES_ROOT" 2>/dev/null || true)"
  [[ -n "$root" ]] || return 1
  case "$canon" in
    "${root}"/rel-*) ;;
    *)
      mlog "prev 不在 releases 根内: $canon"
      return 1
      ;;
  esac
  [[ "$canon" != *.poisoned ]] || return 1
  [[ -f "$canon/.complete" && ! -L "$canon/.complete" ]] || return 1
  expected="$(jq -er '.artifactSha256' "$canon/.complete" 2>/dev/null || true)"
  [[ "$expected" =~ ^[0-9a-f]{64}$ ]] || return 1
  got="$(release_artifact_digest "$canon")" || return 1
  [[ "$got" == "$expected" ]] || { mlog "prev digest 复算不匹配 $canon"; return 1; }
  printf '%s\n' "$canon"
}

fsync_path() { # <file-or-dir>
  python3 - "$1" <<'PY'
import os, sys
p = sys.argv[1]
fd = os.open(p, os.O_RDONLY)
try:
    os.fsync(fd)
finally:
    os.close(fd)
PY
}

# 从已过 digest 的候选 release 快照 unit 到 root-owned 临时目录。危险窗口只读这份。

# 解析已验证的工作树 unit 备份(二级回滚目标)。不更新任何指针。
resolve_worktree_unit_backup() {
  local cur real wd_m wd_e
  cur="${BREAKGLASS_ROOT}/unit-backups/worktree-current"
  if [[ -L "$cur" ]]; then
    real="$(readlink -f -- "$cur" 2>/dev/null || true)"
  elif [[ -d "$cur" && ! -L "$cur" ]]; then
    real="$cur"
  else
    return 1
  fi
  [[ -n "$real" && -d "$real" && ! -L "$real" ]] || return 1
  [[ -f "$real/${V5_UNIT}" && ! -L "$real/${V5_UNIT}" ]] || return 1
  [[ -f "$real/${V5_EGRESS_UNIT}" && ! -L "$real/${V5_EGRESS_UNIT}" ]] || return 1
  [[ "$(stat -c '%s' -- "$real/${V5_UNIT}")" -gt 0 ]] || return 1
  [[ "$(stat -c '%s' -- "$real/${V5_EGRESS_UNIT}")" -gt 0 ]] || return 1
  wd_m="$(unit_template_working_directory "$real/${V5_UNIT}")"
  wd_e="$(unit_template_working_directory "$real/${V5_EGRESS_UNIT}")"
  [[ "$wd_m" == /opt/openclaude/openclaude-v5-selfhost ]] || return 1
  [[ "$wd_e" == /opt/openclaude/openclaude-v5-selfhost ]] || return 1
  grep -q '^ExecStart=' "$real/${V5_UNIT}" || return 1
  grep -q '^ExecStart=' "$real/${V5_EGRESS_UNIT}" || return 1
  printf '%s\n' "$real"
}

# caller-provided 输出变量,不用会清 errexit 的命令替换。
# 每个写步骤显式检查。首次(installed WD=工作树):校验后原子更新 worktree-current。
# 后续(installed WD=live):只写 forensics 快照,不覆盖 worktree-current;
# dest_var 返回已有的工作树备份,供二级回滚使用。
backup_installed_units_for_cutover() { # <out-var>
  local dest_var="$1" ts dest wd_m wd_e tmp_link wt sysdir="${V5_SYSTEMD_DIR:-/etc/systemd/system}"
  [[ "$dest_var" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || return 1
  ts="$(date -u +%Y%m%d-%H%M%S)" || return 1
  dest="${BREAKGLASS_ROOT}/unit-backups/pre-cutover-${ts}"
  mkdir -p -- "$dest" || return 1
  cp -a -- "${sysdir}/${V5_UNIT}" "$dest/" || return 1
  cp -a -- "${sysdir}/${V5_EGRESS_UNIT}" "$dest/" || return 1
  # 双槽 egress + remote-relay 模板(已装才备;forensics 用,恢复脚本可按需消费)。
  local sf
  for sf in "${V5_EGRESS_SLOT_SOCKET_TPL:-openclaude-v5-selfhost-egress@.socket}" "${V5_EGRESS_SLOT_SERVICE_TPL:-openclaude-v5-selfhost-egress@.service}" \
            "${V5_REMOTE_RELAY_SLOT_TPL:-openclaude-v5-selfhost-remote-relay@.service}"; do
    if [[ -f "${sysdir}/$sf" ]]; then
      cp -a -- "${sysdir}/$sf" "$dest/" && fsync_path "$dest/$sf" || return 1
    fi
  done
  if [[ -n "${UNIT_DIR:-}" && -f "${UNIT_DIR}/${V5_UNIT}" ]]; then
    cp -a -- "${UNIT_DIR}/${V5_UNIT}" "$dest/repo-${V5_UNIT}" || return 1
    cp -a -- "${UNIT_DIR}/${V5_EGRESS_UNIT}" "$dest/repo-${V5_EGRESS_UNIT}" || return 1
  fi
  [[ -f "$dest/${V5_UNIT}" && ! -L "$dest/${V5_UNIT}" ]] || return 1
  [[ -f "$dest/${V5_EGRESS_UNIT}" && ! -L "$dest/${V5_EGRESS_UNIT}" ]] || return 1
  [[ "$(stat -c '%s' -- "$dest/${V5_UNIT}")" -gt 0 ]] || return 1
  [[ "$(stat -c '%s' -- "$dest/${V5_EGRESS_UNIT}")" -gt 0 ]] || return 1
  wd_m="$(unit_template_working_directory "$dest/${V5_UNIT}")"
  wd_e="$(unit_template_working_directory "$dest/${V5_EGRESS_UNIT}")"
  grep -q '^ExecStart=' "$dest/${V5_UNIT}" || return 1
  grep -q '^ExecStart=' "$dest/${V5_EGRESS_UNIT}" || return 1
  printf 'backup=%s\ninstalled_master=%s\ninstalled_egress=%s\nwd_master=%s\nwd_egress=%s\n' \
    "$dest" "${sysdir}/${V5_UNIT}" "${sysdir}/${V5_EGRESS_UNIT}" \
    "$wd_m" "$wd_e" \
    >"$dest/MANIFEST.txt" || return 1
  fsync_path "$dest/${V5_UNIT}" || return 1
  fsync_path "$dest/${V5_EGRESS_UNIT}" || return 1
  fsync_path "$dest/MANIFEST.txt" || return 1
  fsync_path "$dest" || return 1
  mkdir -p -- "${BREAKGLASS_ROOT}/unit-backups" || return 1

  if [[ "$wd_m" == /opt/openclaude/openclaude-v5-selfhost \
     && "$wd_e" == /opt/openclaude/openclaude-v5-selfhost ]]; then
    tmp_link="${BREAKGLASS_ROOT}/unit-backups/worktree-current.new.$$"
    ln -sfn -- "$dest" "$tmp_link" || return 1
    mv -Tf -- "$tmp_link" "${BREAKGLASS_ROOT}/unit-backups/worktree-current" || {
      rm -f -- "$tmp_link"
      return 1
    }
    printf -v "$dest_var" '%s' "$dest"
    return 0
  fi

  if [[ "$wd_m" == "$MASTER_LIVE_LINK" && "$wd_e" == "$MASTER_LIVE_LINK" ]]; then
    # 二级补偿/幸存者必须用「本次切流前」这份 forensics。禁止再把 dest_var
    # 指回陈旧 worktree-current(2026-08-29 11:21 用 Aug18 工作树 unit 拉倒 18790)。
    # OCV5-818: 同步原子发布独立指针 live-current 供 watch 自动 tier2 默认消费,不改动 worktree-current。
    tmp_link="${BREAKGLASS_ROOT}/unit-backups/live-current.new.$$"
    ln -sfn -- "$dest" "$tmp_link" || return 1
    mv -Tf -- "$tmp_link" "${BREAKGLASS_ROOT}/unit-backups/live-current" || {
      rm -f -- "$tmp_link"
      return 1
    }
    fsync_path "${BREAKGLASS_ROOT}/unit-backups" || true
    mlog "  当前 unit 已是 live WD;forensics=$dest (本次切流备份,不改 worktree-current; 已更新 live-current)"
    printf -v "$dest_var" '%s' "$dest"
    return 0
  fi

  mlog "backup: installed WD 既不是工作树也不是 live master='$wd_m' egress='$wd_e'"
  return 1
}

dist_oc_build() { # <rel>
  grep -o 'name="oc-build" content="[0-9a-f]\{8,32\}"' "$1/packages/web-react/dist/index.html" \
    | grep -o '[0-9a-f]\{8,32\}' | head -1
}

run_migrations_from_release() { # <rel>  失败 return 1,不 exit(调用方走统一补偿)
  local rel="$1" url migration_pgoptions
  url="$(read_env_db_url)" || return 1
  assert_connected_db "$url" || return 1
  [[ -d "$rel/node_modules" ]] || { mlog "release 无 node_modules,无法跑 migration"; return 1; }
  # 保持 openclaude.migration_profile=v5-selfhost 以满足历史 0210 跳过 uid 1/4 grant 契约，并设边界锁等待。
  migration_pgoptions="${PGOPTIONS:+${PGOPTIONS} }-c openclaude.migration_profile=v5-selfhost -c lock_timeout=15s -c statement_timeout=300s"
  if ! ( cd "$rel" && env PGOPTIONS="$migration_pgoptions" DATABASE_URL="$url" REDIS_URL="$REDIS_URL" \
      COMMERCIAL_ENABLED=1 COMMERCIAL_AUTO_MIGRATE=1 \
      npx --no-install tsx packages/commercial/src/db/migrate.ts ); then
    mlog "对着 release 跑 migration 失败。不翻转。不回滚 schema。"
    return 1
  fi
}


# Bootstrap the new executor even when the installed live worker predates the flag.
# Only the typed, exact-source registration can authorize this local CLI state.
cutover_adopt_inflight_request() { # <captured HEAD>
  local head="$1" views bind selected owner
  [[ "$DRY" == 1 ]] && return 0
  [[ "${PG_DB:-}" == openclaude_v5_selfhost ]] || return 2
  if [[ -z "${LEASE_TRAIN_ID:-}" ]]; then
    [[ "${ALLOW_INFLIGHT:-0}" == 0 ]] && return 0
    return 2
  fi
  lease_train_load_lib || return 2
  lease_valid_train_id "$LEASE_TRAIN_ID" && lease_valid_sha "$head" || return 2
  [[ "$head" == "$LEASE_TARGET_SHA" ]] || return 2
  views="$(lease_policy_views_sql deploy:selfhost)" || return 2
  bind="$(lease_inflight_bind_sql "$LEASE_TRAIN_ID" "$head" "deploy:$$")" || return 2
  # Validate the complete immutable binding before claiming or changing metadata.
  selected="$(lease_tx <<SQL
.bail on
BEGIN IMMEDIATE;
$views
$bind
SELECT count(*) FROM _li_selected;
ROLLBACK;
SQL
)" || return 2
  if [[ "$selected" == 0 ]]; then
    [[ "${ALLOW_INFLIGHT:-0}" == 0 ]] && return 0
    return 2
  fi
  [[ "$selected" =~ ^[1-9][0-9]*$ ]] || return 2
  owner="$(train_field "$LEASE_TRAIN_ID" owner)" || return 2
  [[ "$owner" =~ ^worker:[1-9][0-9]*$ ]] || return 2
  release_policy_lock_is_owned || return 86
  [[ "${LEASE_TRAIN_ACTIVE:-0}" == 1 ]] || lease_train_begin "$head"
  lease_tx <<SQL || return 2
.bail on
BEGIN IMMEDIATE;
$views
INSERT INTO _lp_guard SELECT CASE WHEN (SELECT count(*) FROM train
 WHERE id='$(lease_q "$LEASE_TRAIN_ID")' AND resource='deploy:selfhost'
 AND target_sha='$head' AND status='building' AND executor_pid=$$
 AND owner='$(lease_q "$owner")')=1 THEN 1 ELSE 0 END;
$bind
COMMIT;
SQL
  lease_inflight_train_allowed "$LEASE_TRAIN_ID" "$head" || return 2
  ALLOW_INFLIGHT=1
  log "  --allow-inflight: adopted exact-source registered permission; 用户 11:48 授权个人版不等在途请求"
}

# OCV5-513 / OCV5-854: tiered idle gate (delegates to dual-slot lib when loaded).
cutover_wait_for_user_idle() {
  if declare -F selfhost_cutover_wait_for_safe_window >/dev/null 2>&1; then
    selfhost_cutover_wait_for_safe_window
    return $?
  fi
  local counts started=$SECONDS deadline=$((SECONDS + 600))
  if [[ "${ALLOW_INFLIGHT:-0}" == 1 ]]; then
    [[ "${PG_DB:-}" == openclaude_v5_selfhost ]] || { cutover_clog "  ✗ --allow-inflight 仅用于 selfhost"; return 1; }
    if [[ "$DRY" != 1 ]]; then
      if ! lease_train_load_lib || ! lease_inflight_train_allowed "${LEASE_TRAIN_ID:-}" "${LEASE_TARGET_SHA:-}"; then
        cutover_clog "  ✗ --allow-inflight 缺少正式列车的精确源授权;拒绝切换"; return 1
      fi
    fi
    cutover_clog "  --allow-inflight: 跳过个人版600s空闲/在途检查;用户已接受在途回合可能中断"; return 0
  fi
  if [[ "$DRY" == 1 ]]; then
    cutover_clog "  [dry-run] 切换前等待全部用户回合结束(只读,最多 600s;不查询数据库)"; return 0
  fi
  while :; do
    if ! counts="$(psql_as_postgres -d "dbname=$PG_DB connect_timeout=5" -qAt -c "
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SELECT
  (SELECT count(*) FROM turn_dispatches WHERE status IN ('admitted','accepted','rejecting')),
  (SELECT count(*) FROM request_finalize_journal j
   WHERE j.state NOT IN ('aborted','committed') AND NOT EXISTS (
     SELECT 1 FROM turn_dispatches d WHERE d.dispatch_id=j.dispatch_id
       AND d.status='terminal' AND d.terminal_at IS NOT NULL));
COMMIT;")"; then
      cutover_clog "  ✗ 无法只读确认用户空闲;拒绝切换,旧 master 继续运行"; return 1
    fi
    if [[ ! "$counts" =~ ^[0-9]+\|[0-9]+$ ]]; then
      cutover_clog "  ✗ 空闲查询结果无效;拒绝切换,旧 master 继续运行"; return 1
    fi
    cutover_clog "  idle snapshot UTC=$(date -u +%FT%TZ) open_dispatches=${counts%|*} unclassified_journals=${counts#*|} elapsed=$((SECONDS - started))s"
    [[ "$counts" == '0|0' ]] && return 0
    if (( SECONDS >= deadline )); then
      cutover_clog "  ✗ 等待空闲 600s 超时;拒绝切换,旧 master 继续运行"; return 1
    fi
    sleep 5
  done
}

REMOTE_V4_CUTOVER_DRAINED=0

remote_v4_cutover_reopen() {
  local sock rc=0
  if declare -F selfhost_master_active_drain_sock >/dev/null 2>&1; then sock="$(selfhost_master_active_drain_sock)"; else sock="${OC_REMOTE_V4_DRAIN_SOCKET:-/run/openclaude-v5-selfhost/remote-v4-drain.sock}"; fi
  if [[ "${DRY:-0}" == 1 ]]; then
    REMOTE_V4_CUTOVER_DRAINED=0
    return 0
  fi
  if [[ ! -S "$sock" ]]; then
    if [[ "${REMOTE_V4_CUTOVER_DRAINED:-0}" == 1 ]]; then
      cutover_clog "  ✗ remote-v4 reopen 失败: drain socket 缺失 ($sock)"
      return 1
    fi
    REMOTE_V4_CUTOVER_DRAINED=0
    return 0
  fi
  bash "$SCRIPT_DIR/agent-remote/drain-remote-v4.sh" --reopen --socket "$sock" >/dev/null 2>&1 || rc=$?
  if (( rc == 0 )); then
    REMOTE_V4_CUTOVER_DRAINED=0
    return 0
  fi
  if (( rc == 75 && ${REMOTE_V4_CUTOVER_DRAINED:-0} == 0 )); then
    return 0
  fi
  cutover_clog "  ✗ remote-v4 reopen 失败 (sock=$sock rc=$rc)"
  return 1
}

# OCV5-749 AC-5 / OCV5-854: R1 generation cutover drain fence (slot-aware socket).
remote_v4_cutover_drain() {
  local sock
  if declare -F selfhost_master_active_drain_sock >/dev/null 2>&1; then sock="$(selfhost_master_active_drain_sock)"; else sock="${OC_REMOTE_V4_DRAIN_SOCKET:-/run/openclaude-v5-selfhost/remote-v4-drain.sock}"; fi
  local timeout_ms="${OC_REMOTE_V4_DRAIN_TIMEOUT_MS:-600000}"
  local run_id="${LEASE_TRAIN_ID:-cutover-$$}" out rc=0 v4_active has_version
  if [[ "${ALLOW_INFLIGHT:-0}" == 1 ]]; then
    return 0
  fi
  if [[ "${DRY:-0}" == 1 ]]; then
    cutover_clog "  [dry-run] R1 远端驱动池排空闸门 ($sock, timeout=${timeout_ms}ms)"
    return 0
  fi
  out="$(bash "$SCRIPT_DIR/agent-remote/drain-remote-v4.sh" \
    --drain --socket "$sock" --timeout-ms "$timeout_ms" --release-run-id "$run_id" 2>&1)" || rc=$?
  if [[ "$rc" == 0 ]]; then
    REMOTE_V4_CUTOVER_DRAINED=1
    cutover_clog "  remote-v4 drain ok: $out"
    return 0
  fi
  if [[ "$rc" == 75 ]]; then
    # PostgreSQL resolves column names even in an unselected CASE branch. Check
    # the schema separately: on the first v4 release this runs before 0339.
    if ! has_version="$(psql_as_postgres -d "dbname=$PG_DB connect_timeout=5" -qAt -c "
SELECT EXISTS (
  SELECT 1 FROM information_schema.columns
   WHERE table_schema='public' AND table_name='remote_agent_bindings' AND column_name='remote_protocol_version'
)::text;" 2>/dev/null)"; then
      cutover_clog "  ✗ remote-v4 schema 查询失败;拒绝切流"
      return 1
    fi
    case "$has_version" in
      false) v4_active=0 ;;
      true)
        if ! v4_active="$(psql_as_postgres -d "dbname=$PG_DB connect_timeout=5" -qAt -c "
SELECT count(*)::text FROM public.remote_agent_bindings
 WHERE remote_protocol_version=4 AND state<>'released';" 2>/dev/null)"; then
          cutover_clog "  ✗ remote-v4 绑定计数查询失败;拒绝切流"
          return 1
        fi
        ;;
      *) cutover_clog "  ✗ remote-v4 schema 查询结果无效;拒绝切流"; return 1 ;;
    esac
    if [[ "$v4_active" == "0" ]]; then
      cutover_clog "  remote-v4 drain socket absent ($sock); active_v4_bindings=0,继续切流"
      return 0
    fi
    cutover_clog "  ✗ remote-v4 drain socket 缺失但存在活跃 v4 绑定 ($v4_active);拒绝切流"
    return 1
  fi
  # Drain request was attempted against an existing socket and timed out or lost ACK:
  # admissions may already be closed on old Master, so require explicit reopen success.
  REMOTE_V4_CUTOVER_DRAINED=1
  cutover_clog "  ✗ remote-v4 排空超时或失败 (rc=$rc): $out;中止切流,不强杀在途回合"
  return 1
}
