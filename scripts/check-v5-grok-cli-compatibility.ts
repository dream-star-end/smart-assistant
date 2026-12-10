/** Release gate for INC-20261001-GROK-CLI-426.
 * xAI rejects Grok CLI older than 1.0.13 with 426 Upgrade Required, so every
 * grok-build turn failed while the runtime image carried 1.0.5. deploy-v5.sh
 * runs this file from the pinned candidate archive:
 *   tsx scripts/check-v5-grok-cli-compatibility.ts --candidate-sha <40-hex>
 * It runs the three places in deploy-v5.sh that decide whether a runtime image
 * may be put in service (prepare_offline_cutover, assert_target_runtime_image_ready,
 * activate_staged_inner) by sourcing the real script and calling the real
 * functions with DRY=0. Only the transport is replaced: `ssh` runs the
 * unchanged command or heredoc locally inside a private capsule directory,
 * where docker, systemctl, curl, psql, hostname and npx are recording stand-ins
 * and scp is refused. Git is real, on a fixture repository. The fourth seam
 * is the master's Grok web search handler, served over loopback HTTP against a
 * stand-in upstream that applies xAI's version rule.
 * Not proven here: the binary inside a built image and a real upstream 426.
 * Also the release gate for INC-20261016-GROK-PROMPT-OFFLOAD (OCV5-460): the
 * candidate's GrokAdapter against a stand-in CLI with 1.0.13's prompt-file rule.
 * Not proven there: the real CLI's offload threshold.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Total budget for the whole gate, fixture preparation included. The
 * consumers run synchronously, so each one is given what is left of it and is
 * killed with its whole process group when that runs out. */
const LIMIT_MS = 120_000;
const startedAt = Date.now();
const remainingMs = (): number => LIMIT_MS - (Date.now() - startedAt);
const CANDIDATE = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const DEPLOY = join(CANDIDATE, "scripts/deploy-v5.sh");
/** The oldest Grok CLI xAI still serves. */
const MINIMUM = "1.0.13";
/** The Grok CLI the runtime image pins and deploy-v5.sh demands (OCV5-1196: 1.0.104 -> 1.0.106). The PASS
 * lines below spell it out literally because incidents.json anchors them verbatim. */
const PINNED = "1.0.106";
const IMAGE = "openclaude/openclaude-runtime:v5-proof-slim";
const OLD_IMAGE = "openclaude/openclaude-runtime:v5-proof-previous";
const IMAGE_ID = `sha256:${"8".repeat(64)}`;
const OLD_IMAGE_ID = `sha256:${"7".repeat(64)}`;
const BUILD = "0123456789abcdef";
const NONCE = "a".repeat(32);

function fail(message: string): never {
  throw new Error(`[grok-cli-compatibility] ${message}`);
}
function parseArgs(argv: string[]): string {
  const args = argv.slice(2);
  if (args.length !== 2 || args[0] !== "--candidate-sha" || !/^[0-9a-f]{40}$/.test(args[1] ?? "")) {
    fail("usage: check-v5-grok-cli-compatibility.ts --candidate-sha <40-hex>");
  }
  return args[1]!;
}
const atLeast = (version: string, minimum: string): boolean => {
  const a = version.split(".").map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

/** Stand-ins for the programs the production host runs. Each appends its
 * arguments to calls.log; what it answers is fixed by the capsule's state. */
const STANDINS: Record<string, string> = {
  hostname: 'echo capsule-host',
  curl: `echo '{"ok":true,"channel":"v5"}'`,
  npx: 'exit 0',
  systemctl: `case "$1" in
  is-active) if [[ "$STANDIN_UNIT" == active ]]; then [[ "\${2:-}" == --quiet ]] || echo active; exit 0; fi
    [[ "\${2:-}" == --quiet ]] || echo inactive; exit 3 ;;
  start) exit 77 ;;
  *) exit 64 ;;
esac`,
  psql: `case "$*" in
  *string_agg*) echo 0001_fixture ;;
  *"count(*) FROM schema_migrations"*) echo 1 ;;
  *information_schema.columns*) echo 1 ;;
  *0123_gpt56_models*) echo true ;;
  *) exit 64 ;;
esac`,
  docker: `case "$1 $2" in
  "image inspect")
    image="\${@: -1}"; id=${IMAGE_ID}; [[ "$image" == ${OLD_IMAGE} ]] && id=${OLD_IMAGE_ID}
    case "$*" in
      *"{{.Id}}|"*) echo "$id|$STANDIN_COMMIT|0|1|$STANDIN_CODEX_LABEL" ;;
      *"{{.Id}}"*) echo "$id" ;;
      *oc.runtime.source_commit*) echo "$STANDIN_COMMIT" ;;
      *oc.runtime.codex_version*) echo "$STANDIN_CODEX_LABEL" ;;
      *oc.runtime.include_grok*) echo 1 ;;
      *) : ;;
    esac ;;
  "run --rm")
    case "$*" in
      *"--entrypoint grok-native"*) echo "$STANDIN_GROK" ;;
      *"--entrypoint codex"*)
        if [[ "$STANDIN_CODEX_RC" != 0 ]]; then exit "$STANDIN_CODEX_RC"; fi
        echo "$STANDIN_CODEX_BIN" ;;
      *) exit 64 ;;
    esac ;;
  *) exit 64 ;;
esac`,
};

function sh(cwd: string, command: string, args: string[]): string {
  const ran = spawnSync(command, args, { cwd, encoding: "utf8", timeout: Math.max(1, remainingMs() - 2000),
    killSignal: "SIGKILL" });
  if (ran.status !== 0) fail(`FIXTURE_${command}_${args[0]}: ${ran.stderr}`);
  return ran.stdout.trim();
}

/** A private directory holding everything the three consumers touch: a clean
 * fixture repository standing for the canonical checkout, the "remote" source
 * tree, env file, cutover root and lock, and the stand-in programs. */
function capsule() {
  const root = mkdtempSync(join(tmpdir(), "ocv5-308-grok-"));
  // the directory is this function's to remove until it hands the capsule over
  try {
    return furnish(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
function furnish(root: string) {
  const write = (path: string, content: string, mode = 0o600) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content, { mode });
  };
  write("repo/deploy/v5/commercial-v5.env.overrides", `OC_RUNTIME_IMAGE=${IMAGE}\n`);
  write("repo/deploy/v5/release-metadata.json", JSON.stringify({ databaseCompatibility: "backward-compatible",
    requiredMigrations: ["0001_fixture"] }));
  write("repo/packages/commercial/src/db/migrations/0001_fixture.sql", "SELECT 1;\n");
  write("repo/packages/web-react/dist/index.html", `<meta name="oc-build" content="${BUILD}">\n`);
  const repo = join(root, "repo");
  sh(repo, "git", ["init", "-q", "-b", "proof"]);
  sh(repo, "git", ["-c", "user.name=proof", "-c", "user.email=proof@invalid", "add", "-A"]);
  sh(repo, "git", ["-c", "user.name=proof", "-c", "user.email=proof@invalid", "commit", "-q", "-m", "fixture"]);
  const commit = sh(repo, "git", ["rev-parse", "HEAD"]);
  write("remote/src/VERSION.json", JSON.stringify({ commit: commit.slice(0, sh(repo, "git", ["rev-parse", "--short", "HEAD"]).length) }));
  write("remote/src/packages/web-react/dist/index.html", `<meta name="oc-build" content="${BUILD}">\n`);
  mkdirSync(join(root, "remote/cutovers"), { recursive: true });
  for (const [name, body] of Object.entries(STANDINS)) {
    write(`bin/${name}`, `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "$CAPSULE/calls.log"\n${body}\n`, 0o700);
    chmodSync(join(root, `bin/${name}`), 0o700);
  }
  return { root, commit,
    /** The env file as production has it before this run: the previous image is pinned. */
    resetEnv: () => write("remote/commercial-v5.env", `OC_RUNTIME_IMAGE=${OLD_IMAGE}\nDATABASE_URL=capsule\n`),
    calls: () => existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : [],
    resetCalls: () => rmSync(join(root, "calls.log"), { force: true }),
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    exists: (path: string) => existsSync(join(root, path)),
    write, remove: () => rmSync(root, { recursive: true, force: true }) };
}

type Capsule = ReturnType<typeof furnish>;

/** Source the real deploy-v5.sh and call one of its functions with DRY=0. */
function consumer(
  box: Capsule,
  grok: string,
  unit: "active" | "inactive",
  call: string,
  codex?: { label?: string; bin?: string; rc?: number },
) {
  box.resetCalls();
  const harness = `set -euo pipefail
export V5_DEPLOY_SOURCE_ONLY=1
source '${DEPLOY}'
REPO_ROOT="$CAPSULE/repo"; RELEASE_METADATA="$REPO_ROOT/deploy/v5/release-metadata.json"
KL_HOST=capsule; REMOTE_SRC="$CAPSULE/remote/src"; V5_ENV="$CAPSULE/remote/commercial-v5.env"
V5_UNIT=capsule-proof.service; V5_PORT=1
CUTOVER_ROOT="$CAPSULE/remote/cutovers"; CUTOVER_LOCK="$CAPSULE/remote/cutover.lock"; DRY=0
# transport only: the command or heredoc deploy-v5.sh sends is run unchanged, inside the capsule
ssh() {
  shift
  if [[ "\${1:-}" == bash && "\${2:-}" == -s ]]; then shift 2; PATH="$CAPSULE/bin:/usr/bin:/bin" bash -s "$@"
  else PATH="$CAPSULE/bin:/usr/bin:/bin" bash -c "$*"; fi
}
scp() { echo 'capsule: scp refused' >&2; return 97; }
${call}
`;
  const seconds = Math.floor(remainingMs() / 1000) - 2;
  if (seconds < 1) fail("DEADLINE_EXCEEDED");
  // timeout(1) runs the harness in its own process group and kills the group, so nothing it started outlives it
  const ran = spawnSync("/usr/bin/timeout", ["--signal=KILL", String(seconds), "bash", "-c", harness], { encoding: "utf8",
    timeout: seconds * 1000 + 1500, killSignal: "SIGKILL",
    env: { PATH: "/usr/bin:/bin", HOME: box.root, CAPSULE: box.root, STANDIN_GROK: grok, STANDIN_UNIT: unit,
      STANDIN_COMMIT: box.commit, ALLOW_ANY_BRANCH: "1",
      STANDIN_CODEX_LABEL: codex?.label ?? "0.175.0",
      STANDIN_CODEX_BIN: codex?.bin ?? "codex-cli 0.175.0",
      STANDIN_CODEX_RC: String(codex?.rc ?? 0) } });
  if (ran.status === 137 || ran.signal === "SIGKILL" || ran.error) fail("DEADLINE_EXCEEDED");
  return { status: ran.status, out: `${ran.stdout}`, err: `${ran.stderr}`, calls: box.calls() };
}
const current = `grok ${PINNED} (capsule)`;
const previous = "grok 1.0.5 (previous commercial image)";

// The image that is about to be put in service is checked while v5 is still online.
function proveOfflinePrepare(box: Capsule): string {
  const call = `CUTOVER_TARGET_IMAGE='${IMAGE}'; CUTOVER_NONCE='${NONCE}'; prepare_offline_cutover`;
  box.resetEnv();
  const old = consumer(box, previous, "active", call);
  if (old.status === 0 || !old.err.includes(`FATAL: image Grok binary mismatch (expected grok ${PINNED}`)) {
    fail(`OFFLINE_PREPARE_ACCEPTED_OLD_CLI_${old.status}: ${old.err.slice(-300)}`);
  }
  if (old.calls.some((line) => line.startsWith("psql ")) || box.exists(`remote/cutovers/${NONCE}`)) {
    fail("OFFLINE_PREPARE_OLD_CLI_WENT_ON");
  }
  const badCodexLabel = consumer(box, current, "active", call, { label: "0.171.0" });
  if (badCodexLabel.status === 0 || !badCodexLabel.err.includes("expected 0.175.0")) {
    fail(`OFFLINE_PREPARE_ACCEPTED_OLD_CODEX_LABEL_${badCodexLabel.status}: ${badCodexLabel.err.slice(-300)}`);
  }
  const badCodexBin = consumer(box, current, "active", call, { label: "0.175.0", bin: "codex-cli 0.171.0" });
  if (badCodexBin.status === 0 || !badCodexBin.err.includes("expected codex-cli 0.175.0")) {
    fail(`OFFLINE_PREPARE_ACCEPTED_OLD_CODEX_BIN_${badCodexBin.status}: ${badCodexBin.err.slice(-300)}`);
  }
  const missingCodex = consumer(box, current, "active", call, { label: "0.175.0", rc: 127 });
  if (missingCodex.status === 0 || !missingCodex.err.includes("codex --version failed")) {
    fail(`OFFLINE_PREPARE_ACCEPTED_MISSING_CODEX_${missingCodex.status}: ${missingCodex.err.slice(-300)}`);
  }
  const ok = consumer(box, current, "active", call);
  if (ok.status !== 0) fail(`OFFLINE_PREPARE_REFUSED_${ok.status}: ${ok.err.slice(-400)}`);
  const manifest = JSON.parse(box.read(`remote/cutovers/${NONCE}/manifest.json`)) as Record<string, unknown>;
  if (manifest.target_image !== IMAGE || manifest.target_image_id !== IMAGE_ID || manifest.old_image !== OLD_IMAGE
    || manifest.target_commit !== box.commit) fail("OFFLINE_PREPARE_MANIFEST");
  if (!ok.calls.includes(`docker run --rm --entrypoint codex ${IMAGE_ID} --version`)) fail("OFFLINE_PREPARE_CODEX_NOT_RUN");
  if (!ok.calls.includes(`docker run --rm --entrypoint grok-native ${IMAGE_ID} --version`)) fail("OFFLINE_PREPARE_CLI_NOT_RUN");
  return "[grok-426-offline-prepare] PASS — the cutover is prepared only for an image whose Grok CLI is 1.0.106";
}

// The online slim image switch.
function proveOnlineImage(box: Capsule): string {
  box.write("remote/commercial-v5.env", `OC_RUNTIME_IMAGE=${OLD_IMAGE}\nOC_RUNTIME_RELEASE=/runtime/current\nDATABASE_URL=capsule\n`);
  const call = `TARGET_RUNTIME_IMAGE='${IMAGE}'; TARGET_RUNTIME_IMAGE_ID='${IMAGE_ID}'; ENABLE_RELEASE_FLAG=1
assert_target_runtime_image_ready`;
  const old = consumer(box, previous, "active", call);
  if (old.status === 0 || !old.err.includes(`expected='grok ${PINNED}`)) {
    fail(`ONLINE_IMAGE_ACCEPTED_OLD_CLI_${old.status}: ${old.err.slice(-300)}`);
  }
  const badCodexLabel = consumer(box, current, "active", call, { label: "0.171.0" });
  if (badCodexLabel.status === 0 || !badCodexLabel.err.includes("expected=0.175.0")) {
    fail(`ONLINE_IMAGE_ACCEPTED_OLD_CODEX_LABEL_${badCodexLabel.status}: ${badCodexLabel.err.slice(-300)}`);
  }
  const badCodexBin = consumer(box, current, "active", call, { label: "0.175.0", bin: "codex-cli 0.171.0" });
  if (badCodexBin.status === 0 || !badCodexBin.err.includes("expected='codex-cli 0.175.0'")) {
    fail(`ONLINE_IMAGE_ACCEPTED_OLD_CODEX_BIN_${badCodexBin.status}: ${badCodexBin.err.slice(-300)}`);
  }
  const missingCodex = consumer(box, current, "active", call, { label: "0.175.0", rc: 127 });
  if (missingCodex.status === 0 || !missingCodex.err.includes("codex --version failed")) {
    fail(`ONLINE_IMAGE_ACCEPTED_MISSING_CODEX_${missingCodex.status}: ${missingCodex.err.slice(-300)}`);
  }
  const ok = consumer(box, current, "active", call);
  if (ok.status !== 0 || !ok.out.includes(`grok=${current}`) || !ok.out.includes("codex=codex-cli 0.175.0")) {
    fail(`ONLINE_IMAGE_REFUSED_${ok.status}: ${ok.err.slice(-400)}`);
  }
  return "[grok-426-online-image] PASS — the online image switch accepts only Grok CLI 1.0.106";
}

// The staged activation: the stopped unit may be started only on a checked image.
function proveStagedActivation(box: Capsule): string {
  const bundle = `remote/cutovers/${NONCE}`;
  const call = `CUTOVER_NONCE='${NONCE}'; activate_staged_inner`;
  const staged = (grok: string, codex?: { label?: string; bin?: string; rc?: number }) => {
    box.resetEnv();
    box.write(`${bundle}/state.json`, JSON.stringify({ state: "activating", updated_at: 1 }));
    return consumer(box, grok, "inactive", call, codex);
  };
  const old = staged(previous);
  if (old.status === 0 || !old.err.includes(`runtime image Grok binary=${previous},expected='grok ${PINNED}`)) {
    fail(`STAGED_ACTIVATION_ACCEPTED_OLD_CLI_${old.status}: ${old.err.slice(-300)}`);
  }
  if (old.calls.some((line) => line.startsWith("systemctl start"))) fail("STAGED_ACTIVATION_OLD_CLI_STARTED");
  const badCodexLabel = staged(current, { label: "0.171.0" });
  if (badCodexLabel.status === 0 || !badCodexLabel.err.includes("expected=0.175.0")) {
    fail(`STAGED_ACTIVATION_ACCEPTED_OLD_CODEX_LABEL_${badCodexLabel.status}: ${badCodexLabel.err.slice(-300)}`);
  }
  const badCodexBin = staged(current, { label: "0.175.0", bin: "codex-cli 0.171.0" });
  if (badCodexBin.status === 0 || !badCodexBin.err.includes("expected='codex-cli 0.175.0'")) {
    fail(`STAGED_ACTIVATION_ACCEPTED_OLD_CODEX_BIN_${badCodexBin.status}: ${badCodexBin.err.slice(-300)}`);
  }
  const missingCodex = staged(current, { label: "0.175.0", rc: 127 });
  if (missingCodex.status === 0 || !missingCodex.err.includes("codex --version failed")) {
    fail(`STAGED_ACTIVATION_ACCEPTED_MISSING_CODEX_${missingCodex.status}: ${missingCodex.err.slice(-300)}`);
  }
  const ok = staged(current);
  if (!ok.out.includes(`✓ runtime image source=${box.commit},codex=codex-cli 0.175.0,grok=${current}`)) {
    fail(`STAGED_ACTIVATION_REFUSED_${ok.status}: ${ok.err.slice(-400)}`);
  }
  // the manifest's image was installed into the env file before the check, by the product's own step
  if (!box.read("remote/commercial-v5.env").includes(`OC_RUNTIME_IMAGE=${IMAGE}\n`)) fail("STAGED_ACTIVATION_ENV");
  return "[grok-426-staged-activation] PASS — the staged unit is checked against Grok CLI 1.0.106 before it may start";
}

/** xAI's CLI chat proxy as the incident recorded it: older clients get 426. */
function upstream(seen: Array<{ headers: IncomingMessage["headers"]; body: Record<string, unknown> }>): Server {
  return createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
      const version = String(req.headers["x-grok-client-version"] ?? "0");
      if (!atLeast(version, MINIMUM)) {
        res.writeHead(426, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Your Grok CLI version (${version}) is outdated. Please update to version ${MINIMUM} or later` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ output: [
        { type: "web_search_call", action: { sources: [{ url: "https://example.com/bare" }] } },
        { type: "message", content: [{ type: "output_text",
          text: '{"results":[{"title":"result","url":"https://example.com/a","snippet":"found"}]}' }] }] }));
    });
  });
}
const listen = (server: Server) => new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  resolve(typeof address === "object" && address ? address.port : 0);
}));

// The master's Grok web search calls the same upstream with a hard-coded client version.
async function proveWebSearchHeader(): Promise<string> {
  const proxy = await import(pathToFileURL(join(CANDIDATE, "packages/commercial/src/grok/webSearchProxy.ts")).href);
  const identity = await import(pathToFileURL(join(CANDIDATE, "packages/commercial/src/auth/containerIdentity.ts")).href);
  const { request } = await import("undici");
  const seen: Array<{ headers: IncomingMessage["headers"]; body: Record<string, unknown> }> = [];
  const xai = upstream(seen);
  const xaiPort = await listen(xai);
  const secret = "b".repeat(64);
  const handler = proxy.makeGrokWebSearchHandler({
    identityRepo: { findActiveByHostAndBoundIp: async () =>
      ({ id: 42, user_id: 7, bound_ip: "127.0.0.1", host_uuid: "proof-host", secret_hash: identity.hashSecret(secret) }) },
    pickAccountId: async () => 1n, freshToken: async () => Buffer.from("capsule-token"), recordStatus: async () => {},
    // the handler's own request, sent to the loopback upstream instead of xAI
    requestFn: (url: string, init: Record<string, unknown>) => {
      if (url !== proxy.GROK_SEARCH_UPSTREAM) fail("WEB_SEARCH_OTHER_UPSTREAM");
      return request(`http://127.0.0.1:${xaiPort}/v1/responses`, { ...init, dispatcher: undefined } as never);
    } });
  const master = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handler(req, res, { hostUuid: "proof-host", boundIp: "127.0.0.1" });
  });
  const masterPort = await listen(master);
  try {
    const answer = await fetch(`http://127.0.0.1:${masterPort}${proxy.GROK_WEB_SEARCH_PATH}`, { method: "POST",
      headers: { authorization: `Bearer oc-v3.42.${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ q: "release notes" }) });
    const sent = seen[0];
    if (!sent) fail("WEB_SEARCH_NO_UPSTREAM_CALL");
    const version = String(sent.headers["x-grok-client-version"]);
    if (!atLeast(version, MINIMUM)) fail(`WEB_SEARCH_CLIENT_VERSION_${version}`);
    if (answer.status !== 200) fail(`WEB_SEARCH_FAILED_${answer.status}`);
    const hits = (await answer.json() as { organic?: Array<{ url?: string }> }).organic ?? [];
    if (hits[0]?.url !== "https://example.com/a") fail("WEB_SEARCH_NO_RESULTS");
    if (sent.headers["x-grok-model-override"] !== "grok-build" || sent.headers.authorization !== "Bearer capsule-token"
      || !JSON.stringify(sent.body.tools).includes("web_search")) fail("WEB_SEARCH_REQUEST_SHAPE");
    return "[grok-426-web-search-header] PASS — the master's Grok web search presents a client version xAI serves";
  } finally {
    master.close();
    xai.close();
  }
}

// What a new runtime image is built with.
function proveImagePin(): string {
  const dockerfile = readFileSync(join(CANDIDATE, "packages/commercial/agent-sandbox/Dockerfile.openclaude-runtime"), "utf8");
  const build = readFileSync(join(CANDIDATE, "packages/commercial/agent-sandbox/build-image.sh"), "utf8");
  const arg = /^ARG OC_GROK_VERSION=([0-9.]+)$/m.exec(dockerfile)?.[1] ?? "";
  const pinned = /^GROK_VERSION="([0-9.]+)"$/m.exec(build)?.[1] ?? "";
  if (!arg || !atLeast(arg, MINIMUM)) fail(`IMAGE_PIN_DOCKERFILE_${arg || "missing"}`);
  if (pinned !== arg) fail(`IMAGE_PIN_BUILD_SCRIPT_${pinned || "missing"}`);
  // deploy-v5.sh demands exactly PINNED; an image built with anything else could never be put in service
  if (arg !== PINNED) fail(`IMAGE_PIN_NOT_DEPLOY_PIN_${arg}`);
  return "[grok-426-image-pin] PASS — a new runtime image is built with a Grok CLI xAI serves";
}

// OCV5-460 (INC-20261016-GROK-PROMPT-OFFLOAD): the candidate's own GrokAdapter, driven like a
// real turn, against a stand-in CLI that applies Grok CLI 1.0.13's --prompt-file rule: without
// --verbatim a prompt over ~20 KB keeps only its head and tail inline and the model is told to
// read the rest from sessions/<id>/prompts/. The platform context alone is past that size, so
// the user's words must reach the model's context inline, inside one <user_query>.
const INLINE_LIMIT = 20 * 1024;
const STANDIN_GROK = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
const file = fs.readFileSync(argv[argv.indexOf("--prompt-file") + 1], "utf8");
const verbatim = argv.includes("--verbatim");
const wrapped = verbatim ? file : "<user_query>\\n" + file + "\\n</user_query>";
const context = verbatim || Buffer.byteLength(wrapped) <= ${INLINE_LIMIT} ? wrapped
  : wrapped.slice(0, 8192) + "\\n[request truncated; read_file sessions/s/prompts/prompt_0.txt for the full request]\\n" + wrapped.slice(-4096);
fs.writeFileSync(process.env.OC_GROK_INLINE_CAPTURE, JSON.stringify({ argv, context }));
console.log(JSON.stringify({ type: "end", stopReason: "end_turn", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", usage: { input_tokens: 1, output_tokens: 1 } }));
`;
async function proveRequestInline(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "oc-grok-inline-gate-"));
  const fake = join(dir, "grok");
  const capture = join(dir, "capture.json");
  writeFileSync(fake, STANDIN_GROK);
  chmodSync(fake, 0o755);
  const saved = { bin: process.env.OC_GROK_CLI_BIN, capture: process.env.OC_GROK_INLINE_CAPTURE };
  process.env.OC_GROK_CLI_BIN = fake;
  process.env.OC_GROK_INLINE_CAPTURE = capture;
  try {
    const { GrokAdapter } = await import(pathToFileURL(join(CANDIDATE, "packages/gateway/src/engine/grokAdapter.ts")).href);
    const adapter = new GrokAdapter({
      sessionKey: "agent:main:webchat:dm:grok-inline-gate", agentId: "main", agentBaseDir: dir, model: "grok-build", effortLevel: "high",
      config: { version: 1, gateway: { bind: "127.0.0.1", port: 0, accessToken: "" }, auth: { mode: "subscription", claudeCodePath: "" }, sessions: { dbPath: "" }, defaults: { model: "grok-build" } },
    });
    adapter.setGrokRoute({ baseUrl: `http://127.0.0.1:18789/internal/v5/grok-relay/route/${"a".repeat(64)}/v1`, routeToken: "a".repeat(64) });
    adapter.on("error", () => {});
    const sentinel = `user-words-${NONCE}`;
    const run = adapter.submitTurn({
      input: `${"用户在长对话里的原话。".repeat(1_500)}${sentinel}`, requestId: "b".repeat(32), onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 }, toolUseIdToName: new Map(),
    });
    await run.submitted;
    await run.summary;
    await adapter.waitForOutputDrain();
    if (!existsSync(capture)) fail("REQUEST_INLINE_NO_SPAWN");
    const { context } = JSON.parse(readFileSync(capture, "utf8")) as { context: string };
    if (/read_file sessions\/[^ ]*\/prompts\//.test(context)) fail("REQUEST_INLINE_OFFLOADED");
    const query = /<user_query>\n([\s\S]*)\n<\/user_query>/.exec(context)?.[1] ?? "";
    if (context.split("<user_query>").length !== 2 || !query.endsWith(sentinel)) fail("REQUEST_INLINE_USER_WORDS_MISSING");
    return "[grok-prompt-offload-inline] PASS — the user's words reach the model's context inline, not as a file to read";
  } finally {
    if (saved.bin === undefined) Reflect.deleteProperty(process.env, "OC_GROK_CLI_BIN"); else process.env.OC_GROK_CLI_BIN = saved.bin;
    if (saved.capture === undefined) Reflect.deleteProperty(process.env, "OC_GROK_INLINE_CAPTURE"); else process.env.OC_GROK_INLINE_CAPTURE = saved.capture;
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const candidateSha = parseArgs(process.argv);
  let box: Capsule | undefined;
  // covers the asynchronous web search seam; the synchronous consumers enforce the same budget themselves
  const deadline = setTimeout(() => {
    console.error("[grok-cli-compatibility] deadline exceeded");
    box?.remove();
    process.exit(1);
  }, Math.max(1, remainingMs()));
  try {
    box = capsule();
    const proofs = [proveOfflinePrepare(box), proveOnlineImage(box), proveStagedActivation(box),
      await proveWebSearchHeader(), proveImagePin(), await proveRequestInline()];
    const digest = createHash("sha256").update(readFileSync(DEPLOY)).digest("hex");
    process.stdout.write(`${JSON.stringify({ ok: true, candidateSha, candidate: CANDIDATE, deploySha256: digest, proofs })}\n`);
  } finally {
    clearTimeout(deadline);
    box?.remove();
  }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
