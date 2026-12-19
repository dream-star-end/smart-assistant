/** Box runner follow-up, fresh ~/.claude/projects staging, and Sand relay installer proofs. */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Api, BoxRequest, PrelaunchIdentity } from "../boxIncidentProofFixture.js";
import { type BoxProofContext, fail } from "./context.js";

/** INC-20261005-BOX-CC-FOLLOWUP-TURN: SubprocessRunner keeps the same box process across turns
 *  and lease renewals instead of recycling it like the engine=ccb proxy lane. (The retired
 *  cursorBoxCcBridge stdio transport was removed in Phase 1 retirement.) */
export async function proveBoxCliFollowUpTurn(ctx: BoxProofContext, api: Api): Promise<string> {
  const { cleanups } = ctx;
  const descriptor = {
    canonicalModel: "box-claude-opus-5-5",
    contextWindow: 200_000,
    capabilityZero: true,
    supportsThinking: true,
    supportsVision: true,
    supportedEfforts: [],
  };
  const turn = (lease: string) => ({
    authorityEnvelope: `authority-${lease}`,
    leaseEnvelope: lease,
    executionDescriptor: descriptor,
  });
  const sleeper = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  cleanups.add(() => {
    try {
      process.kill(-sleeper.pid!, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  });
  const written: string[] = [];
  let stdinEnded = false;
  const child = Object.assign(new EventEmitter(), {
    pid: sleeper.pid,
    exitCode: null,
    signalCode: null,
    stdin: Object.assign(new EventEmitter(), {
      writable: true,
      end: () => {
        stdinEnded = true;
      },
      write: (line: string, done?: (error?: Error | null) => void) => {
        written.push(line);
        done?.(null);
        return true;
      },
    }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: () => true,
  });
  const runner = api.boxCli.runner({
    sessionKey: "agent:main:webchat:dm:ocv5-315",
    agentId: "main",
    agentBaseDir: api.home,
    model: "box-claude-opus-5-5",
    config: {},
    harness: "official-cc",
    boxResidentCc: true,
  });
  Object.assign(runner, { proc: child, closed: false, spawnedExecutionDescriptor: descriptor });
  await runner.submit("first", undefined, turn("lease-1"), "turn-1");
  await runner.updateTurnLease("lease-1-renewed");
  await runner.submit("second", undefined, turn("lease-2"), "turn-2");
  if ((runner as unknown as { proc: unknown }).proc !== child || stdinEnded || written.length !== 2) {
    fail(`FOLLOWUP_TURN_RECYCLED_BOX_PROCESS_${written.length}_${stdinEnded}`);
  }
  return "[ocv5-315-box-cli-follow-up-turn] PASS — follow-up turns reuse the box runner without recycling";
}

/** INC-20261004-BOX-FRESH-PROJECTS-DIR. Selfhost v5-5ef67b4d8: a newly added account's Box had ~/.claude but no
 * ~/.claude/projects (its Claude had never persisted a session). Every turn with history stages the session
 * snapshot under that directory, so prelaunch INIT failed with BOX_EXEC_REMOTE_EXIT before Claude started.
 * The product's own bootstrap, INIT, stage and cleanup requests run here against such a home directory. */
export function proveFreshProjectsDir(ctx: BoxProofContext, api: Api): string {
  const { cleanups } = ctx;
  const execute = (request: BoxRequest) => {
    if (request.args.some((arg) => Buffer.byteLength(arg) >= 70_000)) fail("FRESH_PROJECTS_ARG_TOO_LARGE");
    return spawnSync(request.command, request.args, {
      cwd: request.cwd,
      env: request.environment,
      encoding: "utf8",
      timeout: 7_000,
      maxBuffer: 128 * 1024,
    });
  };
  const sha = (raw: Buffer) => createHash("sha256").update(raw).digest("hex");
  /** A Box home that exists only under /tmp: the requests are sent with their paths moved there. */
  const boxHome = () => {
    const home = `/tmp/ocv5-310-box-home-${randomBytes(8).toString("hex")}`;
    const projects = `${home}/.claude/projects`;
    const at = (suffix: string) => `('tmp','${home.slice("/tmp/".length)}','.claude'${suffix})`;
    const relocate = (request: BoxRequest): BoxRequest => ({
      ...request,
      args: request.args.map((arg) =>
        arg
          .replaceAll("/home/box/.claude/projects", projects)
          .replaceAll("('home','box','.claude','projects')", at(",'projects'"))
          .replaceAll("('home','box','.claude')", at("")),
      ),
    });
    cleanups.add(() => rmSync(home, { recursive: true, force: true }));
    return { home, projects, relocate };
  };
  const identity = (): PrelaunchIdentity => {
    const runNonce = randomBytes(12).toString("hex");
    for (const kind of ["stage", "run"]) {
      cleanups.add(() => rmSync(`/tmp/ocv5-289-${kind}-${runNonce}`, { recursive: true, force: true }));
    }
    return {
      runNonce,
      leaseEpoch: randomBytes(16).toString("hex"),
      controlId: randomBytes(16).toString("hex"),
      accountId: "25",
    };
  };
  const sid = "12345678-1234-4123-8123-123456789abc";
  const snapshot = Buffer.from("synthetic-history\n");

  // the guarded launch path: bootstrap, INIT, staged history, cleanup
  const fresh = boxHome();
  mkdirSync(`${fresh.home}/.claude`, { recursive: true, mode: 0o755 });
  const who = identity();
  const cwd = `/tmp/ocv5-289-run-${who.runNonce}`;
  const project = `/home/box/.claude/projects/-tmp-ocv5-289-run-${who.runNonce}`;
  const staged = `${fresh.projects}/-tmp-ocv5-289-run-${who.runNonce}`;
  const boot = execute(fresh.relocate(api.prelaunch.bootstrap(who)));
  if (boot.status !== 0) fail(`FRESH_PROJECTS_BOOTSTRAP_${boot.status}`);
  const receipt = api.prelaunch.parse(boot.stdout, who);
  if (!existsSync(fresh.projects) || (statSync(fresh.projects).mode & 0o777) !== 0o700) fail("FRESH_PROJECTS_DIR_NOT_CREATED");
  const init = execute(fresh.relocate(api.prelaunch.init(receipt, project)));
  if (init.status !== 0 || init.stdout.trim() !== "ready") fail(`FRESH_PROJECTS_INIT_${init.status}`);
  const plan = api.stageFiles({ cwd, project, files: [{ path: `${project}/${sid}.jsonl`, raw: snapshot, hash: sha(snapshot) }] });
  for (const step of plan.requests.slice(1)) {
    const result = execute(fresh.relocate(api.prelaunch.guard(fresh.relocate(step), receipt)));
    if (result.status !== 0) fail(`FRESH_PROJECTS_STAGE_${result.status}`);
  }
  if (!readFileSync(`${staged}/${sid}.jsonl`).equals(snapshot)) fail("FRESH_PROJECTS_HISTORY_NOT_STAGED");
  const clean = execute(fresh.relocate(api.prelaunch.cleanup(receipt)));
  if (clean.status !== 0 || clean.stdout.trim() !== `cleaned:${receipt.identityHash}` || existsSync(staged) || !existsSync(fresh.projects)) {
    fail(`FRESH_PROJECTS_CLEANUP_${clean.status}`);
  }

  // the text path: its stage INIT creates the same one parent directory
  const textHome = boxHome();
  mkdirSync(`${textHome.home}/.claude`, { recursive: true, mode: 0o755 });
  const textRun = `/tmp/ocv5-289-run-${randomBytes(12).toString("hex")}`;
  cleanups.add(() => rmSync(textRun, { recursive: true, force: true }));
  const textProject = `/home/box/.claude/projects/${textRun.replaceAll("/", "-")}`;
  const textPlan = api.stageFiles({
    cwd: textRun,
    project: textProject,
    files: [{ path: `${textProject}/${sid}.jsonl`, raw: snapshot, hash: sha(snapshot) }],
  });
  for (const step of textPlan.requests) {
    const result = execute(textHome.relocate(step));
    if (result.status !== 0) fail(`FRESH_PROJECTS_TEXT_STAGE_${result.status}`);
  }
  if (
    !existsSync(textHome.projects) ||
    (statSync(textHome.projects).mode & 0o777) !== 0o700 ||
    !readFileSync(`${textHome.projects}/${textRun.replaceAll("/", "-")}/${sid}.jsonl`).equals(snapshot)
  ) {
    fail("FRESH_PROJECTS_TEXT_HISTORY_NOT_STAGED");
  }

  // what must stay refused: a missing ~/.claude is never created, a symlinked one is never followed
  const bare = boxHome();
  const elsewhere = `${bare.home}-elsewhere`;
  cleanups.add(() => rmSync(elsewhere, { recursive: true, force: true }));
  mkdirSync(bare.home, { mode: 0o700 });
  mkdirSync(elsewhere, { mode: 0o700 });
  const bootstrap = () => {
    const next = identity();
    const run = execute(bare.relocate(api.prelaunch.bootstrap(next)));
    if (run.status !== 0) fail(`FRESH_PROJECTS_BARE_BOOTSTRAP_${run.status}`);
    return api.prelaunch.parse(run.stdout, next);
  };
  bootstrap();
  if (existsSync(`${bare.home}/.claude`)) fail("FRESH_PROJECTS_CREATED_CLAUDE_HOME");
  symlinkSync(elsewhere, `${bare.home}/.claude`);
  const linked = bootstrap();
  const refused = execute(bare.relocate(api.prelaunch.init(linked, `/home/box/.claude/projects/-tmp-ocv5-289-run-${linked.runNonce}`)));
  if (existsSync(`${elsewhere}/projects`) || refused.status === 0) fail("FRESH_PROJECTS_FOLLOWED_SYMLINK");
  return "[ocv5-310-fresh-projects-dir] PASS — history stages on a Box whose Claude has no projects directory yet";
}

/** INC-20261005-SAND-INSTALL-RESEND. Selfhost: the relay installer failed inside the Box of account 25 every
 * time (the Box host layout is newer than the installer). The Box accepted the prompt, no capability appeared
 * within 15 minutes, and the coordinator sent the same installer again under a new nonce, more than a hundred
 * times; the user saw the same error in the Box app over and over. The real coordinator runs here against a
 * Box gateway that accepts the prompt and never gains the capability. */
export async function proveSandInstallNotResent(ctx: BoxProofContext, api: Api): Promise<string> {
  const { cleanups } = ctx;
  const dir = mkdtempSync(join(tmpdir(), "ocv5-314-sand-"));
  cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  const token = `x.${Buffer.from(JSON.stringify({ type: "session", sub: "ocv5-314-principal", exp: 2_000_000_000 })).toString("base64url")}.y`;
  const moduleHash = "d".repeat(64);
  const box = { creates: 0, sends: 0, pid: 321, installed: false };
  const agents: unknown[] = [];
  let base = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      const answer = (value: unknown, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (path.endsWith("GetSandBoxRunState")) return answer({ state: "SAND_BOX_RUN_STATE_RUNNING" });
      if (path.endsWith("EnsureSandBox")) return answer({ gatewayUrl: `${base}/box`, gatewayToken: "GATE", networkToken: "NET" });
      if (path.endsWith("/health")) return answer({ ok: true, pid: box.pid, isBusy: false });
      if (path.endsWith("InferenceService/Stream")) {
        return box.installed
          ? answer({
              protocol: "oc-sand-relay-v2",
              moduleSha256: moduleHash,
              nonce: req.headers["x-oc-sand-box-probe-nonce"],
              active: 0,
              maxConcurrent: 4,
            })
          : answer({}, 404);
      }
      if (path.endsWith("/listAgents")) return answer(agents);
      if (path.endsWith("/createAgent")) {
        box.creates++;
        agents.push({
          id: "owned-maintenance-bot",
          isRunning: false,
          description: (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { description?: string }).description,
        });
        return answer({ agent: { id: "owned-maintenance-bot" }, transcript: [] });
      }
      // the Box takes the prompt; the installer then fails inside it, which the coordinator cannot see
      if (path.endsWith("/sendPrompt")) {
        box.sends++;
        return answer({ accepted: true });
      }
      return answer({}, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.add(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") fail("SAND_BOX_ENDPOINT");
  base = `http://127.0.0.1:${address.port}`;
  let now = Date.now();
  const row = { id: 1n, provider: "cursor", status: "active", cursor_sand_enabled: true, runtime_channel: "v5" };
  const coordinator = api.sand.coordinator({
    authDir: dir,
    moduleHash,
    listAccounts: async () => [row],
    getAccount: async () => row,
    getTokenSnapshot: async () => ({
      id: 1n,
      token: Buffer.from(token),
      refresh: null,
      credential_kind: "session",
      machine_id: "a".repeat(32),
      expires_at: null,
    }),
    clientFor: async () => ({ client: api.sand.client({ fetchImpl: fetch, apiBase: base, allowTestLoopback: true }) }),
    installerPrompt: () => "synthetic deterministic installer",
    onChange: () => {},
    now: () => now,
  });
  cleanups.add(() => coordinator.stop());
  const operation = () => Object.values(api.sand.state(dir).operations)[0];
  const seen = () => `${box.creates}/${box.sends}/${operation()?.phase}/${operation()?.errorCode ?? ""}`;
  await coordinator.tick();
  if (seen() !== "1/1/submitted/" || operation()?.hostPid !== 321) fail(`SAND_INSTALL_FIRST_${seen()}`);
  // four more stale windows on the same Box host process: the incident sent the installer in each of them
  for (let i = 0; i < 4; i++) {
    now += 15 * 60_000 + 1;
    await coordinator.tick();
  }
  if (seen() !== "1/1/error/INSTALL_UNCONFIRMED") fail(`SAND_INSTALL_RESENT_${seen()}`);
  const account = api.sand.state(dir).accounts["1"];
  if (account?.phase !== "error" || account.errorCode !== "INSTALL_UNCONFIRMED") fail("SAND_INSTALL_ACCOUNT_STATE");
  // a restarted Box host has not seen the installer: it gets one attempt, and again only one
  box.pid = 322;
  now += 60_001;
  await coordinator.tick();
  if (seen() !== "1/2/submitted/" || operation()?.hostPid !== 322) fail(`SAND_INSTALL_AFTER_RESTART_${seen()}`);
  for (let i = 0; i < 3; i++) {
    now += 15 * 60_000 + 1;
    await coordinator.tick();
  }
  if (box.sends !== 2 || operation()?.phase !== "error") fail(`SAND_INSTALL_RESENT_AFTER_RESTART_${seen()}`);
  // the capability probe still decides readiness after the error
  box.installed = true;
  now += 60_001;
  await coordinator.tick();
  if (api.sand.state(dir).accounts["1"]?.phase !== "ready" || box.sends !== 2 || box.creates !== 1) {
    fail(`SAND_INSTALL_READY_${seen()}`);
  }
  await coordinator.stop();
  return "[ocv5-314-sand-install-resend] PASS — an installer the Box accepted is not sent again to the same Box host process";
}

/** The real relay installer (scripts/cursor-sand-box-relay/installer.py) applied to a copy of a Box host
 * whose gateway auth gate is verbatim from the live host, then that patched host served: who reaches the
 * relay route, and whether re-running is a no-op. */
function sandRelayDir(ctx: BoxProofContext): string {
  return join(ctx.candidate, "scripts/cursor-sand-box-relay");
}

function sandInstall(ctx: BoxProofContext, host: string): { status: number | null; out: string } {
  const relayDir = sandRelayDir(ctx);
  const module = join(relayDir, "relay.cjs");
  const r = spawnSync(
    "python3",
    [
      "-c",
      `import importlib.util,json,pathlib,sys
s=importlib.util.spec_from_file_location('installer',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
try: print(json.dumps(m.install(pathlib.Path(sys.argv[2]),pathlib.Path(sys.argv[3]).read_bytes(),sys.argv[4],'oc-sand-'+'a'*32)))
except Exception as e: print(type(e).__name__+':'+str(e));sys.exit(1)`,
      join(relayDir, "installer.py"),
      host,
      module,
      createHash("sha256").update(readFileSync(module)).digest("hex"),
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function sandPatchedHost(ctx: BoxProofContext, fixture: string, tag: string, relay?: string) {
  const { cleanups } = ctx;
  const relayDir = sandRelayDir(ctx);
  const dir = mkdtempSync(join(tmpdir(), `${tag}-`));
  cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  const host = join(dir, "host-main.cjs");
  writeFileSync(host, readFileSync(join(relayDir, fixture)));
  const first = sandInstall(ctx, host);
  if (first.status !== 0) fail(`SAND_LAYOUT_INSTALL_FAILED_${tag}_${first.out.trim().slice(0, 80)}`);
  const patched = readFileSync(host, "utf8");
  const again = sandInstall(ctx, host);
  if (again.status !== 0 || (JSON.parse(again.out) as { changed?: boolean }).changed !== false) fail(`SAND_LAYOUT_RERUN_${tag}`);
  if (relay !== undefined) writeFileSync(join(dir, "ocv5-197-relay.cjs"), relay);
  const app = createRequire(import.meta.url)(host) as {
    initialize: (input: unknown) => void;
    handleRequest: (deps: unknown, req: unknown, res: unknown) => void;
  };
  app.initialize({ host: { log() {}, environment: { auth: {} } }, onStop() {} });
  const state: { deps: Record<string, unknown> } = {
    deps: { authToken: "TEST_GATE", webAuthnProxyToken: "PROXY_GATE", isWebAuthnProxyCredentialLive: () => true },
  };
  const server: Server = createServer((req, res) => app.handleRequest(state.deps, req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.add(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const relayUrl = `${base}/sand-stream-relay/aiserver.v1.InferenceService/Stream`;
  const probe = {
    "content-type": "application/connect+proto",
    "x-oc-sand-box-probe": "1",
    "x-oc-sand-box-probe-nonce": "b".repeat(32),
  };
  /** Every way in that is not the primary gateway token is refused (401), with or without a configured token. */
  const refusesOthers = async (): Promise<boolean> => {
    for (const auth of [undefined, "Bearer PROXY_GATE", "Bearer wrong"]) {
      for (const method of ["GET", "POST"]) {
        const r = await fetch(relayUrl, {
          method,
          ...(method === "POST" ? { body: "" } : {}),
          headers: auth ? { ...probe, authorization: auth } : probe,
        });
        await r.text();
        if (r.status !== 401) return false;
      }
    }
    return true;
  };
  return { patched, base, relayUrl, probe, state, refusesOthers };
}

// INC-20261007-SAND-INSTALLER-HOST-F95DBFB: Cursor's f95dbfb Box host moved to /opt/sand/sand-host and
// gained a WebAuthn proxy branch in its gateway token gate. The installer still used /home/box/sand-host
// and an AUTH anchor the new gate no longer had (UNSUPPORTED_HOST_LAYOUT), so no account published a
// relay and the Sand pool stayed empty. The installer now finds the host by the expected PID's cwd and
// inserts its route before the proxy branch with its own primary-token check.
export async function proveSandInstallerHostF95dbfb(ctx: BoxProofContext, api: Api): Promise<string> {
  void api;
  const relayDir = sandRelayDir(ctx);
  const host = await sandPatchedHost(ctx, "fixtures/host-f95dbfb.cjs", "inc-20261007-sand-f95dbfb");
  if (host.patched.indexOf("return handleSandStreamRelay(deps, req, res);") > host.patched.indexOf("webAuthnProxyRefusal({")) {
    fail("SAND_F95DBFB_ROUTE_AFTER_PROXY_GATE");
  }
  if (!(await host.refusesOthers())) fail("SAND_F95DBFB_RELAY_OPEN");
  const ok = await fetch(host.relayUrl, { headers: { ...host.probe, authorization: "Bearer TEST_GATE" } });
  const moduleSha = createHash("sha256").update(readFileSync(join(relayDir, "relay.cjs"))).digest("hex");
  if (ok.status !== 200 || ((await ok.json()) as { moduleSha256?: string }).moduleSha256 !== moduleSha) {
    fail("SAND_F95DBFB_RELAY_UNREACHABLE");
  }
  host.state.deps = {};
  const open = await fetch(host.relayUrl, { headers: host.probe });
  await open.text();
  if (open.status !== 401) fail("SAND_F95DBFB_NO_TOKEN_OPEN");
  // the installer's own route gate holds even when the relay module itself checks nothing
  const ungated = await sandPatchedHost(
    ctx,
    "fixtures/host-f95dbfb.cjs",
    "inc-20261007-sand-f95dbfb-ungated",
    'exports.createRelay = () => (deps, req, res) => { res.writeHead(200); res.end("UNGATED_RELAY"); };\n',
  );
  if (!(await ungated.refusesOthers())) fail("SAND_F95DBFB_ROUTE_GATE_MISSING");
  // the host directory is the one the expected host PID runs in, among the known Sand host dirs
  const where = spawnSync(
    "python3",
    [
      "-c",
      `import importlib.util,os,pathlib,sys,json
s=importlib.util.spec_from_file_location('installer',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
print(json.dumps({'dirs':[str(d) for d in m.HOST_DIRS]}))`,
      join(relayDir, "installer.py"),
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  if (!isDeepStrictEqual((JSON.parse(where.stdout || "{}") as { dirs?: unknown }).dirs, ["/opt/sand/sand-host", "/home/box/sand-host"])) {
    fail("SAND_F95DBFB_HOST_DIRS");
  }
  return "[inc-20261007-sand-installer-host-f95dbfb] PASS — the installer patches the f95dbfb host with its relay route before the proxy gate and only the gateway token reaches it";
}

// INC-20261011-SAND-INSTALLER-HOST-F1727E3: the f1727e3 Box host re-bundled the f95dbfb gate with one
// renumbered local (refusal2 → refusal3); the installer found no anchor, account 25 stayed
// INSTALL_UNCONFIRMED and every personal cursor-* / box-claude-* turn failed at credential selection.
// The anchor now tolerates only that numeric suffix; any other change to the gate is still refused.
export async function proveSandInstallerHostF1727e3(ctx: BoxProofContext, api: Api): Promise<string> {
  void api;
  const relayDir = sandRelayDir(ctx);
  const host = await sandPatchedHost(ctx, "fixtures/host-f1727e3.cjs", "inc-20261011-sand-f1727e3");
  if (host.patched.indexOf("return handleSandStreamRelay(deps, req, res);") > host.patched.indexOf("webAuthnProxyRefusal({")) {
    fail("SAND_F1727E3_ROUTE_AFTER_PROXY_GATE");
  }
  if (!(await host.refusesOthers())) fail("SAND_F1727E3_RELAY_OPEN");
  const ok = await fetch(host.relayUrl, { headers: { ...host.probe, authorization: "Bearer TEST_GATE" } });
  await ok.text();
  if (ok.status !== 200) fail("SAND_F1727E3_RELAY_UNREACHABLE");
  const base = readFileSync(join(relayDir, "fixtures/host-f1727e3.cjs"), "utf8");
  const gate = base.slice(
    base.indexOf("    if (deps.authToken != null && !isAuthorized(req, deps.authToken)) {"),
    base.indexOf("const refusal3 = webAuthnProxyRefusal({") + "const refusal3 = webAuthnProxyRefusal({".length,
  );
  for (const [name, source] of Object.entries({
    changed: base.replace("!isAuthorized(req, deps.webAuthnProxyToken)", "!isAuthorizedProxy(req, deps.webAuthnProxyToken)"),
    renamed: base.replace("const refusal3 = webAuthnProxyRefusal", "const refusalX = webAuthnProxyRefusal"),
    doubled: base.replace(gate, `${gate}\n      });\n    }\n${gate}`),
  })) {
    const r = spawnSync(
      "python3",
      [
        "-c",
        `import importlib.util,sys
s=importlib.util.spec_from_file_location('installer',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
try: m.patch_source(sys.stdin.read()); print('patched')
except RuntimeError as e: print(e)`,
        join(relayDir, "installer.py"),
      ],
      { input: source, encoding: "utf8", timeout: 10_000 },
    );
    if (r.stdout.trim() !== "UNSUPPORTED_HOST_LAYOUT") fail(`SAND_F1727E3_ACCEPTED_${name}`);
  }
  return "[inc-20261011-sand-installer-host-f1727e3] PASS — the installer patches the f1727e3 host, still refuses any other change to its auth gate, and only the gateway token reaches the relay";
}
