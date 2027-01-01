#!/usr/bin/env bash
# commercial-unit-gate.sh — 跑 v5 商业 unit 套件并应用基线失败集 diff 门。
# CI 与本地共用同一入口:npm run test:commercial:unit:gate
#
# 可选分片环境变量:
#   COMMERCIAL_UNIT_SHARD=k/N (1 <= k <= N, 如 1/4..4/4)
#     未设置时 100% 保持原行为(跑全量 npm run test:commercial:unit)。
#     设置时按与 package.json test:commercial:unit 完全一致的 find 规则枚举并 LC_ALL=C sort,
#     四片按历史耗时均衡，其它分母仍按 idx % N 轮转(并集 == 100% 全量、零重叠、空片/非法格式 fail-closed),
#     通过同一 test-mutex.sh + tsx 参数执行并将 TAP 喂给 diff-known-failures.sh。
#     注意:分片模式依赖 commercial-unit.txt 为空基线(当前 0 条, fail_max=0, cancelled_max=0)。
#   --list-shard:仅输出当前(或全量)待测文件列表(每行一个)后退出,供单测核验并集/互斥与校验逻辑。
#
# 前置:PG 测试 fixture(默认 postgres://test:test@127.0.0.1:55432/openclaude_test,
# 可用 TEST_DATABASE_URL 覆盖)。REQUIRE_TEST_DB=1 强制生效,防 DB 门控测试静默 skip。
# 见 docs/V5_CI.md。
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root" || exit 1

list_only=0
if [[ "${1:-}" == "--list-shard" ]]; then
  list_only=1
  shift
fi

shard_spec="${COMMERCIAL_UNIT_SHARD:-}"
shard_index=""
shard_total=""
shard_files=()

enumerate_commercial_unit_files() {
  # 与 package.json `test:commercial:unit` 精确一致的测试文件集
  find packages/commercial/src -type f -name "*.test.ts" ! -name "*.integ.test.ts" | LC_ALL=C sort
}

if [[ -n "$shard_spec" ]]; then
  if [[ ! "$shard_spec" =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]]; then
    echo "::error::invalid COMMERCIAL_UNIT_SHARD='${shard_spec}' (expected k/N with 1 <= k <= N)" >&2
    exit 2
  fi
  shard_index="${shard_spec%/*}"
  shard_total="${shard_spec#*/}"
  if (( 10#$shard_index < 1 || 10#$shard_index > 10#$shard_total )); then
    echo "::error::invalid COMMERCIAL_UNIT_SHARD='${shard_spec}' (must satisfy 1 <= k <= N)" >&2
    exit 2
  fi

  # Process substitution hides find/sort failures and can yield a partial green suite.
  listing=$(enumerate_commercial_unit_files) || { echo "::error::commercial unit discovery failed" >&2; exit 2; }
  all_files=()
  if [[ -n "$listing" ]]; then mapfile -t all_files <<< "$listing"; fi
  if [[ ${#all_files[@]} -eq 0 ]]; then
    echo "::error::no commercial unit test files found under packages/commercial/src" >&2
    exit 2
  fi
  if [[ "$shard_total" == 4 ]]; then
    selected=$(node .github/scripts/commercial-unit-plan.mjs "$shard_index" <<< "$listing") || {
      echo "::error::commercial unit shard planning failed" >&2
      exit 2
    }
    if [[ -n "$selected" ]]; then mapfile -t shard_files <<< "$selected"; fi
  else
    for (( i = 0; i < ${#all_files[@]}; i++ )); do
      if (( i % shard_total == shard_index - 1 )); then
        shard_files+=("${all_files[$i]}")
      fi
    done
  fi
  if [[ ${#shard_files[@]} -eq 0 ]]; then
    echo "::error::COMMERCIAL_UNIT_SHARD='${shard_spec}' selected 0 test files (total=${#all_files[@]}) — empty shard rejected" >&2
    exit 2
  fi

  if (( list_only )); then
    printf '%s\n' "${shard_files[@]}"
    exit 0
  fi
elif (( list_only )); then
  enumerate_commercial_unit_files
  exit 0
fi

# TAP 产物默认落**进程隔离**路径:仓根固定名会被并发跑(多 agent / 多 worktree 共享树)
# 互相截断 → diff 阶段报假的 "infrastructure failure"(2026-07-12 并行 agent 实测踩中)。
# **坑**:worktree 里 `.git` 是**文件**不是目录,不能直接写 `.git/xxx`(Not a directory)——
# 必须用 `git rev-parse --git-dir` 拿真实 git dir(worktree 下会指向 .../worktrees/<name>)。
# CI 单跑不受影响;要固定路径显式传 TAP_OUT=。
_gitdir="$(git rev-parse --git-dir 2>/dev/null || echo "${TMPDIR:-/tmp}")"
if [[ -n "$shard_spec" ]]; then
  default_tap="$_gitdir/commercial-unit-shard-${shard_index}of${shard_total}.$$.tap"
else
  default_tap="$_gitdir/commercial-unit.$$.tap"
fi
tap_out="${TAP_OUT:-$default_tap}"
baseline="${KNOWN_FAILURES:-.github/known-failures/commercial-unit.txt}"

# 防静默 skip:商业测试的 DB 门控是 CI==='true' || REQUIRE_TEST_DB==='1',
# 本地跑 gate 时也强制开启 —— 没有 PG fixture 就应该红,而不是绿着骗人。
export REQUIRE_TEST_DB=1

# ── 挂死看门狗(INC-20260906-COMMERCIAL-UNIT-HANG-DEFAULT-CODEX-MODEL)────────────
# 2026-09-06 PR #557:一条用例 await 容器帧永挂,TAP 从此零增长,job 吃满 30 min 才被
# GitHub cancel,且 cancel 后没有任何 JS 栈可查(两轮 = 1 小时盲等)。这里只看一个事实:
# TAP 文件多久没长。正常基线里最长的顶层套件 ~36s、最长叶用例 ~9s,连续
# COMMERCIAL_UNIT_IDLE_TIMEOUT(默认 240s)零字节增长即触发。只采样 TAP，
# 诊断独立写私有目录，失败时限量发到 job stderr。不能向 TAP 另开追加 fd：
# runner 的 > 重定向仍持有旧 offset，后续输出会覆盖追加内容（#2416）。
idle_limit="${COMMERCIAL_UNIT_IDLE_TIMEOUT:-240}"
report_root="${COMMERCIAL_UNIT_REPORT_DIR:-${TMPDIR:-/tmp}}"
mkdir -p "$report_root" || exit 1
report_dir=$(mktemp -d "$report_root/commercial-unit-reports.XXXXXX") || exit 1
report_dir=$(cd "$report_dir" && pwd) || exit 1
# --require 在测试模块加载前运行。仅登记 runner 与测试文件主线程；不往测试
# stdout/stderr（Node 会合入 TAP）写报告，也不把 argv、环境、端点落盘。
cat > "$report_dir/trace.cjs" <<'JS' || exit 1
const runner = process.execArgv.includes('--test')
const file = runner ? '<runner>' : require('node:path').relative(process.cwd(), process.argv[1] || '')
const worker = process.env.NODE_TEST_CONTEXT === 'child-v8' && /^packages\/commercial\/src\/[\w./-]+\.test\.ts$/.test(file)
if ((runner || worker) && require('node:worker_threads').isMainThread) {
  // Don't require a private root-owned module in tools spawned by the tests.
  if (worker) process.env.NODE_OPTIONS = process.env.NODE_OPTIONS.replace('--require="' + __filename + '"', '').trimEnd()
  const fs = require('node:fs')
  const id = 'pid=' + process.pid + ' ppid=' + process.ppid + ' file=' + file.slice(0, 220)
  const active = __dirname + '/' + process.pid
  const events = __dirname + '/events'
  const start = Date.now()
  const record = (event, extra = '') => {
    try {
      fs.appendFileSync(events, Date.now() + ' ' + event + ' ' + id + ' ' + extra + '\n')
    } catch { /* best effort: never change a test result */ }
  }
  function resources() {
    const counts = new Map()
    for (const type of process.getActiveResourcesInfo()) counts.set(type, (counts.get(type) || 0) + 1)
    return 'resources=' + [...counts].slice(0, 20).map(([k, v]) => k + ':' + v).join(',').slice(0, 320)
  }
  process.once('SIGUSR2', () => {
    // The native signal reporter prints into TAP and includes secrets in its JSON.
    let details = ''
    try {
      const handles = process.report.getReport().libuv.filter(h => h.is_active && h.is_referenced)
      details = ' libuv=' + handles.slice(0, 16).map(h => h.type).join(',')
    } catch { /* keep resource counts if diagnostic reports are unavailable */ }
    record('snapshot', resources() + details)
  })
  process.once('exit', code => {
    record('end', 'code=' + code + ' ms=' + (Date.now() - start) + ' ' + resources())
    try { fs.unlinkSync(active) } catch {}
  })
  record('start')
  try { fs.writeFileSync(active, id) } catch {}
}
JS
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=\"$report_dir/trace.cjs\""

descendants() { local p; for p in $(pgrep -P "$1" 2>/dev/null); do echo "$p"; descendants "$p"; done; }
show_events() {
  [[ -s "$report_dir/events" ]] || return 0
  tail -n 20 "$report_dir/events" | cut -c1-800 | sed 's/^/[unit-diag] /' >&2
}

if [[ -n "$shard_spec" ]]; then
  echo "running: commercial-unit shard ${shard_spec} (${#shard_files[@]}/${#all_files[@]} files; TAP -> $tap_out; idle watchdog ${idle_limit}s; diagnostics -> $report_dir)"
  bash scripts/test-mutex.sh commercial \
    'npx tsx --import ./scripts/lib/test-blocking-stdio.mjs --test --test-force-exit "$@"' \
    "${shard_files[@]}" > "$tap_out" 2>&1 &
else
  echo "running: npm run test:commercial:unit (TAP -> $tap_out; idle watchdog ${idle_limit}s; diagnostics -> $report_dir)"
  npm run test:commercial:unit > "$tap_out" 2>&1 &
fi
runner_pid=$!
last_size=-1; idle=0; hang=0
while kill -0 "$runner_pid" 2>/dev/null; do
  # Notice a completed runner within one second; keep the ten-second TAP
  # sampling interval and derive the actual exit status from wait below.
  for _ in {1..10}; do
    sleep 1
    kill -0 "$runner_pid" 2>/dev/null || break 2
  done
  size=$(stat -c %s "$tap_out" 2>/dev/null || echo 0)
  if [[ "$size" != "$last_size" ]]; then last_size=$size; idle=0; continue; fi
  idle=$((idle + 10))
  if (( idle >= idle_limit )); then hang=1; break; fi
done
if (( hang )); then
  echo "::error::commercial-unit hang watchdog: TAP has not grown for ${idle}s (size=${last_size} bytes). Dumping diagnostics to stderr, then killing the runner (exit 124)." >&2
  tree_pids=$(descendants "$runner_pid")
  # Snapshot BEFORE signalling. A blocked worker may never run a JS signal handler.
  # No argv substring matches: a shell with node_modules in its args isn't Node.
  {
    echo "[unit-diag] stalled shard=${shard_spec:-all} runner=$runner_pid"
    # shellcheck disable=SC2086
    LC_ALL=C ps -o pid,ppid,state,etimes,wchan:24,comm -p "$runner_pid" $tree_pids |
      head -n 41 | cut -c1-110 | sed 's/^/[unit-diag] /'
    n=0
    for p in $tree_pids; do
      [[ -f "$report_dir/$p" ]] || continue
      echo "[unit-diag] active $(head -c 300 "$report_dir/$p")"
      kill -USR2 "$p" 2>/dev/null || true
      (( ++n >= 32 )) && break
    done
  } >&2
  sleep 8
  # shellcheck disable=SC2086
  kill -TERM $tree_pids "$runner_pid" 2>/dev/null || true
  sleep 3
  # shellcheck disable=SC2086
  kill -KILL $tree_pids "$runner_pid" 2>/dev/null || true
fi
wait "$runner_pid"; status=$?
if (( hang )); then status=124; fi
echo "test runner exit: $status"
echo "TAP path: $tap_out bytes=$(wc -c < "$tap_out" 2>/dev/null || echo 0)"

if [[ ! -s "$tap_out" ]]; then
  show_events
  echo "::error::TAP output missing or empty: $tap_out (test runner exit=$status)" >&2
  echo "This is NOT a known-failures diff failure — the unit runner never produced TAP." >&2
  echo "Typical causes: this script never ran (npm ci / fixture wait failed), the runner crashed before TAP header, or TAP_OUT pointed at an unwritable path." >&2
  exit 1
fi

# 摘要可见性:把 TAP 汇总行打到 job log
grep -E '^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)' "$tap_out" || true

echo "----- TAP head (40) -----"
head -40 "$tap_out" || true
echo "----- TAP tail (80) -----"
tail -80 "$tap_out" || true

bash .github/scripts/diff-known-failures.sh "$tap_out" "$baseline" "$status"
gate_status=$?
if (( gate_status != 0 )); then
  show_events
elif [[ -z "${COMMERCIAL_UNIT_REPORT_DIR:-}" ]]; then
  rm -f "$report_dir/trace.cjs" "$report_dir/events"
  rmdir "$report_dir" 2>/dev/null || true
fi
exit "$gate_status"
