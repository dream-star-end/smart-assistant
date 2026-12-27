import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { canHandoffLocalVolumes } from "../agent-sandbox/handoffVolumes.js"
import { verifyLocalVolumes } from "../agent-sandbox/v3supervisor/localVolumeContinuity.js"
import type { ResumedOwner } from "../agent-sandbox/v3supervisor/hostMoveProof.js"
import { supervisorLog, type V3ContainerStatus, type V3SupervisorDeps } from "../agent-sandbox/v3supervisor/types.js"

const labels = {
  "com.openclaude.v3.managed": "1",
  "com.openclaude.v3.uid": "7",
  "com.openclaude.runtime_channel": "v5",
}
const volumes = [
  ["oc-v5-data-u7", "/home/agent/.openclaude"],
  ["oc-v5-proj-u7", "/run/oc/claude-config/projects"],
  ["oc-v5-codex-u7", "/home/agent/.codex"],
  ["oc-v5-userlocal-u7", "/home/agent/.local"],
  ["oc-v5-userconfig-u7", "/home/agent/.config"],
] as const

function fixture(t: TestContext) {
  const old = process.env.OC_RUNTIME_CHANNEL
  process.env.OC_RUNTIME_CHANNEL = "v5"
  t.after(() => {
    if (old === undefined) delete process.env.OC_RUNTIME_CHANNEL
    else process.env.OC_RUNTIME_CHANNEL = old
  })
  const status: V3ContainerStatus = {
    userId: 7, containerId: 23, state: "running", hostId: "self",
    dockerContainerId: "a".repeat(64), imageId: "sha256:" + "b".repeat(64),
    boundIp: "127.0.0.1", port: 18789, lastWsActivity: null,
  }
  const mounts = volumes.map(([Name, Destination]) => ({
    Type: "volume", Name: String(Name), Driver: "local", Destination: String(Destination), RW: true,
    Source: "/var/lib/docker/volumes/" + Name + "/_data", Mode: "rw", Propagation: "",
  }))
  const container = {
    Id: status.dockerContainerId, Image: status.imageId, Created: "2026-01-01T00:00:01.000Z",
    State: { Running: true }, Config: { User: "1000", Labels: { ...labels } },
    HostConfig: { Tmpfs: { "/run/oc/claude-config": "rw" } as Record<string, string> }, Mounts: mounts,
  }
  const data = new Map(mounts.map(m => [m.Name, {
    Name: m.Name, Mountpoint: m.Source, Labels: { ...labels }, Driver: "local", Scope: "local",
    CreatedAt: "2026-01-01T00:00:00Z", Options: null as Record<string, string> | null,
  }]))
  const inspected: string[] = []
  const docker = {
    getContainer: (cid: string) => ({ inspect: async () => { inspected.push(cid); return container } }),
    getVolume: (name: string) => ({
      inspect: async (_opts: { abortSignal: AbortSignal }) => {
        inspected.push(name)
        if (!data.has(name)) throw new Error("missing")
        return data.get(name)!
      },
    }),
  }
  // No PG query methods or Docker mutation methods exist in this fixture.
  const deps = { selfHostId: "self", protectLocalVolumes: true, pool: {}, docker } as unknown as V3SupervisorDeps
  return { deps, status, docker, container, data, inspected, mounts, probe: () => canHandoffLocalVolumes(deps, status) }
}

test("first local installation needs no previous vanished row; inspect all five, never cache readiness", async t => {
  const f = fixture(t)
  assert.equal(await f.probe(), true)
  assert.deepEqual(f.inspected, [f.status.dockerContainerId, ...volumes.map(([name]) => name)])
  for (const [name] of volumes) {
    const value = f.data.get(name)!
    f.data.delete(name)
    assert.equal(await f.probe(), false, name)
    f.data.set(name, value)
  }
  assert.equal(await f.probe(), true)
})

test("no probes outside protected V5; wrong owner, Docker identity or state cannot grant a handoff", async t => {
  const f = fixture(t)
  f.deps.protectLocalVolumes = false
  assert.equal(await f.probe(), true)
  f.deps.protectLocalVolumes = true
  process.env.OC_RUNTIME_CHANNEL = "v3"
  assert.equal(await f.probe(), true)
  process.env.OC_RUNTIME_CHANNEL = "v5"
  f.status.hostId = "foreign"
  assert.equal(await f.probe(), false)
  assert.deepEqual(f.inspected, [])
  f.status.hostId = "self"
  f.container.Id = "c".repeat(64)
  assert.equal(await f.probe(), false)
  f.container.Id = f.status.dockerContainerId
  f.container.Config.Labels["com.openclaude.v3.uid"] = "8"
  assert.equal(await f.probe(), false)
  f.container.Config.Labels = { ...labels }
  f.container.State.Running = false
  assert.equal(await f.probe(), false)
})

test("mounts must be unique, writable Docker volumes at the real provision destinations", async t => {
  const f = fixture(t)
  const m = f.mounts[1]!
  for (const patch of [
    { Type: "bind" }, { RW: false }, { Name: "oc-v5-proj-u8" }, { Source: "/wrong" },
    { Driver: "plugin" }, { Destination: "/wrong" },
  ]) {
    f.mounts[1] = { ...m, ...patch }
    assert.equal(await f.probe(), false, JSON.stringify(patch))
  }
  f.mounts[1] = m
  f.mounts.push({ ...m, Destination: "/duplicate" })
  assert.equal(await f.probe(), false)
  f.mounts.pop()
  f.container.HostConfig.Tmpfs[m.Destination] = "rw"
  assert.equal(await f.probe(), false)
})

test("wrong volume metadata, newer same-name replacements and missing rebind evidence refuse retirement", async t => {
  const f = fixture(t)
  const name = volumes[0][0]
  const prior = f.data.get(name)!
  for (const patch of [
    { Name: "wrong" }, { Mountpoint: "/other" }, { Driver: "other" }, { Scope: "global" },
    { CreatedAt: "invalid" }, { CreatedAt: "2026-01-01T00:00:02Z" }, { Options: { type: "nfs" } },
    { Labels: { ...labels, "com.openclaude.runtime_channel": "v3" } },
    { Labels: { ...labels, "com.openclaude.v3.uid": "8" } },
    { Labels: { ...labels, "com.openclaude.v3.managed": "0" } },
  ]) {
    f.data.set(name, { ...prior, ...patch })
    assert.equal(await f.probe(), false, JSON.stringify(patch))
  }
  f.data.set(name, prior)
  const names = {
    data: name, projects: volumes[1][0], codex: volumes[2][0],
    userLocal: volumes[3][0], userConfig: volumes[4][0],
  }
  await assert.rejects(verifyLocalVolumes(f.deps, 7, names, {
    host: "self", observedAt: Date.parse(f.container.Created),
    rebound: { owner: { roots: {} } as ResumedOwner, firstUse: false },
  }, { sources: { ...names, data: prior.Mountpoint }, signal: new AbortController().signal }), /local user volumes/)
})

test("a hung volume inspection actively aborts all concurrent requests; no later volume request or success after expiry", async t => {
  const f = fixture(t)
  const signals: AbortSignal[] = []
  let calls = 0
  f.docker.getVolume = () => ({
    inspect: ({ abortSignal }) => {
      signals.push(abortSignal)
      calls++
      return new Promise<never>(() => {})
    },
  })
  assert.equal(await f.probe(), false)
  assert.equal(calls, volumes.length)
  assert.ok(signals.every(s => s.aborted))
})

test("OCV5-1659: five volume inspects run concurrently within handoff budget and log warnings on failure", async t => {
  const f = fixture(t)
  let inFlight = 0
  let maxInFlight = 0
  f.docker.getVolume = (name: string) => ({
    inspect: async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 150))
      inFlight--
      return f.data.get(name)!
    },
  })
  // 5 x 150ms = 750ms serially would exceed the 500ms budget; Promise.all completes in ~150ms.
  assert.equal(await f.probe(), true)
  assert.equal(maxInFlight, volumes.length)

  const warnCalls: Array<{ msg: string; meta: Record<string, unknown> | undefined }> = []
  const origWarn = supervisorLog.warn
  supervisorLog.warn = ((msg: string, meta?: Record<string, unknown>) => {
    warnCalls.push({ msg, meta })
  }) as typeof supervisorLog.warn
  try {
    f.docker.getContainer = () => ({
      inspect: async () => { throw new Error("docker daemon transient error") },
    })
    assert.equal(await f.probe(), false)
    assert.ok(
      warnCalls.some(c => c.msg === "local volume handoff preflight failed" && String(c.meta?.err).includes("docker daemon transient error")),
      "canHandoffLocalVolumes must log warning on failure instead of silently swallowing",
    )
  } finally {
    supervisorLog.warn = origWarn
  }
})
