#!/usr/bin/env tsx
/**
 * One-click full sync preflight for feat/v5-selfhost -> feat/v5-aurora-rewrite.
 *
 * Runs with --keep-going enabled by default so every topology, migration,
 * incident-trailer/lineage, commercial/orphan gate, and T2 surface check
 * reports in a single pass instead of forcing serial fixup PRs.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function resolveTsxCommand(evalRoot: string, repoRoot: string): { cmd: string; prefixArgs: string[] } {
  const candidates = [
    join(evalRoot, "node_modules/.bin/tsx"),
    join(repoRoot, "node_modules/.bin/tsx"),
    join(DEFAULT_ROOT, "node_modules/.bin/tsx"),
  ];
  for (const bin of candidates) {
    if (existsSync(bin)) {
      return { cmd: bin, prefixArgs: [] };
    }
  }
  return { cmd: "npx", prefixArgs: ["--no-install", "tsx"] };
}
const TRAILER_SURFACES = [
  "packages/gateway/",
  "packages/commercial/",
  "packages/web-react/",
  "packages/protocol/",
  "packages/storage/",
  "packages/kernel/",
];
export const MERGE_STRATEGY_REMINDER =
  "商业主干 feat/v5-aurora-rewrite 必须使用 --merge (gh pr merge --merge / git merge --no-ff)，严禁 --squash（--squash 会抹除 PR head 父提交致 same-tree 失效，并可能合成缺 Incident trailer 的违规 fix(v5) 提交）。";

export type CheckStatus = "pass" | "warn" | "fail" | "skipped";

export interface CheckItem {
  id: string;
  section: "topology" | "migrations" | "incidents" | "gates" | "t2";
  status: CheckStatus;
  durationMs: number;
  summary: string;
  details?: string[];
}

export interface T2SurfaceAssessment {
  touchedCategories: string[];
  matchedFiles: Record<string, string[]>;
  destructiveDdlFiles: string[];
  requiresCrossFamilyT2Audit: boolean;
  requiresManualMigrationDualLock: boolean;
  recommendedDeployFlags: string[];
}

export interface PreflightOptions {
  root: string;
  fromRef: string;
  fromExplicit: boolean;
  toRef: string;
  skipSlow: boolean;
  json: boolean;
  keepGoing: boolean;
}

export interface PreflightReport {
  ok: boolean;
  partial: boolean;
  evaluatedTree: string;
  fromRef: string;
  fromSha: string | null;
  toRef: string;
  toSha: string | null;
  mergeBase: string | null;
  incomingCommits: number;
  unbackmergedCommits: number;
  unbackmergedFiles: number;
  conflictFiles: string[];
  mergeStrategyReminder: string;
  t2: T2SurfaceAssessment;
  checks: CheckItem[];
}

export function parsePreflightArgs(argv: string[]): PreflightOptions {
  let root = DEFAULT_ROOT;
  let fromRef = "origin/feat/v5-selfhost";
  let fromExplicit = false;
  let toRef = "HEAD";
  let skipSlow = false;
  let json = false;
  let keepGoing = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--from") {
      fromRef = argv[++i] ?? "";
      fromExplicit = true;
    } else if (arg.startsWith("--from=")) {
      fromRef = arg.slice("--from=".length);
      fromExplicit = true;
    } else if (arg === "--to") {
      toRef = argv[++i] ?? "";
    } else if (arg.startsWith("--to=")) {
      toRef = arg.slice("--to=".length);
    } else if (arg === "--root") {
      root = resolve(argv[++i] ?? ".");
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else if (arg === "--skip-slow") {
      skipSlow = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--keep-going") {
      keepGoing = true;
    } else if (arg === "--no-keep-going" || arg === "--fail-fast") {
      keepGoing = false;
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: tsx scripts/oc-sync-preflight.ts [--from <ref>] [--to <ref>] [--skip-slow] [--json] [--keep-going]\n",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!fromRef || !toRef) throw new Error("--from and --to must be non-empty refs");
  return { root, fromRef, fromExplicit, toRef, skipSlow, json, keepGoing };
}

function runGit(root: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function resolveCommit(root: string, ref: string): string | null {
  const res = runGit(root, ["rev-parse", "--verify", `${ref}^{commit}`]);
  return res.status === 0 && /^[0-9a-f]{40}$/.test(res.stdout) ? res.stdout : null;
}

function parseConflictPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const line of output.split("\n")) {
    const m = /^CONFLICT \([^)]+\): .*?(?: in | for )(.+)$/.exec(line.trim());
    if (m?.[1]) paths.add(m[1].trim());
  }
  return [...paths].sort();
}

function checkTopology(
  opts: PreflightOptions,
): {
  check: CheckItem;
  resolvedFromRef: string;
  fromSha: string | null;
  toSha: string | null;
  mergeBase: string | null;
  mergedTreeSha: string | null;
  incomingCommits: number;
  unbackmergedCommits: number;
  unbackmergedFiles: number;
  conflictFiles: string[];
} {
  const started = Date.now();
  let resolvedFromRef = opts.fromRef;
  let fromSha = resolveCommit(opts.root, resolvedFromRef);
  if (!fromSha && !opts.fromExplicit && resolvedFromRef === "origin/feat/v5-selfhost") {
    const localFallback = resolveCommit(opts.root, "feat/v5-selfhost");
    if (localFallback) {
      resolvedFromRef = "feat/v5-selfhost";
      fromSha = localFallback;
    }
  }
  const toSha = resolveCommit(opts.root, opts.toRef);
  if (!fromSha || !toSha) {
    return {
      check: {
        id: "git-topology",
        section: "topology",
        status: "fail",
        durationMs: Date.now() - started,
        summary: `无法解析同步引用: from=${resolvedFromRef}(${fromSha ?? "missing"}) to=${opts.toRef}(${toSha ?? "missing"})`,
        details: [MERGE_STRATEGY_REMINDER],
      },
      resolvedFromRef,
      fromSha,
      toSha,
      mergeBase: null,
      mergedTreeSha: null,
      incomingCommits: 0,
      unbackmergedCommits: 0,
      unbackmergedFiles: 0,
      conflictFiles: [],
    };
  }

  const mb = runGit(opts.root, ["merge-base", toSha, fromSha]);
  const mergeBase = mb.status === 0 && /^[0-9a-f]{40}$/.test(mb.stdout) ? mb.stdout : null;
  const incomingCommits = Number(runGit(opts.root, ["rev-list", "--count", `${toSha}..${fromSha}`]).stdout || "0");
  const unbackmergedCommits = Number(runGit(opts.root, ["rev-list", "--count", `${fromSha}..${toSha}`]).stdout || "0");
  const unbackmergedFiles = mergeBase
    ? runGit(opts.root, ["diff", "--name-only", `${mergeBase}..${toSha}`]).stdout.split("\n").filter(Boolean).length
    : 0;

  const mt = runGit(opts.root, ["merge-tree", "--write-tree", "--messages", toSha, fromSha]);
  const combined = `${mt.stdout}\n${mt.stderr}`;
  const conflictFiles = mt.status === 0 ? [] : parseConflictPaths(combined);
  const firstTreeLine = mt.stdout.split("\n")[0]?.trim() ?? "";
  const mergedTreeSha = mt.status === 0 && /^[0-9a-f]{40}$/.test(firstTreeLine) ? firstTreeLine : null;
  const hasConflict = mt.status !== 0 || !mergedTreeSha;

  const details = [
    `merge-base=${mergeBase?.slice(0, 12) ?? "none"} incoming=${incomingCommits} commits unbackmerged=${unbackmergedCommits} commits (${unbackmergedFiles} files)`,
    MERGE_STRATEGY_REMINDER,
  ];
  if (hasConflict) {
    details.push(
      conflictFiles.length > 0
        ? `检测到 ${conflictFiles.length} 个合并冲突文件: ${conflictFiles.slice(0, 15).join(", ")}`
        : `git merge-tree 退出码 ${mt.status}: ${combined.split("\n").slice(0, 5).join(" | ")}`,
    );
  } else if (unbackmergedFiles > 50) {
    details.push(`提示: 商业分支领先基线 ${unbackmergedFiles} 个未反合漂移文件，上线后请及时反合回 feat/v5-selfhost`);
  }

  return {
    check: {
      id: "git-topology",
      section: "topology",
      status: hasConflict ? "fail" : unbackmergedFiles > 50 ? "warn" : "pass",
      durationMs: Date.now() - started,
      summary: hasConflict
        ? `只读合并预演存在冲突 (${conflictFiles.length || "unknown"} 个文件)`
        : `无合并冲突 (待合入 ${incomingCommits} commits，商业未反合漂移 ${unbackmergedFiles} files)`,
      details,
    },
    resolvedFromRef,
    fromSha,
    toSha,
    mergeBase,
    mergedTreeSha,
    incomingCommits,
    unbackmergedCommits,
    unbackmergedFiles,
    conflictFiles,
  };
}

function loadFrozenLegacyMigrations(root: string): Set<string> {
  const freezePath = join(root, "scripts/migration-legacy-freeze.json");
  if (!existsSync(freezePath)) return new Set();
  const parsed = JSON.parse(readFileSync(freezePath, "utf8")) as {
    frozenVersions?: string[];
    versions?: string[];
  };
  return new Set([...(parsed.frozenVersions ?? []), ...(parsed.versions ?? [])]);
}

function checkMigrations(repoRoot: string, evalRoot: string, toSha: string, fromSha: string): CheckItem {
  const started = Date.now();
  const addedRaw = runGit(repoRoot, [
    "diff",
    "--name-only",
    "--diff-filter=AR",
    `${toSha}...${fromSha}`,
    "--",
    "packages/commercial/src/db/migrations",
  ]).stdout;
  const incomingFiles = addedRaw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".sql"));
  const frozenLegacy = loadFrozenLegacyMigrations(evalRoot);
  const illegalFourDigit: string[] = [];

  for (const rel of incomingFiles) {
    const base = rel.split("/").pop() ?? "";
    const version = base.replace(/\.sql$/, "");
    if (/^\d{4}_/.test(base) && !frozenLegacy.has(version)) {
      illegalFourDigit.push(base);
    }
  }

  const details: string[] = [];
  if (illegalFourDigit.length > 0) {
    details.push(
      `发现 ${illegalFourDigit.length} 个 4 位旧号段新迁移 (${illegalFourDigit.join(", ")}) —— 商业版已冻结 4 位号段，请改名为 14 位时间戳 YYYYMMDDHHMMSS_<slug>.sql 并登记 deploy/v5/release-metadata.json`,
    );
  }

  const orderScript = join(evalRoot, "scripts/check-migration-order.ts");
  let orderFailed = false;
  if (!existsSync(orderScript)) {
    orderFailed = true;
    details.push(`缺失必需迁移号段校验脚本 ${orderScript}，fail-closed 阻断`);
  } else {
    const tsx = resolveTsxCommand(evalRoot, repoRoot);
    const res = spawnSync(tsx.cmd, [...tsx.prefixArgs, orderScript], {
      cwd: evalRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (res.status !== 0) {
      orderFailed = true;
      const tail = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().split("\n").slice(-6);
      details.push(...tail);
    }
  }

  const failed = illegalFourDigit.length > 0 || orderFailed;
  return {
    id: "migration-order-and-format",
    section: "migrations",
    status: failed ? "fail" : "pass",
    durationMs: Date.now() - started,
    summary: failed
      ? `迁移预检未通过 (4 位旧号段新增=${illegalFourDigit.length}, lint:migration-order=${orderFailed ? "FAIL" : "OK"})`
      : `迁移号段合规 (本次新增 SQL=${incomingFiles.length}，无新增 4 位旧号段且 lint:migration-order 通过)`,
    details: details.length > 0 ? details : undefined,
  };
}

function extractImportedTrailerTips(root: string): string[] {
  const gatePath = join(root, "scripts/check-v5-incident-regressions.ts");
  if (!existsSync(gatePath)) return [];
  const src = readFileSync(gatePath, "utf8");
  const blockMatch = /IMPORTED_TRAILER_HISTORY_TIPS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(src);
  if (!blockMatch?.[1]) return [];
  return [...blockMatch[1].matchAll(/"([0-9a-f]{40})"/g)].map((m) => m[1]!);
}

function loadWaiverCommits(root: string): Set<string> {
  const waiverPath = join(root, "e2e/session-display/incident-waivers.json");
  if (!existsSync(waiverPath)) return new Set();
  const today = new Date().toISOString().slice(0, 10);
  const raw = JSON.parse(readFileSync(waiverPath, "utf8")) as {
    waivers?: Array<{ commit?: string; expiresAt?: string }>;
  };
  const out = new Set<string>();
  for (const w of raw.waivers ?? []) {
    if (w.commit && (!w.expiresAt || w.expiresAt >= today)) {
      out.add(w.commit.slice(0, 8));
      out.add(w.commit);
    }
  }
  return out;
}

function extractManifestShas(manifestJson: string): Set<string> {
  const out = new Set<string>();
  const parsed = JSON.parse(manifestJson) as {
    incidents?: Array<{ id: string; rootFixCommit?: string; coverageCommits?: string[] }>;
  };
  for (const inc of parsed.incidents ?? []) {
    for (const sha of [inc.rootFixCommit, ...(inc.coverageCommits ?? [])]) {
      if (typeof sha === "string" && sha.length > 0) out.add(`${inc.id}:${sha}`);
    }
  }
  return out;
}

function resolveParentCountsBatch(root: string, shas: Iterable<string>): Map<string, number> {
  const unique = [...new Set(shas)].filter((s) => /^[0-9a-f]{7,40}$/i.test(s));
  const counts = new Map<string, number>();
  if (unique.length === 0) return counts;
  const CHUNK = 300;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const res = runGit(root, ["rev-list", "--no-walk", "--parents", "--ignore-missing", ...slice]);
    if (res.status !== 0 || !res.stdout) continue;
    for (const line of res.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 1) {
        const full = parts[0]!;
        const parentCount = parts.length - 1;
        counts.set(full, parentCount);
        for (const orig of slice) {
          if (full.startsWith(orig)) counts.set(orig, parentCount);
        }
      }
    }
  }
  return counts;
}

function detectMergeCommitsInManifest(
  root: string,
  manifestJson: string,
  label: string,
  grandfathered: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  const parsed = JSON.parse(manifestJson) as {
    incidents?: Array<{
      id: string;
      rootFixCommit?: string;
      coverageCommits?: string[];
      regressions?: Array<{ path?: string }>;
    }>;
  };
  const allShas: string[] = [];
  for (const inc of parsed.incidents ?? []) {
    for (const s of [inc.rootFixCommit, ...(inc.coverageCommits ?? [])]) {
      if (typeof s === "string" && s.length > 0) allShas.push(s);
    }
  }
  const parentCounts = resolveParentCountsBatch(root, allShas);

  for (const inc of parsed.incidents ?? []) {
    const shas = [inc.rootFixCommit, ...(inc.coverageCommits ?? [])].filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
    const mergeShas: string[] = [];
    for (const sha of shas) {
      const pCount = parentCounts.get(sha);
      if (pCount !== undefined && pCount >= 2) {
        mergeShas.push(sha);
        if (!grandfathered.has(`${inc.id}:${sha}`)) {
          problems.push(
            `${label} ${inc.id}: 新增/变更血缘提交 ${sha} 是 merge commit (${pCount} parents)，禁止入账本血缘`,
          );
        }
      }
    }
    if (mergeShas.length > 0 && Array.isArray(inc.regressions) && inc.regressions.length > 0) {
      const touched = new Set<string>();
      for (const sha of shas) {
        const shown = runGit(root, ["show", "--format=", "--name-only", sha]);
        if (shown.status === 0 && shown.stdout) {
          for (const f of shown.stdout.split("\n")) {
            if (f.trim()) touched.add(f.trim());
          }
        }
      }
      const anchored = inc.regressions.some((r) => typeof r.path === "string" && touched.has(r.path));
      if (!anchored && touched.size === 0) {
        problems.push(
          `${label} ${inc.id}: merge commit (${mergeShas.join(", ")}) 导致血缘改动文件集为空，无法锚定任何回归证据`,
        );
      }
    }
  }
  return problems;
}

function checkIncidentLineageAndTrailers(repoRoot: string, evalRoot: string, toSha: string, fromSha: string): CheckItem {
  const started = Date.now();
  const problems: string[] = [];

  const baseManifest = runGit(repoRoot, ["show", `${toSha}:e2e/session-display/incidents.json`]);
  const grandfathered =
    baseManifest.status === 0 && baseManifest.stdout.startsWith("{")
      ? extractManifestShas(baseManifest.stdout)
      : new Set<string>();

  const evalManifestPath = join(evalRoot, "e2e/session-display/incidents.json");
  if (existsSync(evalManifestPath)) {
    problems.push(
      ...detectMergeCommitsInManifest(repoRoot, readFileSync(evalManifestPath, "utf8"), "评估树", grandfathered),
    );
  }
  if (fromSha !== toSha) {
    const incomingManifest = runGit(repoRoot, ["show", `${fromSha}:e2e/session-display/incidents.json`]);
    if (incomingManifest.status === 0 && incomingManifest.stdout.startsWith("{")) {
      problems.push(
        ...detectMergeCommitsInManifest(repoRoot, incomingManifest.stdout, "源分支", grandfathered),
      );
    }
  }

  const reachableTips = extractImportedTrailerTips(evalRoot).filter((tip) => resolveCommit(repoRoot, tip) !== null);
  const frozen = new Set<string>();
  if (reachableTips.length > 0) {
    const revList = runGit(repoRoot, ["rev-list", ...reachableTips]);
    if (revList.status === 0 && revList.stdout) {
      for (const sha of revList.stdout.split("\n")) {
        if (sha.trim()) frozen.add(sha.trim());
      }
    }
  }
  const waivers = loadWaiverCommits(evalRoot);
  const log = runGit(repoRoot, [
    "log",
    "--no-merges",
    "--format=%H%x1f%s%x1f%b%x1e",
    `${toSha}..${fromSha}`,
  ]).stdout;

  const unfencedMissingTrailers: string[] = [];
  for (const entry of log.split("\x1e").map((s) => s.trim()).filter(Boolean)) {
    const [sha = "", subject = "", body = ""] = entry.split("\x1f");
    if (!sha || !/^fix\(v5\)/.test(subject) || frozen.has(sha)) continue;
    const files = runGit(repoRoot, ["show", "--format=", "--name-only", sha]).stdout.split("\n").filter(Boolean);
    if (!files.some((f) => TRAILER_SURFACES.some((prefix) => f.startsWith(prefix)))) continue;
    const trailer = /^Incident:[ \t]*(.+)$/m.exec(body)?.[1]?.trim();
    if (!trailer && !waivers.has(sha) && !waivers.has(sha.slice(0, 8))) {
      unfencedMissingTrailers.push(`${sha.slice(0, 12)} "${subject}"`);
    }
  }
  if (unfencedMissingTrailers.length > 0) {
    problems.push(
      `源分支存在 ${unfencedMissingTrailers.length} 笔触碰受控面但缺 Incident trailer 且未被 IMPORTED_TRAILER_HISTORY_TIPS 覆盖的 fix(v5) 提交: ${unfencedMissingTrailers.slice(0, 6).join("; ")}`,
      `修法: 若源 tip (${fromSha.slice(0, 12)}) 已在个人版正式上线，在 scripts/check-v5-incident-regressions.ts 的 IMPORTED_TRAILER_HISTORY_TIPS 追加冻结该不可变源 tip（严禁 amend 源分支历史）；若属本同步分支新提交，补齐合法 Incident: INC-... trailer。`,
    );
  }

  return {
    id: "incident-trailers-and-lineage",
    section: "incidents",
    status: problems.length > 0 ? "fail" : "pass",
    durationMs: Date.now() - started,
    summary:
      problems.length > 0
        ? `事故血缘/Trailer 预检发现 ${problems.length} 项阻断问题`
        : `事故账本无 merge commit 血缘，且待合入 fix(v5) 提交均满足 trailer / IMPORTED_TRAILER_HISTORY_TIPS 闭环`,
    details: problems.length > 0 ? problems : undefined,
  };
}

function runGateProcessAsync(
  repoRoot: string,
  evalRoot: string,
  id: string,
  scriptRel: string,
  args: string[],
  slow: boolean,
  skipSlow: boolean,
  extraEnv: Record<string, string> = {},
): Promise<CheckItem> {
  if (slow && skipSlow) {
    return Promise.resolve({
      id,
      section: "gates",
      status: "skipped",
      durationMs: 0,
      summary: `已按 --skip-slow 跳过重型证明门 (${scriptRel})`,
    });
  }
  const full = join(evalRoot, scriptRel);
  if (!existsSync(full)) {
    return Promise.resolve({
      id,
      section: "gates",
      status: "fail",
      durationMs: 0,
      summary: `必需证明门脚本缺失 (${scriptRel})，fail-closed 阻断`,
      details: [`在评估树 ${evalRoot} 中未找到必需脚本 ${scriptRel}`],
    });
  }
  return new Promise((resolveItem) => {
    const started = Date.now();
    const tsx = resolveTsxCommand(evalRoot, repoRoot);
    const child = spawn(tsx.cmd, [...tsx.prefixArgs, full, ...args], {
      cwd: evalRoot,
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 180_000);
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (code === 0) {
        resolveItem({
          id,
          section: "gates",
          status: "pass",
          durationMs,
          summary: `${id} 通过 (${durationMs}ms)`,
        });
        return;
      }
      const lines = `${out}\n${err}`
        .trim()
        .split("\n")
        .filter(Boolean)
        .slice(-8);
      resolveItem({
        id,
        section: "gates",
        status: "fail",
        durationMs,
        summary: `${id} 失败 (exit=${code ?? signal ?? "unknown"}, ${durationMs}ms)`,
        details: lines,
      });
    });
  });
}

export function classifyT2Surfaces(
  root: string,
  changedFiles: string[],
  refForSqlContent: string | null,
): T2SurfaceAssessment {
  const matchedFiles: Record<string, string[]> = {
    migrations: [],
    egress: [],
    billing: [],
    auth: [],
    workflows_release: [],
  };
  let touchesWebDist = false;

  for (const f of changedFiles) {
    if (f.startsWith("packages/web-react/") || f.startsWith("packages/protocol/")) {
      touchesWebDist = true;
    }
    if (f.startsWith("packages/commercial/src/db/migrations/") || /migration/i.test(f) && f.endsWith(".sql")) {
      matchedFiles.migrations!.push(f);
    }
    if (/egress/i.test(f) && (f.startsWith("packages/") || f.startsWith("scripts/") || f.startsWith("deploy/"))) {
      matchedFiles.egress!.push(f);
    }
    if (f.startsWith("packages/commercial/") && /(billing|wallet|pricing|quota|ledger|charge)/i.test(f)) {
      matchedFiles.billing!.push(f);
    }
    if (
      (f.startsWith("packages/commercial/") || f.startsWith("packages/gateway/"))
      && /(auth|tenant|turnstile|secret|jwt|oauth|sessionCookie)/i.test(f)
    ) {
      matchedFiles.auth!.push(f);
    }
    if (
      f.startsWith(".github/workflows/")
      || f.startsWith(".github/scripts/")
      || f === "scripts/deploy-v5.sh"
      || f === "scripts/v5-runtime-release-lib.sh"
      || f.startsWith("deploy/v5/")
    ) {
      matchedFiles.workflows_release!.push(f);
    }
  }

  const destructiveDdlFiles: string[] = [];
  const destructiveRe = /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+\S+\s+ALTER\s+COLUMN\s+\S+\s+TYPE)\b/i;
  for (const mig of matchedFiles.migrations!) {
    if (!mig.endsWith(".sql")) continue;
    let sql = "";
    if (refForSqlContent) {
      const shown = runGit(root, ["show", `${refForSqlContent}:${mig}`]);
      if (shown.status === 0) sql = shown.stdout;
    }
    if (!sql && existsSync(join(root, mig))) {
      sql = readFileSync(join(root, mig), "utf8");
    }
    if (destructiveRe.test(sql)) destructiveDdlFiles.push(mig);
  }

  const touchedCategories = Object.entries(matchedFiles)
    .filter(([, list]) => list.length > 0)
    .map(([k]) => k);
  const recommendedDeployFlags: string[] = [];
  if (touchesWebDist) recommendedDeployFlags.push("--with-dist");
  if (matchedFiles.egress!.length > 0) recommendedDeployFlags.push("--egress");

  return {
    touchedCategories,
    matchedFiles,
    destructiveDdlFiles,
    requiresCrossFamilyT2Audit: touchedCategories.length > 0,
    requiresManualMigrationDualLock: matchedFiles.migrations!.some((f) => f.endsWith(".sql")),
    recommendedDeployFlags,
  };
}

function linkIsolatedNodeModules(repoRoot: string, evalRoot: string): void {
  const srcNm = join(repoRoot, "node_modules");
  if (!existsSync(srcNm)) return;
  const dstNm = join(evalRoot, "node_modules");
  mkdirSync(dstNm, { recursive: true });
  for (const entry of readdirSync(srcNm)) {
    if (entry === "@openclaude") continue;
    symlinkSync(join(srcNm, entry), join(dstNm, entry));
  }
  const pkgsDir = join(evalRoot, "packages");
  if (existsSync(pkgsDir)) {
    const scopeDir = join(dstNm, "@openclaude");
    mkdirSync(scopeDir, { recursive: true });
    for (const pkgDir of readdirSync(pkgsDir)) {
      const pkgJsonPath = join(pkgsDir, pkgDir, "package.json");
      if (!existsSync(pkgJsonPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { name?: string };
        if (typeof parsed.name === "string" && parsed.name.startsWith("@openclaude/")) {
          const shortName = parsed.name.slice("@openclaude/".length);
          symlinkSync(join("..", "..", "packages", pkgDir), join(scopeDir, shortName));
        }
      } catch {
        // ignore unreadable package.json
      }
    }
  }
}

function materializeFrozenTree(repoRoot: string, treeSha: string): string {
  const dir = mkdtempSync(join(tmpdir(), "oc-sync-preflight-tree-"));
  const unpack = spawnSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      'git -c tar.umask=0022 -C "$1" archive --format=tar "$2" | tar --no-same-owner -x -C "$3"',
      "--",
      repoRoot,
      treeSha,
      dir,
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (unpack.status !== 0) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`materialize merged tree ${treeSha} failed: ${unpack.stderr}`);
  }
  linkIsolatedNodeModules(repoRoot, dir);
  return dir;
}

export async function runSyncPreflight(opts: PreflightOptions): Promise<PreflightReport> {
  const checks: CheckItem[] = [];
  const topo = checkTopology(opts);
  checks.push(topo.check);

  const shouldContinue = () => opts.keepGoing || !checks.some((c) => c.status === "fail");

  let tempMergedRoot: string | null = null;
  let evalRoot = opts.root;
  let evaluatedTree = "working-tree";
  if (topo.fromSha && topo.toSha && topo.mergedTreeSha) {
    // Always evaluate against the frozen git tree (including fromSha === toSha) so
    // uncommitted dirty files in the working tree can never produce a false green.
    tempMergedRoot = materializeFrozenTree(opts.root, topo.mergedTreeSha);
    evalRoot = tempMergedRoot;
    evaluatedTree = topo.mergedTreeSha;
  } else if (topo.conflictFiles.length > 0) {
    evaluatedTree = "working-tree-on-conflict";
  }

  try {
    if (topo.fromSha && topo.toSha && shouldContinue()) {
      checks.push(checkMigrations(opts.root, evalRoot, topo.toSha, topo.fromSha));
    }
    if (topo.fromSha && topo.toSha && shouldContinue()) {
      checks.push(checkIncidentLineageAndTrailers(opts.root, evalRoot, topo.toSha, topo.fromSha));
    }

    const candidateSha = topo.toSha ?? resolveCommit(opts.root, "HEAD") ?? "0".repeat(40);
    const proofDbEnv: Record<string, string> = {};
    const proofDbUrl = process.env.TEST_DATABASE_URL ?? process.env.OC_V5_PROOF_TEST_DATABASE_URL;
    if (proofDbUrl) proofDbEnv.TEST_DATABASE_URL = proofDbUrl;

    const gateSpecs: Array<{
      id: string;
      script: string;
      args: string[];
      slow: boolean;
      env?: Record<string, string>;
    }> = [
      { id: "gate:check:ci-parity", script: "scripts/check-ci-parity.ts", args: [], slow: false },
      { id: "gate:check:v5:e2e-selectors", script: "scripts/check-v5-e2e-selectors.ts", args: [], slow: false },
      { id: "gate:check:tutorials", script: "scripts/check-v5-tutorials.ts", args: [], slow: false },
      { id: "gate:lint:integ-tiers", script: "scripts/check-integ-tiers.ts", args: [], slow: false },
      {
        id: "gate:grok-cli-compatibility",
        script: "scripts/check-v5-grok-cli-compatibility.ts",
        args: ["--candidate-sha", candidateSha],
        slow: true,
      },
      {
        id: "gate:queued-consumer",
        script: "scripts/check-v5-queued-consumer.ts",
        args: [],
        slow: true,
        env: proofDbEnv,
      },
    ];

    if (shouldContinue()) {
      if (opts.keepGoing) {
        const gateResults = await Promise.all(
          gateSpecs.map((g) => runGateProcessAsync(opts.root, evalRoot, g.id, g.script, g.args, g.slow, opts.skipSlow, g.env)),
        );
        checks.push(...gateResults);
      } else {
        for (const g of gateSpecs) {
          if (!shouldContinue()) break;
          checks.push(await runGateProcessAsync(opts.root, evalRoot, g.id, g.script, g.args, g.slow, opts.skipSlow, g.env));
        }
      }
    }

    let changedFiles: string[] = [];
    if (topo.fromSha && topo.toSha) {
      changedFiles = runGit(opts.root, ["diff", "--name-only", `${topo.toSha}...${topo.fromSha}`])
        .stdout.split("\n")
        .filter(Boolean);
    }
    if (changedFiles.length === 0) {
      changedFiles = runGit(opts.root, ["diff", "--name-only", "HEAD"]).stdout.split("\n").filter(Boolean);
    }
    const t2 = classifyT2Surfaces(opts.root, changedFiles, topo.fromSha);
    const t2Details: string[] = [
      `建议部署参数: ${t2.recommendedDeployFlags.length > 0 ? t2.recommendedDeployFlags.join(" ") : "(默认标准发布，无需 --with-dist / --egress)"}`,
      `人工迁移双锁: ${t2.requiresManualMigrationDualLock ? "需要 (含新增/变更 SQL 迁移)" : "不需要"}`,
      `跨家族 T2 审计 (1+1 上限): ${t2.requiresCrossFamilyT2Audit ? `需要 (触碰: ${t2.touchedCategories.join(", ")})` : "不需要"}`,
    ];
    if (t2.destructiveDdlFiles.length > 0) {
      t2Details.push(`高危破坏性 DDL 告警: ${t2.destructiveDdlFiles.join(", ")} (需商业红线审批)`);
    }
    checks.push({
      id: "t2-surface-and-deploy-plan",
      section: "t2",
      status: t2.destructiveDdlFiles.length > 0 ? "warn" : "pass",
      durationMs: 0,
      summary:
        t2.touchedCategories.length > 0
          ? `识别到 T2 高危面 [${t2.touchedCategories.join(", ")}]，建议部署参数: ${t2.recommendedDeployFlags.join(" ") || "(无额外 flag)"}`
          : "未触碰 T2 高危面",
      details: t2Details,
    });

    const ok = !checks.some((c) => c.status === "fail");
    const partial = checks.some((c) => c.status === "skipped");
    return {
      ok,
      partial,
      evaluatedTree,
      fromRef: topo.resolvedFromRef,
      fromSha: topo.fromSha,
      toRef: opts.toRef,
      toSha: topo.toSha,
      mergeBase: topo.mergeBase,
      incomingCommits: topo.incomingCommits,
      unbackmergedCommits: topo.unbackmergedCommits,
      unbackmergedFiles: topo.unbackmergedFiles,
      conflictFiles: topo.conflictFiles,
      mergeStrategyReminder: MERGE_STRATEGY_REMINDER,
      t2,
      checks,
    };
  } finally {
    if (tempMergedRoot) {
      rmSync(tempMergedRoot, { recursive: true, force: true });
    }
  }
}

function formatHumanReport(report: PreflightReport): string {
  const icon: Record<CheckStatus, string> = {
    pass: "PASS",
    warn: "WARN",
    fail: "FAIL",
    skipped: "SKIP",
  };
  const lines: string[] = [
    `=== OpenClaude V5 Sync Preflight (${report.fromRef} -> ${report.toRef}) ===`,
    `from=${report.fromSha?.slice(0, 12) ?? "unresolved"} to=${report.toSha?.slice(0, 12) ?? "unresolved"} mergeBase=${report.mergeBase?.slice(0, 12) ?? "none"} evaluatedTree=${report.evaluatedTree.slice(0, 24)}`,
    `[策略红线] ${report.mergeStrategyReminder}`,
    "",
  ];
  for (const c of report.checks) {
    lines.push(`[${icon[c.status]}] ${c.id}: ${c.summary}`);
    for (const d of c.details ?? []) {
      lines.push(`    · ${d}`);
    }
  }
  const failCount = report.checks.filter((c) => c.status === "fail").length;
  const warnCount = report.checks.filter((c) => c.status === "warn").length;
  const skipCount = report.checks.filter((c) => c.status === "skipped").length;
  lines.push("");
  lines.push(
    !report.ok
      ? `Result: BLOCKED (${failCount} failed, ${warnCount} warning(s) — fix ALL failures above in one batch before opening PR)`
      : report.partial
        ? `Result: PARTIAL (0 failed, ${skipCount} skipped via --skip-slow, ${warnCount} warning(s) — re-run without --skip-slow for full verification)`
        : `Result: READY (0 failed, ${warnCount} warning(s), ${report.checks.length} total checks)`,
  );
  return `${lines.join("\n")}\n`;
}

const isDirectMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectMain) {
  const opts = parsePreflightArgs(process.argv.slice(2));
  const report = await runSyncPreflight(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatHumanReport(report));
  }
  process.exit(report.ok ? 0 : 1);
}
