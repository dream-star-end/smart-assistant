import { bindVerifiedRuntimeRelease, candidateRuntimeSettings } from "../configRegistry/releaseRuntime.js";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { z } from "zod";
import { assertSafeAncestry, DEFAULT_RUNTIME_RELEASES_ROOT } from "../agent-sandbox/platformBundle.js";
import { getPool } from "../db/index.js";
import { readDeployState, type DeployStateRow } from "../deploy/deployState.js";
import { isProdEnv, type FlavorIdentity } from "../flavor/assertFlavor.js";

const releases = "/opt/openclaude/openclaude-v5-releases";
const handoff = releases + "/.dual-slot-bundle-transition.json";
const master = /^rel-([0-9a-f]{7,40})-\d{8}-\d{6}(?:-migrated)?$/;
const runtime = z.string().refine(path => dirname(path) === DEFAULT_RUNTIME_RELEASES_ROOT &&
  /^rel-[a-f0-9]{12}$/.test(basename(path)) && path === DEFAULT_RUNTIME_RELEASES_ROOT + "/" + basename(path));
const slot = z.enum(["A", "B"]);
const transition = z.object({
  schemaVersion: z.literal(2),
  status: z.enum(["pending", "applying", "applied"]),
  generation: z.number().int().positive(),
  oldSlot: slot,
  candidateSlot: slot,
  candidateRelease: z.string(),
  previousRelease: z.string(),
  runtimeRelease: runtime,
  newRuntimeRelease: runtime,
  imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  candidateSourceCommit: z.string().regex(/^[0-9a-f]{40}$/),
  runtimeInputDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

type State = Pick<DeployStateRow, "phase" | "generation" | "activeSlot" | "activeRelease" |
  "candidateSlot" | "candidateRelease" | "previousActiveRelease">;

function requireProof(valid: unknown): asserts valid {
  if (!valid) throw new Error("commercial runtime handoff: mismatched candidate proof");
}

function trustedDocument(file: string): Record<string, unknown> {
  const dir = dirname(file);
  requireProof(realpathSync(dir) === dir);
  assertSafeAncestry(dir);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    requireProof(st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0);
    if (file === handoff) requireProof((st.mode & 0o7777) === 0o600 && st.size <= 16_384);
    const result: unknown = JSON.parse(readFileSync(fd, "utf8"));
    requireProof(result && typeof result === "object" && !Array.isArray(result));
    return result as Record<string, unknown>;
  } finally {
    closeSync(fd);
  }
}

function absolute(release: string | null): string | null {
  return release && master.test(release) ? releases + "/" + release : release;
}

/** Only the authenticated deploy_state candidate may consume the new runtime.
 * A restarted old slot must not inherit the candidate's shared env during Step 5.
 * No values from the transition are used to choose a path before validation. */
export function selectCandidateRuntime(
  doc: unknown,
  state: State,
  cwd: string,
  sourceCommit: string,
  env: NodeJS.ProcessEnv,
  read: typeof trustedDocument,
): string | undefined {
  const self = env.OC_SLOT;
  const oldActive = state.activeSlot === self && absolute(state.activeRelease) === cwd;
  const parsed = transition.safeParse(doc);
  if (oldActive && (!parsed.success ||
    (self === parsed.data.oldSlot && env.OC_RUNTIME_RELEASE === parsed.data.runtimeRelease))) return;
  requireProof(parsed.success);
  const t = parsed.data;
  const committed = state.phase === "stable";
  requireProof(t.generation === state.generation && t.oldSlot !== t.candidateSlot &&
    t.previousRelease !== t.candidateRelease && t.runtimeRelease !== t.newRuntimeRelease &&
    (!env.OC_RUNTIME_RELEASES_ROOT || env.OC_RUNTIME_RELEASES_ROOT === DEFAULT_RUNTIME_RELEASES_ROOT) &&
    t.imageId === env.OC_RUNTIME_IMAGE_ID);
  if (committed) {
    requireProof(t.status === "applied" && state.candidateSlot === null && state.candidateRelease === null &&
      t.candidateSlot === state.activeSlot && t.candidateRelease === absolute(state.activeRelease) &&
      t.previousRelease === absolute(state.previousActiveRelease));
  } else {
    requireProof(t.oldSlot === state.activeSlot && t.previousRelease === absolute(state.activeRelease) &&
      t.candidateSlot === state.candidateSlot && t.candidateRelease === absolute(state.candidateRelease));
  }

  const current = env.OC_RUNTIME_RELEASE;
  requireProof(!committed || current === t.newRuntimeRelease);
  requireProof((t.status !== "applied" && current === t.runtimeRelease) ||
    (t.status !== "pending" && current === t.newRuntimeRelease));
  const old = self === t.oldSlot;
  requireProof(old ? cwd === t.previousRelease :
    self === t.candidateSlot && cwd === t.candidateRelease && state.phase !== "aborting");
  const short = master.exec(basename(cwd))?.[1];
  requireProof(dirname(cwd) === releases && short && sourceCommit.startsWith(short) &&
    read(cwd + "/.complete").sourceCommit === sourceCommit);
  if (old) return t.runtimeRelease;
  requireProof(sourceCommit === t.candidateSourceCommit);
  const manifest = read(t.newRuntimeRelease + "/MANIFEST.json");
  const provenance = manifest.inputDigestProvenance as Record<string, unknown> | undefined;
  // Input-equivalent reuse may legitimately have a different sourceCommit.
  requireProof(manifest.digest === basename(t.newRuntimeRelease).slice(4) &&
    manifest.inputDigest === t.runtimeInputDigest && provenance?.imageId === t.imageId &&
    manifest.inputDigestAlg === "v4-rsync-excludes-bun" && provenance.alg === manifest.inputDigestAlg &&
    typeof manifest.bunVersion === "string" && manifest.bunVersion && manifest.bunVersion === provenance.bunVersion);
  return t.newRuntimeRelease;
}

export async function bindCandidateRuntime(identity: FlavorIdentity): Promise<void> {
  if (identity.status !== "ok" || identity.flavor !== "commercial" || !isProdEnv(identity)) return;
  const boot = candidateRuntimeSettings();
  if (boot.OC_RUNTIME_CHANNEL !== "v5" || !slot.safeParse(boot.OC_SLOT).success) return;
  const cwd = realpathSync(process.cwd());
  if (dirname(cwd) !== releases || !master.test(basename(cwd))) return;
  let doc: Record<string, unknown> | undefined;
  try {
    doc = trustedDocument(handoff);
    if (doc.schemaVersion === 1) return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    // A corrupt file must not select a new release or prevent the active slot
    // from continuing to use its existing env. Consult the independent DB row.
  }
  if (doc && doc.oldSlot === boot.OC_SLOT && doc.previousRelease === cwd &&
      doc.runtimeRelease === boot.OC_RUNTIME_RELEASE) return;
  const state = await readDeployState(getPool());
  const selected = selectCandidateRuntime(doc, state, cwd, identity.manifest.sourceCommit, candidateRuntimeSettings(), trustedDocument);
  if (selected) bindVerifiedRuntimeRelease(selected);
}
