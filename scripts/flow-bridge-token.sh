#!/usr/bin/env bash
# flow-bridge-token.sh — Google Flow bridge credentials CLI (OCV5-1206).
#
#   flow-bridge-token.sh issue --label <name> [--created-by <actor>]   # new token; prints only id + file path
#   flow-bridge-token.sh list [--active-only]                          # list credentials (no token secrets)
#   flow-bridge-token.sh revoke <id>                                   # revoke credential by id
#
# Optional global/subcommand flags:
#   --env-file <path>    Override env file (default $FLOW_ENV_FILE or /etc/openclaude/commercial-v5-selfhost.env)
#   --token-dir <dir>    Override token output dir (default $FLOW_TOKEN_DIR or /root/ocv5-flow)
#
# Security guarantees:
#   - Token format matches FLOW_TOKEN_RE (^fbr_[A-Za-z0-9_-]{20,200}$): fbr_ + 32 random bytes base64url.
#   - Only sha256(token) is stored in PostgreSQL `flow_bridge_credentials.token_sha256`.
#   - Plaintext token is written once to a root-only 0600 file under $FLOW_TOKEN_DIR (0700) and never echoed.
#   - All SQL values are passed via psql bound variables (:'var') to prevent SQL injection.
#   - DATABASE_URL is read from $FLOW_ENV_FILE and never printed.
#   - For commercial prod (kl-mirror), explicitly pass:
#       FLOW_ENV_FILE=/etc/openclaude/commercial-v5.env scripts/flow-bridge-token.sh ...
set -euo pipefail
set +x

ENV_FILE=${FLOW_ENV_FILE:-/etc/openclaude/commercial-v5-selfhost.env}
TOKEN_DIR=${FLOW_TOKEN_DIR:-/root/ocv5-flow}

die() { echo "flow-bridge-token: $*" >&2; exit 1; }

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

require_value() {
  local flag=$1
  local remaining=$2
  [[ "$remaining" -ge 2 ]] || die "$flag requires a value"
}

db_url() {
  [[ -r "$ENV_FILE" ]] || die "cannot read $ENV_FILE"
  local line url
  line=$(grep -E '^[[:space:]]*(export[[:space:]]+)?DATABASE_URL=' "$ENV_FILE" | tail -n 1 || true)
  [[ -n "$line" ]] || die "DATABASE_URL missing in $ENV_FILE"
  url=${line#*=}
  # Strip leading/trailing whitespace and matching outer quotes.
  url=${url#"${url%%[![:space:]]*}"}
  url=${url%"${url##*[![:space:]]}"}
  if [[ "$url" == \"*\" && "$url" == *\" && ${#url} -ge 2 ]]; then
    url=${url#\"}; url=${url%\"}
  elif [[ "$url" == \'*\' && "$url" == *\' && ${#url} -ge 2 ]]; then
    url=${url#\'}; url=${url%\'}
  fi
  [[ -n "$url" ]] || die "DATABASE_URL empty in $ENV_FILE"
  printf '%s' "$url"
}

psql_q() {
  command -v psql >/dev/null 2>&1 || die "psql not found in PATH"
  local url
  url=$(db_url)
  psql "$url" -X -q -v ON_ERROR_STOP=1 -tA "$@"
}

# Parse optional global flags before the subcommand.
while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      require_value "$1" "$#"
      ENV_FILE=$2
      shift 2
      ;;
    --token-dir)
      require_value "$1" "$#"
      TOKEN_DIR=$2
      shift 2
      ;;
    -h|--help|help)
      usage
      exit 0
      ;;
    *)
      break
      ;;
  esac
done

cmd=${1:-}
shift || true

case "$cmd" in
  issue)
    label=""
    created_by=${SUDO_USER:-${USER:-root}}
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --label)
          require_value "$1" "$#"
          label=$2
          shift 2
          ;;
        --created-by)
          require_value "$1" "$#"
          created_by=$2
          shift 2
          ;;
        --env-file)
          require_value "$1" "$#"
          ENV_FILE=$2
          shift 2
          ;;
        --token-dir)
          require_value "$1" "$#"
          TOKEN_DIR=$2
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "unknown option: $1"
          ;;
      esac
    done
    [[ "$label" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "--label must be 1-64 chars of [A-Za-z0-9._-]"
    [[ "$created_by" =~ ^[A-Za-z0-9._:@-]{1,64}$ ]] || die "--created-by must be 1-64 chars of [A-Za-z0-9._:@-]"
    command -v openssl >/dev/null 2>&1 || die "openssl not found in PATH"
    command -v sha256sum >/dev/null 2>&1 || die "sha256sum not found in PATH"

    umask 077
    mkdir -p "$TOKEN_DIR"
    chmod 700 "$TOKEN_DIR"

    cred_id="fbc_$(openssl rand -hex 8)"
    out="$TOKEN_DIR/bridge-token-$cred_id"
    [[ ! -e "$out" ]] || die "target token file already exists: $out"

    tmp=$(mktemp "$TOKEN_DIR/.issue.XXXXXX")
    trap 'rm -f "${tmp:-}"' EXIT
    chmod 600 "$tmp"

    random=$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')
    [[ "$random" =~ ^[A-Za-z0-9_-]{43}$ ]] || die "token generation failed"
    printf 'fbr_%s' "$random" > "$tmp"
    unset random
    hex=$(sha256sum < "$tmp" | awk '{print $1}')
    [[ "$hex" =~ ^[0-9a-f]{64}$ ]] || die "failed to compute token sha256"

    inserted_id=$(
      psql_q \
        -v id="$cred_id" \
        -v label="$label" \
        -v hex="$hex" \
        -v created_by="$created_by" <<'SQL'
INSERT INTO flow_bridge_credentials (id, label, token_sha256, created_by)
VALUES (:'id', :'label', decode(:'hex', 'hex'), :'created_by')
RETURNING id;
SQL
    )
    [[ "$inserted_id" == "$cred_id" ]] || die "insert failed (unexpected id returned)"

    mv "$tmp" "$out"
    trap - EXIT
    chmod 600 "$out"

    echo "issued credential id=$cred_id label=$label created_by=$created_by"
    echo "token file (owner-only, 0600): $out"
    echo "next: copy token to worker (0600, no echo), verify /hello, then shred/remove $out"
    ;;

  list)
    active_only=0
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --active-only)
          active_only=1
          shift
          ;;
        --env-file)
          require_value "$1" "$#"
          ENV_FILE=$2
          shift 2
          ;;
        --token-dir)
          require_value "$1" "$#"
          TOKEN_DIR=$2
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "unknown option: $1"
          ;;
      esac
    done
    where_clause=""
    if [[ "$active_only" -eq 1 ]]; then
      where_clause="WHERE revoked_at IS NULL"
    fi
    # Columns: id | label | created_by | created_at | revoked_at | last_seen_at | last_bridge_version | last_hostname_hash
    psql_q -F ' | ' -c "SELECT id,
                               COALESCE(NULLIF(label, ''), '-'),
                               COALESCE(created_by, '-'),
                               created_at,
                               COALESCE(revoked_at::text, '-'),
                               COALESCE(last_seen_at::text, '-'),
                               COALESCE(last_bridge_version, '-'),
                               COALESCE(last_hostname_hash, '-')
                          FROM flow_bridge_credentials
                          ${where_clause}
                         ORDER BY created_at, id"
    ;;

  revoke)
    cred_id=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --env-file)
          require_value "$1" "$#"
          ENV_FILE=$2
          shift 2
          ;;
        --token-dir)
          require_value "$1" "$#"
          TOKEN_DIR=$2
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        -*)
          die "unknown option: $1"
          ;;
        *)
          [[ -z "$cred_id" ]] || die "unexpected extra argument: $1"
          cred_id=$1
          shift
          ;;
      esac
    done
    [[ "$cred_id" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "usage: revoke <id> (1-64 chars of [A-Za-z0-9._-])"

    n=$(
      psql_q -v id="$cred_id" <<'SQL'
WITH r AS (
  UPDATE flow_bridge_credentials
     SET revoked_at = NOW()
   WHERE id = :'id' AND revoked_at IS NULL
  RETURNING 1
)
SELECT COUNT(*) FROM r;
SQL
    )
    [[ "$n" =~ ^[0-9]+$ ]] || die "revoke query returned unexpected count"
    if [[ "$n" -eq 0 ]]; then
      echo "revoked 0 credential(s) (id=$cred_id not found or already revoked)"
    else
      echo "revoked $n credential(s) id=$cred_id (master 30s credential cache expires shortly)"
    fi
    ;;

  *)
    usage >&2
    exit 2
    ;;
esac
