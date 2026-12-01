#!/usr/bin/env bash
# v5-migration-claim.sh — 开写迁移之前先「申领」编号(只读)。
#
# 默认模式(0357+ 时间戳迁移时代):
#   只读扫描 canonical、本地全部 worktree(含未提交/未跟踪文件)与远端分支,给出一个
#   14 位 UTC 时间戳建议号 `YYYYMMDDHHMMSS` (`20\d{12}`),若同秒已存在占号则自动 +1s。
#   注意: 本工具仅做**只读快照建议**,不是原子预留锁;同一秒内并发调用且尚未落盘时可能
#   拿到相同建议号。最终唯一性由 CI (`scripts/check-migration-order.ts` R2) 与 runner
#   (`packages/commercial/src/db/migrate.ts` 目录前缀去重门)共同 fail-closed 强校验;
#   若合入前发生撞号,重跑本脚本重选一个新时间戳即可。
#
# 历史查询模式(`--legacy-seq`):
#   仅用于核查 0001..0356 冻结历史号段的占号情况(不再用于新迁移开号)。
#
# 只读:只跑 git ls-tree / ls,不改任何文件、不 fetch 写引用(除非 --fetch)。
#
# 用法:
#   scripts/v5-migration-claim.sh                   # 默认:生成唯一 14 位 UTC 时间戳
#   scripts/v5-migration-claim.sh --fetch           # 先 git fetch,再扫(跨机器协作时用)
#   scripts/v5-migration-claim.sh --legacy-seq      # 仅查历史 4 位号占号表
#   BRANCH_SCAN_LIMIT=40 scripts/v5-migration-claim.sh

set -euo pipefail

CANONICAL_REF="${CANONICAL_REF:-origin/feat/v5-aurora-rewrite}"
BRANCH_SCAN_LIMIT="${BRANCH_SCAN_LIMIT:-0}"
MIG_DIR="packages/commercial/src/db/migrations"

DO_FETCH=0
LEGACY_SEQ=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --fetch)
      DO_FETCH=1
      shift
      ;;
    --legacy-seq)
      LEGACY_SEQ=1
      shift
      ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "✗ 未知参数: $1 (支持 --fetch / --legacy-seq / --help)" >&2
      exit 2
      ;;
  esac
done

cd "$(git rev-parse --show-toplevel)"

if [ "$DO_FETCH" = "1" ]; then
  echo "fetching origin ..." >&2
  git fetch origin -q
fi

format_utc_ts() {
  local epoch="$1"
  date -u -d "@$epoch" +%Y%m%d%H%M%S 2>/dev/null || date -u -r "$epoch" +%Y%m%d%H%M%S
}

versions_in_ref() {
  git ls-tree --name-only "$1" "$MIG_DIR/" 2>/dev/null |
    sed -En "s#^$MIG_DIR/(([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*)\.sql\$#\1#p"
}

legacy_versions_in_ref() {
  versions_in_ref "$1" | grep -E '^[0-9]{4}_' || true
}

CANON_ALL="$(versions_in_ref "$CANONICAL_REF" | sort)"
if [ -z "$CANON_ALL" ]; then
  echo "✗ 读不到 $CANONICAL_REF 的迁移目录;先 git fetch,或用 CANONICAL_REF= 指定正确的 canonical。" >&2
  exit 2
fi
CANON_MAX="$(printf '%s\n' "$CANON_ALL" | tail -1)"

TMP="$(mktemp)"
TAKEN_TS_FILE="$(mktemp)"
trap 'rm -f "$TMP" "$TAKEN_TS_FILE"' EXIT

# 收集 canonical 中的 14 位时间戳前缀(用于同秒防重)
printf '%s\n' "$CANON_ALL" | sed -En 's/^(20[0-9]{12})_.*/\1/p' >> "$TAKEN_TS_FILE"

if [ "$LEGACY_SEQ" = "1" ]; then
  CANON_LEGACY_MAX="$(legacy_versions_in_ref "$CANONICAL_REF" | sort | tail -1)"
  if [ -z "$CANON_LEGACY_MAX" ]; then
    echo "✗ $CANONICAL_REF 中未找到 4 位历史迁移。" >&2
    exit 2
  fi
  CANON_NUM="${CANON_LEGACY_MAX:0:4}"

  echo "canonical($CANONICAL_REF) 最高 4 位历史迁移号: $CANON_LEGACY_MAX"
  echo "(注意: --legacy-seq 仅用于查询历史号;新迁移请直接运行不带参数的 scripts/v5-migration-claim.sh 获取 14 位 UTC 时间戳)"
  echo
  echo "占号表(高于 canonical 4 位最高号的在途 4 位编号):"

  git worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r wt; do
    [ -d "$wt/$MIG_DIR" ] || continue
    br="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
    ls "$wt/$MIG_DIR" 2>/dev/null |
      sed -En 's#^([0-9]{4}_[a-z0-9][a-z0-9_]*)\.sql$#\1#p' |
      while read -r v; do
        if [ "$v" \> "$CANON_LEGACY_MAX" ]; then
          printf '%s\tworktree %s [%s]\n' "$v" "$(basename "$wt")" "$br"
        fi
      done
  done >> "$TMP"

  SCAN_ARGS=(--sort=-committerdate --format='%(refname:short)' refs/remotes/origin)
  if [ "$BRANCH_SCAN_LIMIT" -gt 0 ] 2>/dev/null; then
    SCAN_ARGS=(--count="$BRANCH_SCAN_LIMIT" "${SCAN_ARGS[@]}")
    echo "  (注意:BRANCH_SCAN_LIMIT=$BRANCH_SCAN_LIMIT,只扫了最近 $BRANCH_SCAN_LIMIT 支远端分支)" >&2
  fi
  git for-each-ref "${SCAN_ARGS[@]}" | while read -r br; do
    legacy_versions_in_ref "$br" | while read -r v; do
      if [ "$v" \> "$CANON_LEGACY_MAX" ]; then
        printf '%s\tremote %s\n' "$v" "$br"
      fi
    done
  done >> "$TMP"

  if [ -s "$TMP" ]; then
    sort -u "$TMP" | awk -F'\t' '{ if ($1 != last) { printf "  %-34s %s\n", $1, $2; last=$1 } else printf "  %-34s %s\n", "", $2 }'
  else
    echo "  (无)"
  fi

  TAKEN_MAX="$(cut -f1 "$TMP" | sort | tail -1)"
  BASE_NUM="$CANON_NUM"
  [ -n "$TAKEN_MAX" ] && BASE_NUM="${TAKEN_MAX:0:4}"
  NEXT="$(printf '%04d' $((10#$BASE_NUM + 1)))"

  echo
  echo "历史 4 位参考下一号(仅供参考,新迁移请改用 14 位时间戳): $NEXT"
  exit 0
fi

echo "canonical($CANONICAL_REF) 最高迁移版本: $CANON_MAX"
echo
echo "在途迁移表(高于 canonical 或 14 位时间戳在途迁移):"

# a) 各 worktree 的工作区(含未提交/未跟踪的新文件)
git worktree list --porcelain | awk '/^worktree /{print $2}' | while read -r wt; do
  [ -d "$wt/$MIG_DIR" ] || continue
  br="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
  ls "$wt/$MIG_DIR" 2>/dev/null |
    sed -En 's#^(([0-9]{4}|20[0-9]{12})_[a-z0-9][a-z0-9_]*)\.sql$#\1#p' |
    while read -r v; do
      if [[ "$v" =~ ^20[0-9]{12}_ ]]; then
        printf '%s\n' "${v%%_*}" >> "$TAKEN_TS_FILE"
      fi
      if [ "$v" \> "$CANON_MAX" ]; then
        printf '%s\tworktree %s [%s]\n' "$v" "$(basename "$wt")" "$br"
      fi
    done
done >> "$TMP"

# b) 远端分支(已 push 但 worktree 已删的情况)
SCAN_ARGS=(--sort=-committerdate --format='%(refname:short)' refs/remotes/origin)
if [ "$BRANCH_SCAN_LIMIT" -gt 0 ] 2>/dev/null; then
  SCAN_ARGS=(--count="$BRANCH_SCAN_LIMIT" "${SCAN_ARGS[@]}")
  echo "  (注意:BRANCH_SCAN_LIMIT=$BRANCH_SCAN_LIMIT,只扫了最近 $BRANCH_SCAN_LIMIT 支远端分支)" >&2
fi
git for-each-ref "${SCAN_ARGS[@]}" | while read -r br; do
  versions_in_ref "$br" | while read -r v; do
    if [[ "$v" =~ ^20[0-9]{12}_ ]]; then
      printf '%s\n' "${v%%_*}" >> "$TAKEN_TS_FILE"
    fi
    if [ "$v" \> "$CANON_MAX" ]; then
      printf '%s\tremote %s\n' "$v" "$br"
    fi
  done
done >> "$TMP"

if [ -s "$TMP" ]; then
  sort -u "$TMP" | awk -F'\t' '{ if ($1 != last) { printf "  %-42s %s\n", $1, $2; last=$1 } else printf "  %-42s %s\n", "", $2 }'
else
  echo "  (无)"
fi

sort -u "$TAKEN_TS_FILE" -o "$TAKEN_TS_FILE"

EPOCH="$(date -u +%s)"
CANDIDATE="$(format_utc_ts "$EPOCH")"
BUMPED=0
while grep -Fxq "$CANDIDATE" "$TAKEN_TS_FILE"; do
  EPOCH=$((EPOCH + 1))
  CANDIDATE="$(format_utc_ts "$EPOCH")"
  BUMPED=$((BUMPED + 1))
done

echo
echo "建议时间戳(只读快照建议,非原子预留): $CANDIDATE"
echo "  示例文件名: ${MIG_DIR}/${CANDIDATE}_<snake_case_slug>.sql"
if [ "$BUMPED" -gt 0 ]; then
  echo "  (检测到同秒占号,已自动 +${BUMPED}s 避重)"
fi
echo "  提示: 本工具为只读建议号而非原子预留;最终前缀唯一性由 CI (check-migration-order.ts R2) 与"
echo "        migrate.ts runner 共同 fail-closed 强制校验。如并行合入撞号,重跑本脚本重选时间戳即可。"
echo "        仅当本迁移 SQL 存在真实前置表/列依赖时,在文件头声明 \`-- order-dependency: <前置迁移 version>\`,"
echo "        并在 deploy/v5/release-metadata.json 登记。"
