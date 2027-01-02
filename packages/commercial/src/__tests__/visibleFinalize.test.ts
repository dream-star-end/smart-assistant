import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import {
  assertSettlementMatchesCanonical,
  classifyUnifiedTimelineIntegrityError,
  clipVisibleText,
  phaseAVisibleHeadText,
  pickTapeDisplayFallbackText,
  resetTapeDisplayDegradeLogForTests,
  sanitizeJsonBytesForPgJsonb,
  sanitizeValueForPgJsonb,
  settlementAuthorityHash,
  settlementPayloadEqual,
  visibleHeadFromSettlement,
  VISIBLE_HEAD_TEXT_MAX_BYTES,
} from "../db/visibleFinalize.js";
import { unifiedTimelineTapeFallbackMessages } from "../db/sessions/pgTimelineAuxReader.js";
import { handleLosslessTurnTapeRequest } from "../http/internalLosslessTurnTape.js";
import type { ServerResponse } from "node:http";

describe("clipVisibleText", () => {
  test("single UTF-8 buffer cut keeps character boundary", () => {
    const text = "é".repeat(VISIBLE_HEAD_TEXT_MAX_BYTES);
    const clipped = clipVisibleText(text);
    assert.equal(clipped.truncated, true);
    assert.ok(Buffer.byteLength(clipped.text, "utf8") <= VISIBLE_HEAD_TEXT_MAX_BYTES);
    assert.doesNotMatch(clipped.text, /\uFFFD/);
  });
});

describe("settlementAuthorityHash", () => {
  test("stable for the same envelope", () => {
    const a = settlementAuthorityHash({
      billingAnchorId: "srv-s-t1",
      requestId: "r1",
      engineBillings: [{ requestId: "r1", model: "x" }],
    });
    const b = settlementAuthorityHash({
      billingAnchorId: "srv-s-t1",
      requestId: "r1",
      engineBillings: [{ requestId: "r1", model: "x" }],
    });
    const c = settlementAuthorityHash({
      billingAnchorId: "srv-s-t1",
      requestId: "r2",
      engineBillings: [{ requestId: "r1", model: "x" }],
    });
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  test("ignores object key insertion order recursively", () => {
    const left = [{ requestId: "r1", usage: { output_tokens: 2, input_tokens: 1 }, status: "success" }];
    const right = [{ status: "success", usage: { input_tokens: 1, output_tokens: 2 }, requestId: "r1" }];
    assert.equal(settlementPayloadEqual(left, right), true);
    assert.equal(
      settlementAuthorityHash({ billingAnchorId: "a", requestId: "r1", engineBillings: left }),
      settlementAuthorityHash({ billingAnchorId: "a", requestId: "r1", engineBillings: right }),
    );
  });
});

describe("phaseAVisibleHeadText", () => {
  test("without settlement uses live-frame text, never invents tape-part body", () => {
    assert.equal(phaseAVisibleHeadText({
      hasSettlement: false,
      liveFrameText: "from frames",
      settlementText: "from envelope",
    }), "from frames");
    assert.equal(phaseAVisibleHeadText({ hasSettlement: false }), "");
  });
  test("with settlement uses envelope text only", () => {
    assert.equal(phaseAVisibleHeadText({
      hasSettlement: true,
      settlementText: "from envelope",
      liveFrameText: "from frames",
    }), "from envelope");
  });
  test("empty settlement text falls back to live frames", () => {
    assert.equal(phaseAVisibleHeadText({
      hasSettlement: true,
      settlementText: "",
      liveFrameText: "partial from frames",
    }), "partial from frames");
  });
});

describe("assertSettlementMatchesCanonical", () => {
  const billings = [{ requestId: "1".repeat(32), model: "x" }];
  const canonical = {
    canonicalAnchorId: "srv-s-main-t1",
    canonicalRequestId: "1".repeat(32),
    canonicalBillings: billings,
  };
  test("wrong billingAnchorId with matching billings is rejected", () => {
    const persisted = settlementAuthorityHash({
      billingAnchorId: "srv-s-main-t1-WRONG",
      requestId: "1".repeat(32),
      engineBillings: billings,
    });
    assert.throws(
      () => assertSettlementMatchesCanonical({
        ...canonical,
        envelope: {
          billingAnchorId: "srv-s-main-t1-WRONG",
          requestId: "1".repeat(32),
          engineBillings: billings,
        },
        persistedHash: persisted,
      }),
      /billingAnchorId mismatch/,
    );
  });
  test("legacy order-sensitive hash is upgraded only when structured authority matches", () => {
    const legacyBillings = [{ model: "x", requestId: "1".repeat(32) }];
    const legacyHash = createHash("sha256").update(JSON.stringify({
      billingAnchorId: canonical.canonicalAnchorId,
      requestId: canonical.canonicalRequestId,
      engineBillings: legacyBillings,
    })).digest("hex");
    const stableHash = settlementAuthorityHash({
      billingAnchorId: canonical.canonicalAnchorId,
      requestId: canonical.canonicalRequestId,
      engineBillings: billings,
    });
    assert.notEqual(legacyHash, stableHash);
    assert.equal(
      assertSettlementMatchesCanonical({
        ...canonical,
        persistedHash: legacyHash,
        persistedAuthority: {
          billingAnchorId: canonical.canonicalAnchorId,
          requestId: canonical.canonicalRequestId,
          engineBillings: legacyBillings,
        },
      }),
      stableHash,
    );
    assert.throws(
      () => assertSettlementMatchesCanonical({
        ...canonical,
        persistedHash: legacyHash,
        persistedAuthority: {
          billingAnchorId: canonical.canonicalAnchorId,
          requestId: "wrong",
          engineBillings: legacyBillings,
        },
      }),
      /settlement hash mismatch/,
    );
  });

  test("legacy continuation anchor upgrades only from an exact allowlisted authority", () => {
    const legacy = { billingAnchorId: "srv-s-tail-t1", requestId: null, engineBillings: [] };
    const legacyHash = settlementAuthorityHash(legacy);
    const continuationCanonical = {
      canonicalAnchorId: "srv-s-tail-t1-runtime-7",
      canonicalRequestId: null,
      canonicalBillings: [],
    };
    const expected = settlementAuthorityHash({
      billingAnchorId: continuationCanonical.canonicalAnchorId,
      requestId: null,
      engineBillings: [],
    });
    assert.equal(assertSettlementMatchesCanonical({
      ...continuationCanonical,
      persistedHash: legacyHash,
      persistedAuthority: legacy,
      acceptedPersistedAuthorities: [legacy],
    }), expected);
    assert.throws(() => assertSettlementMatchesCanonical({
      ...continuationCanonical,
      persistedHash: legacyHash,
      persistedAuthority: legacy,
      acceptedPersistedAuthorities: [{ ...legacy, billingAnchorId: "srv-other" }],
    }), /settlement hash mismatch/);
    assert.throws(() => assertSettlementMatchesCanonical({
      ...continuationCanonical,
      persistedHash: legacyHash,
      persistedAuthority: { ...legacy, requestId: "unexpected" },
      acceptedPersistedAuthorities: [legacy],
    }), /settlement hash mismatch/);
  });

  test("matching envelope and persisted hash equal to canonical is accepted", () => {
    const hash = settlementAuthorityHash({
      billingAnchorId: canonical.canonicalAnchorId,
      requestId: canonical.canonicalRequestId,
      engineBillings: billings,
    });
    assert.equal(
      assertSettlementMatchesCanonical({
        ...canonical,
        envelope: {
          billingAnchorId: canonical.canonicalAnchorId,
          requestId: canonical.canonicalRequestId,
          engineBillings: billings,
        },
        persistedHash: hash,
      }),
      hash,
    );
  });
});

describe("tape display degrade helpers", () => {
  test("classify maps hydrate-chain integrity errors", () => {
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline tape record missing: t\\00")),
      "record_missing",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline visible payload hash mismatch: t")),
      "visible_payload_hash_mismatch",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline record malformed: t")),
      "record_malformed",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline record JSON invalid: t: not object")),
      "record_json_invalid",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline hydrated group missing")),
      "hydrated_group_missing",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline finalized tape missing: t")),
      "finalized_tape_missing",
    );
    assert.equal(
      classifyUnifiedTimelineIntegrityError(new Error("[pgSessions] unified timeline tape hash mismatch: t")),
      "tape_hash_mismatch",
    );
  });

  test("fallback prefers visible_head, then anchor, then placeholder", () => {
    assert.deepEqual(
      pickTapeDisplayFallbackText({ visibleHead: { text: "full visible head" }, anchorText: "first sentence" }),
      { text: "full visible head", source: "visible_head" },
    );
    assert.deepEqual(
      pickTapeDisplayFallbackText({ visibleHead: { text: "" }, anchorText: "anchor body" }),
      { text: "anchor body", source: "anchor" },
    );
    assert.equal(pickTapeDisplayFallbackText({}).source, "placeholder");
    assert.deepEqual(
      pickTapeDisplayFallbackText({ reason: "records_unpublished" }),
      { text: "", source: "placeholder" },
    );
    assert.deepEqual(
      pickTapeDisplayFallbackText({
        visibleHead: { text: "partial before stop" },
        reason: "records_unpublished",
      }),
      { text: "partial before stop", source: "visible_head" },
    );
    assert.equal(
      pickTapeDisplayFallbackText({ reason: "records_unpublished" }).text.includes("过程记录"),
      false,
    );
    assert.match(
      pickTapeDisplayFallbackText({ reason: "records_failed" }).text,
      /物化异常/,
    );
  });

  test("sanitizeJsonBytesForPgJsonb strips NUL and unpaired surrogates", () => {
    resetTapeDisplayDegradeLogForTests();
    const sqliteDump = { tool: "Read", dump: "SQLite format 3\u0000page" };
    const raw = Buffer.from(JSON.stringify(sqliteDump), "utf8");
    const sanitized = sanitizeJsonBytesForPgJsonb(raw);
    assert.equal(sanitized.changed, true);
    assert.equal(sanitized.bytes.includes(0), false);
    const parsed = JSON.parse(sanitized.bytes.toString("utf8")) as { dump: string };
    assert.equal(parsed.dump.includes("\u0000"), false);
    assert.equal(parsed.dump.includes("\uFFFD"), true);
    const lone = sanitizeValueForPgJsonb("ok\uD800end");
    assert.equal(lone, "ok\uFFFDend");
  });
});

describe("visibleHead.finalSegmentText Phase-A passthrough", () => {
  const baseReq = {
    protocolVersion: 2 as const,
    action: "visible" as const,
    sessionId: "sess-phasea-1",
    agentId: "main",
    turnIndex: 20,
    status: "completed" as const,
    turnKey: "a".repeat(64),
    tapeId: "b".repeat(64),
    tapeSha256: "c".repeat(64),
    totalBytes: 1024,
    partCount: 1,
    createdAt: 1_783_944_200_000,
  };

  test("visibleHeadFromSettlement and unifiedTimelineTapeFallbackMessages propagate finalSegmentText without altering billing hash", () => {
    const baseSettlement = {
      billingAnchorId: "srv-sess-phasea-1-main-t20-s2",
      requestId: "req-1",
      engineBillings: [],
      text: "第一段思考结果\n\n最终答复段落",
      ts: 1_783_944_200_500,
    };
    const withFinal = {
      ...baseSettlement,
      finalSegmentText: "最终答复段落",
    };

    const headWithFinal = visibleHeadFromSettlement(
      { ...baseReq, settlement: withFinal },
      withFinal,
      "cm-20",
    );
    assert.equal(headWithFinal.text, "第一段思考结果\n\n最终答复段落");
    assert.equal(headWithFinal.finalSegmentText, "最终答复段落");

    // Billing authority hash must remain completely independent of finalSegmentText.
    const hashWithout = settlementAuthorityHash({
      billingAnchorId: baseSettlement.billingAnchorId,
      requestId: baseSettlement.requestId,
      engineBillings: baseSettlement.engineBillings,
    });
    const hashWith = settlementAuthorityHash({
      billingAnchorId: withFinal.billingAnchorId,
      requestId: withFinal.requestId,
      engineBillings: withFinal.engineBillings,
    });
    assert.equal(hashWith, hashWithout);

    const [fallbackWithFinal] = unifiedTimelineTapeFallbackMessages("sess-phasea-1", {
      tapeId: baseReq.tapeId,
      orderSeq: 42,
      reason: "records_unpublished",
      header: {
        tapeId: baseReq.tapeId,
        tapeSha256: baseReq.tapeSha256,
        billingAnchorId: baseSettlement.billingAnchorId,
        status: "completed",
        turnKey: baseReq.turnKey,
        clientMessageId: "cm-20",
        continuationOfTurnKey: null,
        materializationStatus: "pending",
        finalizedAt: null,
        visibleHead: headWithFinal,
      },
      anchor: { id: baseSettlement.billingAnchorId, role: "assistant", text: "", ts: baseSettlement.ts, _orderSeq: 42 },
    });
    assert.equal(fallbackWithFinal?.text, "第一段思考结果\n\n最终答复段落");
    assert.equal(fallbackWithFinal?._visibleHeadFinalSegmentText, "最终答复段落");
    assert.equal(fallbackWithFinal?._recordsPending, true);

    // Legacy settlement without finalSegmentText stays backward-compatible.
    const headLegacy = visibleHeadFromSettlement(
      { ...baseReq, settlement: baseSettlement },
      baseSettlement,
      "cm-20",
    );
    assert.equal("finalSegmentText" in headLegacy, false);

    const [fallbackLegacy] = unifiedTimelineTapeFallbackMessages("sess-phasea-1", {
      tapeId: baseReq.tapeId,
      orderSeq: 43,
      reason: "records_unpublished",
      header: {
        tapeId: baseReq.tapeId,
        tapeSha256: baseReq.tapeSha256,
        billingAnchorId: baseSettlement.billingAnchorId,
        status: "completed",
        turnKey: baseReq.turnKey,
        clientMessageId: "cm-20",
        continuationOfTurnKey: null,
        materializationStatus: "pending",
        finalizedAt: null,
        visibleHead: headLegacy,
      },
      anchor: { id: baseSettlement.billingAnchorId, role: "assistant", text: "", ts: baseSettlement.ts, _orderSeq: 43 },
    });
    assert.equal(fallbackLegacy?.text, "第一段思考结果\n\n最终答复段落");
    assert.equal("_visibleHeadFinalSegmentText" in (fallbackLegacy ?? {}), false);
  });

  test("LosslessTapeVisibleSchema & LosslessTapeFinalizeSchema accept optional finalSegmentText", async () => {
    const seenVisible: Array<Record<string, unknown>> = [];
    const seenFinalize: Array<Record<string, unknown>> = [];
    const run = async (raw: Record<string, unknown>) => {
      let status = 0;
      let body = "";
      const res = {
        headersSent: false,
        writeHead(code: number) { status = code; },
        end(chunk?: string) { body = chunk ?? ""; },
      } as unknown as ServerResponse;
      await handleLosslessTurnTapeRequest({
        raw,
        userId: "c:3",
        numericUserId: 3n,
        requestId: "req-test",
        res,
        storage: {
          commitVisibleLosslessTurnTape: async (_uid, req) => {
            seenVisible.push(req as unknown as Record<string, unknown>);
            return { applied: "finalized", recordCount: 0, engineBillings: [], newlyVisible: true };
          },
          stageLosslessTurnTapePart: async () => ({ applied: "stored" }),
          finalizeLosslessTurnTape: async (_uid, req) => {
            seenFinalize.push(req as unknown as Record<string, unknown>);
            return { applied: "finalized", recordCount: 0, engineBillings: [], settlementHandoff: true };
          },
        },
        userLog: { info() {}, warn() {}, error() {}, debug() {} } as any,
        metric() {},
      });
      return { status, body: JSON.parse(body) };
    };

    const withSeg = {
      ...baseReq,
      settlement: {
        billingAnchorId: "srv-sess-phasea-1-main-t20-s2",
        engineBillings: [],
        text: "段1\n\n段2",
        finalSegmentText: "段2",
        ts: 1_783_944_200_500,
      },
    };
    const r1 = await run(withSeg);
    assert.equal(r1.status, 200);
    assert.equal((seenVisible[0]?.settlement as any)?.finalSegmentText, "段2");

    const r2 = await run({ ...withSeg, action: "finalize" });
    assert.equal(r2.status, 200);
    assert.equal((seenFinalize[0]?.settlement as any)?.finalSegmentText, "段2");

    // Legacy envelope omitting finalSegmentText still passes strict schema.
    const r3 = await run({
      ...baseReq,
      settlement: {
        billingAnchorId: "srv-sess-phasea-1-main-t20-s2",
        engineBillings: [],
        text: "仅整段",
        ts: 1_783_944_200_500,
      },
    });
    assert.equal(r3.status, 200);
    assert.equal("finalSegmentText" in ((seenVisible[1]?.settlement as Record<string, unknown>) ?? {}), false);
  });
});

