#!/usr/bin/env bash
# Offline unit tests for OCV5-931 Layer 2:
#   - scripts/host/oc-host-cmd-gate.sh
#   - scripts/selfhost-setup-host-access.sh (--gate-only + authorized_keys idempotent upgrade)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
GATE="${REPO_ROOT}/scripts/host/oc-host-cmd-gate.sh"
SETUP="${REPO_ROOT}/scripts/selfhost-setup-host-access.sh"

TMP_ROOT="$(mktemp -d)"
cleanup_root() {
  rm -rf "$TMP_ROOT"
}
trap cleanup_root EXIT
# OCV5-1269: never inherit an actual host ledger or deploy lock.
export OC_HOST_LEASE_DB_PATH="$TMP_ROOT/reserve.db" OC_HOST_DEPLOY_LOCK_PATH="$TMP_ROOT/deploy.lock"
: > "$OC_HOST_DEPLOY_LOCK_PATH"
sqlite3 "$OC_HOST_LEASE_DB_PATH" 'CREATE TABLE train(resource TEXT,status TEXT); CREATE TABLE lease(resource TEXT,status TEXT);'

PASS=0
FAIL=0

pass() {
  PASS=$((PASS + 1))
  printf '  PASS: %s\n' "$1"
}

fail() {
  FAIL=$((FAIL + 1))
  printf '  FAIL: %s\n' "$1" >&2
}

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$label"
  else
    fail "$label (expected='$expected', actual='$actual')"
  fi
}

assert_contains() {
  local label="$1" needle="$2" haystack="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$label"
  else
    fail "$label (missing '$needle' in '$haystack')"
  fi
}

assert_not_contains() {
  local label="$1" needle="$2" haystack="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    pass "$label"
  else
    fail "$label (unexpected '$needle' found in '$haystack')"
  fi
}

make_host_wrapper_cmd() {
  local inner="$1"
  local session="${2:-sess-test}"
  local detach="${3:-0}"
  local hclass="${4:-}"
  local b64
  b64="$(printf '%s' "$inner" | base64 | tr -d '\n\r ')"
  printf "export OC_CALLER_SESSION='%s' OC_CALLER_AGENT='main' OC_CALLER_TURN='t1' OC_HOST_DETACH='%s' OC_HOST_CLASS='%s'; logger -t oc-host-cmd -- 'test' </dev/null 2>/dev/null || true; export _OC_SSHD_PID=\$PPID _OC_B64_CMD='%s'; exec setsid -w /bin/bash -c '_oc_cmd=\$(printf \"%%s\" \"\$_OC_B64_CMD\" | base64 -d); /bin/bash -c \"\$_oc_cmd\"'" \
    "$session" "$detach" "$hclass" "$b64"
}

MEMINFO_OK="${TMP_ROOT}/meminfo.ok"
cat > "$MEMINFO_OK" <<'EOF'
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
EOF

MEMINFO_LOW="${TMP_ROOT}/meminfo.low"
cat > "$MEMINFO_LOW" <<'EOF'
MemTotal:       16384000 kB
MemFree:          512000 kB
MemAvailable:    1024000 kB
EOF

# ─── 1. Classifier Matrix & Authoritative Classification ──────────────────────
printf '\n=== 1. Classifier Matrix & Authoritative Classification ===\n'

check_class() {
  local expected="$1" cmd="$2" label="${3:-$2}"
  local actual
  actual="$(env -u OC_HOST_CLASS -u OC_HOST_GATE_ACTIVE "$GATE" --classify "$cmd")"
  assert_eq "classify [$label]" "$expected" "$actual"
}

check_class heavy 'cd /wt && tsc -b'
# OCV5-1329: instrumentation must not make the work invisible.
check_class heavy 'time -p ./node_modules/.bin/tsc -p project.json'
check_class heavy '/usr/bin/time -f "tsc elapsed=%e rss=%M" ./node_modules/.bin/tsc -p project.json'
check_class heavy "$(make_host_wrapper_cmd 'cd /wt && /usr/bin/time -f "%e %M" ./node_modules/.bin/tsc -p project.json' 'timed' 0 light)" 'wrapper(timed tsc; no downgrade)'
check_class medium 'env time -a -o "my file" -v npm run check:governance:fast'
check_class heavy '/bin/time --format %e --output out -- nice -n 10 tsc --build'
check_class heavy 'timeout 10 /usr/bin/time -aqf %U -oout npm test'
check_class medium '/usr/bin/time --format=%e --output=out npx vitest run src/foo.test.ts'
check_class heavy 'git status; /usr/bin/time -v docker system df'
check_class light '/usr/bin/time -f tsc -o make git status'
check_class light 'git log -1 -- time tsc'
check_class light '/usr/bin/time --version'

check_class heavy 'cd /wt || exit 1; node --max-old-space-size=4096 node_modules/typescript/bin/tsc -b'
check_class heavy 'node ./node_modules/vite/bin/vite.js build'
check_class heavy 'node ./node_modules/typescript/lib/tsc.js --noEmit'
check_class heavy 'make -j4'
check_class heavy 'node ./node_modules/esbuild/bin/esbuild app.ts --bundle'
check_class light 'git log -1 -- node_modules/typescript/lib/tsc.js'
check_class heavy 'npx vitest'
check_class medium 'npx vitest run src/foo.test.ts'
check_class heavy 'npm run check'
check_class heavy 'npm run -- check'
check_class heavy 'npm exec -- tsc -b'
check_class medium 'npm run check:governance:fast'
check_class medium 'npm run format'
check_class heavy 'npm run build'
check_class heavy 'npm run custom-project-script'
check_class heavy 'npm test'
check_class heavy 'bun run check'
check_class heavy 'bun run -- check'
check_class heavy 'pnpm run check'
check_class heavy 'pnpm run -- check'
check_class light 'npm --version'
check_class light 'npm root'
check_class light 'npm ls'
check_class light 'npm run'
check_class light 'bun --version'
check_class heavy 'playwright test'
check_class heavy 'npx playwright test --grep smoke'
check_class heavy 'cd /wt && git status && npx tsc -b'
check_class heavy './node_modules/.bin/tsc --noEmit'
check_class medium 'env FOO=1 timeout 30 nice -n 10 npx tsx scripts/check-architecture.ts'
check_class heavy 'bash -c "cd /wt && npx tsc -b"'
check_class medium 'node --test scripts/__tests__/v5TaskHost.node-test.mjs'
check_class heavy 'docker compose -f compose.yml build'
check_class heavy 'go test ./...'
check_class heavy 'pytest tests/'
check_class heavy 'cargo build --release'
check_class heavy 'bash scripts/check-v5-box-gate.sh'
check_class heavy 'oc-lease.sh register && npx tsc -b'
check_class heavy 'OC_HOST_CLASS=heavy echo hi'
check_class heavy "$(make_host_wrapper_cmd 'cd /wt && tsc -b' 's-heavy')" 'wrapper(tsc -b)'
forward='cd /wt || exit; run_job() { local label=$1; shift; "$@" >job.log 2>&1; }; cc=./node_modules/.bin/tsc; run_job checks "$cc" -b'
check_class heavy "$forward" 'OCV5-1270: positional command inside a helper'
check_class heavy "$(make_host_wrapper_cmd "$forward" 's-forward')" 'wrapper(positional compiler)'
check_class heavy 'run_job() { exec "${@:2}"; }; run_job checks ./node_modules/.bin/tsc -b'
check_class light 'say() { printf "%s" "$@"; }; say tsc -b'
check_class light 'inspect() { git status "$@"; }; inspect --short'

# Blocker 2A: Authoritative host classification — OC_HOST_CLASS=light MUST NOT downgrade heavy!
check_class heavy 'OC_HOST_CLASS=light npx tsc -b' 'no-downgrade(inline light + tsc)'
check_class heavy 'export OC_HOST_CLASS=light; npx tsc -b' 'no-downgrade(export light + tsc)'
check_class heavy "$(make_host_wrapper_cmd 'npx tsc -b' 's-override' '0' 'light')" 'no-downgrade(wrapper light + tsc)'

# Blocker 2B: Smuggled heavy command alongside decoy _OC_B64_CMD MUST be classified heavy!
check_class heavy "export _OC_B64_CMD='ZWNobyBoaQ=='; npx tsc -b" 'smuggle(decoy b64 + tsc)'
check_class heavy "export _OC_B64_CMD='ZWNobyBoaQ=='; export _OC_B64_CMD='bnB4IHRzYyAtYg=='" 'smuggle(multi _OC_B64_CMD)'

# R2 #2: Command substitutions $(...) and `...` outside single quotes MUST be classified recursively!
check_class heavy 'echo "$(npx tsc -b)"' 'cmd-subst(double-quoted $())'
check_class heavy 'echo `vitest run`' 'cmd-subst(backticks)'
check_class heavy 'echo "`npx playwright test`"' 'cmd-subst(double-quoted backticks)'
check_class heavy 'git commit -m "build $(npm run build)"' 'cmd-subst(in git commit double quotes)'
check_class light "echo '\$(npx tsc -b)'" 'cmd-subst(single-quoted literal $())'
check_class light 'echo '\''`vitest run`'\''' 'cmd-subst(single-quoted literal backticks)'
check_class light 'git commit -m "fix tsc"' 'plain double-quoted text'

# Heredoc-aware classification: quoted heredocs fed to non-shell commands are literal data
# (e.g. gh pr create --body "$(cat <<'PRBODY' ... `vite build` ... PRBODY)"), while unquoted
# heredocs still expand $()/`` and shell interpreters (bash/sh) still classify their heredoc bodies.
pr_body_cmd=$'gh pr create --title "perf" --body "$(cat <<\'PRBODY\'\n## 改动\n- don\'t break (a)\n- `vite build`: ok\n- `tsc -p packages/web-react/tsconfig.json`: ok\n$(npm run build)\nvite build\nPRBODY\n)"'
check_class light "$pr_body_cmd" 'heredoc(quoted PR body with backticks, parens and apostrophe)'
check_class light $'cat <<\'EOF\' > /tmp/note.md\nvite build\n`tsc -b`\n$(npm run build)\nEOF' 'heredoc(quoted literal body to cat)'
check_class light $'cat <<-\'EOF\'\n\t`vite build`\n\tEOF' 'heredoc(quoted tab-stripped delim)'
check_class light $'cat <<EOF\nvite build\nEOF' 'heredoc(unquoted plain text line without subst)'
check_class heavy $'cat <<EOF\n$(npx tsc -b)\nEOF' 'heredoc(unquoted $() expansion stays heavy)'
check_class heavy $'cat <<EOF\ndon\'t skip `vitest run`\nEOF' 'heredoc(unquoted apostrophe + backtick stays heavy)'
check_class heavy $'bash <<\'EOF\'\nnpx tsc -b\nEOF' 'heredoc(quoted body fed to bash stays heavy)'
check_class heavy $'cat <<\'EOF\' | sh\nnpm run build\nEOF' 'heredoc(quoted body piped to sh stays heavy)'
check_class heavy $'<<\'EOF\' bash\ntsc -b\nEOF' 'heredoc(leading redir to bash stays heavy)'
check_class heavy $'0<<\'EOF\' bash\ntsc -b\nEOF' 'heredoc(numeric fd redir to bash stays heavy)'
check_class light "cat <<<'\$(npx tsc -b)'" 'here-string(single-quoted stays light)'
check_class heavy 'cat <<< "$(npx tsc -b)"' 'here-string(double-quoted $() stays heavy)'

check_class light "$(make_host_wrapper_cmd 'git status' 's-light')" 'wrapper(git status)'
check_class light 'git commit -m "fix tsc and vitest"'
check_class light 'gh pr create --title "fix tsc"'
check_class light 'rg "vitest" scripts/'
check_class light 'cat foo/vitest.config.ts'
check_class light 'echo "tsc"'
check_class light 'oc-lease.sh register'
check_class light 'v5-deploy-detached.sh --status'
check_class light 'deploy-v5-selfhost.sh --check'
check_class light 'install-v5-selfhost-qos.sh --dry-run'
check_class light 'scp -t /tmp/a'
check_class light '/usr/lib/openssh/sftp-server'
check_class light 'rsync --server -vlogDtpre.iLsfxCIvu . /tmp/dest'
check_class light 'OC_HOST_CLASS=light echo ok'

# Protocol channel stdout cleanliness test (mock scp on PATH)
SCP_BIN_DIR="${TMP_ROOT}/scp-bin"
mkdir -p "$SCP_BIN_DIR"
cat > "${SCP_BIN_DIR}/scp" <<'EOF'
#!/usr/bin/env bash
printf 'PROTO_PAYLOAD:%s' "$*"
EOF
chmod +x "${SCP_BIN_DIR}/scp"

scp_out="$(env -u OC_HOST_GATE_ACTIVE PATH="${SCP_BIN_DIR}:$PATH" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  SSH_ORIGINAL_COMMAND="scp -t /tmp/a" \
  "$GATE")"
assert_eq "scp passthrough preserves exact stdout even under low memory" "PROTO_PAYLOAD:-t /tmp/a" "$scp_out"

# Interactive shell passthrough (Case A: empty SSH_ORIGINAL_COMMAND)
MOCK_SHELL="${TMP_ROOT}/mock-shell"
cat > "$MOCK_SHELL" <<'EOF'
#!/usr/bin/env bash
printf 'INTERACTIVE_SHELL:%s' "$*"
EOF
chmod +x "$MOCK_SHELL"

shell_out="$(env -u OC_HOST_GATE_ACTIVE \
  SHELL="$MOCK_SHELL" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  SSH_ORIGINAL_COMMAND="" \
  "$GATE")"
assert_eq "empty SSH_ORIGINAL_COMMAND execs login shell directly even under low memory" "INTERACTIVE_SHELL:-l" "$shell_out"

# Blocker 1 + R2 #1: Stdin + Stdout + Stderr + Exit Code preservation across BOTH heavy & light paths
SLOTS_STDIN="${TMP_ROOT}/slots-stdin"
IO_HEAVY_OUT="${TMP_ROOT}/io-heavy.out"
IO_HEAVY_ERR="${TMP_ROOT}/io-heavy.err"
rc_io_heavy=0
printf '123456789' | env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_STDIN" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'cat; echo diag-stderr >&2; exit 23'" \
  "$GATE" >"$IO_HEAVY_OUT" 2>"$IO_HEAVY_ERR" || rc_io_heavy=$?

assert_eq "heavy path preserves piped SSH stdin -> stdout (exact 9 bytes)" "123456789" "$(cat "$IO_HEAVY_OUT")"
assert_contains "heavy path preserves stderr (not swallowed by exec 3<&0)" "diag-stderr" "$(cat "$IO_HEAVY_ERR")"
assert_eq "heavy path preserves exact exit code (23)" "23" "$rc_io_heavy"

IO_LIGHT_OUT="${TMP_ROOT}/io-light.out"
IO_LIGHT_ERR="${TMP_ROOT}/io-light.err"
rc_io_light=0
printf '123456789' | env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_STDIN" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="sh -c 'cat; echo diag-stderr >&2; exit 23'" \
  "$GATE" >"$IO_LIGHT_OUT" 2>"$IO_LIGHT_ERR" || rc_io_light=$?

assert_eq "light path preserves piped SSH stdin -> stdout (exact 9 bytes)" "123456789" "$(cat "$IO_LIGHT_OUT")"
assert_contains "light path preserves stderr" "diag-stderr" "$(cat "$IO_LIGHT_ERR")"
assert_eq "light path preserves exact exit code (23)" "23" "$rc_io_light"

# Heavy & light exact non-zero exit code passthrough + wrapper end-to-end execution
SLOTS_RC="${TMP_ROOT}/slots-rc"
rc_heavy_nz=0
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_RC" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy exit 42" \
  "$GATE" || rc_heavy_nz=$?
assert_eq "heavy path preserves exact non-zero exit code (42)" "42" "$rc_heavy_nz"

rc_light_nz=0
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_RC" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="exit 17" \
  "$GATE" || rc_light_nz=$?
assert_eq "light path preserves exact non-zero exit code (17)" "17" "$rc_light_nz"

wrapper_e2e_cmd="$(make_host_wrapper_cmd 'printf "wrapped-ok:%s" "$OC_CALLER_SESSION"' 'sess-wrap-e2e' '0' 'heavy')"
wrap_out="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_RC" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="$wrapper_e2e_cmd" \
  "$GATE")"
assert_eq "host wrapper payload executes end-to-end with session preserved" "wrapped-ok:sess-wrap-e2e" "$wrap_out"

# ─── 2. Heavy 2-Slot Concurrency Control + Light Unblocked ────────────────────
printf '\n=== 2. Heavy 2-Slot Concurrency Control ===\n'

SLOTS_2="${TMP_ROOT}/slots-2"
STATE_2="${TMP_ROOT}/state-2"
mkdir -p "$STATE_2"
printf '0\n' > "${STATE_2}/cur"
printf '0\n' > "${STATE_2}/max"

HEAVY_WORKER="${TMP_ROOT}/heavy-worker.sh"
cat > "$HEAVY_WORKER" <<EOF
#!/usr/bin/env bash
set -euo pipefail
(
  flock -x 200
  cur=\$(cat "${STATE_2}/cur")
  max=\$(cat "${STATE_2}/max")
  cur=\$((cur + 1))
  printf '%d\n' "\$cur" > "${STATE_2}/cur"
  if (( cur > max )); then
    printf '%d\n' "\$cur" > "${STATE_2}/max"
  fi
) 200>"${STATE_2}/cnt.lock"
sleep 0.45
(
  flock -x 200
  cur=\$(cat "${STATE_2}/cur")
  cur=\$((cur - 1))
  printf '%d\n' "\$cur" > "${STATE_2}/cur"
) 200>"${STATE_2}/cnt.lock"
EOF
chmod +x "$HEAVY_WORKER"

pids=()
for i in 1 2 3 4; do
  env -u OC_HOST_GATE_ACTIVE \
    OC_HOST_GATE_SLOTS_DIR="$SLOTS_2" \
    OC_HOST_HEAVY_SLOTS=2 \
    OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
    OC_HOST_MIN_AVAIL_MB=2500 \
    OC_HOST_WAIT_TIMEOUT_SEC=15 \
    OC_HOST_POLL_INTERVAL_SEC=0.05 \
    OC_HOST_SYSTEMD_RUN_BIN=none \
    OC_CALLER_SESSION="conc-$i" \
    SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy ${HEAVY_WORKER}" \
    "$GATE" &
  pids+=($!)
done

sleep 0.15

t0_ms="$(date +%s%3N)"
light_out="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_2" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="echo light-fast" \
  "$GATE")"
t1_ms="$(date +%s%3N)"
light_elapsed_ms=$(( t1_ms - t0_ms ))

assert_eq "light command succeeds during heavy saturation" "light-fast" "$light_out"
if (( light_elapsed_ms < 350 )); then
  pass "light command unblocked during heavy saturation (${light_elapsed_ms}ms < 350ms)"
else
  fail "light command was unexpectedly delayed (${light_elapsed_ms}ms)"
fi

all_ok=1
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then
    all_ok=0
  fi
done
assert_eq "all 4 concurrent heavy jobs succeeded" "1" "$all_ok"

peak="$(cat "${STATE_2}/max")"
if (( peak <= 2 && peak >= 1 )); then
  pass "heavy concurrency bounded <= 2 (peak=${peak})"
else
  fail "heavy concurrency exceeded bound (peak=${peak})"
fi

# ─── 3. Slot Timeout Fail-Fast & Secret Redaction + File Perms (Blocker 5) ───
printf '\n=== 3. Slot Timeout Fail-Fast & Secret Redaction (0700/0600) ===\n'

SLOTS_3="${TMP_ROOT}/slots-3"
FAKE_BIN_3="${TMP_ROOT}/fake-bin-3"
mkdir -p "$FAKE_BIN_3"
# Ordinary project compiles still fill the plain heavy pool. The denied
# caller below is still a build (-b), including the redaction inputs.
cat > "${FAKE_BIN_3}/npx" <<'EOF'
#!/usr/bin/env bash
sleep 6
EOF
chmod +x "${FAKE_BIN_3}/npx"

holder_pids=()
for i in 1 2; do
  env -u OC_HOST_GATE_ACTIVE \
    PATH="${FAKE_BIN_3}:$PATH" \
    OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
    OC_HOST_HEAVY_SLOTS=2 \
    OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
    OC_HOST_MIN_AVAIL_MB=2500 \
    OC_HOST_WAIT_TIMEOUT_SEC=10 \
    OC_HOST_POLL_INTERVAL_SEC=0.05 \
    OC_HOST_SYSTEMD_RUN_BIN=none \
    OC_CALLER_SESSION="holder-sess-${i}" \
    SSH_ORIGINAL_COMMAND="SECRET_TOKEN=supersecret_12345 npx tsc -p fixture.json --token=my_secret_xyz" \
    "$GATE" &
  holder_pids+=($!)
done

for _ in $(seq 1 40); do
  [[ -f "${SLOTS_3}/heavy-1.meta" && -f "${SLOTS_3}/heavy-2.meta" ]] && break
  sleep 0.05
done

# Verify 0700 dir and 0600 meta permissions + secret redaction in .meta
slots_dir_mode="$(stat -c '%a' "$SLOTS_3")"
meta1_mode="$(stat -c '%a' "${SLOTS_3}/heavy-1.meta")"
meta1_body="$(cat "${SLOTS_3}/heavy-1.meta")"

assert_eq "SLOTS_DIR has private mode 700" "700" "$slots_dir_mode"
assert_eq "heavy-1.meta has private mode 600" "600" "$meta1_mode"
assert_contains "heavy-1.meta contains sanitized cmd_kind=npx:tsc" "cmd_kind=npx:tsc" "$meta1_body"
assert_contains "heavy-1.meta contains job_id=g-" "job_id=g-" "$meta1_body"
assert_not_contains "heavy-1.meta MUST NOT leak SECRET_TOKEN value" "supersecret_12345" "$meta1_body"
assert_not_contains "heavy-1.meta MUST NOT leak --token flag value" "my_secret_xyz" "$meta1_body"

rc3=0
err3="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_CALLER_SESSION="blocked-sess" \
  SSH_ORIGINAL_COMMAND="SECRET_TOKEN=caller_secret_999 npx tsc -b --token=caller_tok_888" \
  "$GATE" 2>&1 >/dev/null)" || rc3=$?

# Steward regression: root `npm run check`, `npm run -- check`, and `npm exec -- tsc -b` MUST be blocked under full heavy slots while read-only queries return immediately
rc3_npm_check=0
err3_npm_check="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npm run check" \
  "$GATE" 2>&1 >/dev/null)" || rc3_npm_check=$?

rc3_npm_dd_check=0
err3_npm_dd_check="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npm run -- check" \
  "$GATE" 2>&1 >/dev/null)" || rc3_npm_dd_check=$?

rc3_npm_exec_tsc=0
err3_npm_exec_tsc="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npm exec -- tsc -b" \
  "$GATE" 2>&1 >/dev/null)" || rc3_npm_exec_tsc=$?

rc3_ro_fast=0
out3_ro_fast="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="git --version" \
  "$GATE")" || rc3_ro_fast=$?

rc3_npm_ver=0
out3_npm_ver="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_3" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npm --version" \
  "$GATE")" || rc3_npm_ver=$?

for pid in "${holder_pids[@]}"; do
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
done

assert_eq "root 'npm run check' blocked under full heavy slots (rc=75)" "75" "$rc3_npm_check"
assert_contains "root 'npm run check' block reports slot_busy" "slot_busy" "$err3_npm_check"
assert_eq "'npm run -- check' blocked under full heavy slots (rc=75)" "75" "$rc3_npm_dd_check"
assert_contains "'npm run -- check' block reports slot_busy" "slot_busy" "$err3_npm_dd_check"
assert_eq "'npm exec -- tsc -b' blocked under full heavy slots (rc=75)" "75" "$rc3_npm_exec_tsc"
assert_contains "'npm exec -- tsc -b' block reports slot_busy" "slot_busy" "$err3_npm_exec_tsc"
assert_eq "read-only 'git --version' bypasses full heavy slots immediately (rc=0)" "0" "$rc3_ro_fast"
assert_contains "read-only 'git --version' returns git output" "git version" "$out3_ro_fast"
assert_eq "read-only 'npm --version' bypasses full heavy slots immediately (rc=0)" "0" "$rc3_npm_ver"

assert_eq "3rd heavy task exits with EX_TEMPFAIL (75)" "75" "$rc3"
assert_contains "stderr reports slot_busy" "slot_busy" "$err3"
assert_contains "stderr includes holder pid=" "pid=" "$err3"
assert_contains "stderr includes holder session" "holder-sess-1" "$err3"
assert_contains "stderr includes holder job_id=" "job_id=g-" "$err3"
assert_contains "stderr includes sanitized holder cmd_kind (tsc)" "tsc" "$err3"
assert_not_contains "stderr MUST NOT leak holder secret env value" "supersecret_12345" "$err3"
assert_not_contains "stderr MUST NOT leak holder --token flag value" "my_secret_xyz" "$err3"
assert_not_contains "stderr MUST NOT leak caller secret env value" "caller_secret_999" "$err3"
assert_not_contains "stderr MUST NOT leak caller --token flag value" "caller_tok_888" "$err3"

# ─── 4. Low Memory Watermark Rejection & Guardrail Anti-Bypass ────────────────
printf '\n=== 4. Low Memory Watermark & Guardrail Anti-Bypass ===\n'

SLOTS_4="${TMP_ROOT}/slots-4"

rc4_heavy=0
err4="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_4" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo blocked-by-mem" \
  "$GATE" 2>&1 >/dev/null)" || rc4_heavy=$?

assert_eq "heavy rejected under low memory with rc=75" "75" "$rc4_heavy"
assert_contains "low-mem stderr includes low_memory" "low_memory" "$err4"
assert_contains "low-mem stderr includes MemAvailable value (1000)" "1000" "$err4"
assert_contains "low-mem stderr includes threshold (2500)" "2500" "$err4"

rc4_light=0
out4_light="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_4" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="echo light-ok-under-low-mem" \
  "$GATE")" || rc4_light=$?

assert_eq "light succeeds under low memory (rc=0)" "0" "$rc4_light"
assert_eq "light output intact under low memory" "light-ok-under-low-mem" "$out4_light"

# Security: container inline env vars MUST NOT bypass host guardrails
rc4_bypass_mem=0
# The outer host test lane itself supplies a 1536 MiB heap. Test the
# default CLI independently from an explicitly small inherited heap.
err4_bypass_mem="$(env -u OC_HOST_GATE_ACTIVE -u NODE_OPTIONS \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_4" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_MIN_AVAIL_MB=0 OC_HOST_HEAVY_SLOTS=16 OC_HOST_CLASS=light npx tsc -b" \
  "$GATE" 2>&1 >/dev/null)" || rc4_bypass_mem=$?

assert_eq "inline MIN_AVAIL_MB=0 + HEAVY_SLOTS=16 + CLASS=light cannot bypass low-mem guardrail (rc=75)" "75" "$rc4_bypass_mem"
assert_contains "bypass attempt still reports low_memory" "low_memory" "$err4_bypass_mem"
assert_contains "build-mode bypass attempt still enforces compiler floor" "threshold: 6144 MiB" "$err4_bypass_mem"
assert_contains "ordinary heavy still enforces host threshold" "threshold: 2500 MiB" "$err4"

for target4 in "npx tsc -b" "npm run bundle" "npm run typecheck"; do
  rc4_small=0
  err4_small="$(env -u OC_HOST_GATE_ACTIVE NODE_OPTIONS=--max-old-space-size=1536 \
    OC_HOST_GATE_SLOTS_DIR="$SLOTS_4" OC_HOST_HEAVY_SLOTS=2 \
    OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" OC_HOST_MIN_AVAIL_MB=2500 \
    OC_HOST_WAIT_TIMEOUT_SEC=0 OC_HOST_SYSTEMD_RUN_BIN=none \
    SSH_ORIGINAL_COMMAND="$target4" "$GATE" 2>&1 >/dev/null)" || rc4_small=$?
  floor4=6144
  if [[ "$target4" == "npx tsc -b" ]]; then floor4=2500; fi
  assert_eq "small host heap: $target4 refused under low memory" "75" "$rc4_small"
  assert_contains "small host heap: $target4 threshold" "threshold: $floor4 MiB" "$err4_small"
done

SLOTS_4B="${TMP_ROOT}/slots-4b"
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_4B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=5 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sleep 5" \
  "$GATE" &
pid_4b_holder=$!
for _ in $(seq 1 40); do
  [[ -f "${SLOTS_4B}/heavy-1.meta" ]] && break
  sleep 0.05
done

rc4_bypass_slot=0
err4_bypass_slot="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_4B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_HEAVY_SLOTS=16 OC_HOST_GATE_SLOTS_DIR=${TMP_ROOT}/evil-slots npx tsc -b" \
  "$GATE" 2>&1 >/dev/null)" || rc4_bypass_slot=$?

kill -TERM "$pid_4b_holder" 2>/dev/null || true
wait "$pid_4b_holder" 2>/dev/null || true

assert_eq "inline HEAVY_SLOTS=16 / SLOTS_DIR cannot bypass host slot cap (rc=75)" "75" "$rc4_bypass_slot"
assert_contains "slot bypass attempt still reports slot_busy" "slot_busy" "$err4_bypass_slot"

# ─── 5. NODE_OPTIONS Default Injection vs Existing Override ───────────────────
printf '\n=== 5. NODE_OPTIONS Injection ===\n'

SLOTS_5="${TMP_ROOT}/slots-5"

node_opt_default="$(env -u OC_HOST_GATE_ACTIVE -u NODE_OPTIONS \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_5" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB=3072 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=heavy printf "%s" "$NODE_OPTIONS"' \
  "$GATE")"
assert_eq "NODE_OPTIONS injects default --max-old-space-size=3072" "--max-old-space-size=3072" "$node_opt_default"

node_opt_append="$(env -u OC_HOST_GATE_ACTIVE \
  NODE_OPTIONS="--enable-source-maps" \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_5" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB=3072 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=heavy printf "%s" "$NODE_OPTIONS"' \
  "$GATE")"
assert_eq "NODE_OPTIONS appends to existing flags" "--enable-source-maps --max-old-space-size=3072" "$node_opt_append"

node_opt_env_keep="$(env -u OC_HOST_GATE_ACTIVE \
  NODE_OPTIONS="--max-old-space-size=4096" \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_5" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB=3072 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=heavy printf "%s" "$NODE_OPTIONS"' \
  "$GATE")"
assert_eq "NODE_OPTIONS preserves existing env --max-old-space-size=4096" "--max-old-space-size=4096" "$node_opt_env_keep"

node_opt_cmd_keep="$(env -u OC_HOST_GATE_ACTIVE -u NODE_OPTIONS \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_5" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_DEFAULT_NODE_MAX_OLD_SPACE_MB=3072 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=heavy printf "%s" "${NODE_OPTIONS:-unset}" # --max-old-space-size=4096' \
  "$GATE")"
assert_eq "NODE_OPTIONS not injected when command specifies --max-old-space-size" "unset" "$node_opt_cmd_keep"

# ─── 6. Nested Re-entrancy Guard (OC_HOST_GATE_ACTIVE=1) ──────────────────────
printf '\n=== 6. Nested Re-entrancy Guard ===\n'

SLOTS_6="${TMP_ROOT}/slots-6"

rc6=0
out6="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_6" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=heavy echo nested-ok' \"${GATE}\"" \
  "$GATE")" || rc6=$?

assert_eq "nested heavy invocation exits 0 without deadlock" "0" "$rc6"
assert_eq "nested heavy invocation returns expected output" "nested-ok" "$out6"

# ─── 7. SIGTERM, SIGKILL Orphan Quota & OC_HOST_DETACH=1 Quota (Blocker 3) ───
printf '\n=== 7. SIGTERM / SIGKILL / OC_HOST_DETACH=1 Quota Persistence ===\n'

SLOTS_7="${TMP_ROOT}/slots-7"

# 7a: SIGTERM cleanly reaps child + grandchild via setsid PGID and frees slot
GRANDCHILD_PID_FILE="${TMP_ROOT}/sigterm-grandchild.pid"
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=5 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy bash -c 'sleep 30 & echo \$! > \"${GRANDCHILD_PID_FILE}\"; wait'" \
  "$GATE" &
pid_term=$!

for _ in $(seq 1 40); do
  [[ -f "${SLOTS_7}/heavy-1.meta" && -s "$GRANDCHILD_PID_FILE" ]] && break
  sleep 0.05
done

gc_pid="$(cat "$GRANDCHILD_PID_FILE")"
kill -TERM "$pid_term" 2>/dev/null || true
wait "$pid_term" 2>/dev/null || true

sleep 0.1
if ! kill -0 "$gc_pid" 2>/dev/null; then
  pass "fallback SIGTERM cleanly reaps grandchild process (pid=${gc_pid})"
else
  kill -KILL "$gc_pid" 2>/dev/null || true
  fail "fallback SIGTERM left orphan grandchild alive (pid=${gc_pid})"
fi

rc7a=0
out7a="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo after-sigterm" \
  "$GATE")" || rc7a=$?

assert_eq "slot immediately available after SIGTERM (rc=0)" "0" "$rc7a"
assert_eq "output after SIGTERM" "after-sigterm" "$out7a"

# 7b: SIGKILL while child is STILL alive -> slot MUST stay accounted (rc=75 slot_busy)
# until surviving child actually exits; then next request immediately succeeds (rc=0)!
SLOTS_7B="${TMP_ROOT}/slots-7b"
ORPHAN_PID_FILE="${TMP_ROOT}/sigkill-orphan.pid"
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=5 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_WATCHDOG_INTERVAL_SEC=60 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_CALLER_SESSION="orphan-sess" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'echo \$\$ > \"${ORPHAN_PID_FILE}\"; exec sleep 30'" \
  "$GATE" &
pid_kill=$!

for _ in $(seq 1 40); do
  [[ -f "${SLOTS_7B}/heavy-1.meta" && -s "$ORPHAN_PID_FILE" ]] && grep -q 'child_pid=[0-9]' "${SLOTS_7B}/heavy-1.meta" && break
  sleep 0.05
done

orphan_pid="$(cat "$ORPHAN_PID_FILE")"
kill -KILL "$pid_kill" 2>/dev/null || true
wait "$pid_kill" 2>/dev/null || true

# While orphan child is still alive, a 2nd heavy task MUST be rejected with rc=75 slot_busy
rc7b_blocked=0
err7b_blocked="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo blocked-by-orphan" \
  "$GATE" 2>&1 >/dev/null)" || rc7b_blocked=$?

assert_eq "surviving child after gate SIGKILL still holds quota (rc=75)" "75" "$rc7b_blocked"
assert_contains "orphan block reports slot_busy" "slot_busy" "$err7b_blocked"
assert_contains "orphan block lists orphaned holder session" "orphan-sess" "$err7b_blocked"
assert_contains "orphan block reports state=orphaned" "state=orphaned" "$err7b_blocked"

# Now terminate the surviving orphan child -> next heavy task MUST succeed immediately!
kill -KILL "$orphan_pid" 2>/dev/null || true
for _ in $(seq 1 20); do
  kill -0 "$orphan_pid" 2>/dev/null || break
  sleep 0.05
done

rc7b_ok=0
out7b_ok="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo after-orphan-exit" \
  "$GATE")" || rc7b_ok=$?

assert_eq "slot immediately reclaimed once orphaned child exits (rc=0)" "0" "$rc7b_ok"
assert_eq "output after orphan exit" "after-orphan-exit" "$out7b_ok"

# 7c: Watchdog takes over and reaps child when gate is SIGKILLed (fast watchdog interval)
SLOTS_7C="${TMP_ROOT}/slots-7c"
WD_CHILD_PID_FILE="${TMP_ROOT}/wd-sigkill-child.pid"
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7C" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=5 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_WATCHDOG_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'echo \$\$ > \"${WD_CHILD_PID_FILE}\"; exec sleep 30'" \
  "$GATE" &
pid_wd_kill=$!

for _ in $(seq 1 40); do
  [[ -f "${SLOTS_7C}/heavy-1.meta" && -s "$WD_CHILD_PID_FILE" ]] && grep -q 'child_pid=[0-9]' "${SLOTS_7C}/heavy-1.meta" && break
  sleep 0.05
done

wd_child_pid="$(cat "$WD_CHILD_PID_FILE")"
kill -KILL "$pid_wd_kill" 2>/dev/null || true
wait "$pid_wd_kill" 2>/dev/null || true

wd_reaped=0
for _ in $(seq 1 30); do
  if ! kill -0 "$wd_child_pid" 2>/dev/null; then
    wd_reaped=1
    break
  fi
  sleep 0.1
done
if (( ! wd_reaped )); then
  kill -KILL "$wd_child_pid" 2>/dev/null || true
fi
assert_eq "watchdog takes over after gate SIGKILL and reaps orphan child" "1" "$wd_reaped"

# 7d: OC_HOST_DETACH=1 heavy task stays accounted in quota after gate SIGTERM until child exits
SLOTS_7D="${TMP_ROOT}/slots-7d"
DETACH_PID_FILE="${TMP_ROOT}/detach-child.pid"
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7D" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=5 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_CALLER_SESSION="detach-sess" \
  SSH_ORIGINAL_COMMAND="OC_HOST_DETACH=1 OC_HOST_CLASS=heavy sh -c 'echo \$\$ > \"${DETACH_PID_FILE}\"; exec sleep 30'" \
  "$GATE" &
pid_detach_gate=$!

for _ in $(seq 1 40); do
  [[ -f "${SLOTS_7D}/heavy-1.meta" && -s "$DETACH_PID_FILE" ]] && grep -q 'child_pid=[0-9]' "${SLOTS_7D}/heavy-1.meta" && break
  sleep 0.05
done

detach_child_pid="$(cat "$DETACH_PID_FILE")"
kill -TERM "$pid_detach_gate" 2>/dev/null || true
wait "$pid_detach_gate" 2>/dev/null || true

# Detached child must still be alive AND still blocking slot 1
if kill -0 "$detach_child_pid" 2>/dev/null; then
  pass "OC_HOST_DETACH=1 child survives gate SIGTERM"
else
  fail "OC_HOST_DETACH=1 child was unexpectedly killed by gate SIGTERM"
fi

rc7d_blocked=0
err7d_blocked="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7D" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo blocked-by-detach" \
  "$GATE" 2>&1 >/dev/null)" || rc7d_blocked=$?

assert_eq "OC_HOST_DETACH=1 surviving child still holds heavy quota (rc=75)" "75" "$rc7d_blocked"
assert_contains "detach block reports slot_busy" "slot_busy" "$err7d_blocked"
assert_contains "detach block reports state=detached" "state=detached" "$err7d_blocked"
assert_contains "detach block lists detached session" "detach-sess" "$err7d_blocked"

# Stop detached child -> next heavy task immediately succeeds
kill -KILL "$detach_child_pid" 2>/dev/null || true
for _ in $(seq 1 20); do
  kill -0 "$detach_child_pid" 2>/dev/null || break
  sleep 0.05
done

rc7d_ok=0
out7d_ok="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_7D" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo after-detach-exit" \
  "$GATE")" || rc7d_ok=$?

assert_eq "slot reclaimed immediately after detached child exits (rc=0)" "0" "$rc7d_ok"
assert_eq "output after detached child exit" "after-detach-exit" "$out7d_ok"

# ─── 8. Mock systemd-run Argument & OOM Verification ──────────────────────────
printf '\n=== 8. Mock systemd-run Verification ===\n'

SLOTS_8="${TMP_ROOT}/slots-8"
SR_LOG="${TMP_ROOT}/systemd-run.args"
MOCK_SR="${TMP_ROOT}/mock-systemd-run"
cat > "$MOCK_SR" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${SR_LOG}"
while [[ \$# -gt 0 ]]; do
  if [[ "\$1" == "--" ]]; then
    shift
    break
  fi
  shift
done
exec "\$@"
EOF
chmod +x "$MOCK_SR"

OOM_ADJ_MOCK_SR="${TMP_ROOT}/oom_score_adj.sr"
rc8=0
out8="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_8" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="oc-host-cmd.slice" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR" \
  OC_HOST_OOM_SCORE_ADJ_FILE="$OOM_ADJ_MOCK_SR" \
  OC_CALLER_SESSION="sr-sess" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy OC_HOST_SYSTEMD_RUN_BIN=none echo via-systemd-run" \
  "$GATE")" || rc8=$?

sr_args="$(cat "$SR_LOG")"
oom_sr_val="$(cat "$OOM_ADJ_MOCK_SR")"
assert_eq "mock systemd-run execution succeeded" "0" "$rc8"
assert_eq "mock systemd-run stdout intact" "via-systemd-run" "$out8"
assert_contains "systemd-run passed --quiet" "--quiet" "$sr_args"
assert_contains "systemd-run passed --scope" "--scope" "$sr_args"
assert_contains "systemd-run passed --expand-environment=no" "--expand-environment=no" "$sr_args"
assert_contains "systemd-run passed --slice=oc-host-cmd.slice" "--slice=oc-host-cmd.slice" "$sr_args"
assert_contains "systemd-run passed --property=OOMPolicy=kill" "--property=OOMPolicy=kill" "$sr_args"
assert_contains "systemd-run passed --property=CollectMode=inactive-or-failed" "--property=CollectMode=inactive-or-failed" "$sr_args"
assert_not_contains "systemd-run MUST NOT pass --property=OOMScoreAdjust=" "--property=OOMScoreAdjust=" "$sr_args"
assert_contains "systemd-run passed --unit=oc-host-cmd-heavy-" "--unit=oc-host-cmd-heavy-" "$sr_args"
assert_contains "systemd-run passed --description with caller session" "sr-sess" "$sr_args"
assert_eq "systemd-run branch writes oom_score_adj=500 before exec" "500" "$oom_sr_val"

OOM_ADJ_MOCK_FB="${TMP_ROOT}/oom_score_adj.fb"
rc8_fb=0
out8_fb="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_8" \
  OC_HOST_HEAVY_SLOTS=2 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_HOST_OOM_SCORE_ADJ_FILE="$OOM_ADJ_MOCK_FB" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo via-fallback" \
  "$GATE")" || rc8_fb=$?
oom_fb_val="$(cat "$OOM_ADJ_MOCK_FB")"
assert_eq "fallback branch execution succeeded" "0" "$rc8_fb"
assert_eq "fallback branch stdout intact" "via-fallback" "$out8_fb"
assert_eq "fallback branch writes oom_score_adj=500 before exec" "500" "$oom_fb_val"

# ─── 9. authorized_keys Idempotent Upgrade Test ───────────────────────────────
printf '\n=== 9. selfhost-setup-host-access.sh --gate-only & authorized_keys ===\n'

T9="${TMP_ROOT}/t9"
mkdir -p "${T9}/ssh" "${T9}/bin" "${T9}/local/bin"

CONTAINER_KEY="${T9}/ssh/oc-v5-selfhost-container"
CONTAINER_PUB_LINE="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIContainer+Test/Key+Blob000000000000000000001= oc-v5-selfhost admin container -> host"
printf '%s\n' "$CONTAINER_PUB_LINE" > "${CONTAINER_KEY}.pub"

HUMAN_1="# Human ops keys - do not modify"
HUMAN_2="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHuman+Key/One11111111111111111111111111111111 alice@ops"
HUMAN_3="ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQCHuman+Rsa/KeyTwo2222222222222222222222222222222 bob@laptop"
HUMAN_4='no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHumanKeyThree333333333333333333333333333333333 carol@ci'
HUMAN_5='command="/usr/local/bin/other-tool" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHumanKeyFour4444444444444444444444444444444444 dave@bastion'

AUTH_FILE="${T9}/ssh/authorized_keys"
cat > "$AUTH_FILE" <<EOF
${HUMAN_1}
${HUMAN_2}
${HUMAN_3}
${CONTAINER_PUB_LINE}
${HUMAN_4}

${HUMAN_5}
EOF
chmod 600 "$AUTH_FILE"
cp "$AUTH_FILE" "${T9}/auth.orig"

GATE_DST="${T9}/bin/oc-host-cmd-gate"
WRAPPER_DST="${T9}/local/bin/host"

# Binary refresh: refuse stale ownership, preserve unrelated configuration.
refresh_fixture() {
  OC_SETUP_GATE_SRC="$GATE" OC_SETUP_GATE_DST="$T9/bin/refresh" \
    OC_SETUP_KEY="$T9/absent" OC_SETUP_AUTH="$T9/never-create" \
    OC_SETUP_WRAPPER_DST="$T9/never-install" bash "$SETUP" --refresh-gate "$@"
}
printf '#!/bin/sh\nexit 1\n' > "$T9/bin/refresh"
chmod 0755 "$T9/bin/refresh"
prev_hash="$(sha256sum "$T9/bin/refresh" | cut -d' ' -f1)"
refresh_fixture "$prev_hash" --dry-run >/dev/null
assert_eq "refresh dry-run preserves file" "$prev_hash" "$(sha256sum "$T9/bin/refresh" | cut -d' ' -f1)"
refresh_fixture "$prev_hash" --apply >/dev/null
cmp "$GATE" "$T9/bin/refresh"
rc=0
refresh_fixture "$prev_hash" --apply >/dev/null || rc=$?
assert_eq "refresh rejects stale hash" 75 "$rc"
[[ ! -e "$T9/never-create" && ! -e "$T9/never-install" ]]
cmp "$AUTH_FILE" "$T9/auth.orig"

# Wrapper refresh is client-only; stale digests and combined modes cannot
# fall through to the broader SSH setup path.
client="$T9/bin/client"
printf '#!/bin/sh\nexit 1\n' >"$client"
chmod 0755 "$client"
client_hash="$(sha256sum "$client" | cut -d' ' -f1)"
client_refresh() {
  OC_SETUP_GATE_DST="$T9/never-gate" OC_SETUP_AUTH="$T9/never-auth" OC_SETUP_WRAPPER_DST="$client" \
    bash "$SETUP" --refresh-wrapper "$client_hash" "$@"
}
client_refresh --dry-run >/dev/null
assert_eq 'wrapper preview leaves existing client alone' "$client_hash" "$(sha256sum "$client" | cut -d' ' -f1)"
client_refresh --apply >/dev/null
rc=0; client_refresh --apply || rc=$?
assert_eq 'wrapper stale hash rejected' 75 "$rc"
rc=0; client_refresh --gate-only --apply || rc=$?
assert_eq 'wrapper refresh cannot change keys' 2 "$rc"
[[ ! -e "$T9/never-auth" && ! -e "$T9/never-gate" ]]
piped_client_hash="$(sha256sum "$client" | cut -d' ' -f1)"
piped_rc=0
piped_out="$(cat "$SETUP" | OC_SETUP_GATE_DST="$T9/never-gate" OC_SETUP_AUTH="$T9/never-auth" OC_SETUP_WRAPPER_DST="$client" \
  bash -s -- --refresh-wrapper "$piped_client_hash" --dry-run 2>&1)" || piped_rc=$?
assert_eq 'piped selfhost-setup-host-access.sh --refresh-wrapper exits 0 under set -u' 0 "$piped_rc"
assert_not_contains 'piped selfhost-setup-host-access.sh emits no BASH_SOURCE unbound error' 'unbound variable' "$piped_out"

# 9a: Dry-run must not touch files
OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_FILE" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
OC_SETUP_WRAPPER_DST="$WRAPPER_DST" \
  bash "$SETUP" --gate-only --dry-run >/dev/null

if cmp -s "${T9}/auth.orig" "$AUTH_FILE" && [[ ! -e "$GATE_DST" ]]; then
  pass "dry-run leaves authorized_keys and gate dst untouched"
else
  fail "dry-run unexpectedly modified files"
fi

# 9b: First --apply upgrades exact container key line & installs gate + wrapper
OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_FILE" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
OC_SETUP_WRAPPER_DST="$WRAPPER_DST" \
  bash "$SETUP" --gate-only --apply >/dev/null

if [[ -x "$GATE_DST" ]] && cmp -s "$GATE" "$GATE_DST"; then
  pass "gate installed atomically with +x and exact content"
else
  fail "gate installation mismatch"
fi

if [[ -x "$WRAPPER_DST" ]] && grep -q 'OC_HOST_CLASS' "$WRAPPER_DST" && grep -q 'setsid -w' "$WRAPPER_DST"; then
  pass "host wrapper synced with setsid -w and OC_HOST_CLASS passthrough"
else
  fail "host wrapper missing expected content"
fi

auth_mode="$(stat -c '%a' "$AUTH_FILE")"
assert_eq "authorized_keys preserves chmod 600" "600" "$auth_mode"

bak_count="$(find "${T9}/ssh" -maxdepth 1 -name 'authorized_keys.bak.*' | wc -l)"
assert_eq "backup file created on authorized_keys rewrite" "1" "$bak_count"

EXPECTED_AUTH="${T9}/auth.expected"
cat > "$EXPECTED_AUTH" <<EOF
${HUMAN_1}
${HUMAN_2}
${HUMAN_3}
command="/usr/local/bin/oc-host-cmd-gate" ${CONTAINER_PUB_LINE}
${HUMAN_4}

${HUMAN_5}
EOF

if cmp -s "$EXPECTED_AUTH" "$AUTH_FILE"; then
  pass "authorized_keys matches expected byte-for-byte (4 human keys untouched)"
else
  fail "authorized_keys diff from expected:"
  diff -u "$EXPECTED_AUTH" "$AUTH_FILE" >&2 || true
fi

# 9c: Second --apply is strictly idempotent (no duplicate prefix, no extra backup)
cp "$AUTH_FILE" "${T9}/auth.after1"
OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_FILE" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
OC_SETUP_WRAPPER_DST="$WRAPPER_DST" \
  bash "$SETUP" --gate-only --apply >/dev/null

if cmp -s "${T9}/auth.after1" "$AUTH_FILE"; then
  pass "second --apply is strictly idempotent (no duplicate command= prefix)"
else
  fail "second --apply mutated authorized_keys"
fi

bak_count_2="$(find "${T9}/ssh" -maxdepth 1 -name 'authorized_keys.bak.*' | wc -l)"
assert_eq "second --apply does not create extra backup" "1" "$bak_count_2"

# 9d: Non-leading existing command="..." is replaced in-place with zero duplication
AUTH_NONLEAD="${T9}/ssh/authorized_keys_nonlead"
cat > "$AUTH_NONLEAD" <<EOF
${HUMAN_2}
no-pty,command="/old/cmd",no-X11-forwarding ${CONTAINER_PUB_LINE}
${HUMAN_5}
EOF
chmod 600 "$AUTH_NONLEAD"

OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_NONLEAD" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
  bash "$SETUP" --gate-only --apply >/dev/null

EXPECTED_NONLEAD="${T9}/auth.nonlead.expected"
cat > "$EXPECTED_NONLEAD" <<EOF
${HUMAN_2}
no-pty,command="/usr/local/bin/oc-host-cmd-gate",no-X11-forwarding ${CONTAINER_PUB_LINE}
${HUMAN_5}
EOF

if cmp -s "$EXPECTED_NONLEAD" "$AUTH_NONLEAD"; then
  pass "non-leading command=\"/old/cmd\" replaced in-place without duplicate command="
else
  fail "non-leading command= replacement diff:"
  diff -u "$EXPECTED_NONLEAD" "$AUTH_NONLEAD" >&2 || true
fi

# Re-running on already-replaced non-leading command= must be strictly idempotent
cp "$AUTH_NONLEAD" "${T9}/auth.nonlead.after1"
OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_NONLEAD" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
  bash "$SETUP" --gate-only --apply >/dev/null
if cmp -s "${T9}/auth.nonlead.after1" "$AUTH_NONLEAD"; then
  pass "non-leading command= second --apply is strictly idempotent"
else
  fail "non-leading command= second --apply mutated file"
fi

# 9e: Missing container key is appended with command= prefix while keeping existing keys intact
AUTH_FILE_APPEND="${T9}/ssh/authorized_keys_append"
cat > "$AUTH_FILE_APPEND" <<EOF
${HUMAN_2}
${HUMAN_5}
EOF
chmod 600 "$AUTH_FILE_APPEND"

OC_SETUP_KEY="$CONTAINER_KEY" \
OC_SETUP_AUTH="$AUTH_FILE_APPEND" \
OC_SETUP_GATE_SRC="$GATE" \
OC_SETUP_GATE_DST="$GATE_DST" \
  bash "$SETUP" --gate-only --apply >/dev/null

EXPECTED_APPEND="${T9}/auth.append.expected"
cat > "$EXPECTED_APPEND" <<EOF
${HUMAN_2}
${HUMAN_5}
command="/usr/local/bin/oc-host-cmd-gate" ${CONTAINER_PUB_LINE}
EOF

if cmp -s "$EXPECTED_APPEND" "$AUTH_FILE_APPEND"; then
  pass "missing container key appended with command= prefix preserving existing keys"
else
  fail "append mode diff from expected"
  diff -u "$EXPECTED_APPEND" "$AUTH_FILE_APPEND" >&2 || true
fi

# 9g: --gate-only when KEY.pub was cleaned up after key rotation:
#     succeeds and syncs gate+wrapper when authorized_keys already binds GATE_CMD
#     (including quoted commas before command=), and fails closed otherwise.
AUTH_ROTATED="${T9}/ssh/authorized_keys_rotated"
cat > "$AUTH_ROTATED" <<EOF
${HUMAN_1}
${HUMAN_2}
from="172.16.0.0/12,127.0.0.1",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,command="/usr/local/bin/oc-host-cmd-gate" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotatedContainerKey111111111111111111111111 oc-v5-selfhost admin container -> host (20261229T030037Z)
${HUMAN_5}
EOF
chmod 600 "$AUTH_ROTATED"
cp "$AUTH_ROTATED" "${T9}/auth.rotated.orig"

GATE_DST_ROT="${T9}/bin/oc-host-cmd-gate-rot"
WRAPPER_DST_ROT="${T9}/local/bin/host-rot"

rot_dry_rc=0
rot_dry_out="$(OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="$AUTH_ROTATED" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  OC_SETUP_WRAPPER_DST="$WRAPPER_DST_ROT" \
  bash "$SETUP" --gate-only --dry-run 2>&1)" || rot_dry_rc=$?
assert_eq "9g: --gate-only --dry-run with rotated bound key exits 0" "0" "$rot_dry_rc"
assert_contains "9g: --gate-only --dry-run skips missing KEY.pub when bound" "跳过缺失的" "$rot_dry_out"
if cmp -s "${T9}/auth.rotated.orig" "$AUTH_ROTATED" && [[ ! -e "$GATE_DST_ROT" && ! -e "$WRAPPER_DST_ROT" ]]; then
  pass "9g: --gate-only --dry-run with rotated key touches nothing"
else
  fail "9g: --gate-only --dry-run unexpectedly modified files"
fi

rot_apply_rc=0
rot_apply_out="$(OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="$AUTH_ROTATED" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  OC_SETUP_WRAPPER_DST="$WRAPPER_DST_ROT" \
  bash "$SETUP" --gate-only --apply 2>&1)" || rot_apply_rc=$?
assert_eq "9g: --gate-only --apply with rotated bound key exits 0" "0" "$rot_apply_rc"
if cmp -s "${T9}/auth.rotated.orig" "$AUTH_ROTATED" && cmp -s "$GATE" "$GATE_DST_ROT" && [[ -x "$WRAPPER_DST_ROT" ]]; then
  pass "9g: --gate-only --apply refreshes gate+wrapper while preserving rotated authorized_keys"
else
  fail "9g: --gate-only --apply rotated key mismatch"
fi

# Negative 1: Missing KEY.pub with only other-tool command=, commented gate line, or comment-spoofed command= must fail closed
AUTH_NO_BIND="${T9}/ssh/authorized_keys_nobind"
cat > "$AUTH_NO_BIND" <<EOF
${HUMAN_2}
${HUMAN_5}
# command="/usr/local/bin/oc-host-cmd-gate" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICommentedOut111111111111111111111111111111111 commented
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISpoofedComment11111111111111111111111111111 command="/usr/local/bin/oc-host-cmd-gate"
command="/usr/local/bin/oc-host-cmd-gate-evil" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIWrongCmd111111111111111111111111111111111111 evil
EOF
chmod 600 "$AUTH_NO_BIND"

nobind_rc=0
nobind_out="$(OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="$AUTH_NO_BIND" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  bash "$SETUP" --gate-only --apply 2>&1)" || nobind_rc=$?
assert_eq "9g: missing KEY.pub without valid gate binding fails closed (apply)" "1" "$nobind_rc"
assert_contains "9g: failure hints --refresh-gate" "--refresh-gate" "$nobind_out"

nobind_dry_rc=0
OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="$AUTH_NO_BIND" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  bash "$SETUP" --gate-only --dry-run >/dev/null 2>&1 || nobind_dry_rc=$?
assert_eq "9g: missing KEY.pub without valid gate binding fails closed (dry-run)" "1" "$nobind_dry_rc"

# Negative 2: Bound gate entry + an unbound container key carrying KEY_TAG must fail closed
AUTH_MIXED="${T9}/ssh/authorized_keys_mixed"
cat > "$AUTH_MIXED" <<EOF
from="172.16.0.0/12",command="/usr/local/bin/oc-host-cmd-gate" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotatedContainerKey111111111111111111111111 oc-v5-selfhost admin container -> host (new)
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOldUnboundContainerKey111111111111111111111 oc-v5-selfhost admin container -> host (old)
EOF
chmod 600 "$AUTH_MIXED"

mixed_rc=0
mixed_out="$(OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="$AUTH_MIXED" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  bash "$SETUP" --gate-only --apply 2>&1)" || mixed_rc=$?
assert_eq "9g: missing KEY.pub with an unbound container key fails closed" "1" "$mixed_rc"
assert_contains "9g: mixed failure explains unbound container key" "未绑定" "$mixed_out"

# Negative 3: Missing KEY.pub and missing authorized_keys file fails closed
absent_auth_rc=0
OC_SETUP_KEY="${T9}/ssh/missing-rotated-key" \
  OC_SETUP_AUTH="${T9}/ssh/does-not-exist-auth" \
  OC_SETUP_GATE_SRC="$GATE" \
  OC_SETUP_GATE_DST="$GATE_DST_ROT" \
  bash "$SETUP" --gate-only --apply >/dev/null 2>&1 || absent_auth_rc=$?
assert_eq "9g: missing KEY.pub and missing authorized_keys fails closed" "1" "$absent_auth_rc"

# 9f: R2 #5 — Real rendered host wrapper redacts secrets in syslog & routes end-to-end through gate
sh -n "$WRAPPER_DST" && pass "rendered host wrapper passes POSIX sh -n" || fail "rendered host wrapper failed sh -n"

MOCK_SSH_CAPTURE="${T9}/captured-remote-wrap.txt"
MOCK_SSH_BIN="${T9}/mock-ssh"
cat > "$MOCK_SSH_BIN" <<EOF
#!/usr/bin/env bash
# Capture the last argument (REMOTE_WRAP) passed by host wrapper to ssh
printf '%s' "\${!#}" > "${MOCK_SSH_CAPTURE}"
EOF
chmod +x "$MOCK_SSH_BIN"

OC_HOST_SSH_BIN="$MOCK_SSH_BIN" \
OC_SESSION_ID="wrap-r2-sess" \
  "$WRAPPER_DST" 'SECRET_TOKEN=supersecret_999 npx tsc -b --token=secret_abc'

captured_wrap="$(cat "$MOCK_SSH_CAPTURE")"
logger_segment="${captured_wrap%%_OC_B64_CMD=*}"

assert_contains "real host wrapper logs sanitized cmd_head=npx" "cmd_head=npx" "$logger_segment"
assert_contains "real host wrapper logs bytes= count" "bytes=" "$logger_segment"
assert_not_contains "real host wrapper logger MUST NOT leak SECRET_TOKEN value" "supersecret_999" "$logger_segment"
assert_not_contains "real host wrapper logger MUST NOT leak --token flag value" "secret_abc" "$logger_segment"

# Verify gate classifies the real rendered wrapper payload as HEAVY and executes end-to-end
real_wrap_class="$(env -u OC_HOST_CLASS -u OC_HOST_GATE_ACTIVE "$GATE" --classify "$captured_wrap")"
assert_eq "real rendered host wrapper (npx tsc -b) classified as heavy by gate" "heavy" "$real_wrap_class"

FAKE_NPX_T9="${T9}/fake-npx-bin"
mkdir -p "$FAKE_NPX_T9"
cat > "${FAKE_NPX_T9}/npx" <<'EOF'
#!/usr/bin/env bash
printf 'E2E_NPX:%s:%s' "${SECRET_TOKEN:-unset}" "$*"
EOF
chmod +x "${FAKE_NPX_T9}/npx"

SLOTS_T9="${T9}/slots-t9"
e2e_wrap_out="$(env -u OC_HOST_GATE_ACTIVE \
  PATH="${FAKE_NPX_T9}:$PATH" \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_T9" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="$captured_wrap" \
  "$GATE")"
assert_eq "real rendered host wrapper executes end-to-end through gate with env & args intact" \
  "E2E_NPX:supersecret_999:tsc -b --token=secret_abc" "$e2e_wrap_out"

# Exercise the actual rendered wrapper and gate end to end, replacing
# only ssh transport + business executables. Never touch a real ledger.
cmp "$client" "$WRAPPER_DST"
(
  export OC_HOST_SSH_BIN="$T9/mock-ssh-stage" TEST_GATE="$GATE" TEST_STAGE="$T9/phases"
  mkdir -p "$TEST_STAGE"
  export OC_HOST_GATE_SLOTS_DIR="$TEST_STAGE/slots" OC_HOST_SYSTEMD_RUN_BIN=none
  export OC_HOST_MEMINFO_FILE="$MEMINFO_OK" OC_HOST_POLL_INTERVAL_SEC=0.06 OC_HOST_WAIT_TIMEOUT_SEC=12
  export PATH="$FAKE_NPX_T9:$PATH"
  unset OC_HOST_GATE_ACTIVE OC_HOST_DETACH OC_HOST_CLASS
  cat >"$OC_HOST_SSH_BIN" <<'EOF'
#!/usr/bin/env bash
echo call >>"$TEST_STAGE/transport"
[[ "${CAPTURE_ONLY:-}" == 1 ]] && exit 0
export SSH_ORIGINAL_COMMAND="${!#}"
exec "$TEST_GATE"
EOF
  cat >"$FAKE_NPX_T9/npm" <<'EOF'
#!/usr/bin/env bash
set -eu
[[ "$PWD" == "$TEST_STAGE" ]]
echo "$*" >>"$TEST_STAGE/log"
case "$*" in
  'run check:governance:fast')
    sqlite3 "$OC_HOST_LEASE_DB_PATH" "INSERT INTO train VALUES('deploy:selfhost','building');" ;;
  'run test:failure') exit 39 ;;
esac
EOF
  chmod +x "$OC_HOST_SSH_BIN" "$FAKE_NPX_T9/npm"
  command_chain="cd $TEST_STAGE && npm run check:governance:fast && npm run build"
  "$client" "$command_chain" </dev/null >"$T9/stage.out" 2>"$T9/stage.err" &
  phase_pid=$!
  for i in {1..200}; do
    if compgen -G "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.*" >/dev/null; then break; fi
    sleep .04
  done
  compgen -G "$OC_HOST_GATE_SLOTS_DIR/heavy.wait.*" >/dev/null
  [[ "$(cat "$TEST_STAGE/log")" == 'run check:governance:fast' ]]
  [[ "$(wc -l <"$TEST_STAGE/transport")" == 2 ]]
  for f in "$OC_HOST_GATE_SLOTS_DIR"/*.lock; do flock -w 1 "$f" true; done
  ! compgen -G "$OC_HOST_GATE_SLOTS_DIR/*.meta" >/dev/null
  flock -w 1 "$OC_HOST_DEPLOY_LOCK_PATH" true
  sqlite3 "$OC_HOST_LEASE_DB_PATH" "DELETE FROM train WHERE resource='deploy:selfhost';"
  wait "$phase_pid"
  [[ "$(cat "$TEST_STAGE/log")" == $'run check:governance:fast\nrun build' ]]
  rc=0
  "$client" --stages "cd $TEST_STAGE && npm run test:failure" "cd $TEST_STAGE && npm run build" || rc=$?
  [[ "$rc" == 39 && "$(wc -l <"$TEST_STAGE/log")" == 3 ]]
  rc=0; OC_HOST_DETACH=1 "$client" --stages true true || rc=$?
  [[ "$rc" == 2 ]]
  export CAPTURE_ONLY=1
  : >"$TEST_STAGE/transport"
  for opaque in 'npm run check:foo && echo done' 'npm run check:a && npm run build >out' \
    'npm run check:a && npm run test:x "$x"' 'npm run check:a && npm run test:x; false' \
    'npm run check:a && npm run test:x & true' 'cd /tmp && npm run test:x'; do
    "$client" "$opaque" </dev/null
  done
  printf 'stdin' | "$client" "$command_chain"
  OC_HOST_DETACH=1 "$client" "$command_chain" </dev/null
  [[ "$(wc -l <"$TEST_STAGE/transport")" == 8 ]]
)
pass 'OCV5-1270: stage boundary releases slots, waits behind train, keeps order, failure, stdin and opaque commands'

# 9g: OCV5-853 — host wrapper passes `ssh -n` when stdin is not a pipe/FIFO/regular file
# (preventing PTY/devnull/closed-fd callers from hanging remote `rg`/`cat`), while
# preserving pipe, file, heredoc, OC_HOST_STDIN=1, and 0-arg interactive SSH stdin.
MOCK_SSH_STDIN_BIN="${T9}/mock-ssh-stdin"
MOCK_SSH_STDIN_ARGS="${T9}/mock-ssh-stdin.args"
MOCK_SSH_STDIN_BODY="${T9}/mock-ssh-stdin.body"
cat > "$MOCK_SSH_STDIN_BIN" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${MOCK_SSH_STDIN_ARGS}"
has_n=0
for arg in "\$@"; do
  if [[ "\$arg" == "-n" ]]; then
    has_n=1
    break
  fi
done
if (( has_n )); then
  : > "${MOCK_SSH_STDIN_BODY}"
else
  cat > "${MOCK_SSH_STDIN_BODY}"
fi
EOF
chmod +x "$MOCK_SSH_STDIN_BIN"

OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'rg pattern_no_path' </dev/null
assert_contains "OCV5-853: /dev/null stdin passes ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"

OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'rg pattern_no_path' <&- 2>/dev/null || true
assert_contains "OCV5-853: closed stdin passes ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"

if command -v python3 >/dev/null 2>&1; then
  OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" python3 - "$WRAPPER_DST" <<'PYEOF'
import os, pty, subprocess, sys
master, slave = pty.openpty()
try:
    proc = subprocess.run(
        [sys.argv[1], "rg pattern_no_path"],
        stdin=slave,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=5,
        check=True,
    )
finally:
    os.close(master)
    os.close(slave)
PYEOF
  assert_contains "OCV5-853: non-interactive PTY stdin passes ssh -n without hanging" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"
fi

printf 'piped-payload-853\n' | OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'python3 -'
assert_not_contains "OCV5-853: pipe stdin omits ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"
assert_eq "OCV5-853: pipe stdin payload preserved" "piped-payload-853" "$(cat "$MOCK_SSH_STDIN_BODY")"

STDIN_FILE_853="${T9}/stdin-853.txt"
printf 'file-payload-853\n' > "$STDIN_FILE_853"
OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'cat > /tmp/x' < "$STDIN_FILE_853"
assert_not_contains "OCV5-853: regular file stdin omits ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"
assert_eq "OCV5-853: regular file stdin payload preserved" "file-payload-853" "$(cat "$MOCK_SSH_STDIN_BODY")"

OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'cat > /tmp/h' <<'HEREDOC_853'
heredoc-line-1
heredoc-line-2
HEREDOC_853
assert_not_contains "OCV5-853: heredoc stdin omits ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"
assert_eq "OCV5-853: heredoc stdin payload preserved" $'heredoc-line-1\nheredoc-line-2' "$(cat "$MOCK_SSH_STDIN_BODY")"

OC_HOST_STDIN=1 OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" 'cat' </dev/null
assert_not_contains "OCV5-853: OC_HOST_STDIN=1 opt-in omits ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"

OC_HOST_SSH_BIN="$MOCK_SSH_STDIN_BIN" "$WRAPPER_DST" </dev/null
assert_not_contains "OCV5-853: 0-arg interactive host omits ssh -n" "-n -i" "$(cat "$MOCK_SSH_STDIN_ARGS")"

# ─── 10. OCV5-971: CLI Flags & Re-entrancy Fork-Bomb Prevention ───────────────
printf '\n=== 10. OCV5-971: CLI Flags & Re-entrancy Fork-Bomb Prevention ===\n'

# 10a. --help inside an active gate session with self-referential SSH_ORIGINAL_COMMAND must NOT recurse
rc10a=0
out10a="$(OC_HOST_GATE_ACTIVE=1 \
  SSH_ORIGINAL_COMMAND="\"$GATE\" --help" \
  "$GATE" --help 2>&1)" || rc10a=$?
assert_eq "OCV5-971: --help under OC_HOST_GATE_ACTIVE=1 exits 0 without recursing" "0" "$rc10a"
assert_contains "OCV5-971: --help prints Usage banner" "Usage: oc-host-cmd-gate" "$out10a"

# 10b. --classify inside an active gate session must still classify rather than exec SSH_ORIGINAL_COMMAND
rc10b=0
out10b="$(OC_HOST_GATE_ACTIVE=1 \
  SSH_ORIGINAL_COMMAND="echo SHOULD_NOT_RUN" \
  "$GATE" --classify "npx tsc -b" 2>&1)" || rc10b=$?
assert_eq "OCV5-971: --classify under OC_HOST_GATE_ACTIVE=1 exits 0" "0" "$rc10b"
assert_eq "OCV5-971: --classify under OC_HOST_GATE_ACTIVE=1 prints heavy" "heavy" "$out10b"

# 10c. Unknown CLI flag inside active gate session fails fast with rc=2 (never execs SSH_ORIGINAL_COMMAND)
rc10c=0
out10c="$(OC_HOST_GATE_ACTIVE=1 \
  SSH_ORIGINAL_COMMAND="echo SHOULD_NOT_RUN" \
  "$GATE" --bogus-flag 2>&1)" || rc10c=$?
assert_eq "OCV5-971: unknown CLI flag exits 2" "2" "$rc10c"
assert_not_contains "OCV5-971: unknown CLI flag never executes SSH_ORIGINAL_COMMAND" "SHOULD_NOT_RUN" "$out10c"

# 10d. Light & heavy paths clear SSH_ORIGINAL_COMMAND before spawning child (and child calling --help succeeds)
SLOTS_T10="${TMP_ROOT}/slots-t10"
out10d_light="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_T10" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="printf 'orig=%s|' \"\${SSH_ORIGINAL_COMMAND:-UNSET}\"; \"$GATE\" --help | head -n 1" \
  "$GATE")"
assert_eq "OCV5-971: light path unsets SSH_ORIGINAL_COMMAND and child --help does not recurse" \
  "orig=UNSET|Usage: oc-host-cmd-gate [--help | --classify <command>]" "$out10d_light"

out10d_heavy="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_T10" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'printf \"orig=%s|\" \"\${SSH_ORIGINAL_COMMAND:-UNSET}\"; \"$GATE\" --help | head -n 1'" \
  "$GATE")"
assert_eq "OCV5-971: heavy path unsets SSH_ORIGINAL_COMMAND and child --help does not recurse" \
  "orig=UNSET|Usage: oc-host-cmd-gate [--help | --classify <command>]" "$out10d_heavy"

# 10e. Re-entrancy branch clears SSH_ORIGINAL_COMMAND before exec'ing nested command
out10e="$(OC_HOST_GATE_ACTIVE=1 \
  SSH_ORIGINAL_COMMAND='printf "reenter_orig=%s" "${SSH_ORIGINAL_COMMAND:-UNSET}"' \
  "$GATE")"
assert_eq "OCV5-971: re-entrancy guard clears SSH_ORIGINAL_COMMAND before exec" \
  "reenter_orig=UNSET" "$out10e"

# ─── 11. OCV5-972: # Comment Handling in _extract_cmd_substs ──────────────────
printf '\n=== 11. OCV5-972: # Comment Handling in _extract_cmd_substs ===\n'

assert_classify_clean() {
  local label="$1"
  local expected="$2"
  local cmd="$3"
  local err_file="${TMP_ROOT}/classify-err.txt"
  local got rc=0
  got="$("$GATE" --classify "$cmd" 2>"$err_file")" || rc=$?
  local err_text
  err_text="$(cat "$err_file")"
  assert_eq "$label (rc)" "0" "$rc"
  assert_eq "$label (class)" "$expected" "$got"
  assert_eq "$label (stderr empty)" "" "$err_text"
}

assert_classify_clean "OCV5-972: leading # comment with \$(...) at i=0 stays light" \
  "light" $'# $(npx tsc -b)\necho ok'
assert_classify_clean "OCV5-972: space-preceded # comment with \$(...) stays light" \
  "light" 'echo ok # $(npx tsc -b)'
assert_classify_clean "OCV5-972: tab-preceded # comment with \$(...) stays light" \
  "light" $'echo ok\t# $(npx tsc -b)'
assert_classify_clean "OCV5-972: newline-preceded # comment with \$(...) stays light" \
  "light" $'echo ok\n# $(npx tsc -b)\necho done'
assert_classify_clean "OCV5-972: semicolon-preceded # comment with \$(...) stays light" \
  "light" 'echo ok;# $(npx tsc -b)'
assert_classify_clean "OCV5-972: non-comment # inside word still extracts \$(...) as heavy" \
  "heavy" 'echo foo#$(npx tsc -b)'

# ─── 12. OCV5-968: Non-detach Orphan Sweep on Normal Child Exit ───────────────
printf '\n=== 12. OCV5-968: Non-detach Orphan Sweep on Normal Child Exit ===\n'

T12="${TMP_ROOT}/t12-orphan-sweep"
mkdir -p "$T12"
FAKE_CG_12="${T12}/cgroup"
SLICE_12="oc-host-cmd.slice"
SC_LOG_12="${T12}/systemctl.log"

# Mock systemd-run that parses --unit=<scope>, creates fake hierarchical dashed-slice cgroup.procs, and runs child
MOCK_SR_12="${T12}/mock-systemd-run"
cat > "$MOCK_SR_12" <<EOF
#!/usr/bin/env bash
unit=""
while [[ \$# -gt 0 ]]; do
  case "\$1" in
    --unit=*) unit="\${1#--unit=}"; shift ;;
    --) shift; break ;;
    *) shift ;;
  esac
done
cg_dir="${FAKE_CG_12}/oc.slice/oc-host.slice/${SLICE_12}/\${unit}.scope"
mkdir -p "\$cg_dir"
: > "\${cg_dir}/cgroup.procs"
export OC_TEST_CG_PROCS="\${cg_dir}/cgroup.procs"
exec "\$@"
EOF
chmod +x "$MOCK_SR_12"

# Mock systemctl that logs invocations and delivers real TERM/KILL to PIDs listed in fake cgroup.procs
MOCK_SC_12="${T12}/mock-systemctl"
cat > "$MOCK_SC_12" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${SC_LOG_12}"
if [[ "\${1:-}" == "is-active" ]]; then
  unit="\${3:-}"
  cg_procs="${FAKE_CG_12}/oc.slice/oc-host.slice/${SLICE_12}/\${unit}/cgroup.procs"
  if [[ -r "\$cg_procs" ]]; then
    while IFS= read -r p; do
      if [[ "\$p" =~ ^[0-9]+\$ ]] && kill -0 "\$p" 2>/dev/null; then
        exit 0
      fi
    done < "\$cg_procs"
  fi
  exit 3
fi
if [[ "\${1:-}" == "kill" ]]; then
  sig="TERM"
  unit=""
  shift
  while [[ \$# -gt 0 ]]; do
    case "\$1" in
      -s) sig="\${2:-TERM}"; shift 2 ;;
      --kill-who=*) shift ;;
      *) unit="\$1"; shift ;;
    esac
  done
  [[ "\$unit" == *.scope ]] || unit="\${unit}.scope"
  cg_procs="${FAKE_CG_12}/oc.slice/oc-host.slice/${SLICE_12}/\${unit}/cgroup.procs"
  if [[ -r "\$cg_procs" ]]; then
    alive_list=""
    while IFS= read -r p; do
      [[ "\$p" =~ ^[0-9]+\$ ]] || continue
      kill -"\${sig#SIG}" "\$p" 2>/dev/null || true
    done < "\$cg_procs"
    sleep 0.05
    while IFS= read -r p; do
      [[ "\$p" =~ ^[0-9]+\$ ]] || continue
      if kill -0 "\$p" 2>/dev/null; then
        alive_list="\${alive_list}\${p}\n"
      fi
    done < "\$cg_procs"
    printf '%b' "\$alive_list" > "\$cg_procs"
  fi
  exit 0
fi
if [[ "\${1:-}" == "reset-failed" ]]; then
  exit 0
fi
exit 0
EOF
chmod +x "$MOCK_SC_12"

# 12a. Non-detach normal exit leaving a setsid orphan in scope cgroup -> swept via SIGTERM & slot freed
SLOTS_12A="${T12}/slots-12a"
ORPHAN_PID_12A="${T12}/orphan-12a.pid"
: > "$SC_LOG_12"
rc12a=0
out12a="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12A" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="$SLICE_12" \
  OC_HOST_CGROUP_ROOT="$FAKE_CG_12" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_12" \
  OC_HOST_SYSTEMCTL_BIN="$MOCK_SC_12" \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_CALLER_SESSION="orphan-12a" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'setsid sleep 60 </dev/null >/dev/null 2>&1 & op=\$!; echo \"\$op\" > \"${ORPHAN_PID_12A}\"; echo \"\$op\" >> \"\$OC_TEST_CG_PROCS\"; echo main-done-12a'" \
  "$GATE")" || rc12a=$?

orphan_12a_pid="$(cat "$ORPHAN_PID_12A")"
sc_log_12a="$(cat "$SC_LOG_12")"
assert_eq "OCV5-968 12a: main heavy command exits 0" "0" "$rc12a"
assert_eq "OCV5-968 12a: main stdout preserved" "main-done-12a" "$out12a"
assert_contains "OCV5-968 12a: systemctl kill --kill-who=all -s SIGTERM called" "kill --kill-who=all -s SIGTERM" "$sc_log_12a"
assert_contains "OCV5-968 12a: systemctl reset-failed called" "reset-failed" "$sc_log_12a"
if ! kill -0 "$orphan_12a_pid" 2>/dev/null; then
  pass "OCV5-968 12a: setsid orphan process (${orphan_12a_pid}) was swept on normal child exit"
else
  kill -KILL "$orphan_12a_pid" 2>/dev/null || true
  fail "OCV5-968 12a: setsid orphan process (${orphan_12a_pid}) survived normal child exit"
fi
if [[ ! -e "${SLOTS_12A}/heavy-1.meta" ]]; then
  pass "OCV5-968 12a: heavy-1.meta removed after orphan sweep"
else
  fail "OCV5-968 12a: heavy-1.meta still present after orphan sweep"
fi

rc12a_next=0
out12a_next="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12A" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="$SLICE_12" \
  OC_HOST_CGROUP_ROOT="$FAKE_CG_12" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_12" \
  OC_HOST_SYSTEMCTL_BIN="$MOCK_SC_12" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo next-reused-12a" \
  "$GATE")" || rc12a_next=$?
assert_eq "OCV5-968 12a: next heavy task immediately reuses slot 1 (rc=0)" "0" "$rc12a_next"
assert_eq "OCV5-968 12a: next heavy task output intact" "next-reused-12a" "$out12a_next"

# 12b. SIGTERM-ignoring setsid orphan -> escalates to SIGKILL & frees slot
SLOTS_12B="${T12}/slots-12b"
ORPHAN_PID_12B="${T12}/orphan-12b.pid"
: > "$SC_LOG_12"
rc12b=0
out12b="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12B" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="$SLICE_12" \
  OC_HOST_CGROUP_ROOT="$FAKE_CG_12" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_12" \
  OC_HOST_SYSTEMCTL_BIN="$MOCK_SC_12" \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_CALLER_SESSION="orphan-12b" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'setsid sh -c \"trap \\\"\\\" TERM; exec sleep 60\" </dev/null >/dev/null 2>&1 & op=\$!; sleep 0.1; echo \"\$op\" > \"${ORPHAN_PID_12B}\"; echo \"\$op\" >> \"\$OC_TEST_CG_PROCS\"; echo main-done-12b'" \
  "$GATE")" || rc12b=$?

orphan_12b_pid="$(cat "$ORPHAN_PID_12B")"
sc_log_12b="$(cat "$SC_LOG_12")"
assert_eq "OCV5-968 12b: main heavy command exits 0" "0" "$rc12b"
assert_contains "OCV5-968 12b: escalated to systemctl kill --kill-who=all -s SIGKILL" "kill --kill-who=all -s SIGKILL" "$sc_log_12b"
if ! kill -0 "$orphan_12b_pid" 2>/dev/null; then
  pass "OCV5-968 12b: TERM-ignoring orphan (${orphan_12b_pid}) killed by SIGKILL escalation"
else
  kill -KILL "$orphan_12b_pid" 2>/dev/null || true
  fail "OCV5-968 12b: TERM-ignoring orphan (${orphan_12b_pid}) survived SIGKILL escalation"
fi
if [[ ! -e "${SLOTS_12B}/heavy-1.meta" ]]; then
  pass "OCV5-968 12b: heavy-1.meta removed after SIGKILL sweep"
else
  fail "OCV5-968 12b: heavy-1.meta still present after SIGKILL sweep"
fi

# 12c. OC_HOST_DETACH=1 MUST NOT kill scope children and MUST keep slot accounted
SLOTS_12C="${T12}/slots-12c"
ORPHAN_PID_12C="${T12}/orphan-12c.pid"
: > "$SC_LOG_12"
rc12c=0
out12c="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12C" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="$SLICE_12" \
  OC_HOST_CGROUP_ROOT="$FAKE_CG_12" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_12" \
  OC_HOST_SYSTEMCTL_BIN="$MOCK_SC_12" \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_CALLER_SESSION="detach-12c" \
  SSH_ORIGINAL_COMMAND="OC_HOST_DETACH=1 OC_HOST_CLASS=heavy sh -c 'setsid sleep 60 </dev/null >/dev/null 2>&1 & op=\$!; echo \"\$op\" > \"${ORPHAN_PID_12C}\"; echo \"\$op\" >> \"\$OC_TEST_CG_PROCS\"; echo detach-done-12c'" \
  "$GATE")" || rc12c=$?

orphan_12c_pid="$(cat "$ORPHAN_PID_12C")"
sc_log_12c="$(cat "$SC_LOG_12")"
assert_eq "OCV5-968 12c: detached command exits 0" "0" "$rc12c"
assert_not_contains "OCV5-968 12c: detached exit MUST NOT invoke systemctl kill" "kill --kill-who=all" "$sc_log_12c"
if kill -0 "$orphan_12c_pid" 2>/dev/null; then
  pass "OCV5-968 12c: detached child (${orphan_12c_pid}) kept alive"
else
  fail "OCV5-968 12c: detached child (${orphan_12c_pid}) was unexpectedly killed"
fi

rc12c_busy=0
err12c_busy="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12C" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="$SLICE_12" \
  OC_HOST_CGROUP_ROOT="$FAKE_CG_12" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_12" \
  OC_HOST_SYSTEMCTL_BIN="$MOCK_SC_12" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo blocked-by-detach-12c" \
  "$GATE" 2>&1 >/dev/null)" || rc12c_busy=$?
assert_eq "OCV5-968 12c: detached scope still holds heavy quota (rc=75)" "75" "$rc12c_busy"
assert_contains "OCV5-968 12c: reports state=detached" "state=detached" "$err12c_busy"
kill -KILL "$orphan_12c_pid" 2>/dev/null || true

# 12d. setsid fallback mode (no systemd-run): background descendant in same PGID swept on normal exit
SLOTS_12D="${T12}/slots-12d"
ORPHAN_PID_12D="${T12}/orphan-12d.pid"
rc12d=0
out12d="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_12D" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_CALLER_SESSION="fallback-12d" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sh -c 'sleep 60 </dev/null >/dev/null 2>&1 & echo \$! > \"${ORPHAN_PID_12D}\"; echo fallback-done-12d'" \
  "$GATE")" || rc12d=$?

orphan_12d_pid="$(cat "$ORPHAN_PID_12D")"
assert_eq "OCV5-968 12d: setsid fallback command exits 0" "0" "$rc12d"
assert_eq "OCV5-968 12d: setsid fallback stdout intact" "fallback-done-12d" "$out12d"
if ! kill -0 "$orphan_12d_pid" 2>/dev/null; then
  pass "OCV5-968 12d: same-PGID orphan (${orphan_12d_pid}) swept on normal exit"
else
  kill -KILL "$orphan_12d_pid" 2>/dev/null || true
  fail "OCV5-968 12d: same-PGID orphan (${orphan_12d_pid}) survived normal exit"
fi
if [[ ! -e "${SLOTS_12D}/heavy-1.meta" ]]; then
  pass "OCV5-968 12d: heavy-1.meta removed after setsid PGID sweep"
else
  fail "OCV5-968 12d: heavy-1.meta still present after setsid PGID sweep"
fi

# ─── 13. OCV5-1109: Default 3 Heavy Slots + Independent Medium (Light-Test) Pool ─
printf '\n=== 13. OCV5-1109: 3 Heavy Slots + Heavy/Medium Pool Separation ===\n'

# 13a. Classification matrix for medium vs heavy and monotonic anti-downgrade
check_class medium 'npm run test:protocol'
check_class medium 'npm run test:kernel'
check_class medium 'npm run test:mcp-memory'
check_class medium 'npm run lint'
check_class medium 'npm run lint:migration-order'
check_class medium 'npm run test:web-react -- src/components/ComposerPlusMenu.test.tsx'
check_class heavy 'npm run test:web-react'
check_class heavy 'npm run test:commercial'
check_class heavy 'npm run test:commercial:unit'
check_class heavy 'npm run test:gateway'
check_class heavy 'npm run test:browser'
check_class heavy 'npm run check:v5'
check_class heavy 'npm run check:v5:fast'
check_class heavy 'npm run typecheck'
check_class medium 'npx tsx --test packages/mcp-memory/src/__tests__/foo.test.ts'
check_class heavy 'npx tsx --test'
check_class medium 'npx tsx scripts/check-v5-route-sync.ts'
check_class heavy 'npx tsx scripts/run-v5-fast.ts'
check_class medium 'npx biome check packages/web-react/src/App.tsx'
check_class medium 'bash scripts/check-biome-changed.sh'
check_class medium 'bash scripts/__tests__/oc-host-cmd-gate.test.sh'
check_class heavy 'bash scripts/check-v5-box-gate.sh'
check_class medium 'pytest tests/test_gate.py'
check_class heavy 'pytest tests/'
check_class heavy 'npm run check:governance:fast && npx tsc -b' 'compound(medium + heavy => heavy)'
check_class medium 'echo "$(npx vitest run src/foo.test.ts)"' 'cmd-subst(medium)'
check_class heavy 'OC_HOST_CLASS=medium npx tsc -b' 'no-downgrade(medium on heavy)'
check_class medium 'OC_HOST_CLASS=light npx vitest run src/foo.test.ts' 'no-downgrade(light on medium)'
check_class heavy 'OC_HOST_CLASS=heavy npx vitest run src/foo.test.ts' 'upgrade(medium -> heavy)'
check_class medium 'OC_HOST_CLASS=medium echo hi' 'upgrade(light -> medium)'

# 13b. Default HEAVY_SLOTS=3 admits 3 concurrent heavy jobs; 4th is blocked, while medium runs unblocked!
SLOTS_13="${TMP_ROOT}/slots-13"
FAKE_BIN_13="${TMP_ROOT}/fake-bin-13"
mkdir -p "$FAKE_BIN_13"
cat > "${FAKE_BIN_13}/npx" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "tsc" ]]; then
  sleep 6
else
  printf 'MEDIUM_NPX:%s' "$*"
fi
EOF
chmod +x "${FAKE_BIN_13}/npx"

heavy13_pids=()
for i in 1 2 3; do
  env -u OC_HOST_GATE_ACTIVE -u OC_HOST_HEAVY_SLOTS -u OC_HOST_MEDIUM_SLOTS \
    PATH="${FAKE_BIN_13}:$PATH" \
    OC_HOST_GATE_SLOTS_DIR="$SLOTS_13" \
    OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
    OC_HOST_WAIT_TIMEOUT_SEC=10 \
    OC_HOST_POLL_INTERVAL_SEC=0.05 \
    OC_HOST_SYSTEMD_RUN_BIN=none \
    OC_CALLER_SESSION="heavy13-${i}" \
    SSH_ORIGINAL_COMMAND="npx tsc -p fixture.json" \
    "$GATE" &
  heavy13_pids+=($!)
done

for _ in $(seq 1 50); do
  [[ -f "${SLOTS_13}/heavy-1.meta" && -f "${SLOTS_13}/heavy-2.meta" && -f "${SLOTS_13}/heavy-3.meta" ]] && break
  sleep 0.05
done

if [[ -f "${SLOTS_13}/heavy-1.meta" && -f "${SLOTS_13}/heavy-2.meta" && -f "${SLOTS_13}/heavy-3.meta" ]]; then
  pass "OCV5-1109: default HEAVY_SLOTS=3 admits 3 concurrent heavy jobs"
else
  fail "OCV5-1109: expected heavy-1..3.meta under default HEAVY_SLOTS=3"
fi

# 4th heavy job must time out with rc=75
rc13_h4=0
err13_h4="$(env -u OC_HOST_GATE_ACTIVE -u OC_HOST_HEAVY_SLOTS -u OC_HOST_MEDIUM_SLOTS \
  PATH="${FAKE_BIN_13}:$PATH" \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npx tsc -b" \
  "$GATE" 2>&1 >/dev/null)" || rc13_h4=$?
assert_eq "OCV5-1109: 4th heavy job blocked under default 3 heavy slots (rc=75)" "75" "$rc13_h4"
assert_contains "OCV5-1109: 4th heavy stderr reports Pool: heavy (slots: 3" "Pool: heavy (slots: 3" "$err13_h4"

# While all 3 heavy slots are saturated, a medium targeted test MUST execute immediately!
t13_0="$(date +%s%3N)"
rc13_med=0
out13_med="$(env -u OC_HOST_GATE_ACTIVE -u OC_HOST_HEAVY_SLOTS -u OC_HOST_MEDIUM_SLOTS \
  PATH="${FAKE_BIN_13}:$PATH" \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="npx vitest run src/foo.test.ts" \
  "$GATE")" || rc13_med=$?
t13_1="$(date +%s%3N)"
med_elapsed_ms=$(( t13_1 - t13_0 ))
assert_eq "OCV5-1109: medium targeted test succeeds during 3/3 heavy saturation (rc=0)" "0" "$rc13_med"
assert_eq "OCV5-1109: medium targeted test output intact" "MEDIUM_NPX:vitest run src/foo.test.ts" "$out13_med"
if (( med_elapsed_ms < 800 )); then
  pass "OCV5-1109: medium task unblocked during heavy saturation (${med_elapsed_ms}ms < 800ms)"
else
  fail "OCV5-1109: medium task was delayed during heavy saturation (${med_elapsed_ms}ms)"
fi

for pid in "${heavy13_pids[@]}"; do
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
done

# 13c. Medium pool saturation (2/2) blocks 3rd medium (even with inline OC_HOST_MEDIUM_SLOTS=16),
# while heavy still succeeds unblocked!
SLOTS_13C="${TMP_ROOT}/slots-13c"
med13_pids=()
for i in 1 2; do
  env -u OC_HOST_GATE_ACTIVE -u OC_HOST_MEDIUM_SLOTS \
    OC_HOST_GATE_SLOTS_DIR="$SLOTS_13C" \
    OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
    OC_HOST_WAIT_TIMEOUT_SEC=10 \
    OC_HOST_POLL_INTERVAL_SEC=0.05 \
    OC_HOST_SYSTEMD_RUN_BIN=none \
    OC_CALLER_SESSION="med13-${i}" \
    SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=medium sleep 6" \
    "$GATE" &
  med13_pids+=($!)
done

for _ in $(seq 1 50); do
  [[ -f "${SLOTS_13C}/medium-1.meta" && -f "${SLOTS_13C}/medium-2.meta" ]] && break
  sleep 0.05
done

rc13_m3=0
err13_m3="$(env -u OC_HOST_GATE_ACTIVE -u OC_HOST_MEDIUM_SLOTS \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13C" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_MEDIUM_SLOTS=16 OC_HOST_CLASS=medium echo blocked-m3" \
  "$GATE" 2>&1 >/dev/null)" || rc13_m3=$?
assert_eq "OCV5-1109: 3rd medium blocked under default 2 medium slots & inline override rejected (rc=75)" "75" "$rc13_m3"
assert_contains "OCV5-1109: 3rd medium stderr reports Pool: medium (slots: 2" "Pool: medium (slots: 2" "$err13_m3"
assert_contains "OCV5-1109: 3rd medium stderr lists medium holder session" "med13-1" "$err13_m3"

rc13_h_during_med=0
out13_h_during_med="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13C" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_WAIT_TIMEOUT_SEC=2 \
  OC_HOST_POLL_INTERVAL_SEC=0.05 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy echo heavy-ok-during-med" \
  "$GATE")" || rc13_h_during_med=$?
assert_eq "OCV5-1109: heavy task succeeds while medium pool is 2/2 full (rc=0)" "0" "$rc13_h_during_med"
assert_eq "OCV5-1109: heavy task output intact during medium saturation" "heavy-ok-during-med" "$out13_h_during_med"

for pid in "${med13_pids[@]}"; do
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
done

# 13d. Low memory still blocks medium pool (never bypasses MemAvailable watermark)
rc13_med_lowmem=0
err13_med_lowmem="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="${TMP_ROOT}/slots-13d" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_LOW" \
  OC_HOST_MIN_AVAIL_MB=2500 \
  OC_HOST_WAIT_TIMEOUT_SEC=1 \
  OC_HOST_POLL_INTERVAL_SEC=0.1 \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=medium echo blocked-lowmem" \
  "$GATE" 2>&1 >/dev/null)" || rc13_med_lowmem=$?
assert_eq "OCV5-1109: medium pool still enforces MemAvailable guardrail (rc=75)" "75" "$rc13_med_lowmem"
assert_contains "OCV5-1109: medium low-memory stderr reports low_memory" "low_memory" "$err13_med_lowmem"

# 13e. Medium pool injects default --max-old-space-size=1536 and uses oc-host-cmd-medium-* scope in oc-host-cmd.slice
SLOTS_13E="${TMP_ROOT}/slots-13e"
med_node_opt="$(env -u OC_HOST_GATE_ACTIVE -u NODE_OPTIONS -u OC_HOST_MEDIUM_NODE_MAX_OLD_SPACE_MB \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13E" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  SSH_ORIGINAL_COMMAND='OC_HOST_CLASS=medium printf "%s" "$NODE_OPTIONS"' \
  "$GATE")"
assert_eq "OCV5-1109: medium pool injects default --max-old-space-size=1536" "--max-old-space-size=1536" "$med_node_opt"

SR_LOG_13E="${TMP_ROOT}/systemd-run-13e.args"
MOCK_SR_13E="${TMP_ROOT}/mock-systemd-run-13e"
cat > "$MOCK_SR_13E" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" > "${SR_LOG_13E}"
while [[ \$# -gt 0 ]]; do
  if [[ "\$1" == "--" ]]; then
    shift
    break
  fi
  shift
done
exec "\$@"
EOF
chmod +x "$MOCK_SR_13E"
rc13_sr=0
out13_sr="$(env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_13E" \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SLICE="oc-host-cmd.slice" \
  OC_HOST_SYSTEMD_RUN_BIN="$MOCK_SR_13E" \
  OC_HOST_OOM_SCORE_ADJ_FILE="${TMP_ROOT}/oom_score_adj.13e" \
  OC_CALLER_SESSION="med-sr-sess" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=medium echo via-med-sr" \
  "$GATE")" || rc13_sr=$?
sr13_args="$(cat "$SR_LOG_13E")"
assert_eq "OCV5-1109: medium mock systemd-run succeeds" "0" "$rc13_sr"
assert_eq "OCV5-1109: medium mock systemd-run stdout intact" "via-med-sr" "$out13_sr"
assert_contains "OCV5-1109: medium scope uses --slice=oc-host-cmd.slice" "--slice=oc-host-cmd.slice" "$sr13_args"
assert_contains "OCV5-1109: medium scope uses --unit=oc-host-cmd-medium-" "--unit=oc-host-cmd-medium-" "$sr13_args"
assert_contains "OCV5-1148: medium scope passes --property=CollectMode=inactive-or-failed" "--property=CollectMode=inactive-or-failed" "$sr13_args"

# ─── 14. Pre-slot KVM build-pool offload for cold TS checks ───────────────────
printf '\n=== 14. Pre-Slot KVM Build-Pool Offload ===\n'

T14="$(realpath -m "${TMP_ROOT}/t14-pool-offload")"
WT_DIR_14="${T14}/worktrees"
WT14="${WT_DIR_14}/wt-alpha"
WT14_OCV5="${WT_DIR_14}/openclaude-v5-feature"
WT14_OTHER="${T14}/outside/wt-beta"
WT14_BADNAME="${WT_DIR_14}/plain-dir"
WT14_LINK="${WT_DIR_14}/wt-symlink"
SLOTS_14_BUSY="${T14}/slots-busy"
SLOTS_14_FREE="${T14}/slots-free"
BIN_14="${T14}/bin"
POOL_LOG_14="${T14}/pool.log"
LOCAL_LOG_14="${T14}/local.log"
SOCK_14="${T14}/guest.sock"
MEMINFO_4G="${T14}/meminfo.4g"

mkdir -p "$WT14/scripts/lib" "$WT14_OCV5/scripts/lib" "$WT14/packages/web-react" "$WT14/packages/protocol" "$WT14/node_modules/.bin" \
         "$WT14_OCV5/scripts" "$WT14_OCV5/packages/web-react" \
         "$WT14_OTHER/scripts" "$WT14_BADNAME/scripts" "$BIN_14"
: > "$WT14/.git"
: > "$WT14/scripts/v5-build-pool.py"
: > "$WT14_OCV5/.git"
: > "$WT14_OCV5/scripts/v5-build-pool.py"
: > "$WT14_OTHER/.git"
: > "$WT14_OTHER/scripts/v5-build-pool.py"
: > "$WT14_BADNAME/.git"
: > "$WT14_BADNAME/scripts/v5-build-pool.py"
ln -s "$WT14" "$WT14_LINK"
for wt in "$WT14" "$WT14_OCV5"; do
  cp "$REPO_ROOT/scripts/lib/v5_pool_broker.py" "$wt/scripts/lib/"
done

# Capture the real logger arguments without depending on (or writing) /dev/log.
sed 's@\[\[ -S /dev/log \]\]@true@' "$GATE" > "$T14/gate"
chmod +x "$T14/gate"
cat > "$BIN_14/logger" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$T14/journal"
EOF
chmod +x "$BIN_14/logger"

cat > "$MEMINFO_4G" <<'EOF'
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    4096000 kB
EOF

cat > "$WT14/node_modules/.bin/tsc" <<EOF
#!/usr/bin/env bash
printf 'LOCAL_TSC:%s\n' "\$*" >> "${LOCAL_LOG_14}"
printf 'local-tsc:%s\n' "\$*"
EOF
chmod +x "$WT14/node_modules/.bin/tsc"

cat > "${BIN_14}/npm" <<EOF
#!/usr/bin/env bash
printf 'REENTRY_GUARD:%s\n' "\${OC_V5_WORKTREE_AUTO_POOL_ACTIVE:-}" >> "${LOCAL_LOG_14}"
printf 'LOCAL_NPM:%s\n' "\$*" >> "${LOCAL_LOG_14}"
printf 'local-npm:%s\n' "\$*"
EOF
chmod +x "${BIN_14}/npm"

cat > "${BIN_14}/npx" <<EOF
#!/usr/bin/env bash
printf 'LOCAL_NPX:%s\n' "\$*" >> "${LOCAL_LOG_14}"
printf 'local-npx:%s\n' "\$*"
EOF
chmod +x "${BIN_14}/npx"

MOCK_POOL_PY_14="${T14}/mock-pool-py"
cat > "$MOCK_POOL_PY_14" <<EOF
#!/usr/bin/env bash
printf 'cwd=%s active=%s args=%s\n' "\$PWD" "\${OC_V5_WORKTREE_AUTO_POOL_ACTIVE:-}" "\$*" >> "${POOL_LOG_14}"
sleep "\${MOCK_POOL_DELAY:-0}"
printf 'decision %s %s %s 0\\n' "\${MOCK_POOL_STATE:-guest}" "\${MOCK_POOL_RC:-0}" "\${MOCK_POOL_TIMEOUT:-0}"
exit "\${MOCK_POOL_RC:-0}"
EOF
chmod +x "$MOCK_POOL_PY_14"

python3 -c '
import socket, sys, time
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind(sys.argv[1])
s.listen(1)
time.sleep(60)
' "$SOCK_14" &
SOCK_14_PID=$!
for _ in $(seq 1 40); do
  [[ -S "$SOCK_14" ]] && break
  sleep 0.05
done

# Occupy heavy-1 (1/1 slots) to prove pure offload never touches heavy-1 or FIFO.
env -u OC_HOST_GATE_ACTIVE \
  OC_HOST_GATE_SLOTS_DIR="$SLOTS_14_BUSY" \
  OC_HOST_HEAVY_SLOTS=1 \
  OC_HOST_MEMINFO_FILE="$MEMINFO_OK" \
  OC_HOST_SYSTEMD_RUN_BIN=none \
  OC_CALLER_SESSION="holder-14" \
  SSH_ORIGINAL_COMMAND="OC_HOST_CLASS=heavy sleep 30" \
  "$GATE" >/dev/null 2>&1 &
HOLDER_14_PID=$!
for _ in $(seq 1 50); do
  [[ -f "${SLOTS_14_BUSY}/heavy-1.meta" ]] && break
  sleep 0.05
done

run_gate_14() {
  local slots="$1" mem="$2" cmd="$3"
  shift 3
  env -u OC_HOST_GATE_ACTIVE -u OC_HOST_MEDIUM_SLOTS -u CI -u GITHUB_ACTIONS \
    PATH="${BIN_14}:$PATH" \
    OC_HOST_GATE_SLOTS_DIR="$slots" \
    OC_HOST_HEAVY_SLOTS=1 \
    OC_HOST_MEMINFO_FILE="$mem" \
    OC_HOST_WAIT_TIMEOUT_SEC=1 \
    OC_HOST_POLL_INTERVAL_SEC=0.05 \
    OC_HOST_SYSTEMD_RUN_BIN=none \
    OC_HOST_POOL_SOCK="$SOCK_14" \
    OC_HOST_POOL_WORKTREES_DIR="$WT_DIR_14" \
    OC_HOST_POOL_PYTHON="$MOCK_POOL_PY_14" \
    "$@" \
    SSH_ORIGINAL_COMMAND="$cmd" \
    "$T14/gate"
}

# 14a. Cold web-ts commands bypass busy heavy-1 (0ms slot occupancy)
for web_cmd in \
  "cd ${WT14} && npm run typecheck --workspace packages/web-react" \
  "cd ${WT14} && ./node_modules/.bin/tsc -p packages/web-react/tsconfig.json --noEmit" \
  "cd ${WT14} && node_modules/.bin/tsc --noEmit --project packages/web-react/tsconfig.json" \
  "cd ${WT14} && npx --no-install tsc -b packages/web-react/tsconfig.json" \
  "$(make_host_wrapper_cmd "cd ${WT14} && npm run typecheck --workspace packages/web-react" "sess-14a")"; do
  : > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
  rc14=0
  run_gate_14 "$SLOTS_14_BUSY" "$MEMINFO_OK" "$web_cmd" >/dev/null 2>&1 || rc14=$?
  plog="$(cat "$POOL_LOG_14")"
  llog="$(cat "$LOCAL_LOG_14")"
  assert_eq "14a: cold web-ts bypasses busy heavy-1 (rc=0) [$web_cmd]" "0" "$rc14"
  assert_contains "14a: invokes remote-only gate adapter with web-ts" \
    "-I -B ${WT14}/scripts/lib/v5_pool_broker.py --gate-precheck web-ts" "$plog"
  assert_contains "14a: runs pool client from worktree cwd" "cwd=${WT14} active=1" "$plog"
  assert_eq "14a: does not invoke local compiler" "" "$llog"
done

# 14b. Cold root-ts bypasses busy heavy-1; warm dist-types skips pool
for root_cmd in \
  "cd ${WT14} && ./node_modules/.bin/tsc -b" \
  "cd ${WT14} && node_modules/.bin/tsc --build" \
  "cd ${WT14} && npx tsc -b" \
  "cd ${WT14} && npx --no-install tsc --build"; do
  : > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
  rc14=0
  run_gate_14 "$SLOTS_14_BUSY" "$MEMINFO_OK" "$root_cmd" >/dev/null 2>&1 || rc14=$?
  assert_eq "14b: cold root-ts bypasses busy heavy-1 (rc=0) [$root_cmd]" "0" "$rc14"
  assert_contains "14b: dispatches root-ts profile" "--gate-precheck root-ts" "$(cat "$POOL_LOG_14")"
  assert_eq "14b: does not run local compiler" "" "$(cat "$LOCAL_LOG_14")"
done

mkdir -p "$WT14/packages/protocol/dist-types"
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_warm_root=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && ./node_modules/.bin/tsc -b" >/dev/null 2>&1 || rc14_warm_root=$?
assert_eq "14b: warm root-ts runs locally (rc=0)" "0" "$rc14_warm_root"
assert_eq "14b: warm root-ts does not invoke pool" "" "$(cat "$POOL_LOG_14")"
assert_contains "14b: warm root-ts invokes local tsc" "LOCAL_TSC:-b" "$(cat "$LOCAL_LOG_14")"
rmdir "$WT14/packages/protocol/dist-types"

# 14c. Full-repo npm run typecheck offloads when cold, stays local when both root & web warm
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_tc=0
run_gate_14 "$SLOTS_14_BUSY" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck" >/dev/null 2>&1 || rc14_tc=$?
assert_eq "14c: cold npm run typecheck bypasses busy heavy-1 (rc=0)" "0" "$rc14_tc"
assert_contains "14c: dispatches typecheck profile" "--gate-precheck typecheck" "$(cat "$POOL_LOG_14")"
assert_eq "14c: no local npm on pool hit" "" "$(cat "$LOCAL_LOG_14")"

mkdir -p "$WT14/packages/protocol/dist-types"
: > "$WT14/packages/web-react/tsconfig.tsbuildinfo"
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_tc_warm=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck" >/dev/null 2>&1 || rc14_tc_warm=$?
assert_eq "14c: fully warm npm run typecheck runs locally (rc=0)" "0" "$rc14_tc_warm"
assert_eq "14c: fully warm npm run typecheck skips pool" "" "$(cat "$POOL_LOG_14")"
assert_contains "14c: fully warm npm run typecheck executes local npm" "LOCAL_NPM:run typecheck" "$(cat "$LOCAL_LOG_14")"
rmdir "$WT14/packages/protocol/dist-types"

# 14d. Warm tsconfig.tsbuildinfo protects fast local incremental web-ts & build:web-react
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_wweb=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck --workspace packages/web-react" >/dev/null 2>&1 || rc14_wweb=$?
assert_eq "14d: warm web-ts exits 0 locally" "0" "$rc14_wweb"
assert_eq "14d: warm web-ts skips pool" "" "$(cat "$POOL_LOG_14")"
assert_contains "14d: warm web-ts runs local npm" "LOCAL_NPM:run typecheck --workspace packages/web-react" "$(cat "$LOCAL_LOG_14")"

: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_wbuild=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run build:web-react" >/dev/null 2>&1 || rc14_wbuild=$?
assert_eq "14d: warm build:web-react exits 0 locally" "0" "$rc14_wbuild"
assert_eq "14d: warm build:web-react skips pool" "" "$(cat "$POOL_LOG_14")"
assert_contains "14d: warm build:web-react runs original build:web-react" "LOCAL_NPM:run build:web-react" "$(cat "$LOCAL_LOG_14")"
rm -f "$WT14/packages/web-react/tsconfig.tsbuildinfo"

# 14e. Cold build:web-react splits: pool web-ts (rc=0) -> lightweight bundle:web-react (admitted at 4000 MiB < 6144 MiB!)
for split_cmd in \
  "cd ${WT14} && npm run build:web-react" \
  "$(make_host_wrapper_cmd "cd ${WT14} && npm run build --workspace packages/web-react" "sess-14e")"; do
  : > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
  rc14_split=0
  out14_split="$(run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_4G" "$split_cmd" 2>/dev/null)" || rc14_split=$?
  assert_eq "14e: split build:web-react succeeds at 4000 MiB (budget downgraded from 6144)" "0" "$rc14_split"
  assert_contains "14e: ran web-ts in pool first" "--gate-precheck web-ts" "$(cat "$POOL_LOG_14")"
  assert_contains "14e: rewrote heavy-slot execution to bundle:web-react" "LOCAL_NPM:run bundle:web-react" "$(cat "$LOCAL_LOG_14")"
  assert_not_contains "14e: did not run build:web-react locally after split" "LOCAL_NPM:run build" "$(cat "$LOCAL_LOG_14")"
  assert_contains "14e: stdout reflects bundle:web-react" "local-npm:run bundle:web-react" "$out14_split"
done

# 14f. Only affirmative NOT STARTED is safe to retry. A verified rc=75
# is indistinguishable from temporary failure by exit status alone.
for fail_rc in 2 75 124; do
  for task in "typecheck --workspace packages/web-react" build:web-react; do
    : > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"; : > "$T14/journal"
    rc=0
    run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd $WT14 && npm run $task && echo tail" \
      MOCK_POOL_RC="$fail_rc" >/dev/null 2>&1 || rc=$?
    assert_eq "14f: guest $task rc=$fail_rc is terminal" "$fail_rc" "$rc"
    assert_eq "14f: no local replay or bundle" "" "$(cat "$LOCAL_LOG_14")"
    assert_eq "14f: only one pool invocation" 1 "$(wc -l < "$POOL_LOG_14")"
    assert_eq "14f: exactly one gate terminal" 1 "$(grep -c 'terminal=1' "$T14/journal" || :)"
  done
done

for task in "typecheck --workspace packages/web-react" build:web-react; do
  : > "$LOCAL_LOG_14"; : > "$T14/journal"
  rc=0
  run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd $WT14 && npm run $task" \
    MOCK_POOL_DELAY=1.1 MOCK_POOL_STATE=not_started MOCK_POOL_RC=75 MOCK_POOL_TIMEOUT=1 \
    >/dev/null 2>&1 || rc=$?
  assert_eq "14f: queue timeout before RUN falls back" 0 "$rc"
  assert_eq "14f: original command exactly once" "REENTRY_GUARD:1"$'\n'"LOCAL_NPM:run $task" "$(cat "$LOCAL_LOG_14")"
  if awk '
    { for (i=1;i<=NF;i++) { split($i,k,"="); f[k[1]]=k[2] }
      if (!key) key=f["op_key"]
      if (key != f["op_key"] || length(key)!=32 || key !~ /^[0-9a-f]+$/) bad=1
      if (f["action"]=="admit" && f["wait_sec"]=="0" && f["pre_offload_ms"]>=1050 &&
          f["e2e_wait_ms"]+0>=f["pre_offload_ms"]+0 && f["joint"]=="3/5") admit++
      if (f["action"]=="pool_offload_fallback" && f["timed_out"]=="1") fallback++
      if (f["action"]=="start") started++
      if (f["action"]=="exit" && f["terminal"]=="1" && f["rc"]=="0") finished++
      delete f }
    END { exit (bad || admit!=1 || fallback!=1 || started!=1 || finished!=1) }
  ' "$T14/journal"; then
    pass "14f: pre-offload included in e2e, not deducted from wait_sec; one correlated terminal"
  else
    fail "14f: timing/operation mismatch: $(cat "$T14/journal")"
  fi
done

# Failed preflight followed by a local rejection has no start or success.
: > "$LOCAL_LOG_14"; : > "$T14/journal"
rc=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_LOW" "cd $WT14 && npm run typecheck" \
  MOCK_POOL_DELAY=0.2 MOCK_POOL_STATE=not_started MOCK_POOL_RC=75 >/dev/null 2>&1 || rc=$?
assert_eq "14f: local admission timeout" 75 "$rc"
assert_eq "14f: rejected fallback never starts" "" "$(cat "$LOCAL_LOG_14")"
assert_contains "14f: local rejection still has original budget" "wait_sec=1 " "$(cat "$T14/journal")"
assert_contains "14f: timeout waterline" "route=fallback rc=75 timed_out=1" "$(cat "$T14/journal")"
if awk '/action=reject / {
    for (i=1;i<=NF;i++) { split($i,k,"="); f[k[1]]=k[2] }
    ok=(f["pre_offload_ms"]>=180 && f["e2e_wait_ms"]-f["pre_offload_ms"]>=1000)
  } END { exit !ok }' "$T14/journal"; then
  pass "14f: rejection accounts for preflight plus local wait"
else
  fail "14f: lost reject timing: $(cat "$T14/journal")"
fi

# Pin the actual defaults and pressure envelope without opening extra slots.
sed 's/8192000/5120000/' "$MEMINFO_OK" > "$T14/meminfo.5g"
for fixture in "$MEMINFO_OK:3:7" "$MEMINFO_4G:1:2" "$T14/meminfo.5g:2:4"; do
  IFS=: read -r mem budget joint <<< "$fixture"
  : > "$T14/journal"
  run_gate_14 "$SLOTS_14_FREE" "$mem" 'OC_HOST_CLASS=heavy true' OC_HOST_HEAVY_SLOTS=3
  assert_contains "14f: heavy budget $budget / joint $joint" "budget=$budget joint=2/$joint " "$(cat "$T14/journal")"
done
: > "$T14/journal"
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" 'OC_HOST_CLASS=medium true'
assert_contains "14f: default medium cap" "slot=medium-1/2 " "$(cat "$T14/journal")"

# 14g. Opt-outs, safety guards, and --classify purity
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_opt=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck" OC_V5_WORKTREE_AUTO_POOL=0 >/dev/null 2>&1 || rc14_opt=$?
assert_eq "14g: OC_V5_WORKTREE_AUTO_POOL=0 runs locally" "0" "$rc14_opt"
assert_eq "14g: OC_V5_WORKTREE_AUTO_POOL=0 skips pool" "" "$(cat "$POOL_LOG_14")"

: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_off=0
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck" OC_HOST_POOL_PRE_OFFLOAD=0 >/dev/null 2>&1 || rc14_off=$?
assert_eq "14g: OC_HOST_POOL_PRE_OFFLOAD=0 runs locally" "0" "$rc14_off"
assert_eq "14g: OC_HOST_POOL_PRE_OFFLOAD=0 skips pool" "" "$(cat "$POOL_LOG_14")"

: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_ocv5=0
run_gate_14 "$SLOTS_14_BUSY" "$MEMINFO_OK" "cd ${WT14_OCV5} && npm run typecheck --workspace packages/web-react" >/dev/null 2>&1 || rc14_ocv5=$?
assert_eq "14g: openclaude-v5-* managed worktree offloads and bypasses busy heavy-1 (rc=0)" "0" "$rc14_ocv5"
assert_contains "14g: openclaude-v5-* invokes gate adapter with web-ts" \
  "cwd=${WT14_OCV5} active=1 args=-I -B ${WT14_OCV5}/scripts/lib/v5_pool_broker.py --gate-precheck web-ts" "$(cat "$POOL_LOG_14")"
assert_eq "14g: openclaude-v5-* does not invoke local compiler" "" "$(cat "$LOCAL_LOG_14")"

for guarded_dir in "$WT14_OTHER" "$WT14_BADNAME" "$WT14_LINK"; do
  : > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
  run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${guarded_dir} && npm run typecheck" >/dev/null 2>&1 || true
  assert_eq "14g: untrusted worktree path skips pool [$guarded_dir]" "" "$(cat "$POOL_LOG_14")"
done

# 14g2. Root tsc -b --verbose and && chained commands offload cleanly
: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_v=0
run_gate_14 "$SLOTS_14_BUSY" "$MEMINFO_OK" "cd ${WT14} && npx tsc -b --verbose" >/dev/null 2>&1 || rc14_v=$?
assert_eq "14g: npx tsc -b --verbose offloads and bypasses busy heavy-1 (rc=0)" "0" "$rc14_v"
assert_contains "14g: npx tsc -b --verbose invokes pool root-ts" \
  "--gate-precheck root-ts" "$(cat "$POOL_LOG_14")"

: > "$POOL_LOG_14"; : > "$LOCAL_LOG_14"
rc14_chain=0
out14_chain="$(run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd ${WT14} && npm run typecheck && echo extra-chain" 2>/dev/null)" || rc14_chain=$?
assert_eq "14g: chained command offloads typecheck then runs tail locally (rc=0)" "0" "$rc14_chain"
assert_contains "14g: chained command invokes pool typecheck" \
  "--gate-precheck typecheck" "$(cat "$POOL_LOG_14")"
assert_eq "14g: chained command does not rerun typecheck locally" "" "$(cat "$LOCAL_LOG_14")"
assert_contains "14g: chained command runs tail segment" "extra-chain" "$out14_chain"

# 14h. One reason on the original queue record, not a second attempt.
check_skip_14() {
  local expected="$1" cmd="$2"
  shift 2
  : > "$POOL_LOG_14"; : > "$T14/journal"; : > "$LOCAL_LOG_14"
  run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "$cmd" "$@" >/dev/null
  if awk -v reason="$expected" '
    # The host wrapper also calls our logger, under its own unkeyed tag.
    $2 != "oc-host-cmd-gate" { next }
    { for (i=1;i<=NF;i++) { split($i,k,"="); f[k[1]]=k[2] }
      if (f["action"]=="submit") { key=f["op_key"]; submits++ }
      if (length(key)!=32 || key !~ /^[0-9a-f]+$/ || key!=f["op_key"]) bad=1
      if ("pool_skip_reason" in f) {
        if (f["action"]!="queue" || f["pool_skip_reason"]!=reason) bad=1
        skips++
      }
      if (f["action"]=="pool_attempt" || f["action"]=="pool_send") bad=1
      if (f["action"]=="start") starts++
      if (f["terminal"]=="1") exits++
      delete f }
    END { exit (bad || submits!=1 || skips!=1 || starts!=1 || exits!=1) }
  ' "$T14/journal" && [[ ! -s "$POOL_LOG_14" ]] &&
    ! grep -Fq -e "$T14" -e private_arg_14 "$T14/journal"; then
    pass "14h: keyed, redacted local skip $expected"
  else
    fail "14h: keyed, redacted local skip $expected"
  fi
}
check_skip_14 not_heavy 'OC_HOST_CLASS=medium true'
check_skip_14 disabled "cd $WT14 && npm run typecheck" OC_HOST_POOL_PRE_OFFLOAD=0
check_skip_14 disabled "cd $WT14 && npm run typecheck" OC_V5_WORKTREE_AUTO_POOL=0
check_skip_14 detached "cd $WT14 && npm run typecheck" OC_HOST_DETACH=1
check_skip_14 missing_socket "cd $WT14 && npm run typecheck" OC_HOST_POOL_SOCK="$T14/absent"
check_skip_14 untrusted_worktree "cd $WT14_LINK && npm run typecheck"
check_skip_14 not_offloadable_cmd "cd $WT14 && npx tsc -b packages/private_arg_14"
check_skip_14 not_offloadable_cmd "$(make_host_wrapper_cmd "set -e; cd $WT14 && npm run typecheck")"
touch "$WT14/packages/web-react/tsconfig.tsbuildinfo"
check_skip_14 warm "cd $WT14 && npm run typecheck --workspace packages/web-react"
rm "$WT14/packages/web-react/tsconfig.tsbuildinfo"
mv "$WT14/scripts/lib/v5_pool_broker.py" "$T14/adapter"
check_skip_14 missing_adapter "cd $WT14 && npm run typecheck"
assert_contains "14h: missing adapter keeps local replay guard" "REENTRY_GUARD:1" "$(cat "$LOCAL_LOG_14")"
mv "$T14/adapter" "$WT14/scripts/lib/v5_pool_broker.py"

: > "$T14/journal"
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" \
  "OC_HOST_CLASS=heavy SSH_ORIGINAL_COMMAND='echo private_arg_14' $T14/gate" >/dev/null
parent14=$(sed -n 's/^.*action=submit .*op_key=\([a-f0-9]\{32\}\) .*/\1/p' "$T14/journal")
assert_eq "14h: one parent op key" 32 "${#parent14}"
assert_eq "14h: nested bypass bound to parent, no second submit" 1 \
  "$(grep -c "pool_skip_reason=reentry .*op_key=$parent14 " "$T14/journal" || :)"
assert_not_contains "14h: no nested argument logged" private_arg_14 "$(cat "$T14/journal")"
: > "$T14/journal"
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" true OC_HOST_GATE_ACTIVE=1 \
  OC_HOST_GATE_PARENT_OP_KEY="private_arg_14 action=submit"
assert_eq "14h: no invalid parent echo or synthetic submit" "" "$(cat "$T14/journal")"
: > "$T14/journal"
run_gate_14 "$SLOTS_14_FREE" "$MEMINFO_OK" "cd $WT14 && npm run typecheck" >/dev/null
assert_not_contains "14h: pool hit has no skip reason" pool_skip_reason "$(cat "$T14/journal")"

: > "$POOL_LOG_14"
cls14="$(env -u OC_HOST_CLASS -u OC_HOST_GATE_ACTIVE \
  OC_HOST_POOL_SOCK="$SOCK_14" \
  OC_HOST_POOL_WORKTREES_DIR="$WT_DIR_14" \
  OC_HOST_POOL_PYTHON="$MOCK_POOL_PY_14" \
  "$GATE" --classify "cd ${WT14} && npm run typecheck --workspace packages/web-react")"
assert_eq "14g: --classify stays heavy" "heavy" "$cls14"
assert_eq "14g: --classify never invokes pre-slot offload" "" "$(cat "$POOL_LOG_14")"

kill -TERM "$HOLDER_14_PID" "$SOCK_14_PID" 2>/dev/null || true
wait "$HOLDER_14_PID" "$SOCK_14_PID" 2>/dev/null || true

# ─── Summary ──────────────────────────────────────────────────────────────────
printf '\n=== Summary: %d passed, %d failed ===\n' "$PASS" "$FAIL"
if (( FAIL > 0 )); then
  exit 1
fi
