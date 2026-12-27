#!/usr/bin/env bash
# OpenClaude Site DB Pool — one-time bootstrap for an empty, dedicated node.
# Requires /usr/bin/python3 before installation. Completed reruns are read-only
# no-ops; never use bootstrap to identify, repair or upgrade an existing server.
# Turns a fresh Ubuntu 22.04/24.04 or Debian 12 server into a standardized
# Site DB Pool member running:
#   - PostgreSQL 16 (loopback 127.0.0.1:5432, auto-tuned for host RAM)
#   - PgBouncer (loopback 127.0.0.1:6432, transaction pooling + dynamic auth_query)
#   - Node.js 20 LTS + site-db-agent.mjs (TLS on 18990, HMAC-SHA256 authenticated)
#   - rclone + systemd 6h backup timer (ready for Google Drive 30T crypt or R2)
#   - UFW firewall allowlisting only control-plane & Edge IPs for agent port
#
# Usage (run as root on target node):
#   NODE_NAME="hk-bohe-01" REGION="hk" AGENT_SECRET="<64-hex>" \
#   ALLOW_IPS="38.55.252.217,101.96.199.155,186.244.238.121" \
#   PUBLIC_IP="64.90.11.24" bash site-db-host-bootstrap.sh

set -euo pipefail

if (( EUID != 0 )); then
  echo "ERROR: must run as root" >&2
  exit 1
fi

# Before creating directories, generating secrets or installing anything.
# Fixed root, isolated interpreter, no bytecode writes and no force override.
if ! BOOTSTRAP_STATE=$(/usr/bin/python3 -I -S -B -c '
from pathlib import Path
import stat

def present(path):
    try:
        path.lstat()
        return True
    except FileNotFoundError:
        return False

def bootstrap_state(root):
    marker = root / "etc/openclaude-site-db/.bootstrap-complete-v1"
    if present(marker):
        for p in (marker, marker.parent / "agent.env",
                  root / "etc/systemd/system/openclaude-site-db-agent.service",
                  root / "etc/postgresql/16/main/conf.d/99-openclaude-site-db.conf",
                  root / "etc/pgbouncer/pgbouncer.ini"):
            if not stat.S_ISREG(p.lstat().st_mode):
                return "partial"
        return "initialized"
    if (root / "proc/1/comm").read_text().strip() != "systemd":
        return "not a dedicated system"
    # Include stopped services, partial installs and dangling links.
    for name in (
        "etc/postgresql", "etc/postgresql-common", "var/lib/postgresql", "usr/lib/postgresql",
        "etc/pgbouncer", "var/lib/pgsql", "run/postgresql", "etc/apt/sources.list.d/pgdg.list",
        "etc/ufw", "etc/default/ufw", "etc/iptables", "etc/nftables.conf", "etc/nftables.d",
        "etc/firewalld", "etc/netfilter-persistent", "etc/shorewall",
        "var/lib/docker", "var/lib/kubelet", "var/lib/mysql", "var/lib/redis", "etc/nginx",
        ".dockerenv", "run/.containerenv",
    ):
        if present(root / name):
            return "existing service or firewall"
    for directory in ("etc", "var/lib", "etc/systemd/system", "usr/lib/systemd/system"):
        if any(p.name.startswith(("openclaude", "oc-v5-", "postgresql", "pgbouncer"))
               for p in (root / directory).iterdir()):
            return "existing control plane or database"
    # A pre-staged bundle is allowed, a shared application tree is not.
    app = root / "opt/openclaude"
    for directory, only in ((app, "site-db-agent"), (app / "site-db-agent", "site-db-agent.mjs")):
        if present(directory) and (directory.is_symlink() or
                any(p.name != only or p.is_symlink() for p in directory.iterdir())):
            return "existing application tree"
    bundle = app / "site-db-agent/site-db-agent.mjs"
    if present(bundle) and not stat.S_ISREG(bundle.lstat().st_mode):
        return "unexpected agent bundle"
    # Kernel firewall state can exist even without persistent config.
    if not (root / "sys/module").is_dir() or present(root / "sys/module/nf_tables"):
        return "cannot prove empty nftables"
    for name in ("ip_tables_names", "ip6_tables_names"):
        file = root / "proc/net" / name
        if present(file) and file.read_text().strip():
            return "existing iptables tables"
    for name in ("tcp", "tcp6"):
        lines = (root / "proc/net" / name).read_text().splitlines()
        if "local_address" not in lines[0]:
            return "unknown TCP state"
        for line in lines[1:]:
            fields = line.split()
            if fields[3] == "0A" and int(fields[1].split(":")[1], 16) not in (22, 53):
                return "existing service listener"
    return "fresh"

print(bootstrap_state(Path("/")))
'); then
  echo "ERROR: cannot establish fresh node state; no changes made" >&2
  exit 1
fi
case "$BOOTSTRAP_STATE" in
  fresh) ;;
  initialized) echo "Already bootstrapped; no changes made (not a health check)."; exit 0 ;;
  *) echo "ERROR: fresh dedicated node required ($BOOTSTRAP_STATE); no changes made" >&2; exit 1 ;;
esac

NODE_NAME="${NODE_NAME:-$(hostname)}"
REGION="${REGION:-default}"
AGENT_PORT="${AGENT_PORT:-18990}"
AGENT_SECRET="${AGENT_SECRET:-}"
ALLOW_IPS="${ALLOW_IPS:-}"
PUBLIC_IP="${PUBLIC_IP:-}"
TLS_DOMAIN="${TLS_DOMAIN:-}"
RCLONE_REMOTE="${RCLONE_REMOTE:-}"

CONFIG_DIR="/etc/openclaude-site-db"
INSTALL_DIR="/opt/openclaude/site-db-agent"
DATA_DIR="/var/lib/openclaude-site-db"
ENV_FILE="${CONFIG_DIR}/agent.env"

# Atomic first-write fence: a competing bootstrap cannot reuse this directory.
mkdir -m 700 "$CONFIG_DIR"
mkdir -m 700 "$DATA_DIR"
mkdir -p "$INSTALL_DIR"
AGENT_SECRET="${AGENT_SECRET:-${OC_SITEDB_AGENT_SECRET:-$(openssl rand -hex 32)}}"
PG_ADMIN_PASSWORD="${OC_SITEDB_PG_ADMIN_PASSWORD:-$(openssl rand -hex 24)}"
PGBOUNCER_AUTH_PASSWORD="${OC_SITEDB_PGBOUNCER_AUTH_PASSWORD:-$(openssl rand -hex 24)}"

export DEBIAN_FRONTEND=noninteractive

echo "=== [1/7] Install base packages, PostgreSQL 16 (PGDG), PgBouncer, rclone, Node 20 ==="
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates curl gnupg lsb-release openssl ufw zstd rclone python3

CODENAME=$(lsb_release -cs)
if [ ! -f /etc/apt/sources.list.d/pgdg.list ]; then
  install -d /usr/share/postgresql-common/pgdg
  curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg
  echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] https://apt.postgresql.org/pub/repos/apt ${CODENAME}-pgdg main" \
    > /etc/apt/sources.list.d/pgdg.list
fi

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/^v//' | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
fi

apt-get update -y
apt-get install -y postgresql-16 postgresql-client-16 pgbouncer nodejs

echo "=== [2/7] Tune PostgreSQL 16 (loopback only, RAM-proportional cache) ==="
TOTAL_RAM_MB=$(awk '/MemTotal:/ {print int($2/1024)}' /proc/meminfo)
SHARED_BUFFERS_MB=$(( TOTAL_RAM_MB / 4 ))
[ "$SHARED_BUFFERS_MB" -lt 256 ] && SHARED_BUFFERS_MB=256
[ "$SHARED_BUFFERS_MB" -gt 4096 ] && SHARED_BUFFERS_MB=4096
EFF_CACHE_MB=$(( TOTAL_RAM_MB * 3 / 4 ))
[ "$EFF_CACHE_MB" -lt 512 ] && EFF_CACHE_MB=512

PG_CONF_DIR="/etc/postgresql/16/main/conf.d"
mkdir -p "$PG_CONF_DIR"
cat > "${PG_CONF_DIR}/99-openclaude-site-db.conf" <<PGCONF
listen_addresses = '127.0.0.1'
port = 5432
max_connections = 200
shared_buffers = '${SHARED_BUFFERS_MB}MB'
effective_cache_size = '${EFF_CACHE_MB}MB'
work_mem = '8MB'
maintenance_work_mem = '128MB'
password_encryption = 'scram-sha-256'
wal_compression = on
random_page_cost = 1.1
effective_io_concurrency = 200
log_min_duration_statement = 2000
PGCONF

systemctl enable --now postgresql
systemctl restart postgresql

echo "=== [3/7] Provision PG admin role & PgBouncer dynamic auth_query ==="
su - postgres -c "psql -v ON_ERROR_STOP=1" <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oc_sitedb_admin') THEN
    CREATE ROLE oc_sitedb_admin WITH LOGIN SUPERUSER PASSWORD '${PG_ADMIN_PASSWORD}';
  ELSE
    ALTER ROLE oc_sitedb_admin WITH SUPERUSER PASSWORD '${PG_ADMIN_PASSWORD}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgbouncer_auth') THEN
    CREATE ROLE pgbouncer_auth WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${PGBOUNCER_AUTH_PASSWORD}';
  ELSE
    ALTER ROLE pgbouncer_auth WITH PASSWORD '${PGBOUNCER_AUTH_PASSWORD}';
  END IF;
END
\$\$;

CREATE OR REPLACE FUNCTION public.pgbouncer_get_auth(p_usename text)
RETURNS TABLE(usename name, passwd text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS \$fn\$
  SELECT rolname, rolpassword
  FROM pg_catalog.pg_authid
  WHERE rolname = p_usename
    AND rolcanlogin = true
    AND (rolname LIKE 'site\\_u\\_%' ESCAPE '\\' OR rolname = 'oc_sitedb_admin');
\$fn\$;

REVOKE ALL ON FUNCTION public.pgbouncer_get_auth(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pgbouncer_get_auth(text) TO pgbouncer_auth;
SQL

echo "=== [4/7] Configure PgBouncer (transaction pooling on 127.0.0.1:6432) ==="
cat > /etc/pgbouncer/userlist.txt <<ULIST
"pgbouncer_auth" "${PGBOUNCER_AUTH_PASSWORD}"
ULIST
chown postgres:postgres /etc/pgbouncer/userlist.txt
chmod 600 /etc/pgbouncer/userlist.txt

cat > /etc/pgbouncer/pgbouncer.ini <<PBINI
[databases]
* = host=127.0.0.1 port=5432

[pgbouncer]
listen_addr = 127.0.0.1
listen_port = 6432
unix_socket_dir = /var/run/postgresql
auth_type = scram-sha-256
auth_file = /etc/pgbouncer/userlist.txt
auth_user = pgbouncer_auth
auth_dbname = postgres
auth_query = SELECT usename, passwd FROM public.pgbouncer_get_auth(\$1)
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 20
reserve_pool_size = 5
max_db_connections = 50
server_idle_timeout = 60
ignore_startup_parameters = extra_float_digits
admin_users = oc_sitedb_admin
logfile = /var/log/postgresql/pgbouncer.log
pidfile = /var/run/postgresql/pgbouncer.pid
PBINI
chown postgres:postgres /etc/pgbouncer/pgbouncer.ini
chmod 640 /etc/pgbouncer/pgbouncer.ini

systemctl enable --now pgbouncer
systemctl restart pgbouncer

echo "=== [5/7] Generate node TLS certificate (ECDSA P-256) & write agent.env ==="
TLS_CERT="${CONFIG_DIR}/tls.crt"
TLS_KEY="${CONFIG_DIR}/tls.key"
if [ ! -f "$TLS_CERT" ] || [ ! -f "$TLS_KEY" ]; then
  SAN_ENTRIES="IP:127.0.0.1"
  [ -n "$PUBLIC_IP" ] && SAN_ENTRIES="${SAN_ENTRIES},IP:${PUBLIC_IP}"
  [ -n "$TLS_DOMAIN" ] && SAN_ENTRIES="${SAN_ENTRIES},DNS:${TLS_DOMAIN}"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -nodes -days 3650 \
    -subj "/CN=${TLS_DOMAIN:-${PUBLIC_IP:-${NODE_NAME}}}" \
    -addext "subjectAltName=${SAN_ENTRIES}" \
    -keyout "$TLS_KEY" -out "$TLS_CERT"
  chmod 600 "$TLS_KEY"
  chmod 644 "$TLS_CERT"
fi

cat > "$ENV_FILE" <<ENVEOF
OC_SITEDB_NODE_NAME=${NODE_NAME}
OC_SITEDB_REGION=${REGION}
OC_SITEDB_AGENT_BIND=0.0.0.0
OC_SITEDB_AGENT_PORT=${AGENT_PORT}
OC_SITEDB_AGENT_SECRET=${AGENT_SECRET}
OC_SITEDB_DATA_DIR=${DATA_DIR}
OC_SITEDB_PG_HOST=127.0.0.1
OC_SITEDB_PG_PORT=5432
OC_SITEDB_PG_ADMIN_USER=oc_sitedb_admin
OC_SITEDB_PG_ADMIN_PASSWORD=${PG_ADMIN_PASSWORD}
OC_SITEDB_PGBOUNCER_HOST=127.0.0.1
OC_SITEDB_PGBOUNCER_PORT=6432
OC_SITEDB_PGBOUNCER_AUTH_PASSWORD=${PGBOUNCER_AUTH_PASSWORD}
OC_SITEDB_TLS_CERT=${TLS_CERT}
OC_SITEDB_TLS_KEY=${TLS_KEY}
OC_SITEDB_BACKUP_SCRIPT=/usr/local/bin/oc-site-db-backup.sh
OC_SITEDB_BACKUP_STATUS=${DATA_DIR}/backup-status.json
OC_SITEDB_RCLONE_CONF=${CONFIG_DIR}/rclone.conf
OC_SITEDB_RCLONE_REMOTE=${RCLONE_REMOTE}
OC_SITEDB_LOCAL_RETAIN_DAYS=3
OC_SITEDB_REMOTE_RETAIN_DAYS=30
ENVEOF
chmod 600 "$ENV_FILE"

echo "=== [6/7] Install systemd units for site-db-agent & 6h backup timer ==="
cat > /etc/systemd/system/openclaude-site-db-agent.service <<UNIT
[Unit]
Description=OpenClaude Site DB Pool Agent
After=network-online.target postgresql.service pgbouncer.service
Wants=network-online.target postgresql.service pgbouncer.service

[Service]
Type=simple
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/node ${INSTALL_DIR}/site-db-agent.mjs
Restart=always
RestartSec=2
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=${DATA_DIR} /tmp

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/openclaude-site-db-backup.service <<BUNIT
[Unit]
Description=OpenClaude Site DB Pool Backup Runner
After=postgresql.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/oc-site-db-backup.sh
BUNIT

cat > /etc/systemd/system/openclaude-site-db-backup.timer <<BTIMER
[Unit]
Description=OpenClaude Site DB Pool Backup Timer (every 6h)

[Timer]
OnCalendar=*-*-* 00/6:15:00 UTC
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
BTIMER

systemctl daemon-reload
systemctl enable --now openclaude-site-db-backup.timer

if [ -f "${INSTALL_DIR}/site-db-agent.mjs" ]; then
  systemctl enable --now openclaude-site-db-agent.service
  systemctl restart openclaude-site-db-agent.service
fi

echo "=== [7/7] Configure UFW firewall (allow SSH + allowlisted control/edge IPs only) ==="
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp comment 'SSH'
if [ -n "$ALLOW_IPS" ]; then
  IFS=',' read -ra IPS <<< "$ALLOW_IPS"
  for ip in "${IPS[@]}"; do
    ip_trim=$(echo "$ip" | xargs)
    [ -z "$ip_trim" ] && continue
    ufw allow from "$ip_trim" to any port "$AGENT_PORT" proto tcp comment 'OpenClaude SiteDB Pool'
  done
fi
ufw --force enable
ufw status verbose

TLS_FINGERPRINT=$(openssl x509 -in "$TLS_CERT" -noout -fingerprint -sha256 | cut -d= -f2)
: > "$CONFIG_DIR/.bootstrap-complete-v1"
echo "=== BOOTSTRAP COMPLETE ==="
echo "NODE_NAME=${NODE_NAME}"
echo "REGION=${REGION}"
echo "AGENT_PORT=${AGENT_PORT}"
echo "TLS_SHA256=${TLS_FINGERPRINT}"
