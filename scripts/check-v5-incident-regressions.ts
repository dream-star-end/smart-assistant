#!/usr/bin/env tsx
// V5 P0/P1/P2 事故回归锁。判据:manifest 里登记的每条证据,必须是**真的会跑、真的断言
// 了那件事**的产物 —— 而不是一个存在的文件名。
//
// 2026-07-26 审计实锤(本文件此前只做 existsSync,于是):
//   · 3 条事故(Weibo 图片/Weibo OOM/Kimi 配额)的唯一 proof 证据都填
//     scripts/v5-e2e-journey-canary.mjs,而该脚本只有 J1-J5 登录/附件/目标/发送/送达,
//     零 Weibo 零 quota;
//   · 催生整套真浏览器门的 INC-20260718-ATTACH-NOOP,其 layer:'browser' 证据填的却是
//     jsdom 的 composerAttach.test.tsx;
//   · browser 层粒度是整个 run.mjs —— 删掉 T11/T15 整段,本门照样 PASS。
// 因此新增四道校验:assertion 精确锚点、layer↔路径形态、layer→runner 可达、
// 事故↔修复 commit 血缘,外加 fix(v5) commit 的 Incident trailer 闭环门。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { incidentFiles, resolveIncidentLineage } from "./lib/lineage.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MANIFEST = join(ROOT, "e2e/session-display/incidents.json");
const WAIVERS = join(ROOT, "e2e/session-display/incident-waivers.json");
const FIXED_MATRIX = [
  { engine: "codex", model: "gpt-6-luna" },
  { engine: "ccb", model: "deepseek-v4-flash" },
];
const PROOF_LAYERS = new Set(["browser", "live-e2e", "deploy-gate"]);
const ALL_LAYERS = new Set(["unit", "integration", ...PROOF_LAYERS]);

// ── 棘轮基线 ────────────────────────────────────────────────────────────────
// 存量债务的上界,只许降不许升。新登记的条目必须直接合规,否则这两个数会被顶破。
/** 允许没有 assertion 锚点的 unit/integration 条目数(proof 层一律必须有)。 */
const ASSERTION_DEBT_BASELINE = 37;
/**
 * 允许"暂无 proof 层证据"的事故数(必须显式写 proofPending 说明)。
 * 11 = 4 条存量(3 条 Weibo/Kimi 原本用无关脚本充数 + 1 条把 CI unit 误标 deploy-gate)
 *   + 5 条 2026-07-25 紧急通道事故(补登记时如实标注:回归只到 unit 层)
 *   + 2 条 SCNet 关机后从 V5 主发布门移除的 OCR 活体 proof。
 * 17 → 19(2026-10-16 管家决定,OCV5-411 #723 最终同步):INC-20261015-GO-CACHE-PREFIX 与
 *   INC-20261015-PRESTART-STOP-LOST 的发版证据 G1/S1 只接在个人版 deploy-v5-selfhost.sh,商业版
 *   没有对应模型/测试账号,deploy-v5.sh 跑不了;两条的 proofPending 写明原因与补证到期 2026-11-15。
 * 这个数是**债务上界**,不是目标:补上真 proof 证据后必须同步调低。
 */
const PROOF_PENDING_BASELINE = 19;

// ── 个人版(--edition=selfhost)────────────────────────────────────────────────
// 个人版的发布(deploy-v5-selfhost.sh)不跑商业的 deploy-gate / live-e2e proof,所以同一条事故在
// 个人版账本里常常只有 unit/integration 证据,上面 11 条的计数门在个人版上结构性过不去,
// 这道门因此在个人版上从来不跑,账本跟着烂(OCV5-376 跑出一条早已改名的 assertion 锚点)。
// 个人版的规则:
//   · 存量:2026-10-11 盘点出的 63 条无 proof 事故逐条列在 SELFHOST_PROOF_DEBT(带原因)。按 id
//     只许删不许加(与基线引用上的清单比),已有 proof 或已不在账本的必须删掉。
//   · 新事故:与商业版同一条规则 —— 有 proof 层证据,或写 proofPending{reason,since} 并计入
//     SELFHOST_PROOF_PENDING_BASELINE。基线只在评审里显式调高(商业版 11→17 也是这样走的)。
//     个人版跑不了 Box 活体 proof(canary 没有 Box 模型),所以这条路必须存在,否则门又会永远红。
// 其余校验(锚点、路径形态、runner、血缘、trailer 闭环)两版完全相同。商业版不传 --edition,行为不变。
const EDITION_ARG = process.argv.find((arg) => arg.startsWith("--edition="));
const EDITION = EDITION_ARG ? EDITION_ARG.slice("--edition=".length) : "commercial";
const TRAILER_ONLY = process.argv.includes("--trailer-only");
const SELFHOST_PROOF_DEBT = join(ROOT, "e2e/session-display/selfhost-proof-debt.json");
/** 个人版存量无 proof 事故清单的条数上界(2026-10-11 OCV5-376 盘点所得);只许降不许升。 */
const SELFHOST_PROOF_DEBT_CEILING = 63;
/**
 * 个人版新登记、带 proofPending 的无 proof 事故条数上界(同商业版 PROOF_PENDING_BASELINE 的用法)。
 * 1 = INC-20261011-BOX-TOOL-409-STUCK-RECOVERY(OCV5-377:个人版 canary 用不了 Box 模型,
 *     商业版由 deploy-gate proof 覆盖)。
 * 2 = + INC-20261011-SAND-INSTALLER-HOST-F1727E3(OCV5-378,评审中显式调高):Sand 生命周期只在
 *     个人版启用,商业 deploy-v5.sh 不跑它;个人版发布只跑 canary 用户合同,而 canary 没有 Cursor
 *     slot,跑不到 Sand/Box 凭据选择,所以这条没有可接进 runner 的 proof 层。证据是一次性运维
 *     核对(账号 25 生命周期 ready、账号池写入 ≥1、真实 box-claude 回合),记在事故 proofPending 里。
 *     补上 proof 后同步调低。
 */
// 2026-10-26 OCV5-622: office refresh-grace / cross-tab lock is unit+integ proven;
// dual-tab BootSplash live proof needs post-ride canary on personal office session
// (browser harness cannot yet drive two real tabs against live auth cookies).
// 2026-10-31 OCV5-704: turn-label undercount stays unit-replay only. A live proof
// would debit a real personal account, which this change refuses to do. The
// regression is the 97+35=132 replay plus the process-header test. Amounts are
// unchanged and historical rows are not rewritten. Lower this when a non-debiting
// proof layer exists.
const SELFHOST_PROOF_PENDING_BASELINE = 4;
const SELFHOST_PROOF_DEBT_REL = "e2e/session-display/selfhost-proof-debt.json";
function tryRevParseCommit(ref: string): string | null {
  try {
    const sha = git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    return sha || null;
  } catch {
    return null;
  }
}
/** 基线引用上的欠账清单 id;引用都取不到或该引用上还没有清单 → null。 */
function previousSelfhostDebtIds(): { ref: string; ids: Set<string> } | null {
  const explicit = process.env.INCIDENT_LEDGER_BASE_REF?.trim();
  const refs: string[] = [];
  if (explicit) {
    refs.push(explicit);
  } else {
    const headSha = tryRevParseCommit("HEAD");
    const defaultRef = "origin/feat/v5-aurora-rewrite";
    const defaultSha = tryRevParseCommit(defaultRef);
    if (defaultSha && defaultSha !== headSha) {
      refs.push(defaultRef);
    }
  }
  refs.push("HEAD~1");
  for (const ref of refs) {
    if (!tryRevParseCommit(ref)) continue;
    let raw: string;
    try {
      raw = git("show", `${ref}:${SELFHOST_PROOF_DEBT_REL}`);
    } catch {
      return null;
    }
    const parsed = JSON.parse(raw) as { incidents?: Record<string, string> };
    return { ref, ids: new Set(Object.keys(parsed.incidents ?? {})) };
  }
  return null;
}

// ── Incident trailer 闭环门的生效锚点(运行时自算,不写死 SHA)─────────────
// 起点 = marker 文件被 git 添加的那个 commit。为什么不写死 SHA —— 连踩两次:
//   ① 怕 rebase:门首次落地时起点钉的是分支 rebase 前的 commit,分支合入前被
//      rebase 4 次 → SHA 消失 → 走"起点不可达"分支静默跳过,从落地起一次没跑过;
//   ② 怕并行合入:校准到"我写代码时的 HEAD"之后,其他会话在我 PR 排队期间合入的
//      commit 就落在起点之后,而他们无从知晓这个新要求 —— 门拦住无辜的人,且每次
//      排队都重演(2026-07-26 实测拦到了别人的 0191 模型接入 commit)。
// 运行时自算同时解决两条,详见 marker 文件自身的注释。
const TRAILER_GATE_MARKER = "e2e/session-display/incident-trailer-enforced-from";
function resolveTrailerGateStart(): string | null {
  let out: string;
  try {
    out = git("log", "--diff-filter=A", "--format=%H", "--", TRAILER_GATE_MARKER);
  } catch {
    return null;
  }
  // 同一路径可能被删后重加:取最早那次添加。
  const commits = out.split("\n").map((line) => line.trim()).filter(Boolean);
  return commits.length > 0 ? commits[commits.length - 1] : null;
}

const TRAILER_GATE_SURFACES = [
  "packages/gateway/",
  "packages/commercial/",
  "packages/web-react/",
  "packages/protocol/",
  "packages/storage/",
  "packages/kernel/",
];

type Regression = { layer: string; path: string; assertion?: string };
type Incident = {
  id: string;
  occurredAt: string;
  severity: string;
  symptom: string;
  rootFixCommit: string;
  /** 同一事故的后续提交(典型:containment commit 先上线,回归用例在同 PR 的 test commit 里)。 */
  coverageCommits?: string[];
  /** 暂无 browser/live-e2e/deploy-gate 证据时必须显式说明,并计入 PROOF_PENDING_BASELINE。 */
  proofPending?: { reason: string; since: string };
  regressions: Regression[];
};
type Manifest = {
  schema: number;
  scope: string;
  fixedLiveMatrix: Array<{ engine: string; model: string }>;
  incidents: Incident[];
};
type Waiver = {
  commit: string;
  reason: string;
  approvedBy: string;
  expiresAt: string;
  /** Exact P0 containment commits are immutable once production provenance is recorded. */
  emergencyMissingTrailer?: boolean;
};

function fail(message: string): never {
  throw new Error(`[incident-regressions] ${message}`);
}
// execFileSync 默认 maxBuffer 1 MiB;trailer 门的 `git log start..HEAD` 带完整 body,
// 分支长到一定程度就 ENOBUFS,整道门在检查任何提交之前就抛。
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }).trim();
}
function commitFiles(sha: string): string[] {
  return git("show", "--format=", "--name-only", sha).split("\n").map((line) => line.trim()).filter(Boolean);
}

// ── layer → 路径形态 ────────────────────────────────────────────────────────
// layer 描述的是"这条证据在哪一层跑",不是"它讲的是哪个话题"。路径形态对不上就是
// 层级标错(ATTACH-NOOP 把 jsdom 组件测试标成 browser 就是这么混过去的)。
const LAYER_PATH_SHAPE: Record<string, { ok: (path: string) => boolean; expect: string }> = {
  unit: {
    ok: (p) => /\.test\.(ts|tsx)$/.test(p) && !/\.integ\.test\.ts$/.test(p)
      && !p.startsWith("packages/web-react/browser-tests/") && !p.startsWith("e2e/"),
    expect: "非 .integ 的 *.test.ts(x),且不在 browser-tests/ 或 e2e/ 下",
  },
  integration: {
    ok: (p) => /\.integ\.test\.ts$/.test(p),
    expect: "*.integ.test.ts",
  },
  browser: {
    ok: (p) => p.startsWith("packages/web-react/browser-tests/"),
    expect: "packages/web-react/browser-tests/ 下的真浏览器门产物",
  },
  "live-e2e": {
    ok: (p) => p.startsWith("e2e/session-display/tests/") && p.endsWith(".spec.ts"),
    expect: "e2e/session-display/tests/*.spec.ts",
  },
  "deploy-gate": {
    ok: (p) => p.startsWith("scripts/") && !p.startsWith("scripts/__tests__/") && /\.(mjs|sh|ts)$/.test(p),
    expect: "部署门真正调用的 scripts/ 脚本(scripts/__tests__ 下的属 unit 层)",
  },
};

// ── layer → runner 可达性 ───────────────────────────────────────────────────
// 声明了 layer 就必须能映射到一个真会执行它的 runner。映射不上直接红:否则"有证据"
// 只是文件躺在仓里,没有任何流水线会因为它变红。
type RunnerVerdict = { status: "wired" | "pending"; runner: string };
const CI_WORKFLOW = readFileSync(join(ROOT, ".github/workflows/v5-ci.yml"), "utf8");
const DEPLOY_SCRIPT = readFileSync(join(ROOT, "scripts/deploy-v5.sh"), "utf8");
const ROOT_PACKAGE_JSON = readFileSync(join(ROOT, "package.json"), "utf8");
let selfhostDeployCache: string | null = null;
/** OCV5-488: a shell command that runs a script (see selfhostDeployScript). */
const RUNS_SCRIPT =
  /(?:^|[;&|(])\s*(?:(?:env(?:\s+-u\s+\S+)*|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:npx --no-install tsx|node|bash) scripts\/[\w.-]+/;
/** OCV5-488: the command lines of build_master_release() in the selfhost master release library
 * that run a script. Lexical only: continuation lines joined, heredoc bodies skipped, quoted
 * text and comments dropped (an echo, a message, a file-presence check or a trailing comment
 * naming a proof is no run; Codex r3 and #833/#834 r1-r2). It cannot see control flow: a run
 * written under `if false` would still count, as any mention counts in deploy-v5.sh. */
function releaseGateRuns(lib: string): string[] {
  const lines = lib.replace(/\\\n/g, " ").split("\n");
  const start = lines.findIndex((line) => /^build_master_release\(\) \{\s*$/.test(line));
  if (start < 0) return [];
  const runs: string[] = [];
  let heredoc: { tag: string; dash: boolean } | null = null;
  for (const raw of lines.slice(start + 1)) {
    if (heredoc) {
      if ((heredoc.dash ? raw.replace(/^\t+/, "") : raw) === heredoc.tag) heredoc = null;
      continue;
    }
    if (/^\}/.test(raw)) break;
    const doc = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(raw);
    if (doc) heredoc = { tag: doc[3]!, dash: doc[1] === "-" };
    const code = raw.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''").replace(/(^|\s)#.*$/, "$1");
    if (RUNS_SCRIPT.test(code)) runs.push(code);
  }
  return runs;
}
/** Read only in the selfhost edition; a missing script means no selfhost runner is wired.
 * OCV5-488: deploy-v5-selfhost.sh sources v5-selfhost-master-release-lib.sh, whose
 * build_master_release runs the pinned-staging gates (Box success recovery, continuation,
 * incident proofs). Only while the deploy script really sources it, and only the command
 * lines of build_master_release() that run a script (releaseGateRuns). */
function selfhostDeployScript(): string {
  if (selfhostDeployCache === null) {
    const file = join(ROOT, "scripts/deploy-v5-selfhost.sh");
    const deploy = existsSync(file) ? readFileSync(file, "utf8") : "";
    const lib = join(ROOT, "scripts/v5-selfhost-master-release-lib.sh");
    const sourced = /^MASTER_RELEASE_LIB="\$SCRIPT_DIR\/v5-selfhost-master-release-lib\.sh"$/m.test(deploy)
      && /^source "\$MASTER_RELEASE_LIB"$/m.test(deploy) && existsSync(lib);
    const runs = sourced ? releaseGateRuns(readFileSync(lib, "utf8")) : [];
    selfhostDeployCache = runs.length ? `${deploy}\n${runs.join("\n")}` : deploy;
  }
  return selfhostDeployCache;
}

function requireCi(script: string, runner: string): RunnerVerdict {
  if (!CI_WORKFLOW.includes(script)) fail(`CI workflow 未调用 ${script},runner 映射已失效`);
  return { status: "wired", runner };
}
function resolveRunner(layer: string, path: string): RunnerVerdict {
  if (layer === "browser") {
    return requireCi("test:browser", "CI job web-react → npm run --workspace @openclaude/web-react test:browser");
  }
  if (layer === "live-e2e") {
    if (!DEPLOY_SCRIPT.includes("e2e/session-display/run.sh")) fail("deploy-v5.sh 不再调用 live e2e run.sh");
    return { status: "wired", runner: "deploy-v5.sh candidate verification → e2e/session-display/run.sh" };
  }
  if (layer === "deploy-gate") {
    const base = path.split("/").pop() ?? "";
    // OCV5-432: the selfhost release has its own fail-closed gate (deploy-v5-selfhost.sh user
    // contract). In the selfhost edition a script that release really calls is a wired proof;
    // the commercial edition keeps accepting deploy-v5.sh only.
    if (!DEPLOY_SCRIPT.includes(base) && EDITION === "selfhost" && selfhostDeployScript().includes(base)) {
      return { status: "wired", runner: `deploy-v5-selfhost.sh → ${base}` };
    }
    if (!DEPLOY_SCRIPT.includes(base)) {
      fail(EDITION === "selfhost"
        ? `deploy-v5.sh 与 deploy-v5-selfhost.sh 都未调用 ${path},不能标 deploy-gate`
        : `deploy-v5.sh 未调用 ${path},不能标 deploy-gate`);
    }
    return { status: "wired", runner: `deploy-v5.sh → ${base}` };
  }
  if (layer === "integration") {
    // 2026-07-26:integ 已分梯队接进 CI(PR 门 pr-1/2/3 + 夜跑 nightly-*),所以这里
    // 不再一律 pending,而是按**该文件真实属于哪个梯队**判定 —— 登记了一条没有任何
    // 梯队收录的 integ 证据,等于它永远不会跑,必须红。
    const tierDir = join(ROOT, ".github/integ-tiers");
    const tiers = existsSync(tierDir) ? readdirSync(tierDir).filter((f) => f.endsWith(".txt")) : [];
    if (tiers.length === 0) fail("integ 梯队清单目录缺失(.github/integ-tiers),integration 层 runner 不可判");
    const owning = tiers.filter((f) =>
      readFileSync(join(tierDir, f), "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .some((entry) => entry === path || entry.endsWith(`/${path.split("/").pop()}`)),
    );
    if (owning.length === 0) {
      fail(`${path} 未被任何 integ 梯队收录(.github/integ-tiers/*.txt),这条证据永远不会跑`);
    }
    const shard = owning[0].replace(/\.txt$/, "");
    if (shard.startsWith("pr-")) {
      if (!CI_WORKFLOW.includes("test:commercial:integ:shard")) {
        fail("CI workflow 未调用 test:commercial:integ:shard,integ PR 门映射已失效");
      }
      return { status: "wired", runner: `CI job commercial-integ (${shard})` };
    }
    // 夜跑梯队:确实会跑,但发现延迟到次日,不能当作 PR 门级证据。
    return { status: "pending", runner: `夜跑 ${shard}(v5-integ-nightly.yml,非 PR 门)` };
  }
  if (path === "claude-code-best/src/utils/model/boxContextTransport.test.ts"
    || ["messages", "sessionFileIo", "nativeTranscriptRecovery", "sessionTranscriptReader", "sessionTranscriptQueue"].some(name => path === `claude-code-best/src/utils/__tests__/${name}.test.ts`)
    || ["idleNativeFit", "idleSiblingRecovery", "idleRollback", "idlePrepared", "idleConcurrentRecovery"].some(name => path === `claude-code-best/src/services/compact/${name}.test.ts`)) {
    const command = JSON.parse(ROOT_PACKAGE_JSON).scripts?.["test:ccb:box-context"];
    if (typeof command !== "string" || !command.includes(path.replace("claude-code-best/", ""))) {
      fail(`${path} 未列进 test:ccb:box-context 的实际文件清单`);
    }
    return requireCi("test:ccb:box-context", "CI → npm run test:ccb:box-context → Bun tests");
  }
  // unit:按包落到具体 CI job,落不到就是新增了没人跑的测试目录。
  // test:gateway 是 `find packages/gateway/src -type f -name "*.test.ts"`:src 下任何位置的
  // *.test.ts 都被跑(含与源码同目录的 engine/*.test.ts),这里按 runner 的真实口径放行。
  if (/^packages\/gateway\/src\/(?:[^/]+\/)*[^/]+\.test\.ts$/.test(path)) {
    return requireCi("test:gateway", "CI job gateway → npm run test:gateway");
  }
  // test:protocol 是 `find packages/protocol/src -type f -name "*.test.ts"`,CI 的 protocol job 调用它。
  if (/^packages\/protocol\/src\/(?:[^/]+\/)*[^/]+\.test\.ts$/.test(path)) {
    return requireCi("test:protocol", "CI job protocol → npm run test:protocol");
  }
  if (/^packages\/storage\/src\/__tests__\/[^/]+\.test\.ts$/.test(path)) {
    return requireCi("test:storage", "CI job storage → npm run test:storage");
  }
  if (/^packages\/mcp-memory\/src\/__tests__\/[^/]+\.test\.ts$/.test(path)) {
    return requireCi("test:mcp-memory", "CI job storage → npm run test:mcp-memory");
  }
  if (/^packages\/web-react\/src\/.+\.test\.(ts|tsx)$/.test(path)) {
    return requireCi("test:web-react", "CI job web-react → npm run test:web-react");
  }
  if (/^packages\/commercial\/src\/.+\.test\.ts$/.test(path)) {
    return requireCi("test:commercial:unit:gate", "CI job commercial-unit → npm run test:commercial:unit:gate");
  }
  if (/^scripts\/__tests__\/[^/]+\.test\.ts$/.test(path)) {
    if (!CI_WORKFLOW.includes("test:v5:ops")) fail("CI workflow 未调用 test:v5:ops");
    if (!ROOT_PACKAGE_JSON.includes(path)) fail(`${path} 未列进 npm run test:v5:ops 的文件清单`);
    return { status: "wired", runner: "CI job v5-ops → npm run test:v5:ops" };
  }
  fail(`${path} 映射不到任何 runner(layer=${layer});先把它接进 CI 再登记为证据`);
}

// ── manifest ────────────────────────────────────────────────────────────────
const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;
if (manifest.schema !== 2) fail(`schema must be 2, got ${manifest.schema}`);
if (JSON.stringify(manifest.fixedLiveMatrix) !== JSON.stringify(FIXED_MATRIX)) {
  fail("fixedLiveMatrix must be exactly Codex/gpt-6-luna + CCB/deepseek-v4-flash");
}
if (!Array.isArray(manifest.incidents) || manifest.incidents.length === 0) fail("incidents must not be empty");

const fileCache = new Map<string, string>();
function readArtifact(path: string): string {
  let text = fileCache.get(path);
  if (text === undefined) {
    text = readFileSync(join(ROOT, path), "utf8");
    fileCache.set(path, text);
  }
  return text;
}

const ids = new Set<string>();
const linked = new Set<string>();
const pendingRunners: string[] = [];
let assertionDebt = 0;
let proofPending = 0;

if (EDITION !== "commercial" && EDITION !== "selfhost") fail(`--edition 只能是 selfhost(缺省 = 商业版),收到 ${EDITION}`);
const selfhostProofDebt = new Map<string, string>();
const selfhostDebtSeen = new Set<string>();
if (EDITION === "selfhost") {
  const raw = JSON.parse(readFileSync(SELFHOST_PROOF_DEBT, "utf8")) as { schema: number; incidents: Record<string, string> };
  if (raw.schema !== 1) fail(`selfhost-proof-debt.json schema must be 1, got ${raw.schema}`);
  for (const [id, reason] of Object.entries(raw.incidents ?? {})) {
    if (typeof reason !== "string" || !reason.trim()) fail(`selfhost-proof-debt.json: ${id} 缺原因`);
    selfhostProofDebt.set(id, reason);
  }
}

if (!TRAILER_ONLY) {
const verified = resolveIncidentLineage(ROOT,
  manifest.incidents.flatMap(item => [item.rootFixCommit, ...(item.coverageCommits ?? [])]));
const pathsByCommit = incidentFiles(ROOT, verified);
for (const incident of manifest.incidents) {
  if (!/^INC-[0-9]{8}-[A-Z0-9-]{3,40}$/.test(incident.id)) fail(`invalid id ${incident.id}`);
  if (ids.has(incident.id)) fail(`duplicate id ${incident.id}`);
  ids.add(incident.id);
  if (!/^2026-[0-9]{2}-[0-9]{2}$/.test(incident.occurredAt)) fail(`${incident.id}: invalid occurredAt`);
  if (incident.severity !== "P0" && incident.severity !== "P1" && incident.severity !== "P2") fail(`${incident.id}: severity must be P0/P1/P2`);
  if (!incident.symptom?.trim()) fail(`${incident.id}: symptom is required`);

  const lineageCommits = [incident.rootFixCommit, ...(incident.coverageCommits ?? [])];
  for (const sha of lineageCommits) {
    if (!/^[0-9a-f]{8}$/.test(sha)) fail(`${incident.id}: lineage commit ${sha} must be 8 hex`);
    if (!pathsByCommit.has(sha)) {
      fail(`${incident.id}: lineage commit ${sha} is not an ancestor of HEAD(也没有 patch-id 相同、注明 cherry picked from 它的提交)`);
    }
  }
  const lineageFiles = new Set(lineageCommits.flatMap((sha) => pathsByCommit.get(sha)!));

  if (!Array.isArray(incident.regressions) || incident.regressions.length === 0) {
    fail(`${incident.id}: no automated regression`);
  }

  const seen = new Set<string>();
  for (const regression of incident.regressions) {
    const { layer, path } = regression;
    if (!ALL_LAYERS.has(layer)) fail(`${incident.id}: invalid layer ${layer}`);
    if (path.startsWith("/") || path.includes("..")) fail(`${incident.id}: unsafe path`);
    if (!existsSync(join(ROOT, path))) fail(`${incident.id}: missing ${path}`);
    const key = `${layer}:${path}:${regression.assertion ?? ""}`;
    if (seen.has(key)) fail(`${incident.id}: duplicate regression ${key}`);
    seen.add(key);

    const shape = LAYER_PATH_SHAPE[layer];
    if (!shape.ok(path)) fail(`${incident.id}: layer=${layer} 的 ${path} 形态不对,应为 ${shape.expect}`);

    const verdict = resolveRunner(layer, path);
    if (verdict.status === "pending") {
      if (PROOF_LAYERS.has(layer)) fail(`${incident.id}: proof 层 ${layer} 不允许 pending runner`);
      pendingRunners.push(`${incident.id} ${layer} ${path} → ${verdict.runner}`);
    }

    // assertion = 该产物内部的精确锚点(顶层用例名 / 浏览器 T 编号标题)。
    // 只有它能挡住"挂靠一个存在但与事故无关的文件"。
    if (regression.assertion !== undefined) {
      if (!regression.assertion.trim()) fail(`${incident.id}: ${path} 的 assertion 不得为空串`);
      if (!readArtifact(path).includes(regression.assertion)) {
        fail(`${incident.id}: ${path} 内找不到 assertion 锚点「${regression.assertion}」`
          + "(用例被删/改名,或这份证据根本不讲这件事)");
      }
    } else if (PROOF_LAYERS.has(layer)) {
      fail(`${incident.id}: proof 层证据 ${path} 必须写 assertion 锚点`);
    } else {
      assertionDebt += 1;
    }

    linked.add(path);
  }

  // 血缘:这条事故的修复/补测 commit 至少动过它登记的一份证据。全都没动过 = 挂靠。
  // (逐条要求血缘不成立:live-e2e/browser 这类事后补的活体证据本就晚于 containment
  //  commit,逐条要求会逼人删掉真证据。锚点 + assertion 两条合起来才是有效约束。)
  const anchored = incident.regressions.some((item) => lineageFiles.has(item.path));
  if (!anchored) {
    fail(`${incident.id}: rootFixCommit/coverageCommits 没有动过任何一条登记的证据(疑似挂靠无关文件)`);
  }

  const hasProof = incident.regressions.some((item) => PROOF_LAYERS.has(item.layer));
  if (!hasProof && EDITION === "selfhost" && selfhostProofDebt.has(incident.id)) {
    // 个人版存量清单里的事故:原因写在清单里,不计入 proofPending。
    selfhostDebtSeen.add(incident.id);
  } else if (!hasProof) {
    if (!incident.proofPending?.reason?.trim() || !/^2026-[0-9]{2}-[0-9]{2}$/.test(incident.proofPending.since ?? "")) {
      fail(`${incident.id}: 没有 browser/live-e2e/deploy-gate 证据时必须写 proofPending{reason,since}`);
    }
    proofPending += 1;
  } else if (incident.proofPending) {
    fail(`${incident.id}: 已有 proof 层证据,不该再挂 proofPending`);
  }
}

if (assertionDebt > ASSERTION_DEBT_BASELINE) {
  fail(`无 assertion 锚点的 unit/integration 证据 ${assertionDebt} 条 > 基线 ${ASSERTION_DEBT_BASELINE};`
    + "新增证据必须带 assertion(基线只许降不许升)");
}
if (EDITION === "selfhost") {
  for (const id of selfhostProofDebt.keys()) {
    if (!selfhostDebtSeen.has(id)) {
      fail(`selfhost-proof-debt.json: ${id} 已有 proof 层证据或已不在账本里,从清单删掉(清单只许缩短)`);
    }
  }
  // 只许删不许加按 id 比,不只比条数:否则"补掉一条旧债 + 塞进一条新的无 proof 事故"能保持 63 条过门。
  // 基线取与 ledger superset 相同的引用(CI push 用推送前的 SHA,PR 用目标分支)。
  const previous = previousSelfhostDebtIds();
  if (previous === null) {
    process.stdout.write("[incident-regressions] selfhost proof debt: 基线引用里还没有清单(首次引入),只做上界检查\n");
  } else {
    for (const id of selfhostProofDebt.keys()) {
      if (!previous.ids.has(id)) {
        fail(`selfhost-proof-debt.json: ${id} 不在 ${previous.ref} 的清单里;清单只许删不许加(新事故走 proofPending,见 SELFHOST_PROOF_PENDING_BASELINE)`);
      }
    }
  }
  if (selfhostProofDebt.size > SELFHOST_PROOF_DEBT_CEILING) {
    fail(`selfhost-proof-debt.json 有 ${selfhostProofDebt.size} 条 > 上界 ${SELFHOST_PROOF_DEBT_CEILING};清单只许减`);
  }
  if (proofPending > SELFHOST_PROOF_PENDING_BASELINE) {
    fail(`个人版 proofPending 事故 ${proofPending} 条 > 基线 ${SELFHOST_PROOF_PENDING_BASELINE};新事故必须带真 proof 证据,或在评审里显式调高 SELFHOST_PROOF_PENDING_BASELINE 并写明为什么个人版跑不了它的 proof`);
  }
} else if (proofPending > PROOF_PENDING_BASELINE) {
  fail(`proofPending 事故 ${proofPending} 条 > 基线 ${PROOF_PENDING_BASELINE};新事故必须带真 proof 证据`);
}

const specsDir = join(ROOT, "e2e/session-display/tests");
for (const name of readdirSync(specsDir).filter((name) => name.endsWith(".spec.ts"))) {
  const path = relative(ROOT, join(specsDir, name)).replaceAll("\\", "/");
  if (!linked.has(path)) fail(`live spec is not linked to an incident: ${path}`);
}

const runner = readFileSync(join(ROOT, "e2e/session-display/run.sh"), "utf8");
if (!/MATRIX=\(gpt-6-luna deepseek-v4-flash\)/.test(runner)) fail("run.sh fixed matrix drifted");
if (!runner.includes("OC_E2E_REQUIRE_DIRECT_TIMELINE=1")) fail("run.sh must fail closed on direct-timeline skips");
if (!runner.includes('OC_E2E_EMAIL="v5-evals@claudeai.chat"')) fail("run.sh must use v5-evals");
if (!runner.includes("export CI=1")) fail("run.sh must forbid focused test subsets");
}

// ── Incident trailer 闭环门 ─────────────────────────────────────────────────
// manifest 停更(最后更新停在 2026-07-23,此后 29 个 PR 自述的 5 个事故一条没登记)
// 的根因是"补登记全靠自觉"。这里把它变成机制:生效起点之后,凡是触碰用户可见面的
// fix(v5) commit,都必须在 trailer 里指认事故 id,或走带审批与到期日的 waiver。
function parseWaivers(): Map<string, Waiver> {
  const out = new Map<string, Waiver>();
  if (!existsSync(WAIVERS)) return out;
  const raw = JSON.parse(readFileSync(WAIVERS, "utf8")) as { schema: number; waivers: Waiver[] };
  if (raw.schema !== 1) fail(`incident-waivers.json schema must be 1, got ${raw.schema}`);
  for (const waiver of raw.waivers ?? []) {
    if (!/^[0-9a-f]{8,40}$/.test(waiver.commit ?? "")) fail(`waiver commit 非法:${waiver.commit}`);
    if (!waiver.reason?.trim()) fail(`waiver ${waiver.commit} 缺 reason`);
    if (!waiver.approvedBy?.trim()) fail(`waiver ${waiver.commit} 缺 approvedBy(审批引用)`);
    if (!/^20[2-9][0-9]-[0-9]{2}-[0-9]{2}$/.test(waiver.expiresAt ?? "")) fail(`waiver ${waiver.commit} 缺合法 expiresAt`);
    out.set(waiver.commit.slice(0, 8), waiver);
  }
  return out;
}

// Exact historical import fence. The selfhost branch used a different release
// discipline and already shipped these immutable commits before commercial
// synchronization, so retroactively requiring trailers would force a history
// rewrite and destroy the live source SHA. Only ancestors of this frozen tip are
// exempt; every later/future commit remains under the normal trailer gate.
const IMPORTED_TRAILER_HISTORY_TIPS = [
  "7ad3910346d03f072db5b4debd9e29b43f13de30",
  "5ecb3ead3fb07d8506d62c0d3ffc282d0170ae61",
  "655a47da520b87419353774bb9ffd77290a05460",
  "e1077dfd4b99ff28dd17cb77e627e5bc534e738e",
  // selfhost 已在本轮 trailer gate 运行前发布到该不可变 tip；只冻结其祖先，
  // 后续 unified commits 仍逐条走 trailer / waiver 闭环。
  "28962cf36f60afdf3cca10f5a6d51beafcea2724",
  // 双向同步冻结:该 selfhost tip 已上线；只豁免其不可变祖先。
  "654a56f0b370cf5b1530e9861b79d7d10976f836",
  // 2026-08-28 全量正向同步冻结:selfhost 874786599 已上线；只豁免其不可变祖先。
  // 含 cron 送达置顶、教程/案例四条、cron-triad 批；禁止 amend 源提交。
  "8747865996b5075e19d6aad5c9bf54bca72d0c01",
  // 2026-08-28 selfhost rel-e9496b174 已上线；其源提交不可改写。只冻结 e949
  // 及祖先，后续 892bac026/CCB overflow/permission restore 仍逐条走 trailer 门。
  "e9496b17426877f5163cdbb37ffaa3d4b255bff9",
  // 2026-09-02 selfhost rel-58ae73030 已上线且缺 Incident trailer；只冻结其不可变祖先，
  // 后续 3bda58c5a 起逐条走 trailer 门。
  "58ae730303f3ad11d56e15fea49270256ee0c6e8",
  // 2026-09-02 双向全量同步冻结:selfhost tip ce6b91692(rel 已上线)含 9 条缺 trailer 的
  // fix(v5)(画窗/HUD/委派计费批)；源提交不可改写,只豁免其不可变祖先,证据以
  // T60/T61 浏览器用例 + check-v5-delegate-billing-requestid.ts 部署门补齐。
  "ce6b91692c8b87a59be81e50fdc145e0da045ace",
  // 2026-09-03 反合期间 selfhost 又上线 rel-7a5617aaa(63ecbf9d8 Cursor Fable 卡死 /
  // e309f2a59 委派转录合并,均缺 trailer);源提交不可改写,只豁免其不可变祖先。
  "7a5617aaa50f06d13d2b9da8ec8d3d2e4a5d2a25",
  // 2026-09-04 全量正向同步冻结:selfhost tip c8e4e8b6e(rel-c8e4e8b6e-20260903-182849
  // 已上线)含 6 条缺 trailer 的 fix(v5)(OCV5-94 lazy read path 1f0598984/4e1541c49、
  // Sand extendedUsage 计费 9315cd2fd/ec9335b41、proxy sponsorship d70acbdff、terminal
  // red card c8e4e8b6e);源提交不可改写,只豁免其不可变祖先,后续 commit 逐条走 trailer 门。
  "c8e4e8b6e29906ed9369c5ad5fe0f4dcc07b3b11",
  // 2026-09-05 全量正向同步冻结:selfhost 2e1c90c87 已上线;只豁免其不可变祖先。含 P1 桌面底座(旗关)/GPT-6 Astra/R5 文献/UI 审计/egress 蓝绿;禁止 amend 源提交。
  "2e1c90c87bf8653c70b4be9d9a350825711b5828",
  // 2026-09-06 全量正向同步冻结:selfhost 30ef9a3e4 已上线(rel-30ef9a3e4-20260906-021259);
  // 含 0269-0274 计费/Fable5 下架/GPT-6 队长引擎;只豁免其不可变祖先,禁止 amend 源提交。
  "30ef9a3e4c2d8fd290c1c38951381e264a2c25ba",
  // 2026-09-06 全量正向同步冻结:selfhost 3dfd897f7 已上线(rel-3dfd897f7-20260906-132423);
  // 含 0276 Grok 用量/API-key cursor 直出/OCV5-121 queued consumer/#559 单测挂死修复/#560 看门狗;
  // 只豁免其不可变祖先,禁止 amend 源提交。
  "3dfd897f7e92d77588016931fea228cac993bf94",
  // 2026-09-07 第二批正向同步冻结:selfhost 0a7068cd0 已上线(rel-0a7068cd0-20260906-191254);
  // 含 d3ac73b5f Grok Build 周额度权重/663df73a3 API 接入分区 + 0277/反合商业 3f50647c4(#562-#564);
  // 只豁免其不可变祖先,禁止 amend 源提交。
  "0a7068cd04ec05a50881c2359a507de21a077262",
  // 2026-09-08 正向同步冻结 tip:selfhost 01885e894 已上线(曾为 live sourceCommit);
  // 只豁免其不可变祖先(含 2803a91e7 trailer 格式非法、090702dfe 声明 none 无 waiver 两条已上线提交);
  // 禁止 amend 源提交;后续新提交仍逐条走 trailer 门。
  "01885e894269b2d03346732a0ab41a450ecf2613",
  // 2026-09-08 selfhost 8ab8a57c8 已上线(rel-8ab8a57c8-20260908-125444,live sourceCommit);
  // 其祖先 f496228de(OCV5-171 CC Switch ASCII provider 名)trailer 写成 "OCV5-171 follow-up"
  // 格式非法,源提交不可改写,只豁免其不可变祖先。之后的新提交仍逐条走 trailer 门
  // (已 mutation 验证:tip 之上再加一条坏 trailer 的 fix(v5) 仍会红)。
  "8ab8a57c82eee96028fe4d9b1015d3593c9e9334",
  // 2026-09-19: selfhost rel-b019bfb00-20260918-182002 is live (restore-banner
  // fix(v5) shipped without Incident trailer). Freeze this tip only; cherry-picks
  // after it still go through the trailer gate (OCV5-224 registered separately).
  "b019bfb00be9c9d3363d37050e9e5b2e9c8ea5c1",
  // 2026-10-01: 197735db7 was pushed to feat/v5-selfhost before the trailer
  // gate ran. Shared branch forbids rewriting it. Deploy failed before it
  // became live. Freeze this tip only; later commits still go through the gate.
  "197735db77dfbf05280c526963ae04846544cabe",
  // OCV5-308: preserve all immutable commercial fences and freeze imported selfhost history.
  "839ad442098f8e68e0b9fd2b0e8f01519334031e",
  "f4f1430885612c9d377b7495831fb08375d0c6cb",
  "3772295e774a6c50406e3d975f5136f590834be3",
  // 2026-11-10 user chose to freeze the live selfhost history instead of renewing
  // expiring waivers: rel-3a4aba64d is live and its commits (793c4f0b among them)
  // cannot be rewritten. Only its ancestors are exempt; later commits still go
  // through the trailer gate.
  "3a4aba64d1e9a54a4915d40606c5977296bd59bb",
  // 2026-11-14 user approved freezing the already-live commercial sync baseline
  // (rel-578837176, merged into selfhost via OCV5-763) instead of renewing
  // expiring Oct-2026 waivers (6fda2cdf et al.). Reachable on both editions;
  // only its immutable ancestors are exempt, later commits still go through the gate.
  "57883717626705624dfd39e53f782297a6d3af88",
  "74e7a6beafd922134b3b8402a7d942fb1c96b02f", // 2026-12-07 commercial sync: freeze imported live feat/v5-selfhost history tip
  // 2026-12-09 OCV5-1163 single-trunk unification: final frozen live feat/v5-selfhost tip
  // (rel-fde7ff334-20261208-201535, Wave 1+2 P0/P1). Exempt only its immutable ancestors;
  // all future unified commits on feat/v5-aurora-rewrite remain under the normal trailer gate.
  "fde7ff334c9d4f66baa768358df677832e24f0e2",
] as const;

// OCV5-180: user-approved (2026-09-08) exact immutable format repair, not an
// imported-history exemption. The full SHA binds the original tree and message;
// the mapped ID must still satisfy ALL ordinary manifest/proof/lineage checks.
function normalizeImmutableIncidentTrailer(sha: string, trailer: string): string {
  // User-approved 2026-11-02 exact historical closure: the copy guard joins
  // the existing capacity incident and must pass its ordinary proof/lineage checks.
  // User-approved 2026-11-09 (t1669u) exact historical closure for OCV5-376 expired
  // Incident:none waivers. Full SHA + exact trailer only; ordinary INC/proof/lineage required.
  if (
    sha === "8f8d44fc2697ec7a80555f7f003b6ca64dc022b0"
    && trailer === "none (preset kept a stale model; found in the OCV5-376 startup-log review)"
  ) {
    return "INC-20261011-GENERAL-ASSISTANT-STALE-MODEL";
  }
  if (
    sha === "785b3e0425e9ccc1720043c501946c31abfea22b"
    && trailer === "none (latent; no user report — found during the OCV5-376 test-suite change)"
  ) {
    return "INC-20261011-LAZY-TOOL-BODY-REJECT-CACHE";
  }
  if (
    sha === "793c4f0b15928a59eaaedab3f8ba6194d1fb496a"
    && trailer === "none (user-facing copy only; no behavior change)"
  ) {
    return "INC-20261013-CODEX-CAPACITY-NOT-AVAILABLE";
  }
  if (
    sha === "f496228de43718852cebda8fb9f35eb0e9c3a9c0"
    && trailer === "OCV5-171 follow-up"
  ) {
    return "INC-20260908-CC-SWITCH-ASCII-NAME";
  }
  if (
    sha === "7b2ae241d6445042fb196cfc1ca03c063aab2fb8"
    && trailer === "OCV5-220 in-flight consult card showed missing-field copy as"
  ) {
    return "INC-20260915-ADVISOR-CONSULT-CARD";
  }
  return trailer;
}

function checkTrailerClosure(): number {
  if (process.env.OC_V5_ENFORCE_FIX_TRAILER_GATE !== "1") {
    process.stdout.write(
      "[incident-regressions] fix(v5) Incident trailer gate disabled by default (set OC_V5_ENFORCE_FIX_TRAILER_GATE=1 to opt in)\n",
    );
    return 0;
  }
  const start = resolveTrailerGateStart();
  if (start === null) {
    // marker 尚未提交 = 门本身还没合入 → 还没到生效的时候,不冒充检查过。
    process.stdout.write(
      "[incident-regressions] trailer 闭环门尚未生效(marker 未提交),本次跳过\n",
    );
    return 0;
  }
  try {
    git("cat-file", "-e", `${start}^{commit}`);
    execFileSync("git", ["merge-base", "--is-ancestor", start, "HEAD"], { cwd: ROOT });
  } catch {
    // 起点不可达有两种原因,必须区别对待 —— 此前一律 WARN 跳过,等于把
    // "门失效" 伪装成 "门通过"(2026-07-26 实测:分支 rebase 后原 SHA 消失,
    // 整道门安静地什么都没查)。
    //   · 真·浅克隆:历史确实取不到,跳过是唯一选择(但要说清楚)。
    //   · 完整克隆却找不到起点:起点写错了或被 rebase 冲掉 → 这是门坏了,必须红。
    const shallow = (() => {
      try {
        return git("rev-parse", "--is-shallow-repository").trim() === "true";
      } catch {
        return false;
      }
    })();
    if (shallow) {
      process.stdout.write(
        "[incident-regressions] WARN: 浅克隆,trailer 闭环门起点不可达,本次跳过该门\n",
      );
      return 0;
    }
    fail(
      `trailer 闭环门锚点 ${start.slice(0, 12)}(${TRAILER_GATE_MARKER} 的引入 commit)在完整克隆里不可达 —— ` +
        "这道门当前什么都没在检查。marker 文件被删/被重写历史都会导致这个状态。",
    );
    return 0;
  }
  const waivers = parseWaivers();
  const today = new Date().toISOString().slice(0, 10);
  for (const tip of IMPORTED_TRAILER_HISTORY_TIPS) {
    try {
      git("cat-file", "-e", `${tip}^{commit}`);
      execFileSync("git", ["merge-base", "--is-ancestor", tip, "HEAD"], { cwd: ROOT });
    } catch {
      fail(`冻结的 trailer import tip ${tip.slice(0, 12)} 不可达 HEAD，拒绝静默失效`);
    }
  }
  // 冻结 tip 的祖先集合只算一次(一次 rev-list),而不是每个提交 × 每个 tip 各起一个 git 进程:
  // 个人版 start..HEAD 有上千个提交、tip 二十多个,逐个 merge-base 要跑十几分钟(OCV5-376)。
  // 语义不变:sha 是某个冻结 tip 的祖先(含 tip 自身)即豁免;start..HEAD 里的提交都不是
  // start 的祖先,所以排除 ^start 不会漏判。
  const frozenImported = new Set(
    git("rev-list", ...IMPORTED_TRAILER_HISTORY_TIPS, `^${start}`)
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const isFrozenImportedCommit = (sha: string): boolean => frozenImported.has(sha);
  // 拓扑范围不够:CI 检出的是 PR 的 **merge ref**(base + head 的合并态),于是 base 侧
  // 在本 PR 排队期间新合入的 commit 与 head 侧的锚点 commit 是并行两支 —— 它们不是锚点
  // 的祖先,`start..HEAD` 会把它们一并捞进来,门于是拦住别人的提交(2026-07-26 实测拦到
  // 另一会话的 0191 commit)。再叠加时间维度:早于锚点的提交一律不判,因为那些作者在
  // 提交时这道门还不存在。
  const anchorTs = Number(git("log", "-1", "--format=%ct", start));
  const log = git("log", "--no-merges", "--format=%H%x1f%s%x1f%b%x1f%ct%x1e", `${start}..HEAD`);
  let checked = 0;
  for (const entry of log.split("\x1e").map((line) => line.trim()).filter(Boolean)) {
    const [sha, subject, body = "", committedAt = ""] = entry.split("\x1f");
    // 并行合入的旧提交:锚点之后(拓扑)但早于锚点(时间)→ 门当时还不存在,不判。
    if (Number.isFinite(anchorTs) && Number(committedAt) < anchorTs) continue;
    if (isFrozenImportedCommit(sha)) continue;
    if (!/^fix\(v5\)/.test(subject)) continue;
    const touched = commitFiles(sha);
    if (!touched.some((file) => TRAILER_GATE_SURFACES.some((prefix) => file.startsWith(prefix)))) continue;
    checked += 1;
    let trailer = /^Incident:[ \t]*(.+)$/m.exec(body)?.[1]?.trim();
    if (!trailer) {
      const waiver = waivers.get(sha.slice(0, 8));
      const incident = manifest.incidents.find((item) =>
        [item.rootFixCommit, ...(item.coverageCommits ?? [])]
          .some((candidate) => sha.startsWith(candidate))
      );
      const exactImmutableEmergency =
        sha === "aa583b702d5e454801e90ff3c6b25df38e808a98"
        && waiver?.emergencyMissingTrailer === true
        && incident?.id === "INC-20260804-RETRY-ERROR-REDCARD"
        && incident.rootFixCommit === "aa583b70";
      // 用户逐条批准（ae3b779 2026-11-06，de3ca8e4 2026-11-08，5ea7553fe 2026-12-08，3dcf64963 2026-12-21）：已推送、不可改写的缺 trailer
      // 提交。只放行这些完整 SHA，需 commit 完全相等的未过期 waiver；不写入
      // IMPORTED_TRAILER_HISTORY_TIPS。与 check-v5-fix-trailers.sh 的 PUSHED_MISSING_TRAILER_SHAS 保持一致。
      const pushedMissingTrailerException =
        [
          "ae3b77946db724b6b53b717aceeb5506213158c0",
          "de3ca8e4c1a801499aa771172924af06f09d0c8d",
          "5ea7553fe3c47e7be051a4667d09ef9be9362226",
          "3dcf64963a9c5f752d490f0a059953022c6f9f61",
        ].includes(sha)
        && waiver?.commit === sha;
      if (!exactImmutableEmergency && !pushedMissingTrailerException) {
        fail(`${sha.slice(0, 8)} "${subject}" 触碰用户可见面但缺 trailer:`
          + "Incident: INC-YYYYMMDD-SLUG,或仅对已登记 exact P0 containment 使用带审批的 emergencyMissingTrailer waiver");
      }
      if (waiver && waiver.expiresAt < today) fail(`${sha.slice(0, 8)} 的 trailer 例外 waiver 已于 ${waiver.expiresAt} 过期`);
      continue;
    }
    const normalizedTrailer = normalizeImmutableIncidentTrailer(sha, trailer);
    if (normalizedTrailer !== trailer) {
      process.stdout.write(`[incident-regressions] exact immutable trailer mapping ${sha}: ${trailer} → ${normalizedTrailer} (ordinary closure required)\n`);
    }
    trailer = normalizedTrailer;
    if (/^none\b/.test(trailer)) {
      const waiver = waivers.get(sha.slice(0, 8));
      if (!waiver) fail(`${sha.slice(0, 8)} 声明 Incident: none,但 incident-waivers.json 里没有对应 waiver`);
      if (waiver.expiresAt < today) {
        // 2026-11-01 管家批准的单 SHA 不可变例外。da9cd548 已上线，源提交不可改写，
        // 原 waiver 于 2026-10-31 过期。不延长这份 waiver，也不把该提交或其祖先写入
        // IMPORTED_TRAILER_HISTORY_TIPS。只放行这一个完整 SHA。
        const stewardImmutableExpiredWaiver =
          sha === "da9cd5484db3b0e5c882f4032ee09685c4e5b5a7"
          && waiver.commit === sha
          && waiver.expiresAt === "2026-10-31";
        if (!stewardImmutableExpiredWaiver) fail(`${sha.slice(0, 8)} 的 waiver 已于 ${waiver.expiresAt} 过期`);
      }
      continue;
    }
    if (!/^INC-[0-9]{8}-[A-Z0-9-]{3,40}$/.test(trailer)) {
      // fbb9020fd was pushed as Incident: OCV5-276. The shared branch forbids
      // rewriting it. The waiver records the user-approved smoke-only fix.
      const ticketWaiver = waivers.get(sha.slice(0, 8));
      if (
        sha === "fbb9020fd81fc4c7853ad48a8b382c287d1c2d43"
        && trailer === "OCV5-276"
        && ticketWaiver
        && ticketWaiver.expiresAt >= today
      ) continue;
      fail(`${sha.slice(0, 8)} 的 Incident trailer 格式非法:${trailer}`);
    }
    const incident = manifest.incidents.find((item) => item.id === trailer);
    if (!incident) fail(`${sha.slice(0, 8)} 指向的 ${trailer} 不在 incidents.json 内(补登记后再合)`);
    const lineage = [incident.rootFixCommit, ...(incident.coverageCommits ?? [])];
    if (!lineage.some((candidate) => sha.startsWith(candidate))) {
      fail(`${sha.slice(0, 8)} 声明 ${trailer},但该事故的 rootFixCommit/coverageCommits 未包含本 commit`);
    }
  }
  return checked;
}

const trailerChecked = checkTrailerClosure();
if (TRAILER_ONLY) {
  process.stdout.write(
    `[incident-regressions] PASS (trailer-only): trailer-closure checked ${trailerChecked} fix(v5) commits\n`,
  );
  process.exit(0);
}
const proofDebtSummary = EDITION === "selfhost"
  ? `selfhost proof debt ${selfhostProofDebt.size}/${SELFHOST_PROOF_DEBT_CEILING}, proofPending ${proofPending}/${SELFHOST_PROOF_PENDING_BASELINE}`
  : `proofPending ${proofPending}/${PROOF_PENDING_BASELINE}`;

for (const note of pendingRunners) {
  process.stdout.write(`[incident-regressions] pending-runner: ${note}\n`);
}
process.stdout.write(
  `[incident-regressions] PASS: ${manifest.incidents.length} P0/P1/P2 incidents, ${linked.size} regression artifacts, `
  + `assertion debt ${assertionDebt}/${ASSERTION_DEBT_BASELINE}, ${proofDebtSummary}, `
  + `trailer-closure checked ${trailerChecked} fix(v5) commits, fixed live matrix locked\n`,
);
