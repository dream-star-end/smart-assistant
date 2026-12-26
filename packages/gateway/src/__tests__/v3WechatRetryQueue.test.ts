/**
 * V3 wechat outbound durable retry queue unit tests.
 *
 * Mirrors v3MasterRetryQueue test scope, with wechat-specific payload schema:
 *   - enqueueDurable writes one .json file (atomic rename)
 *   - drainOnce: 2xx success → unlinks; explicit 410 owner deletion → unlinks;
 *     every other failure retries forever without TTL/count caps;
 *     malformed JSON / schema mismatch is quarantined byte-for-byte.
 *   - kick is single-flight (concurrent kicks coalesce to one drain pass)
 *   - pendingCount reflects on-disk state including after rewrites
 *   - skips .tmp-* and non-.json files
 *   - isV3WechatRetryEntry guard catches non-wsess sessionId, bad outboundId
 *     charset, missing peer.meta.senderId, empty blocks
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/v3WechatRetryQueue.test.ts
 */
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { before, after, beforeEach, describe, test } from "node:test"

import {
  makeV3WechatRetryQueue,
  V3WechatSinkError,
  type V3WechatCodexBillingWirePayload,
  type V3WechatRetryEntry,
  type V3WechatSinkWirePayload,
} from "../v3WechatRetryQueue.js"

let dir: string

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "v3-wechat-retry-test-"))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  try {
    const names = await readdir(dir)
    await Promise.all(names.map((n) => rm(join(dir, n), { force: true })))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  await mkdir(dir, { recursive: true })
})

const SESSION_ID = "wsess-0123456789abcdef"
const SENDER_ID = "wx-sender-abc"

function basePayload(over: Partial<V3WechatSinkWirePayload> = {}): V3WechatSinkWirePayload {
  return {
    sessionId: SESSION_ID,
    channel: "wechat",
    agentId: "main",
    outboundId: "out12345",
    peer: { kind: "dm", meta: { senderId: SENDER_ID } },
    blocks: [{ kind: "text", text: "hi" }],
    createdAt: Date.now(),
    ...over,
  }
}

function entry(payload: V3WechatRetryEntry["payload"] = basePayload()): V3WechatRetryEntry {
  return {
    schemaVersion: 1,
    payload,
    firstSeenAt: Date.now(),
    attempts: 1,
  }
}

function billingPayload(over: Partial<V3WechatCodexBillingWirePayload> = {}): V3WechatCodexBillingWirePayload {
  return {
    type: "outbound.codex_billing",
    requestId: "0123456789abcdef0123456789abcdef",
    status: "success",
    durationMs: 123,
    usage: { input_tokens: 10, output_tokens: 20 },
    ...over,
  }
}

/** Hangs forever — so enqueueDurable's auto-kick doesn't consume the entry. */
function neverResolves(): () => Promise<void> {
  return () => new Promise<void>(() => {})
}

describe("enqueueDurable + pendingCount", () => {
  test("writes a single .json file; pendingCount = 1", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry())
    const names = await readdir(dir)
    const jsons = names.filter((n) => n.endsWith(".json") && !n.includes(".tmp-"))
    assert.equal(jsons.length, 1)
    assert.equal(await q.pendingCount(), 1)
  })

  test("multiple enqueues are independent files", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry())
    await q.enqueueDurable(entry(basePayload({ outboundId: "out67890" })))
    assert.equal(await q.pendingCount(), 2)
  })

  test("accepts codex billing sideband payloads", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry(billingPayload()))
    assert.equal(await q.pendingCount(), 1)
  })

  test("pendingCount skips .tmp-* and non-.json", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await writeFile(join(dir, "stale.tmp-1234"), "junk")
    await writeFile(join(dir, "readme.txt"), "not a queue entry")
    await q.enqueueDurable(entry())
    assert.equal(await q.pendingCount(), 1)
  })
})

async function waitForEmpty(q: ReturnType<typeof makeV3WechatRetryQueue>) {
  const deadline = Date.now() + 2_000
  while ((await q.pendingCount()) !== 0) {
    if (Date.now() >= deadline) assert.fail("automatic drain did not unlink the queued entry")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe("drainOnce", () => {
  test("success → unlink entry", async () => {
    let attempts = 0
    const q = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        attempts++
      },
    })
    await q.enqueueDurable(entry())
    // wait for auto-kick to drain
    await waitForEmpty(q)
    assert.equal(attempts, 1)
  })

  test("billing sideband drains through the same durable retry queue", async () => {
    const sent: unknown[] = []
    const q = makeV3WechatRetryQueue({
      dir,
      attemptSend: async (payload) => {
        sent.push(payload)
      },
    })
    await q.enqueueDurable(entry(billingPayload()))
    await waitForEmpty(q)
    assert.deepEqual(sent, [billingPayload()])
  })

  test("old on-disk raw billing reason is scrubbed before rewrite and send", async () => {
    const old = entry({
      ...billingPayload({ status: "error" }),
      errorReason: "DO_NOT_SEND queued provider detail",
    } as unknown as V3WechatCodexBillingWirePayload)
    const filepath = join(dir, "legacy-billing.json")
    await writeFile(filepath, JSON.stringify(old))
    const sent: unknown[] = []
    const q = makeV3WechatRetryQueue({
      dir,
      attemptSend: async (payload) => { sent.push(payload) },
    })
    const stats = await q.drainOnce()
    assert.equal(stats.drained, 1)
    assert.equal(sent.length, 1)
    assert.equal((sent[0] as { terminalCode?: string }).terminalCode, "CODEX_ERROR")
    assert.equal(Object.prototype.hasOwnProperty.call(sent[0]!, "errorReason"), false)
    assert.equal(JSON.stringify(sent[0]).includes("DO_NOT_SEND"), false)
    assert.equal(await q.pendingCount(), 0)
  })

  test("transient → bump attempts + rewrite", async () => {
    const q = makeV3WechatRetryQueue({
      dir,
      attemptSend: neverResolves(), // prevent auto-kick consumption
    })
    await q.enqueueDurable(entry())
    // Drain with a transient-throwing sender directly
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("master 503", "transient", 503)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.considered, 1)
    assert.equal(stats.retried, 1)
    assert.equal(stats.pending, 1)
    assert.equal(stats.drained, 0)
    assert.equal(stats.fatalDropped, 0)
    assert.equal(await q.pendingCount(), 1, "entry stays on disk")
    // Verify attempts bumped
    const names = await readdir(dir)
    const fname = names.find((n) => n.endsWith(".json"))!
    const raw = JSON.parse(await readFile(join(dir, fname), "utf8")) as V3WechatRetryEntry
    assert.equal(raw.attempts, 2, "attempts bumped from 1 → 2")
    assert.equal(raw.lastErrorClass, "transient")
    assert.match(raw.lastErrorMessage ?? "", /master 503/)
  })

  test("non-410 fatal classification still retries without deleting", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry())
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("master 404", "fatal", 404)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.fatalDropped, 0)
    assert.equal(stats.retried, 1)
    assert.equal(await q.pendingCount(), 1, "non-410 entry must stay on disk")
  })

  test("fatal final message retries without a count cap", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry(basePayload({ isFinal: true })))
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("master final 401", "fatal", 401)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.fatalDropped, 0)
    assert.equal(stats.retried, 1)
    assert.equal(stats.pending, 1)
    assert.equal(await q.pendingCount(), 1, "final entry stays on disk")
    const names = await readdir(dir)
    const fname = names.find((n) => n.endsWith(".json"))!
    const raw = JSON.parse(await readFile(join(dir, fname), "utf8")) as V3WechatRetryEntry
    assert.equal(raw.attempts, 2)
    assert.equal(raw.lastErrorClass, "fatal")
    assert.equal((raw.payload as V3WechatSinkWirePayload).isFinal, true)
  })

  test("large attempt count does not delete a final message", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const maxed = entry(basePayload({ isFinal: true }))
    maxed.attempts = 1_000_000
    await q.enqueueDurable(maxed)
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("master final 401", "fatal", 401)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.fatalDropped, 0)
    assert.equal(stats.retried, 1)
    assert.equal(stats.pending, 1)
    assert.equal(await q.pendingCount(), 1, "attempt count must not discard payload")
  })

  test("arbitrarily old entry is still attempted and retained", async () => {
    const old = entry()
    old.firstSeenAt = 1
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(old)
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("still offline", "transient", 503)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.ttlDropped, 0)
    assert.equal(stats.retried, 1)
    assert.equal(await q.pendingCount(), 1)
  })

  test("explicit 410 owner deletion → unlink", async () => {
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    await q.enqueueDurable(entry())
    const q2 = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        throw new V3WechatSinkError("owner deleted", "fatal", 410)
      },
    })
    const stats = await q2.drainOnce()
    assert.equal(stats.fatalDropped, 1)
    assert.equal(await q.pendingCount(), 0)
  })

  test("malformed JSON → quarantine without deleting bytes", async () => {
    await writeFile(join(dir, "1700000000000-deadbeef.json"), "{not json")
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
    assert.equal(await q.pendingCount(), 0)
    const names = await readdir(dir)
    const quarantine = names.find((name) => name.includes(".quarantine-"))
    assert.ok(quarantine)
    assert.equal(await readFile(join(dir, quarantine), "utf8"), "{not json")
  })

  test("schema mismatch (non-wsess sessionId) → quarantine", async () => {
    // 防止旧 schema / 注入 entry 反复 POST 注定 400 fatal
    const bad = entry(basePayload({ sessionId: "personal-sess-xyz" as any }))
    await writeFile(join(dir, "1700000000000-cafecafe.json"), JSON.stringify(bad))
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
    assert.ok((await readdir(dir)).some((name) => name.includes(".quarantine-")))
  })

  test("schema mismatch (bad outboundId charset) → quarantine", async () => {
    const bad = entry(basePayload({ outboundId: "has spaces" }))
    await writeFile(join(dir, "1700000000000-cafecafe.json"), JSON.stringify(bad))
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
  })

  test("schema mismatch (missing peer.meta.senderId) → quarantine", async () => {
    const bad = {
      ...entry(),
      payload: {
        ...basePayload(),
        peer: { kind: "dm" }, // no meta
      },
    }
    await writeFile(join(dir, "1700000000000-cafecafe.json"), JSON.stringify(bad))
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
  })

  test("schema mismatch (empty blocks) → quarantine", async () => {
    const bad = entry(basePayload({ blocks: [] }))
    await writeFile(join(dir, "1700000000000-cafecafe.json"), JSON.stringify(bad))
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
  })

  test("schema mismatch (bad billing requestId) → quarantine", async () => {
    const bad = entry(billingPayload({ requestId: "BAD" }))
    await writeFile(join(dir, "1700000000000-cafecafe.json"), JSON.stringify(bad))
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.errors, 1)
    assert.equal(stats.fatalDropped, 0)
  })

  test("ENOENT-tolerant when dir doesn't exist", async () => {
    const q = makeV3WechatRetryQueue({
      dir: join(tmpdir(), `v3-wechat-no-such-${Date.now()}`),
      attemptSend: neverResolves(),
    })
    const stats = await q.drainOnce()
    assert.equal(stats.considered, 0)
  })

  test("skips .tmp-* files during drain", async () => {
    await writeFile(join(dir, "1700000000000-cafecafe.json.tmp-9999-abcd"), "junk")
    const q = makeV3WechatRetryQueue({ dir, attemptSend: neverResolves() })
    const stats = await q.drainOnce()
    assert.equal(stats.considered, 0)
  })
})

describe("kick + single-flight", () => {
  test("concurrent kicks coalesce while a delivery is in flight", async () => {
    let sending!: () => void
    const started = new Promise<void>((resolve) => { sending = resolve })
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let attempts = 0
    let active = 0
    let peak = 0
    const q = makeV3WechatRetryQueue({
      dir,
      attemptSend: async () => {
        attempts++
        peak = Math.max(peak, ++active)
        sending()
        await held
        active--
      },
    })
    await q.enqueueDurable(entry())
    try {
      await started
      q.kick()
      q.kick()
      q.kick()
      assert.equal(await q.pendingCount(), 1)
    } finally {
      release()
    }
    await waitForEmpty(q)
    assert.equal(peak, 1)
    assert.equal(attempts, 1)
    assert.equal(active, 0)
  })
})
