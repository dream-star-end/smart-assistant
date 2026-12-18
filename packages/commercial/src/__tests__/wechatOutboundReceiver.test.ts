/**
 * v3 commercial wechat outboundReceiver — HTTP handler 单测。
 *
 * 覆盖:
 *   - method gate(405 non-POST)
 *   - identity gate(401 bad auth / bad host / bad secret)
 *   - body schema(empty / invalid JSON / 缺字段 / 错正则 / 未知 block kind / hard-cap blocks)
 *   - rate-limit gate(429 当 checkOutbound 返 false)
 *   - renderWechatBlocks 纯函数:text/tool_use/tool_result/thinking/goal/tool_output_tail/parentToolUseId
 *   - render → 空 IlinkPart[] → 200 empty_render, **不**调 enqueue
 *   - enqueue outcome 翻 HTTP:queued/pending → 202 scheduled:true;already_sent → 200 scheduled:false
 *   - enqueue throws → 500 STORAGE_ERROR
 *   - paid-output bodies and block counts have no semantic cap
 *   - trust boundary:bindingUserId 取自 identity 而非 body
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/wechatOutboundReceiver.test.ts
 */

import { describe, test } from "node:test"
import assert from "node:assert/strict"
import { Readable } from "node:stream"
import { ServerResponse, IncomingMessage } from "node:http"
import { createHash } from "node:crypto"
import type { Pool } from "pg"

import {
  expandRenderedPartsWithWechatMedia,
  makeOutboundReceiverHandler,
  renderWechatBlocks,
  WECHAT_OUTBOUND_PATH,
  type WechatCodexBillingBody,
  type OutboundReceiverBody,
  type OutboundReceiverCtx,
  type OutboundReceiverDeps,
} from "../wechat/outboundReceiver.js"
import type { ContainerIdentityRepo } from "../auth/containerIdentity.js"
import type { RateLimiter } from "../wechat/rateLimiter.js"
import type { EnqueueOutcome } from "../wechat/outboxStore.js"
import type { IlinkTextPart } from "../wechat/types.js"

// ─── fixtures ──────────────────────────────────────────────────────────────

const VALID_SECRET = "a".repeat(64)
const VALID_TOKEN = `oc-v3.7.${VALID_SECRET}`
const VALID_HOST = "host-uuid-1"
const VALID_IP = "172.30.0.5"
const VALID_USER_ID = 42
const VALID_SESSION_ID = "wsess-0123456789abcdef"
const CTX: OutboundReceiverCtx = { hostUuid: VALID_HOST, boundIp: VALID_IP }

function makeRepo(
  hostUuid = VALID_HOST,
  boundIp = VALID_IP,
  containerId = 7,
  userId = VALID_USER_ID,
): ContainerIdentityRepo {
  const secretHash = createHash("sha256").update(Buffer.from(VALID_SECRET, "hex")).digest()
  return {
    async findActiveByHostAndBoundIp(h, ip) {
      if (h !== hostUuid || ip !== boundIp) return null
      return { id: containerId, user_id: userId, bound_ip: boundIp, host_uuid: hostUuid, secret_hash: secretHash }
    },
  }
}

function makeReq(opts: { method?: string; body?: string | Buffer; auth?: string; url?: string }): IncomingMessage {
  const body = opts.body ?? ""
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body
  const req = Readable.from(buf.length > 0 ? [buf] : []) as unknown as IncomingMessage
  req.method = opts.method ?? "POST"
  req.url = opts.url ?? WECHAT_OUTBOUND_PATH
  req.headers = {}
  if (opts.auth) req.headers.authorization = opts.auth
  return req
}

interface RecordedRes {
  status?: number
  headers: Record<string, string | number>
  body: string
  ended: boolean
}

function makeRes(): { res: ServerResponse; rec: RecordedRes } {
  const rec: RecordedRes = { headers: {}, body: "", ended: false }
  const res = {
    headersSent: false,
    setHeader(k: string, v: string | number) {
      rec.headers[String(k).toLowerCase()] = v
    },
    writeHead(this: { headersSent: boolean }, status: number, headers: Record<string, string | number>) {
      rec.status = status
      for (const [k, v] of Object.entries(headers)) rec.headers[String(k).toLowerCase()] = v
      this.headersSent = true
    },
    end(chunk?: string) {
      if (chunk !== undefined) rec.body += chunk
      rec.ended = true
    },
  } as unknown as ServerResponse
  return { res, rec }
}

const okRateLimiter: RateLimiter = { checkInbound: () => true, checkOutbound: () => true }
const blockedRateLimiter: RateLimiter = { checkInbound: () => true, checkOutbound: () => false }

interface EnqueueSpy {
  calls: Array<{
    outboundId: string
    bindingUserId: string
    senderId: string
    sessionId: string
    payloadLen: number
    payload: unknown[]
    rawPayload: unknown
    now: number
  }>
  runningClearCalls: Array<{ bindingUserId: string; sessionId: string; runId: string }>
}

/**
 * fake Pool — 拦截 BEGIN/COMMIT/ROLLBACK 走 noop;
 * INSERT ON CONFLICT DO NOTHING RETURNING id 按 `firstInsertReturns` 答复(模拟 enqueue 首插成功 / 冲突);
 * SELECT ... FOR UPDATE 走 `existingRowFn`(冲突路径下读旧行)。
 */
function makeFakePool(opts: {
  /** 行为模式:全 noop 不入队(只用在 method/identity/body 早 reject 测试) */
  mode: "noop"
} | {
  mode: "enqueue_queued"
  outboxId: number
} | {
  mode: "enqueue_pending"
  outboxId: number
  attempts: number
} | {
  mode: "enqueue_already_sent"
  outboxId: number
  attempts: number
} | {
  mode: "enqueue_failed_row"
  outboxId: number
  attempts: number
} | {
  mode: "enqueue_throws"
}): { pool: Pool; spy: EnqueueSpy } {
  const spy: EnqueueSpy = { calls: [], runningClearCalls: [] }

  const respond = (sql: string, params: ReadonlyArray<unknown>): { rows: Record<string, unknown>[]; rowCount: number | null } => {
    const trimmed = sql.trim().toUpperCase()
    if (trimmed === "BEGIN" || trimmed === "COMMIT" || trimmed === "ROLLBACK") {
      return { rows: [], rowCount: 0 }
    }
    if (/DELETE FROM wechat_running_sessions/i.test(sql)) {
      spy.runningClearCalls.push({
        bindingUserId: String(params[0]),
        sessionId: String(params[1]),
        runId: String(params[2]),
      })
      return { rows: [], rowCount: 1 }
    }
    if (opts.mode === "noop") {
      throw new Error("makeFakePool(noop): handler should not have reached enqueue")
    }
    if (opts.mode === "enqueue_throws") {
      throw new Error("simulated PG outage")
    }

    if (/INSERT INTO wechat_outbox/.test(sql)) {
      const payload = typeof params[4] === "string" ? (JSON.parse(params[4] as string) as unknown[]) : []
      // record the call before answering
      spy.calls.push({
        outboundId: String(params[0]),
        bindingUserId: String(params[1]),
        senderId: String(params[2]),
        sessionId: String(params[3]),
        payloadLen: payload.length,
        payload,
        rawPayload: typeof params[5] === "string" ? JSON.parse(params[5] as string) : null,
        now: Number(params[6]),
      })
      if (opts.mode === "enqueue_queued") {
        return { rows: [{ id: opts.outboxId }], rowCount: 1 }
      }
      // 其他 mode 都走 conflict path
      return { rows: [], rowCount: 0 }
    }

    if (/SELECT id, status, attempts FROM wechat_outbox/.test(sql)) {
      if (opts.mode === "enqueue_pending") {
        return { rows: [{ id: opts.outboxId, status: "queued", attempts: opts.attempts }], rowCount: 1 }
      }
      if (opts.mode === "enqueue_already_sent") {
        return { rows: [{ id: opts.outboxId, status: "sent", attempts: opts.attempts }], rowCount: 1 }
      }
      if (opts.mode === "enqueue_failed_row") {
        return { rows: [{ id: opts.outboxId, status: "failed", attempts: opts.attempts }], rowCount: 1 }
      }
    }
    if (/UPDATE wechat_outbox/.test(sql) && /status\s*=\s*'queued'/.test(sql)) {
      return { rows: [], rowCount: 1 }
    }

    throw new Error(`makeFakePool: unhandled SQL: ${sql.slice(0, 80)}`)
  }

  const fakeClient = {
    query: async (sql: string, params: ReadonlyArray<unknown> = []) => respond(sql, params),
    release: () => {},
  }
  const pool = {
    query: async (sql: string, params: ReadonlyArray<unknown> = []) => respond(sql, params),
    connect: async () => fakeClient,
  } as unknown as Pool
  return { pool, spy }
}

function makeDeps(overrides: Partial<OutboundReceiverDeps> = {}): OutboundReceiverDeps {
  return {
    identityRepo: overrides.identityRepo ?? makeRepo(),
    pool: overrides.pool ?? (makeFakePool({ mode: "noop" }).pool),
    rateLimiter: overrides.rateLimiter ?? okRateLimiter,
    getWechatShowToolCalls: overrides.getWechatShowToolCalls ?? (async () => true),
    now: overrides.now ?? (() => 1_700_000_000_000),
    ...overrides,
  }
}

function validBody(overrides: Partial<OutboundReceiverBody> = {}): OutboundReceiverBody {
  return {
    sessionId: VALID_SESSION_ID,
    agentId: "main",
    channel: "wechat",
    peer: { kind: "dm", meta: { senderId: "wx-sender-1" } },
    blocks: [{ kind: "text", text: "你好" }],
    outboundId: "ob-12345678",
    createdAt: 1_700_000_000_000,
    traceId: "trc-1",
    ...overrides,
  }
}

function authedReq(body: unknown): IncomingMessage {
  return makeReq({
    body: typeof body === "string" ? body : JSON.stringify(body),
    auth: `Bearer ${VALID_TOKEN}`,
  })
}

// ─── method gate ───────────────────────────────────────────────────────────

describe("outboundReceiver — method gate", () => {
  test("405 on GET", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(makeReq({ method: "GET" }), res, CTX)
    assert.equal(rec.status, 405)
  })

  test("405 on PUT", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(makeReq({ method: "PUT" }), res, CTX)
    assert.equal(rec.status, 405)
  })
})

// ─── identity gate ─────────────────────────────────────────────────────────

describe("outboundReceiver — identity gate", () => {
  test("401 when bearer missing", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(makeReq({ body: "{}" }), res, CTX)
    assert.equal(rec.status, 401)
  })

  test("401 when (host,ip) doesn't match repo", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(makeReq({ body: "{}", auth: `Bearer ${VALID_TOKEN}` }), res, {
      hostUuid: "wrong-host",
      boundIp: "9.9.9.9",
    })
    assert.equal(rec.status, 401)
  })

  test("401 when secret mismatches", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(makeReq({ body: "{}", auth: `Bearer oc-v3.7.${"b".repeat(64)}` }), res, CTX)
    assert.equal(rec.status, 401)
  })

  test("401 when container_id in token doesn't match row", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    // repo returns containerId=7 but token claims containerId=99
    await handler(
      makeReq({ body: "{}", auth: `Bearer oc-v3.99.${VALID_SECRET}` }),
      res,
      CTX,
    )
    assert.equal(rec.status, 401)
  })
})

// ─── body schema ───────────────────────────────────────────────────────────

describe("outboundReceiver — body schema", () => {
  test("400 on empty body", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(""), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on invalid JSON", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq("{not-json"), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on missing sessionId", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    const { sessionId: _, ...rest } = validBody()
    await handler(authedReq(rest), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on bad sessionId regex (not wsess- namespace)", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(validBody({ sessionId: "sess-not-wechat" })), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on bad outboundId charset", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(validBody({ outboundId: "ob 12345678" /* space disallowed */ })), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on outboundId too short", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(validBody({ outboundId: "ob-1" })), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on channel not 'wechat'", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(
      authedReq(validBody({ channel: "telegram" as unknown as "wechat" })),
      res,
      CTX,
    )
    assert.equal(rec.status, 400)
  })

  test("400 on blocks empty array", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(validBody({ blocks: [] })), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("400 on unknown block kind", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(
      authedReq(validBody({ blocks: [{ kind: "weird", text: "x" } as unknown as OutboundReceiverBody["blocks"][number]] })),
      res,
      CTX,
    )
    assert.equal(rec.status, 400)
  })

  test("accepts goal blocks and enqueues rendered goal text", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 65 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            {
              kind: "goal",
              blockId: "codex-goal",
              objective: "adapt goals",
              status: "active",
              tokenBudget: null,
              tokensUsed: 42,
              timeUsedSeconds: 7,
              updatedAt: 1780000000,
              cleared: false,
            },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.payload.length, 1)
    const payloadText = (spy.calls[0]!.payload[0] as { text: string }).text
    assert.match(payloadText, /🎯 目标更新/)
    assert.match(payloadText, /adapt goals/)
  })

  test("400 on unknown top-level key (strict)", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    const body = { ...validBody(), bindingUserId: "u-malicious" }
    await handler(authedReq(body), res, CTX)
    assert.equal(rec.status, 400)
  })

  test("accepts >64 streamed text chunks and coalesces before enqueue", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 64 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    const streamed = Array.from({ length: 80 }, () => ({ kind: "text" as const, text: "x" }))
    await handler(authedReq(validBody({ blocks: streamed })), res, CTX)
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.deepEqual(spy.calls[0]!.payload, [{ type: "text", text: "x".repeat(80) }])
  })

  test("accepts block counts beyond the former hard cap without loss", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 65 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    const tooMany = Array.from({ length: 4097 }, () => ({ kind: "text" as const, text: "x" }))
    await handler(authedReq(validBody({ blocks: tooMany })), res, CTX)
    assert.equal(rec.status, 202)
    assert.equal(spy.calls[0]!.payload.map((part) => (part as { text: string }).text).join(""), "x".repeat(4097))
  })

  test("accepts a valid paid-output body beyond the former 256KB cap", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 66 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    const huge = "a".repeat(256 * 1024 + 1)
    await handler(authedReq(validBody({ blocks: [{ kind: "text", text: huge }] })), res, CTX)
    assert.equal(rec.status, 202)
    assert.equal(spy.calls[0]!.payload.map((part) => (part as { text: string }).text).join(""), huge)
  })
})

// ─── rate-limit gate ───────────────────────────────────────────────────────

describe("outboundReceiver — rate-limit gate", () => {
  test("429 when checkOutbound returns false", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps({ rateLimiter: blockedRateLimiter }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 429)
    assert.match(rec.body, /RATE_LIMIT/)
  })
})

// ─── codex billing sideband ────────────────────────────────────────────────

describe("outboundReceiver — codex billing sideband", () => {
  const billingBody: WechatCodexBillingBody = {
    type: "outbound.codex_billing",
    requestId: "0123456789abcdef0123456789abcdef",
    turnKey: "ab".repeat(32),
    parentTurnKey: "cd".repeat(32),
    parentSessionId: "web-parent-1",
    delegateAgentId: "researcher",
    engineSessionId: `oceng-${"ef".repeat(24)}`,
    status: "success",
    durationMs: 123,
    usage: { input_tokens: 11, output_tokens: 22 },
    traceId: "trc-billing-1",
  }

  test("billing bypasses outbound message rate-limit and does not enqueue", async () => {
    const calls: Array<{ body: WechatCodexBillingBody; userId: number; containerId: number }> = []
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        rateLimiter: blockedRateLimiter,
        pool: makeFakePool({ mode: "noop" }).pool,
        handleCodexBilling: async (body, identity) => {
          calls.push({ body, userId: identity.userId, containerId: identity.containerId })
        },
      }),
    )
    const { res, rec } = makeRes()
    await handler(authedReq(billingBody), res, CTX)
    assert.equal(rec.status, 200)
    assert.deepEqual(JSON.parse(rec.body), {
      ok: true,
      accepted: true,
      outcome: "codex_billing",
      scheduled: false,
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.body.requestId, billingBody.requestId)
    assert.equal(calls[0]!.body.turnKey, billingBody.turnKey)
    assert.equal(calls[0]!.body.parentTurnKey, billingBody.parentTurnKey)
    assert.equal(calls[0]!.body.parentSessionId, billingBody.parentSessionId)
    assert.equal(calls[0]!.body.delegateAgentId, billingBody.delegateAgentId)
    assert.equal(calls[0]!.body.engineSessionId, billingBody.engineSessionId)
    assert.equal(calls[0]!.body.usage?.input_tokens, 11)
    assert.equal(calls[0]!.userId, VALID_USER_ID)
    assert.equal(calls[0]!.containerId, 7)
  })

  test("billing is rejected explicitly when handler is not wired", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps())
    const { res, rec } = makeRes()
    await handler(authedReq(billingBody), res, CTX)
    assert.equal(rec.status, 503)
    assert.match(rec.body, /CODEX_BILLING_NOT_WIRED/)
  })

  test("billing handler failure returns non-2xx so the fsynced frame is retained", async () => {
    const handler = makeOutboundReceiverHandler(makeDeps({
      handleCodexBilling: async () => {
        throw new Error("transient settlement outage")
      },
    }))
    const { res, rec } = makeRes()
    await handler(authedReq(billingBody), res, CTX)
    assert.equal(rec.status, 500)
    assert.match(rec.body, /CODEX_BILLING_FAILED/)
  })

  test("billing schema enforces requestId shape before handler", async () => {
    let called = false
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        handleCodexBilling: async () => {
          called = true
        },
      }),
    )
    const { res, rec } = makeRes()
    await handler(authedReq({ ...billingBody, requestId: "not-hex" }), res, CTX)
    assert.equal(rec.status, 400)
    assert.match(rec.body, /INVALID_BODY/)
    assert.equal(called, false)
  })

  test("rolling raw billing reason is normalized and never reaches settlement", async () => {
    const calls: WechatCodexBillingBody[] = []
    const handler = makeOutboundReceiverHandler(makeDeps({
      handleCodexBilling: async (body) => {
        calls.push(body)
      },
    }))
    const { res, rec } = makeRes()
    await handler(authedReq({
      ...billingBody,
      status: "error",
      errorReason: "DO_NOT_PERSIST provider secret",
    }), res, CTX)
    assert.equal(rec.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.terminalCode, "CODEX_ERROR")
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0]!, "errorReason"), false)
    assert.equal(JSON.stringify(calls[0]!).includes("DO_NOT_PERSIST"), false)
  })

  test("OCV5-1371: billing schema accepts authRotatedInTurn: true (does not 400) and rejects non-boolean", async () => {
    const calls: WechatCodexBillingBody[] = []
    const handler = makeOutboundReceiverHandler(makeDeps({
      handleCodexBilling: async (body) => {
        calls.push(body)
      },
    }))
    const { res, rec } = makeRes()
    await handler(authedReq({
      ...billingBody,
      rateLimits: { util5h: 12, util7d: 5 },
      authRotatedInTurn: true,
    }), res, CTX)
    assert.equal(rec.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.authRotatedInTurn, true)
    assert.deepEqual(calls[0]!.rateLimits, { util5h: 12, util7d: 5 })

    const bad = makeRes()
    await handler(authedReq({
      ...billingBody,
      authRotatedInTurn: "true",
    }), bad.res, CTX)
    assert.equal(bad.rec.status, 400)
    assert.match(bad.rec.body, /INVALID_BODY/)
    assert.equal(calls.length, 1)
  })
})

// ─── render → enqueue happy path ───────────────────────────────────────────

describe("outboundReceiver — enqueue outcome translation", () => {
  test("queued → 202 scheduled:true outcome=queued, enqueue called with payload from text block", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 202)
    const body = JSON.parse(rec.body)
    assert.equal(body.ok, true)
    assert.equal(body.accepted, true)
    assert.equal(body.outcome, "queued")
    assert.equal(body.scheduled, true)
    assert.equal(body.outboxId, 42)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.outboundId, "ob-12345678")
    assert.equal(spy.calls[0]!.payloadLen, 1) // 单条 "你好" 没超 1024,一个 part
    assert.deepEqual(spy.calls[0]!.rawPayload, validBody(), "raw authenticated blocks stay exact in PG")
  })

  test("isFinal clears running session after enqueue", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 43 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody({ isFinal: true })), res, CTX)
    assert.equal(rec.status, 202)
    assert.deepEqual(spy.runningClearCalls, [
      { bindingUserId: String(VALID_USER_ID), sessionId: VALID_SESSION_ID, runId: "trc-1" },
    ])
  })

  test("pending → 202 scheduled:true outcome=pending", async () => {
    const { pool } = makeFakePool({ mode: "enqueue_pending", outboxId: 8, attempts: 0 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 202)
    const body = JSON.parse(rec.body)
    assert.equal(body.outcome, "pending")
    assert.equal(body.scheduled, true)
    assert.equal(body.outboxId, 8)
  })

  test("already_sent → 200 scheduled:false outcome=already_sent", async () => {
    const { pool } = makeFakePool({ mode: "enqueue_already_sent", outboxId: 5, attempts: 3 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 200)
    const body = JSON.parse(rec.body)
    assert.equal(body.outcome, "already_sent")
    assert.equal(body.scheduled, false)
    assert.equal(body.outboxId, 5)
  })

  test("historical failed row revives with no attempt cap", async () => {
    const { pool } = makeFakePool({ mode: "enqueue_failed_row", outboxId: 9, attempts: 10 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 202)
    const body = JSON.parse(rec.body)
    assert.equal(body.outcome, "queued")
    assert.equal(body.scheduled, true)
    assert.equal(body.outboxId, 9)
  })

  test("enqueue throws → 500 STORAGE_ERROR", async () => {
    const { pool } = makeFakePool({ mode: "enqueue_throws" })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 500)
    assert.match(rec.body, /STORAGE_ERROR/)
  })

  test("wechat_show_tool_calls=false cannot hide paid process blocks", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        pool,
        getWechatShowToolCalls: async () => false,
      }),
    )
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            { kind: "text", text: "查询中。" },
            { kind: "thinking", text: "need to inspect" },
            { kind: "tool_use", toolName: "Read" },
            { kind: "text", text: "完成。" },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.payloadLen, 4)
    assert.match(String((spy.calls[0]!.payload[1] as { text?: string }).text), /思考过程/)
    assert.match(String((spy.calls[0]!.payload[2] as { text?: string }).text), /工具调用：Read/)
  })

  test("legacy preference callback is not consulted and process blocks remain", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        pool,
        getWechatShowToolCalls: async () => {
          throw new Error("prefs down")
        },
      }),
    )
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            { kind: "thinking", text: "look up the file" },
            { kind: "text", text: "查询中。" },
            { kind: "tool_use", toolName: "Read" },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.payloadLen, 3)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /思考过程/)
    assert.match(String((spy.calls[0]!.payload[2] as { text?: string }).text), /工具调用：Read/)
  })

  test("duplicate thinking previews across distinct outbound posts are both retained", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const first = makeRes()
    await handler(
      authedReq(
        validBody({
          outboundId: "ob-thinking-1",
          blocks: [{ kind: "thinking", text: "same reasoning text" }],
        }),
      ),
      first.res,
      CTX,
    )
    assert.equal(first.rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /same reasoning text/)

    const second = makeRes()
    await handler(
      authedReq(
        validBody({
          outboundId: "ob-thinking-2",
          blocks: [{ kind: "thinking", text: "same reasoning text" }],
        }),
      ),
      second.res,
      CTX,
    )
    assert.equal(second.rec.status, 202)
    assert.equal(spy.calls.length, 2, "content equality must never delete a paid event")
  })

  test("different detailed thinking chunks across outbound posts are not content-deduped", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    for (const [outboundId, text] of [
      ["ob-thinking-detail-1", "正在思考第一步"],
      ["ob-thinking-detail-2", "正在思考第二步"],
    ] as const) {
      const r = makeRes()
      await handler(
        authedReq(
          validBody({
            outboundId,
            blocks: [{ kind: "thinking", text }],
          }),
        ),
        r.res,
        CTX,
      )
      assert.equal(r.rec.status, 202)
    }
    assert.equal(spy.calls.length, 2)
    assert.deepEqual(spy.calls.map((c) => (c.payload[0] as { text?: string }).text), [
      "💭 思考过程：\n正在思考第一步",
      "💭 思考过程：\n正在思考第二步",
    ])
  })

  test("normal repeated text across outbound posts is not content-deduped", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 42 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const first = makeRes()
    await handler(
      authedReq(validBody({ outboundId: "ob-text-1", blocks: [{ kind: "text", text: "same final text" }] })),
      first.res,
      CTX,
    )
    const second = makeRes()
    await handler(
      authedReq(validBody({ outboundId: "ob-text-2", blocks: [{ kind: "text", text: "same final text" }] })),
      second.res,
      CTX,
    )
    assert.equal(first.rec.status, 202)
    assert.equal(second.rec.status, 202)
    assert.equal(spy.calls.length, 2)
    assert.deepEqual(spy.calls.map((c) => (c.payload[0] as { text?: string }).text), [
      "same final text",
      "same final text",
    ])
  })

  test("final text path is expanded to media, but tool/thinking process paths stay text-only", () => {
    const finalExpanded = expandRenderedPartsWithWechatMedia([
      { type: "text", text: "已生成：/home/agent/.openclaude/generated/report.txt" },
    ])
    assert.equal(finalExpanded.length, 2)
    assert.equal(finalExpanded[0]!.type, "text")
    assert.equal(finalExpanded[1]!.type, "file")
    if (finalExpanded[1]!.type === "file") {
      assert.equal(finalExpanded[1]!.containerPath, "/home/agent/.openclaude/generated/report.txt")
    }

    const processExpanded = expandRenderedPartsWithWechatMedia([
      {
        type: "text",
        text: "🔧 执行命令…\n命令：cat > /home/agent/.openclaude/generated/report.txt",
      },
      {
        type: "text",
        text: "💭 思考过程：\n我会创建 /home/agent/.openclaude/generated/report.txt",
      },
    ])
    assert.deepEqual(processExpanded, [
      {
        type: "text",
        text: "🔧 执行命令…\n命令：cat > /home/agent/.openclaude/generated/report.txt",
      },
      {
        type: "text",
        text: "💭 思考过程：\n我会创建 /home/agent/.openclaude/generated/report.txt",
      },
    ])
  })
})

// ─── render: empty result → no enqueue ─────────────────────────────────────

describe("outboundReceiver — empty render short-circuit", () => {
  test("only thinking blocks still enqueue even when legacy preference says hidden", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 }) // would-be answer if called
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        pool,
        getWechatShowToolCalls: async () => false,
      }),
    )
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            { kind: "thinking", text: "internal reasoning" },
            { kind: "thinking", text: "more reasoning" },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /internal reasoningmore reasoning/)
  })

  test("only subagent blocks are retained with parent marker", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            { kind: "text", text: "subagent says hi", parentToolUseId: "agent-tool-1" },
            { kind: "tool_use", toolName: "Read", parentToolUseId: "agent-tool-1" },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.payloadLen, 2)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /子 Agent agent-tool-1/)
  })

  test("empty text plus tool result/tail retains both structured blocks", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [
            { kind: "text", text: "" },
            { kind: "tool_result", toolName: "Read", isError: false },
            { kind: "tool_output_tail", toolUseBlockId: "blk-1", tail: "...", totalBytes: 100, truncatedHead: false },
          ],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.equal(spy.calls[0]!.payloadLen, 2)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /工具结果：Read/)
    assert.match(String((spy.calls[0]!.payload[1] as { text?: string }).text), /工具实时输出/)
  })

  test("only tool_use still enqueues when legacy preference says hidden", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 })
    const handler = makeOutboundReceiverHandler(
      makeDeps({
        pool,
        getWechatShowToolCalls: async () => false,
      }),
    )
    const { res, rec } = makeRes()
    await handler(
      authedReq(
        validBody({
          blocks: [{ kind: "tool_use", toolName: "Read" }],
        }),
      ),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls.length, 1)
    assert.match(String((spy.calls[0]!.payload[0] as { text?: string }).text), /工具调用：Read/)
  })
})

// ─── trust boundary ────────────────────────────────────────────────────────

describe("outboundReceiver — trust boundary", () => {
  test("bindingUserId in enqueue call always equals String(identity.userId)", async () => {
    // identity.userId=42 from makeRepo defaults.
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(authedReq(validBody()), res, CTX)
    assert.equal(rec.status, 202)
    assert.equal(spy.calls[0]!.bindingUserId, "42")
  })

  test("senderId in enqueue call comes from body.peer.meta.senderId (verified pass-through)", async () => {
    const { pool, spy } = makeFakePool({ mode: "enqueue_queued", outboxId: 1 })
    const handler = makeOutboundReceiverHandler(makeDeps({ pool }))
    const { res, rec } = makeRes()
    await handler(
      authedReq(validBody({ peer: { kind: "dm", meta: { senderId: "wx-different-sender" } } })),
      res,
      CTX,
    )
    assert.equal(rec.status, 202)
    assert.equal(spy.calls[0]!.senderId, "wx-different-sender")
  })
})

// ─── renderWechatBlocks pure function ──────────────────────────────────────

// Every case in this block feeds only text/tool_use/tool_result/thinking/goal/
// tool_output_tail blocks, which renderWechatBlocks always projects to text
// IlinkParts. This typed pass-through narrows the union so per-part `.text`
// assertions type-check — it is a pure type narrowing with identical runtime
// behaviour (it returns the exact object renderWechatBlocks produced).
function renderTextBlocks(
  ...args: Parameters<typeof renderWechatBlocks>
): { parts: IlinkTextPart[]; dropped: number } {
  return renderWechatBlocks(...args) as { parts: IlinkTextPart[]; dropped: number }
}

describe("renderWechatBlocks pure function", () => {
  test("text block → 1 text IlinkPart (under 4000)", () => {
    const r = renderTextBlocks([{ kind: "text", text: "hello world" }])
    assert.equal(r.parts.length, 1)
    assert.deepEqual(r.parts[0], { type: "text", text: "hello world" })
    assert.equal(r.dropped, 0)
  })

  test("text block with markdown is preserved for WeChat/iLink rendering", () => {
    const r = renderTextBlocks([{ kind: "text", text: "**bold** `code`" }])
    assert.equal(r.parts.length, 1)
    assert.equal(r.parts[0]!.text, "**bold** `code`")
  })

  test("raw UNKNOWN_MODEL API errors remain byte-exact", () => {
    const raw = `API Error: 400 {"error":{"code":"UNKNOWN_MODEL","message":"model 'claude-opus-4-7' not enabled"},"request_id":"req-secret"}`
    const r = renderTextBlocks([
      {
        kind: "text",
        text: raw,
      },
    ])
    assert.equal(r.parts.length, 1)
    assert.equal(r.parts[0]!.text, raw)
  })

  test("text block > 4000 chars splits into multiple parts", () => {
    const long = "a".repeat(8050)
    const r = renderTextBlocks([{ kind: "text", text: long }])
    assert.equal(r.parts.length, 3)
    assert.ok(r.parts.every((part) => part.text.length <= 4000))
    assert.equal(r.parts.map((part) => part.text).join(""), long)
  })

  test("consecutive text blocks are coalesced into one WeChat bubble", () => {
    const r = renderTextBlocks([
      { kind: "text", text: "你好" },
      { kind: "text", text: "!" },
      { kind: "text", text: "有什么" },
      { kind: "text", text: "我可以帮你的吗?" },
    ])
    assert.equal(r.parts.length, 1)
    assert.deepEqual(r.parts[0], { type: "text", text: "你好!有什么我可以帮你的吗?" })
  })

  test("coalesced long text still splits into WeChat pages", () => {
    const r = renderTextBlocks([
      { kind: "text", text: "a".repeat(2300) },
      { kind: "text", text: "b".repeat(2300) },
    ])
    assert.equal(r.parts.length, 2)
    assert.equal(r.parts.map((part) => part.text).join(""), "a".repeat(2300) + "b".repeat(2300))
  })

  test("tool_use block → complete JSON (single text part)", () => {
    const r = renderTextBlocks([{ kind: "tool_use", toolName: "Read" }])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /工具调用：Read/)
    assert.match(r.parts[0]!.text, /"kind": "tool_use"/)
  })

  test("Bash tool_use shows the concrete command", () => {
    const r = renderTextBlocks([
      { kind: "tool_use", toolName: "Bash", inputJson: { command: "ls -la /tmp" } },
    ])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /工具调用：Bash/)
    assert.match(r.parts[0]!.text, /"command": "ls -la \/tmp"/)
  })

  test("tool_use falls back to JSON inputPreview details", () => {
    const r = renderTextBlocks([
      {
        kind: "tool_use",
        toolName: "mcp__demo__custom_tool",
        inputPreview: JSON.stringify({ query: "微信工具详情" }),
      },
    ])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /custom_tool/)
    assert.match(r.parts[0]!.text, /微信工具详情/)
  })

  test("tool_use detail is not semantically capped", () => {
    const r = renderTextBlocks([
      { kind: "tool_use", toolName: "Bash", inputJson: { command: "a".repeat(500) } },
    ])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, new RegExp(`a{500}`))
  })

  test("tool_use announcement cannot be hidden by legacy preference", () => {
    const r = renderTextBlocks([
      { kind: "text", text: "查询中。" },
      { kind: "tool_use", toolName: "Bash", inputJson: { command: "pwd" } },
      { kind: "text", text: "完成。" },
    ], { showToolCalls: false })
    assert.equal(r.parts.length, 3)
    assert.equal(r.parts[0]!.text, "查询中。")
    assert.match(r.parts[1]!.text, /工具调用：Bash/)
    assert.equal(r.parts[2]!.text, "完成。")
    assert.equal(r.dropped, 0)
  })

  test("tool_result block → complete JSON retained", () => {
    const r = renderTextBlocks([{ kind: "tool_result", toolName: "Read", isError: false }])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /工具结果：Read/)
    assert.match(r.parts[0]!.text, /"isError": false/)
    assert.equal(r.dropped, 0)
  })

  test("thinking blocks → coalesced detailed process transcript", () => {
    const r = renderTextBlocks([
      { kind: "thinking", text: "reasoning" },
      { kind: "thinking", text: " with\nsteps" },
      { kind: "text", text: "答案" },
    ])
    assert.equal(r.parts.length, 2)
    assert.match(r.parts[0]!.text, /^💭 思考过程：\nreasoning with\nsteps/)
    assert.equal(r.parts[1]!.text, "答案")
    assert.equal(r.dropped, 0)
  })

  test("thinking transcript is not truncated at the old 800-char preview cap", () => {
    const r = renderTextBlocks([{ kind: "thinking", text: "a".repeat(900) }])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /^💭 思考过程：\n/)
    assert.ok(r.parts[0]!.text.length > 900)
    assert.ok(!r.parts[0]!.text.endsWith("…"))
  })

  test("very long thinking transcript is split by renderer instead of preview-truncated", () => {
    const r = renderTextBlocks([{ kind: "thinking", text: "a".repeat(4500) }])
    assert.ok(r.parts.length >= 2)
    assert.ok(r.parts.every((p) => p.type === "text" && p.text.includes("a")))
  })

  test("thinking process cannot be hidden by legacy preference", () => {
    const r = renderTextBlocks([
      { kind: "thinking", text: "reasoning..." },
      { kind: "text", text: "done" },
    ], { showToolCalls: false })
    assert.equal(r.parts.length, 2)
    assert.match(r.parts[0]!.text, /思考过程：\nreasoning/)
    assert.equal(r.parts[1]!.text, "done")
    assert.equal(r.dropped, 0)
  })

  test("goal block renders a top-level Codex goal update", () => {
    const r = renderTextBlocks([
      {
        kind: "goal",
        objective: "adapt goals",
        status: "active",
        tokenBudget: 100,
        tokensUsed: 42,
        timeUsedSeconds: 7,
      },
    ])
    assert.equal(r.parts.length, 1)
    const text = (r.parts[0] as { type: "text"; text: string }).text
    assert.match(text, /🎯 目标更新/)
    assert.match(text, /adapt goals/)
    assert.match(text, /状态：active/)
    assert.match(text, /Tokens：42\/100/)
    assert.equal(r.dropped, 0)
  })

  test("cleared goal block renders a clear notice and ignores tool-call preference", () => {
    const r = renderTextBlocks([{ kind: "goal", cleared: true }], { showToolCalls: false })
    assert.equal(r.parts.length, 1)
    assert.match((r.parts[0] as { type: "text"; text: string }).text, /已清除/)
    assert.equal(r.dropped, 0)
  })

  test("tool_output_tail block → complete JSON retained", () => {
    const r = renderTextBlocks([
      { kind: "tool_output_tail", toolUseBlockId: "blk-1", tail: "...", totalBytes: 100, truncatedHead: false },
    ])
    assert.equal(r.parts.length, 1)
    assert.match(r.parts[0]!.text, /工具实时输出：blk-1/)
    assert.match(r.parts[0]!.text, /"tail": "\.\.\."/)
    assert.equal(r.dropped, 0)
  })

  test("parentToolUseId set → every subagent block retained with marker", () => {
    const r = renderTextBlocks([
      { kind: "text", text: "from subagent", parentToolUseId: "agent-1" },
      { kind: "tool_use", toolName: "Bash", parentToolUseId: "agent-1" },
      { kind: "goal", objective: "child goal", parentToolUseId: "agent-1" },
    ])
    assert.equal(r.parts.length, 3)
    assert.ok(r.parts.every((part) => part.text.includes("子 Agent agent-1")))
    assert.equal(r.dropped, 0)
  })

  test("markdown syntax-only text is preserved instead of dropped", () => {
    const r = renderTextBlocks([{ kind: "text", text: "---\n```\n```\n" }])
    assert.equal(r.parts.length, 1)
    assert.equal(r.parts[0]!.text, "---\n```\n```\n")
    assert.equal(r.dropped, 0)
  })

  test("mixed blocks retain main and subagent content in exact event order", () => {
    const r = renderTextBlocks([
      { kind: "text", text: "I'll help" },
      { kind: "tool_use", toolName: "Grep" },
      { kind: "thinking", text: "internal" },
      { kind: "text", text: "from subagent", parentToolUseId: "agent-1" },
    ])
    assert.equal(r.parts.length, 4)
    assert.equal(r.parts[0]!.text, "I'll help")
    assert.match(r.parts[1]!.text, /工具调用：Grep/)
    assert.match(r.parts[2]!.text, /思考过程/)
    assert.match(r.parts[3]!.text, /子 Agent agent-1/)
    assert.equal(r.dropped, 0)
  })

  test("empty blocks array → empty result (caller decides empty_render)", () => {
    const r = renderTextBlocks([])
    assert.equal(r.parts.length, 0)
    assert.equal(r.dropped, 0)
  })
})
