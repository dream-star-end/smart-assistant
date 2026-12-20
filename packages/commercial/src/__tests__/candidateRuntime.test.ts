import assert from "node:assert/strict";
import { test } from "node:test";
import { bindCandidateRuntime, selectCandidateRuntime } from "../bootstrap/candidateRuntime.js";

const source = "a".repeat(40);
const oldSource = "b".repeat(40);
const root = "/opt/openclaude/openclaude-v5-releases/";
const previous = root + "rel-bbbbbbbbb-20261213-043121";
const candidate = root + "rel-aaaaaaaaa-20261221-004231";
const runtime = "/var/lib/openclaude-v5/runtime-releases/rel-123456789abc";
const next = "/var/lib/openclaude-v5/runtime-releases/rel-0123456789ab";
const digest = "c".repeat(64);
const image = "sha256:" + "d".repeat(64);
const alg = "v4-rsync-excludes-bun";
const transition = {
  schemaVersion: 2, status: "pending", generation: 17, oldSlot: "A", candidateSlot: "B",
  previousRelease: previous, candidateRelease: candidate, candidateSourceCommit: source,
  imageId: image, runtimeRelease: runtime, newRuntimeRelease: next, runtimeInputDigest: digest,
};
const state = {
  phase: "canary", generation: 17, activeSlot: "A", candidateSlot: "B",
  activeRelease: previous, candidateRelease: candidate, previousActiveRelease: null,
} as const;
const env = { OC_SLOT: "B", OC_RUNTIME_RELEASE: runtime, OC_RUNTIME_IMAGE_ID: image };
const manifest = {
  digest: "0123456789ab", sourceCommit: oldSource, bunVersion: "1.3.14", inputDigest: digest, inputDigestAlg: alg,
  inputDigestProvenance: { imageId: image, alg, bunVersion: "1.3.14" },
};

function read(path: string) {
  if (path === candidate + "/.complete") return { sourceCommit: source };
  if (path === previous + "/.complete") return { sourceCommit: oldSource };
  if (path === next + "/MANIFEST.json") return manifest;
  throw new Error("unexpected file");
}

test("a verified candidate can use an input-equivalent donor without changing the active env", async () => {
  assert.equal(selectCandidateRuntime(transition, state, candidate, source, env, read), next);
  assert.equal(env.OC_RUNTIME_RELEASE, runtime);
  await bindCandidateRuntime({ status: "skipped", reason: "no-manifest" });
  assert.equal(selectCandidateRuntime(undefined, state, previous, oldSource, { ...env, OC_SLOT: "A" }, read), undefined);
  assert.equal(selectCandidateRuntime({ ...transition, runtimeInputDigest: "broken" }, state, previous,
    oldSource, { ...env, OC_SLOT: "A" }, read), undefined);
});

test("candidate refuses invalid handoff, slot, source, ledger, runtime identity and unsafe paths", () => {
  const select = (doc: unknown) => selectCandidateRuntime(doc, state, candidate, source, env, read);
  const rejects = /mismatched candidate proof/;
  assert.throws(() => select(undefined), rejects);
  for (const change of [
    { status: "applied" }, { generation: 18 }, { candidateSlot: "A" }, { oldSlot: "B" },
    { candidateRelease: previous }, { previousRelease: candidate }, { candidateSourceCommit: oldSource },
    { imageId: "sha256:" + "7".repeat(64) }, { newRuntimeRelease: runtime },
    { runtimeInputDigest: "f".repeat(64) }, { runtimeRelease: "/outside" },
    { newRuntimeRelease: next + "/../rel-0123456789ab" }, { newRuntimeRelease: next + "/" },
  ]) assert.throws(() => select({ ...transition, ...change }), rejects);
  assert.throws(() => selectCandidateRuntime(transition, state, candidate, source, env, () => ({ sourceCommit: oldSource })), rejects);
  for (const change of [
    { inputDigestProvenance: { ...manifest.inputDigestProvenance, imageId: "different" } },
    { digest: "999999999999" }, { inputDigest: "e".repeat(64) }, { inputDigestAlg: "unknown" },
    { bunVersion: "0.0.0" },
  ]) {
    assert.throws(() => selectCandidateRuntime(transition, state, candidate, source, env,
      path => path.endsWith("/MANIFEST.json") ? { ...manifest, ...change } : read(path)), rejects);
  }
  assert.throws(() => selectCandidateRuntime(transition, state, candidate, source, { ...env, OC_RUNTIME_RELEASE: next }, read), rejects);
});

test("process restart on either side of the shared-env write, stable commit and rollback", () => {
  const applying = { ...transition, status: "applying" };
  const applied = { ...transition, status: "applied" };
  const finalizing = { ...state, phase: "finalizing" } as const;
  const sharedNew = { ...env, OC_RUNTIME_RELEASE: next };
  const stable = { ...state, phase: "stable", activeSlot: "B", activeRelease: candidate,
    candidateSlot: null, candidateRelease: null, previousActiveRelease: previous } as const;
  for (const current of [env, sharedNew]) {
    assert.equal(selectCandidateRuntime(applying, finalizing, candidate, source, current, read), next);
  }
  assert.equal(selectCandidateRuntime(applied, stable, candidate, source, sharedNew, read), next);
  assert.throws(() => selectCandidateRuntime(applied, stable, candidate, source, env, read));
  assert.equal(selectCandidateRuntime(applied, finalizing, previous, oldSource, { ...sharedNew, OC_SLOT: "A" }, read), runtime);
  assert.equal(selectCandidateRuntime(applied, stable, previous, oldSource, { ...sharedNew, OC_SLOT: "A" }, read), runtime);
  assert.throws(() => selectCandidateRuntime(applied, { ...state, phase: "aborting" }, candidate, source, sharedNew, read));
});
