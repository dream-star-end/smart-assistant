#!/usr/bin/env bash
# OCV5-931 Layer 2: Host-side authoritative SSH command concurrency, memory & cgroup gate.
# Installed at /usr/local/bin/oc-host-cmd-gate and bound via authorized_keys:
#   command="/usr/local/bin/oc-host-cmd-gate" ssh-ed25519 ...
#
# Behavior summary:
#   - Empty SSH_ORIGINAL_COMMAND (interactive shell): exec login shell directly.
#   - Protocol channels (scp / sftp-server / rsync --server): zero-overhead passthrough.
#   - Authoritative classification: inspects BOTH raw SSH_ORIGINAL_COMMAND and decoded
#     _OC_B64_CMD payload; caller OC_HOST_CLASS can only upgrade, NEVER downgrade.
#   - Light commands (git/gh/rg/cat/leases/deploy wrappers): sanitized syslog + direct exec.
#   - Medium commands (targeted unit tests, fast lint/governance static checks):
#       separate bounded FIFO pool (default 2 slots, medium-1..M, NODE_OPTIONS 1536 MiB)
#       sharing the same MemAvailable admission guard & oc-host-cmd.slice cgroup protection
#       plus a shared weighted envelope with the heavy pool (OCV5-1270).
#   - Heavy commands (tsc/vite/playwright/docker build/npm ci|build|check/full suites/unknown scripts):
#       1) Bounded kernel flock slots (default 3, heavy-1..N) + live scope/pgid quota accounting
#          (surviving SIGKILL / OC_HOST_DETACH=1 tasks stay accounted until exit)
#          + MemAvailable floor, PSI and active swap backpressure (bounded wait).
#       2) Private slot dir (0700) & files (0600); sanitized cmd_kind only (no raw secrets/args).
#       3) Fail-fast exit 75 (EX_TEMPFAIL) on timeout with active/detached/orphaned holder info.
#       4) Default Node old space: 3072 MiB (heavy), 1536 (medium), 4608 (personal root-ts).
#       5) systemd-run --scope --expand-environment=no --slice=oc-host-cmd.slice
#          --property=OOMPolicy=kill (fallback: setsid nice -n 15), plus /proc/self/oom_score_adj=500.
#       6) Preserves SSH stdin across background launch (FD 3 dup), signal traps + watchdog
#          covering both sshd disconnect and gate SIGKILL.
set -uo pipefail

# ─── Optional debug/classification CLI mode (never triggered by sshd) ─────────
# Must be parsed BEFORE the re-entrancy guard: sshd forced-command always invokes
# this script with 0 arguments, whereas manual CLI calls (e.g. --help / --classify)
# inside an active SSH session have OC_HOST_GATE_ACTIVE=1 and must NEVER re-exec
# an outer SSH_ORIGINAL_COMMAND (OCV5-971).
_CLI_CLASSIFY_ONLY=0
if (( $# > 0 )); then
  case "${1:-}" in
    --help|-h)
      cat <<'EOF'
Usage: oc-host-cmd-gate [--help | --classify <command>]

Host-side SSH forced-command concurrency, memory & cgroup gate (OCV5-931).
Normally invoked with no arguments by sshd via authorized_keys:
  command="/usr/local/bin/oc-host-cmd-gate" ssh-ed25519 ...

CLI options:
  --classify <command>   Print authoritative class ("light", "medium", or "heavy") and exit.
  --help, -h             Show this help message and exit.
EOF
      exit 0
      ;;
    --classify)
      _CLI_CLASSIFY_ONLY=1
      SSH_ORIGINAL_COMMAND="${2:-}"
      ;;
    *)
      printf 'oc-host-cmd-gate: unknown argument: %s (try --help)\n' "$1" >&2
      exit 2
      ;;
  esac
fi

# ─── Helpers ──────────────────────────────────────────────────────────────────
_OP_KEY=""
_log_syslog() {
  if [[ -S /dev/log ]] && command -v logger >/dev/null 2>&1; then
    # Fixtures may share /dev/log even with private PIDs, slots and SQLite.
    # Mark provenance from the gate itself, never the caller's command.
    local origin=alternate
    if [[ "${BASH_SOURCE[0]}" == /usr/local/bin/oc-host-cmd-gate &&
          "${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}" == /run/oc-host-cmd/slots &&
          -z "${OC_HOST_DEPLOY_LOCK_PATH:-}${OC_HOST_LEASE_DB_PATH:-}" ]]; then
      origin=installed
    fi
    local correlation=""
    if [[ -n "$_OP_KEY" ]]; then
      correlation=" op_key=$_OP_KEY pre_offload_ms=$_pre_offload_ms"
    fi
    logger -t oc-host-cmd-gate -- "$*$correlation reservation_v1=$origin" </dev/null >/dev/null 2>&1 || true
  fi
}

# ─── Re-entrancy guard (prevent deadlock on nested invocations) ───────────────
if (( _CLI_CLASSIFY_ONLY == 0 )) && [[ "${OC_HOST_GATE_ACTIVE:-0}" == "1" ]]; then
  _REENTER_CMD="${SSH_ORIGINAL_COMMAND:-}"
  unset SSH_ORIGINAL_COMMAND
  if [[ -z "$_REENTER_CMD" ]]; then
    exec "${SHELL:-/bin/bash}" -l
  fi
  # A nested exec is not another submission. Only link a keyed parent;
  # never log the nested command or mint a synthetic submit/terminal pair.
  if [[ "${OC_HOST_GATE_PARENT_OP_KEY:-}" =~ ^[a-f0-9]{32}$ ]]; then
    _log_syslog "action=pool_skip pool_skip_reason=reentry op_key=$OC_HOST_GATE_PARENT_OP_KEY"
  fi
  exec /bin/bash -c "$_REENTER_CMD"
fi

# ─── Case A: Interactive shell (no SSH_ORIGINAL_COMMAND) ──────────────────────
if [[ $_CLI_CLASSIFY_ONLY -eq 0 && -z "${SSH_ORIGINAL_COMMAND:-}" ]]; then
  unset SSH_ORIGINAL_COMMAND
  export OC_HOST_GATE_ACTIVE=1
  exec "${SHELL:-/bin/bash}" -l
fi

_RAW_CMD="${SSH_ORIGINAL_COMMAND:-}"
# Clear SSH_ORIGINAL_COMMAND before spawning any child process so nested invocations
# cannot inherit and replay the outer SSH command (OCV5-971).
unset SSH_ORIGINAL_COMMAND
_GATE_PID=$$
_GATE_PARENT_PID=$PPID

_sanitize_label() {
  local s="$1"
  local out="" i ch len=${#s}
  (( len > 64 )) && len=64
  for (( i = 0; i < len; i++ )); do
    ch="${s:i:1}"
    case "$ch" in
      [A-Za-z0-9._:-]) out+="$ch" ;;
      *) out+="_" ;;
    esac
  done
  printf '%s' "${out:-unknown}"
}

_now_ms() {
  # Queue elapsed time must not jump with NTP or a wall-clock correction.
  local up rest
  if read -r up rest < /proc/uptime && [[ "$up" =~ ^([0-9]+)\.([0-9][0-9])$ ]]; then
    printf '%d\n' "$((10#${BASH_REMATCH[1]} * 1000 + 10#${BASH_REMATCH[2]} * 10))"
    return
  fi
  if [[ -n "${EPOCHREALTIME:-}" ]]; then
    local rt="$EPOCHREALTIME"
    local sec="${rt%.*}"
    local frac="${rt#*.}"
    frac="${frac}000"
    printf '%d\n' $(( 10#$sec * 1000 + 10#${frac:0:3} ))
  else
    printf '%d\n' $(( $(date +%s) * 1000 ))
  fi
}

_now_epoch() {
  if [[ -n "${EPOCHSECONDS:-}" ]]; then
    printf '%s\n' "$EPOCHSECONDS"
  else
    date +%s
  fi
}

_read_mem_avail_mb() {
  local meminfo="${OC_HOST_MEMINFO_FILE:-/proc/meminfo}"
  if [[ ! -r "$meminfo" ]]; then
    printf '%d\n' -1
    return 0
  fi
  local key val rest
  while IFS=': ' read -r key val rest || [[ -n "$key" ]]; do
    if [[ "$key" == "MemAvailable" && "$val" =~ ^[0-9]+$ ]]; then
      printf '%d\n' $(( val / 1024 ))
      return 0
    fi
  done < "$meminfo"
  printf '%d\n' -1
}

_read_swap_used_pct() {
  local meminfo="${OC_HOST_MEMINFO_FILE:-/proc/meminfo}"
  if [[ ! -r "$meminfo" ]]; then
    printf '%d\n' -1
    return 0
  fi
  local key val rest swap_total=-1 swap_free=-1
  while IFS=': ' read -r key val rest || [[ -n "$key" ]]; do
    if [[ "$key" == "SwapTotal" && "$val" =~ ^[0-9]+$ ]]; then
      swap_total="$val"
    elif [[ "$key" == "SwapFree" && "$val" =~ ^[0-9]+$ ]]; then
      swap_free="$val"
    fi
  done < "$meminfo"
  if (( swap_total <= 0 || swap_free < 0 )); then
    printf '%d\n' -1
    return 0
  fi
  local used=$(( swap_total - swap_free ))
  (( used < 0 )) && used=0
  printf '%d\n' $(( used * 100 / swap_total ))
}

_read_proc_start_ticks() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ && -r "/proc/${pid}/stat" ]] || return 1
  local stat_line rest
  IFS= read -r stat_line < "/proc/${pid}/stat" || return 1
  rest="${stat_line##*) }"
  local fields=()
  read -r -a fields <<< "$rest"
  # Field 3 (state) is fields[0], so field 22 (starttime) is fields[19]
  if [[ -n "${fields[19]:-}" && "${fields[19]}" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "${fields[19]}"
    return 0
  fi
  return 1
}

# ─── Unwrap host wrapper payload (_OC_B64_CMD + metadata) ────────────────────
_IS_WRAPPER_PAYLOAD=0
_MULTI_B64_SMUGGLE=0
_INNER_CMD="$_RAW_CMD"
_WRAPPER_SESSION=""
_WRAPPER_DETACH=""
_WRAPPER_CLASS=""

if [[ "$_RAW_CMD" == *"_OC_B64_CMD="* ]]; then
  # Detect multiple _OC_B64_CMD= assignments (smuggling defense)
  _scan="$_RAW_CMD"
  _b64_first=""
  _b64_count=0
  while [[ "$_scan" == *"_OC_B64_CMD="* ]]; do
    _after="${_scan#*_OC_B64_CMD=}"
    _val=""
    if [[ "$_after" =~ ^\'([A-Za-z0-9+/=]+)\' ]]; then
      _val="${BASH_REMATCH[1]}"
    elif [[ "$_after" =~ ^\"([A-Za-z0-9+/=]+)\" ]]; then
      _val="${BASH_REMATCH[1]}"
    elif [[ "$_after" =~ ^([A-Za-z0-9+/=]+) ]]; then
      _val="${BASH_REMATCH[1]}"
    fi
    (( _b64_count += 1 ))
    if (( _b64_count == 1 )); then
      _b64_first="$_val"
    elif [[ "$_val" != "$_b64_first" ]]; then
      _MULTI_B64_SMUGGLE=1
    fi
    _scan="$_after"
  done

  if [[ -n "$_b64_first" ]]; then
    if _decoded="$(printf '%s' "$_b64_first" | base64 -d 2>/dev/null)"; then
      _INNER_CMD="$_decoded"
      _IS_WRAPPER_PAYLOAD=1
    fi
  fi
  if [[ "$_RAW_CMD" =~ OC_CALLER_SESSION=\'([^\']*)\' ]] || [[ "$_RAW_CMD" =~ OC_CALLER_SESSION=([A-Za-z0-9_.:-]+) ]]; then
    _WRAPPER_SESSION="${BASH_REMATCH[1]}"
  fi
  if [[ "$_RAW_CMD" =~ OC_HOST_DETACH=\'([0-9]*)\' ]] || [[ "$_RAW_CMD" =~ OC_HOST_DETACH=([0-9]+) ]]; then
    _WRAPPER_DETACH="${BASH_REMATCH[1]}"
  fi
  if [[ "$_RAW_CMD" =~ OC_HOST_CLASS=\'([A-Za-z0-9_-]*)\' ]] || [[ "$_RAW_CMD" =~ OC_HOST_CLASS=([A-Za-z0-9_-]+) ]]; then
    _WRAPPER_CLASS="${BASH_REMATCH[1]}"
  fi
fi

# ─── Pure-bash quote- & heredoc-aware shell tokenizer ─────────────────────────
_TOK_SEP=$'\x1f'
_TOKENS=()
_HEREDOC_BODIES=()
_HEREDOC_QUOTED=()
_HEREDOC_IS_SHELL=()
_HD_DELIM=""
_HD_STRIP=0
_HD_QUOTED=0
_HD_NEXT_POS=0
_HD_BODY=""

_parse_heredoc_op() {
  local src="$1" pos="$2"
  local len=${#src}
  [[ "${src:pos:2}" == "<<" ]] || return 1
  if (( pos > 0 )) && [[ "${src:pos-1:1}" == "<" ]]; then
    return 1
  fi
  if (( pos + 2 < len )) && [[ "${src:pos+2:1}" == "<" ]]; then
    return 1
  fi
  local p=$(( pos + 2 )) strip=0 quoted=0 delim="" ch
  if (( p < len )) && [[ "${src:p:1}" == "-" ]]; then
    strip=1
    (( p += 1 ))
  fi
  while (( p < len )) && [[ "${src:p:1}" == ' ' || "${src:p:1}" == $'\t' ]]; do
    (( p += 1 ))
  done
  while (( p < len )); do
    ch="${src:p:1}"
    case "$ch" in
      ' '|$'\t'|$'\r'|$'\n'|';'|'|'|'&'|'('|')'|'<'|'>'|'#')
        break
        ;;
      "'")
        quoted=1
        (( p += 1 ))
        while (( p < len )) && [[ "${src:p:1}" != "'" ]]; do
          delim+="${src:p:1}"
          (( p += 1 ))
        done
        (( p < len )) && (( p += 1 ))
        ;;
      '"')
        quoted=1
        (( p += 1 ))
        while (( p < len )) && [[ "${src:p:1}" != '"' ]]; do
          if [[ "${src:p:1}" == '\' && $(( p + 1 )) -lt len ]]; then
            delim+="${src:p+1:1}"
            (( p += 2 ))
          else
            delim+="${src:p:1}"
            (( p += 1 ))
          fi
        done
        (( p < len )) && (( p += 1 ))
        ;;
      '\')
        quoted=1
        if (( p + 1 < len )); then
          delim+="${src:p+1:1}"
          (( p += 2 ))
        else
          (( p += 1 ))
        fi
        ;;
      *)
        delim+="$ch"
        (( p += 1 ))
        ;;
    esac
  done
  [[ -n "$delim" ]] || return 1
  _HD_DELIM="$delim"
  _HD_STRIP="$strip"
  _HD_QUOTED="$quoted"
  _HD_NEXT_POS="$p"
  return 0
}

_consume_heredoc_body() {
  local src="$1" pos="$2" delim="$3" strip_tabs="$4"
  local len=${#src} rest line cmp_line body=""
  while (( pos < len )); do
    rest="${src:pos}"
    if [[ "$rest" == *$'\n'* ]]; then
      line="${rest%%$'\n'*}"
      (( pos += ${#line} + 1 ))
    else
      line="$rest"
      pos=$len
    fi
    cmp_line="$line"
    if (( strip_tabs )); then
      while [[ "$cmp_line" == $'\t'* ]]; do
        cmp_line="${cmp_line#$'\t'}"
      done
    fi
    if [[ "$cmp_line" == "$delim" ]]; then
      _HD_BODY="$body"
      _HD_NEXT_POS="$pos"
      return 0
    fi
    body+="${line}"$'\n'
  done
  _HD_BODY="$body"
  _HD_NEXT_POS="$pos"
  return 0
}

_line_has_shell_cmd() {
  local seg=() tok cmd_base
  for tok in "$@"; do
    if [[ "$tok" == "$_TOK_SEP" ]]; then
      if (( ${#seg[@]} > 0 )); then
        _skip_command_wrappers "${seg[@]}"
        if (( _SKIP_POS < ${#seg[@]} )); then
          cmd_base="${seg[_SKIP_POS]##*/}"
          case "$cmd_base" in bash|sh|dash|zsh|source|'.') return 0 ;; esac
        fi
        seg=()
      fi
    else
      seg+=("$tok")
    fi
  done
  if (( ${#seg[@]} > 0 )); then
    _skip_command_wrappers "${seg[@]}"
    if (( _SKIP_POS < ${#seg[@]} )); then
      cmd_base="${seg[_SKIP_POS]##*/}"
      case "$cmd_base" in bash|sh|dash|zsh|source|'.') return 0 ;; esac
    fi
  fi
  return 1
}

_tokenize_shell_cmd() {
  local src="$1"
  local len=${#src}
  local i=0 ch next
  local cur="" has_cur=0
  local in_sq=0 in_dq=0
  local line_tok_start=0
  local -a hd_delims=() hd_strips=() hd_quoteds=()
  _TOKENS=()
  _HEREDOC_BODIES=()
  _HEREDOC_QUOTED=()
  _HEREDOC_IS_SHELL=()

  while (( i < len )); do
    ch="${src:i:1}"
    if (( in_sq )); then
      if [[ "$ch" == "'" ]]; then
        in_sq=0
      else
        cur+="$ch"
      fi
      (( i += 1 ))
      continue
    fi
    if (( in_dq )); then
      if [[ "$ch" == '"' ]]; then
        in_dq=0
      elif [[ "$ch" == '\' && $(( i + 1 )) -lt len ]]; then
        next="${src:i+1:1}"
        cur+="$next"
        (( i += 1 ))
      else
        cur+="$ch"
      fi
      (( i += 1 ))
      continue
    fi

    case "$ch" in
      "'")
        in_sq=1
        has_cur=1
        ;;
      '"')
        in_dq=1
        has_cur=1
        ;;
      '\')
        if (( i + 1 < len )); then
          next="${src:i+1:1}"
          if [[ "$next" != $'\n' ]]; then
            cur+="$next"
            has_cur=1
          fi
          (( i += 1 ))
        fi
        ;;
      ' '|$'\t'|$'\r')
        if (( has_cur )); then
          _TOKENS+=("$cur")
          cur=""
          has_cur=0
        fi
        ;;
      '#')
        if (( has_cur == 0 )); then
          while (( i < len )) && [[ "${src:i:1}" != $'\n' ]]; do
            (( i += 1 ))
          done
          continue
        else
          cur+="$ch"
        fi
        ;;
      '<')
        if _parse_heredoc_op "$src" "$i"; then
          local hd_op="<<"
          if (( has_cur )); then
            if [[ "$cur" =~ ^[0-9]+$ ]]; then
              hd_op="${cur}<<"
            else
              _TOKENS+=("$cur")
            fi
            cur=""
            has_cur=0
          fi
          _TOKENS+=("$hd_op" "$_HD_DELIM")
          hd_delims+=("$_HD_DELIM")
          hd_strips+=("$_HD_STRIP")
          hd_quoteds+=("$_HD_QUOTED")
          i="$_HD_NEXT_POS"
          continue
        fi
        cur+="$ch"
        has_cur=1
        ;;
      $'\n')
        if (( has_cur )); then
          _TOKENS+=("$cur")
          cur=""
          has_cur=0
        fi
        _TOKENS+=("$_TOK_SEP")
        (( i += 1 ))
        if (( ${#hd_delims[@]} > 0 )); then
          local line_is_shell=0 hk
          if (( ${#_TOKENS[@]} > line_tok_start )) && _line_has_shell_cmd "${_TOKENS[@]:line_tok_start}"; then
            line_is_shell=1
          fi
          for (( hk = 0; hk < ${#hd_delims[@]}; hk += 1 )); do
            _consume_heredoc_body "$src" "$i" "${hd_delims[hk]}" "${hd_strips[hk]}"
            i="$_HD_NEXT_POS"
            _HEREDOC_BODIES+=("$_HD_BODY")
            _HEREDOC_QUOTED+=("${hd_quoteds[hk]}")
            _HEREDOC_IS_SHELL+=("$line_is_shell")
          done
          hd_delims=()
          hd_strips=()
          hd_quoteds=()
        fi
        line_tok_start=${#_TOKENS[@]}
        continue
        ;;
      ';'|'('|')')
        if (( has_cur )); then
          _TOKENS+=("$cur")
          cur=""
          has_cur=0
        fi
        _TOKENS+=("$_TOK_SEP")
        ;;
      '|')
        if (( has_cur )); then
          _TOKENS+=("$cur")
          cur=""
          has_cur=0
        fi
        if (( i + 1 < len )); then
          next="${src:i+1:1}"
          if [[ "$next" == '|' || "$next" == '&' ]]; then
            (( i += 1 ))
          fi
        fi
        _TOKENS+=("$_TOK_SEP")
        ;;
      '&')
        next=""
        if (( i + 1 < len )); then
          next="${src:i+1:1}"
        fi
        if [[ "$next" == '>' ]]; then
          cur+="&>"
          has_cur=1
          (( i += 1 ))
        elif [[ "$cur" == *'>' || "$cur" == *'<' ]]; then
          cur+="&"
          has_cur=1
        else
          if (( has_cur )); then
            _TOKENS+=("$cur")
            cur=""
            has_cur=0
          fi
          if [[ "$next" == '&' ]]; then
            (( i += 1 ))
          fi
          _TOKENS+=("$_TOK_SEP")
        fi
        ;;
      *)
        cur+="$ch"
        has_cur=1
        ;;
    esac
    (( i += 1 ))
  done

  if (( has_cur )); then
    _TOKENS+=("$cur")
  fi
}

# ─── Extract caller metadata only from leading INNER_CMD prefixes ─────────────
# SECURITY: Never allow container-supplied command text to override host
# guardrails (OC_HOST_MIN_AVAIL_MB, OC_HOST_HEAVY_SLOTS, OC_HOST_SLICE,
# OC_HOST_MEMINFO_FILE, OC_HOST_GATE_SLOTS_DIR, OC_HOST_SYSTEMD_RUN_BIN, etc.).
# Only caller metadata/classification hints are accepted from INNER_CMD.
_INLINE_HOST_CLASS=""
_INLINE_CALLER_SESSION=""
_INLINE_HOST_DETACH=""

_apply_inline_config_var() {
  local k="$1" v="$2"
  case "$k" in
    OC_HOST_CLASS)
      _INLINE_HOST_CLASS="$v"
      ;;
    OC_CALLER_SESSION)
      _INLINE_CALLER_SESSION="$v"
      ;;
    OC_HOST_DETACH)
      _INLINE_HOST_DETACH="$v"
      ;;
  esac
}

_extract_leading_env_overrides() {
  _tokenize_shell_cmd "$1"
  local tok_count=${#_TOKENS[@]}
  local idx=0 tok
  local in_export=0 in_env=0
  while (( idx < tok_count )); do
    tok="${_TOKENS[idx]}"
    if [[ "$tok" == "$_TOK_SEP" ]]; then
      in_export=0
      in_env=0
      (( idx += 1 ))
      continue
    fi
    if [[ "$tok" == "export" && $in_env -eq 0 ]]; then
      in_export=1
      (( idx += 1 ))
      continue
    fi
    if [[ "$tok" == "env" && $in_export -eq 0 ]]; then
      in_env=1
      (( idx += 1 ))
      continue
    fi
    if (( in_env )); then
      case "$tok" in
        -u|-C|--unset|--chdir)
          (( idx += 2 ))
          continue
          ;;
        -*)
          (( idx += 1 ))
          continue
          ;;
      esac
    fi
    if [[ "$tok" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      _apply_inline_config_var "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
      (( idx += 1 ))
      continue
    fi
    if (( in_export )); then
      if [[ "$tok" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
        (( idx += 1 ))
        continue
      fi
    fi
    break
  done
}

# ─── Protocol channel check (Case B: scp / sftp-server / rsync --server) ─────
_PROTO_KIND=""

_is_protocol_channel() {
  (( _IS_WRAPPER_PAYLOAD == 0 )) || return 1
  _tokenize_shell_cmd "$1"
  local tok_count=${#_TOKENS[@]}
  (( tok_count > 0 )) || return 1

  local seg=() idx=0 tok seg_count=0
  while (( idx < tok_count )); do
    tok="${_TOKENS[idx]}"
    if [[ "$tok" == "$_TOK_SEP" ]]; then
      if (( ${#seg[@]} > 0 )); then
        (( seg_count += 1 ))
        (( seg_count > 1 )) && return 1
      fi
    else
      if (( seg_count >= 1 )); then
        return 1
      fi
      seg+=("$tok")
    fi
    (( idx += 1 ))
  done
  (( ${#seg[@]} > 0 )) || return 1

  local pos=0 len=${#seg[@]}
  while (( pos < len )); do
    tok="${seg[pos]}"
    if [[ "$tok" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || [[ "$tok" == "exec" ]] || [[ "$tok" == "env" ]]; then
      (( pos += 1 ))
      continue
    fi
    break
  done
  (( pos < len )) || return 1

  local cmd_base="${seg[pos]##*/}"
  case "$cmd_base" in
    scp|sftp-server|internal-sftp)
      _PROTO_KIND="$cmd_base"
      return 0
      ;;
    rsync)
      local j
      for (( j = pos + 1; j < len; j++ )); do
        if [[ "${seg[j]}" == "--server" ]]; then
          _PROTO_KIND="rsync:server"
          return 0
        fi
      done
      ;;
  esac
  return 1
}

# ─── Tier helpers: 0=light (passthrough), 1=medium (light-test/fast-check), 2=heavy ──
_TIER_LIGHT=0
_TIER_MEDIUM=1
_TIER_HEAVY=2

_tier_to_class() {
  case "${1:-0}" in
    2) printf 'heavy' ;;
    1) printf 'medium' ;;
    *) printf 'light' ;;
  esac
}

_class_to_tier() {
  case "${1:-}" in
    heavy|HEAVY) printf '%s' '2' ;;
    medium|MEDIUM|light-test|LIGHT-TEST) printf '%s' '1' ;;
    light|LIGHT) printf '%s' '0' ;;
    *) printf '%s' '-1' ;;
  esac
}

_is_targeted_test_file_token() {
  local tok="$1"
  [[ -n "$tok" && "$tok" != -* && "$tok" != *'*'* && "$tok" != *'?'* && "$tok" != *'['* && "$tok" != *'$('* && "$tok" != *'`'* ]] || return 1
  local base="${tok##*/}"
  case "$base" in
    *.test.ts|*.test.tsx|*.test.js|*.test.jsx|*.test.mjs|*.test.cjs|*.test.sh|*.test.py|\
    *.spec.ts|*.spec.tsx|*.spec.js|*.spec.jsx|*.spec.mjs|*.spec.cjs|\
    *.node-test.mjs|*_test.py|test_*.py|*_test.go)
      return 0
      ;;
  esac
  return 1
}

# True (0) iff args explicitly target 1..8 concrete test files without watch/wildcard/subshell expansion.
_has_targeted_test_args() {
  local tok count=0
  for tok in "$@"; do
    case "$tok" in
      --watch|--watch=*|-w|--ui|--coverage|./...|...) return 1 ;;
      *'$('*|*'`'*) return 1 ;;
    esac
    if _is_targeted_test_file_token "$tok"; then
      (( count += 1 ))
    fi
  done
  (( count >= 1 && count <= 8 ))
}

# ─── Heavy vs Medium script name matchers ─────────────────────────────────────
_is_heavy_script_name() {
  local base="${1##*/}"
  case "$base" in
    tsc|tsc.js|_tsc.js|tsgo|tsgo.js|vite.js|esbuild|webpack.js|vue-tsc.js|build-*.mjs|build-*.cjs|build-*.sh|\
    check-v5-*.sh|check-v5-incident*|check-v5-regression*|check-v5-tutorial*|\
    check-dead-code*|check-mutation*|check-cross-family*|check-vlm*|\
    run-v5-fast*|*build-container-gateway*|*layout-invariants*|*playwright*)
      return 0
      ;;
  esac
  return 1
}

_is_medium_script_name() {
  local base="${1##*/}"
  case "$base" in
    check-v5-*.ts|check-v5-*.mjs|check-v5-*.py|\
    check-governance|check-governance.*|check-governance-*|\
    run-governance-fast|run-governance-fast.*|\
    check-architecture|check-architecture.*|check-architecture-*|\
    check-file-size|check-file-size.*|check-file-size-*|\
    check-ai-smells|check-ai-smells.*|check-ai-smells-*|\
    check-complexity|check-complexity.*|check-complexity-*|\
    check-clones|check-clones.*|check-clones-*|\
    check-security-sast|check-security-sast.*|check-security-sast-*|\
    check-biome-changed.sh|check-no-silent-model-downgrade.*|\
    *.test.sh|*.test.ts|*.test.py|*.test.mjs|*.node-test.mjs|*_test.py|test_*.py)
      return 0
      ;;
  esac
  return 1
}

_is_script_filename() {
  local base="${1##*/}"
  case "$base" in
    *.sh|*.ts|*.tsx|*.mjs|*.cjs|*.js|*.py)
      [[ "$base" =~ ^[A-Za-z0-9._-]+$ ]] && return 0
      ;;
  esac
  return 1
}

_is_safe_subcmd_token() {
  local t="$1"
  [[ "$t" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]{0,47}$ ]] && [[ "$t" != *"="* && "$t" != *"/"* ]]
}

# Allowlist of fast, low-memory npm/bun/pnpm/yarn scripts routed to the medium pool.
# Anything outside this explicit allowlist stays fail-closed in the heavy pool.
_is_medium_npm_script() {
  local script_name="$1"
  shift
  case "$script_name" in
    lint|lint:*|format|\
    check:governance:fast|\
    check:route-sync|check:no-weak-downgrade|check:ui-gates|check:docs-links|\
    check:security-sast|check:pg-migration-safety|check:rest-contract|check:context:static|\
    check:monotonic-baselines|check:a0-monotonic|check:ai-smells|check:file-size|\
    check:complexity|check:clones|check:debt-ttl|check:cron-liveness|\
    check:changelog-guard|check:feature-flags-ttl|check:ci-parity|check:test-retries|\
    check:v5:e2e-selectors|check:cockpit-digest|\
    test:protocol|test:kernel|test:mcp-memory|test:channels|test:web|test:storage)
      return 0
      ;;
    test:web-react)
      _has_targeted_test_args "$@" && return 0
      return 1
      ;;
  esac
  return 1
}

# Classify tsx / npx tsx arguments into medium (1) vs heavy (2).
_classify_tsx_args() {
  local words=("$@") len=${#words[@]} j=0 tok saw_test=0 first_script=""
  while (( j < len )); do
    tok="${words[j]}"
    case "$tok" in
      --test|--test=*) saw_test=1; (( j += 1 )); continue ;;
      -e|--eval|-p|--print|-r|--require|--import|--loader|--conditions|--tsconfig) (( j += 2 )); continue ;;
      -*) (( j += 1 )); continue ;;
      *)
        if [[ -z "$first_script" ]]; then
          first_script="$tok"
        fi
        (( j += 1 ))
        ;;
    esac
  done
  if (( saw_test )); then
    if _has_targeted_test_args "${words[@]}"; then
      _SEG_TIER=1
    else
      _SEG_TIER=2
    fi
    return 0
  fi
  if [[ -z "$first_script" ]]; then
    _SEG_TIER=2
    return 0
  fi
  if _is_heavy_script_name "$first_script"; then
    _SEG_TIER=2
    return 0
  fi
  case "${first_script##*/}" in
    migrate*|*e2e*|*smoke*)
      _SEG_TIER=2
      return 0
      ;;
  esac
  _SEG_TIER=1
  return 0
}

# ─── Classify a single parsed command segment & produce sanitized _SEG_KIND ──
# Sets _SEG_KIND (sanitized command/subcommand tag with NO raw args/secrets)
# and _SEG_TIER (0=light, 1=medium, 2=heavy).
_SEG_KIND=""
_SEG_TIER=0
_SKIP_POS=0
_PKG_SUB=""
_PKG_SUB2=""

# Advance _SKIP_POS past leading shell keywords, redirections, VAR=VAL assignments,
# and transparent command wrappers (env/time/timeout/nice/ionice/setsid/stdbuf/sudo).
_skip_command_wrappers() {
  local words=("$@")
  local len=${#words[@]} pos=0 tok base
  while (( pos < len )); do
    tok="${words[pos]}"
    case "$tok" in
      if|then|elif|else|fi|do|done|while|until|for|in|'!'|coproc|'{'|'}'|command|builtin|exec|nohup)
        (( pos += 1 )); continue ;;
      '>'|'>>'|'<'|'<<'|'<<<'|'2>'|'2>>'|'&>'|'&>>'|'1>'|'1>>')
        (( pos += 2 )); continue ;;
      '>'*|'<'*|'1>'*|'2>'*|'&>'*)
        (( pos += 1 )); continue ;;
    esac
    if [[ "$tok" == *'<<' && "${tok%'<<'}" =~ ^[0-9]+$ ]]; then
      (( pos += 2 )); continue
    fi
    if [[ "$tok" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
      (( pos += 1 )); continue
    fi
    base="${tok##*/}"
    case "$base" in
      env|time|timeout|nice|ionice|setsid|stdbuf|sudo)
        (( pos += 1 ))
        while (( pos < len )); do
          tok="${words[pos]}"
          [[ "$tok" == "--" ]] && { (( pos += 1 )); break; }
          if [[ "$base" == "env" && "$tok" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]]; then
            (( pos += 1 )); continue
          fi
          # Bash time -p and external GNU time both precede a command.
          # Only a trailing -f/-o in a short option cluster consumes the
          # next token. Attached values (including --format=...) do not.
          if [[ "$base" == time && ( "$tok" =~ ^-[apqv]*[fo]$ ||
                "$tok" == --format || "$tok" == --output ) ]]; then
            (( pos += 2 ))
            continue
          fi
          case "${base}:${tok}" in
            env:-u|env:-C|env:--unset|env:--chdir|\
            timeout:-k|timeout:-s|timeout:--kill-after|timeout:--signal|\
            nice:-n|nice:--adjustment|\
            ionice:-c|ionice:-n|ionice:-p|ionice:--class|ionice:--classdata|\
            stdbuf:-i|stdbuf:-o|stdbuf:-e|stdbuf:--input|stdbuf:--output|stdbuf:--error|\
            sudo:-u|sudo:-g|sudo:-C|sudo:-h|sudo:-p|sudo:-r|sudo:-t)
              (( pos += 2 )) ;;
            *:-*) (( pos += 1 )) ;;
            *) break ;;
          esac
        done
        [[ "$base" == "timeout" ]] && (( pos < len )) && (( pos += 1 ))
        continue
        ;;
    esac
    break
  done
  _SKIP_POS="$pos"
}

# A reservation is NOT permission to increase a heap. Record actual
# program/script positions, never grep user arguments for a command.
_TS_BUILD=0
_note_ts_cli() {
  case " $* " in
    *' -b '*|*' --build '*|*'packages/web-react'*|*'--max-old-space-size'*|*'--max_old_space_size'*)
      if (( _TS_BUILD == 0 )); then _TS_BUILD=1; fi ;;
  esac
  # A single-project check can reach the commercial graph without -b.
  # Reserve only: do not set _TSC_PROJECT, raise the heap or allow pairing.
  (( _TS_BUILD == 0 )) || return 0
  local prev="" arg
  for arg in "$@"; do
    if [[ ( "$prev" == -p || "$prev" == --project ) &&
          "$arg" =~ (^|/)packages/(commercial|cli)(/tsconfig\.json|/)?$ ]]; then
      _TS_BUILD=1
      return 0
    fi
    prev="$arg"
  done
}
# Shared option/subcommand scanner for package runners (npm / bun / pnpm / yarn).
# Respects `--` as end-of-options (positional arguments after `--` are STILL captured!).
# Args: <two_arg_opts_csv_with_colons> <args...>
_scan_pkg_subcommands() {
  local two_arg_opts="$1"
  shift
  _PKG_SUB=""
  _PKG_SUB2=""
  local words=("$@") len=${#words[@]} j=0 end_opts=0 tok
  while (( j < len )); do
    tok="${words[j]}"
    if (( !end_opts )); then
      if [[ "$tok" == "--" ]]; then
        end_opts=1
        (( j += 1 ))
        continue
      fi
      if [[ "$two_arg_opts" == *":${tok}:"* ]]; then
        (( j += 2 ))
        continue
      fi
      if [[ "$tok" == -* ]]; then
        (( j += 1 ))
        continue
      fi
    fi
    if [[ -z "$_PKG_SUB" ]]; then
      _PKG_SUB="$tok"
    elif [[ -z "$_PKG_SUB2" ]]; then
      _PKG_SUB2="$tok"
      break
    fi
    (( j += 1 ))
  done
}

_classify_shell_wrapper() { # <depth> <safe_cmd_base> <args...>
  local depth="$1" safe_cmd_base="$2"
  shift 2
  local words=("$@") len=${#words[@]} j=0 saw_c=0 tok
  _SEG_TIER=0
  while (( j < len )); do
    tok="${words[j]}"
    case "$tok" in
      --) (( j += 1 )); break ;;
      -o|+o) (( j += 2 )); continue ;;
      -*c*)
        if [[ "$tok" != --* ]]; then
          saw_c=1; (( j += 1 )); break
        fi
        (( j += 1 )); continue ;;
      -*) (( j += 1 )); continue ;;
      *) break ;;
    esac
  done
  if (( saw_c )) && (( j < len )) && (( depth < 4 )); then
    local _prev_match_kind="$_LAST_MATCH_KIND"
    local _prev_cmd_tier="$_CMD_TIER"
    _classify_cmd_tier "${words[j]}" $(( depth + 1 ))
    _SEG_TIER="$_CMD_TIER"
    if (( _SEG_TIER > 0 )) && [[ -n "$_LAST_MATCH_KIND" ]]; then
      _SEG_KIND="$_LAST_MATCH_KIND"
    fi
    _LAST_MATCH_KIND="$_prev_match_kind"
    _CMD_TIER="$_prev_cmd_tier"
    return 0
  elif (( !saw_c )) && (( j < len )); then
    _is_script_filename "${words[j]}" && _SEG_KIND="${safe_cmd_base}:$(_sanitize_label "${words[j]##*/}")"
    if _is_heavy_script_name "${words[j]}"; then
      _SEG_TIER=2
    elif _is_medium_script_name "${words[j]}"; then
      _SEG_TIER=1
    fi
  fi
  return 0
}

# Classify package/script runners (npm/npx/bun/bunx/pnpm/yarn).
# Sets _SEG_TIER (0=light, 1=medium, 2=heavy).
# Fail-closed policy for project scripts: any `npm run <script>` / `bun run <script>`
# (including root `npm run check`) is heavy by default; fast static checks & small
# unit test scripts in _is_medium_npm_script route to the medium pool; only explicitly
# proven read-only metadata/inspection subcommands pass through as light.
_classify_pkg_runner() { # <cmd_base> <args...>
  local cmd_base="$1"
  shift
  local words=("$@") len=${#words[@]}
  _SEG_TIER=0
  case "$cmd_base" in
    npm)
      _scan_pkg_subcommands ":--prefix:-C:--workspace:-w:--userconfig:--cache:" "${words[@]}"
      local sub="$_PKG_SUB" sub2="$_PKG_SUB2"
      case "$sub:$sub2" in
        run:typecheck|run-script:typecheck|run:build:web-react|run-script:build:web-react|\
        run:bundle|run-script:bundle|run:bundle:web-react|run-script:bundle:web-react) _TS_BUILD=2 ;;
        run:build|run-script:build) [[ "$_INNER_CMD" != *web-react* ]] || _TS_BUILD=2 ;;
        exec:tsc|x:tsc) _note_ts_cli "${words[@]}" ;;
      esac
      if _is_safe_subcmd_token "$sub"; then
        _SEG_KIND="npm:${sub}"
        if [[ "$sub" == "run" || "$sub" == "run-script" || "$sub" == "exec" ]] && _is_safe_subcmd_token "$sub2"; then
          _SEG_KIND="npm:${sub}:${sub2}"
        fi
      fi
      # No subcommand (e.g. `npm --version` / `npm -v` / `npm -h`) -> light
      [[ -n "$sub" ]] || return 0
      case "$sub" in
        help|root|prefix|bin|version|ls|list|ll|la|view|info|show|v|search|s|se|find|\
        whoami|ping|config|c|outdated|explain|why|pkg|query|bugs|docs|home|repo|completion|doctor)
          _SEG_TIER=0
          ;;
        run|run-script)
          # Bare `npm run` lists available scripts (light); named scripts route to medium (allowlist) or heavy (fail-closed)
          if [[ -n "$sub2" ]]; then
            if _is_medium_npm_script "$sub2" "${words[@]}"; then
              _SEG_TIER=1
            else
              _SEG_TIER=2
            fi
          fi
          ;;
        exec|x)
          [[ -n "$sub2" ]] && _SEG_TIER=2
          ;;
        *)
          # test/ci/install/build/rebuild/pack/publish/audit/update/start/etc. -> heavy
          _SEG_TIER=2
          ;;
      esac
      ;;
    bun)
      _scan_pkg_subcommands ":--cwd:-c:--config:" "${words[@]}"
      local sub="$_PKG_SUB" sub2="$_PKG_SUB2"
      if _is_safe_subcmd_token "$sub"; then
        _SEG_KIND="bun:${sub}"
        if [[ "$sub" == "run" || "$sub" == "x" ]] && _is_safe_subcmd_token "$sub2"; then
          _SEG_KIND="bun:${sub}:${sub2}"
        fi
      elif _is_script_filename "$sub"; then
        _SEG_KIND="bun:$(_sanitize_label "${sub##*/}")"
      fi
      [[ -n "$sub" ]] || return 0
      case "$sub" in
        help|pm)
          _SEG_TIER=0
          ;;
        run)
          if [[ -n "$sub2" ]]; then
            if _is_medium_npm_script "$sub2" "${words[@]}"; then
              _SEG_TIER=1
            else
              _SEG_TIER=2
            fi
          fi
          ;;
        test)
          if _has_targeted_test_args "${words[@]}"; then
            _SEG_TIER=1
          else
            _SEG_TIER=2
          fi
          ;;
        build|install|i|add|remove|rm|update|upgrade|ci|link|x)
          _SEG_TIER=2
          ;;
        *)
          # Direct script invocation (`bun scripts/...` or `bun <pkg-script>`)
          if _is_heavy_script_name "$sub"; then
            _SEG_TIER=2
          elif _is_medium_script_name "$sub"; then
            _SEG_TIER=1
          fi
          ;;
      esac
      ;;
    npx|bunx)
      local j=0 tool="" tok
      while (( j < len )); do
        tok="${words[j]}"
        case "$tok" in
          --) (( j += 1 )); (( j < len )) && tool="${words[j]}"; break ;;
          -p|--package) (( j += 2 )); continue ;;
          -*) (( j += 1 )); continue ;;
          *) tool="$tok"; break ;;
        esac
      done
      if [[ -n "$tool" ]]; then
        local tool_args=("${words[@]:j+1}")
        local tool_base="${tool##*/}"
        [[ "$tool_base" == *@* ]] && tool_base="${tool_base%%@*}"
        _is_safe_subcmd_token "$tool_base" && _SEG_KIND="${cmd_base}:${tool_base}"
        [[ "$tool_base" != tsc ]] || _note_ts_cli "${tool_args[@]}"
        case "$tool_base" in
          tsc|tsgo|vue-tsc|playwright|vite|esbuild|webpack)
            _SEG_TIER=2
            ;;
          biome)
            _SEG_TIER=1
            ;;
          vitest|jest)
            if _has_targeted_test_args "${tool_args[@]}"; then
              _SEG_TIER=1
            else
              _SEG_TIER=2
            fi
            ;;
          tsx)
            _classify_tsx_args "${tool_args[@]}"
            ;;
          *)
            if _is_heavy_script_name "$tool"; then
              _SEG_TIER=2
            elif _is_medium_script_name "$tool"; then
              _SEG_TIER=1
            fi
            ;;
        esac
      fi
      ;;
    pnpm|yarn)
      _scan_pkg_subcommands ":-C:--dir:--cwd:--filter:-F:" "${words[@]}"
      local sub="$_PKG_SUB" sub2="$_PKG_SUB2"
      _is_safe_subcmd_token "$sub" && _SEG_KIND="${cmd_base}:${sub}"
      [[ -n "$sub" ]] || return 0
      case "$sub" in
        help|root|bin|ls|list|why|info|config|whoami|version) _SEG_TIER=0 ;;
        run)
          if [[ -n "$sub2" ]]; then
            if _is_medium_npm_script "$sub2" "${words[@]}"; then
              _SEG_TIER=1
            else
              _SEG_TIER=2
            fi
          fi
          ;;
        *) _SEG_TIER=2 ;;
      esac
      ;;
  esac
  return 0
}

_classify_runtime_tool() { # <cmd_base> <args...>
  local cmd_base="$1"
  shift
  local words=("$@") len=${#words[@]} j=0 tok sub="" sub2="" first_script=""
  _SEG_TIER=0
  case "$cmd_base" in
    node)
      while (( j < len )); do
        tok="${words[j]}"
        case "$tok" in
          --test|--test=*)
            _SEG_KIND="node:test"
            if _has_targeted_test_args "${words[@]}"; then
              _SEG_TIER=1
            else
              _SEG_TIER=2
            fi
            return 0
            ;;
          *build-container-gateway*) _SEG_KIND="node:build-container-gateway"; _SEG_TIER=2; return 0 ;;
          *layout-invariants*) _SEG_KIND="node:layout-invariants"; _SEG_TIER=2; return 0 ;;
          *playwright*) _SEG_KIND="node:playwright"; _SEG_TIER=2; return 0 ;;
          -e|--eval|-p|--print|-r|--require|--import|--loader|--conditions) (( j += 2 )); continue ;;
          -*) (( j += 1 )); continue ;;
          *)
            if [[ -z "$first_script" ]]; then
              first_script="$tok"
              case "${tok##*/}" in
                tsc|tsc.js|_tsc.js) _note_ts_cli "${words[@]}" ;;
                build-v5-worktree-tsc-seed.mjs) _TS_BUILD=2 ;;
              esac
              _is_script_filename "$first_script" && _SEG_KIND="node:$(_sanitize_label "${first_script##*/}")"
              if _is_heavy_script_name "$first_script"; then
                _SEG_TIER=2; return 0
              elif _is_medium_script_name "$first_script"; then
                _SEG_TIER=1; return 0
              fi
            fi
            (( j += 1 ))
            ;;
        esac
      done
      return 0
      ;;
    docker)
      while (( j < len )); do
        tok="${words[j]}"
        case "$tok" in
          -H|--host|-c|--context|--config|-l|--log-level|--tlscacert|--tlscert|--tlskey)
            (( j += 2 )); continue ;;
          -*) (( j += 1 )); continue ;;
          *) sub="$tok"; (( j += 1 )); break ;;
        esac
      done
      _is_safe_subcmd_token "$sub" && _SEG_KIND="docker:${sub}"
      case "$sub" in
        build) _SEG_TIER=2; return 0 ;;
        system|container|ps|inspect)
          # Docker computes sizes in the daemon, outside this client's slice.
          # Never classify an ordinary ps/inspect or a quoted format as a scan.
          if [[ "$sub" == system || "$sub" == container ]]; then
            sub2="${words[j]:-}"
            (( j += 1 ))
          else
            sub2="$sub"
          fi
          case "$sub:$sub2" in
            system:df)
              for tok in "${words[@]:j}"; do
                case "$tok" in --help|-h) return 0 ;; esac
              done
              _IO_INVENTORY=1
              _SEG_KIND=docker:system:df
              _SEG_TIER=2
              ;;
            ps:ps|inspect:inspect|container:ls|container:list|container:ps|container:inspect)
              while (( j < len )); do
                tok="${words[j]}"
                case "$tok" in
                  --) break ;;
                  --format|--filter|--type|-f|-n|--last) (( j += 2 )); continue ;;
                  --size|--size=true|--size=1) _SEG_TIER=2 ;;
                  -[a-zA-Z]*) [[ "$tok" != --* && "$tok" == *s* ]] && _SEG_TIER=2 ;;
                esac
                (( j += 1 ))
              done
              ;;
          esac
          ;;
        buildx|compose)
          while (( j < len )); do
            tok="${words[j]}"
            case "$tok" in
              --builder|-f|--file|-p|--project-name|--env-file|--profile|--project-directory) (( j += 2 )) ;;
              -*) (( j += 1 )) ;;
              *) sub2="$tok"; break ;;
            esac
          done
          _is_safe_subcmd_token "$sub2" && _SEG_KIND="docker:${sub}:${sub2}"
          if [[ "$sub2" == build || "$sub:$sub2" == buildx:du ]]; then _SEG_TIER=2; fi
          ;;
      esac
      return 0
      ;;
    go|cargo)
      while (( j < len )); do
        tok="${words[j]}"
        if [[ "$tok" == -* ]] || [[ "$cmd_base" == "cargo" && "$tok" == +* ]]; then
          (( j += 1 ))
        else
          break
        fi
      done
      if (( j < len )); then
        _is_safe_subcmd_token "${words[j]}" && _SEG_KIND="${cmd_base}:${words[j]}"
        case "${words[j]}" in
          build|test) _SEG_TIER=2 ;;
        esac
      fi
      return 0
      ;;
    python|python3)
      while (( j < len )); do
        tok="${words[j]}"
        case "$tok" in
          -m)
            if (( j + 1 < len )); then
              _is_safe_subcmd_token "${words[j+1]}" && _SEG_KIND="${cmd_base}:${words[j+1]}"
              if [[ "${words[j+1]}" == "pytest" ]]; then
                if _has_targeted_test_args "${words[@]:j+2}"; then
                  _SEG_TIER=1
                else
                  _SEG_TIER=2
                fi
                return 0
              fi
            fi
            (( j += 2 )); continue ;;
          -c) _SEG_KIND="${cmd_base}:inline"; _SEG_TIER=0; return 0 ;;
          -*) (( j += 1 )); continue ;;
          *)
            _is_script_filename "$tok" && _SEG_KIND="${cmd_base}:$(_sanitize_label "${tok##*/}")"
            if _is_heavy_script_name "$tok"; then
              _SEG_TIER=2
            elif _is_medium_script_name "$tok"; then
              _SEG_TIER=1
            fi
            break
            ;;
        esac
      done
      return 0
      ;;
  esac
  return 0
}

_classify_segment() {
  local depth="$1"
  shift
  local words=("$@") len=${#words[@]}
  _SEG_KIND=""
  _SEG_TIER=0

  _skip_command_wrappers "${words[@]}"
  local pos="$_SKIP_POS"
  (( pos < len )) || return 0

  local cmd="${words[pos]}"
  local cmd_base="${cmd##*/}"
  local safe_cmd_base
  safe_cmd_base="$(_sanitize_label "$cmd_base")"
  _SEG_KIND="$safe_cmd_base"
  local rest=("${words[@]:pos+1}")

  # OCV5-1270: a per-step shell helper can execute its positional
  # arguments (e.g. run() { shift; "$@"; }). We cannot know that argv at
  # classification time. Reserve heavy for the command position only;
  # normal argument forwarding to a known command stays unchanged.
  case "$cmd" in
    '$@'|'${@}'|'${@:'*'}'|'$*'|'${*}'|'${*:'*'}')
      _SEG_KIND=positional_exec
      _SEG_TIER=2
      return 0 ;;
  esac

  case "$cmd_base" in
    bash|sh|dash|zsh)
      _classify_shell_wrapper "$depth" "$safe_cmd_base" "${rest[@]}"
      return 0
      ;;
    tsc|tsgo|vue-tsc|make|gmake|ninja|playwright|chromium|chromium-headless-shell|chrome|google-chrome|vite|esbuild|webpack)
      [[ "$cmd_base" != tsc ]] || _note_ts_cli "${rest[@]}"
      _SEG_KIND="$cmd_base"
      _SEG_TIER=2
      return 0
      ;;
    biome)
      _SEG_KIND="biome"
      _SEG_TIER=1
      return 0
      ;;
    vitest|jest|pytest)
      _SEG_KIND="$cmd_base"
      if _has_targeted_test_args "${rest[@]}"; then
        _SEG_TIER=1
      else
        _SEG_TIER=2
      fi
      return 0
      ;;
    tsx)
      _SEG_KIND="tsx"
      _classify_tsx_args "${rest[@]}"
      return 0
      ;;
    git|gh|systemctl)
      local j=0 tok
      while (( j < ${#rest[@]} )); do
        tok="${rest[j]}"
        case "$tok" in
          -C|-c|--git-dir|--work-tree) (( j += 2 )) ;;
          -*) (( j += 1 )) ;;
          *) _is_safe_subcmd_token "$tok" && _SEG_KIND="${cmd_base}:${tok}"; break ;;
        esac
      done
      _SEG_TIER=0
      return 0
      ;;
    npm|npx|bun|bunx|pnpm|yarn)
      _classify_pkg_runner "$cmd_base" "${rest[@]}"
      return 0
      ;;
    node|docker|go|cargo|python|python3)
      _classify_runtime_tool "$cmd_base" "${rest[@]}"
      return 0
      ;;
  esac

  if _is_heavy_script_name "$cmd_base"; then
    _SEG_KIND="$safe_cmd_base"
    _SEG_TIER=2
    return 0
  fi
  if _is_medium_script_name "$cmd_base"; then
    _SEG_KIND="$safe_cmd_base"
    _SEG_TIER=1
    return 0
  fi
  return 0
}

# ─── Extract command substitutions $(...) and `...` outside single quotes ─────
# Populates _CMD_SUBSTS with inner command strings from unquoted and double-quoted
# regions so commands like `echo "$(npx tsc -b)"` or `echo \`vitest run\`` cannot
# hide heavy work inside arguments, while single-quoted `'$(npx tsc -b)'` stays light.
_CMD_SUBSTS=()

_extract_cmd_substs_scan() {
  local src="$1"
  local heredoc_expand="${2:-0}"
  local len=${#src}
  local i=0 ch next
  local in_sq=0 in_dq=0
  local -a e_delims=() e_strips=() e_quoteds=()

  while (( i < len )); do
    ch="${src:i:1}"
    if (( heredoc_expand )); then
      if [[ "$ch" == '\' && $(( i + 1 )) -lt len ]]; then
        (( i += 2 ))
        continue
      fi
    else
      if (( in_sq )); then
        if [[ "$ch" == "'" ]]; then
          in_sq=0
        fi
        (( i += 1 ))
        continue
      fi

      if (( in_dq )); then
        if [[ "$ch" == '\' && $(( i + 1 )) -lt len ]]; then
          (( i += 2 ))
          continue
        elif [[ "$ch" == '"' ]]; then
          in_dq=0
          (( i += 1 ))
          continue
        fi
      else
        if [[ "$ch" == '\' && $(( i + 1 )) -lt len ]]; then
          (( i += 2 ))
          continue
        elif [[ "$ch" == "'" ]]; then
          in_sq=1
          (( i += 1 ))
          continue
        elif [[ "$ch" == '"' ]]; then
          in_dq=1
          (( i += 1 ))
          continue
        elif [[ "$ch" == '#' ]] && { (( i == 0 )) || [[ "${src:i-1:1}" == ' ' || "${src:i-1:1}" == $'\t' || "${src:i-1:1}" == $'\n' || "${src:i-1:1}" == ';' ]]; }; then
          while (( i < len )) && [[ "${src:i:1}" != $'\n' ]]; do
            (( i += 1 ))
          done
          continue
        elif [[ "$ch" == '<' ]] && _parse_heredoc_op "$src" "$i"; then
          e_delims+=("$_HD_DELIM")
          e_strips+=("$_HD_STRIP")
          e_quoteds+=("$_HD_QUOTED")
          i="$_HD_NEXT_POS"
          continue
        elif [[ "$ch" == $'\n' ]] && (( ${#e_delims[@]} > 0 )); then
          (( i += 1 ))
          local ek
          for (( ek = 0; ek < ${#e_delims[@]}; ek += 1 )); do
            _consume_heredoc_body "$src" "$i" "${e_delims[ek]}" "${e_strips[ek]}"
            i="$_HD_NEXT_POS"
            if (( e_quoteds[ek] == 0 )); then
              _extract_cmd_substs_scan "$_HD_BODY" 1
            fi
          done
          e_delims=()
          e_strips=()
          e_quoteds=()
          continue
        fi
      fi
    fi

    # $(...) command substitution (active unquoted, inside double quotes, and inside unquoted heredocs)
    if [[ "$ch" == '$' && $(( i + 1 )) -lt len && "${src:i+1:1}" == '(' ]]; then
      (( i += 2 ))
      local pdepth=1 sub="" s_sq=0 s_dq=0 sch
      local -a sub_delims=() sub_strips=()
      while (( i < len && pdepth > 0 )); do
        sch="${src:i:1}"
        if (( s_sq )); then
          sub+="$sch"
          [[ "$sch" == "'" ]] && s_sq=0
        elif (( s_dq )); then
          if [[ "$sch" == '\' && $(( i + 1 )) -lt len ]]; then
            sub+="$sch${src:i+1:1}"
            (( i += 1 ))
          else
            sub+="$sch"
            [[ "$sch" == '"' ]] && s_dq=0
          fi
        else
          if [[ "$sch" == '\' && $(( i + 1 )) -lt len ]]; then
            sub+="$sch${src:i+1:1}"
            (( i += 1 ))
          elif [[ "$sch" == "'" ]]; then
            s_sq=1
            sub+="$sch"
          elif [[ "$sch" == '"' ]]; then
            s_dq=1
            sub+="$sch"
          elif [[ "$sch" == '#' ]] && { [[ -z "$sub" ]] || [[ "${sub: -1}" == ' ' || "${sub: -1}" == $'\t' || "${sub: -1}" == $'\n' || "${sub: -1}" == ';' ]]; }; then
            while (( i < len )) && [[ "${src:i:1}" != $'\n' ]]; do
              sub+="${src:i:1}"
              (( i += 1 ))
            done
            continue
          elif [[ "$sch" == '<' ]] && _parse_heredoc_op "$src" "$i"; then
            sub+="${src:i:_HD_NEXT_POS-i}"
            sub_delims+=("$_HD_DELIM")
            sub_strips+=("$_HD_STRIP")
            i="$_HD_NEXT_POS"
            continue
          elif [[ "$sch" == $'\n' ]] && (( ${#sub_delims[@]} > 0 )); then
            sub+=$'\n'
            (( i += 1 ))
            local sk body_start
            for (( sk = 0; sk < ${#sub_delims[@]}; sk += 1 )); do
              body_start="$i"
              _consume_heredoc_body "$src" "$i" "${sub_delims[sk]}" "${sub_strips[sk]}"
              sub+="${src:body_start:_HD_NEXT_POS-body_start}"
              i="$_HD_NEXT_POS"
            done
            sub_delims=()
            sub_strips=()
            continue
          elif [[ "$sch" == '(' ]]; then
            (( pdepth += 1 ))
            sub+="$sch"
          elif [[ "$sch" == ')' ]]; then
            (( pdepth -= 1 ))
            if (( pdepth > 0 )); then
              sub+="$sch"
            fi
          else
            sub+="$sch"
          fi
        fi
        (( i += 1 ))
      done
      if [[ -n "$sub" ]]; then
        _CMD_SUBSTS+=("$sub")
      fi
      continue
    fi

    # `...` backtick command substitution (active unquoted, inside double quotes, and inside unquoted heredocs)
    if [[ "$ch" == '`' ]]; then
      (( i += 1 ))
      local bsub="" bch
      while (( i < len )); do
        bch="${src:i:1}"
        if [[ "$bch" == '\' && $(( i + 1 )) -lt len ]]; then
          next="${src:i+1:1}"
          case "$next" in
            '$'|'`'|'\') bsub+="$next" ;;
            *) bsub+="$bch$next" ;;
          esac
          (( i += 2 ))
          continue
        elif [[ "$bch" == '`' ]]; then
          (( i += 1 ))
          break
        else
          bsub+="$bch"
          (( i += 1 ))
        fi
      done
      if [[ -n "$bsub" ]]; then
        _CMD_SUBSTS+=("$bsub")
      fi
      continue
    fi

    (( i += 1 ))
  done
}

_extract_cmd_substs() {
  _CMD_SUBSTS=()
  _extract_cmd_substs_scan "$1" 0
}

# Classifies $1 across all segments and command substitutions.
# Sets _CMD_TIER to max tier (0=light, 1=medium, 2=heavy) and _LAST_MATCH_KIND to
# the sanitized kind of the highest-tier triggering segment (or first meaningful
# non-cd/export segment when light).
_LAST_MATCH_KIND=""
_CMD_TIER=0

_classify_cmd_tier() {
  local cmd_str="$1"
  local depth="${2:-0}"
  local max_tier=0
  local match_kind=""
  local first_light_kind=""
  # Preserve the first heavy label but still account for later compilers
  # and inventories. The lexer still decides whether a token is a command.
  local seek_inventory=0 seek_ts=0
  if [[ "$cmd_str" == *docker* ]]; then seek_inventory=1; fi
  if [[ "$cmd_str" == *tsc* || "$cmd_str" == *typecheck* || "$cmd_str" == *build* || "$cmd_str" == *bundle* ]]; then seek_ts=1; fi

  _tokenize_shell_cmd "$cmd_str"
  local -a local_hd_bodies=() local_hd_is_shell=()
  if (( ${#_HEREDOC_BODIES[@]} > 0 )); then
    local_hd_bodies=("${_HEREDOC_BODIES[@]}")
    local_hd_is_shell=("${_HEREDOC_IS_SHELL[@]}")
  fi
  if (( ${#_TOKENS[@]} > 0 )); then
    local local_tokens=("${_TOKENS[@]}")
    local tok_count=${#local_tokens[@]}
    local seg=() idx=0 tok

    while (( idx < tok_count )); do
      tok="${local_tokens[idx]}"
      if [[ "$tok" == "$_TOK_SEP" ]]; then
        if (( ${#seg[@]} > 0 )); then
          _classify_segment "$depth" "${seg[@]}"
          if (( _SEG_TIER > max_tier )); then
            max_tier="$_SEG_TIER"
            match_kind="${_SEG_KIND:-}"
            if (( max_tier >= 2 && !seek_ts && (!seek_inventory || _IO_INVENTORY) )); then
              _CMD_TIER=2
              _LAST_MATCH_KIND="${match_kind:-heavy}"
              return 0
            fi
          fi
          if (( _SEG_TIER == 0 )) && [[ -z "$first_light_kind" && -n "$_SEG_KIND" && "$_SEG_KIND" != "cd" && "$_SEG_KIND" != "export" && "$_SEG_KIND" != "true" && "$_SEG_KIND" != "logger" ]]; then
            first_light_kind="$_SEG_KIND"
          fi
          seg=()
        fi
      else
        seg+=("$tok")
      fi
      (( idx += 1 ))
    done

    if (( ${#seg[@]} > 0 )); then
      _classify_segment "$depth" "${seg[@]}"
      if (( _SEG_TIER > max_tier )); then
        max_tier="$_SEG_TIER"
        match_kind="${_SEG_KIND:-}"
        if (( max_tier >= 2 && !seek_ts && (!seek_inventory || _IO_INVENTORY) )); then
          _CMD_TIER=2
          _LAST_MATCH_KIND="${match_kind:-heavy}"
          return 0
        fi
      fi
      if (( _SEG_TIER == 0 )) && [[ -z "$first_light_kind" && -n "$_SEG_KIND" && "$_SEG_KIND" != "cd" && "$_SEG_KIND" != "export" && "$_SEG_KIND" != "true" && "$_SEG_KIND" != "logger" ]]; then
        first_light_kind="$_SEG_KIND"
      fi
    fi
  fi

  # Recursively classify heredoc bodies fed to shell interpreters (e.g. bash <<'EOF' / cat <<'EOF' | sh)
  if (( depth < 4 && ${#local_hd_bodies[@]} > 0 )); then
    local hidx
    for (( hidx = 0; hidx < ${#local_hd_bodies[@]}; hidx += 1 )); do
      if (( local_hd_is_shell[hidx] )); then
        _classify_cmd_tier "${local_hd_bodies[hidx]}" $(( depth + 1 ))
        if (( _CMD_TIER > max_tier )); then
          max_tier="$_CMD_TIER"
          match_kind="${_LAST_MATCH_KIND:-}"
          if (( max_tier >= 2 && !seek_ts && (!seek_inventory || _IO_INVENTORY) )); then
            _CMD_TIER=2
            _LAST_MATCH_KIND="${match_kind:-heavy}"
            return 0
          fi
        fi
      fi
    done
  fi

  # Also recursively classify any $(...) / `...` command substitutions outside single quotes
  if (( depth < 4 )) && [[ "$cmd_str" == *'$('* || "$cmd_str" == *'`'* ]]; then
    _extract_cmd_substs "$cmd_str"
    if (( ${#_CMD_SUBSTS[@]} > 0 )); then
      local local_substs=("${_CMD_SUBSTS[@]}")
      local sub
      for sub in "${local_substs[@]}"; do
        _classify_cmd_tier "$sub" $(( depth + 1 ))
        if (( _CMD_TIER > max_tier )); then
          max_tier="$_CMD_TIER"
          match_kind="${_LAST_MATCH_KIND:-}"
          if (( max_tier >= 2 && !seek_ts && (!seek_inventory || _IO_INVENTORY) )); then
            _CMD_TIER=2
            _LAST_MATCH_KIND="${match_kind:-heavy}"
            return 0
          fi
        fi
      done
    fi
  fi

  _CMD_TIER="$max_tier"
  if (( max_tier > 0 )); then
    _LAST_MATCH_KIND="${match_kind:-$(_tier_to_class "$max_tier")}"
  elif (( depth == 0 )) && [[ -n "$first_light_kind" ]]; then
    _LAST_MATCH_KIND="$first_light_kind"
  fi
  return 0
}

# ─── Case B: Protocol channels (scp / sftp-server / rsync --server) ───────────
if _is_protocol_channel "$_RAW_CMD"; then
  if (( _CLI_CLASSIFY_ONLY )); then
    printf 'light\n'
    exit 0
  fi
  _log_syslog "action=passthrough class=light reason=protocol cmd_kind=${_PROTO_KIND:-protocol} pid=${_GATE_PID}"
  export OC_HOST_GATE_ACTIVE=1
  exec /bin/bash -c "$_RAW_CMD"
fi

# ─── Resolve caller metadata (env + wrapper + leading INNER_CMD prefixes) ─────
_extract_leading_env_overrides "$_INNER_CMD"

# Caller metadata (sanitized; precedence: inline INNER_CMD > wrapper > env)
_RAW_CALLER_SESSION="${_INLINE_CALLER_SESSION:-${_WRAPPER_SESSION:-${OC_CALLER_SESSION:-unknown}}}"
CALLER_SESSION="$(_sanitize_label "${_RAW_CALLER_SESSION:-unknown}")"
if [[ -n "$_INLINE_HOST_DETACH" ]]; then
  OC_HOST_DETACH="$_INLINE_HOST_DETACH"
elif [[ -n "$_WRAPPER_DETACH" ]]; then
  OC_HOST_DETACH="$_WRAPPER_DETACH"
else
  OC_HOST_DETACH="${OC_HOST_DETACH:-0}"
fi
[[ "$OC_HOST_DETACH" == "1" ]] || OC_HOST_DETACH="0"

# Host-authoritative gate tunables (NEVER overridable from SSH_ORIGINAL_COMMAND)
SLOTS_DIR="${OC_HOST_GATE_SLOTS_DIR:-/run/oc-host-cmd/slots}"
_MAX_POOL_SLOTS=16
HEAVY_SLOTS="${OC_HOST_HEAVY_SLOTS:-3}"
if ! [[ "$HEAVY_SLOTS" =~ ^[0-9]+$ ]] || (( HEAVY_SLOTS < 1 || HEAVY_SLOTS > _MAX_POOL_SLOTS )); then
  HEAVY_SLOTS=3
fi

MEDIUM_SLOTS="${OC_HOST_MEDIUM_SLOTS:-2}"
if ! [[ "$MEDIUM_SLOTS" =~ ^[0-9]+$ ]] || (( MEDIUM_SLOTS < 1 || MEDIUM_SLOTS > _MAX_POOL_SLOTS )); then
  MEDIUM_SLOTS=2
fi

MIN_AVAIL_MB="${OC_HOST_MIN_AVAIL_MB:-2500}"
if ! [[ "$MIN_AVAIL_MB" =~ ^[0-9]+$ ]]; then
  MIN_AVAIL_MB=2500
fi

MAX_SWAP_PCT="${OC_HOST_CMD_MAX_SWAP_PCT:-85}"
if ! [[ "$MAX_SWAP_PCT" =~ ^[0-9]+$ ]] || (( MAX_SWAP_PCT < 1 || MAX_SWAP_PCT > 100 )); then
  MAX_SWAP_PCT=85
fi
SWAP_BREAKER_ENFORCE="${OC_HOST_CMD_SWAP_BREAKER_ENFORCE:-0}"

WAIT_TIMEOUT_SEC="${OC_HOST_WAIT_TIMEOUT_SEC:-180}"
if ! [[ "$WAIT_TIMEOUT_SEC" =~ ^[0-9]+$ ]]; then
  WAIT_TIMEOUT_SEC=180
fi

# OCV5-1284/1632: ordinary admission gets 180s. Confirmed release and
# verified compiler handoff share the existing 20min TOTAL ceiling.
# Compiler waits never extend an explicit caller deadline.
RELEASE_GRACE_SEC="${OC_HOST_RELEASE_GRACE_SEC:-1200}"
if [[ -n "${OC_HOST_WAIT_TIMEOUT_SEC:-}" && -z "${OC_HOST_RELEASE_GRACE_SEC:-}" ]]; then
  RELEASE_GRACE_SEC=0
fi
if [[ ! "$RELEASE_GRACE_SEC" =~ ^(0|[1-9][0-9]{0,3})$ ]] ||
   (( RELEASE_GRACE_SEC > 1200 || WAIT_TIMEOUT_SEC == 0 )); then
  RELEASE_GRACE_SEC=0
fi

POLL_INTERVAL_SEC="${OC_HOST_POLL_INTERVAL_SEC:-1}"
if ! [[ "$POLL_INTERVAL_SEC" =~ ^[0-9]+([.][0-9]+)?$ ]]; then
  POLL_INTERVAL_SEC=1
fi

HOST_SLICE="${OC_HOST_SLICE:-oc-host-cmd.slice}"
CGROUP_ROOT="${OC_HOST_CGROUP_ROOT:-/sys/fs/cgroup}"
DEFAULT_NODE_MAX_OLD_SPACE_MB="${OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB:-3072}"
if ! [[ "$DEFAULT_NODE_MAX_OLD_SPACE_MB" =~ ^[0-9]+$ ]] || (( DEFAULT_NODE_MAX_OLD_SPACE_MB < 128 )); then
  DEFAULT_NODE_MAX_OLD_SPACE_MB=3072
fi

MEDIUM_NODE_MAX_OLD_SPACE_MB="${OC_HOST_MEDIUM_NODE_MAX_OLD_SPACE_MB:-1536}"
if ! [[ "$MEDIUM_NODE_MAX_OLD_SPACE_MB" =~ ^[0-9]+$ ]] || (( MEDIUM_NODE_MAX_OLD_SPACE_MB < 128 )); then
  MEDIUM_NODE_MAX_OLD_SPACE_MB=1536
fi

HEAVY_OOM_SCORE_ADJ="${OC_HOST_HEAVY_OOM_SCORE_ADJ:-500}"
if ! [[ "$HEAVY_OOM_SCORE_ADJ" =~ ^-?[0-9]+$ ]] || (( HEAVY_OOM_SCORE_ADJ < -1000 || HEAVY_OOM_SCORE_ADJ > 1000 )); then
  HEAVY_OOM_SCORE_ADJ=500
fi
OOM_SCORE_ADJ_FILE="${OC_HOST_OOM_SCORE_ADJ_FILE:-/proc/self/oom_score_adj}"

# ─── Authoritative Classification (RAW + INNER; monotonic: never downgrade) ──
_EXPLICIT_CLASS=""
if [[ -n "$_INLINE_HOST_CLASS" ]]; then
  _EXPLICIT_CLASS="$_INLINE_HOST_CLASS"
elif [[ -n "$_WRAPPER_CLASS" ]]; then
  _EXPLICIT_CLASS="$_WRAPPER_CLASS"
elif [[ -n "${OC_HOST_CLASS:-}" ]]; then
  _EXPLICIT_CLASS="$OC_HOST_CLASS"
fi

_AUTO_TIER=0
_IO_INVENTORY=0
_CMD_KIND=""

if (( _MULTI_B64_SMUGGLE )); then
  _AUTO_TIER=2
  _CMD_KIND="multi-b64-payload"
else
  _LAST_MATCH_KIND=""
  _CMD_TIER=0
  _classify_cmd_tier "$_RAW_CMD" 0
  _raw_tier="$_CMD_TIER"
  _raw_kind="$_LAST_MATCH_KIND"

  _AUTO_TIER="$_raw_tier"
  _CMD_KIND="${_raw_kind:-cmd}"

  if (( _IS_WRAPPER_PAYLOAD )); then
    _LAST_MATCH_KIND=""
    _CMD_TIER=0
    _classify_cmd_tier "$_INNER_CMD" 0
    if (( _CMD_TIER > _AUTO_TIER )); then
      _AUTO_TIER="$_CMD_TIER"
      _CMD_KIND="${_LAST_MATCH_KIND:-$(_tier_to_class "$_AUTO_TIER")}"
    elif (( _AUTO_TIER == 0 )) && [[ -n "$_LAST_MATCH_KIND" ]]; then
      _CMD_KIND="$_LAST_MATCH_KIND"
    fi
  fi
fi
if (( _IO_INVENTORY )); then
  # Optional inventory is never queued ahead of actual work. One attempt;
  # the entire command either starts normally or gets explicit NOT STARTED.
  _CMD_KIND=docker:system:df
  _AUTO_TIER=2
  WAIT_TIMEOUT_SEC=0
  RELEASE_GRACE_SEC=0
fi
_CMD_KIND="$(_sanitize_label "${_CMD_KIND:-cmd}")"

_FINAL_TIER="$_AUTO_TIER"
_EXPLICIT_TIER="$(_class_to_tier "$_EXPLICIT_CLASS")"
if (( _EXPLICIT_TIER >= 0 )); then
  if (( _EXPLICIT_TIER < _AUTO_TIER )); then
    _log_syslog "action=warn reason=ignored_downgrade requested=${_EXPLICIT_CLASS} enforced=$(_tier_to_class "$_AUTO_TIER") session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
  elif (( _EXPLICIT_TIER > _AUTO_TIER )); then
    _FINAL_TIER="$_EXPLICIT_TIER"
  fi
fi

_CMD_CLASS="$(_tier_to_class "$_FINAL_TIER")"

if (( _CLI_CLASSIFY_ONLY )); then
  printf '%s\n' "$_CMD_CLASS"
  exit 0
fi

# Observation only: the local budget still starts at _start_ms below.
# /proc/uptime is CLOCK_BOOTTIME (10 ms resolution). Never derive the key
# from an SSH variable, a command, a session, a snapshot or a guest nonce.
_gate_terminal() {
  local rc="$1" now action=exit
  trap - EXIT
  trap '' INT TERM HUP
  now=$(_now_ms)
  if [[ -n "$_pre_pid" ]]; then
    kill -TERM "$_pre_pid" 2>/dev/null || true
    wait "$_pre_pid" 2>/dev/null || true
    _pre_offload_ms=$((now - _pre_begin))
  fi
  if [[ "$_phase" == admission && "$_e2e_wait_ms" == - ]]; then
    _e2e_wait_ms=$((now - _submit_ms))
  fi
  if (( _cancelled )); then action=cancel; fi
  _log_syslog "action=$action terminal=1 class=$_CMD_CLASS job_id=$_JOB_ID phase=$_phase route=$_route rc=$rc timed_out=$_timed_out elapsed_ms=$((now - _submit_ms)) e2e_wait_ms=$_e2e_wait_ms"
}

if [[ "$_CMD_CLASS" != light ]]; then
  _JOB_ID="g-${_GATE_PID}-${RANDOM}"
  _submit_ms=$(_now_ms)
  read -r _uuid < /proc/sys/kernel/random/uuid || _uuid=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  _OP_KEY=${_uuid//-/}
  _pre_pid="" _pre_offload_ms=0 _e2e_wait_ms=- _timed_out=0 _cancelled=0
  _phase=admission _route=local
  trap '_gate_terminal "$?"' EXIT
  trap '_cancelled=1; exit 130' INT
  trap '_cancelled=1; exit 143' TERM
  trap '_cancelled=1; exit 129' HUP
  _log_syslog "action=submit terminal=0 class=$_CMD_CLASS job_id=$_JOB_ID submit_ms=$_submit_ms cmd_kind=$_CMD_KIND"
fi

# OCV5-1657: selectors serialize a single scheduling decision. An inline
# maintenance drain must not reserve either of them while waiting for a
# compiler. Catch both direct flock and the FD-redirection form of the
# incident. This is an operator guardrail, not a parser for arbitrary scripts.
_selector_path='[^;&|[:space:]]*/(heavy|medium|joint)\.admission([^[:alnum:]_.-]|$)'
_selector_redir='[<>]+[[:blank:]]*'"$_selector_path"
_selector_flock=$'(^|[;&|(\n])[[:blank:]]*((if|then|!|exec)[[:blank:]]+)?(/usr/bin/|/bin/)?flock[[:blank:]]+'
_selector_direct="$_selector_flock"'([^;&|[:space:]]+[[:blank:]]+)*'"$_selector_path"
if [[ "$_INNER_CMD" == *.admission* && "$_INNER_CMD" =~ $_selector_flock &&
      ( "$_INNER_CMD" =~ $_selector_redir || "$_INNER_CMD" =~ $_selector_direct ) ]]; then
  _log_syslog "action=reject rc=75 class=$_CMD_CLASS reason=manual_admission_lock pid=$_GATE_PID cmd_kind=$_CMD_KIND"
  printf '%s\n' '[oc-host-cmd-gate] EX_TEMPFAIL (75): not started (reason=manual_admission_lock). Do not drain under an admission lock. Use the guarded v5-host-disk-gc.sh commit window.' >&2
  exit 75
fi

# ─── Light Path: zero-queue direct exec ───────────────────────────────────────
if [[ "$_CMD_CLASS" == "light" ]]; then
  _log_syslog "action=passthrough class=light session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
  export OC_HOST_GATE_ACTIVE=1
  exec /bin/bash -c "$_RAW_CMD"
fi

# ─── Gated Path (heavy or medium pool): private slots + live quota + MemAvail ─
_POOL="$_CMD_CLASS"
if [[ "$_POOL" == "medium" ]]; then
  _POOL_SLOTS="$MEDIUM_SLOTS"
  _POOL_NODE_MAX_OLD_SPACE_MB="$MEDIUM_NODE_MAX_OLD_SPACE_MB"
else
  _POOL="heavy"
  _POOL_SLOTS="$HEAVY_SLOTS"
  _POOL_NODE_MAX_OLD_SPACE_MB="$DEFAULT_NODE_MAX_OLD_SPACE_MB"
fi
_ORIG_UMASK="$(umask)"
umask 077
mkdir -p "$SLOTS_DIR"
chmod 0700 "$SLOTS_DIR"

# Keep the same nested-batch veto for the queue and the final selector.
_PLAN_BATCH=0
case "$_CMD_KIND" in
  npm:test|npm:run:test*|npm:run-script:test*|npm:run:check:v5*|npm:run-script:check:v5*) _PLAN_BATCH=1 ;;
esac

# Only the host classifier chooses a fixed family. This is negative
# admission, never authority to enter test-mutex.sh or run a test.
_TEST_FAMILY=""
case "$_CMD_KIND" in
  npm:run:test:web-react|npm:run-script:test:web-react) _TEST_FAMILY=web-react ;;
  npm:run:test:gateway|npm:run-script:test:gateway) _TEST_FAMILY=gateway ;;
  npm:run:test:commercial|npm:run-script:test:commercial|\
  npm:run:test:commercial:unit|npm:run-script:test:commercial:unit|\
  npm:run:test:commercial:integ|npm:run-script:test:commercial:integ|\
  npm:run:test:commercial:prompt-queue|npm:run-script:test:commercial:prompt-queue) _TEST_FAMILY=commercial ;;
esac
_FAMILY_LAUNCH=""
if [[ -n "$_TEST_FAMILY" ]]; then
  # Test environments with private slots must not observe live host locks.
  _TEST_DIR="${OC_TEST_MUTEX_LOCK_DIR:-/var/lock}"
  if [[ "$SLOTS_DIR" != /run/oc-host-cmd/slots && -z "${OC_TEST_MUTEX_LOCK_DIR:-}" ]]; then
    _TEST_DIR="$SLOTS_DIR"
  fi
  _TEST_LOCK="$_TEST_DIR/oc-test-$_TEST_FAMILY.lock"
  # Bridge the startup gap for simple direct calls only. In a larger
  # pipeline we cannot assume the entire shell belongs to a single family.
  _DIRECT_TEST='^[[:space:]]*(cd[[:space:]]+[[:alnum:]_./-]+[[:space:]]*(&&|;)[[:space:]]*)?npm[[:space:]]+(run|run-script)[[:space:]]+test:[a-z:-]+([[:space:]]+[[:alnum:]_./:=-]+)*[[:space:]]*$'
  if [[ "$_INNER_CMD" =~ $_DIRECT_TEST ]]; then
    _FAMILY_LAUNCH="$SLOTS_DIR/family.$_TEST_FAMILY.launch"
  fi
fi

# Negative hint for cold sibling compiles. A matching stamp never
# grants a slot or validates a snapshot. Restrict to literal, single
# invocations; the original pressure/ledger/FIFO checks remain authoritative.
_ROOT_TSC_BUDGET=0
_TSC_PROJECT=""
_tsc_needs_cold_lock() {
  [[ ! -e "$1/packages/protocol/dist-types" ||
     ( -n "$_TSC_PROJECT" && "$_TSC_PROJECT" != root &&
       ! -f "$1/packages/$_TSC_PROJECT/dist-types/.tsbuildinfo" ) ]]
}

_rewrite_pool_command() {
  _INNER_CMD="$1"
  if (( _IS_WRAPPER_PAYLOAD )) && [[ -n "${_b64_first:-}" && "$_RAW_CMD" == *"$_b64_first"* ]]; then
    local _split_b64
    _split_b64="$(printf '%s' "$_INNER_CMD" | base64 | tr -d '\n\r ')"
    _RAW_CMD="${_RAW_CMD//"$_b64_first"/$_split_b64}"
  else
    _RAW_CMD="$_INNER_CMD"
  fi
}

# Before heavy slots or FIFO. Only a confirmed pre-RUN refusal permits replay.
_try_pre_slot_pool_offload() {
  # Fixed labels only, consumed once by the existing keyed queue record.
  # Preserve first-failed-guard order; never reparse or log a path/argument.
  _pool_skip_reason=not_heavy
  [[ "$_POOL" == heavy ]] || return 0
  _pool_skip_reason=disabled
  [[ "${OC_HOST_POOL_PRE_OFFLOAD:-1}" == "1" ]] || return 0
  _pool_skip_reason=detached
  [[ "$OC_HOST_DETACH" == "0" ]] || return 0
  _pool_skip_reason=not_offloadable_cmd
  (( !_IO_INVENTORY && !_MULTI_B64_SMUGGLE )) || return 0
  if [[ "${OC_V5_WORKTREE_AUTO_POOL:-}" == "0" ||
        "$_INNER_CMD" == *OC_V5_WORKTREE_AUTO_POOL=0* ||
        "$_RAW_CMD" == *OC_V5_WORKTREE_AUTO_POOL=0* ]]; then
    _pool_skip_reason=disabled
    return 0
  fi

  _pool_skip_reason=missing_socket
  local pool_sock="${OC_HOST_POOL_SOCK:-/run/oc-v5-pool/guest.sock}"
  if [[ "$SLOTS_DIR" != /run/oc-host-cmd/slots && -z "${OC_HOST_POOL_SOCK:-}" ]]; then
    return 0
  fi
  [[ -S "$pool_sock" ]] || return 0

  local direct="^cd ['\"]?(/[A-Za-z0-9_./-]+)['\"]? && ([A-Za-z0-9_./:= -]+)( && (.+))?$"
  _pool_skip_reason=not_offloadable_cmd
  [[ "$_INNER_CMD" =~ $direct ]] || return 0
  local dir="${BASH_REMATCH[1]}" cmd="${BASH_REMATCH[2]}" tail_cmd="${BASH_REMATCH[4]:-}"
  cmd="${cmd%"${cmd##*[![:space:]]}"}"
  _pool_skip_reason=untrusted_worktree
  [[ "$dir" != *"/.."* && "$dir" != */./* && "$dir" != *//* && "$dir" != */ ]] || return 0

  if [[ -n "${OC_HOST_POOL_WORKTREES_DIR:-}" ]]; then
    local wt_parent="${OC_HOST_POOL_WORKTREES_DIR%/}"
    [[ "$dir" == "$wt_parent/"* ]] || return 0
    local wt_base="${dir#"$wt_parent/"}"
    [[ "$wt_base" =~ ^(wt-|openclaude-v5-)[A-Za-z0-9_.-]+$ ]] || return 0
  elif [[ "$SLOTS_DIR" == /run/oc-host-cmd/slots ]]; then
    [[ "$dir" =~ ^/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/(wt-|openclaude-v5-)[A-Za-z0-9_.-]+$ ]] || return 0
  else
    [[ "${dir##*/}" =~ ^(wt-|openclaude-v5-)[A-Za-z0-9_.-]+$ ]] || return 0
  fi

  [[ -d "$dir" && ! -L "$dir" && "$(realpath -e -- "$dir" 2>/dev/null)" == "$dir" &&
     -f "$dir/.git" && ! -L "$dir/.git" &&
     -f "$dir/scripts/v5-build-pool.py" && ! -L "$dir/scripts/v5-build-pool.py" &&
     "$(realpath -e -- "$dir/scripts/v5-build-pool.py" 2>/dev/null)" == "$dir/scripts/v5-build-pool.py" ]] || return 0

  local profile="" split_web_build=0
  local tsc_bin='((\./)?node_modules/\.bin/tsc|npx (--no-install )?tsc)'
  local web_proj='(\./)?packages/web-react(/tsconfig\.json|/)?'
  local web_p_re="^${tsc_bin} (-p|--project) ${web_proj} --noEmit$"
  local web_noemit_re="^${tsc_bin} --noEmit (-p|--project) ${web_proj}$"
  local web_b_re="^${tsc_bin} (-b|--build) ${web_proj}( --verbose)?$"
  local root_b_re="^${tsc_bin} (-b|--build)( --verbose)?$"

  _pool_skip_reason=warm
  case "$cmd" in
    'npm run typecheck --workspace packages/web-react'|\
    'npm run typecheck --workspace=packages/web-react'|\
    'npm run-script typecheck --workspace packages/web-react'|\
    'npm run-script typecheck --workspace=packages/web-react'|\
    'npm run typecheck -w packages/web-react')
      [[ ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]] || return 0
      profile="web-ts"
      ;;
    'npm run typecheck'|'npm run-script typecheck')
      if _tsc_needs_cold_lock "$dir" || [[ ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]]; then
        profile="typecheck"
      else
        return 0
      fi
      ;;
    'npm run build:web-react'|'npm run-script build:web-react'|\
    'npm run build --workspace packages/web-react'|\
    'npm run build --workspace=packages/web-react'|\
    'npm run-script build --workspace packages/web-react'|\
    'npm run-script build --workspace=packages/web-react'|\
    'npm run build -w packages/web-react')
      [[ ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]] || return 0
      profile="web-ts"
      split_web_build=1
      ;;
    *)
      if [[ "$cmd" =~ $web_p_re || "$cmd" =~ $web_noemit_re || "$cmd" =~ $web_b_re ]]; then
        [[ ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]] || return 0
        profile="web-ts"
      elif [[ "$cmd" =~ $root_b_re ]]; then
        _tsc_needs_cold_lock "$dir" || return 0
        profile="root-ts"
      else
        _pool_skip_reason=not_offloadable_cmd
        return 0
      fi
      ;;
  esac

  local adapter="$dir/scripts/lib/v5_pool_broker.py"
  # Older worktrees have no typed receipt. Do not try their ambiguous
  # remote-only client, then guess from rc=75 whether the job ran.
  if [[ ! -f "$adapter" || "$(realpath -e -- "$adapter" 2>/dev/null)" != "$adapter" ]] ||
      ! grep -q '^def gate_precheck(' "$adapter"; then
    _pool_skip_reason=missing_adapter
    export OC_V5_WORKTREE_AUTO_POOL_ACTIVE=1
    _route=fallback
    _log_syslog "action=pool_offload_fallback reason=no_adapter profile=$profile job_id=$_JOB_ID"
    return 0
  fi
  _pool_skip_reason=""
  local pool_py="${OC_HOST_POOL_PYTHON:-python3}"
  local rc=0 fd line state=unknown reported=-1 first_start=0
  _phase=pool _route=pool
  _pre_begin=$(_now_ms)
  _log_syslog "action=pool_attempt profile=$profile job_id=$_JOB_ID"
  # Read only fixed, bounded tokens, never log arbitrary worktree output.
  # Keep the adapter PID so HUP/TERM closes its broker response reader.
  exec {fd}< <(
    cd "$dir" || exit 75
    export OC_V5_POOL_OP_KEY="$_OP_KEY" OC_V5_WORKTREE_AUTO_POOL_ACTIVE=1
    if [[ -n "${OC_HOST_POOL_SOCK:-}" && -z "${OC_V5_POOL_SOCK:-}" ]]; then
      export OC_V5_POOL_SOCK="$pool_sock"
    fi
    if [[ -n "${OC_HOST_POOL_WORKTREES_DIR:-}" && -z "${OC_V5_POOL_HOST_DIRECT_ROOT:-}" ]]; then
      export OC_V5_POOL_HOST_DIRECT_ROOT="${OC_HOST_POOL_WORKTREES_DIR%/}"
    fi
    exec "$pool_py" -I -B "$adapter" --gate-precheck "$profile" </dev/null
  )
  _pre_pid=$!
  while IFS= read -r -n 160 line <&"$fd"; do
    if [[ "$line" =~ ^send\ (root-ts|web-ts)\ ([a-f0-9]{32})$ ]]; then
      _log_syslog "action=pool_send profile=${BASH_REMATCH[1]} attempt_key=${BASH_REMATCH[2]} job_id=$_JOB_ID"
    elif [[ "$line" =~ ^decision\ (guest|shared|not_started|root-ts|web-ts|unknown|cancelled)\ ([0-9]{1,3})\ ([01])\ ([0-9]{1,15})$ ]]; then
      state=${BASH_REMATCH[1]} reported=${BASH_REMATCH[2]} _timed_out=${BASH_REMATCH[3]} first_start=${BASH_REMATCH[4]}
    fi
  done
  exec {fd}<&-
  wait "$_pre_pid" || rc=$?
  _pre_pid=""
  _pre_offload_ms=$(( $(_now_ms) - _pre_begin ))
  if [[ "$reported" != "$rc" ]]; then
    state=unknown
    case "$rc" in
      129|130|143) _cancelled=1 ;;
      142) _timed_out=1 ;; # adapter alarm, not a verified guest rc
    esac
  elif (( 10#$first_start >= _submit_ms )); then
    # Pure pool: submit -> first RUN handoff, not total proxy time.
    # A following local phase measures to its own admit/reject instead.
    _e2e_wait_ms=$((10#$first_start - _submit_ms))
  fi
  _route="$state"
  if (( rc == 0 )) && [[ "$state" == guest || "$state" == shared ]]; then
    if (( split_web_build )) || [[ -n "$tail_cmd" ]]; then
      local rewritten
      if (( split_web_build )); then
        _log_syslog "action=pool_offload_split rc=0 class=heavy profile=web-ts job_id=${_JOB_ID} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
        rewritten="cd $dir && npm run bundle:web-react"
        [[ -n "$tail_cmd" ]] && rewritten+=" && $tail_cmd"
      else
        _log_syslog "action=pool_offload_chain rc=0 class=heavy profile=${profile} job_id=${_JOB_ID} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
        rewritten="cd $dir && $tail_cmd"
      fi
      _rewrite_pool_command "$rewritten"
      _route=split
      _ROOT_TSC_BUDGET=0
      _TS_BUILD=0
      _TEST_FAMILY=""
      _FAMILY_LAUNCH=""
      _PAIR_FAMILY=""
      _PAIR_HEAP=0
      _PAIR_TREE=""
      _PAIR_DIR=""
      return 0
    fi
    _log_syslog "action=pool_offload rc=0 class=heavy profile=${profile} job_id=${_JOB_ID} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
    exit 0
  fi

  # Even a verified guest 75 is terminal. Never replay an ambiguous RUN,
  # a cancelled request, a shared failure or an unframed client exit.
  case "$profile:$state:$rc" in
    *:not_started:75|typecheck:root-ts:75|typecheck:web-ts:75) ;;
    *)
      if [[ "$state" == cancelled ]]; then _cancelled=1; fi
      if (( rc == 0 )); then rc=75; fi
      _log_syslog "action=pool_offload_failed profile=$profile job_id=$_JOB_ID outcome=$state rc=$rc timed_out=$_timed_out"
      exit "$rc"
      ;;
  esac
  if [[ "$state" != not_started ]]; then
    # Partial typecheck: keep the original heavy reservation but run only
    # the missing profile. Never downgrade or repeat its completed sibling.
    local missing="node_modules/.bin/tsc -b"
    if [[ "$state" == web-ts ]]; then missing="npm run typecheck --workspace packages/web-react"; fi
    _rewrite_pool_command "cd $dir && $missing${tail_cmd:+ && $tail_cmd}"
  fi
  _route=fallback
  export OC_V5_WORKTREE_AUTO_POOL_ACTIVE=1
  _log_syslog "action=pool_offload_fallback rc=$rc class=heavy profile=$profile job_id=$_JOB_ID session=$CALLER_SESSION pid=$_GATE_PID cmd_kind=$_CMD_KIND outcome=$state timed_out=$_timed_out"
  return 0
}
_try_pre_slot_pool_offload
_phase=admission _e2e_wait_ms=-

_cold_tsc_family() {
  local dir kind head="" command project="" config
  local direct='^[[:space:]]*cd[[:space:]]+(/[a-zA-Z0-9_./-]+)[[:space:]]*(&&|;)[[:space:]]*([^;&|]+)$'
  [[ "$_POOL" == heavy && "$_INNER_CMD" =~ $direct ]] || return 0
  dir="${BASH_REMATCH[1]}"; command="${BASH_REMATCH[3]}"
  [[ "$dir" != *"/.."* && "$dir" != */./* && "$dir" != *//* ]] || return 0
  if [[ "$SLOTS_DIR" == /run/oc-host-cmd/slots ]]; then
    [[ "$dir" =~ ^/var/lib/docker/volumes/oc-v5-data-u[0-9]+/_data/workspace/[a-zA-Z0-9_.-]+$ ||
       "$dir" =~ ^/opt/openclaude/openclaude-v5-[a-zA-Z0-9_.-]+$ ]] || return 0
  fi
  # Literal root or one project from the root solution. No flag stripping,
  # arbitrary filenames, config evaluation, or second parser for pairing.
  local projects='protocol|client-core|kernel|storage|plugin-sdk|mcp-memory|gateway|channels/wechat|commercial|cli'
  local build='^(\./)?node_modules/\.bin/tsc (-b|--build)( (\./)?packages/('"$projects"')(/tsconfig\.json|/)?)?( --verbose)?$'
  if [[ "$command" =~ $build ]]; then
    project=${BASH_REMATCH[5]:-root}
    kind=root
    if [[ "$project" != root ]]; then
      config="$dir/packages/$project/tsconfig.json"
      [[ -f "$config" && "$(realpath -e -- "$config" 2>/dev/null)" == "$config" ]] || return 0
    fi
  else
    case "$command" in
      'npm run typecheck') kind=root ;;
      'npm run typecheck --workspace packages/web-react'|'npm run build --workspace packages/web-react'|'npm run build:web-react')
        kind=web
        [[ ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]] || return 0 ;;
      *) return 0 ;;
    esac
  fi
  if [[ "$kind" == root ]]; then
    [[ -f "$dir/node_modules/.bin/tsc" && ! -L "$dir/node_modules/.bin/tsc" ]] || return 0
  fi
  local stamp="$dir/.v5-worktree-cache.json"
  [[ -f "$stamp" && ! -L "$stamp" && -f "$dir/.git" && ! -L "$dir/.git" ]] || return 0
  # Stale hints can only defer a cold peer. No shell evaluation, VCS
  # invocation, worktree program, or test mutex under the selector.
  local size
  size="$(stat -c '%s' -- "$stamp" 2>/dev/null)" || return 0
  [[ "$size" =~ ^[0-9]{1,4}$ ]] && (( size <= 8192 )) || return 0
  head="$(jq -er 'select(.fresh==0 and .method=="symlink")|.head' "$stamp" 2>/dev/null)" || return 0
  [[ "$head" =~ ^[a-f0-9]{40}$ ]] || return 0
  if [[ -n "$project" && "$_INNER_CMD" == "cd $dir && $command" &&
        "$dir" == */oc-v5-data-u3/_data/workspace/* && ! -L "$dir" &&
        -z "${CI:-}${GITHUB_ACTIONS:-}" ]]; then
    _TSC_PROJECT=$project
  fi
  # The CLI project references commercial. These three build graphs can
  # all reach the same peak, even from a warm tree. Preserve explicit caps.
  if [[ "$_TSC_PROJECT" == root || "$_TSC_PROJECT" == commercial || "$_TSC_PROJECT" == cli ]]; then
    if [[ "${NODE_OPTIONS:-}" =~ --max[-_](old[-_]space|heap)[-_]size ]]; then
      _POOL_NODE_MAX_OLD_SPACE_MB=""
    elif [[ -z "${OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB:-}" ]]; then
      _ROOT_TSC_BUDGET=1
      _POOL_NODE_MAX_OLD_SPACE_MB=4608
      if (( MIN_AVAIL_MB < 6144 )); then MIN_AVAIL_MB=6144; fi
    fi
  fi
  if [[ "$kind" == root ]]; then _tsc_needs_cold_lock "$dir" || return 0; fi
  _TEST_FAMILY="tsc-$kind-$head"
  _TEST_LOCK=""
  _FAMILY_LAUNCH="$SLOTS_DIR/family.$_TEST_FAMILY.launch"
}
_cold_tsc_family
# OCV5-1632: Classify large work across heads, warm builds, wrappers and
# npm fallback. Only the managed solution profiles above can raise V8.
# npm typecheck itself sets 4096 even with a smaller inherited limit.
if [[ "$_POOL" == heavy ]] && (( _TS_BUILD )); then
  if (( _TS_BUILD == 1 )) && [[ "${NODE_OPTIONS:-}" =~ ^--max[-_]old[-_]space[-_]size=([1-9][0-9]{0,3})$ ]] &&
     (( BASH_REMATCH[1] <= 2048 )) && [[ "$_INNER_CMD" != *NODE_OPTIONS* && "$_INNER_CMD" != *--max* ]]; then
    _POOL_NODE_MAX_OLD_SPACE_MB="" # do not override the host cap
  else
    _ROOT_TSC_BUDGET=1
    if (( MIN_AVAIL_MB < 6144 )); then MIN_AVAIL_MB=6144; fi
  fi
fi

# Determine execution backend before pre-writing metadata (so scope_unit is recorded pre-launch)
_systemd_run_bin=""
if [[ "${OC_HOST_SYSTEMD_RUN_BIN+x}" == "x" ]]; then
  if [[ "$OC_HOST_SYSTEMD_RUN_BIN" != "none" && -n "$OC_HOST_SYSTEMD_RUN_BIN" && -x "$OC_HOST_SYSTEMD_RUN_BIN" ]]; then
    _systemd_run_bin="$OC_HOST_SYSTEMD_RUN_BIN"
  fi
else
  if [[ -d /run/systemd/system ]]; then
    _systemd_run_bin="$(command -v systemd-run 2>/dev/null || true)"
  fi
fi

# OCV5-1660: only literal one-shot compilers in distinct managed trees can
# share. The installed gate, not a worktree script or an SSH variable, makes
# the decision. A stamp is a negative eligibility filter, never proof that
# a compilation is warm. Always budget the full original Node heap.
_PAIR_TREE="" _PAIR_DIR="" _PAIR_HEAP=0 _PAIR_FAMILY="" _PAIR_WITH=""
_pair_profile() {
  local dir cmd stamp head size kind=root heap="${_POOL_NODE_MAX_OLD_SPACE_MB:-}"
  local direct='^cd (/[A-Za-z0-9_./-]+) && ([A-Za-z0-9_./: -]+)$'
  (( _ROOT_TSC_BUDGET && !_IO_INVENTORY && !_MULTI_B64_SMUGGLE )) || return 0
  [[ "${OC_HOST_COMPILER_PAIR:-1}" == 1 && "$OC_HOST_DETACH" == 0 &&
     -n "$_systemd_run_bin" && -z "${NODE_OPTIONS:-}${OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB:-}" &&
     "$_INNER_CMD" =~ $direct ]] || return 0
  dir="${BASH_REMATCH[1]}" cmd="${BASH_REMATCH[2]}"
  if [[ "$SLOTS_DIR" == /run/oc-host-cmd/slots ]]; then
    [[ "$dir" =~ ^/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/wt-[A-Za-z0-9_.-]+$ ]] || return 0
  fi
  [[ ! -L "$dir" && "$(realpath -e -- "$dir" 2>/dev/null)" == "$dir" &&
     -f "$dir/.git" && ! -L "$dir/.git" &&
     -x "$dir/node_modules/.bin/tsc" && ! -L "$dir/node_modules/.bin/tsc" ]] || return 0
  case "$cmd" in
    'node_modules/.bin/tsc '*|'./node_modules/.bin/tsc '*) [[ -n "$_TSC_PROJECT" ]] || return 0 ;;
    'npx tsc -b'|'npx tsc --build'|'npx tsc -b --verbose'|'npx tsc --build --verbose'|\
    'npx --no-install tsc -b'|'npx --no-install tsc --build'|'npx --no-install tsc -b --verbose'|'npx --no-install tsc --build --verbose') ;;
    'npm run typecheck') heap=4096 ;;
    'npm run typecheck --workspace packages/web-react'|'npm run build --workspace packages/web-react'|'npm run build:web-react'|\
    'npm run bundle --workspace packages/web-react'|'npm run bundle:web-react'|'npm run-script bundle:web-react') kind=web ;;
    *) return 0 ;;
  esac
  [[ "$heap" =~ ^(3072|4096|4608)$ ]] || return 0
  stamp="$dir/.v5-worktree-cache.json"
  [[ -f "$stamp" && ! -L "$stamp" ]] || return 0
  size=$(stat -c '%s' -- "$stamp" 2>/dev/null) || return 0
  [[ "$size" =~ ^[0-9]{1,4}$ ]] && (( size <= 8192 )) || return 0
  head=$(jq -er 'select(.fresh==0 and .method=="symlink")|.head' "$stamp" 2>/dev/null) || return 0
  [[ "$head" =~ ^[a-f0-9]{40}$ ]] || return 0
  _PAIR_TREE=$(stat -Lc '%d:%i' -- "$dir" 2>/dev/null) || return 0
  [[ "$_PAIR_TREE" =~ ^[0-9]+:[0-9]+$ ]] || return 0
  _PAIR_DIR=$dir _PAIR_HEAP=$heap
  if { [[ "$kind" == root ]] && _tsc_needs_cold_lock "$dir"; } ||
     [[ "$kind" == web && ! -e "$dir/packages/web-react/tsconfig.tsbuildinfo" ]]; then
    _PAIR_FAMILY="tsc-$kind-$head"
  fi
}
_pair_profile

# Read only kernel values and gate-owned metadata. No git, evaluation of
# project files, service calls or waiting in the critical section.
_pair_psi() {
  local key avg rest
  while read -r key avg rest; do
    [[ "$key" == "$2" ]] || continue
    [[ "$avg" =~ ^avg10=([0-9]{1,3})\.[0-9]{2}$ ]] || return 1
    (( 10#${BASH_REMATCH[1]} < $3 ))
    return
  done 2>/dev/null <"$1"
  return 1
}

_pair_counter() {
  local value
  IFS= read -r value 2>/dev/null <"$1" || return 1
  [[ "$value" =~ ^(0|[1-9][0-9]{0,16})$ ]] || return 1
  printf -v "$2" '%s' "$value"
}

_pair_eligible() {
  local meta="$1" k v peer="" heap="" family=unknown unit="" detach="" pid="" ticks="" since=""
  local group holder procs quota period other high hard used swap active peak reserve remaining
  local holder_est incoming_est mib=1048576
  (( _PAIR_HEAP && _budget >= 2 && !_swap_hot && _avail_mb >= 5120 )) || return 1
  [[ -f "$meta" && ! -L "$meta" ]] || return 1
  while IFS='=' read -r k v; do
    case "$k" in
      compiler_tree) peer=$v ;; compiler_heap_mb) heap=$v ;; compiler_family) family=$v ;;
      scope_unit) unit=$v ;; detach) detach=$v ;; child_pid) pid=$v ;;
      child_start_ticks) ticks=$v ;; compiler_start_ms) since=$v ;;
    esac
  done 2>/dev/null <"$meta" || return 1
  [[ "$peer" =~ ^[0-9]+:[0-9]+$ && "$peer" != "$_PAIR_TREE" &&
     "$heap" =~ ^(3072|4096|4608)$ && "$detach" == 0 &&
     "$unit" =~ ^oc-host-cmd-heavy-[0-9]+-[0-9]+$ &&
     "$pid" =~ ^[1-9][0-9]{0,8}$ && "$ticks" =~ ^[1-9][0-9]+$ &&
     "$since" =~ ^[1-9][0-9]{0,14}$ &&
     ( -z "$family" || "$family" =~ ^tsc-(root|web)-[a-f0-9]{40}$ ) &&
     ( -z "$_PAIR_FAMILY" || "$family" != "$_PAIR_FAMILY" ) ]] || return 1
  (( _now >= since + 2000 )) || return 1
  [[ "$(_read_proc_start_ticks "$pid")" == "$ticks" ]] || return 1
  procs=$(_scope_cgroup_procs_path "$unit") || return 1
  holder=${procs%/*} group=${procs%/*/*}
  grep -Fxq -- "$pid" "$procs" 2>/dev/null || return 1
  _pair_counter "$group/memory.high" high && _pair_counter "$group/memory.max" hard &&
    _pair_counter "$group/memory.current" used && _pair_counter "$group/memory.swap.current" swap &&
    _pair_counter "$holder/memory.current" active && _pair_counter "$holder/memory.peak" peak || return 1
  # Budget from observed holder peak + 512 MiB headroom plus incoming compiler
  # envelope rather than summing two worst-case static heap ceilings (> MemoryMax).
  (( active > 0 && active <= used && peak >= active && swap < 256*mib &&
     high <= hard && used <= high )) || return 1
  other=$((used-active))
  (( other >= 256*mib )) || other=$((256*mib))
  holder_est=$((peak + 512*mib))
  incoming_est=$(((_PAIR_HEAP + 512)*mib))
  reserve=$((holder_est + incoming_est))
  remaining=$((reserve-active))
  (( reserve + other <= hard && _avail_mb*mib >= remaining + 1024*mib )) || return 1
  read -r quota period 2>/dev/null <"$group/cpu.max" || return 1
  [[ "$quota" =~ ^[1-9][0-9]{0,11}$ && "$period" =~ ^[1-9][0-9]{0,8}$ ]] &&
    (( quota >= 4*period )) || return 1
  _pair_psi "$group/cpu.pressure" some 30 && _pair_psi "$group/memory.pressure" full 1 &&
    _pair_psi "$group/io.pressure" full 10 && _pair_psi "$_proc_root/pressure/cpu" some 30 &&
    _pair_psi "$_proc_root/pressure/memory" full 1 && _pair_psi "$_proc_root/pressure/io" full 10 || return 1
  [[ ! -L "$_PAIR_DIR" && "$(stat -Lc '%d:%i' -- "$_PAIR_DIR" 2>/dev/null)" == "$_PAIR_TREE" ]]
}

_QUEUE_FILE="" _QUEUE_FD=""
_COMPILER_TICKET="" _COMPILER_FD="" _COMPILER_HEAD=0
DEPLOY_LOCK_PATH="${OC_HOST_DEPLOY_LOCK_PATH:-/run/openclaude-v5-selfhost/deploy.lock}"
LEASE_DB_PATH="${OC_HOST_LEASE_DB_PATH:-/var/lib/openclaude-v5-selfhost/lease.db}"
_DONE_FILE="${SLOTS_DIR}/.done-${_JOB_ID}"
_READY_FILE="${SLOTS_DIR}/.ready-${_JOB_ID}"
_ACQUIRED_SLOT=""
_META_FILE=""
_CHILD_PID=""
_CHILD_PGID=""
_CHILD_START_TICKS=""
_CHILD_EXITED=0
_WD_PID=""
_SCOPE_UNIT=""
_USED_SYSTEMD_SCOPE=0
_USED_SETSID_FALLBACK=0
_FD3_OPEN=0
_FD9_OPEN=0
_CLEANED_UP=0
_STARTED_AT=""
_STARTED_EPOCH=""

_SYSTEMCTL_BIN=""
if [[ "${OC_HOST_SYSTEMCTL_BIN+x}" == "x" ]]; then
  if [[ "$OC_HOST_SYSTEMCTL_BIN" != "none" && -n "$OC_HOST_SYSTEMCTL_BIN" && -x "$OC_HOST_SYSTEMCTL_BIN" ]]; then
    _SYSTEMCTL_BIN="$OC_HOST_SYSTEMCTL_BIN"
  fi
elif [[ -d /run/systemd/system ]]; then
  _SYSTEMCTL_BIN="$(command -v systemctl 2>/dev/null || true)"
fi

# Resolve cgroup.procs for a systemd scope unit, handling BOTH flat paths and
# systemd hierarchical dashed slices (e.g. oc-host-cmd.slice ->
# /sys/fs/cgroup/oc.slice/oc-host.slice/oc-host-cmd.slice/<scope>.scope/cgroup.procs).
_scope_cgroup_procs_path() {
  local scope="$1"
  [[ -n "$scope" ]] || return 1
  local flat="${CGROUP_ROOT}/${HOST_SLICE}/${scope}.scope/cgroup.procs"
  if [[ -r "$flat" ]]; then
    printf '%s\n' "$flat"
    return 0
  fi
  if [[ "$HOST_SLICE" == *-* && "$HOST_SLICE" == *.slice ]]; then
    local base="${HOST_SLICE%.slice}"
    local hier="" acc="" seg=""
    local _old_ifs="$IFS"
    IFS='-'
    for seg in $base; do
      [[ -n "$seg" ]] || continue
      acc="${acc:+${acc}-}${seg}"
      hier="${hier}/${acc}.slice"
    done
    IFS="$_old_ifs"
    local nested="${CGROUP_ROOT}${hier}/${scope}.scope/cgroup.procs"
    if [[ -r "$nested" ]]; then
      printf '%s\n' "$nested"
      return 0
    fi
  fi
  return 1
}

# Check whether the task recorded in a slot .meta file is STILL alive
# (protects quota across gate SIGKILL and OC_HOST_DETACH=1).
_slot_task_is_alive() {
  local meta_f="$1"
  [[ -r "$meta_f" ]] || return 1

  local m_scope="" m_child_pid="" m_child_pgid="" m_child_ticks="" k v
  while IFS='=' read -r k v; do
    case "$k" in
      scope_unit) m_scope="$v" ;;
      child_pid) m_child_pid="$v" ;;
      child_pgid) m_child_pgid="$v" ;;
      child_start_ticks) m_child_ticks="$v" ;;
    esac
  done < "$meta_f"

  # 1. Check systemd scope unit (cgroup.procs non-empty OR systemctl is-active)
  if [[ -n "$m_scope" ]]; then
    local cg_procs=""
    if cg_procs="$(_scope_cgroup_procs_path "$m_scope")"; then
      local first_pid=""
      IFS= read -r first_pid < "$cg_procs" || true
      if [[ "$first_pid" =~ ^[0-9]+$ ]]; then
        return 0
      fi
    fi
    if [[ -n "$_SYSTEMCTL_BIN" ]]; then
      if "$_SYSTEMCTL_BIN" is-active --quiet "${m_scope}.scope" 2>/dev/null; then
        return 0
      fi
    fi
  fi

  # 2. Check child_pid with start-ticks PID-reuse verification
  local pid_reused=0
  if [[ "$m_child_pid" =~ ^[0-9]+$ ]] && (( m_child_pid > 1 )); then
    if kill -0 "$m_child_pid" 2>/dev/null; then
      if [[ "$m_child_ticks" =~ ^[0-9]+$ ]]; then
        local cur_ticks=""
        cur_ticks="$(_read_proc_start_ticks "$m_child_pid" 2>/dev/null || true)"
        if [[ -n "$cur_ticks" && "$cur_ticks" == "$m_child_ticks" ]]; then
          return 0
        else
          pid_reused=1
        fi
      else
        return 0
      fi
    fi
  fi

  # 3. Check process group (catches grandchildren/detached tasks after leader exits)
  if [[ "$m_child_pgid" =~ ^[0-9]+$ ]] && (( m_child_pgid > 1 )); then
    if (( !pid_reused )) || [[ "$m_child_pgid" != "$m_child_pid" ]]; then
      if kill -0 -- "-${m_child_pgid}" 2>/dev/null; then
        return 0
      fi
    fi
  fi

  return 1
}

_write_slot_meta() {
  [[ -n "$_META_FILE" ]] || return 0
  local _prev_umask
  _prev_umask="$(umask)"
  umask 077
  local meta_tmp="${_META_FILE}.tmp.${_GATE_PID}"
  {
    printf 'job_id=%s\n' "$_JOB_ID"
    printf 'gate_pid=%s\n' "$_GATE_PID"
    printf 'pool=%s\n' "$_POOL"
    printf 'slot=%s\n' "$_ACQUIRED_SLOT"
    printf 'scope_unit=%s\n' "$_SCOPE_UNIT"
    printf 'child_pid=%s\n' "$_CHILD_PID"
    printf 'child_pgid=%s\n' "$_CHILD_PGID"
    printf 'child_start_ticks=%s\n' "$_CHILD_START_TICKS"
    printf 'detach=%s\n' "$OC_HOST_DETACH"
    printf 'session=%s\n' "$CALLER_SESSION"
    printf 'started_at=%s\n' "$_STARTED_AT"
    printf 'started_epoch=%s\n' "$_STARTED_EPOCH"
    printf 'cmd_kind=%s\n' "$_CMD_KIND"
    printf 'root_tsc_budget=%s\n' "$_ROOT_TSC_BUDGET"
    if (( _PAIR_HEAP )); then
      printf 'compiler_tree=%s\ncompiler_heap_mb=%s\ncompiler_family=%s\ncompiler_start_ms=%s\n' \
        "$_PAIR_TREE" "$_PAIR_HEAP" "$_PAIR_FAMILY" "$_now"
    fi
  } > "$meta_tmp"
  chmod 0600 "$meta_tmp" 2>/dev/null || true
  mv -f "$meta_tmp" "$_META_FILE"
  umask "$_prev_umask"
}

_scope_has_live_procs() {
  (( _USED_SYSTEMD_SCOPE )) && [[ -n "$_SCOPE_UNIT" ]] || return 1
  local cg_procs=""
  if cg_procs="$(_scope_cgroup_procs_path "$_SCOPE_UNIT")"; then
    local first_pid=""
    # systemd may collect the scope between lookup and open. Still check
    # is-active below; a disappearing file alone never proves termination.
    IFS= read -r first_pid 2>/dev/null < "$cg_procs" || true
    if [[ "$first_pid" =~ ^[0-9]+$ ]]; then
      return 0
    fi
  fi
  if [[ -n "$_SYSTEMCTL_BIN" ]]; then
    if "$_SYSTEMCTL_BIN" is-active --quiet "${_SCOPE_UNIT}.scope" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

_child_or_pg_alive() {
  [[ -n "$_CHILD_PID" ]] && kill -0 "$_CHILD_PID" 2>/dev/null && return 0
  if (( _USED_SETSID_FALLBACK )) && [[ -n "$_CHILD_PGID" ]]; then
    kill -0 -- "-${_CHILD_PGID}" 2>/dev/null && return 0
  fi
  _scope_has_live_procs && return 0
  return 1
}

_queue_leave() {
  [[ -z "$_QUEUE_FILE" ]] || rm -f -- "$_QUEUE_FILE"
  _QUEUE_FILE=""
  if [[ -n "$_QUEUE_FD" ]]; then exec {_QUEUE_FD}>&-; _QUEUE_FD=""; fi
}

_compiler_leave() {
  [[ -z "$_COMPILER_TICKET" ]] || rm -f -- "$_COMPILER_TICKET"
  _COMPILER_TICKET=""
  if [[ -n "$_COMPILER_FD" ]]; then exec {_COMPILER_FD}>&-; _COMPILER_FD=""; fi
}

_cleanup() {
  if (( _CLEANED_UP )); then
    return 0
  fi
  _CLEANED_UP=1
  _queue_leave
  _compiler_leave

  # Mark controlled cleanup so watchdog does not treat normal/handled exit as SIGKILL
  ( umask 077 && : > "$_DONE_FILE" ) 2>/dev/null || true

  if [[ -n "$_WD_PID" ]]; then
    kill "$_WD_PID" 2>/dev/null || true
    wait "$_WD_PID" 2>/dev/null || true
  fi

  # OCV5-968: For non-detach heavy tasks, sweep any surviving orphan descendants
  # in the process group or systemd scope cgroup EVEN AFTER _CHILD_PID has exited
  # normally, so leaked PPID=1 grandchildren cannot hold the heavy slot forever.
  if [[ "${OC_HOST_DETACH:-0}" != "1" ]] && \
     { [[ -n "$_CHILD_PID" ]] || { (( _USED_SETSID_FALLBACK )) && [[ -n "$_CHILD_PGID" ]]; } || { (( _USED_SYSTEMD_SCOPE )) && [[ -n "$_SCOPE_UNIT" ]]; }; }; then
    if _child_or_pg_alive; then
      if (( _CHILD_EXITED )); then
        _log_syslog "action=orphan_sweep job_id=${_JOB_ID} slot=${_ACQUIRED_SLOT:-none} scope=${_SCOPE_UNIT:-none} pgid=${_CHILD_PGID:-none} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
      fi
      if (( _USED_SETSID_FALLBACK )) && [[ -n "$_CHILD_PGID" ]]; then
        kill -TERM -- "-${_CHILD_PGID}" 2>/dev/null || true
      fi
      [[ -n "$_CHILD_PID" ]] && kill -TERM "$_CHILD_PID" 2>/dev/null || true
      if (( _USED_SYSTEMD_SCOPE )) && [[ -n "$_SCOPE_UNIT" && -n "$_SYSTEMCTL_BIN" ]]; then
        "$_SYSTEMCTL_BIN" kill --kill-who=all -s SIGTERM "${_SCOPE_UNIT}.scope" 2>/dev/null || \
          "$_SYSTEMCTL_BIN" kill --kill-who=all -s SIGTERM "${_SCOPE_UNIT}" 2>/dev/null || true
      fi
      local _i
      for (( _i = 0; _i < 15; _i++ )); do
        _child_or_pg_alive || break
        sleep 0.1
      done
      if _child_or_pg_alive; then
        if (( _USED_SETSID_FALLBACK )) && [[ -n "$_CHILD_PGID" ]]; then
          kill -KILL -- "-${_CHILD_PGID}" 2>/dev/null || true
        fi
        [[ -n "$_CHILD_PID" ]] && kill -KILL "$_CHILD_PID" 2>/dev/null || true
        if (( _USED_SYSTEMD_SCOPE )) && [[ -n "$_SCOPE_UNIT" && -n "$_SYSTEMCTL_BIN" ]]; then
          "$_SYSTEMCTL_BIN" kill --kill-who=all -s SIGKILL "${_SCOPE_UNIT}.scope" 2>/dev/null || \
            "$_SYSTEMCTL_BIN" kill --kill-who=all -s SIGKILL "${_SCOPE_UNIT}" 2>/dev/null || true
        fi
        # Wait briefly for kernel/systemd to drain cgroup.procs before _slot_task_is_alive
        for (( _i = 0; _i < 20; _i++ )); do
          _child_or_pg_alive || break
          sleep 0.05
        done
      fi
      if (( _USED_SYSTEMD_SCOPE )) && [[ -n "$_SCOPE_UNIT" && -n "$_SYSTEMCTL_BIN" ]]; then
        "$_SYSTEMCTL_BIN" reset-failed "${_SCOPE_UNIT}.scope" 2>/dev/null || true
      fi
      [[ -n "$_CHILD_PID" ]] && wait "$_CHILD_PID" 2>/dev/null || true
    fi
  fi

  # Retain .meta if a detached (or still-alive) task continues running so it stays
  # accounted in slot quota; otherwise remove .meta cleanly.
  if [[ -n "$_META_FILE" ]]; then
    if [[ "${OC_HOST_DETACH:-0}" == "1" ]] && (( ! _CHILD_EXITED )); then
      : # Detached task interrupted by gate signal: keep .meta intact
    elif _slot_task_is_alive "$_META_FILE"; then
      : # Task/scope still has live processes: keep .meta intact
    else
      rm -f "$_META_FILE" 2>/dev/null || true
    fi
  fi

  rm -f "$_READY_FILE" "$_DONE_FILE" 2>/dev/null || true
  if (( _FD3_OPEN )); then
    exec 3<&-
    _FD3_OPEN=0
  fi
  if (( _FD9_OPEN )); then
    exec 9>&-
    _FD9_OPEN=0
  fi
}

_on_signal() {
  local sig="$1"
  local code=143
  case "$sig" in
    INT)  code=130 ;;
    HUP)  code=129 ;;
    TERM) code=143 ;;
  esac
  _cancelled=1
  exit "$code"
}

trap '_rc=$?; _cleanup; _gate_terminal "$_rc"' EXIT
trap '_on_signal INT' INT
trap '_on_signal TERM' TERM
trap '_on_signal HUP' HUP

_dump_pool_holders() {
  local pool="$1" max_slots="$2"
  local s lock_f meta_f found=0 now_ep
  now_ep="$(_now_epoch)"
  for (( s = 1; s <= max_slots; s++ )); do
    lock_f="${SLOTS_DIR}/${pool}-${s}.lock"
    meta_f="${SLOTS_DIR}/${pool}-${s}.meta"
    local is_locked=0 task_alive=0
    if [[ -e "$lock_f" ]]; then
      if ( exec 8>>"$lock_f" && ! flock -n 8 ) 2>/dev/null; then
        is_locked=1
      fi
    fi
    if [[ -r "$meta_f" ]] && _slot_task_is_alive "$meta_f"; then
      task_alive=1
    fi
    if (( is_locked || task_alive )) && [[ -r "$meta_f" ]]; then
      found=1
      local m_job="" m_pid="" m_child="" m_slot="$s" m_pool="$pool" m_session="" m_started="" m_started_ep="" m_cmd_kind="" m_detach="0"
      local k v
      while IFS='=' read -r k v; do
        case "$k" in
          job_id) m_job="$v" ;;
          gate_pid) m_pid="$v" ;;
          child_pid) m_child="$v" ;;
          pool) m_pool="$v" ;;
          slot) m_slot="$v" ;;
          session) m_session="$v" ;;
          started_at) m_started="$v" ;;
          started_epoch) m_started_ep="$v" ;;
          cmd_kind) m_cmd_kind="$v" ;;
          detach) m_detach="$v" ;;
        esac
      done < "$meta_f"
      local state="active" elapsed="unknown"
      if (( ! is_locked )); then
        if [[ "$m_detach" == "1" ]]; then
          state="detached"
        else
          state="orphaned"
        fi
      fi
      if [[ "$m_started_ep" =~ ^[0-9]+$ ]] && (( now_ep >= m_started_ep )); then
        elapsed="$(( now_ep - m_started_ep ))s"
      fi
      printf '  pool=%s slot=%s state=%s job_id=%s pid=%s child_pid=%s session=%s started_at=%s elapsed=%s cmd_kind=%s\n' \
        "$m_pool" "$m_slot" "$state" "${m_job:-unknown}" "${m_pid:-unknown}" "${m_child:-unknown}" \
        "${m_session:-unknown}" "${m_started:-unknown}" "$elapsed" "${m_cmd_kind:-unknown}" >&2
    elif (( is_locked )); then
      found=1
      printf '  pool=%s slot=%s state=active job_id=unknown pid=unknown child_pid=unknown session=unknown started_at=unknown elapsed=unknown cmd_kind=pending\n' "$pool" "$s" >&2
    fi
  done
  return $(( found ? 0 : 1 ))
}

_dump_active_holders() {
  local any=0
  if [[ "$_wait_reason" == low_memory || "$_wait_reason" == joint_budget ]]; then
    _dump_pool_holders "heavy" "$HEAVY_SLOTS" && any=1
    _dump_pool_holders "medium" "$MEDIUM_SLOTS" && any=1
  else
    _dump_pool_holders "$_POOL" "$_POOL_SLOTS" && any=1
  fi
  if (( !any )); then
    printf '  (none)\n' >&2
  fi
}

# Emit once even for immediate admission and ordinary slot contention,
# outside the selector and before (not charged to) the unchanged budget.
_log_syslog "action=queue class=$_POOL job_id=$_JOB_ID route=$_route${_pool_skip_reason:+ pool_skip_reason=$_pool_skip_reason}"
_start_ms="$(_now_ms)"
_deadline_ms=$(( _start_ms + WAIT_TIMEOUT_SEC * 1000 ))
_absolute_ms=$(( _deadline_ms + RELEASE_GRACE_SEC * 1000 ))
_release_ms=0 _paused_until=0 _last_ms=$_start_ms _queue_head=""
_compiler_ms=0 _compiler_until=0 _compiler_busy=0
_wait_reason="slot_busy"
_avail_mb="-1"
_swap_pct="-1"

if [[ "$SWAP_BREAKER_ENFORCE" == "1" && "$_POOL" == "heavy" ]]; then
  _avail_mb="$(_read_mem_avail_mb)"
  _swap_pct="$(_read_swap_used_pct)"
  if (( (_swap_pct >= 0 && _swap_pct >= MAX_SWAP_PCT) || (_avail_mb >= 0 && _avail_mb < MIN_AVAIL_MB) )); then
    _e2e_wait_ms=$(( $(_now_ms) - _submit_ms ))
    _log_syslog "action=reject rc=75 class=${_POOL} reason=swap_breaker e2e_wait_ms=$_e2e_wait_ms job_id=${_JOB_ID} swap_pct=${_swap_pct} max_swap_pct=${MAX_SWAP_PCT} avail_mb=${_avail_mb} min_avail_mb=${MIN_AVAIL_MB} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND}"
    {
      printf '[oc-host-cmd-gate] EX_TEMPFAIL (75): heavy scope rejected by swap/memory breaker\n'
      printf '  SwapUsed: %s%% (threshold: %s%%)\n' "$_swap_pct" "$MAX_SWAP_PCT"
      printf '  MemAvailable: %s MiB (threshold: %s MiB)\n' "$_avail_mb" "$MIN_AVAIL_MB"
      printf '  Caller: job_id=%s session=%s cmd_kind=%s\n' "$_JOB_ID" "$CALLER_SESSION" "$_CMD_KIND"
    } >&2
    exit 75
  fi
fi

# PSI full avg10 is the percentage of time ALL runnable work was stalled.
# Read from the same procfs as meminfo (also keeps fixture tests hermetic).
_proc_root="$(dirname "${OC_HOST_MEMINFO_FILE:-/proc/meminfo}")"
_psi_full_pct() {
  local kind avg rest
  if [[ -r "$1" ]]; then
    while read -r kind avg rest; do
      if [[ "$kind" == full && "$avg" =~ ^avg10=([0-9]+) ]]; then
        printf '%d\n' "$((10#${BASH_REMATCH[1]}))"
        return
      fi
    done < "$1"
  fi
  printf '0\n'
}

# Serialized with slot selection. No persistent sampler and no sleep on the
# fast path. Use combined swap-ins + outs (net occupancy misses thrashing).
_sample_swap() {
  local file="$SLOTS_DIR/$_POOL.swap" now prev=0 total=0 last=0 key n rest delta
  _swap_hot=0 _swap_observed=0
  local counters=0
  [[ -r "$_proc_root/vmstat" ]] || return 0
  now="$(_now_epoch)"
  while read -r key n rest; do
    case "$key" in
      pswpin|pswpout)
        [[ "$n" =~ ^[0-9]+$ ]] || return 0
        if [[ "$key" == pswpin ]]; then counters=1; elif (( counters == 1 )); then counters=2; fi
        (( total += n ))
        [[ "$key" == pswpout ]] && break ;;
    esac
  done < "$_proc_root/vmstat"
  if [[ -r "$file" ]]; then
    read -r prev last _swap_hot < "$file" || _swap_hot=0
    if [[ ! "$prev:$last:$_swap_hot" =~ ^[0-9]+:[0-9]+:[01]$ ]]; then
      prev=0; last=0; _swap_hot=0
    fi
  fi
  if (( counters == 2 && prev > 0 && now > prev && now-prev <= 30 && total >= last )); then
    _swap_observed=1
  fi
  (( now == prev )) && return 0
  delta=$((now - prev))
  _swap_hot=0
  # 4096 pages/s = 16 MiB/s on this host. Never extrapolate stale samples.
  if (( delta > 0 && delta <= 30 && total - last >= 4096 * delta )); then _swap_hot=1; fi
  printf '%s %s %s\n' "$now" "$total" "$_swap_hot" > "$file"
}

_refresh_budget() {
  _avail_mb="$(_read_mem_avail_mb)"
  _swap_pct="$(_read_swap_used_pct)"
  _mem_full="$(_psi_full_pct "$_proc_root/pressure/memory")"
  _io_full="$(_psi_full_pct "$_proc_root/pressure/io")"
  _sample_swap
  _budget="$_POOL_SLOTS"
  _joint_limit=7
  if (( _avail_mb >= 0 && _avail_mb < MIN_AVAIL_MB )); then
    _wait_reason=low_memory; _budget=0
  elif (( _mem_full >= 5 || _io_full >= 15 ||
          (_swap_pct >= MAX_SWAP_PCT && (_swap_hot || _mem_full >= 2 || _io_full >= 10)) )); then
    _wait_reason=pressure; _budget=0
  elif (( _swap_hot || _mem_full >= 2 || _io_full >= 10 ||
          (_avail_mb >= 0 && _avail_mb < 4096) )); then
    _budget=1; _joint_limit=2
  elif (( _mem_full >= 1 || _io_full >= 3 || (_avail_mb >= 0 && _avail_mb < 6144) )); then
    if (( _budget > 2 )); then _budget=2; fi
    _joint_limit=4
  fi
}

# Never create, truncate or inherit the real mutex. A stale unlocked
# file, missing file or failed observation is not evidence of contention.
# The original script still checks the train and acquires the real lock.
_family_busy() {
  local file rc
  for file in "$_TEST_LOCK" "$_FAMILY_LAUNCH"; do
    [[ -f "$file" && ! -L "$file" ]] || continue
    rc=0
    { flock -s -n -E 75 6 6<"$file"; } 2>/dev/null || rc=$?
    if (( rc == 75 )); then return 0; fi
  done
  return 1
}

_reserve_family() {
  _family_busy && return 1
  [[ -n "$_FAMILY_LAUNCH" ]] || return 0
  exec 5>>"$_FAMILY_LAUNCH" || return 1
  flock -n 5
}

_defer_family() {
  # FD 8 is held. Give up even an existing ticket so an unrelated
  # successor can run. Return at the tail when the family is runnable.
  _queue_leave
  _queue_head=""
  _wait_reason=${1:-test_family}
  # A verified shortfall in the weighted budget used to drop the
  # compiler at the ordinary timeout even when all its peers were live.
  # Recheck on each poll; never credit missing evidence or failed probes.
  if (( _ROOT_TSC_BUDGET )) && [[ "$_wait_reason" == joint_budget ]] &&
     (( _joint_next > _joint_limit && _joint_limit >= 4 && _avail_mb >= MIN_AVAIL_MB )); then
    _compiler_busy=1
  fi
}

# A planning reservation already leaves one non-batch medium slot. Let
# the oldest such waiter compete when every older ticket is a batch.
# FD 8 keeps each ticket stable. A fresh head hint permits a probe ONLY;
# _try_slot must still prove the plan under FD 7 or restore strict FIFO.
_residual_turn() {
  [[ "$_POOL" == medium && "$_PLAN_BATCH" == 0 ]] || return 1
  local prefix="$SLOTS_DIR/medium.wait." file hint tag rc saw_head=0
  local LC_ALL=C
  for file in "$prefix"*; do
    if [[ "$file" == "$_QUEUE_FILE" ]]; then (( saw_head )); return; fi
    [[ -f "$file" && "${file#"$prefix"}" =~ ^[0-9]{16}-g-[0-9]+-[0-9]+$ ]] || continue
    [[ ! -L "$file" ]] || return 1
    tag=""
    { read -r hint && read -r _ && read -r tag; } <"$file" || tag=""
    if [[ "$file" == "$_queue_head" ]]; then
      [[ "$tag" == plan_batch && "$hint" =~ ^[1-9][0-9]{0,14}$ ]] || return 1
      (( hint > _now && hint <= _now + 2500 )) || return 1
      saw_head=1
    elif [[ "$tag" != batch && "$tag" != plan_batch ]]; then
      # Older runnable or legacy waiter: pass only a proven abandoned ticket.
      rc=0
      flock -n -E 75 "$file" true 2>/dev/null || rc=$?
      (( rc == 0 )) || return 1
    fi
  done
  return 1
}

# One independent FIFO for competing large compilers. Keep our *place*,
# never a compute slot or the general FIFO head while a peer is compiling.
# Only a live flock is authoritative; dead clients leave harmless, collectable
# names. FD 8 serializes assignment, cleanup of abandoned tickets and handoff.
_compiler_turn() {
  (( _ROOT_TSC_BUDGET )) || return 0
  local LC_ALL=C prefix="$SLOTS_DIR/compiler.queue." file suffix seq=0 first="" rc
  for file in "$prefix"*; do
    suffix="${file#"$prefix"}"
    [[ "$suffix" =~ ^([0-9]{16})-g-[0-9]+-[0-9]+$ ]] || continue
    seq=$((10#${BASH_REMATCH[1]}))
    [[ -z "$first" ]] || continue
    if [[ "$file" != "$_COMPILER_TICKET" ]]; then
      # Only our own cleanup can unlink a live ticket concurrently.
      [[ ! -L "$file" ]] || return 1
      [[ -f "$file" ]] || continue
      rc=0
      { flock -n -E 75 6 6<"$file"; } 2>/dev/null || rc=$?
      if (( rc == 0 )); then
        rm -f -- "$file" || return 1
        continue
      fi
      (( rc == 75 )) || return 1
    fi
    first="$file"
    [[ -z "$_COMPILER_TICKET" ]] || break
  done
  if [[ -z "$_COMPILER_TICKET" ]]; then
    printf -v _COMPILER_TICKET '%s%016d-%s' "$prefix" "$((seq+1))" "$_JOB_ID"
    exec {_COMPILER_FD}>>"$_COMPILER_TICKET" || { _COMPILER_TICKET=""; return 1; }
    flock -n "$_COMPILER_FD" || { _compiler_leave; return 1; }
  fi
  if [[ -n "$first" && "$first" != "$_COMPILER_TICKET" ]]; then
    _compiler_busy=1
    _defer_family compiler_fifo
    return 1
  fi
  _COMPILER_HEAD=1
  # A known profile needs the full atomic joint probe to decide whether
  # there is room beside the existing compiler. Others stay off the FIFO.
  if (( !_PAIR_HEAP )) && _running_compiler; then
    _compiler_busy=1
    _defer_family root_tsc_budget
    return 1
  fi
  return 0
}

_running_compiler() {
  local file rc
  for file in "$SLOTS_DIR"/heavy-*.meta; do
    [[ -f "$file" && -f "${file%.meta}.lock" ]] || continue
    rc=0
    { flock -s -n -E 75 6 6<"${file%.meta}.lock"; } 2>/dev/null || rc=$?
    if (( rc == 75 )) && _root_tsc_holder "$file"; then return 0; fi
  done
  return 1
}

# OCV5-1269: per-pool FIFO. FD 8 serializes ticket assignment and selection,
# NOT waiting. A waiter owns only its ticket flock between attempts. A killed
# waiter is collected by the next entrant, without PID/time/TTL guesses.
_queue_turn() {
  if [[ -n "$_TEST_FAMILY" ]] && _family_busy; then
    if (( _ROOT_TSC_BUDGET )) && [[ "$_TEST_FAMILY" == tsc-* ]]; then _compiler_busy=1; fi
    _defer_family
    return 1
  fi
  local prefix="$SLOTS_DIR/$_POOL.wait." file suffix first="" seq=0 rc
  local LC_ALL=C
  for file in "$prefix"*; do
    [[ -f "$file" ]] || continue
    suffix="${file#"$prefix"}"
    [[ "$suffix" =~ ^([0-9]{16})-g-[0-9]+-[0-9]+$ ]] || continue
    seq=$((10#${BASH_REMATCH[1]}))
    # Once the live head is known a newcomer needs only the highest sequence,
    # not another flock subprocess for every waiter in a busy pool.
    [[ -z "$first" ]] || continue
    if [[ "$file" != "$_QUEUE_FILE" ]]; then
      rc=0
      flock -n -E 75 "$file" true 2>/dev/null || rc=$?
      if (( rc == 0 )); then
        rm -f -- "$file" || return 1
        continue
      fi
      (( rc == 75 )) || return 1
    fi
    [[ -n "$first" ]] || first="$file"
    if [[ -n "$_QUEUE_FILE" ]]; then break; fi
  done
  if [[ -z "$_QUEUE_FILE" ]]; then
    printf -v _QUEUE_FILE '%s%016d-%s' "$prefix" "$((seq+1))" "$_JOB_ID"
    exec {_QUEUE_FD}>>"$_QUEUE_FILE" || { _QUEUE_FILE=""; return 1; }
    flock -n "$_QUEUE_FD" || { _queue_leave; return 1; }
    _queued_ms=$_now
    _publish_ticket 0 || { _queue_leave; return 1; }
  fi
  _queue_head="${first:-$_QUEUE_FILE}"
  if [[ "$_queue_head" != "$_QUEUE_FILE" ]]; then
    # A parallel probe cannot jump the ordinary queue. While the first
    # compiler is still running keep only the compiler order and credit.
    if (( _PAIR_HEAP )) && _running_compiler; then
      _compiler_busy=1
      _defer_family root_tsc_budget
      return 1
    fi
    _wait_reason=fifo
    _residual_turn || return 1
  fi
}

# Only the host environment provides paths. Never inspect the opaque user's
# command for overrides. The ledger covers split prepare when deploy.lock is
# open. The short shared lock also fences the worker's planned transaction.
_release_snapshot() {
  local db="$1" state
  state="$(sqlite3 -batch -bail -readonly -init /dev/null -cmd '.timeout 40' "$db" "
    SELECT CASE
      WHEN EXISTS (SELECT 1 FROM train WHERE resource='deploy:selfhost'
                   AND status NOT IN ('committed','failed')) THEN 'train'
      WHEN EXISTS (SELECT 1 FROM lease WHERE resource='deploy:selfhost'
                   AND status='granted') THEN 'grant'
      ELSE 'idle' END;" </dev/null 2>/dev/null)" || return 2
  case "$state" in
    idle) return 0 ;;
    train) return 76 ;;
    grant) return 77 ;;
    *) return 2 ;;
  esac
}

_release_probe() (
  local lock="$DEPLOY_LOCK_PATH" db="$LEASE_DB_PATH" rc=0
  [[ -f "$lock" && ! -L "$lock" && -f "$db" && ! -L "$db" ]] || return 2
  # A busy train should never have to compete with waiters for its flip
  # lock. Fast negative read first; ONLY the second read can admit work.
  _release_snapshot "$db" || return $?
  exec 6<"$lock" || return 2
  flock -s -n -E 75 6 || rc=$?
  (( rc == 0 )) || return "$rc"
  [[ "$lock" -ef "/proc/self/fd/6" ]] || return 2
  _release_snapshot "$db"
)

_release_allows_work() {
  local rc=0
  _release_probe 2>/dev/null || rc=$?
  case "$rc" in
    0) return 0 ;;
    75) _wait_reason=deploy_lock ;;
    76) _wait_reason=train_active ;;
    77) _wait_reason=drive_granted ;;
    *) _wait_reason=release_unknown ;;
  esac
  return 1
}

# OCV5-1329. Only a fresh worker observation of an actual blocker can
# yield the next turn. The marker can NEVER grant admission. Validate its
# pinned ride again, and only charge time for a confirmed reservation.
_plan_turn() {
  local file="$SLOTS_DIR/plan.turn" seq started beat ok now tail="" limit=900
  [[ -f "$file" && ! -L "$file" ]] || return 1
  { read -r seq started beat && { read -r tail || tail=""; }; } <"$file" || return 1
  [[ "$seq:$started:$beat" =~ ^[1-9][0-9]{0,17}:[0-9]{1,12}:[0-9]{1,12}$ ]] || return 1
  # OCV5-1493: the v2 worker saw a heavy holder near expiry. Keep one
  # fresh heartbeat across its exit so a queued build cannot steal the
  # next planner tick. Legacy hints retain the ordinary 15-minute limit.
  if [[ "$tail" == heavy-drain-v1 ]]; then limit=2100; fi
  # The selector may have changed hands across a one-second boundary.
  now="$(_now_ms)"
  now=$((now / 1000))
  (( 10#$started <= 10#$beat && 10#$beat <= now &&
     now - 10#$beat < 75 && now - 10#$started < limit )) || return 1
  ok="$(sqlite3 -batch -bail -readonly -init /dev/null -cmd '.timeout 40' "$LEASE_DB_PATH" "
    SELECT 1 FROM lease WHERE seq=$seq AND resource='deploy:selfhost'
      AND status='registered' AND mode='ride';" </dev/null 2>/dev/null)" || return 1
  [[ "$ok" == 1 ]]
}

# Master and runtime artifact producers share prepare.lock, even outside
# a train. Charge two heavy equivalents while held. No speculative build
# buys extra queue time. Probe only AFTER the existing train/lock fences.
_artifact_budget() {
  local file="${DEPLOY_LOCK_PATH%/*}/prepare.lock" rc=0
  [[ -e "$file" || -L "$file" ]] || return 0
  _wait_reason=artifact_budget
  [[ -f "$file" && ! -L "$file" ]] || return 1
  { flock -s -n -E 75 6 6<"$file"; } 2>/dev/null || rc=$?
  (( rc != 0 )) || return 0
  (( rc == 75 )) || return 1
  _joint_next=$((_joint_next + 4))
  (( _joint_next <= _joint_limit )) || return 1
  if (( _IO_INVENTORY )); then return 1; fi
  # Re-evaluate peer fairness with the reduced budget.
  _peer_check_needed
}

_peer_check_needed() {
  local own=$((2 + _ROOT_TSC_BUDGET)) weight=1
  if [[ "$_POOL" == medium ]]; then own=1; weight=2; fi
  _check_peer=0
  if (( _joint_next + weight > _joint_limit && _joint_next - own + weight <= _joint_limit )); then
    _check_peer=1
  fi
}

# OCV5-1270. The two FIFO heads share one short critical section. Weights
# match the 2:1 default heap ratio, not RAM guarantees. Keep one medium
# place alongside three heavies at normal pressure. Never evict holders.
_joint_allows() {
  local own=2 other=medium weight=1 s meta rc large=$(( $2 + _ROOT_TSC_BUDGET ))
  if [[ "$_POOL" == medium ]]; then own=1; other=heavy; weight=2; fi
  _joint_next=$(( ($1 + 1) * own ))
  _peer_pool=$other
  _peer_active=0
  _check_peer=0
  # Existing slot files include pre-upgrade and detached holders, even
  # above today's configured slot count. A waiting ticket is not a slot.
  for s in "$SLOTS_DIR/$other-"*.lock; do
    [[ -f "$s" ]] || continue
    meta="${s%.lock}.meta"
    rc=0
    exec 9<"$s" || return 1
    flock -n -E 75 9 || rc=$?
    if (( rc == 75 )) || { [[ -r "$meta" ]] && _slot_task_is_alive "$meta"; }; then
      (( _joint_next += weight ))
      (( _peer_active += 1 ))
      if [[ "$other" == heavy ]] && _root_tsc_holder "$meta"; then (( large += 1 )); fi
    elif (( rc != 0 )); then
      exec 9>&-
      return 1
    fi
    exec 9>&-
  done
  # One extra 1536 MiB unit per large compiler. Keep a unit of
  # non-heap headroom in the 9 GiB slice even at normal host pressure.
  if (( large )); then
    (( _joint_next += large ))
    if [[ -n "$_PAIR_WITH" ]] && (( _ROOT_TSC_BUDGET && large == 2 && _joint_limit == 7 && _peer_active == 0 )); then
      # Exactly 3+3. A third task cannot borrow this opening; the other
      # pool still sees the default large-compiler limit of five.
      _joint_limit=6
    elif (( _joint_limit > 5 )); then
      _joint_limit=5
    fi
  fi
  if (( _joint_next > _joint_limit )); then
    _wait_reason=joint_budget
    return 1
  fi
  # Only arbitrate if either could run now but both cannot fit together.
  _peer_check_needed
  return 0
}

# OCV5-1305. Line one remains the R5e accounting hint. Line two is
# advisory only: monotonic arrival, short heartbeat, configured pool size.
# Never acquire the opposite FIFO mutex or grant work from another ticket.
_publish_ticket() {
  local expiry=$(( _now + 2500 ))
  if (( expiry > _absolute_ms )); then expiry=$_absolute_ms; fi
  # Previous selectors consume only the first two lines. Unmarked or
  # legacy tickets never consent to being passed while they are live.
  local tag=ordinary
  if [[ "$_POOL" == medium && "$_PLAN_BATCH" == 1 ]]; then
    tag=batch
    if [[ "$_wait_reason" == plan_turn && "$1" != 0 ]]; then tag=plan_batch; fi
  fi
  printf '%s\n%s %s %s\n%s\n' "$1" "$_queued_ms" "$expiry" "$_POOL_SLOTS" "$tag" > "$_QUEUE_FILE"
}

_older_peer() {
  local LC_ALL=C file rc since expiry slots
  local prefix="$SLOTS_DIR/$_peer_pool.wait."
  # Both pools have the same pressure caps (1/2/unrestricted).
  if (( (_joint_limit == 2 && _peer_active >= 1) ||
        (_joint_limit == 4 && _peer_active >= 2) )); then return 1; fi
  for file in "$prefix"*; do
    [[ -f "$file" && "${file#"$prefix"}" =~ ^[0-9]{16}-g-[0-9]+-[0-9]+$ ]] || continue
    # Do not race the creator for its initial flock on a brand-new file.
    [[ -s "$file" ]] || return 1
    # Open read-only. Never recreate or remove the peer's abandoned ticket.
    {
      rc=0
      flock -n -E 75 6 || rc=$?
      if (( rc == 0 )); then continue; fi
      (( rc == 75 )) || return 1
      read -r _ <&6 && read -r since expiry slots <&6 || return 1
    } 2>/dev/null 6<"$file" || continue
    [[ "$since" =~ ^[1-9][0-9]{0,14}$ && "$expiry" =~ ^[1-9][0-9]{0,14}$ &&
       "$slots" =~ ^[1-9][0-9]?$ ]] || return 1
    (( _peer_active < slots && slots <= _MAX_POOL_SLOTS &&
       expiry > _now && expiry <= _now + 2500 )) || return 1
    # /proc/uptime has 10ms resolution. Use a stable tie break.
    if (( since < _queued_ms )) || { (( since == _queued_ms )) && [[ "$file" < "$_QUEUE_FILE" ]]; }; then
      return 0
    fi
    return 1
  done
  return 1
}

# OCV5-1315. A full volume walk can keep dockerd doing metadata I/O for
# minutes after the SSH client leaves. Reserve only at idle, at most once
# per 15 minutes per boot. Called under the joint selector, AFTER the
# normal pressure/slot/ledger checks. No lock held for the duration of a scan.
_inventory_reserve() {
  local stamp="$SLOTS_DIR/docker-df.last" last file
  _wait_reason=inventory_busy
  # FD 8 serializes creation and assignment of the zero-byte compiler tickets.
  for file in "$SLOTS_DIR"/compiler.queue.*; do
    [[ "$file" != "$_COMPILER_TICKET" ]] || continue
    [[ -e "$file" || -L "$file" ]] || continue
    [[ -f "$file" && ! -L "$file" ]] && flock -s -n 6 6<"$file" || return 1
  done
  (( $1 == 0 && _peer_active == 0 && _joint_limit == 7 )) || return 1
  # Our own FIFO was checked under FD 8. Do not overtake a waiting medium
  # job either. Never delete its ticket or take its selector.
  for file in "$SLOTS_DIR"/medium.wait.*; do
    [[ -f "$file" ]] || continue
    [[ -s "$file" ]] || return 1
    { flock -n 6; } 2>/dev/null 6<"$file" || return 1
  done
  _wait_reason=inventory_cooldown
  if [[ -e "$stamp" ]]; then
    read -r last < "$stamp" || return 1
    [[ "$last" =~ ^(0|[1-9][0-9]{0,14})$ ]] || return 1
    (( _now - last >= 900000 )) || return 1
  fi
  printf '%s\n' "$_now" > "$stamp"
}

# OCV5-1408: align residual medium admission during plan.turn with worker's
# selfhost_residual_medium() so the gate never admits a residual medium job
# that will immediately trigger pre-plan rc=80 on the next worker tick.
_plan_residual_ok() {
  # OCV5-1633: distinguish normal host pressure from the separate
  # compiler cap. Keep the charged limit for both budget checks above.
  local pressure_limit="$1"
  (( pressure_limit == 7 && ! _swap_hot )) || return 1
  if (( _joint_limit != 7 )); then
    # Only one compiler (3) plus this first ordinary medium (1), with
    # complete pressure evidence. A prepare charge cannot fit here.
    (( _joint_limit == 5 && _joint_next == 4 && _peer_active == 1 &&
       _avail_mb >= 6144 && _swap_pct >= 0 )) || return 1
    [[ -r "$_proc_root/pressure/memory" && -r "$_proc_root/pressure/io" ]] || return 1
  fi
  if (( _avail_mb >= 0 && _avail_mb < 6144 )); then return 1; fi
  _swap_pct="$(_read_swap_used_pct)"
  if (( _joint_limit == 5 && (_swap_pct < 0 || _swap_pct >= MAX_SWAP_PCT) )); then return 1; fi
  if (( _swap_pct >= 0 && _swap_pct >= 85 )); then return 1; fi
  _mem_full="$(_psi_full_pct "$_proc_root/pressure/memory")"
  _io_full="$(_psi_full_pct "$_proc_root/pressure/io")"
  if (( _mem_full >= 1 || _io_full >= 3 )); then return 1; fi
  local pfile pkey pval prest pseen
  for pfile in "$_proc_root/pressure/io" "$_proc_root/pressure/memory"; do
    [[ -e "$pfile" ]] || continue
    pseen=0
    while read -r pkey pval prest; do
      [[ "$pkey" == full && "$pval" =~ ^avg10=[0-9]+(\.[0-9]+)?$ ]] && pseen=1 && break
    done < "$pfile" 2>/dev/null || return 1
    (( pseen )) || return 1
  done
  return 0
}

# Only for a slot already confirmed occupied. The large compiler
# publishes its first atomic record before releasing the joint selector.
_root_tsc_holder() {
  local key val legacy="" small=0
  [[ -s "$1" ]] || return 1
  while IFS='=' read -r key val; do
    case "$key:$val" in
      root_tsc_budget:1) return 0 ;;
      root_tsc_budget:0) small=1 ;;
      # A pre-refresh holder may have recorded zero for Vite or its root alias.
      cmd_kind:npm:run:bundle|cmd_kind:npm:run-script:bundle|\
      cmd_kind:npm:run:bundle:web-react|cmd_kind:npm:run-script:bundle:web-react) return 0 ;;
      cmd_kind:*) legacy="$val" ;;
    esac
  done 2>/dev/null <"$1" || return 0
  (( small == 0 )) || return 1
  # Old gates did not publish a zero. A live legacy job can outlast refresh.
  case "$legacy" in
    npm:run:typecheck|npm:run-script:typecheck|npm:run:build|npm:run-script:build|npm:run:build:web-react|npm:run-script:build:web-react|tsc|npx:tsc|npm:exec:tsc|node:tsc.js) return 0 ;;
  esac
  return 1
}

# Serialize only selection. Count leases across ALL physical slots, including
# high-numbered live or detached holders after a budget reduction. Never revoke
# running work. FD 8 must be released before sleeping or starting the child.
_try_slot() {
  local s active=0 candidate=0 meta large=0 slot_rc pair_meta=""
  _PAIR_WITH=""
  _refresh_budget
  local pressure_limit="$_joint_limit"
  # Detect a live compiler before low-memory deferral: its memory is
  # precisely why the second compiler must wait outside the FIFO.
  (( _budget > 0 || _ROOT_TSC_BUDGET )) || return 1
  for (( s=1; s<=_MAX_POOL_SLOTS; s++ )); do
    # Count old holders after a pool shrink. Never create or reassign a
    # slot above the current limit, even if its old lock is now free.
    if (( s > _POOL_SLOTS )) && [[ ! -f "$SLOTS_DIR/$_POOL-$s.lock" ]]; then continue; fi
    meta="$SLOTS_DIR/$_POOL-$s.meta"
    exec 9>>"$SLOTS_DIR/$_POOL-$s.lock" || return 1
    slot_rc=0
    flock -n -E 75 9 || slot_rc=$?
    if (( slot_rc != 0 && slot_rc != 75 )); then exec 9>&-; return 1; fi
    if (( slot_rc == 75 )) || { [[ -r "$meta" ]] && _slot_task_is_alive "$meta"; }; then
      if [[ "$_POOL" == heavy ]] && _root_tsc_holder "$meta"; then
        (( large += 1 ))
        # Detached, orphaned or pre-upgrade holders are never a capacity hint.
        if (( slot_rc == 75 )); then pair_meta=$meta; fi
      fi
      if (( _ROOT_TSC_BUDGET )) && [[ ! -s "$meta" ]]; then
        exec 9>&-
        _defer_family root_tsc_budget
        return 1
      fi
      (( active += 1 ))
    elif (( candidate == 0 && s <= _POOL_SLOTS )); then
      candidate=$s
    fi
    exec 9>&-
  done
  if (( _ROOT_TSC_BUDGET && large )); then
    if (( large != 1 || active != 1 || pressure_limit != 7 || candidate == 0 )) ||
       [[ -z "$pair_meta" ]] || ! _pair_eligible "$pair_meta"; then
      _compiler_busy=1
      _defer_family root_tsc_budget
      return 1
    fi
    _PAIR_WITH=$pair_meta
  fi
  if (( _ROOT_TSC_BUDGET && _avail_mb < MIN_AVAIL_MB )); then
    _defer_family low_memory
    return 1
  fi
  (( _budget > 0 )) || return 1
  if (( active >= _budget || candidate == 0 )); then
    if (( active < _POOL_SLOTS )); then _wait_reason=pressure; fi
    return 1
  fi
  if ! _joint_allows "$active" "$large"; then
    if [[ -n "$_PAIR_WITH" ]]; then _compiler_busy=1; fi
    if (( _ROOT_TSC_BUDGET )); then _defer_family "$_wait_reason"; fi
    return 1
  fi
  # A pre-upgrade waiter may still acquire a physical slot without FD 8.
  exec 9>>"$SLOTS_DIR/$_POOL-$candidate.lock" || return 1
  meta="$SLOTS_DIR/$_POOL-$candidate.meta"
  if ! flock -n 9 || { [[ -r "$meta" ]] && _slot_task_is_alive "$meta"; }; then
    exec 9>&-
    return 1
  fi
  _avail_mb="$(_read_mem_avail_mb)"
  if (( (_avail_mb >= 0 || _ROOT_TSC_BUDGET) && _avail_mb < MIN_AVAIL_MB )); then
    exec 9>&-
    if (( _ROOT_TSC_BUDGET )); then _defer_family low_memory; else _wait_reason=low_memory; fi
    return 1
  fi
  if ! _release_allows_work; then
    exec 9>&-
    return 1
  fi
  if ! _artifact_budget; then
    exec 9>&-
    if (( _ROOT_TSC_BUDGET )); then _defer_family artifact_budget; fi
    return 1
  fi
  if _plan_turn; then
    # Leave one short lane when pressure permits. Never launch a fresh
    # nested batch: the later test mutex could wait on the same train.
    if [[ "$_POOL" == heavy ]] || (( _PLAN_BATCH || active > 0 )) || ! _plan_residual_ok "$pressure_limit"; then
      exec 9>&-
      _wait_reason=plan_turn
      return 1
    fi
    _check_peer=0  # the heavy peer cannot use this residual place
  elif [[ "$_queue_head" != "$_QUEUE_FILE" ]]; then
    # The heartbeat/ride expired or changed after the head's decision.
    exec 9>&-
    _wait_reason=fifo
    return 1
  fi
  if (( _check_peer )) && _older_peer; then
    exec 9>&-
    _wait_reason=older_peer
    return 1
  fi
  if (( _IO_INVENTORY )) && ! _inventory_reserve "$active"; then
    exec 9>&-
    return 1
  fi
  if [[ -n "$_PAIR_WITH" ]] && ! _pair_eligible "$_PAIR_WITH"; then
    exec 9>&-
    _compiler_busy=1
    _defer_family root_tsc_budget
    return 1
  fi
  # Recheck after the budget and release probes. FD 7 serializes the two
  # pools, and only a selected launcher can retain FD 5 (parent gate only).
  if [[ -n "$_TEST_FAMILY" ]] && ! _reserve_family; then
    exec 5>&- 9>&-
    _defer_family
    return 1
  fi
  [[ ! -e "$meta" ]] || rm -f "$meta"
  _FD9_OPEN=1
  _ACQUIRED_SLOT=$candidate
  if (( _ROOT_TSC_BUDGET )); then
    _META_FILE="$meta"
    _write_slot_meta
    [[ -s "$meta" ]] && _root_tsc_holder "$meta" || exit 75
  fi
  return 0
}

# Redirection scoped to this call: FD 7 cannot reach sleep or the job.
# Lock order: one FIFO -> shared decision -> nonblocking slot probes.
_shared_select() {
  # Contention for the short selector is not a fresh observation. Let an
  # earlier hint expire on its own rather than erase it on a missed poll.
  flock -n 7 || return 1
  _try_slot && return 0
  _mark_release_wait
  return 1
}

# Only the FIFO head publishes an expiring reservation hint on its
# locked ticket, not a persistent reservation or another source of admission.
# A follower may request a residual probe but must recheck every fence.
_mark_release_wait() {
  [[ -n "$_QUEUE_FILE" && "$_queue_head" == "$_QUEUE_FILE" ]] || return 0
  case "$_wait_reason" in
    train_active|drive_granted|deploy_lock|plan_turn)
      _publish_ticket "$(( _now + 2500 ))" ;;
    *) _publish_ticket 0 ;;
  esac
}

_account_wait() {
  local until=$_paused_until
  (( until <= _now )) || until=$_now
  local left=$(( RELEASE_GRACE_SEC * 1000 - _release_ms - _compiler_ms ))
  if (( _compiler_until > _last_ms )); then
    until=$_compiler_until
    (( until <= _now )) || until=$_now
    (( until <= _last_ms + left )) || until=$(( _last_ms + left ))
    _compiler_ms=$(( _compiler_ms + until - _last_ms ))
  elif (( until > _last_ms )); then
    (( until <= _last_ms + left )) || until=$(( _last_ms + left ))
    _release_ms=$(( _release_ms + until - _last_ms ))
  fi
  _last_ms=$_now
}

_next_wait_interval() {
  local hint=""
  _paused_until=0 _compiler_until=0
  # No ticket hint, no slot, no sharing this credit with another waiter.
  # Each interval requires a live compiler, an older locked compiler
  # ticket, a proven joint shortfall or a locked cold family. No extra cap.
  if (( _compiler_busy && RELEASE_GRACE_SEC )) && [[ -z "${OC_HOST_WAIT_TIMEOUT_SEC:-}$_QUEUE_FILE" ]]; then
    _compiler_until=$(( _now + 2500 ))
    return 0
  fi
  if (( RELEASE_GRACE_SEC > 0 )) && [[ -n "$_QUEUE_FILE" && -n "$_queue_head" ]] &&
     read -r hint 2>/dev/null < "$_queue_head" && [[ "$hint" =~ ^[1-9][0-9]{0,14}$ ]] &&
     (( hint > _now && hint <= _now + 2500 )); then
    _paused_until=$hint
  elif (( ${_COMPILER_HEAD:-0} && RELEASE_GRACE_SEC > 0 )) &&
       [[ -z "${OC_HOST_WAIT_TIMEOUT_SEC:-}" && -n "$_COMPILER_TICKET" &&
          -f "$LEASE_DB_PATH" && ! -L "$LEASE_DB_PATH" ]]; then
    # During a long train the ordinary FIFO head may hit pressure *before*
    # the release probe, erasing the hint even though the train is still
    # active. The compiler head alone can confirm this outside all selectors.
    # Accounting only: no admission, no publication and no unknown-state credit.
    local rc=0
    _release_snapshot "$LEASE_DB_PATH" || rc=$?
    if (( rc == 76 || rc == 77 )); then _paused_until=$(( _now + 2500 )); fi
  fi
}

_budget=0 _mem_full=0 _io_full=0 _swap_hot=0 _reported_reservation=0
_joint_limit=0 _joint_next=0 _reported_joint=0 _reported_peer=0 _reported_family=0
_first_attempt=1 _reported_fifo=0
while true; do
  # The execution watchdog starts only after admission. Do not resurrect
  # a queued SSH request whose parent vanished during a long reservation.
  if (( _GATE_PARENT_PID > 1 )) && ! kill -0 "$_GATE_PARENT_PID" 2>/dev/null; then _cancelled=1; exit 143; fi
  _now="$(_now_ms)"
  _account_wait
  if (( _first_attempt || _now < _deadline_ms + _release_ms + _compiler_ms )); then
    _wait_reason=slot_busy _compiler_busy=0
    exec 8>>"$SLOTS_DIR/$_POOL.admission" || exit 75
    if flock -n 8 && _compiler_turn && _queue_turn && _shared_select 7>>"$SLOTS_DIR/joint.admission"; then
      _now="$(_now_ms)"
      _account_wait
      if (( _first_attempt || _now < _deadline_ms + _release_ms + _compiler_ms )); then
        if [[ "$_queue_head" != "$_QUEUE_FILE" ]]; then
          _log_syslog "action=residual class=$_POOL reason=plan_batch job_id=$_JOB_ID cmd_kind=$_CMD_KIND"
        fi
        _queue_leave
        _compiler_leave
        exec 8>&-
        break
      fi
      # An observation may itself cross the deadline. Do not launch late.
      if [[ -n "$_META_FILE" ]]; then rm -f -- "$_META_FILE"; _META_FILE=""; fi
      exec 9>&-
      _FD9_OPEN=0
      _ACQUIRED_SLOT=""
      _wait_reason=deadline
    fi
    _first_attempt=0
    exec 8>&-
    # A busy selector cannot admit us, but a separately verified in-flight
    # compiler is still a handoff, not ordinary short-queue time. Never
    # remove a ticket, probe the ledger or launch outside the selector.
    if (( _ROOT_TSC_BUDGET )) && [[ "$_wait_reason" == slot_busy && -z "$_QUEUE_FILE" ]] &&
       _running_compiler; then
      _compiler_busy=1
      _wait_reason=root_tsc_budget
    fi
    _next_wait_interval
  fi

  if (( ! _reported_reservation )) && [[ "$_wait_reason" =~ ^(deploy_lock|train_active|drive_granted|plan_turn|release_unknown)$ ]]; then
    _reported_reservation=1
    _log_syslog "action=queued class=$_POOL reason=$_wait_reason job_id=$_JOB_ID cmd_kind=$_CMD_KIND"
  elif (( ! _reported_fifo )) && [[ "$_wait_reason" == compiler_fifo ]]; then
    _reported_fifo=1
    _log_syslog "action=queued class=$_POOL reason=compiler_fifo job_id=$_JOB_ID cmd_kind=$_CMD_KIND"
  elif (( ! _reported_family )) && [[ "$_wait_reason" == root_tsc_budget ]]; then
    _reported_family=1
    _log_syslog "action=queued class=$_POOL reason=root_tsc_budget job_id=$_JOB_ID cmd_kind=$_CMD_KIND"
  elif (( ! _reported_family )) && [[ "$_wait_reason" == test_family ]]; then
    _reported_family=1
    _log_syslog "action=queued class=$_POOL reason=test_family family=$_TEST_FAMILY job_id=$_JOB_ID cmd_kind=$_CMD_KIND"
  elif (( ! _reported_peer )) && [[ "$_wait_reason" == older_peer ]]; then
    _reported_peer=1
    _log_syslog "action=queued class=$_POOL reason=older_peer job_id=$_JOB_ID cmd_kind=$_CMD_KIND joint=$_joint_next/$_joint_limit"
  elif (( ! _reported_joint )) && [[ "$_wait_reason" == joint_budget || "$_wait_reason" == artifact_budget ]]; then
    _reported_joint=1
    _log_syslog "action=queued class=$_POOL reason=$_wait_reason job_id=$_JOB_ID cmd_kind=$_CMD_KIND joint=$_joint_next/$_joint_limit"
  fi
  _now="$(_now_ms)"
  _account_wait
  if (( _now >= _deadline_ms + _release_ms + _compiler_ms )); then
    _timeout=admission
    if (( RELEASE_GRACE_SEC > 0 && _now >= _absolute_ms )); then _timeout=absolute; fi
    _timed_out=1
    _e2e_wait_ms=$((_now - _submit_ms))
    _waited_sec=$(( (_now - _start_ms) / 1000 ))
    _log_syslog "action=reject rc=75 class=${_POOL} reason=${_wait_reason} job_id=${_JOB_ID} wait_sec=${_waited_sec} e2e_wait_ms=$_e2e_wait_ms avail_mb=${_avail_mb} budget=$_budget mem_full=$_mem_full io_full=$_io_full swap_hot=$_swap_hot min_avail_mb=${MIN_AVAIL_MB} pool=${_POOL} slots=${_POOL_SLOTS} session=${CALLER_SESSION} pid=${_GATE_PID} cmd_kind=${_CMD_KIND} timeout=$_timeout release_ms=$_release_ms compiler_ms=$_compiler_ms tsc_reservation=$_ROOT_TSC_BUDGET"
    {
      printf '[oc-host-cmd-gate] EX_TEMPFAIL (75): %s command admission timed out after %ss (reason=%s)\n' \
        "$_POOL" "$_waited_sec" "$_wait_reason"
      printf '  Not started: timeout=%s release_ms=%s ordinary_ms=%s\n' "$_timeout" "$_release_ms" "$(( _now - _start_ms - _release_ms - _compiler_ms ))"
      if (( _compiler_ms )); then printf '  Compiler handoff: %sms (shared deadline)\n' "$_compiler_ms"; fi
      printf '  MemAvailable: %s MiB (threshold: %s MiB)\n' "$_avail_mb" "$MIN_AVAIL_MB"
      printf '  Pool: %s (slots: %s; heavy=%s, medium=%s)\n' "$_POOL" "$_POOL_SLOTS" "$HEAVY_SLOTS" "$MEDIUM_SLOTS"
      printf '  Caller: job_id=%s session=%s cmd_kind=%s\n' "$_JOB_ID" "$CALLER_SESSION" "$_CMD_KIND"
      printf '  Active slot holders:\n'
    } >&2
    _dump_active_holders
    if (( _IO_INVENTORY )); then
      printf '  Not started: Docker full inventory requires an idle host (15 min cooldown). Use df -h / or docker ps without --size.\n' >&2
    fi
    case "$_wait_reason" in
      test_family) printf '  Not started: %s tests are busy; waiting outside the compute pool.\n' "$_TEST_FAMILY" >&2 ;;
      compiler_fifo) printf '  Not started: waiting behind an earlier large compiler request.\n' >&2 ;;
      root_tsc_budget) printf '  Not started: waiting outside compute slots for a large TypeScript compiler.\n' >&2 ;;
      older_peer) printf '  Not started: last weighted opening yielded to older %s waiter.\n' "$_peer_pool" >&2 ;;
      joint_budget) printf '  Not started: shared heavy/medium budget (%s requested, limit %s).\n' "$_joint_next" "$_joint_limit" >&2 ;;
      artifact_budget) printf "  Not started: artifact preparation occupies the shared host budget.\n" >&2 ;;
      train_active|drive_granted|deploy_lock|plan_turn|release_unknown)
        printf '  Not started: selfhost release reservation or unknown state; check lease status.\n' >&2 ;;
      *) printf '  Hint: retry after active %s tasks finish.\n' "$_POOL" >&2 ;;
    esac
    exit 75
  fi

  sleep "$POLL_INTERVAL_SEC"
done

if [[ -n "$_systemd_run_bin" ]]; then
  _SCOPE_UNIT="oc-host-cmd-${_POOL}-${_GATE_PID}-${RANDOM}"
  _USED_SYSTEMD_SCOPE=1
fi

# Pre-write slot metadata atomically (0600) before spawning child
_META_FILE="${SLOTS_DIR}/${_POOL}-${_ACQUIRED_SLOT}.meta"
_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
_STARTED_EPOCH="$(_now_epoch)"
_write_slot_meta

_admit_ms="$(_now_ms)"
_e2e_wait_ms=$((_admit_ms - _submit_ms))
_wait_sec=$(( (_admit_ms - _start_ms) / 1000 ))
_pair_admitted=0
if [[ -n "$_PAIR_WITH" ]]; then _pair_admitted=1; fi
_log_syslog "action=admit class=${_POOL} job_id=${_JOB_ID} slot=${_POOL}-${_ACQUIRED_SLOT}/${_POOL_SLOTS} wait_sec=${_wait_sec} e2e_wait_ms=$_e2e_wait_ms avail_mb=${_avail_mb} budget=$_budget joint=$_joint_next/$_joint_limit mem_full=$_mem_full io_full=$_io_full swap_hot=$_swap_hot session=${CALLER_SESSION} pid=${_GATE_PID} detach=${OC_HOST_DETACH} cmd_kind=${_CMD_KIND} release_ms=$_release_ms compiler_ms=$_compiler_ms tsc_reservation=$_ROOT_TSC_BUDGET compiler_pair=$_pair_admitted heap_mb=$_PAIR_HEAP"

# ─── Default NODE_OPTIONS memory guardrail ────────────────────────────────────
if [[ -n "$_POOL_NODE_MAX_OLD_SPACE_MB" && "${NODE_OPTIONS:-}" != *"--max-old-space-size"* &&
      "$_INNER_CMD" != *"--max-old-space-size"* ]]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--max-old-space-size=${_POOL_NODE_MAX_OLD_SPACE_MB}"
fi

# ─── Execute under systemd-run cgroup scope (or setsid nice -n 15 fallback) ───
# Restore original umask before launching user command so child file creation
# observes normal umask while slot metadata remains 0700/0600.
umask "$_ORIG_UMASK"
export OC_HOST_GATE_ACTIVE=1
export OC_HOST_GATE_PARENT_OP_KEY="$_OP_KEY"

# Duplicate original SSH stdin onto FD 3 WITHOUT redirecting outer FD 2 (stderr!).
# (NOTE: `exec 3<&0 2>/dev/null` would permanently redirect the shell's FD 2 to /dev/null!)
if { true <&0; } 2>/dev/null; then
  exec 3<&0
else
  exec 3</dev/null
fi
_FD3_OPEN=1

# Zero-race startup latch: child waits for $_READY_FILE before running any user code,
# exiting 143 within 20ms if gate is SIGKILLed before releasing the latch. Once
# released, .meta (with child_pid/pgid/ticks) and watchdog are guaranteed ready.
# NOTE: systemd 255 rejects --property=OOMScoreAdjust= on --scope units and warns
# on '$1' expansion unless --expand-environment=no is passed; use OOMPolicy=kill
# and write /proc/self/oom_score_adj before exec'ing the user command.
_OOM_EXEC_SH='while [ ! -e "$4" ]; do kill -0 "$5" 2>/dev/null || exit 143; sleep 0.02; done; printf "%s\n" "$1" > "$2" 2>/dev/null || true; exec /bin/bash -c "$3"'

# Step 1: Fork child (parked on $_READY_FILE)
if [[ -n "$_systemd_run_bin" ]]; then
  "$_systemd_run_bin" \
    --quiet \
    --scope \
    --expand-environment=no \
    --slice="$HOST_SLICE" \
    --unit="$_SCOPE_UNIT" \
    --property=OOMPolicy=kill \
    --property=CollectMode=inactive-or-failed \
    --description="oc-host-cmd ${_POOL} (${CALLER_SESSION})" \
    -- /bin/bash -c "$_OOM_EXEC_SH" _ "$HEAVY_OOM_SCORE_ADJ" "$OOM_SCORE_ADJ_FILE" "$_RAW_CMD" "$_READY_FILE" "$_GATE_PID" \
    <&3 3<&- 5>&- 9>&- &
  _CHILD_PID=$!
else
  if command -v setsid >/dev/null 2>&1; then
    _USED_SETSID_FALLBACK=1
    setsid nice -n 15 /bin/bash -c "$_OOM_EXEC_SH" _ "$HEAVY_OOM_SCORE_ADJ" "$OOM_SCORE_ADJ_FILE" "$_RAW_CMD" "$_READY_FILE" "$_GATE_PID" \
      <&3 3<&- 5>&- 9>&- &
    _CHILD_PID=$!
    _CHILD_PGID="$_CHILD_PID"
  else
    nice -n 15 /bin/bash -c "$_OOM_EXEC_SH" _ "$HEAVY_OOM_SCORE_ADJ" "$OOM_SCORE_ADJ_FILE" "$_RAW_CMD" "$_READY_FILE" "$_GATE_PID" \
      <&3 3<&- 5>&- 9>&- &
    _CHILD_PID=$!
  fi
fi

# Close parent's stdin duplicate immediately
exec 3<&-
_FD3_OPEN=0

# Step 2: Atomically backfill child_pid / child_pgid / child_start_ticks into .meta
_CHILD_START_TICKS="$(_read_proc_start_ticks "$_CHILD_PID" 2>/dev/null || true)"
_write_slot_meta

# Step 3: Start watchdog (handles BOTH sshd disconnect AND gate SIGKILL takeover)
if [[ "${OC_HOST_DETACH:-0}" != "1" ]]; then
  (
    _wd_parent="$_GATE_PARENT_PID"
    _wd_gate="$_GATE_PID"
    _wd_child="$_CHILD_PID"
    _wd_pgid="$_CHILD_PGID"
    _wd_scope="$_SCOPE_UNIT"
    _wd_used_scope="$_USED_SYSTEMD_SCOPE"
    _wd_used_setsid="$_USED_SETSID_FALLBACK"
    _wd_systemctl="$_SYSTEMCTL_BIN"
    _wd_done="$_DONE_FILE"
    _wd_interval="${OC_HOST_WATCHDOG_INTERVAL_SEC:-1}"

    while true; do
      [[ -e "$_wd_done" ]] && exit 0
      # If sshd parent vanished, request graceful cleanup via SIGTERM to gate
      if [[ -n "$_wd_parent" ]] && (( _wd_parent > 1 )) && ! kill -0 "$_wd_parent" 2>/dev/null; then
        if kill -0 "$_wd_gate" 2>/dev/null; then
          kill -TERM "$_wd_gate" 2>/dev/null || true
        fi
      fi
      # If gate itself vanished without creating _DONE_FILE (e.g. SIGKILL), reap child/scope
      if ! kill -0 "$_wd_gate" 2>/dev/null; then
        if [[ ! -e "$_wd_done" ]]; then
          if (( _wd_used_setsid )) && [[ -n "$_wd_pgid" ]]; then
            kill -TERM -- "-${_wd_pgid}" 2>/dev/null || true
          fi
          [[ -n "$_wd_child" ]] && kill -TERM "$_wd_child" 2>/dev/null || true
          if (( _wd_used_scope )) && [[ -n "$_wd_scope" && -n "$_wd_systemctl" ]]; then
            "$_wd_systemctl" kill --kill-who=all -s SIGTERM "${_wd_scope}.scope" 2>/dev/null || \
              "$_wd_systemctl" kill --kill-who=all -s SIGTERM "${_wd_scope}" 2>/dev/null || true
          fi
          sleep 1
          if (( _wd_used_setsid )) && [[ -n "$_wd_pgid" ]]; then
            kill -KILL -- "-${_wd_pgid}" 2>/dev/null || true
          fi
          [[ -n "$_wd_child" ]] && kill -KILL "$_wd_child" 2>/dev/null || true
          if (( _wd_used_scope )) && [[ -n "$_wd_scope" && -n "$_wd_systemctl" ]]; then
            "$_wd_systemctl" kill --kill-who=all -s SIGKILL "${_wd_scope}.scope" 2>/dev/null || \
              "$_wd_systemctl" kill --kill-who=all -s SIGKILL "${_wd_scope}" 2>/dev/null || true
          fi
          if (( _wd_used_scope )) && [[ -n "$_wd_scope" && -n "$_wd_systemctl" ]]; then
            "$_wd_systemctl" reset-failed "${_wd_scope}.scope" 2>/dev/null || true
          fi
        fi
        exit 0
      fi
      sleep "$_wd_interval"
    done
  ) 3<&- 5>&- 9>&- </dev/null >/dev/null 2>&1 &
  _WD_PID=$!
fi

# Step 4: Release startup latch (child begins executing user command now)
( umask 077 && : > "$_READY_FILE" )

_phase=local
_log_syslog "action=start class=$_POOL job_id=$_JOB_ID route=$_route e2e_wait_ms=$_e2e_wait_ms"
_child_rc=0
wait "$_CHILD_PID" || _child_rc=$?
_CHILD_EXITED=1
_CHILD_PID=""

exit "$_child_rc"
