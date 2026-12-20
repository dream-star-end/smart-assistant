/**
 * Platform bundle dual-slot hot-refresh integration unit test:
 *   - Real temporary platformRoot directory with compliant bundles (`MANIFEST.json`, per-file sha256,
 *     required leaves, canonical relative `current -> bundles/<12hex>` symlink);
 *   - `createPlatformBundleControlHooks` (`refreshPlatformBundle` + `getPlatformBundleSnapshot`)
 *     atomically updates `v3Deps.runtimeTuple` and `process.env.OC_PLATFORM_BUNDLE`;
 *   - Existing `makeV3EnsureRunning(deps)` closure (created BEFORE hot-refresh) dynamically
 *     re-derives `desiredRuntime` on every `ensureRunning()` call, immediately detecting new
 *     `bootHash` as stale and reprovisioning the container with new `bundle_rev` + `boot_hash` labels;
 *   - Fail-closed zero mutation: `current` mismatch (`RuntimeActivationInProgress`), tampered file /
 *     bad MANIFEST (`PlatformBundleInvalid`), or unconfigured bundle axis leaves `runtimeTuple` and
 *     `process.env.OC_PLATFORM_BUNDLE` completely untouched.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { after, before, describe, test } from "node:test";
import type Docker from "dockerode";
import type { Pool, PoolClient } from "pg";

const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const TEST_TMP_PREFIX = "oc-bundle-hotrefresh-";
const origLstatSync = fs.lstatSync;
const origAsyncMkdir = fsPromises.mkdir;
const origAsyncChmod = fsPromises.chmod;
const origAsyncChown = fsPromises.chown;
const testSshRunRoot = !IS_ROOT ? mkdtempSync(pathJoin(tmpdir(), "oc-bundle-ssh-")) : null;

function remapSshRunPath(target: fs.PathLike): fs.PathLike {
  if (testSshRunRoot && typeof target === "string" && target.startsWith("/run/ccb-ssh")) {
    return pathJoin(testSshRunRoot, target.slice("/run/ccb-ssh".length));
  }
  return target;
}

// assertBaselineLeaf enforces uid===0 and ensureSshUserRunDir writes /run/ccb-ssh in production.
// When running unit tests in non-root containers (e.g. uid=1000), normalize lstatSync uid=0 strictly
// for TEST_TMP_PREFIX and redirect /run/ccb-ssh to a disposable temp dir so the real unmodified
// resolvePlatformBundleMount + provisionV3Container execute end-to-end.
if (!IS_ROOT) {
  const patchedLstatSync: typeof fs.lstatSync = ((
    target: fs.PathLike,
    options?: fs.StatSyncOptions,
  ) => {
    const st = origLstatSync(target, options as never);
    if (st && String(target).includes(TEST_TMP_PREFIX)) {
      st.uid = 0;
    }
    return st;
  }) as typeof fs.lstatSync;
  const patchedMkdir: typeof fsPromises.mkdir = ((
    target: fs.PathLike,
    options?: fs.MakeDirectoryOptions,
  ) => origAsyncMkdir(remapSshRunPath(target), options)) as typeof fsPromises.mkdir;
  const patchedChmod: typeof fsPromises.chmod = (
    target: fs.PathLike,
    mode: fs.Mode,
  ) => origAsyncChmod(remapSshRunPath(target), mode);
  const patchedChown: typeof fsPromises.chown = async (
    target: fs.PathLike,
    uid: number,
    gid: number,
  ) => {
    if (typeof target === "string" && target.startsWith("/run/ccb-ssh")) return;
    return origAsyncChown(target, uid, gid);
  };
  Reflect.set(fs, "lstatSync", patchedLstatSync);
  Reflect.set(fsPromises, "mkdir", patchedMkdir);
  Reflect.set(fsPromises, "chmod", patchedChmod);
  Reflect.set(fsPromises, "chown", patchedChown);
  syncBuiltinESMExports();
}

const {
  bootHashOf,
  makeV3EnsureRunning,
  manifestDigestOf,
  resolvePlatformBundleMount,
  RUNTIME_BOOT_HASH_LABEL_KEY,
  RUNTIME_BUNDLE_REV_LABEL_KEY,
  RUNTIME_RELEASE_LABEL_KEY,
  SupervisorError,
  V3_CONTAINER_PORT,
} = await import("../agent-sandbox/index.js");
const { createPlatformBundleControlHooks } = await import(
  "../bootstrap/proxy/controlAndDesktopListeners.js"
);
import type {
  ManifestFileEntry,
  V3RuntimeTuple,
  V3SupervisorDeps,
} from "../agent-sandbox/index.js";

const TEST_HOST = "11111111-1111-1111-1111-111111111111";
const TEST_IMAGE = "openclaude/openclaude-runtime:v5-test";
const TEST_IMAGE_ID = "sha256:111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000";

interface BuiltBundle {
  bundleDir: string;
  resolvedPath: string;
  bundleRev: string;
  bootHash: string;
}

function mkdir755(abs: string): void {
  mkdirSync(abs, { recursive: true });
  chmodSync(abs, 0o755);
}

function writeFileMode(abs: string, content: string, mode: number): void {
  writeFileSync(abs, content, "utf8");
  chmodSync(abs, mode);
}

function buildBundleInPlatformRoot(
  platformRoot: string,
  overrides: Partial<Record<string, string>> = {},
): BuiltBundle {
  chmodSync(platformRoot, 0o755);
  const bundlesDir = pathJoin(platformRoot, "bundles");
  mkdir755(bundlesDir);

  const staging = pathJoin(bundlesDir, `.staging-${Math.random().toString(16).slice(2, 10)}`);
  for (const dir of ["bin", "entrypoint", "seed", "prompts", "etc-codex"]) {
    mkdir755(pathJoin(staging, dir));
  }

  const baseContents: Record<string, string> = {
    "bin/oc-tool": "#!/bin/sh\necho hi\n",
    "bin/oc-web-context": "#!/bin/sh\nexec echo web-context\n",
    "entrypoint/entrypoint.ts": "export const bootVersion = 1;\n",
    "entrypoint/platformBundle.ts": "export const bundleSchema = 1;\n",
    "seed/platform-seed.yaml": "schemaVersion: 1\nagents: []\n",
    "prompts/platform-capabilities.md": "# Platform capabilities v1\n",
    "prompts/memory-instructions.md": "# Memory instructions\n",
    "prompts/codex-preamble.md": "# Codex preamble\n",
    "etc-codex/managed_config.toml": "check_for_update_on_startup = false\n",
    "etc-codex/model-catalog.local.json": '{"models":[]}\n',
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) baseContents[k] = v;
  }

  for (const [rel, body] of Object.entries(baseContents)) {
    writeFileMode(pathJoin(staging, rel), body, rel.startsWith("bin/") ? 0o755 : 0o644);
  }

  const files: ManifestFileEntry[] = Object.keys(baseContents)
    .sort()
    .map((rel) => {
      const abs = pathJoin(staging, rel);
      const st = statSync(abs);
      return {
        path: rel,
        sha256: createHash("sha256").update(Buffer.from(baseContents[rel]!, "utf8")).digest("hex"),
        size: st.size,
        mode: (st.mode & 0o777).toString(8),
      };
    });

  const digest = manifestDigestOf(files);
  const bootHash = bootHashOf(files);
  const bundleDir = pathJoin(bundlesDir, digest);
  rmSync(bundleDir, { recursive: true, force: true });
  renameSync(staging, bundleDir);

  const manifest = {
    schemaVersion: 1,
    digest,
    bootHash,
    sourceCommit: "0123456789abcdef0123456789abcdef01234567",
    files,
  };
  writeFileMode(pathJoin(bundleDir, "MANIFEST.json"), JSON.stringify(manifest, null, 2), 0o644);

  return {
    bundleDir,
    resolvedPath: realpathSync(bundleDir),
    bundleRev: digest,
    bootHash,
  };
}

function flipCurrentSymlink(platformRoot: string, rev: string): void {
  const currentLink = pathJoin(platformRoot, "current");
  const tmpLink = pathJoin(platformRoot, `.current.tmp.${process.pid}`);
  try {
    unlinkSync(tmpLink);
  } catch {
    /* ignore */
  }
  symlinkSync(`bundles/${rev}`, tmpLink);
  renameSync(tmpLink, currentLink);
}

type FakeRow = {
  id: number;
  user_id: number;
  host_uuid: string | null;
  bound_ip: string;
  secret_hash: Buffer;
  state: "active" | "vanished";
  port: number;
  image: string;
  container_internal_id: string | null;
  last_ws_activity: Date | null;
  created_at: Date;
  updated_at: Date;
};

class FakePool {
  rows: FakeRow[] = [];
  nextId = 1;

  preInsertActive(uid: number, boundIp: string, dockerId: string): FakeRow {
    const now = new Date();
    const row: FakeRow = {
      id: this.nextId++,
      user_id: uid,
      host_uuid: TEST_HOST,
      bound_ip: boundIp,
      secret_hash: Buffer.alloc(32, 0xbb),
      state: "active",
      port: V3_CONTAINER_PORT,
      image: TEST_IMAGE,
      container_internal_id: dockerId,
      last_ws_activity: now,
      created_at: now,
      updated_at: now,
    };
    this.rows.push(row);
    return row;
  }

  async connect(): Promise<PoolClient> {
    return {
      query: async (sql: string, params?: unknown[]) => this.runQuery(sql, params),
      release() {},
    } as unknown as PoolClient;
  }

  async query(sql: string, params?: unknown[]): Promise<unknown> {
    return this.runQuery(sql, params);
  }

  private runQuery(sql: string, params?: unknown[]): unknown {
    const t = String(sql).trim();
    if (/^(SAVEPOINT|ROLLBACK TO SAVEPOINT|RELEASE SAVEPOINT) oc_v3_ip_alloc_attempt$/i.test(t)) {
      return { rowCount: 0, rows: [] };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)/i.test(t) || /^SELECT pg_advisory_xact_lock/i.test(t)) {
      return { rowCount: 0, rows: [] };
    }
    if (/INSERT INTO agent_containers/i.test(t)) {
      const id = this.nextId++;
      const now = new Date();
      this.rows.push({
        id,
        user_id: Number.parseInt(String(params![0]), 10),
        host_uuid: params![1] == null ? null : String(params![1]),
        bound_ip: String(params![2]),
        secret_hash: params![3] as Buffer,
        state: "active",
        port: Number(params![4]),
        image: String(params![5]),
        container_internal_id: null,
        last_ws_activity: now,
        created_at: now,
        updated_at: now,
      });
      return { rowCount: 1, rows: [{ id: String(id) }] };
    }
    if (/UPDATE agent_containers/i.test(t) && /SET container_internal_id/i.test(t)) {
      const id = Number.parseInt(String(params![0]), 10);
      const r = this.rows.find((x) => x.id === id && x.state === "active");
      if (r) r.container_internal_id = String(params![1]);
      return { rowCount: r ? 1 : 0, rows: [] };
    }
    if (/UPDATE agent_containers/i.test(t) && /SET last_ws_activity/i.test(t)) {
      return { rowCount: 1, rows: [] };
    }
    if (/UPDATE agent_containers/i.test(t) && /SET state\s*=\s*'vanished'/i.test(t)) {
      const id = Number.parseInt(String(params![0]), 10);
      const r = this.rows.find((x) => x.id === id);
      if (r) r.state = "vanished";
      const returnsHost = /RETURNING\s+host_uuid/i.test(t);
      return { rowCount: r ? 1 : 0, rows: r && returnsHost ? [{ host_uuid: r.host_uuid }] : [] };
    }
    if (/FROM agent_containers c/i.test(t) && /JOIN agent_migrations m/i.test(t)) {
      return { rowCount: 0, rows: [] };
    }
    if (/SELECT id, user_id,\s*host\(bound_ip\)/i.test(t) && /WHERE user_id/i.test(t)) {
      const userId = Number.parseInt(String(params![0]), 10);
      const r = this.rows.find((x) => x.user_id === userId && x.state === "active");
      if (!r) return { rowCount: 0, rows: [] };
      return {
        rowCount: 1,
        rows: [
          {
            id: String(r.id),
            user_id: String(r.user_id),
            bound_ip: r.bound_ip,
            port: r.port,
            container_internal_id: r.container_internal_id,
            host_uuid: r.host_uuid,
            created_at: r.created_at,
            last_ws_activity: r.last_ws_activity,
          },
        ],
      };
    }
    if (/SELECT id::text AS id FROM agent_containers/i.test(t) && /state = 'active'/i.test(t)) {
      const userId = Number.parseInt(String(params![0]), 10);
      const r = this.rows.find((x) => x.user_id === userId && x.state === "active");
      return r ? { rowCount: 1, rows: [{ id: String(r.id) }] } : { rowCount: 0, rows: [] };
    }
    if (/SELECT COUNT\(\*\) FROM agent_containers/i.test(t) && /max_containers/i.test(t)) {
      return { rowCount: 1, rows: [{ active: "0", max_containers: 999 }] };
    }
    throw new Error(`FakePool unhandled SQL: ${t.slice(0, 160)}`);
  }
}

type CreateContainerOpts = {
  Env?: string[];
  Labels?: Record<string, string>;
  HostConfig?: { Binds?: string[] };
};

function makeFakeDocker(initialLabels: Record<string, string>): {
  docker: Docker;
  stats: {
    created: number;
    started: number;
    stopped: number;
    removed: number;
    lastCreateOpts?: CreateContainerOpts;
  };
} {
  let activeLabels = { ...initialLabels };
  const stats = {
    created: 0,
    started: 0,
    stopped: 0,
    removed: 0,
    lastCreateOpts: undefined as CreateContainerOpts | undefined,
  };
  const docker = {
    createVolume: async () => ({}),
    getVolume: (name: string) => ({
      inspect: async () => ({
        Name: name,
        Driver: "local",
        Labels: {
          "com.openclaude.v3.managed": "1",
          "com.openclaude.v3.uid": name.replace(
            /^oc-v[35]-(data|proj|codex|userlocal|userconfig)-u/,
            "",
          ),
        },
      }),
      remove: async () => {},
    }),
    getImage: (tag: string) => ({
      inspect: async () => ({
        Id: TEST_IMAGE_ID,
        RepoTags: [tag],
        Config: { Labels: { "oc.runtime.features": "v3-sink" } },
      }),
    }),
    createContainer: async (opts: CreateContainerOpts) => {
      stats.created += 1;
      stats.lastCreateOpts = opts;
      activeLabels = { ...(opts.Labels ?? {}) };
      const id = stats.created.toString(16).padStart(64, "0");
      return {
        id,
        start: async () => {
          stats.started += 1;
        },
        remove: async () => {
          stats.removed += 1;
        },
      };
    },
    getContainer: (id: string) => ({
      inspect: async () => ({
        Id: id,
        Image: TEST_IMAGE_ID,
        State: { Running: true, Status: "running" },
        Config: { Image: TEST_IMAGE, Labels: activeLabels },
      }),
      stop: async () => {
        stats.stopped += 1;
      },
      remove: async () => {
        stats.removed += 1;
      },
    }),
  } as unknown as Docker;
  return { docker, stats };
}

describe("platformBundleRefresh — real bundle tree hot-refresh + dynamic ensureRunning stale detection", () => {
  const savedEnv: Record<string, string | undefined> = {};

  before(() => {
    for (const key of [
      "OC_RUNTIME_CHANNEL",
      "OC_PLATFORM_BUNDLE",
      "OC_PLATFORM_BUNDLE_OPTIONAL",
      "OC_V3_CCB_BASELINE_OPTIONAL",
    ]) {
      savedEnv[key] = process.env[key];
    }
    process.env.OC_RUNTIME_CHANNEL = "v5";
    delete process.env.OC_PLATFORM_BUNDLE_OPTIONAL;
    process.env.OC_V3_CCB_BASELINE_OPTIONAL = "1";
  });

  after(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (!IS_ROOT) {
      Reflect.set(fs, "lstatSync", origLstatSync);
      Reflect.set(fsPromises, "mkdir", origAsyncMkdir);
      Reflect.set(fsPromises, "chmod", origAsyncChmod);
      Reflect.set(fsPromises, "chown", origAsyncChown);
      syncBuiltinESMExports();
      if (testSshRunRoot) rmSync(testSshRunRoot, { recursive: true, force: true });
    }
  });

  test("refreshPlatformBundle updates runtimeTuple + env atomically and existing ensureRunning closure detects new bootHash stale", async () => {
    const platformRoot = mkdtempSync(pathJoin(tmpdir(), TEST_TMP_PREFIX));
    try {
      const bundleA = buildBundleInPlatformRoot(platformRoot, {
        "entrypoint/entrypoint.ts": "export const bootVersion = 1;\n",
      });
      const bundleB = buildBundleInPlatformRoot(platformRoot, {
        "entrypoint/entrypoint.ts": "export const bootVersion = 2;\n",
      });
      assert.notEqual(bundleA.bundleRev, bundleB.bundleRev);
      assert.notEqual(bundleA.bootHash, bundleB.bootHash);

      flipCurrentSymlink(platformRoot, bundleA.bundleRev);
      const resolvedA = resolvePlatformBundleMount(bundleA.bundleDir, {
        ancestorRoot: platformRoot,
        platformRoot,
      });

      const runtimeTuple: V3RuntimeTuple = {
        imageId: TEST_IMAGE_ID,
        platformRoot,
        bundlePath: bundleA.bundleDir,
        bundleResolvedPath: resolvedA.resolvedPath,
        bundleRev: resolvedA.bundleRev,
        bootHash: resolvedA.bootHash,
      };
      process.env.OC_PLATFORM_BUNDLE = bundleA.bundleDir;

      const pool = new FakePool();
      pool.preInsertActive(101, "172.31.10.1", "docker-cid-bundle-a");
      const { docker, stats } = makeFakeDocker({
        [RUNTIME_BUNDLE_REV_LABEL_KEY]: bundleA.bundleRev,
        [RUNTIME_BOOT_HASH_LABEL_KEY]: bundleA.bootHash,
      });
      const deps: V3SupervisorDeps = {
        docker,
        pool: pool as unknown as Pool,
        image: TEST_IMAGE,
        selfHostId: TEST_HOST,
        randomIp: () => "172.31.10.2",
        randomSecret: () => "c".repeat(64),
        runtimeTuple,
      };

      // Create ensureRunning closure BEFORE hot-refreshing runtimeTuple.
      const ensureRunning = makeV3EnsureRunning(deps, {
        probeHealthz: async () => true,
        probeWsUpgrade: async () => true,
        sleep: async () => {},
        now: () => 1_700_000_000_000,
        runtimeChannelForTest: "v5",
        forceStaleImageRecycle: true,
      });

      const localEnv: NodeJS.ProcessEnv = { OC_PLATFORM_BUNDLE: bundleA.bundleDir };
      const hooks = createPlatformBundleControlHooks({
        getRuntimeTuple: () => deps.runtimeTuple,
        env: localEnv,
      });

      assert.deepEqual(hooks.getPlatformBundleSnapshot(), {
        bundlePath: bundleA.bundleDir,
        bundleResolvedPath: bundleA.resolvedPath,
        bundleRev: bundleA.bundleRev,
        bootHash: bundleA.bootHash,
      });
      const runtimeRelease = "/var/lib/openclaude-v5/runtime-releases/rel-765432abcdef";
      runtimeTuple.releasePath = runtimeRelease;
      assert.equal(hooks.getPlatformBundleSnapshot().runtimeRelease, undefined, "desired is not mounted");
      runtimeTuple.releaseResolvedPath = runtimeRelease;
      assert.equal(hooks.getPlatformBundleSnapshot().runtimeRelease, runtimeRelease);
      assert.equal(hooks.getPlatformBundleSnapshot().runtimeImageId, TEST_IMAGE_ID);
      delete runtimeTuple.releasePath;
      delete runtimeTuple.releaseResolvedPath;

      // 1. Before refresh: running container matches bundleA bootHash -> warm reuse
      const warm = await ensureRunning(101n);
      assert.equal(warm.coldStart, false);
      assert.equal(warm.bundleRev, bundleA.bundleRev);
      assert.equal(stats.stopped, 0);
      assert.equal(stats.created, 0);

      // 2. Flip platform/current -> bundles/<bundleB> and invoke refreshPlatformBundle
      flipCurrentSymlink(platformRoot, bundleB.bundleRev);
      const refreshed = hooks.refreshPlatformBundle(bundleB.bundleDir);
      assert.deepEqual(refreshed, {
        bundlePath: bundleB.bundleDir,
        bundleResolvedPath: bundleB.resolvedPath,
        bundleRev: bundleB.bundleRev,
        bootHash: bundleB.bootHash,
        previousBundleRev: bundleA.bundleRev,
      });
      assert.equal(runtimeTuple.bundlePath, bundleB.bundleDir);
      assert.equal(runtimeTuple.bundleResolvedPath, bundleB.resolvedPath);
      assert.equal(runtimeTuple.bundleRev, bundleB.bundleRev);
      assert.equal(runtimeTuple.bootHash, bundleB.bootHash);
      assert.equal(process.env.OC_PLATFORM_BUNDLE, bundleB.bundleDir);
      assert.equal(localEnv.OC_PLATFORM_BUNDLE, bundleB.bundleDir);
      assert.deepEqual(hooks.getPlatformBundleSnapshot(), {
        bundlePath: bundleB.bundleDir,
        bundleResolvedPath: bundleB.resolvedPath,
        bundleRev: bundleB.bundleRev,
        bootHash: bundleB.bootHash,
      });

      // 3. Same pre-existing ensureRunning closure dynamically perceives new bootHash -> recycles!
      const recycled = await ensureRunning(101n);
      assert.equal(recycled.coldStart, true);
      assert.equal(recycled.bundleRev, bundleB.bundleRev);
      assert.equal(stats.stopped, 1);
      assert.equal(stats.created, 1);
      assert.equal(stats.lastCreateOpts?.Labels?.[RUNTIME_BUNDLE_REV_LABEL_KEY], bundleB.bundleRev);
      assert.equal(stats.lastCreateOpts?.Labels?.[RUNTIME_BOOT_HASH_LABEL_KEY], bundleB.bootHash);
      assert.ok(
        stats.lastCreateOpts?.Env?.includes(`OC_PLATFORM_BUNDLE_REV=${bundleB.bundleRev}`),
        "reprovisioned container must receive new OC_PLATFORM_BUNDLE_REV",
      );

      // 4. Subsequent ensureRunning call against newly provisioned bundleB container warm-reuses
      const warmAfter = await ensureRunning(101n);
      assert.equal(warmAfter.coldStart, false);
      assert.equal(warmAfter.bundleRev, bundleB.bundleRev);
      assert.equal(stats.stopped, 1);
      assert.equal(stats.created, 1);
    } finally {
      rmSync(platformRoot, { recursive: true, force: true });
    }
  });

  test("fail-closed zero pollution: current mismatch, tampered MANIFEST/file, or disabled bundle axis never mutates runtimeTuple", () => {
    const platformRoot = mkdtempSync(pathJoin(tmpdir(), TEST_TMP_PREFIX));
    try {
      const bundleA = buildBundleInPlatformRoot(platformRoot, {
        "entrypoint/entrypoint.ts": "export const bootVersion = 10;\n",
      });
      const bundleB = buildBundleInPlatformRoot(platformRoot, {
        "entrypoint/entrypoint.ts": "export const bootVersion = 20;\n",
      });
      const bundleTampered = buildBundleInPlatformRoot(platformRoot, {
        "entrypoint/entrypoint.ts": "export const bootVersion = 30;\n",
      });
      // Tamper a leaf file after MANIFEST.json was sealed -> sha256 mismatch
      writeFileMode(
        pathJoin(bundleTampered.bundleDir, "entrypoint", "entrypoint.ts"),
        "export const bootVersion = 9999;\n",
        0o644,
      );

      flipCurrentSymlink(platformRoot, bundleA.bundleRev);

      const runtimeTuple: V3RuntimeTuple = {
        imageId: TEST_IMAGE_ID,
        platformRoot,
        bundlePath: bundleA.bundleDir,
        bundleResolvedPath: bundleA.resolvedPath,
        bundleRev: bundleA.bundleRev,
        bootHash: bundleA.bootHash,
        releasePath: "/var/lib/openclaude-v5/runtime-releases/rel-123456789abc",
      };
      const originalSnapshot = { ...runtimeTuple };
      process.env.OC_PLATFORM_BUNDLE = bundleA.bundleDir;
      const localEnv: NodeJS.ProcessEnv = { OC_PLATFORM_BUNDLE: bundleA.bundleDir };

      const hooks = createPlatformBundleControlHooks({
        getRuntimeTuple: () => runtimeTuple,
        env: localEnv,
      });

      // 1. bundleB is valid on disk, but platform/current still points to bundleA -> RuntimeActivationInProgress
      assert.throws(
        () => hooks.refreshPlatformBundle(bundleB.bundleDir),
        (err: unknown) =>
          err instanceof SupervisorError && err.code === "RuntimeActivationInProgress",
      );
      assert.deepEqual(runtimeTuple, originalSnapshot);
      assert.equal(process.env.OC_PLATFORM_BUNDLE, bundleA.bundleDir);
      assert.equal(localEnv.OC_PLATFORM_BUNDLE, bundleA.bundleDir);

      // 2. Flip current to tampered bundle -> resolvePlatformBundleMount fails BEFORE current check -> PlatformBundleInvalid
      flipCurrentSymlink(platformRoot, bundleTampered.bundleRev);
      assert.throws(
        () => hooks.refreshPlatformBundle(bundleTampered.bundleDir),
        (err: unknown) => err instanceof SupervisorError && err.code === "PlatformBundleInvalid",
      );
      assert.deepEqual(runtimeTuple, originalSnapshot);
      assert.equal(process.env.OC_PLATFORM_BUNDLE, bundleA.bundleDir);
      assert.equal(localEnv.OC_PLATFORM_BUNDLE, bundleA.bundleDir);

      // 3. Missing directory -> PlatformBundleInvalid, zero mutation
      flipCurrentSymlink(platformRoot, bundleA.bundleRev);
      assert.throws(
        () => hooks.refreshPlatformBundle(pathJoin(platformRoot, "bundles", "deadbeefcafe")),
        (err: unknown) => err instanceof SupervisorError && err.code === "PlatformBundleInvalid",
      );
      assert.deepEqual(runtimeTuple, originalSnapshot);
      assert.equal(process.env.OC_PLATFORM_BUNDLE, bundleA.bundleDir);

      // 4. Unconfigured bundle axis (no bundlePath on runtimeTuple or missing platformRoot) -> refuses silent activation
      flipCurrentSymlink(platformRoot, bundleB.bundleRev);
      const imageOnlyTuple: V3RuntimeTuple = {
        imageId: TEST_IMAGE_ID,
        platformRoot,
      };
      const imageOnlyHooks = createPlatformBundleControlHooks({
        getRuntimeTuple: () => imageOnlyTuple,
      });
      assert.throws(
        () => imageOnlyHooks.refreshPlatformBundle(bundleB.bundleDir),
        (err: unknown) => err instanceof SupervisorError && err.code === "PlatformBundleInvalid",
      );
      assert.deepEqual(imageOnlyTuple, { imageId: TEST_IMAGE_ID, platformRoot });

      const emptyHooks = createPlatformBundleControlHooks({
        getRuntimeTuple: () => undefined,
      });
      assert.throws(
        () => emptyHooks.refreshPlatformBundle(bundleB.bundleDir),
        (err: unknown) => err instanceof SupervisorError && err.code === "PlatformBundleInvalid",
      );
      assert.deepEqual(emptyHooks.getPlatformBundleSnapshot(), {
        bundlePath: null,
        bundleResolvedPath: null,
        bundleRev: null,
        bootHash: null,
      });
    } finally {
      rmSync(platformRoot, { recursive: true, force: true });
    }
  });
});
