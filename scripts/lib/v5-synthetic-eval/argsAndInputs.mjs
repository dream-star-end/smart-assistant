/**
 * CLI argument parsing and frozen helper/case-pack verification for exact
 * synthetic V5 evaluation arms.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertAllowedUid } from "../../v5-synthetic-eval-overlay.mjs";
import {
  AGENT_ID_RE,
  CASE_ID_RE,
  COMMIT_RE,
  DEFAULT_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MODEL_ID_RE,
  SHA256_RE,
  assertRootOwnedSafe,
  fail,
  sha256File,
} from "./shared.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");

function takeValue(args, index, option) {
  if (index + 1 >= args.length || args[index + 1].startsWith("--")) {
    fail(`${option} requires a value`);
  }
  return args[index + 1];
}

export function parseRunArmArgs(args) {
  if (args.length === 0 || ["-h", "--help", "help"].includes(args[0])) {
    return { command: "help" };
  }
  const options = { command: "run-arm", apply: false };
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    if (option === "--apply") {
      options.apply = true;
      continue;
    }
    const value = takeValue(args, index, option);
    index += 1;
    if (option === "--arm") options.arm = value;
    else if (option === "--uid") options.uid = assertAllowedUid(value);
    else if (option === "--engine") options.engine = value;
    else if (option === "--agent-id") options.agentId = value;
    else if (option === "--model") options.model = value;
    else if (option === "--case-pack") options.casePack = value;
    else if (option === "--case-pack-sha") options.casePackSha = value;
    else if (option === "--case-id") options.caseId = value;
    else if (option === "--pair-id") options.pairId = value;
    else if (option === "--order") options.order = value;
    else if (option === "--expected-prompt-delta-sha") {
      options.expectedPromptDeltaSha = value;
    } else if (option === "--base-sha") options.baseCommit = value;
    else if (option === "--candidate-sha") options.candidateCommit = value;
    else if (option === "--reprovision-helper") options.reprovisionHelper = value;
    else if (option === "--reprovision-helper-sha") options.reprovisionHelperSha = value;
    else if (option === "--reprovision-helper-root") options.reprovisionHelperRoot = value;
    else if (option === "--reprovision-helper-tree-sha") options.reprovisionHelperTreeSha = value;
    else if (option === "--turn-helper") options.turnHelper = value;
    else if (option === "--turn-helper-sha") options.turnHelperSha = value;
    else if (option === "--turn-helper-root") options.turnHelperRoot = value;
    else if (option === "--turn-helper-tree-sha") options.turnHelperTreeSha = value;
    else if (option === "--evidence-file") options.evidenceFile = value;
    else if (option === "--timeout-seconds") options.timeoutSeconds = Number(value);
    else fail(`unknown option: ${option}`);
  }
  options.timeoutSeconds ??= DEFAULT_TIMEOUT_SECONDS;
  if (
    !["A", "B"].includes(options.arm)
    || options.uid === undefined
    || !["ccb", "codex"].includes(options.engine)
    || !AGENT_ID_RE.test(options.agentId ?? "")
    || !MODEL_ID_RE.test(options.model ?? "")
    || !CASE_ID_RE.test(options.caseId ?? "")
    || !CASE_ID_RE.test(options.pairId ?? "")
    || !["A_FIRST", "B_FIRST"].includes(options.order)
    || !SHA256_RE.test(options.casePackSha ?? "")
    || !SHA256_RE.test(options.expectedPromptDeltaSha ?? "")
    || !COMMIT_RE.test(options.baseCommit ?? "")
    || !COMMIT_RE.test(options.candidateCommit ?? "")
    || !SHA256_RE.test(options.reprovisionHelperSha ?? "")
    || !SHA256_RE.test(options.reprovisionHelperTreeSha ?? "")
    || !SHA256_RE.test(options.turnHelperSha ?? "")
    || !SHA256_RE.test(options.turnHelperTreeSha ?? "")
    || !Number.isSafeInteger(options.timeoutSeconds)
    || options.timeoutSeconds < 60
    || options.timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    fail("run-arm arguments are incomplete or invalid");
  }
  for (const [name, path] of [
    ["reprovision helper", options.reprovisionHelper],
    ["reprovision helper root", options.reprovisionHelperRoot],
    ["turn helper", options.turnHelper],
    ["turn helper root", options.turnHelperRoot],
    ["case pack", options.casePack],
    ["evidence file", options.evidenceFile],
  ]) {
    if (
      typeof path !== "string"
      || !isAbsolute(path)
      || resolve(path) !== path
      || path.includes("\0")
    ) {
      fail(`${name} must be an absolute normalized path`);
    }
  }
  if (!options.evidenceFile.endsWith(".json")) {
    fail("evidence file must end with .json");
  }
  if (options.arm === "A" && options.candidateCommit !== options.baseCommit) {
    fail("arm A must stage the exact stable base commit");
  }
  if (options.arm === "B" && options.candidateCommit === options.baseCommit) {
    fail("arm B must stage a distinct prompt candidate");
  }
  return options;
}

export function hashSafeTree(root) {
  assertRootOwnedSafe(root, "dir");
  const rootReal = realpathSync(root);
  const hash = createHash("sha256");
  const walk = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = resolve(directory, name);
      const stat = lstatSync(absolute);
      if (stat.isSymbolicLink()) fail(`${absolute} must not be a symlink`);
      if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
        fail(`${absolute} must be root-owned and not group/other writable`);
      }
      if (stat.isDirectory()) {
        walk(absolute);
      } else if (stat.isFile()) {
        const relative = absolute.slice(rootReal.length + 1);
        hash.update(`${sha256File(absolute)}  ${relative}\n`);
      } else {
        fail(`${absolute} must be a regular file or directory`);
      }
    }
  };
  walk(rootReal);
  return hash.digest("hex");
}

export function verifyHelper(
  path,
  expectedSha,
  helperRoot,
  expectedTreeSha,
) {
  assertRootOwnedSafe(path, "file");
  const real = realpathSync(path);
  if (real !== path) fail(`helper path must already be canonical: ${path}`);
  assertRootOwnedSafe(helperRoot, "dir");
  const rootReal = realpathSync(helperRoot);
  if (
    rootReal !== helperRoot
    || (real !== rootReal && !real.startsWith(`${rootReal}/`))
  ) {
    fail(`helper must be inside its canonical frozen root: ${path}`);
  }
  const actualSha = sha256File(path);
  if (actualSha !== expectedSha) fail(`helper SHA mismatch: ${path}`);
  const treeSha256 = hashSafeTree(rootReal);
  if (treeSha256 !== expectedTreeSha) {
    fail(`helper dependency tree SHA mismatch: ${helperRoot}`);
  }
  return { path, sha256: actualSha, root: rootReal, treeSha256 };
}

export function verifyCasePack(path, expectedSha, caseId, engine, model) {
  assertRootOwnedSafe(path, "file", 0o600);
  const real = realpathSync(path);
  if (real !== path) fail(`case pack path must already be canonical: ${path}`);
  if (
    real === repoRoot
    || real.startsWith(`${repoRoot}/`)
    || real.startsWith("/opt/openclaude/")
    || real.startsWith("/var/lib/openclaude-v5/")
  ) {
    fail("real held-out case pack must stay outside the repository/release tree");
  }
  const bytes = readFileSync(real);
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== expectedSha) fail("case pack SHA mismatch");
  const pack = JSON.parse(bytes);
  const entry = pack?.schemaVersion === 1 && pack.cases
    && typeof pack.cases === "object"
    ? pack.cases[caseId]
    : null;
  if (
    !entry
    || typeof entry !== "object"
    || entry.id !== caseId
    || typeof entry.category !== "string"
    || entry.category.length === 0
    || typeof entry.prompt !== "string"
    || entry.prompt.trim().length === 0
    || entry.prompt.includes("\0")
    || !entry.models
    || entry.models[engine] !== model
    || !["none", "temporary"].includes(entry.workspace)
  ) {
    fail("case pack entry or engine/model binding is invalid");
  }
  const temporaryWorkspace = `/tmp/oc-synthetic-eval-${caseId}`;
  if (
    entry.workspace === "temporary"
    && !entry.prompt.includes("{{EVAL_WORKSPACE}}")
  ) {
    fail("temporary-workspace case must name its deterministic workspace");
  }
  if (
    entry.workspace === "none"
    && entry.prompt.includes("{{EVAL_WORKSPACE}}")
  ) {
    fail("non-workspace case contains an unexpected workspace placeholder");
  }
  const prompt = entry.prompt.replaceAll(
    "{{EVAL_WORKSPACE}}",
    temporaryWorkspace,
  );
  return {
    path: real,
    sha256: actualSha,
    id: caseId,
    category: entry.category,
    workspace: entry.workspace,
    temporaryWorkspace:
      entry.workspace === "temporary" ? temporaryWorkspace : null,
    prompt,
    promptSha256: createHash("sha256").update(prompt).digest("hex"),
    model,
  };
}

export function assertHelperTreesUnchanged(helpers) {
  for (const [name, helper] of Object.entries(helpers)) {
    if (hashSafeTree(helper.root) !== helper.treeSha256) {
      fail(`${name} helper dependency tree changed during the exact arm`);
    }
    if (sha256File(helper.path) !== helper.sha256) {
      fail(`${name} helper entry file changed during the exact arm`);
    }
  }
}
