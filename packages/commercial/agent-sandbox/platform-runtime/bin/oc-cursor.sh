#!/bin/sh
# oc-cursor — account-scoped launcher for the pinned official Cursor Agent CLI.
#
# This is deliberately a one-shot print-mode tool rather than a V5 model
# engine. The host credential is mounted only into the explicitly authorized
# user's container and never enters Docker Env, the image, or the repository.
#
# Multi-key pool: the host may provision interchangeable Cursor API keys as
# additional `api-key.<N>` files (N >= 2, canonical decimal, no leading zeros)
# inside the same root-only auth directory. `api-key` stays mandatory for
# selection. A managed directory may already be mounted while preparation leaves
# the pool empty; absence of the primary still rejects execution. Non-canonical extra names are
# ignored. The primary `api-key` is the preferred key: every turn uses it
# while it works, extras are failover only (see the slot-selection comment
# below). The slot used for a turn is announced on stderr as an index only;
# key values are never printed.
set -eu

SELF_ROOT=$(/usr/bin/dirname "$(/usr/bin/readlink -f "$0")")
[ -d "$SELF_ROOT" ] || exit 2

die() {
  echo "oc-cursor: $*" >&2
  exit 2
}

usage() {
  cat <<'EOF'
usage: oc-cursor [--model MODEL] [--mode ask|plan] [--force] -- PROMPT...

Runs one pinned Cursor Agent CLI task in the current workspace and emits the
official stream-json event sequence unchanged.
EOF
}

# Absolute paths keep executable resolution off the user-writable PATH, which
# means a tool missing from the runtime image turns into a silent 127 instead
# of a visible failure. Assert the whole set up front rather than discovering
# it inside an `|| true` cleanup path.
for required_tool in /usr/bin/sudo /usr/bin/test /bin/cat /bin/ls \
  /usr/bin/mktemp /bin/rm /bin/sleep /usr/bin/setsid /usr/bin/stat \
  /usr/bin/id /bin/mkdir /bin/cp /bin/chmod /bin/mv /bin/date /bin/ln \
  /usr/bin/cut /usr/bin/find /usr/bin/mkfifo /usr/bin/sha256sum \
  /usr/bin/tail /usr/bin/tee /usr/bin/curl /usr/bin/flock /usr/bin/sort \
  /usr/bin/od /usr/bin/tr; do
  [ -x "$required_tool" ] || die "runtime image is missing $required_tool"
done

cursor_bin=/opt/cursor-agent/versions/2026.12.10-bbb5732/cursor-agent
# platform/current reaches a running container before its image is recycled: a container
# created from the previous image keeps that image's pinned CLI (and its own Sand marker).
[ -x "$cursor_bin" ] || cursor_bin=/opt/cursor-agent/versions/2026.12.10-878bda3/cursor-agent
[ -x "$cursor_bin" ] || cursor_bin=/opt/cursor-agent/versions/2026.12.04-3564be9/cursor-agent
cursor_probe_bin=/usr/bin/curl
cursor_probe_url=https://api2.cursor.sh
cursor_select_budget=45
cursor_proxy_lease_seconds=900
auth_file=/run/oc/cursor-auth/api-key
[ -x "$cursor_bin" ] || die "pinned Cursor Agent CLI is unavailable"
/usr/bin/sudo -n /usr/bin/test -f "$auth_file" 2>/dev/null \
  || die "Cursor CLI is not enabled for this account"

# Enumerate the credential pool. Only `api-key` and canonical `api-key.<N>`
# (N >= 2) names are eligible; everything else in the root-only directory is
# ignored. Slot 1 is always the primary file; extras follow `ls -1` order.
# `set -f` keeps pathname expansion off the unquoted iteration below — the
# auth directory is root-authored, but a stray glob-shaped entry must not
# resolve against workspace filenames.
auth_dir=${auth_file%/*}

# Optional host-authored Cursor-only HTTPS egress. The sidecar is a fixed,
# root-approved backup route; direct egress is always the primary. A two-lock
# admission protocol lets same-route turns overlap while preventing a
# direct/proxy transition until every old-route CLI has drained. Route changes
# are sticky for 15 minutes and are never triggered by CLI/auth/quota errors.
unset HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY
unset https_proxy http_proxy all_proxy no_proxy
cursor_https_proxy=""
cursor_proxy_file=$auth_dir/.https-proxy
flavor_assert=""
if [ -f "$SELF_ROOT/assert-flavor.sh" ]; then
  flavor_assert=$SELF_ROOT/assert-flavor.sh
elif [ -f "$SELF_ROOT/../../../../../scripts/lib/assert-flavor.sh" ]; then
  flavor_assert=$SELF_ROOT/../../../../../scripts/lib/assert-flavor.sh
fi
if [ -z "$flavor_assert" ]; then
  flavor_probe=$SELF_ROOT
  flavor_guarded=0
  while [ "$flavor_probe" != / ]; do
    if [ -f "$flavor_probe/flavor.manifest.json" ] || [ -f "$flavor_probe/.complete" ]; then
      if grep -q 'guardGeneration\|flavorGuardGeneration' "$flavor_probe/flavor.manifest.json" "$flavor_probe/.complete" 2>/dev/null; then
        flavor_guarded=1
      fi
      break
    fi
    flavor_probe=$(/usr/bin/dirname "$flavor_probe")
  done
  if [ "$flavor_guarded" = 1 ]; then
    die "flavor helper missing on guarded artifact"
  fi
fi

if [ "${OPENCLAUDE_CURSOR_SELECT_ONLY:-}" != 1 ] \
  && [ -z "${OPENCLAUDE_CURSOR_RECORD_RESULT:-}" ] \
  && /usr/bin/sudo -n /usr/bin/test -f "$cursor_proxy_file" 2>/dev/null; then
  cursor_proxy_type=$(/usr/bin/sudo -n /usr/bin/stat -c %F -- "$cursor_proxy_file" 2>/dev/null) \
    || die "Cursor HTTPS proxy metadata is unavailable"
  cursor_proxy_uid=$(/usr/bin/sudo -n /usr/bin/stat -c %u -- "$cursor_proxy_file" 2>/dev/null) \
    || die "Cursor HTTPS proxy metadata is unavailable"
  cursor_auth_uid=$(/usr/bin/sudo -n /usr/bin/stat -c %u -- "$auth_file" 2>/dev/null) \
    || die "Cursor credential metadata is unavailable"
  cursor_proxy_mode=$(/usr/bin/sudo -n /usr/bin/stat -c %a -- "$cursor_proxy_file" 2>/dev/null) \
    || die "Cursor HTTPS proxy metadata is unavailable"
  [ "$cursor_proxy_type" = "regular file" ] \
    && [ "$cursor_proxy_uid" = "$cursor_auth_uid" ] \
    && [ "$cursor_proxy_mode" = "600" ] \
    || die "Cursor HTTPS proxy sidecar is invalid"
  cursor_https_proxy=$(/usr/bin/sudo -n /bin/cat -- "$cursor_proxy_file" 2>/dev/null) \
    || die "Cursor HTTPS proxy sidecar is unreadable"
  case "$cursor_https_proxy" in
    http://*) ;;
    *) die "Cursor HTTPS proxy must be a credential-free http origin" ;;
  esac
  cursor_proxy_authority=${cursor_https_proxy#http://}
  case "$cursor_proxy_authority" in
    ''|*/*|*\?*|*\#*|*@*|*[!A-Za-z0-9._:-]*)
      die "Cursor HTTPS proxy must be a credential-free http origin"
      ;;
  esac
  cursor_proxy_host=${cursor_proxy_authority%:*}
  cursor_proxy_port=${cursor_proxy_authority##*:}
  [ -n "$cursor_proxy_host" ] && [ "$cursor_proxy_port" != "$cursor_proxy_authority" ] \
    || die "Cursor HTTPS proxy must include host and port"
  case "$cursor_proxy_port" in ''|*[!0-9]*) die "Cursor HTTPS proxy port is invalid" ;; esac
  [ "$cursor_proxy_port" -ge 1 ] && [ "$cursor_proxy_port" -le 65535 ] \
    || die "Cursor HTTPS proxy port is invalid"
  if [ -n "$flavor_assert" ]; then
    # shellcheck disable=SC1090
    . "$flavor_assert"
    assert_allows selfhost-cursor-egress --sidecar 1 --effector "$SELF_ROOT" \
      || die "flavor identity refused Cursor HTTPS proxy sidecar"
  fi

  cursor_runtime_uid=$(/usr/bin/id -u) || die "current uid is unavailable"
  cursor_route_dir=/tmp/openclaude-cursor-egress.$cursor_runtime_uid
  cursor_gate_file=$cursor_route_dir/admission.lock
  cursor_route_lock_file=$cursor_route_dir/route.lock
  cursor_route_state_file=$cursor_route_dir/route.state

  if [ ! -e "$cursor_route_dir" ]; then
    /bin/mkdir -m 700 -- "$cursor_route_dir" 2>/dev/null || true
  fi
  [ -d "$cursor_route_dir" ] && [ ! -L "$cursor_route_dir" ] \
    || die "Cursor egress state directory is invalid"
  cursor_route_dir_type=$(/usr/bin/stat -c %F -- "$cursor_route_dir" 2>/dev/null) \
    || die "Cursor egress state directory metadata is unavailable"
  cursor_route_dir_uid=$(/usr/bin/stat -c %u -- "$cursor_route_dir" 2>/dev/null) \
    || die "Cursor egress state directory metadata is unavailable"
  cursor_route_dir_mode=$(/usr/bin/stat -c %a -- "$cursor_route_dir" 2>/dev/null) \
    || die "Cursor egress state directory metadata is unavailable"
  [ "$cursor_route_dir_type" = "directory" ] \
    && [ "$cursor_route_dir_uid" = "$cursor_runtime_uid" ] \
    && [ "$cursor_route_dir_mode" = "700" ] \
    || die "Cursor egress state directory is invalid"

  ensure_cursor_lock_file() {
    cursor_lock_path=$1
    [ ! -L "$cursor_lock_path" ] || die "Cursor egress lock file is invalid"
    if [ ! -e "$cursor_lock_path" ]; then
      (umask 077; : > "$cursor_lock_path") 2>/dev/null || true
    fi
    cursor_lock_type=$(/usr/bin/stat -c %F -- "$cursor_lock_path" 2>/dev/null) \
      || die "Cursor egress lock metadata is unavailable"
    cursor_lock_uid=$(/usr/bin/stat -c %u -- "$cursor_lock_path" 2>/dev/null) \
      || die "Cursor egress lock metadata is unavailable"
    cursor_lock_mode=$(/usr/bin/stat -c %a -- "$cursor_lock_path" 2>/dev/null) \
      || die "Cursor egress lock metadata is unavailable"
    [ "$cursor_lock_type" = "regular empty file" ] \
      && [ "$cursor_lock_uid" = "$cursor_runtime_uid" ] \
      && [ "$cursor_lock_mode" = "600" ] \
      || die "Cursor egress lock file is invalid"
  }

  ensure_cursor_lock_file "$cursor_gate_file"
  ensure_cursor_lock_file "$cursor_route_lock_file"
  exec 9>>"$cursor_gate_file"
  exec 8>>"$cursor_route_lock_file"

  cursor_selector_started=$(/bin/date +%s) || die "Cursor egress clock is unavailable"
  cursor_selector_deadline=$((cursor_selector_started + cursor_select_budget))
  refresh_cursor_budget() {
    cursor_selector_now=$(/bin/date +%s) || return 1
    cursor_selector_remaining=$((cursor_selector_deadline - cursor_selector_now))
    [ "$cursor_selector_remaining" -gt 0 ]
  }

  refresh_cursor_budget || die "Cursor egress selection deadline exceeded"
  /usr/bin/flock -x -w "$cursor_selector_remaining" 9 \
    || die "Cursor egress admission deadline exceeded"
  refresh_cursor_budget || die "Cursor egress selection deadline exceeded"
  /usr/bin/flock -s -w "$cursor_selector_remaining" 8 \
    || die "Cursor egress route-lock deadline exceeded"

  write_cursor_route_state() {
    cursor_state_route=$1
    cursor_state_expiry=$2
    cursor_state_tmp=$(/usr/bin/mktemp "$cursor_route_dir/route.state.tmp.XXXXXXXX") \
      || die "cannot create Cursor egress state"
    /bin/chmod 600 -- "$cursor_state_tmp" \
      || { /bin/rm -f -- "$cursor_state_tmp"; die "cannot secure Cursor egress state"; }
    if ! printf '%s %s\n' "$cursor_state_route" "$cursor_state_expiry" > "$cursor_state_tmp"; then
      /bin/rm -f -- "$cursor_state_tmp"
      die "cannot write Cursor egress state"
    fi
    /bin/mv -f -- "$cursor_state_tmp" "$cursor_route_state_file" \
      || { /bin/rm -f -- "$cursor_state_tmp"; die "cannot commit Cursor egress state"; }
  }

  cursor_route=direct
  cursor_route_expiry=0
  if [ -e "$cursor_route_state_file" ] || [ -L "$cursor_route_state_file" ]; then
    [ -f "$cursor_route_state_file" ] && [ ! -L "$cursor_route_state_file" ] \
      || die "Cursor egress state file is invalid"
    cursor_state_type=$(/usr/bin/stat -c %F -- "$cursor_route_state_file" 2>/dev/null) \
      || die "Cursor egress state metadata is unavailable"
    cursor_state_uid=$(/usr/bin/stat -c %u -- "$cursor_route_state_file" 2>/dev/null) \
      || die "Cursor egress state metadata is unavailable"
    cursor_state_mode=$(/usr/bin/stat -c %a -- "$cursor_route_state_file" 2>/dev/null) \
      || die "Cursor egress state metadata is unavailable"
    [ "$cursor_state_type" = "regular file" ] \
      && [ "$cursor_state_uid" = "$cursor_runtime_uid" ] \
      && [ "$cursor_state_mode" = "600" ] \
      || die "Cursor egress state file is invalid"
    cursor_state_text=$(/bin/cat -- "$cursor_route_state_file" 2>/dev/null) \
      || die "Cursor egress state file is unreadable"
    case "$cursor_state_text" in *"
"*) die "Cursor egress state file is invalid" ;; esac
    cursor_state_extra=""
    IFS=' ' read -r cursor_route cursor_route_expiry cursor_state_extra <<STATE
$cursor_state_text
STATE
    case "$cursor_route" in direct|proxy) ;; *) die "Cursor egress state route is invalid" ;; esac
    [ -z "$cursor_state_extra" ] || die "Cursor egress state file is invalid"
    case "$cursor_route_expiry" in ''|*[!0-9]*) die "Cursor egress state expiry is invalid" ;; esac
    [ "${#cursor_route_expiry}" -le 10 ] || die "Cursor egress state expiry is invalid"
    cursor_state_now=$(/bin/date +%s) || die "Cursor egress clock is unavailable"
    cursor_state_max=$((cursor_state_now + cursor_proxy_lease_seconds))
    [ "$cursor_route_expiry" -le "$cursor_state_max" ] \
      || die "Cursor egress state lease is invalid"
  else
    write_cursor_route_state direct 0
  fi

  cursor_probe_timeout() {
    refresh_cursor_budget || return 1
    cursor_probe_seconds=3
    if [ "$cursor_selector_remaining" -lt "$cursor_probe_seconds" ]; then
      cursor_probe_seconds=$cursor_selector_remaining
    fi
    [ "$cursor_probe_seconds" -gt 0 ]
  }
  cursor_probe_direct() {
    cursor_probe_timeout || return 1
    "$cursor_probe_bin" -q -4 -sS -o /dev/null \
      --connect-timeout 2 --max-time "$cursor_probe_seconds" \
      --noproxy '*' "$cursor_probe_url" >/dev/null 2>&1
  }
  cursor_probe_proxy() {
    cursor_probe_timeout || return 1
    "$cursor_probe_bin" -q -4 -sS -o /dev/null \
      --connect-timeout 2 --max-time "$cursor_probe_seconds" \
      --proxy "$cursor_https_proxy" --noproxy '' \
      "$cursor_probe_url" >/dev/null 2>&1
  }
  cursor_direct_any_success() {
    cursor_probe_direct || cursor_probe_direct
  }
  cursor_direct_two_successes() {
    cursor_probe_direct && cursor_probe_direct
  }

  cursor_selected_route=$cursor_route
  cursor_switch_target=""
  cursor_route_now=$(/bin/date +%s) || die "Cursor egress clock is unavailable"
  if [ "$cursor_route" = direct ]; then
    if cursor_direct_any_success; then
      cursor_selected_route=direct
    elif cursor_probe_proxy; then
      cursor_switch_target=proxy
    else
      die "Cursor direct and backup proxy routes are unreachable"
    fi
  elif [ "$cursor_route_expiry" -gt "$cursor_route_now" ]; then
    if cursor_probe_proxy; then
      cursor_selected_route=proxy
    elif cursor_direct_two_successes; then
      cursor_switch_target=direct
    else
      die "Cursor backup proxy is unavailable and direct recovery is unconfirmed"
    fi
  elif cursor_direct_two_successes; then
    cursor_switch_target=direct
  elif cursor_probe_proxy; then
    cursor_route_now=$(/bin/date +%s) || die "Cursor egress clock is unavailable"
    cursor_route_expiry=$((cursor_route_now + cursor_proxy_lease_seconds))
    write_cursor_route_state proxy "$cursor_route_expiry"
    cursor_selected_route=proxy
  else
    die "Cursor direct recovery is unconfirmed and backup proxy is unreachable"
  fi

  if [ -n "$cursor_switch_target" ]; then
    /usr/bin/flock -u 8 || die "cannot release Cursor egress route lock"
    refresh_cursor_budget || die "Cursor egress selection deadline exceeded"
    /usr/bin/flock -x -w "$cursor_selector_remaining" 8 \
      || die "Cursor egress drain deadline exceeded"

    # The target may have failed while old-route invocations drained. Re-probe
    # under the exclusive lock before committing a process-wide IP change.
    if [ "$cursor_switch_target" = direct ]; then
      cursor_direct_two_successes \
        || die "Cursor direct route failed post-drain validation"
      cursor_route_expiry=0
    else
      cursor_probe_proxy \
        || die "Cursor backup proxy failed post-drain validation"
      cursor_route_now=$(/bin/date +%s) || die "Cursor egress clock is unavailable"
      cursor_route_expiry=$((cursor_route_now + cursor_proxy_lease_seconds))
    fi
    write_cursor_route_state "$cursor_switch_target" "$cursor_route_expiry"
    cursor_selected_route=$cursor_switch_target
    /usr/bin/flock -s 8 || die "cannot downgrade Cursor egress route lock"
  fi

  /usr/bin/flock -u 9 || die "cannot release Cursor egress admission lock"
  exec 9>&-
  if [ "$cursor_selected_route" = proxy ]; then
    HTTPS_PROXY=$cursor_https_proxy
    HTTP_PROXY=$cursor_https_proxy
    NO_PROXY=127.0.0.1,localhost,::1,172.31.0.1
    export HTTPS_PROXY HTTP_PROXY NO_PROXY
  else
    NO_PROXY=127.0.0.1,localhost,::1,172.31.0.1
    export NO_PROXY
  fi
fi

auth_root=$auth_dir
pool_generation=${OPENCLAUDE_CURSOR_POOL_GENERATION:-}
if [ -z "$pool_generation" ]; then
  pool_generation=$(/usr/bin/sudo -n /bin/cat -- "$auth_root/.pool-active" 2>/dev/null) \
    || pool_generation=""
fi
if [ -z "$pool_generation" ]; then
  [ "${OC_CURSOR_ALLOW_LEGACY_POOL:-}" = 1 ] \
    || die "Cursor immutable pool generation is unavailable"
  pool_generation=legacy
else
  case "$pool_generation" in gen-*) ;; *) die "Cursor pool generation is invalid" ;; esac
  pool_generation_hex=${pool_generation#gen-}
  [ "${#pool_generation_hex}" -eq 24 ] || die "Cursor pool generation is invalid"
  case "$pool_generation_hex" in *[!0-9a-f]*) die "Cursor pool generation is invalid" ;; esac
  generation_dir=$auth_root/.pool-generations/$pool_generation
  /usr/bin/sudo -n /usr/bin/test -d "$generation_dir" 2>/dev/null \
    || die "Cursor pool generation directory is unavailable"
  auth_dir=$generation_dir
  auth_file=$auth_dir/api-key
fi
identity_text=""
if [ "$pool_generation" != legacy ]; then
  identity_text=$(/usr/bin/sudo -n /bin/cat -- "$auth_dir/.slot-identities" 2>/dev/null) \
    || die "Cursor pool identity sidecar is unreadable"
  identity_header=${identity_text%%
*}
  [ "$identity_header" = "# cursor-pool-identity v1 $pool_generation" ] \
    || die "Cursor pool identity generation mismatch"
fi

set -f
primary_present=0
extra_suffixes=""
auth_entries=$(/usr/bin/sudo -n /bin/ls -1 -- "$auth_dir" 2>/dev/null) \
  || auth_entries=""
for auth_entry in $auth_entries; do
  case "$auth_entry" in
    api-key)
      primary_present=1
      ;;
    api-key.*)
      key_suffix=${auth_entry#api-key.}
      case "$key_suffix" in
        ''|*[!0-9]*|0*|1) continue ;;
      esac
      extra_suffixes="$extra_suffixes $key_suffix"
      ;;
  esac
done
key_names=""
key_count=0
if [ "$primary_present" -eq 1 ]; then
  key_names=" api-key"
  key_count=1
fi
if [ -n "$extra_suffixes" ]; then
  sorted_suffixes=$(printf '%s\n' $extra_suffixes | /usr/bin/sort -n)
  for key_suffix in $sorted_suffixes; do
    key_names="$key_names api-key.$key_suffix"
    key_count=$((key_count + 1))
  done
fi
set +f
[ "$key_count" -gt 0 ] || die "Cursor CLI is not enabled for this account"

model=""
mode=""
force=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --model)
      [ "$#" -ge 2 ] || die "--model requires a value"
      model=$2
      [ -n "$model" ] || die "--model requires a value"
      shift 2
      ;;
    --model=*)
      model=${1#--model=}
      [ -n "$model" ] || die "--model requires a value"
      shift
      ;;
    --mode)
      [ "$#" -ge 2 ] || die "--mode requires ask or plan"
      mode=$2
      case "$mode" in ask|plan) ;; *) die "--mode requires ask or plan" ;; esac
      shift 2
      ;;
    --mode=*)
      mode=${1#--mode=}
      case "$mode" in ask|plan) ;; *) die "--mode requires ask or plan" ;; esac
      shift
      ;;
    --force)
      force=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    --api-key|--api-key=*|-e|--endpoint|--endpoint=*|-H|--header|--header=*|\
    --output-format|--output-format=*|--workspace|--workspace=*|--trust|\
    --resume|--resume=*|--continue|-w|--worktree|--worktree=*|--add-dir|\
    --add-dir=*|--plugin-dir|--plugin-dir=*|--approve-mcps|--sandbox|--sandbox=*)
      die "authentication, endpoint, workspace, session and output controls are managed by OpenClaude"
      ;;
    -*)
      die "unsupported option: $1"
      ;;
    *)
      break
      ;;
  esac
done
[ "$#" -gt 0 ] || die "a prompt is required"

case "$model" in
  ""|cursor-grok-4.6-low|cursor-grok-4.6-low-fast|cursor-grok-4.6-medium|cursor-grok-4.6-medium-fast|\
  cursor-grok-4.6-high|cursor-grok-4.6-high-fast|cursor-grok-4.6-xhigh|cursor-grok-4.6-xhigh-fast|\
  grok-4.7-low|grok-4.7-low-fast|grok-4.7-medium|grok-4.7-medium-fast|\
  grok-4.7-high|grok-4.7-high-fast|grok-4.7-xhigh|grok-4.7-xhigh-fast|\
  composer-2.5|composer-2.5-fast|\
  claude-opus-5-thinking-low|claude-opus-5-thinking-low-fast|\
  claude-opus-5-thinking-medium|claude-opus-5-thinking-medium-fast|\
  claude-opus-5-thinking-high|claude-opus-5-thinking-high-fast|\
  claude-opus-5-thinking-xhigh|claude-opus-5-thinking-xhigh-fast|\
  claude-opus-5-thinking-max|claude-opus-5-thinking-max-fast|\
  claude-opus-4-8-thinking-low|claude-opus-4-8-thinking-low-fast|\
  claude-opus-4-8-thinking-medium|claude-opus-4-8-thinking-medium-fast|\
  claude-opus-4-8-thinking-high|claude-opus-4-8-thinking-high-fast|\
  claude-opus-4-8-thinking-xhigh|claude-opus-4-8-thinking-xhigh-fast|\
  claude-opus-4-8-thinking-max|claude-opus-4-8-thinking-max-fast|\
  claude-fable-5-thinking-low|claude-fable-5-thinking-medium|claude-fable-5-thinking-high|\
  claude-fable-5-thinking-xhigh|claude-fable-5-thinking-max|\
  claude-fable-5-1-thinking-low|claude-fable-5-1-thinking-medium|claude-fable-5-1-thinking-high|\
  claude-fable-5-1-thinking-xhigh|claude-fable-5-1-thinking-max|\
  claude-sonnet-5-thinking-low|claude-sonnet-5-thinking-medium|claude-sonnet-5-thinking-high|\
  claude-sonnet-5-thinking-xhigh|claude-sonnet-5-thinking-max|\
  gemini-3.8-flash-low|gemini-3.8-flash-medium|gemini-3.8-flash-high|\
  gemini-3.1-pro|\
  gpt-5.6-luna-low|gpt-5.6-luna-low-fast|gpt-5.6-luna-medium|gpt-5.6-luna-medium-fast|\
  gpt-5.6-luna-high|gpt-5.6-luna-high-fast|gpt-5.6-luna-xhigh|gpt-5.6-luna-xhigh-fast|\
  gpt-5.6-luna-max|gpt-5.6-luna-max-fast|\
  claude-haiku-4-5|claude-haiku-5-5|\
  claude-opus-5-5|claude-sonnet-5|\
  cursor-grok-4.5-high) ;;
  *) die "model is not allowlisted" ;;
esac

workspace=$(pwd -P)
[ -d "$workspace" ] || die "current workspace is unavailable"

# The host source is root:root 0400/0600. The container agent has sudo by
# product design, but only the explicitly authorized user's container gets the
# bind mount. Never print the value or put it in argv.
#
# Slot selection: the primary (`api-key`) is the preferred key. Extras are
# failover only: a turn that fails for any reason on a slot — non-zero CLI
# exit, unreadable or malformed slot file — hands the NEXT turn to the
# following slot (with wraparound) and starts a cooldown. Successful turns
# never touch the state, so a healthy failover slot keeps serving until the
# cooldown elapses; the next turn after that probes the primary again. This
# prefers the primary without oscillating on every turn when it is down. The
# offset+cooldown state lives in the container (per-user, per-container
# lifetime; last writer wins under concurrent turns — acceptable, both keys
# are interchangeable). A single-key account keeps the byte-identical legacy
# path.
#
# Other Models (Opus and the rest) additionally skip slots marked
# `cursor_only` in `.quota-class`. That sidecar has no secrets. Cursor Models
# still see every active slot. If every active slot is classified cursor_only,
# one slot is periodically rechecked instead of permanently self-locking the
# pool. A successful recheck emits `ok`, allowing the master to learn
# `other_ok`; a failed recheck is throttled for ten minutes.
chosen_key_file=$auth_file
rotation_file=${OC_CURSOR_KEY_ROTATION_FILE:-/tmp/openclaude-cursor-key-rotation}
rotation_cooldown=600
rotation_idx=0
rotation_exp=0
other_models_recheck=0
other_models_recheck_file=${OC_CURSOR_OTHER_MODELS_RECHECK_FILE:-/tmp/openclaude-cursor-other-models-recheck}
other_models_recheck_cooldown=${OC_CURSOR_OTHER_MODELS_RECHECK_COOLDOWN:-600}
case "$other_models_recheck_cooldown" in
  ''|*[!0-9]*) other_models_recheck_cooldown=600 ;;
esac

cursor_family=other_models
case "$model" in
  ""|auto)
    cursor_family=cursor_models
    ;;
  cursor-grok-4.6-low|cursor-grok-4.6-low-fast|cursor-grok-4.6-medium|cursor-grok-4.6-medium-fast|\
  cursor-grok-4.6-high|cursor-grok-4.6-high-fast|cursor-grok-4.6-xhigh|cursor-grok-4.6-xhigh-fast|\
  grok-4.7-low|grok-4.7-low-fast|grok-4.7-medium|grok-4.7-medium-fast|\
  grok-4.7-high|grok-4.7-high-fast|grok-4.7-xhigh|grok-4.7-xhigh-fast|\
  composer-2.5|composer-2.5-fast|cursor-grok-4.5-high|cursor-grok-4.5-high-fast)
    cursor_family=cursor_models
    ;;
esac

eligible_names=$key_names
eligible_count=$key_count
if [ "$cursor_family" = "other_models" ]; then
  if /usr/bin/sudo -n /usr/bin/test -f "$auth_dir/.quota-class" 2>/dev/null \
    || /usr/bin/test -f "$auth_dir/.quota-class" 2>/dev/null; then
    sidecar_text=$(/usr/bin/sudo -n /bin/cat -- "$auth_dir/.quota-class" 2>/dev/null) \
      || sidecar_text=$(/bin/cat -- "$auth_dir/.quota-class" 2>/dev/null) \
      || sidecar_text=""
    eligible_names=""
    eligible_count=0
    cursor_only_names=""
    cursor_only_count=0
    for key_name in $key_names; do
      slot_class=unknown
      while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
          ''|'#'*) continue ;;
        esac
        slot_name=${line%% *}
        slot_cls=${line#"$slot_name"}
        slot_cls=${slot_cls# }
        slot_cls=${slot_cls%% *}
        if [ "$slot_name" = "$key_name" ]; then
          case "$slot_cls" in
            unknown|other_ok|cursor_only) slot_class=$slot_cls ;;
          esac
        fi
      done <<SIDECAR
$sidecar_text
SIDECAR
      if [ "$slot_class" = "cursor_only" ]; then
        cursor_only_names="$cursor_only_names $key_name"
        cursor_only_count=$((cursor_only_count + 1))
        continue
      fi
      eligible_names="$eligible_names $key_name"
      eligible_count=$((eligible_count + 1))
    done
    if [ "$eligible_count" -eq 0 ]; then
      recheck_exp=$(/bin/cat -- "$other_models_recheck_file" 2>/dev/null) || recheck_exp=0
      case "$recheck_exp" in
        ''|*[!0-9]*) recheck_exp=0 ;;
      esac
      recheck_now=$(/bin/date +%s)
      if [ "$recheck_now" -lt "$recheck_exp" ]; then
        die "Cursor other-models quota unavailable"
      fi
      [ "$cursor_only_count" -gt 0 ] || die "Cursor other-models quota unavailable"
      eligible_names=$cursor_only_names
      eligible_count=$cursor_only_count
      other_models_recheck=1
    fi
  fi
fi

# Filtered Other Models must not keep serving a cursor_only primary.
if [ "$eligible_count" -ge 1 ]; then
  for key_name in $eligible_names; do
    chosen_key_file=$auth_dir/$key_name
    break
  done
fi

# Read the .sand-mode sidecar once: sticky selection below needs every slot's
# flag, the chosen-slot parse further down reuses the same text.
sand_enabled=0
sand_sidecar_text=""
if /usr/bin/sudo -n /usr/bin/test -f "$auth_dir/.sand-mode" 2>/dev/null \
  || /usr/bin/test -f "$auth_dir/.sand-mode" 2>/dev/null; then
  sand_sidecar_text=$(/usr/bin/sudo -n /bin/cat -- "$auth_dir/.sand-mode" 2>/dev/null) \
    || sand_sidecar_text=$(/bin/cat -- "$auth_dir/.sand-mode" 2>/dev/null) \
    || sand_sidecar_text=""
fi

# 0262 — .slot-weight sidecar: `name <int 1..10000>`, first-touch selection
# weight derived from each account's Sand usage / reset / plan expiry. No
# secrets. Missing sidecar or missing slot → weight 1 (uniform fallback).
weight_sidecar_text=""
if /usr/bin/sudo -n /usr/bin/test -f "$auth_dir/.slot-weight" 2>/dev/null \
  || /usr/bin/test -f "$auth_dir/.slot-weight" 2>/dev/null; then
  weight_sidecar_text=$(/usr/bin/sudo -n /bin/cat -- "$auth_dir/.slot-weight" 2>/dev/null) \
    || weight_sidecar_text=$(/bin/cat -- "$auth_dir/.slot-weight" 2>/dev/null) \
    || weight_sidecar_text=""
fi
weight_for_key() {
  _weight_target=$1
  _weight_value=1
  while IFS= read -r _weight_line || [ -n "$_weight_line" ]; do
    case "$_weight_line" in ''|'#'*) continue ;; esac
    _weight_name=${_weight_line%% *}
    _weight_rest=${_weight_line#"$_weight_name"}
    _weight_rest=${_weight_rest# }
    _weight_rest=${_weight_rest%% *}
    if [ "$_weight_name" = "$_weight_target" ]; then
      case "$_weight_rest" in
        ''|*[!0-9]*) _weight_value=1 ;;
        *)
          if [ "${#_weight_rest}" -le 5 ] && [ "$_weight_rest" -ge 1 ] && [ "$_weight_rest" -le 10000 ]; then
            _weight_value=$_weight_rest
          else
            _weight_value=1
          fi
          ;;
      esac
    fi
  done <<WEIGHT_LOOKUP
$weight_sidecar_text
WEIGHT_LOOKUP
  printf '%s\n' "$_weight_value"
}

# 0257 — .credential-kind sidecar: `name api_key|session machineId|-`.
# A `session` slot holds a Cursor account session accessToken (Sand-only);
# it must never be handed to the native CLI as CURSOR_API_KEY.
kind_sidecar_text=""
if /usr/bin/sudo -n /usr/bin/test -f "$auth_dir/.credential-kind" 2>/dev/null \
  || /usr/bin/test -f "$auth_dir/.credential-kind" 2>/dev/null; then
  kind_sidecar_text=$(/usr/bin/sudo -n /bin/cat -- "$auth_dir/.credential-kind" 2>/dev/null) \
    || kind_sidecar_text=$(/bin/cat -- "$auth_dir/.credential-kind" 2>/dev/null) \
    || kind_sidecar_text=""
fi

identity_account_for_key() {
  _identity_target=$1
  if [ "$pool_generation" = legacy ]; then printf '0\n'; return 0; fi
  while IFS= read -r _identity_line || [ -n "$_identity_line" ]; do
    case "$_identity_line" in ''|'#'*) continue ;; esac
    _identity_name=${_identity_line%% *}
    _identity_rest=${_identity_line#"$_identity_name" }
    _identity_account=${_identity_rest%% *}
    if [ "$_identity_name" = "$_identity_target" ]; then
      printf '%s\n' "$_identity_account"
      return 0
    fi
  done <<IDENTITY_LOOKUP
$identity_text
IDENTITY_LOOKUP
  return 1
}
decimal_account_gt() {
  _decimal_left=$1
  _decimal_right=$2
  if [ "${#_decimal_left}" -gt "${#_decimal_right}" ]; then return 0; fi
  if [ "${#_decimal_left}" -lt "${#_decimal_right}" ]; then return 1; fi
  [ "$_decimal_left" \> "$_decimal_right" ]
}
sand_flag_for_key() {
  _sand_target=$1
  _sand_flag=0
  while IFS= read -r _sand_line || [ -n "$_sand_line" ]; do
    case "$_sand_line" in ''|'#'*) continue ;; esac
    _sand_name=${_sand_line%% *}
    _sand_value=${_sand_line#"$_sand_name"}
    _sand_value=${_sand_value# }
    _sand_value=${_sand_value%% *}
    if [ "$_sand_name" = "$_sand_target" ]; then
      case "$_sand_value" in 1|true|sand) _sand_flag=1 ;; *) _sand_flag=0 ;; esac
    fi
  done <<SAND_LOOKUP
$sand_sidecar_text
SAND_LOOKUP
  printf '%s\n' "$_sand_flag"
}

# Sticky per-user selection for all-Sand pools. Sand credentials are
# interchangeable account sessions with independent Cursor quotas, so the
# "primary first, extras are failover" policy above would pile every user onto
# slot 1 and leave the rest idle. When every eligible slot is Sand-enabled and
# the container carries its owner uid:
#
#   1. If this user already has a sticky account (per-user file, keyed by
#      account id — survives slot renumbering and pool generations) and that
#      account is still eligible and not under failure cooldown, use it. The
#      same user keeps landing on the same account (Cursor prompt cache, one
#      account's rate limit per user) regardless of later weight changes.
#   2. Otherwise (first touch, account removed, or the sticky account is under
#      cooldown) draw ONE eligible account with probability proportional to
#      its `.slot-weight` (0262: more Sand headroom / sooner weekly reset /
#      sooner plan expiry → higher weight; missing sidecar → uniform), persist
#      it as the new sticky account and use it. A cooldown-driven redraw is
#      persisted too: after a real credential failure the user stays on the
#      healthy account instead of bouncing back when the cooldown elapses.
#
# The draw is seeded from /dev/urandom, so it is not a pure function of the
# uid; determinism per user comes from the sticky file. Legacy pools (no
# identities), mixed native/Sand pools and single-slot pools keep the
# byte-identical primary-first path. The uid is a plain integer from the
# sandbox supervisor, never a secret; it never reaches the CLI child.
sticky_user=${OC_USER_ID:-}
case "$sticky_user" in ''|*[!0-9]*) sticky_user="" ;; esac
[ "${#sticky_user}" -le 12 ] || sticky_user=""
sticky_file=""
if [ -n "$sticky_user" ]; then
  sticky_dir=${OC_CURSOR_STICKY_DIR:-${OPENCLAUDE_HOME:-/tmp}/runtime/cursor-sticky}
  sticky_file=$sticky_dir/user-$sticky_user
fi
sticky_pool=0
if [ -n "$sticky_user" ] && [ "$eligible_count" -gt 1 ] \
  && [ "$pool_generation" != legacy ] && [ -n "$sand_sidecar_text" ]; then
  sticky_pool=1
  for key_name in $eligible_names; do
    if [ "$(sand_flag_for_key "$key_name")" != 1 ]; then
      sticky_pool=0
      break
    fi
  done
fi

if [ "$eligible_count" -gt 1 ]; then
  rotation_state=$(/bin/cat -- "$rotation_file" 2>/dev/null) || rotation_state=""
  rotation_version=${rotation_state%% *}
  rotation_failed_account=0
  rotation_family=invalid
  if [ "$rotation_version" = v2 ]; then
    rotation_rest=${rotation_state#v2 }
    rotation_failed_account=${rotation_rest%% *}
    rotation_rest=${rotation_rest#"$rotation_failed_account" }
    rotation_family=${rotation_rest%% *}
    rotation_exp=${rotation_rest#"$rotation_family" }
    case "$rotation_failed_account" in ''|*[!0-9]*) rotation_failed_account=0 ;; esac
    case "$rotation_family" in cursor_models|other_models) ;; *) rotation_family=invalid ;; esac
    case "$rotation_exp" in ''|*[!0-9]*) rotation_exp=0 ;; esac
    if [ "$rotation_family" = "$cursor_family" ] \
      && [ "$(/bin/date +%s)" -lt "$rotation_exp" ]; then
      successor_position=0
      slot_position=0
      for key_name in $eligible_names; do
        slot_position=$((slot_position + 1))
        slot_account=$(identity_account_for_key "$key_name" 2>/dev/null) || slot_account=0
        if [ "$slot_account" != 0 ] \
          && decimal_account_gt "$slot_account" "$rotation_failed_account"; then
          successor_position=$slot_position
          break
        fi
      done
      if [ "$successor_position" -gt 0 ]; then
        rotation_idx=$((successor_position - 1))
      else
        rotation_idx=0
      fi
    else
      rotation_idx=0
    fi
  else
    rotation_first=${rotation_state%% *}
    rotation_rest=${rotation_state#* }
    if [ "$rotation_rest" = "$rotation_state" ]; then rotation_rest=""; fi
    case "$rotation_first" in ''|*[!0-9]*) rotation_first=0 ;; esac
    case "$rotation_rest" in ''|*[!0-9]*) rotation_rest=0 ;; esac
    rotation_idx=$rotation_first
    rotation_exp=$rotation_rest
    if [ "$rotation_idx" -ge "$eligible_count" ]; then rotation_idx=0; fi
    if [ "$rotation_idx" -gt 0 ] && [ "$(/bin/date +%s)" -ge "$rotation_exp" ]; then
      rotation_idx=0
    fi
  fi
  if [ "$sticky_pool" -eq 1 ]; then
    # Skip the account that is under failure cooldown for this model family;
    # with >= 2 eligible slots and one cooled-down account there is always
    # another candidate.
    cooled_account=0
    if [ "$rotation_version" = v2 ] && [ "$rotation_family" = "$cursor_family" ] \
      && [ "$(/bin/date +%s)" -lt "$rotation_exp" ]; then
      cooled_account=$rotation_failed_account
    fi
    # 1. Existing sticky account for this user (file holds the account id).
    sticky_account=""
    if [ -n "$sticky_file" ] && [ -f "$sticky_file" ]; then
      sticky_account=$(/bin/cat -- "$sticky_file" 2>/dev/null) || sticky_account=""
      sticky_account=${sticky_account%%[!0-9]*}
      case "$sticky_account" in ''|*[!0-9]*) sticky_account="" ;; esac
      [ "${#sticky_account}" -le 20 ] || sticky_account=""
    fi
    sticky_position=0
    sticky_total_weight=0
    sticky_candidates=0
    slot_position=0
    for key_name in $eligible_names; do
      slot_position=$((slot_position + 1))
      slot_account=$(identity_account_for_key "$key_name" 2>/dev/null) || slot_account=0
      [ "$slot_account" != 0 ] || die "Cursor pool account identity is unavailable"
      [ "$slot_account" != "$cooled_account" ] || continue
      sticky_candidates=$((sticky_candidates + 1))
      if [ -n "$sticky_account" ] && [ "$slot_account" = "$sticky_account" ]; then
        sticky_position=$slot_position
      fi
      sticky_total_weight=$((sticky_total_weight + $(weight_for_key "$key_name")))
    done
    if [ "$sticky_position" -eq 0 ]; then
      # 2. First touch / sticky account gone or cooling: weighted draw.
      if [ "$sticky_candidates" -eq 0 ]; then
        # Every eligible account is the cooled one (cannot happen with >= 2
        # eligible slots and a single cooled account); fall back to slot 1.
        sticky_position=1
      else
        sticky_random=$(/usr/bin/od -An -N4 -tu4 /dev/urandom 2>/dev/null | /usr/bin/tr -d ' \n') || sticky_random=""
        case "$sticky_random" in ''|*[!0-9]*) sticky_random=$(/bin/date +%s) ;; esac
        [ "${#sticky_random}" -le 10 ] || sticky_random=${sticky_random#?}
        sticky_target=$((sticky_random % sticky_total_weight))
        sticky_running=0
        slot_position=0
        for key_name in $eligible_names; do
          slot_position=$((slot_position + 1))
          slot_account=$(identity_account_for_key "$key_name" 2>/dev/null) || slot_account=0
          [ "$slot_account" != "$cooled_account" ] || continue
          sticky_running=$((sticky_running + $(weight_for_key "$key_name")))
          if [ "$sticky_target" -lt "$sticky_running" ]; then
            sticky_position=$slot_position
            sticky_account=$slot_account
            break
          fi
        done
        [ "$sticky_position" -gt 0 ] || sticky_position=1
      fi
      # Persist (best-effort; a read-only dir just means a redraw next turn).
      if [ -n "$sticky_file" ] && [ -n "$sticky_account" ]; then
        /bin/mkdir -p -- "$sticky_dir" 2>/dev/null || :
        sticky_tmp=$(/usr/bin/mktemp "$sticky_dir/.user-$sticky_user.XXXXXXXX" 2>/dev/null) || sticky_tmp=""
        if [ -n "$sticky_tmp" ]; then
          if printf '%s\n' "$sticky_account" > "$sticky_tmp" 2>/dev/null; then
            /bin/mv -f -- "$sticky_tmp" "$sticky_file" 2>/dev/null || /bin/rm -f -- "$sticky_tmp" 2>/dev/null || :
          else
            /bin/rm -f -- "$sticky_tmp" 2>/dev/null || :
          fi
        fi
        echo "oc-cursor: sticky Cursor account assigned (weighted first touch)" >&2
      fi
    fi
    rotation_idx=$((sticky_position - 1))
  fi
  chosen_slot=$((rotation_idx + 1))
  slot_position=0
  for key_name in $eligible_names; do
    slot_position=$((slot_position + 1))
    if [ "$slot_position" -eq "$chosen_slot" ]; then
      chosen_key_file=$auth_dir/$key_name
      break
    fi
  done
  full_slot=0
  for key_name in $key_names; do
    full_slot=$((full_slot + 1))
    if [ "$auth_dir/$key_name" = "$chosen_key_file" ]; then
      if [ "$sticky_pool" -eq 1 ]; then
        echo "oc-cursor: using Cursor credential slot $full_slot/$key_count (sticky)" >&2
      else
        echo "oc-cursor: using Cursor credential slot $full_slot/$key_count" >&2
      fi
      break
    fi
  done
fi

# Gateway routing may pin the exact slot returned by an immediately preceding
# metadata-only selection. Revalidate against this model family's eligible
# pool; never accept an arbitrary path or a key excluded by quota class.
if [ -n "${OPENCLAUDE_CURSOR_SELECTED_KEY:-}" ]; then
  case "$OPENCLAUDE_CURSOR_SELECTED_KEY" in
    api-key|api-key.[2-9]|api-key.[1-9][0-9]*) ;;
    *) die "Cursor selected credential name is invalid" ;;
  esac
  selected_found=0
  selected_position=0
  for key_name in $eligible_names; do
    selected_position=$((selected_position + 1))
    if [ "$key_name" = "$OPENCLAUDE_CURSOR_SELECTED_KEY" ]; then
      chosen_key_file=$auth_dir/$key_name
      rotation_idx=$((selected_position - 1))
      selected_found=1
      break
    fi
  done
  [ "$selected_found" -eq 1 ] || die "Cursor selected credential is not eligible"
fi

# Advance the eligible pool past the slot that just failed. No-op for
# single-eligible accounts, so their failure path stays byte-identical.

rotation_advance() {
  [ "$eligible_count" -gt 1 ] || return 0
  rotation_deadline=$(( $(/bin/date +%s) + rotation_cooldown ))
  failed_key_name=${chosen_key_file##*/}
  failed_account=$(identity_account_for_key "$failed_key_name" 2>/dev/null) || failed_account=0
  if [ "$pool_generation" != legacy ] && [ "$failed_account" != 0 ]; then
    printf 'v2 %s %s %s\n' "$failed_account" "$cursor_family" "$rotation_deadline" \
      > "$rotation_file" 2>/dev/null || :
  else
    rotation_next=$((rotation_idx + 1))
    if [ "$rotation_next" -ge "$eligible_count" ]; then rotation_next=0; fi
    printf '%s %s\n' "$rotation_next" "$rotation_deadline" > "$rotation_file" 2>/dev/null || :
  fi
}
mark_other_models_recheck_failure() {
  [ "$other_models_recheck" -eq 1 ] || return 0
  printf '%s\n' "$(( $(/bin/date +%s) + other_models_recheck_cooldown ))" \
    > "$other_models_recheck_file" 2>/dev/null || :
}
clear_other_models_recheck() {
  [ "$other_models_recheck" -eq 1 ] || return 0
  /bin/rm -f -- "$other_models_recheck_file" 2>/dev/null || :
}
emit_slot_result() {
  _kind=$1
  _full=0
  for key_name in $key_names; do
    _full=$((_full + 1))
    if [ "$auth_dir/$key_name" = "$chosen_key_file" ]; then
      echo "oc-cursor: slot_result $_full $_kind" >&2
      return 0
    fi
  done
}

chosen_key_name=${chosen_key_file##*/}
if [ -n "${sand_sidecar_text:-}" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    slot_name=${line%% *}
    slot_sand=${line#"$slot_name"}
    slot_sand=${slot_sand# }
    slot_sand=${slot_sand%% *}
    if [ "$slot_name" = "$chosen_key_name" ]; then
      case "$slot_sand" in
        1|true|sand) sand_enabled=1 ;;
        *) sand_enabled=0 ;;
      esac
    fi
  done <<SAND_SIDECAR
$sand_sidecar_text
SAND_SIDECAR
fi

# Credential kind for the chosen slot (default api_key when the sidecar is
# absent, which is what every pre-0257 pool looks like).
credential_kind=api_key
machine_id=""
if [ -n "${kind_sidecar_text:-}" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ''|'#'*) continue ;;
    esac
    kind_name=${line%% *}
    kind_rest=${line#"$kind_name"}
    kind_rest=${kind_rest# }
    kind_value=${kind_rest%% *}
    kind_rest=${kind_rest#"$kind_value"}
    kind_rest=${kind_rest# }
    kind_machine=${kind_rest%% *}
    if [ "$kind_name" = "$chosen_key_name" ]; then
      case "$kind_value" in
        session)
          credential_kind=session
          case "$kind_machine" in
            ''|-) die "Cursor session credential machine id is missing" ;;
            *[!a-z0-9]*) die "Cursor session credential machine id is invalid" ;;
          esac
          [ "${#kind_machine}" -ge 16 ] && [ "${#kind_machine}" -le 64 ] \
            || die "Cursor session credential machine id is invalid"
          machine_id=$kind_machine
          ;;
        api_key|'') credential_kind=api_key; machine_id="" ;;
        *) die "Cursor pool credential kind is invalid" ;;
      esac
    fi
  done <<KIND_SIDECAR
$kind_sidecar_text
KIND_SIDECAR
fi
if [ "$credential_kind" = session ] && [ "$sand_enabled" -ne 1 ]; then
  die "Cursor pool credential sidecars disagree"
fi

selected_account_id=0
selected_fingerprint=0000000000000000
if [ "$pool_generation" != legacy ]; then
  identity_found=0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    identity_name=${line%% *}
    identity_rest=${line#"$identity_name" }
    identity_account=${identity_rest%% *}
    identity_rest=${identity_rest#"$identity_account" }
    identity_fingerprint=${identity_rest%% *}
    identity_sand=${identity_rest#"$identity_fingerprint" }
    if [ "$identity_name" = "$chosen_key_name" ]; then
      case "$identity_account" in ''|*[!0-9]*) die "Cursor pool account identity is invalid" ;; esac
      [ "${#identity_fingerprint}" -eq 16 ] || die "Cursor pool key fingerprint is invalid"
      case "$identity_fingerprint" in *[!0-9a-f]*) die "Cursor pool key fingerprint is invalid" ;; esac
      case "$identity_sand" in 0|1) ;; *) die "Cursor pool Sand identity is invalid" ;; esac
      [ "$identity_sand" -eq "$sand_enabled" ] || die "Cursor pool Sand sidecars disagree"
      selected_account_id=$identity_account
      selected_fingerprint=$identity_fingerprint
      identity_found=1
      break
    fi
  done <<IDENTITY_SIDECAR
$identity_text
IDENTITY_SIDECAR
  [ "$identity_found" -eq 1 ] || die "Cursor selected credential identity is unavailable"
fi

chosen_full_slot=0
full_slot_cursor=0
for key_name in $key_names; do
  full_slot_cursor=$((full_slot_cursor + 1))
  if [ "$auth_dir/$key_name" = "$chosen_key_file" ]; then
    chosen_full_slot=$full_slot_cursor
    break
  fi
done
[ "$chosen_full_slot" -gt 0 ] || die "Cursor selected credential slot is unavailable"

# Internal metadata/settlement modes never read or print the credential. They
# let the gateway bind native/Sand routing to the wrapper's existing pool
# authority instead of reimplementing rotation and quota filtering in TS.
if [ "${OPENCLAUDE_CURSOR_SELECT_ONLY:-}" = 1 ]; then
  if [ "$sand_enabled" -eq 1 ]; then selected_mode=sand; else selected_mode=native; fi
  # Trailing `<kind> <machineId|->` columns are 0257 additions; the gateway
  # parser tolerates their absence for older wrapper builds.
  printf 'oc-cursor: selected_slot %s %s %s %s %s %s %s %s\n' \
    "$chosen_full_slot" "$chosen_key_name" "$selected_mode" "$pool_generation" \
    "$selected_account_id" "$selected_fingerprint" "$credential_kind" "${machine_id:--}"
  exit 0
fi
if [ -n "${OPENCLAUDE_CURSOR_RECORD_RESULT:-}" ]; then
  case "$OPENCLAUDE_CURSOR_RECORD_RESULT" in
    ok)
      emit_slot_result ok
      clear_other_models_recheck
      ;;
    fail)
      emit_slot_result fail
      mark_other_models_recheck_failure
      rotation_advance
      ;;
    *) die "Cursor record result is invalid" ;;
  esac
  exit 0
fi

# A session accessToken is only valid on the Sand inference plane, which the
# gateway relay drives after SELECT_ONLY. It must never reach the native CLI
# as CURSOR_API_KEY, and there is no fallback to a different pool here.
if [ "$credential_kind" = session ]; then
  die "Cursor session credential is Sand-only"
fi

if ! api_key=$(/usr/bin/sudo -n /bin/cat -- "$chosen_key_file" 2>/dev/null); then
  emit_slot_result fail
  mark_other_models_recheck_failure
  rotation_advance
  die "Cursor credential mount is unreadable"
fi
if [ -z "$api_key" ]; then
  emit_slot_result fail
  mark_other_models_recheck_failure
  rotation_advance
  die "Cursor credential is malformed"
fi
carriage_return=$(printf '\r')
case "$api_key" in
  *"
"*|*"$carriage_return"*)
    emit_slot_result fail
    mark_other_models_recheck_failure
    rotation_advance
    die "Cursor credential is malformed"
    ;;
esac
actual_fingerprint=$(printf '%s\n' "$api_key" | /usr/bin/sha256sum | /usr/bin/cut -c1-16)
expected_fingerprint=${OPENCLAUDE_CURSOR_KEY_FINGERPRINT:-$selected_fingerprint}
if [ "$pool_generation" != legacy ] && [ "$actual_fingerprint" != "$expected_fingerprint" ]; then
  emit_slot_result fail
  die "Cursor credential fingerprint changed after selection"
fi
if [ -n "${OPENCLAUDE_CURSOR_ACCOUNT_ID:-}" ] \
  && [ "$OPENCLAUDE_CURSOR_ACCOUNT_ID" != "$selected_account_id" ]; then
  emit_slot_result fail
  die "Cursor credential account identity changed after selection"
fi

umask 077
cursor_home=$(/usr/bin/mktemp -d /tmp/openclaude-cursor.XXXXXXXX) \
  || die "cannot create ephemeral Cursor state"
child_pid=""
cursor_debug=0
debug_log=""
debug_fifo=""
tee_pid=""

# `kill` must stay the shell builtin. On Debian /bin/kill belongs to procps,
# which the runtime image does not install, so an absolute path silently exits
# 127 and `|| true` swallows it: the CLI would then survive Stop, keep holding
# the gateway's stdout pipe and hang the turn in "stopping" forever. A builtin
# also cannot be shadowed through PATH. dash's builtin rejects the `--`
# separator, so the negated process group id is passed directly.
cleanup() {
  # Cursor may return while a tool subprocess is still alive. Every process in
  # the session inherits CURSOR_API_KEY, so do not let descendants outlive the
  # one-shot wrapper on either normal completion or Stop.
  if [ -n "$child_pid" ] && kill -0 "-$child_pid" 2>/dev/null; then
    kill -TERM "-$child_pid" 2>/dev/null || true
    attempts=0
    while [ "$attempts" -lt 20 ] && kill -0 "-$child_pid" 2>/dev/null; do
      /bin/sleep 0.05
      attempts=$((attempts + 1))
    done
    kill -KILL "-$child_pid" 2>/dev/null || true
  fi
  if [ -n "$child_pid" ]; then
    wait "$child_pid" 2>/dev/null || true
  fi
  # Debug mode: the CLI's own debug logs live inside the ephemeral HOME and
  # would die with it. Salvage a bounded copy into the durable 0600 log before
  # removal. find does not follow symlinks; per-file cap keeps the log sane.
  if [ "${cursor_debug:-0}" = "1" ] && [ -n "${debug_log:-}" ] && [ ! -L "$debug_log" ]; then
    /usr/bin/find "$cursor_home" -maxdepth 6 -type f -name '*.log' 2>/dev/null \
      | while IFS= read -r cli_log; do
          printf '\n[oc-cursor] -- CLI log tail: %s --\n' "${cli_log#"$cursor_home"/}" \
            >> "$debug_log" 2>/dev/null || true
          /usr/bin/tail -c 1048576 -- "$cli_log" >> "$debug_log" 2>/dev/null || true
        done
  fi
  # tee is not in the CLI process group; if a stray descendant kept the fifo
  # write end open (or the CLI never opened it), terminate tee explicitly so
  # it can never outlive the wrapper.
  if [ -n "${tee_pid:-}" ] && kill -0 "$tee_pid" 2>/dev/null; then
    kill -TERM "$tee_pid" 2>/dev/null || true
  fi
  /bin/rm -rf -- "$cursor_home"
}

forward_signal() {
  signal=$1
  code=$2
  trap - HUP INT TERM
  if [ -n "$child_pid" ]; then
    kill -"$signal" "-$child_pid" 2>/dev/null || true
  fi
  exit "$code"
}

trap cleanup EXIT
trap 'forward_signal HUP 129' HUP
trap 'forward_signal INT 130' INT
trap 'forward_signal TERM 143' TERM

# The gateway may provide one adapter-owned Cursor MCP config. Copy it into
# this invocation's ephemeral HOME only after strict source validation. The
# source remains gateway-owned and is never removed by this wrapper.
mcp_config=${OPENCLAUDE_CURSOR_MCP_CONFIG:-}
mcp_approval=0
if [ -n "$mcp_config" ]; then
  case "$mcp_config" in /*) ;; *) die "MCP config path must be absolute" ;; esac
  [ ! -L "$mcp_config" ] || die "MCP config must not be a symlink"
  [ -f "$mcp_config" ] || die "MCP config must be a regular file"
  config_uid=$(/usr/bin/stat -c %u -- "$mcp_config" 2>/dev/null) \
    || die "MCP config metadata is unavailable"
  current_uid=$(/usr/bin/id -u) || die "current uid is unavailable"
  [ "$config_uid" = "$current_uid" ] || die "MCP config owner is invalid"
  config_mode=$(/usr/bin/stat -c %a -- "$mcp_config" 2>/dev/null) \
    || die "MCP config metadata is unavailable"
  [ "$config_mode" = "600" ] || die "MCP config mode must be 0600"
  /bin/mkdir -m 700 -- "$cursor_home/.cursor" \
    || die "cannot create ephemeral Cursor config directory"
  /bin/cp -- "$mcp_config" "$cursor_home/.cursor/mcp.json" \
    || die "cannot copy Cursor MCP config"
  /bin/chmod 600 -- "$cursor_home/.cursor/mcp.json" \
    || die "cannot secure Cursor MCP config"
  mcp_approval=1
fi
unset OPENCLAUDE_CURSOR_MCP_CONFIG

# Durable Cursor chat store lives under OPENCLAUDE_HOME (outside the
# per-turn ephemeral HOME) so --resume can see store.db after HOME is
# destroyed. The path is derived here; callers cannot supply it.
chats_linked=0
oc_home=${OPENCLAUDE_HOME:-}
case "$oc_home" in
  /*)
    if [ -d "$oc_home" ]; then
      chats_dir="$oc_home/cursor-chats"
      /bin/mkdir -p -m 0700 -- "$chats_dir" \
        || die "cannot create durable Cursor chats directory"
      [ -d "$chats_dir" ] && [ ! -L "$chats_dir" ] \
        || die "durable Cursor chats directory is invalid"
      /bin/mkdir -p -- "$cursor_home/.config/cursor" \
        || die "cannot create ephemeral Cursor config directory"
      /bin/ln -s -- "$chats_dir" "$cursor_home/.config/cursor/chats" \
        || die "cannot link durable Cursor chats directory"
      chats_linked=1
    fi
    ;;
esac

resume_id=${OPENCLAUDE_CURSOR_RESUME_ID:-}
if [ -n "$resume_id" ]; then
  case "$resume_id" in
    [0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F])
      [ "${#resume_id}" -eq 36 ] || die "invalid Cursor resume id"
      ;;
    *)
      die "invalid Cursor resume id"
      ;;
  esac
  [ "$chats_linked" -eq 1 ] || die "Cursor resume requires durable chats directory"
fi
unset OPENCLAUDE_CURSOR_RESUME_ID
# Optional platform efficiency hooks.json. Fail-open: a bad/missing hooks
# file must never take down the Cursor session.
hooks_json=${OPENCLAUDE_CURSOR_HOOKS_JSON:-}
if [ -n "$hooks_json" ]; then
  hooks_ok=0
  case "$hooks_json" in /*) hooks_ok=1 ;; esac
  if [ "$hooks_ok" -eq 1 ] && [ ! -L "$hooks_json" ] && [ -f "$hooks_json" ]; then
    hooks_uid=$(/usr/bin/stat -c %u -- "$hooks_json" 2>/dev/null || echo "")
    current_uid=$(/usr/bin/id -u 2>/dev/null || echo "")
    hooks_mode=$(/usr/bin/stat -c %a -- "$hooks_json" 2>/dev/null || echo "")
    if [ -n "$hooks_uid" ] && [ "$hooks_uid" = "$current_uid" ] && [ "$hooks_mode" = "600" ]; then
      /bin/mkdir -m 700 -- "$cursor_home/.cursor" 2>/dev/null || true
      if [ -d "$cursor_home/.cursor" ]; then
        hooks_tmp="$cursor_home/.cursor/hooks.json.tmp"
        if /bin/cp -- "$hooks_json" "$hooks_tmp" \
          && /bin/chmod 600 -- "$hooks_tmp" \
          && /bin/mv -f -- "$hooks_tmp" "$cursor_home/.cursor/hooks.json"; then
          :
        else
          /bin/rm -f -- "$hooks_tmp" 2>/dev/null || true
          echo "[oc-efficiency-guard] fail-open: hooks.json install failed" >&2
        fi
      else
        echo "[oc-efficiency-guard] fail-open: cannot create Cursor config dir" >&2
      fi
    else
      echo "[oc-efficiency-guard] fail-open: hooks.json rejected (uid/mode)" >&2
    fi
  else
    echo "[oc-efficiency-guard] fail-open: hooks.json missing or not a regular file" >&2
  fi
fi
unset OPENCLAUDE_CURSOR_HOOKS_JSON

# ── Optional CLI cold-start diagnostics (OPENCLAUDE_CURSOR_AGENT_DEBUG=1) ──
# Default OFF: behavior stays bit-identical to the historical wrapper. When
# ON, the pinned CLI keeps its own debug logging (CURSOR_AGENT_DISABLE_DEBUG_LOG
# is NOT set) and stderr is duplicated through a fifo+tee into a durable 0600
# log under OPENCLAUDE_HOME/logs/cursor-cli/, so 30-40s cold starts can be
# attributed (login/JWT vs cloud handshake vs MCP). Session key never enters
# the path (sha256 prefix only). 10MB single rotation + 7-day retention.
# Every validation failure fails OPEN to "no log" — it must never fail the
# turn, change the CLI exit status, or detach $child_pid from the CLI group.
if [ "${OPENCLAUDE_CURSOR_AGENT_DEBUG:-}" = "1" ] && [ -n "$oc_home" ] && [ -d "$oc_home" ]; then
  log_root="$oc_home/logs/cursor-cli"
  if /bin/mkdir -p -m 0700 -- "$log_root" 2>/dev/null \
    && [ -d "$log_root" ] && [ ! -L "$oc_home/logs" ] && [ ! -L "$log_root" ]; then
    /bin/chmod 0700 -- "$oc_home/logs" "$log_root" 2>/dev/null || true
    session_hash=$(printf '%s' "${OC_SESSION_KEY:-unknown}" \
      | /usr/bin/sha256sum 2>/dev/null | /usr/bin/cut -c1-16)
    if [ -n "$session_hash" ]; then
      debug_log="$log_root/cursor-cli-$session_hash.log"
      if [ ! -L "$debug_log" ]; then
        log_size=$(/usr/bin/stat -c %s -- "$debug_log" 2>/dev/null || echo 0)
        if [ "$log_size" -gt 10485760 ]; then
          /bin/mv -f -- "$debug_log" "$debug_log.1" 2>/dev/null || true
        fi
        /usr/bin/find "$log_root" -maxdepth 1 -type f -name 'cursor-cli-*.log*' \
          -mtime +7 -delete 2>/dev/null || true
        debug_fifo="$cursor_home/.oc-debug-stderr"
        if /usr/bin/mkfifo -m 0600 -- "$debug_fifo" 2>/dev/null; then
          if printf '\n[oc-cursor] ==== turn %s ====\n' \
            "$(/bin/date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)" \
            >> "$debug_log" 2>/dev/null; then
            # tee is a wrapper child, NOT in the CLI process group: Stop kills
            # the group, the fifo write end closes, tee exits on EOF. stderr
            # keeps flowing to the gateway via >&2.
            /usr/bin/tee -a -- "$debug_log" < "$debug_fifo" >&2 8>&- &
            tee_pid=$!
            cursor_debug=1
          fi
        fi
      fi
    fi
  fi
fi
unset OPENCLAUDE_CURSOR_AGENT_DEBUG
unset OPENCLAUDE_CURSOR_SELECT_ONLY OPENCLAUDE_CURSOR_RECORD_RESULT OPENCLAUDE_CURSOR_SELECTED_KEY
unset OPENCLAUDE_CURSOR_POOL_GENERATION OPENCLAUDE_CURSOR_ACCOUNT_ID OPENCLAUDE_CURSOR_KEY_FINGERPRINT

# Sand remains a credential transport property, but the official Cursor CLI
# keeps the native agent/tool loop. The pinned image carries a fail-closed,
# build-time patch that changes only InferenceService/ChatService/AiService
# requests to Sand; AgentService and every other control-plane RPC stay `cli`.
# Auto has no concrete model id and therefore remains native.
cursor_sand_child=0
if [ "$sand_enabled" -eq 1 ] && [ -n "$model" ]; then
  cursor_patch_marker=${cursor_bin%/*}/.openclaude-scoped-sand-v1
  cursor_patch_text=$(/bin/cat -- "$cursor_patch_marker" 2>/dev/null) \
    || die "Sand-capable Cursor CLI patch marker is unavailable"
  case "$cursor_patch_text" in
    "OPENCLAUDE_SCOPED_SAND_V1 "[0-9a-f][0-9a-f]*) ;;
    *) die "Sand-capable Cursor CLI patch marker is invalid" ;;
  esac
  cursor_sand_child=1
fi

prompt=$1
shift
for word in "$@"; do
  prompt="$prompt $word"
done
if [ -n "$resume_id" ]; then
  set -- -p --trust --workspace "$workspace" \
    --output-format stream-json --stream-partial-output \
    --resume "$resume_id" -- "$prompt"
else
  set -- -p --trust --workspace "$workspace" \
    --output-format stream-json --stream-partial-output -- "$prompt"
fi
[ "$mcp_approval" -eq 0 ] || set -- --approve-mcps "$@"
[ -z "$model" ] || set -- --model "$model" "$@"
[ -z "$mode" ] || set -- --mode "$mode" "$@"
[ "$force" -eq 0 ] || set -- --force "$@"
if [ "${OPENCLAUDE_ADVISOR_READ_ONLY:-0}" = "1" ]; then
  # Pinned Cursor 2026.12.04 supports this exact proto-tool allowlist. Ask
  # mode also stays on, but write/shell/delegate/mode-switch schemas are absent.
  set -- --allowed-tools "read_tool_call,glob_tool_call,grep_tool_call,ls_tool_call,sem_search_tool_call,read_lints_tool_call,read_todos_tool_call,mcp_tool_call,get_mcp_tools_tool_call,list_mcp_resources_tool_call,read_mcp_resource_tool_call" "$@"
fi

# setsid gives the CLI and every tool child one process group so Stop cannot
# leave a shell command running after the wrapper exits. HOME is per-call and
# deleted on every exit, including Cursor's generated auth.json/JWT state.
# The debug branch differs ONLY in (a) not disabling the CLI debug log and
# (b) redirecting stderr through the fifo tee — same setsid group, same $!,
# same exit-status propagation. No pipeline: `wait` still returns the CLI's
# own status.
set +e
if [ "$cursor_debug" -eq 1 ]; then
  HOME="$cursor_home" \
  XDG_CONFIG_HOME="$cursor_home/.config" \
  OPENCLAUDE_CURSOR_SAND_MODE="$cursor_sand_child" \
  OPENCLAUDE_CURSOR_SAND_CLIENT_VERSION="0.30.0" \
  CURSOR_API_KEY="$api_key" \
  /usr/bin/setsid "$cursor_bin" "$@" 8>&- 2> "$debug_fifo" &
else
  HOME="$cursor_home" \
  XDG_CONFIG_HOME="$cursor_home/.config" \
  OPENCLAUDE_CURSOR_SAND_MODE="$cursor_sand_child" \
  OPENCLAUDE_CURSOR_SAND_CLIENT_VERSION="0.30.0" \
  CURSOR_AGENT_DISABLE_DEBUG_LOG=1 \
  CURSOR_API_KEY="$api_key" \
  /usr/bin/setsid "$cursor_bin" "$@" 8>&- &
fi
child_pid=$!
wait "$child_pid"
status=$?
# Bounded drain for tee (≤2s): descendants killed by cleanup may still hold
# the fifo write end; never let a stuck tee hang the turn — cleanup TERMs it.
if [ -n "$tee_pid" ]; then
  attempts=0
  while [ "$attempts" -lt 40 ] && kill -0 "$tee_pid" 2>/dev/null; do
    /bin/sleep 0.05
    attempts=$((attempts + 1))
  done
fi
set -e

# A failed turn may be a quota/credential problem on the slot it used: hand
# the next turn to the following slot under cooldown. Signal-terminated
# turns (user Stop) exit through forward_signal and do not touch the state.
if [ "$status" -ne 0 ]; then
  emit_slot_result fail
  mark_other_models_recheck_failure
  rotation_advance
else
  emit_slot_result ok
  clear_other_models_recheck
fi

# Shorten the lifetime of the shell copy before EXIT removes the temp HOME.
api_key=""
exit "$status"
