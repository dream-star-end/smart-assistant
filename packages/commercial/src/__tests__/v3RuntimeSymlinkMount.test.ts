import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import {
  RELEASE_MOUNT_TARGET,
  RUNTIME_RELEASE_LABEL_KEY,
} from "../agent-sandbox/platformBundle.js";
import {
  OPENCLAUDE_RUNTIME_CURRENT_DIR_VALUE,
  RUNTIME_CURRENT_LINK_NAME,
  RUNTIME_MOUNT_MODE_LABEL_KEY,
  RUNTIME_MOUNT_MODE_SYMLINK,
  RUNTIME_RELEASES_MOUNT_TARGET,
  assertRuntimeCurrentMatches,
} from "../agent-sandbox/runtimeSymlinkMount.js";
import { SupervisorError } from "../agent-sandbox/types.js";
import { computeRuntimeStale } from "../agent-sandbox/v3ensureRunning.js";
import { readRuntimeSymlinkMountFromEnv } from "../agent-sandbox/v3supervisor.js";
import { appendPlatformTupleAndOverlayEnv } from "../agent-sandbox/v3supervisor/containerEnv.js";
import { resolveV5RuntimeTupleMountsAndLabels } from "../agent-sandbox/v3supervisor/mountsAndVolumes.js";
import type {
  SyncHostFsPort,
  V3ContainerStatus,
  V3SupervisorDeps,
} from "../agent-sandbox/v3supervisor/types.js";

const REAL_FS: SyncHostFsPort = {
  lstat: (p) => lstatSync(p),
  readdir: (p) => readdirSync(p),
  realpath: (p) => realpathSync(p),
  readUtf8: (p) => readFileSync(p, "utf8"),
};

const ORIG_CHANNEL = process.env.OC_RUNTIME_CHANNEL;

afterEach(() => {
  if (ORIG_CHANNEL === undefined) Reflect.deleteProperty(process.env, "OC_RUNTIME_CHANNEL");
  else process.env.OC_RUNTIME_CHANNEL = ORIG_CHANNEL;
});

function makeRunningStatus(overrides: Partial<V3ContainerStatus> = {}): V3ContainerStatus {
  return {
    containerId: 1,
    userId: 42,
    boundIp: "172.30.0.10",
    port: 18789,
    dockerContainerId: "cid-1",
    state: "running",
    hostId: null,
    lastWsActivity: new Date(),
    image: "openclaude/openclaude-runtime:v5",
    imageId: "sha256:img1",
    labels: {
      [RUNTIME_RELEASE_LABEL_KEY]: "rel-111111111111",
    },
    ...overrides,
  };
}

describe("P1 runtime parent-dir + atomic symlink mount mode", () => {
  test("explicit OC_RUNTIME_SYMLINK_MOUNT=1 mounts parent dir :ro, sets mount_mode=symlink label & env", async () => {
    process.env.OC_RUNTIME_CHANNEL = "v5";
    const tmp = mkdtempSync(join(tmpdir(), "oc-v3-symlink-on-"));
    try {
      const releasesRoot = join(tmp, "runtime-releases");
      const rel1 = join(releasesRoot, "rel-111111111111");
      mkdirSync(rel1, { recursive: true });
      symlinkSync("rel-111111111111", join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));

      const res = await resolveV5RuntimeTupleMountsAndLabels(
        REAL_FS,
        {
          imageId: "sha256:img1",
          releasePath: rel1,
          releaseResolvedPath: realpathSync(rel1),
          releasesRoot,
          runtimeSymlinkMount: true,
        },
        42,
        false,
      );

      assert.equal(res.injectReleaseEnv, true);
      assert.equal(res.injectRuntimeSymlinkEnv, true);
      assert.equal(res.runtimeLabels[RUNTIME_RELEASE_LABEL_KEY], "rel-111111111111");
      assert.equal(res.runtimeLabels[RUNTIME_MOUNT_MODE_LABEL_KEY], RUNTIME_MOUNT_MODE_SYMLINK);
      assert.ok(res.platformBinds.includes(`${realpathSync(rel1)}:${RELEASE_MOUNT_TARGET}:ro`));
      assert.ok(
        res.platformBinds.includes(
          `${realpathSync(releasesRoot)}:${RUNTIME_RELEASES_MOUNT_TARGET}:ro`,
        ),
      );

      const env: string[] = [];
      appendPlatformTupleAndOverlayEnv(env, {
        injectPlatformEnv: false,
        injectedBundleRev: "",
        hasSyntheticEvalOverlay: false,
        injectReleaseEnv: res.injectReleaseEnv,
        injectRuntimeSymlinkEnv: res.injectRuntimeSymlinkEnv,
      });
      assert.ok(env.includes(`OC_RUNTIME_RELEASES_DIR=${RUNTIME_RELEASES_MOUNT_TARGET}`));
      assert.ok(env.includes(`OC_RUNTIME_CURRENT_DIR=${OPENCLAUDE_RUNTIME_CURRENT_DIR_VALUE}`));
      assert.ok(env.includes(`OC_RUNTIME_MOUNT_MODE=${RUNTIME_MOUNT_MODE_SYMLINK}`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("explicit symlink mode fails closed with RuntimeActivationInProgress on missing, escaping, or mismatched symlink", async () => {
    process.env.OC_RUNTIME_CHANNEL = "v5";
    const tmp = mkdtempSync(join(tmpdir(), "oc-v3-symlink-fail-"));
    try {
      const releasesRoot = join(tmp, "runtime-releases");
      const rel1 = join(releasesRoot, "rel-111111111111");
      const rel2 = join(releasesRoot, "rel-222222222222");
      mkdirSync(rel1, { recursive: true });
      mkdirSync(rel2, { recursive: true });

      // Missing runtime-current
      await assert.rejects(
        () =>
          resolveV5RuntimeTupleMountsAndLabels(
            REAL_FS,
            {
              releasePath: rel1,
              releaseResolvedPath: realpathSync(rel1),
              releasesRoot,
              runtimeSymlinkMount: true,
            },
            42,
            false,
          ),
        (err) => err instanceof SupervisorError && err.code === "RuntimeActivationInProgress",
      );

      // Mismatched target (mid-state activation)
      symlinkSync("rel-222222222222", join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      await assert.rejects(
        () => assertRuntimeCurrentMatches(releasesRoot, rel1),
        (err) => err instanceof SupervisorError && err.code === "RuntimeActivationInProgress",
      );

      // Absolute target rejected
      rmSync(join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      symlinkSync(rel1, join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      await assert.rejects(
        () => assertRuntimeCurrentMatches(releasesRoot, rel1),
        (err) => err instanceof SupervisorError && err.code === "RuntimeActivationInProgress",
      );

      // Valid canonical relative target passes
      rmSync(join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      symlinkSync("rel-111111111111", join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      assert.equal(await assertRuntimeCurrentMatches(releasesRoot, rel1), realpathSync(releasesRoot));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("auto-detect mode activates when runtime-current matches, falls back cleanly to legacy bind-mount when absent or disabled", async () => {
    process.env.OC_RUNTIME_CHANNEL = "v5";
    const tmp = mkdtempSync(join(tmpdir(), "oc-v3-symlink-auto-"));
    try {
      const releasesRoot = join(tmp, "runtime-releases");
      const rel1 = join(releasesRoot, "rel-111111111111");
      mkdirSync(rel1, { recursive: true });

      // Absent symlink -> legacy direct bind-mount only
      const legacy = await resolveV5RuntimeTupleMountsAndLabels(
        REAL_FS,
        {
          releasePath: rel1,
          releaseResolvedPath: realpathSync(rel1),
          releasesRoot,
        },
        42,
        false,
      );
      assert.equal(legacy.injectRuntimeSymlinkEnv, false);
      assert.equal(legacy.runtimeLabels[RUNTIME_MOUNT_MODE_LABEL_KEY], undefined);
      assert.deepEqual(legacy.platformBinds, [`${realpathSync(rel1)}:${RELEASE_MOUNT_TARGET}:ro`]);

      // Present valid symlink -> auto-detect activates symlink mount
      symlinkSync("rel-111111111111", join(releasesRoot, RUNTIME_CURRENT_LINK_NAME));
      const autoOn = await resolveV5RuntimeTupleMountsAndLabels(
        REAL_FS,
        {
          releasePath: rel1,
          releaseResolvedPath: realpathSync(rel1),
          releasesRoot,
        },
        42,
        false,
      );
      assert.equal(autoOn.injectRuntimeSymlinkEnv, true);
      assert.equal(autoOn.runtimeLabels[RUNTIME_MOUNT_MODE_LABEL_KEY], RUNTIME_MOUNT_MODE_SYMLINK);
      assert.ok(
        autoOn.platformBinds.includes(
          `${realpathSync(releasesRoot)}:${RUNTIME_RELEASES_MOUNT_TARGET}:ro`,
        ),
      );

      // Explicit false disables symlink mount even when runtime-current exists
      const forcedOff = await resolveV5RuntimeTupleMountsAndLabels(
        REAL_FS,
        {
          releasePath: rel1,
          releaseResolvedPath: realpathSync(rel1),
          releasesRoot,
          runtimeSymlinkMount: false,
        },
        42,
        false,
      );
      assert.equal(forcedOff.injectRuntimeSymlinkEnv, false);
      assert.equal(forcedOff.runtimeLabels[RUNTIME_MOUNT_MODE_LABEL_KEY], undefined);
      assert.deepEqual(forcedOff.platformBinds, [
        `${realpathSync(rel1)}:${RELEASE_MOUNT_TARGET}:ro`,
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("computeRuntimeStale does not kill symlink-mounted containers on release-only updates while keeping legacy bind-mount & image/bootHash staleness", () => {
    const fakeDeps = { image: "openclaude/openclaude-runtime:v5" } as V3SupervisorDeps;

    // 1) Symlink-mounted container: release changed -> NOT stale (no container kill!)
    const symlinkStatus = makeRunningStatus({
      labels: {
        [RUNTIME_RELEASE_LABEL_KEY]: "rel-111111111111",
        [RUNTIME_MOUNT_MODE_LABEL_KEY]: RUNTIME_MOUNT_MODE_SYMLINK,
        "com.openclaude.runtime.boot_hash": "boot-v1",
      },
    });
    const relOnly = computeRuntimeStale(symlinkStatus, fakeDeps, {
      imageId: "sha256:img1",
      release: "rel-222222222222",
      bootHash: "boot-v1",
    });
    assert.equal(relOnly.stale, false);
    assert.deepEqual(relOnly.reasons, []);

    // 2) Symlink-mounted container: imageId or bootHash changed -> STILL stale (safe recycle)
    const imgChanged = computeRuntimeStale(symlinkStatus, fakeDeps, {
      imageId: "sha256:img2",
      release: "rel-222222222222",
      bootHash: "boot-v1",
    });
    assert.equal(imgChanged.stale, true);
    assert.ok(imgChanged.reasons.some((r) => r.startsWith("image_id ")));

    const bootChanged = computeRuntimeStale(symlinkStatus, fakeDeps, {
      imageId: "sha256:img1",
      release: "rel-222222222222",
      bootHash: "boot-v2",
    });
    assert.equal(bootChanged.stale, true);
    assert.ok(bootChanged.reasons.some((r) => r.startsWith("boot_hash ")));

    // 3) Legacy direct bind-mount container (no mount_mode label): release changed -> STILL stale (100% backward compatible!)
    const legacyStatus = makeRunningStatus({
      labels: {
        [RUNTIME_RELEASE_LABEL_KEY]: "rel-111111111111",
        "com.openclaude.runtime.boot_hash": "boot-v1",
      },
    });
    const legacyRelChanged = computeRuntimeStale(legacyStatus, fakeDeps, {
      imageId: "sha256:img1",
      release: "rel-222222222222",
      bootHash: "boot-v1",
    });
    assert.equal(legacyRelChanged.stale, true);
    assert.ok(legacyRelChanged.reasons.some((r) => r.startsWith("release ")));
  });

  test("readRuntimeSymlinkMountFromEnv parses explicit 1/0/true/false and leaves unset as undefined", () => {
    assert.equal(readRuntimeSymlinkMountFromEnv({}), undefined);
    assert.equal(readRuntimeSymlinkMountFromEnv({ OC_RUNTIME_SYMLINK_MOUNT: "" }), undefined);
    assert.equal(readRuntimeSymlinkMountFromEnv({ OC_RUNTIME_SYMLINK_MOUNT: "1" }), true);
    assert.equal(readRuntimeSymlinkMountFromEnv({ OC_RUNTIME_SYMLINK_MOUNT: "true" }), true);
    assert.equal(readRuntimeSymlinkMountFromEnv({ OC_RUNTIME_SYMLINK_MOUNT: "0" }), false);
    assert.equal(readRuntimeSymlinkMountFromEnv({ OC_RUNTIME_SYMLINK_MOUNT: "false" }), false);
  });
});
