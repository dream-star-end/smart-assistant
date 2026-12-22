#!/usr/bin/env bash
# Regression unit tests for scripts/verify-v5-selfhost-post-reboot.sh (TEST-18).
# Exercises both static systemd/tmpfiles assertions (against real repo & mutated fixtures)
# and live verification branches (with hermetic stubbed systemctl/ss/curl/journalctl).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
VERIFY_SCRIPT="${REPO_ROOT}/scripts/verify-v5-selfhost-post-reboot.sh"

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

PASS=0
FAIL=0

assert_pass() {
  local name="$1"
  shift
  local out rc=0
  out="$("$@" 2>&1)" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    PASS=$((PASS + 1))
    printf '[PASS] %s\n' "$name"
  else
    FAIL=$((FAIL + 1))
    printf '[FAIL] %s (expected exit 0, got %d)\n%s\n' "$name" "$rc" "$out" >&2
  fi
}

assert_fail_with() {
  local name="$1" pattern="$2"
  shift 2
  local out rc=0
  out="$("$@" 2>&1)" || rc=$?
  if [[ "$rc" -ne 0 ]] && printf '%s\n' "$out" | grep -qE "$pattern"; then
    PASS=$((PASS + 1))
    printf '[PASS] %s\n' "$name"
  else
    FAIL=$((FAIL + 1))
    printf '[FAIL] %s (expected non-zero + /%s/, got rc=%d)\n%s\n' "$name" "$pattern" "$rc" "$out" >&2
  fi
}

make_repo_fixture() {
  local dest="$1"
  mkdir -p "${dest}/deploy"
  cp -R "${REPO_ROOT}/deploy/v5-selfhost" "${dest}/deploy/v5-selfhost"
}

make_live_stubs() {
  local dir="$1"
  mkdir -p "${dir}/bin" "${dir}/run"
  chmod 0700 "${dir}/run"
  cat >"${dir}/run/watch-status" <<'EOF'
recovery_armed=true
health=green
EOF

  cat >"${dir}/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
cmd="${1:-}"
unit="${2:-}"
if [[ "$cmd" == "is-active" ]]; then
  case "$unit" in
    openclaude-v5-selfhost-egress@A.socket|openclaude-v5-selfhost-egress@A.service) echo "active"; exit 0 ;;
    openclaude-v5-selfhost-watch.timer|openclaude-v5-selfhost-boot-guard.service|openclaude-v5-selfhost-hostnet.service) echo "active"; exit 0 ;;
    openclaude-v5-selfhost-watch.service) echo "${STUB_WATCH_SVC_STATE:-inactive}"; exit 0 ;;
    *) echo "inactive"; exit 3 ;;
  esac
fi
exit 0
EOF

  cat >"${dir}/bin/ss" <<'EOF'
#!/usr/bin/env bash
if [[ "${STUB_SS_EMPTY:-0}" == "1" ]]; then
  exit 0
fi
echo 'LISTEN 0      511       172.31.0.1:18892      0.0.0.0:*    users:(("node",pid=1234,fd=3),("systemd",pid=1,fd=20))'
EOF

  cat >"${dir}/bin/curl" <<'EOF'
#!/usr/bin/env bash
out_file=""
url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) out_file="$2"; shift 2 ;;
    -w|--max-time) shift 2 ;;
    -sS|-s|-f) shift ;;
    http://*|https://*) url="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "${STUB_CURL_REFUSED:-0}" == "1" && "$url" == *"/internal/v3/model-catalog"* ]]; then
  printf '000'
  exit 7
fi
case "$url" in
  */internal/v5/egress-health)
    printf '%s' '{"ok":true,"role":"egress","slot":"A","listenMode":"sd_activation","capabilities":["model_authority_v1-egress"],"modelAuthority":{"enforced":true}}' >"$out_file"
    printf '200'
    ;;
  */internal/v3/model-catalog|*/internal/v3/model-catalog-epoch)
    printf '%s' '{"error":{"code":"UNAUTHORIZED","message":"container identity verification failed"}}' >"$out_file"
    printf '401'
    ;;
  *)
    printf '{}' >"$out_file"
    printf '404'
    ;;
esac
EOF

  cat >"${dir}/bin/journalctl" <<'EOF'
#!/usr/bin/env bash
if [[ "${STUB_JOURNAL_CYCLE:-0}" == "1" ]]; then
  echo 'Dec 22 00:00:01 host systemd[1]: sockets.target: Found ordering cycle on openclaude-v5-selfhost-egress@A.socket/start'
  echo 'Dec 22 00:00:01 host systemd[1]: Breaking ordering cycle by deleting job containerd.service/start'
fi
exit 0
EOF

  chmod +x "${dir}/bin/"*
}

# --- 1. Real repository static check ---
assert_pass "real repo passes --static-only" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$REPO_ROOT"

# --- 2. Negative static checks ---
F_DOCKER="${TMP_ROOT}/f-docker"
make_repo_fixture "$F_DOCKER"
sed -i 's/^After=network.target /After=network.target docker.service /' \
  "${F_DOCKER}/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket"
assert_fail_with "rejects docker.service in egress@.socket After=" "must NOT reference docker\.service" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$F_DOCKER"

F_FREEBIND="${TMP_ROOT}/f-freebind"
make_repo_fixture "$F_FREEBIND"
sed -i '/^FreeBind=/d' "${F_FREEBIND}/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket"
assert_fail_with "rejects missing FreeBind=true in egress@.socket" "missing FreeBind=true" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$F_FREEBIND"

F_DEFDEP="${TMP_ROOT}/f-defdep"
make_repo_fixture "$F_DEFDEP"
sed -i '/^DefaultDependencies=no/d' "${F_DEFDEP}/deploy/v5-selfhost/openclaude-v5-selfhost-egress@.socket"
assert_fail_with "rejects missing DefaultDependencies=no in egress@.socket" "missing DefaultDependencies=no" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$F_DEFDEP"

F_TMPFILES="${TMP_ROOT}/f-tmpfiles"
make_repo_fixture "$F_TMPFILES"
sed -i 's/0700/0755/' "${F_TMPFILES}/deploy/v5-selfhost/tmpfiles.d/openclaude-v5-selfhost.conf"
assert_fail_with "rejects non-0700 tmpfiles.d mode" "tmpfiles\.d/openclaude-v5-selfhost\.conf must declare" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$F_TMPFILES"

F_WATCH_RT="${TMP_ROOT}/f-watch-rt"
make_repo_fixture "$F_WATCH_RT"
sed -i '/^RuntimeDirectory=/d' "${F_WATCH_RT}/deploy/v5-selfhost/openclaude-v5-selfhost-watch.service"
assert_fail_with "rejects missing RuntimeDirectory in watch.service" "openclaude-v5-selfhost-watch\.service missing RuntimeDirectory" \
  bash "$VERIFY_SCRIPT" --static-only --repo-root "$F_WATCH_RT"

# --- 3. Live checks (hermetic stubs) ---
LIVE_DIR="${TMP_ROOT}/live"
make_live_stubs "$LIVE_DIR"
CUR_USER="$(id -un)"

run_live_stub() {
  env \
    VERIFY_SYSTEMCTL_BIN="${LIVE_DIR}/bin/systemctl" \
    VERIFY_SS_BIN="${LIVE_DIR}/bin/ss" \
    VERIFY_CURL_BIN="${LIVE_DIR}/bin/curl" \
    VERIFY_JOURNALCTL_BIN="${LIVE_DIR}/bin/journalctl" \
    VERIFY_EXPECT_OWNER="$CUR_USER" \
    "$@" \
    bash "$VERIFY_SCRIPT" --live-only --run-dir "${LIVE_DIR}/run"
}

assert_pass "live stub passes when all checks green" run_live_stub
assert_fail_with "live stub fails on ECONNREFUSED to model-catalog" "model-catalog.*unreachable" \
  run_live_stub STUB_CURL_REFUSED=1
assert_fail_with "live stub fails on journalctl ordering cycle" "ordering cycle" \
  run_live_stub STUB_JOURNAL_CYCLE=1
assert_fail_with "live stub fails when watch.service is failed" "watch health unhealthy" \
  run_live_stub STUB_WATCH_SVC_STATE=failed
assert_fail_with "live stub fails when 18892 is not listening" "172\.31\.0\.1:18892 is not listening" \
  run_live_stub STUB_SS_EMPTY=1

chmod 0755 "${LIVE_DIR}/run"
assert_fail_with "live stub fails when run dir mode is 0755 instead of 0700" "mode=755.*expected mode=700" \
  run_live_stub
chmod 0700 "${LIVE_DIR}/run"

# --- 4. OCV5-1408: lease-worker.timer cadence + real repo declarative unit sync ---
TIMER_FILE="${REPO_ROOT}/deploy/v5-selfhost/openclaude-v5-selfhost-lease-worker.timer"
assert_pass "lease-worker.timer sets OnUnitActiveSec=15 and AccuracySec=2" \
  bash -c "grep -qxF 'OnUnitActiveSec=15' '$TIMER_FILE' && grep -qxF 'AccuracySec=2' '$TIMER_FILE'"

DECL_DIR="${TMP_ROOT}/decl-sync"
mkdir -p "${DECL_DIR}/systemd" "${DECL_DIR}/tmpfiles" "${DECL_DIR}/bin"
cat >"${DECL_DIR}/bin/systemctl" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${DECL_DIR}/sc.log"
EOF
cat >"${DECL_DIR}/bin/systemd-tmpfiles" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"${DECL_DIR}/tf.log"
EOF
chmod +x "${DECL_DIR}/bin/systemctl" "${DECL_DIR}/bin/systemd-tmpfiles"
assert_pass "sync_declarative_host_units_from syncs real repo templates idempotently" \
  bash -c "
    set -euo pipefail
    log() { echo \"\$*\"; }
    die() { echo \"DIE \$*\" >&2; exit 1; }
    source '${REPO_ROOT}/scripts/lib/deploy-selfhost/01-preflight-and-bootstrap.sh'
    export DRY=0
    export V5_SYSTEMD_UNIT_DIR='${DECL_DIR}/systemd'
    export V5_TMPFILES_DIR='${DECL_DIR}/tmpfiles'
    export V5_SYSTEMCTL_BIN='${DECL_DIR}/bin/systemctl'
    export V5_TMPFILES_BIN='${DECL_DIR}/bin/systemd-tmpfiles'
    sync_declarative_host_units_from '${REPO_ROOT}'
    cmp -s '${REPO_ROOT}/deploy/v5-selfhost/openclaude-v5-selfhost-watch.service' '${DECL_DIR}/systemd/openclaude-v5-selfhost-watch.service'
    cmp -s '${REPO_ROOT}/deploy/v5-selfhost/openclaude-v5-selfhost-lease-worker.timer' '${DECL_DIR}/systemd/openclaude-v5-selfhost-lease-worker.timer'
    cmp -s '${REPO_ROOT}/deploy/v5-selfhost/tmpfiles.d/openclaude-v5-selfhost.conf' '${DECL_DIR}/tmpfiles/openclaude-v5-selfhost.conf'
    [[ \$(wc -l <'${DECL_DIR}/sc.log') == 1 && \$(wc -l <'${DECL_DIR}/tf.log') == 1 ]]
    sync_declarative_host_units_from '${REPO_ROOT}'
    [[ \$(wc -l <'${DECL_DIR}/sc.log') == 1 && \$(wc -l <'${DECL_DIR}/tf.log') == 1 ]]
  "

printf 'TEST_SUMMARY: pass=%d fail=%d\n' "$PASS" "$FAIL"
if [[ "$FAIL" -gt 0 ]]; then
  exit 1
fi
