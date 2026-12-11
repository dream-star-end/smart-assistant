#!/usr/bin/env bash
# OpenClaude Site DB Pool — Standardized per-node PostgreSQL backup script.
# Dumps every isolated `site_*` database via pg_dump -Fc, archives to local rolling
# storage, and syncs to an encrypted rclone remote (e.g. Google Drive 30T via rclone crypt
# or Cloudflare R2) when configured. Writes structured status to backup-status.json.

set -euo pipefail

ENV_FILE="${OC_SITEDB_ENV_FILE:-/etc/openclaude-site-db/agent.env}"
if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

NODE_NAME="${OC_SITEDB_NODE_NAME:-$(hostname)}"
DATA_DIR="${OC_SITEDB_DATA_DIR:-/var/lib/openclaude-site-db}"
LOCAL_BACKUP_DIR="${OC_SITEDB_LOCAL_BACKUP_DIR:-${DATA_DIR}/backups}"
STATUS_PATH="${OC_SITEDB_BACKUP_STATUS:-${DATA_DIR}/backup-status.json}"
RCLONE_CONF="${OC_SITEDB_RCLONE_CONF:-/etc/openclaude-site-db/rclone.conf}"
RCLONE_REMOTE="${OC_SITEDB_RCLONE_REMOTE:-}"
LOCAL_RETAIN_DAYS="${OC_SITEDB_LOCAL_RETAIN_DAYS:-3}"
REMOTE_RETAIN_DAYS="${OC_SITEDB_REMOTE_RETAIN_DAYS:-30}"

PG_HOST="${OC_SITEDB_PG_HOST:-127.0.0.1}"
PG_PORT="${OC_SITEDB_PG_PORT:-5432}"
PG_USER="${OC_SITEDB_PG_ADMIN_USER:-oc_sitedb_admin}"
export PGPASSWORD="${OC_SITEDB_PG_ADMIN_PASSWORD:-}"

mkdir -p "$LOCAL_BACKUP_DIR"
chmod 700 "$LOCAL_BACKUP_DIR"

STARTED_MS=$(date +%s%3N)
TS_UTC=$(date -u +%Y%m%dT%H%M%SZ)
RUN_DIR="${LOCAL_BACKUP_DIR}/${TS_UTC}"
mkdir -p "$RUN_DIR"

REMOTE_CONFIGURED=false
if [ -n "$RCLONE_REMOTE" ] && [ -f "$RCLONE_CONF" ]; then
  REMOTE_CONFIGURED=true
fi

write_status() {
  local ok_bool="$1"
  local db_count="$2"
  local total_bytes="$3"
  local err_msg="$4"
  local ended_ms
  ended_ms=$(date +%s%3N)
  local dur_ms=$(( ended_ms - STARTED_MS ))
  local now_iso
  now_iso=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  local tmp_file="${STATUS_PATH}.tmp.$$"
  python3 - "$tmp_file" "$now_iso" "$ok_bool" "$REMOTE_CONFIGURED" "$RCLONE_REMOTE" "$db_count" "$total_bytes" "$dur_ms" "$err_msg" <<'PY'
import json, sys
out, now_iso, ok_s, rem_s, rem_target, cnt, total_b, dur_ms, err = sys.argv[1:]
payload = {
    "lastRunAt": now_iso,
    "ok": ok_s == "true",
    "remoteConfigured": rem_s == "true",
    "remoteTarget": rem_target or None,
    "databaseCount": int(cnt),
    "totalDumpBytes": int(total_b),
    "durationMs": int(dur_ms),
    "error": err or None,
}
with open(out, "w", encoding="utf-8") as fh:
    json.dump(payload, fh, ensure_ascii=False, indent=2)
PY
  mv -f "$tmp_file" "$STATUS_PATH"
}

DB_COUNT=0
TOTAL_BYTES=0
FAIL_ERR=""

on_err() {
  local rc=$?
  if [ -z "$FAIL_ERR" ]; then
    FAIL_ERR="backup exited with code ${rc}"
  fi
  write_status "false" "$DB_COUNT" "$TOTAL_BYTES" "$FAIL_ERR"
  exit "$rc"
}
trap on_err ERR

mapfile -t SITE_DBS < <(
  psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d postgres -Atc \
    "SELECT datname FROM pg_database WHERE datname LIKE 'site\\_%' ESCAPE '\\' ORDER BY datname"
)

MANIFEST="${RUN_DIR}/manifest.sha256"
: > "$MANIFEST"

for db in "${SITE_DBS[@]}"; do
  [ -z "$db" ] && continue
  out_file="${RUN_DIR}/${db}.dump"
  pg_dump \
    --format=custom \
    --compress=6 \
    --no-owner \
    --no-privileges \
    -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" \
    "$db" > "$out_file"
  sz=$(stat -c%s "$out_file")
  sha256sum "$out_file" | awk -v name="${db}.dump" '{print $1 "  " name}' >> "$MANIFEST"
  DB_COUNT=$((DB_COUNT + 1))
  TOTAL_BYTES=$((TOTAL_BYTES + sz))
done

# Pack snapshot directory into a single archive for Google Drive API friendliness (avoids per-file rate limits)
ARCHIVE_FILE="${LOCAL_BACKUP_DIR}/${NODE_NAME}-${TS_UTC}.tar"
tar -cf "$ARCHIVE_FILE" -C "$LOCAL_BACKUP_DIR" "$TS_UTC"
rm -rf "$RUN_DIR"

if [ "$REMOTE_CONFIGURED" = "true" ]; then
  REMOTE_DEST="${RCLONE_REMOTE%/}/${NODE_NAME}"
  rclone --config "$RCLONE_CONF" copy "$ARCHIVE_FILE" "$REMOTE_DEST" \
    --tpslimit 4 --transfers 2 --retries 3 --low-level-retries 5
  # Prune remote snapshots older than retention window
  rclone --config "$RCLONE_CONF" delete "$REMOTE_DEST" \
    --min-age "${REMOTE_RETAIN_DAYS}d" --tpslimit 4 || true
fi

# Prune local rolling archives
find "$LOCAL_BACKUP_DIR" -maxdepth 1 -type f -name "${NODE_NAME}-*.tar" -mtime "+${LOCAL_RETAIN_DAYS}" -delete || true

write_status "true" "$DB_COUNT" "$TOTAL_BYTES" ""
echo "[site-db-backup] ok node=${NODE_NAME} dbs=${DB_COUNT} bytes=${TOTAL_BYTES} remote=${REMOTE_CONFIGURED}"
