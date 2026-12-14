// Incident ledger lineage: is a recorded fix commit part of HEAD? (OCV5-376)
//
// The two V5 trees (selfhost feat/v5-selfhost, commercial feat/v5-aurora-rewrite) port fixes to
// each other with `git cherry-pick -x`. The ledger records the commit that landed first, so on the
// other tree it is not an ancestor even though the same change is in HEAD. A commit counts as in
// HEAD's lineage when it is an ancestor, or when HEAD contains a commit whose message says
// "(cherry picked from commit <full sha>)" AND whose `git patch-id --stable` equals the original's,
// i.e. the change is line-for-line identical. A cherry-pick whose conflict resolution changed the
// patch does not count.
import { execFileSync } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;

function git(root: string, args: string[], input?: Buffer): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER, input }).trim();
}

export function isAncestorOf(root: string, sha: string, head = "HEAD"): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", sha, head], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function patchId(root: string, rev: string): string {
  const diff = execFileSync("git", ["show", "--format=", rev], { cwd: root, maxBuffer: MAX_BUFFER });
  if (diff.length === 0) return "";
  return git(root, ["patch-id", "--stable"], diff).split(" ")[0] ?? "";
}

/** HEAD commits that are an exact `cherry-pick -x` of `sha`. */
export function exactCherryPicksInHead(root: string, sha: string, head = "HEAD"): string[] {
  const full = git(root, ["rev-parse", `${sha}^{commit}`]);
  const candidates = git(root, ["log", "--format=%H", "-F", `--grep=(cherry picked from commit ${full})`, head])
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (candidates.length === 0) return [];
  const original = patchId(root, full);
  if (original === "") return [];
  return candidates.filter((candidate) => patchId(root, candidate) === original);
}

/** Recorded lineage commit is an ancestor of HEAD, or HEAD carries an exact cherry-pick of it. */
export function inHeadLineage(root: string, sha: string, head = "HEAD"): boolean {
  try {
    git(root, ["cat-file", "-e", `${sha}^{commit}`]);
  } catch {
    return false;
  }
  return isAncestorOf(root, sha, head) || exactCherryPicksInHead(root, sha, head).length > 0;
}

/**
 * Resolve only unambiguous short commit IDs in this invocation. Missing keys
 * are NOT proof. Keep Git's object resolution (including unreachable objects)
 * separate from reachability: matching a prefix in rev-list alone is unsafe.
 */
export function resolveIncidentLineage(root: string, refs: readonly string[]): Map<string, string> {
  const resolved = new Map<string, string>();
  const ids = [...new Set(refs)].filter(id => typeof id === "string" && /^[0-9a-f]{8}$/.test(id));
  if (!ids.length) return resolved;

  const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const rows = git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    Buffer.from(ids.join("\n") + "\n")).split("\n");
  if (rows.length !== ids.length) throw new Error("incomplete incident object lookup");
  const ancestors = new Set(git(root, ["rev-list", head]).split("\n"));
  for (const [index, id] of ids.entries()) {
    const full = /^([a-f0-9]{40}|[a-f0-9]{64}) commit$/.exec(rows[index])?.[1];
    if (!full?.startsWith(id)) continue; // missing, ambiguous, ref shadow or non-commit
    if (ancestors.has(full) || exactCherryPicksInHead(root, full, head).length > 0) {
      resolved.set(id, full); // evidence must come from the original commit
    }
  }
  return resolved;
}

/** Keep git show --name-only semantics for roots, merges, renames and empty commits. */
export function incidentFiles(root: string, verified: ReadonlyMap<string, string>): Map<string, string[]> {
  const files = new Map<string, string[]>();
  const entries = [...verified];
  // Bound argv size. NUL cannot occur in a Git path. Check the full ID of every
  // section before associating paths; missing/reordered output must fail closed.
  for (let i = 0; i < entries.length; i += 512) {
    const chunk = entries.slice(i, i + 512);
    const output = git(root, ["show", "--no-walk=unsorted", "--format=%x00%H%x00", "--name-only",
      ...chunk.map(([, full]) => full), "--"]).split("\0");
    if (output.length !== 2 * chunk.length + 1 || output[0] !== "") throw new Error("incomplete incident file lookup");
    for (const [index, [id, full]] of chunk.entries()) {
      if (output[2 * index + 1] !== full) throw new Error("incident file lookup mismatch for " + id);
      files.set(id, output[2 * index + 2].split("\n").map(path => path.trim()).filter(Boolean));
    }
  }
  return files;
}
