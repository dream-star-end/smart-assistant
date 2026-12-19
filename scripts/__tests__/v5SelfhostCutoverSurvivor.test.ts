import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
import { readDeploySelfhostSourceSync } from "../lib/deploySelfhostSource.ts";
import { readMasterReleaseLibSourceSync } from "../lib/masterReleaseLibSource.ts";
const deploy = () => readDeploySelfhostSourceSync(root);
const lib = () => readMasterReleaseLibSourceSync(root);
const hotcfg = () => readFileSync(path.join(root, "scripts/v5-runtime-release-lib.sh"), "utf8");
const survivor = () => readFileSync(path.join(root, "scripts/v5-selfhost-cutover-survivor.sh"), "utf8");
const pgSessionsDir = path.join(root, "packages/commercial/src/db/sessions");
const pgFiles = () => [
  path.join(root, "packages/commercial/src/db/pgSessionsBackend.ts"),
  ...readdirSync(pgSessionsDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort()
    .map((name) => path.join(pgSessionsDir, name)),
];
const pg = () => pgFiles().map((file) => readFileSync(file, "utf8")).join("\n");

describe("v5 selfhost cutover survivor / saga contract", () => {
  test("this-cutover forensics is the backup dest, not stale worktree-current", () => {
    const src = lib();
    assert.match(src, /本次切流备份,不改 worktree-current/);
    assert.equal(src.includes("二级回滚仍用工作树备份"), false);
  });

  test("tier2 restore refuses worktree unit backups", () => {
    const src = deploy();
    assert.match(src, /禁止装工作树 unit/);
    assert.match(src, /cutover_backup_units_are_live_wd/);
  });

  test("compensate always disarms the survivor", () => {
    const src = deploy();
    assert.match(src, /无论补偿成败都必须解除幸存者布防/);
  });

  test("rollback smoke does not compare new dist after HOTCFG_SAGA_ROLLING_BACK", () => {
    const src = deploy();
    assert.match(src, /HOTCFG_SAGA_ROLLING_BACK/);
    assert.match(src, /cutover_smoke_healthz_only/);
    assert.match(hotcfg(), /export HOTCFG_SAGA_ROLLING_BACK=1/);
    assert.match(hotcfg(), /restart_cmd 失败;摘录 egress\/master 最近日志/);
  });

  test("survivor alarms instead of restoring a healthy live rel", () => {
    const src = survivor();
    assert.match(src, /只报警不恢复/);
    assert.match(src, /master_cwd_is_live_rel/);
    assert.equal(src.includes("无视健康直接二级恢复"), false);
  });

  test("tsx selfcheck transforms pgSessionsBackend and egress entry", () => {
    const src = lib();
    assert.match(src, /packages\/commercial\/src\/db\/pgSessionsBackend\.ts/);
    assert.match(src, /packages\/commercial\/src\/egress\/main\.ts/);
  });

  test("unified timeline stamp chain is parseable by esbuild", () => {
    const files = pgFiles();
    assert.ok(files.length > 1, "expected pgSessionsBackend facade plus sessions/*.ts submodules");
    const src = pg();
    assert.match(
      src,
      /_timelineUnitKey: timelineTapeKey\(header\.tapeId, head\.ordinal, logicalIndex, record\.id\),/,
    );
    assert.match(src, /return stampTapeLifecycle\(decorated,/);
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `const {transformSync}=require(${JSON.stringify(path.join(root, "node_modules/esbuild"))});
         const {readFileSync}=require("fs");
         const files=${JSON.stringify(files)};
         for (const file of files) {
           transformSync(readFileSync(file,"utf8"),{loader:"ts",format:"esm",target:"es2022",sourcefile:file});
         }
         console.log("transform-ok:" + files.length);`,
      ],
      { encoding: "utf8", cwd: root },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(`${result.stdout}`, /transform-ok:\d+/);
  });

  // 2026-09-07:两班列车 `cutover smoke: egress-health 失败` 根因 —— 旧槽 service 与 .socket
  // 一条 `stop --no-block` 下去,Requires= 让 socket 的 stop 排在 service drain(≤31min)之后,
  // 期间 .socket 仍持有 reuseport 组里一个没人 accept 的 listener,约一半新连接被黑洞。
  // 契约:先阻塞关旧 .socket(ignore-dependencies),再 --no-block 停 service;翻转末尾断言
  // 共享口无孤儿 listener;smoke 的 egress-health 有界重试。deploy 与 watch 两处同语义。
  test("egress slot flip closes the old .socket before draining its service (no reuseport black hole)", () => {
    const src = deploy();
    const flip = src.match(/^egress_slot_flip\(\) \{([\s\S]*?)\n\}/m)?.[1] ?? "";
    assert.ok(flip.length > 0, "egress_slot_flip 函数缺失");
    assert.doesNotMatch(
      flip,
      /systemctl stop --no-block "\$old_sock" "\$old_svc"/,
      "旧槽 socket+service 不得一条 --no-block 合停:socket 会等 service drain 完才关",
    );
    const sockStop = flip.indexOf('systemctl stop --job-mode=ignore-dependencies "$old_sock"');
    const svcStop = flip.indexOf('systemctl stop --no-block "$old_svc"');
    assert.ok(sockStop > 0, "必须先阻塞关旧 .socket(ignore-dependencies)");
    assert.ok(svcStop > sockStop, "旧 service 的 --no-block stop 必须在 .socket 关闭之后");
    assert.ok(flip.indexOf("egress_assert_no_orphan_listener") > svcStop, "翻转末尾必须断言无孤儿 listener");
    assert.match(src, /^egress_assert_no_orphan_listener\(\) \{/m);
    const smoke = src.match(/^cutover_smoke_against_release\(\) \{([\s\S]*?)\n\}/m)?.[1] ?? "";
    assert.match(smoke, /for i in \$\(seq 1 5\); do\n\s*eg="\$\(curl[^\n]*egress-health/, "egress-health 需有界重试");

    const watch = readFileSync(path.join(root, "scripts/v5-selfhost-watch.sh"), "utf8");
    const wflip = watch.match(/^restart_egress_for_live\(\) \{([\s\S]*?)\n\}/m)?.[1] ?? "";
    const wSock = wflip.indexOf("systemctl stop --job-mode=ignore-dependencies");
    const wSvc = wflip.indexOf("systemctl stop --no-block");
    assert.ok(wSock > 0 && wSvc > wSock, "watch.sh 槽翻转须与 deploy 同序:先关旧 .socket 再 --no-block 停 service");
    assert.doesNotMatch(wflip, /stop --no-block "\$\{WATCH_EGRESS_SLOT_TPL\/@\.service\/@\$cur\.socket\}"/);
  });
});

// OCV5-161 fail-closed: ss 失败/空/无效集合不得当「零孤儿」成功;watch 关旧 .socket
// 失败不得继续 stop service,也不得继续 restart master。测真实抽出的函数 + PATH fixture,
// 不改上面已有契约断言。
function extractBashFunction(src: string, name: string): string {
  const start = src.search(new RegExp(`^${name}\\(\\) \\{`, "m"));
  if (start < 0) throw new Error(`function ${name} not found`);
  const rest = src.slice(start);
  const end = rest.search(/\n\}\n/);
  if (end < 0) throw new Error(`function ${name} closing brace not found`);
  return rest.slice(0, end + 2);
}

function withTempDir(prefix: string, fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeExec(file: string, body: string): void {
  writeFileSync(file, body, { mode: 0o755 });
}

function runBash(script: string, env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> {
  return spawnSync("bash", ["-c", `set -Eeuo pipefail\n${script}`], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

const NODE_LISTEN = 'LISTEN 0      4096       172.31.0.1:18892      0.0.0.0:*    users:(("node",pid=4242,fd=20))';
const SYSTEMD_BIND_LISTEN = 'LISTEN 0      4096       172.31.0.1:18892      0.0.0.0:*    users:(("systemd",pid=1,fd=23))';
const SYSTEMD_STAR_LISTEN = 'LISTEN 0      4096                 *:18892            0.0.0.0:*    users:(("systemd",pid=1,fd=23))';
const NODE_AND_SYSTEMD_SAME = 'LISTEN 0      4096       172.31.0.1:18892      0.0.0.0:*    users:(("node",pid=4242,fd=20),("systemd",pid=1,fd=80))';
const SYSTEMD_AND_NODE_SAME = 'LISTEN 0      4096       172.31.0.1:18892      0.0.0.0:*    users:(("systemd",pid=1,fd=80),("node",pid=4242,fd=20))';

describe("OCV5-161 egress fail-closed behavior", () => {
  test("egress_assert_no_orphan_listener fail-closes ss rc2/empty/malformed/systemd-only/mixed, passes node holders", () => {
    const fn = extractBashFunction(deploy(), "egress_assert_no_orphan_listener");
    const cases: Array<{ name: string; rc: string; out: string; wantOk: boolean }> = [
      { name: "ss-rc2", rc: "2", out: "", wantOk: false },
      { name: "empty", rc: "0", out: "", wantOk: false },
      { name: "malformed", rc: "0", out: "not-a-listener-table\n", wantOk: false },
      { name: "systemd-only", rc: "0", out: `${SYSTEMD_STAR_LISTEN}\n`, wantOk: false },
      { name: "node", rc: "0", out: `${NODE_LISTEN}\n`, wantOk: true },
      { name: "node+systemd-same-line", rc: "0", out: `${NODE_AND_SYSTEMD_SAME}\n`, wantOk: true },
      { name: "systemd+node-same-line", rc: "0", out: `${SYSTEMD_AND_NODE_SAME}\n`, wantOk: true },
      { name: "mixed-orphan", rc: "0", out: `${NODE_LISTEN}\n${SYSTEMD_STAR_LISTEN}\n`, wantOk: false },
      { name: "systemd-on-bind", rc: "0", out: `${SYSTEMD_BIND_LISTEN}\n`, wantOk: false },
    ];
    withTempDir("ocv5-161-orphan-", (dir) => {
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const outFile = path.join(dir, "ss.out");
      writeExec(
        path.join(bin, "ss"),
        `#!/bin/sh\ncat "\${SS_OUT_FILE}"\nexit "\${SS_RC}"\n`,
      );
      const failed: string[] = [];
      for (const c of cases) {
        writeFileSync(outFile, c.out);
        const got = runBash(
          `${fn}\negress_assert_no_orphan_listener\n`,
          {
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
            SS_OUT_FILE: outFile,
            SS_RC: c.rc,
            V5_EGRESS_BIND: "172.31.0.1",
            V5_EGRESS_PORT: "18892",
          },
        );
        const ok = got.status === 0;
        if (ok !== c.wantOk) {
          failed.push(
            `${c.name}: wantOk=${c.wantOk} got status=${got.status} stdout=${got.stdout} stderr=${got.stderr}`,
          );
        }
        if (!c.wantOk) {
          // 过滤后 zero-orphan 不得当成功:失败路径必须非 0,不能靠 grep -vc 得到 0。
          assert.notEqual(got.status, 0, `${c.name} must fail-closed`);
        }
      }
      assert.equal(failed.join("\n"), "", failed.join("\n"));
    });
  });

  test("restart_egress_for_live: socket stop rc=5 does not call service-stop", () => {
    const fn = extractBashFunction(
      readFileSync(path.join(root, "scripts/v5-selfhost-watch.sh"), "utf8"),
      "restart_egress_for_live",
    );
    withTempDir("ocv5-161-watch-sock-", (dir) => {
      const live = path.join(dir, "live");
      mkdirSync(path.join(live, "deploy/v5-selfhost"), { recursive: true });
      writeFileSync(path.join(live, "deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service"), "# fixture\n");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const log = path.join(dir, "systemctl.log");
      writeFileSync(log, "");
      writeExec(
        path.join(bin, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
if [ "$1" = "is-active" ]; then
  if [ "$2" = "openclaude-v5-selfhost-egress@A.service" ]; then
    echo active
    exit 0
  fi
  echo inactive
  exit 3
fi
if [ "$1" = "stop" ]; then
  case " $* " in
    *" --job-mode=ignore-dependencies "*) exit "\${SOCKET_STOP_RC:-0}" ;;
  esac
  exit 0
fi
exit 0
`,
      );
      writeExec(path.join(bin, "timeout"), "#!/bin/sh\nexit 0\n");
      const got = runBash(
        `wlog() { echo "$*"; }\n${fn}\nrestart_egress_for_live\n`,
        {
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
          SYSTEMCTL_LOG: log,
          SOCKET_STOP_RC: "5",
          WATCH_LIVE: live,
          WATCH_EGRESS_SLOT_TPL: "openclaude-v5-selfhost-egress@.service",
          WATCH_EGRESS_UNIT: "openclaude-v5-selfhost-egress.service",
        },
      );
      const logged = readFileSync(log, "utf8");
      assert.notEqual(got.status, 0, `socket stop rc=5 must fail; status=${got.status} log=${logged} err=${got.stderr}`);
      assert.match(logged, /stop --job-mode=ignore-dependencies openclaude-v5-selfhost-egress@A\.socket/);
      assert.doesNotMatch(logged, /stop --no-block /, "first-step socket failure must not stop the service");
    });
  });

  test("restart_egress_for_live: happy path stops socket then --no-block service", () => {
    const fn = extractBashFunction(
      readFileSync(path.join(root, "scripts/v5-selfhost-watch.sh"), "utf8"),
      "restart_egress_for_live",
    );
    withTempDir("ocv5-161-watch-ok-", (dir) => {
      const live = path.join(dir, "live");
      mkdirSync(path.join(live, "deploy/v5-selfhost"), { recursive: true });
      writeFileSync(path.join(live, "deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service"), "# fixture\n");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const log = path.join(dir, "systemctl.log");
      writeFileSync(log, "");
      writeExec(
        path.join(bin, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
if [ "$1" = "is-active" ]; then
  if [ "$2" = "openclaude-v5-selfhost-egress@A.service" ]; then
    echo active
    exit 0
  fi
  echo inactive
  exit 3
fi
exit 0
`,
      );
      writeExec(path.join(bin, "timeout"), "#!/bin/sh\nexit 0\n");
      const got = runBash(
        `wlog() { echo "$*"; }\n${fn}\nrestart_egress_for_live\n`,
        {
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
          SYSTEMCTL_LOG: log,
          WATCH_LIVE: live,
          WATCH_EGRESS_SLOT_TPL: "openclaude-v5-selfhost-egress@.service",
          WATCH_EGRESS_UNIT: "openclaude-v5-selfhost-egress.service",
        },
      );
      const logged = readFileSync(log, "utf8");
      assert.equal(got.status, 0, `happy path rc; status=${got.status} log=${logged} err=${got.stderr}`);
      const sock = logged.indexOf("stop --job-mode=ignore-dependencies openclaude-v5-selfhost-egress@A.socket");
      const svc = logged.indexOf("stop --no-block openclaude-v5-selfhost-egress@A.service");
      assert.ok(sock >= 0, `missing socket stop: ${logged}`);
      assert.ok(svc > sock, `service stop must follow socket stop: ${logged}`);
    });
  });

  test("tier1_rollback: restart_egress_for_live failure does not restart master", () => {
    const watch = readFileSync(path.join(root, "scripts/v5-selfhost-watch.sh"), "utf8");
    withTempDir("ocv5-161-tier1-", (dir) => {
      // Source exact production bytes from a private directory: its main guard
      // suppresses dispatch and there is no installed watch.env beside it.
      const watchScript = path.join(dir, "watch.sh");
      writeExec(watchScript, watch);
      const live = path.join(dir, "live");
      mkdirSync(path.join(live, "deploy/v5-selfhost"), { recursive: true });
      writeFileSync(path.join(live, "deploy/v5-selfhost/openclaude-v5-selfhost-egress@.service"), "# fixture\n");
      const bin = path.join(dir, "bin");
      mkdirSync(bin);
      const log = path.join(dir, "systemctl.log");
      writeFileSync(log, "");
      writeExec(
        path.join(bin, "systemctl"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"
if [ "$1" = "is-active" ]; then
  if [ "$2" = "openclaude-v5-selfhost-egress@A.service" ]; then
    echo active
    exit 0
  fi
  echo inactive
  exit 3
fi
if [ "$1" = "stop" ]; then
  case " $* " in
    *" --job-mode=ignore-dependencies "*) exit "\${SOCKET_STOP_RC:-0}" ;;
  esac
  exit 0
fi
exit 0
`,
      );
      writeExec(path.join(bin, "timeout"), "#!/bin/sh\nexit 0\n");
      const got = runBash(
        [
          'source "$WATCH_POLICY_SOURCE"',
          // This egress fixture has no CC5 deployment; real pending/owner
          // guard behavior is covered by the dedicated activation suites.
          "cc5_activation_recovery_safe() { return 0; }",
          "prev_release_is_valid() { return 0; }",
          "is_true_dry() { return 1; }",
          'wlog() { echo "$*"; }',
          "write_grace() { :; }",
          "atomic_flip_live() { :; }",
          "tier1_rollback",
        ].join("\n"),
        {
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
          SYSTEMCTL_LOG: log,
          WATCH_POLICY_SOURCE: watchScript,
          OC_V5_RELEASE_POLICY_CONTEXT: path.join(dir, "policy", "unresolved.json"),
          WATCH_LOCK: path.join(dir, "deploy.lock"),
          WATCH_RUN_DIR: path.join(dir, "run"),
          WATCH_MAINT: path.join(dir, "planned-maintenance"),
          WATCH_GRACE: path.join(dir, "cutover-grace"),
          WATCH_FAIL_COUNT: path.join(dir, "fail-count"),
          WATCH_DISARM: path.join(dir, "watch-disarmed"),
          WATCH_LOG: path.join(dir, "watch.log"),
          WATCH_RESTORE: path.join(dir, "restore.sh"),
          WATCH_BACKUP_CURRENT: path.join(dir, "unit-backups", "current"),
          WATCH_MANUAL_RECOVERY: path.join(dir, "manual-recovery"),
          WATCH_STATUS: path.join(dir, "watch-status"),
          WATCH_NOTIFY_STATE: path.join(dir, "notify-state"),
          WATCH_INSTALLED_BIN: watchScript,
          WATCH_PG_BACKUP_STATUS: path.join(dir, "pg-backup-status.json"),
          WATCH_DISK_PATH: dir,
          WATCH_ALERT_BIN: "",
          WATCH_MASTER_URL: "http://127.0.0.1:1/fixture-master",
          WATCH_EGRESS_URL: "http://127.0.0.1:1/fixture-egress",
          SOCKET_STOP_RC: "5",
          WATCH_DRY: "0",
          WATCH_SKIP_ACTIONS: "0",
          WATCH_RELEASES_ROOT: dir,
          WATCH_LIVE: live,
          WATCH_EGRESS_SLOT_TPL: "openclaude-v5-selfhost-egress@.service",
          WATCH_EGRESS_UNIT: "openclaude-v5-selfhost-egress.service",
          WATCH_MASTER_UNIT: "openclaude-v5-selfhost.service",
        },
      );
      const logged = readFileSync(log, "utf8");
      assert.equal(got.status, 1, `egress failure must propagate through the protected entry; status=${got.status} log=${logged} err=${got.stderr}`);
      assert.match(logged, /stop --job-mode=ignore-dependencies openclaude-v5-selfhost-egress@A\.socket/);
      assert.doesNotMatch(logged, /stop --no-block /, `must not drain service after socket fail: ${logged}`);
      assert.doesNotMatch(logged, /restart openclaude-v5-selfhost\.service/, `must not restart master: ${logged}`);
    });
  });
});
describe("post-cutover retention rollback survivor handoff", () => {
  test("cutover-survivor.sh --disarm-for-rollback refuses armed phase and releases transient units in verifying without writing committed marker", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-surv-rb-handoff-"));
    try {
      const state = path.join(dir, "cutover-survivor.state");
      const committed = path.join(dir, "cutover-survivor.committed");
      const bin = path.join(dir, "bin");
      const scLog = path.join(dir, "systemctl.log");
      mkdirSync(bin, { recursive: true });
      const fakeSc = path.join(bin, "systemctl");
      writeFileSync(fakeSc, `#!/usr/bin/env bash\nprintf '%s\n' "$*" >> ${JSON.stringify(scLog)}\nexit 0\n`);
      chmodSync(fakeSc, 0o755);

      const script = path.join(root, "scripts/v5-selfhost-cutover-survivor.sh");
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        SURVIVOR_STATE: state,
        SURVIVOR_COMMITTED: committed,
      };

      // Refuses non-verifying phase (fail-closed)
      writeFileSync(state, "phase=armed\nexecutor_pid=999999\nbackup_dir=/tmp/b\narmed_at=now\n");
      const denied = spawnSync("bash", [script, "--disarm-for-rollback"], { env, encoding: "utf8" });
      assert.notEqual(denied.status, 0, "must refuse --disarm-for-rollback in armed phase");
      assert.equal(existsSync(committed), false);

      // Succeeds in verifying phase, stops watch/timeout units, and NEVER writes committed marker
      writeFileSync(state, "phase=verifying\nexecutor_pid=999999\nbackup_dir=/tmp/b\narmed_at=now\n");
      const ok = spawnSync("bash", [script, "--disarm-for-rollback"], { env, encoding: "utf8" });
      assert.equal(ok.status, 0, `expected 0, got ${ok.status}: ${ok.stderr}`);
      assert.equal(existsSync(committed), false, "--disarm-for-rollback must NOT write committed marker");
      const calls = readFileSync(scLog, "utf8");
      assert.match(calls, /stop openclaude-v5-selfhost-cutover-watch\.service/);
      assert.match(calls, /stop openclaude-v5-selfhost-cutover-timeout\.timer/);
      assert.match(calls, /reset-failed openclaude-v5-selfhost-cutover-watch\.service/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v5_selfhost_post_cutover_retention_gate releases parent survivor before triggering official rollback", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-ret-handoff-order-"));
    try {
      const trace = path.join(dir, "trace.log");
      const runner = path.join(dir, "run-retention.sh");
      const fakeSurv = path.join(dir, "fake-survivor.sh");
      const state = path.join(dir, "survivor.state");
      const committed = path.join(dir, "survivor.committed");

      writeFileSync(runner, "#!/usr/bin/env bash\nexit 1\n");
      chmodSync(runner, 0o755);
      writeFileSync(
        fakeSurv,
        `#!/usr/bin/env bash\nprintf 'survivor:%s\n' "$*" >> ${JSON.stringify(trace)}\nexit 0\n`,
      );
      chmodSync(fakeSurv, 0o755);
      writeFileSync(state, "phase=verifying\n");

      const tg = path.join(root, "scripts/lib/v5-selfhost-train-guards.sh");
      const run = spawnSync(
        "bash",
        [
          "-c",
          [
            `source ${JSON.stringify(tg)}`,
            "CUTOVER_SURVIVOR_ARMED=1",
            `SURVIVOR_STATE=${JSON.stringify(state)}`,
            `SURVIVOR_COMMITTED=${JSON.stringify(committed)}`,
            `OC_V5_RETENTION_RUNNER=${JSON.stringify(runner)}`,
            "OC_V5_RETENTION_ENABLED=1",
            "OC_V5_RETENTION_SETTLE_SEC=0",
            "OC_V5_RETENTION_HEALTHZ_ATTEMPTS=1",
            `OC_V5_RETENTION_ROLLBACK_CMD=${JSON.stringify(`printf 'rollback\\n' >> ${trace}; exit 1`)}`,
            `cutover_survivor_script() { printf '%s\\n' ${JSON.stringify(fakeSurv)}; }`,
            `curl() { printf '200'; }`,
            "v5_selfhost_notify_governor_breaker() { :; }",
            "v5_selfhost_post_cutover_retention_gate /tmp/rel-new 1111111111111111111111111111111111111111 || true",
          ].join("\n"),
        ],
        { encoding: "utf8" },
      );
      assert.equal(run.status, 0, run.stderr);
      const events = readFileSync(trace, "utf8").trim().split("\n");
      assert.deepEqual(events, ["survivor:--disarm-for-rollback", "rollback"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OCV5-1120 cutover compensate-failed & arm_via_systemd pre-cleanup", () => {
  test("arm_via_systemd cleans up residual transient units before systemd-run", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-surv-arm-clean-"));
    try {
      const bin = path.join(dir, "bin");
      const trace = path.join(dir, "calls.log");
      const state = path.join(dir, "survivor.state");
      const committed = path.join(dir, "survivor.committed");
      mkdirSync(bin, { recursive: true });
      writeExec(
        path.join(bin, "systemctl"),
        `#!/usr/bin/env bash
printf 'systemctl:%s\\n' "$*" >> ${JSON.stringify(trace)}
if [[ "$1" == "show" ]]; then
  printf 'not-found\\n'
fi
exit 0
`,
      );
      writeExec(
        path.join(bin, "systemd-run"),
        `#!/usr/bin/env bash
printf 'systemd-run:%s\\n' "$*" >> ${JSON.stringify(trace)}
exit 0
`,
      );
      const script = path.join(root, "scripts/v5-selfhost-cutover-survivor.sh");
      const res = spawnSync("bash", [script, "--arm", "999999", path.join(dir, "backup")], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SURVIVOR_STATE: state,
          SURVIVOR_COMMITTED: committed,
        },
      });
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const lines = readFileSync(trace, "utf8").trim().split("\n");
      const stopIdx = lines.findIndex((l) => l.startsWith("systemctl:stop openclaude-v5-selfhost-cutover-watch.service"));
      const resetIdx = lines.findIndex((l) => l.startsWith("systemctl:reset-failed openclaude-v5-selfhost-cutover-watch.service"));
      const runIdx = lines.findIndex((l) => l.startsWith("systemd-run:--unit=openclaude-v5-selfhost-cutover-watch"));
      assert.ok(stopIdx >= 0, "must stop residual watch unit before arm");
      assert.ok(resetIdx > stopIdx, "must reset-failed residual units before arm");
      assert.ok(runIdx > resetIdx, "systemd-run must happen after cleanup");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cutover-survivor.sh --disarm-compensate-failed refuses non-compensate-failed and never writes committed marker", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-surv-comp-fail-"));
    try {
      const state = path.join(dir, "cutover-survivor.state");
      const committed = path.join(dir, "cutover-survivor.committed");
      const bin = path.join(dir, "bin");
      const scLog = path.join(dir, "systemctl.log");
      mkdirSync(bin, { recursive: true });
      writeExec(
        path.join(bin, "systemctl"),
        `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(scLog)}
if [[ "$1" == "show" ]]; then printf 'not-found\\n'; fi
exit 0
`,
      );
      const script = path.join(root, "scripts/v5-selfhost-cutover-survivor.sh");
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        SURVIVOR_STATE: state,
        SURVIVOR_COMMITTED: committed,
      };
      writeFileSync(state, "phase=armed\nexecutor_pid=999999\nbackup_dir=/tmp/b\narmed_at=now\n");
      const denied = spawnSync("bash", [script, "--disarm-compensate-failed"], { env, encoding: "utf8" });
      assert.notEqual(denied.status, 0);
      assert.equal(existsSync(committed), false);

      writeFileSync(state, "phase=compensate-failed\nexecutor_pid=999999\nbackup_dir=/tmp/b\narmed_at=now\n");
      const ok = spawnSync("bash", [script, "--disarm-compensate-failed"], { env, encoding: "utf8" });
      assert.equal(ok.status, 0, ok.stderr + ok.stdout);
      assert.equal(existsSync(committed), false, "--disarm-compensate-failed must NEVER write committed marker");
      const calls = readFileSync(scLog, "utf8");
      assert.match(calls, /stop openclaude-v5-selfhost-cutover-watch\.service/);
      assert.match(calls, /stop openclaude-v5-selfhost-cutover-timeout\.timer/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cutover_compensate on rb_rc!=0 writes manual-recovery-required and phase=compensate-failed before --disarm-compensate-failed (never --disarm)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-comp-order-"));
    try {
      const deploySrc = deploy();
      const fnDisarm = extractBashFunction(deploySrc, "cutover_disarm_survivor");
      const fnDisarmComp = extractBashFunction(deploySrc, "cutover_disarm_compensate_failed");
      const fnPersist = extractBashFunction(deploySrc, "cutover_persist_phase");
      const fnComp = extractBashFunction(deploySrc, "cutover_compensate");

      const trace = path.join(dir, "trace.log");
      const surv = path.join(dir, "survivor.sh");
      const state = path.join(dir, "survivor.state");
      const committed = path.join(dir, "survivor.committed");
      const relRoot = path.join(dir, "releases");
      mkdirSync(relRoot, { recursive: true });
      writeFileSync(state, "phase=symlink-flipped\nexecutor_pid=999\nbackup_dir=/tmp/b\narmed_at=now\n");
      writeExec(
        surv,
        `#!/usr/bin/env bash
printf 'survivor:%s:marker=%s:state_phase=%s\\n' "$*" "$( [[ -e ${JSON.stringify(path.join(relRoot, ".manual-recovery-required"))} ]] && echo 1 || echo 0 )" "$(sed -n 's/^phase=//p' ${JSON.stringify(state)})" >> ${JSON.stringify(trace)}
if [[ "$1" == "--set-phase" ]]; then
  sed -i "s/^phase=.*/phase=$2/" ${JSON.stringify(state)}
fi
exit 0
`,
      );
      const res = runBash(
        [
          `MASTER_RELEASES_ROOT=${JSON.stringify(relRoot)}`,
          `SURVIVOR_STATE=${JSON.stringify(state)}`,
          `SURVIVOR_COMMITTED=${JSON.stringify(committed)}`,
          "CUTOVER_SURVIVOR_ARMED=1",
          "CUTOVER_MUTATED=1",
          "CUTOVER_REL=rel-new",
          "CUTOVER_BACKUP=/tmp/backup",
          "CUTOVER_PHASE=symlink-flipped",
          "CUTOVER_RECOVERY_REQUIRED=0",
          "cutover_clog() { :; }",
          "tsum_mark() { :; }",
          "release_policy_enabled() { return 1; }",
          "release_policy_guard_owner() { return 0; }",
          `cutover_survivor_script() { printf '%s\\n' ${JSON.stringify(surv)}; }`,
          "cutover_rollback_inplace() { return 1; }",
          fnDisarm,
          fnDisarmComp,
          fnPersist,
          fnComp,
          'cutover_compensate "joint-activate" || true',
        ].join("\n"),
        {},
      );
      assert.equal(res.status, 0, res.stderr + res.stdout);
      assert.equal(existsSync(committed), false, "must NOT write committed marker on failed compensation");
      assert.equal(existsSync(path.join(relRoot, ".manual-recovery-required")), true, "must write .manual-recovery-required");
      const events = readFileSync(trace, "utf8").trim().split("\n");
      assert.equal(events.some((e) => e.includes("--disarm:")), false, "must NEVER call --disarm when rb_rc != 0");
      const compDisarm = events.find((e) => e.includes("--disarm-compensate-failed:"));
      assert.ok(compDisarm, "must call --disarm-compensate-failed");
      assert.match(compDisarm, /marker=1:state_phase=compensate-failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cc5_activation_extra_revert in legacy mode atomically flips MASTER_LIVE_LINK back to previous", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "v5-cc5-legacy-rev-"));
    try {
      const trace = path.join(dir, "trace.log");
      const cc5Lib = path.join(root, "scripts/lib/v5-selfhost-cc5-activation.sh");
      const res = runBash(
        [
          `SCRIPT_DIR=${JSON.stringify(path.join(root, "scripts"))}`,
          `MASTER_LIVE_LINK=${JSON.stringify(path.join(dir, "live"))}`,
          `source ${JSON.stringify(cc5Lib)}`,
          "release_policy_enabled() { return 1; }",
          `cc5_activation_revert() { printf 'cc5_revert\\n' >> ${JSON.stringify(trace)}; }`,
          `atomic_flip_live_symlink() { printf 'flip:%s\\n' "$1" >> ${JSON.stringify(trace)}; }`,
          `oc_hotcfg_fsync_path() { printf 'fsync:%s\\n' "$1" >> ${JSON.stringify(trace)}; }`,
          "cc5_activation_extra_revert /opt/openclaude/releases/rel-prev",
        ].join("\n"),
        {},
      );
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const events = readFileSync(trace, "utf8").trim().split("\n");
      assert.deepEqual(events, [
        "cc5_revert",
        "flip:/opt/openclaude/releases/rel-prev",
        `fsync:${dir}`,
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
