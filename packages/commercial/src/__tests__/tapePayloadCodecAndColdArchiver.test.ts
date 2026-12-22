import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import type { Pool } from "pg";
import { LocalCasArtifactBlobStore } from "../agent-sandbox/artifactBlobStore.js";
import {
  archiveColdTurnTapes,
  resolveTapeColdArchiveEnabled,
  startTapeColdArchiver,
} from "../db/sessions/tapeColdArchiver.js";
import {
  DEFAULT_TAPE_COMPRESS_MIN_BYTES,
  createLocalCasTapeColdBlobStore,
  decodeColdCasEnvelope,
  decodeTapePayload,
  decodeTapePayloadAsync,
  decodeTapeRecordFieldsAsync,
  encodeColdCasEnvelope,
  encodeTapePayload,
  isTapeCompressWriteEnabled,
  readLocalCasObjectBySha256,
  registerDefaultTapeColdBlobStore,
  type TapeColdBlobStore,
} from "../db/tapePayloadCodec.js";

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("tapePayloadCodec (OCV5-1145 1.2 Phase A)", () => {
  test("leaves small payloads (<2KB) raw and compresses >=2KB JSON payloads with >=70% reduction", () => {
    const small = Buffer.from(JSON.stringify({ id: "m1", role: "assistant", text: "hello" }), "utf8");
    assert.ok(small.length < DEFAULT_TAPE_COMPRESS_MIN_BYTES);
    const encSmall = encodeTapePayload(small, { compress: true });
    assert.equal(encSmall.encoding, "raw");
    assert.ok(encSmall.bytes.equals(small));

    const large = Buffer.from(
      JSON.stringify({
        id: "m2",
        role: "tool",
        output: "const value = { alpha: 1, beta: 2, gamma: 'repeating-json-content' };\n".repeat(200),
      }),
      "utf8",
    );
    assert.ok(large.length >= 4096);
    const encLarge = encodeTapePayload(large, { compress: true });
    assert.equal(encLarge.encoding, "gzip");
    assert.ok(encLarge.bytes.length < large.length * 0.25, "expected >75% compression ratio");
    assert.ok(decodeTapePayload(encLarge.bytes, "gzip").equals(large));
    assert.ok(decodeTapePayload(small, "raw").equals(small));
    assert.ok(decodeTapePayload(small, null).equals(small));
  });

  test("respects COMMERCIAL_TAPE_COMPRESS_WRITE kill switch", () => {
    assert.equal(isTapeCompressWriteEnabled(undefined), true);
    assert.equal(isTapeCompressWriteEnabled("1"), true);
    assert.equal(isTapeCompressWriteEnabled("0"), false);
    assert.equal(isTapeCompressWriteEnabled("false"), false);

    const large = Buffer.from("a".repeat(5000), "utf8");
    const rawEnc = encodeTapePayload(large, { compress: false });
    assert.equal(rawEnc.encoding, "raw");
    assert.ok(rawEnc.bytes.equals(large));
  });

  test("cold CAS envelope round-trips, deduplicates identical visible_payload, and verifies SHA-256", () => {
    const payload = Buffer.from(JSON.stringify({ id: "m1", role: "assistant", text: "x".repeat(4000) }), "utf8");
    const payloadSha = sha256(payload);
    const sameEnv = encodeColdCasEnvelope({
      payload,
      payloadSha256: payloadSha,
      visiblePayload: payload,
      visibleContentSha256: payloadSha,
    });
    const decodedSame = decodeColdCasEnvelope(sameEnv);
    assert.ok(decodedSame.payload.equals(payload));
    assert.ok(decodedSame.visiblePayload?.equals(payload));

    const diffVisible = Buffer.from(JSON.stringify({ id: "m1", role: "assistant", text: "sanitized" }), "utf8");
    const diffEnv = encodeColdCasEnvelope({
      payload,
      payloadSha256: payloadSha,
      visiblePayload: diffVisible,
      visibleContentSha256: sha256(diffVisible),
    });
    const decodedDiff = decodeColdCasEnvelope(diffEnv);
    assert.ok(decodedDiff.payload.equals(payload));
    assert.ok(decodedDiff.visiblePayload?.equals(diffVisible));
  });
});

describe("tapeColdArchiver (OCV5-1145 1.2 Phase B)", () => {
  test("offloads >30d finalized records into LocalCasArtifactBlobStore, verifies SHA-256, clears bytea, and reads back transparently", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ocv5-1145-cas-"));
    try {
      const localCas = new LocalCasArtifactBlobStore({ rootDir: tmpDir });
      const store: TapeColdBlobStore = {
        storePhysicalObject: (bytes) => localCas.storePhysicalObject(bytes),
        readPhysicalObject: async (hex) => readLocalCasObjectBySha256(tmpDir, hex),
      };
      registerDefaultTapeColdBlobStore(store);

      const rawPayload = Buffer.from(
        JSON.stringify({ id: "m-cold", role: "assistant", text: "cold history ".repeat(300) }),
        "utf8",
      );
      const rawVisible = Buffer.from(
        JSON.stringify({ id: "m-cold", role: "assistant", text: "cold visible ".repeat(300) }),
        "utf8",
      );
      const encodedPayload = encodeTapePayload(rawPayload, { compress: true });
      const encodedVisible = encodeTapePayload(rawVisible, { compress: true });

      const updates: Array<{ sql: string; params: unknown[] }> = [];
      const handleQuery = async (sql: string, params: unknown[] = []) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
        if (sql.includes("FROM client_session_turn_tapes t")) {
          return {
            rows: [{ session_id: "sess-cold", user_id: "c:1", tape_id: "tape-cold-1" }],
            rowCount: 1,
          };
        }
        if (sql.includes("SELECT ordinal, content_sha256, payload")) {
          return {
            rows: [{
              ordinal: 0,
              content_sha256: sha256(rawPayload),
              payload: encodedPayload.bytes,
              payload_encoding: encodedPayload.encoding,
              visible_payload: encodedVisible.bytes,
              visible_payload_encoding: encodedVisible.encoding,
              visible_content_sha256: sha256(rawVisible),
            }],
            rowCount: 1,
          };
        }
        if (sql.includes("FOR UPDATE")) {
          return { rows: [{ finalized_at: "1700000000000" }], rowCount: 1 };
        }
        if (sql.includes("UPDATE client_session_turn_tape_records")) {
          updates.push({ sql, params });
          const ordinals = Array.isArray(params[3]) ? (params[3] as number[]) : [Number(params[3])];
          return { rows: ordinals.map((ordinal) => ({ ordinal })), rowCount: ordinals.length };
        }
        throw new Error(`unexpected sql: ${sql}`);
      };
      const pool = {
        query: handleQuery,
        async connect() {
          return { query: handleQuery, release() {} };
        },
      } as unknown as Pool;

      const res = await archiveColdTurnTapes(pool, {
        store,
        olderThanDays: 30,
        batchTapes: 10,
        nowMs: Date.UTC(2026, 11, 8, 0, 0, 0),
      });
      assert.equal(res.archivedTapes, 1);
      assert.equal(res.archivedRecords, 1);
      assert.equal(res.skippedRecords, 0);
      assert.equal(res.reclaimedPayloadBytes, encodedPayload.bytes.length + encodedVisible.bytes.length);

      assert.equal(updates.length, 1);
      const coldBlobRefs = updates[0]!.params[4] as string[];
      const rawPayloadBytesArr = updates[0]!.params[5] as number[];
      const rawVisibleBytesArr = updates[0]!.params[6] as Array<number | null>;
      const coldBlobRef = String(coldBlobRefs[0]);
      assert.match(coldBlobRef, /^cas:\/\/sha256\/[0-9a-f]{64}$/);
      assert.equal(rawPayloadBytesArr[0], rawPayload.length);
      assert.equal(rawVisibleBytesArr[0], rawVisible.length);
      assert.match(updates[0]!.sql, /payload_encoding = 'cold_cas'/);
      assert.match(updates[0]!.sql, /visible_payload = NULL/);

      // Transparent read-back through codec
      const readPayload = await decodeTapePayloadAsync(Buffer.alloc(0), "cold_cas", {
        coldBlobRef,
        field: "payload",
      });
      assert.ok(readPayload.equals(rawPayload));

      const both = await decodeTapeRecordFieldsAsync({
        payload: Buffer.alloc(0),
        payload_encoding: "cold_cas",
        visible_payload: null,
        visible_payload_encoding: "cold_cas",
        cold_blob_ref: coldBlobRef,
      });
      assert.ok(both.payload.equals(rawPayload));
      assert.ok(both.visiblePayload?.equals(rawVisible));
    } finally {
      registerDefaultTapeColdBlobStore(null);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("skips corrupted source records without overwriting PG row and respects COMMERCIAL_TAPE_COLD_ARCHIVE_ENABLED", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ocv5-1145-corrupt-"));
    try {
      const store = createLocalCasTapeColdBlobStore(tmpDir);
      const errs: unknown[] = [];
      let updateCalls = 0;
      const handleQuery = async (sql: string) => {
        if (sql.includes("FROM client_session_turn_tapes t")) {
          return { rows: [{ session_id: "s1", user_id: "c:1", tape_id: "t1" }], rowCount: 1 };
        }
        if (sql.includes("SELECT ordinal, content_sha256, payload")) {
          return {
            rows: [{
              ordinal: 0,
              content_sha256: "0".repeat(64), // wrong sha256!
              payload: Buffer.from('{"corrupted":true}', "utf8"),
              payload_encoding: "raw",
              visible_payload: null,
              visible_payload_encoding: "raw",
              visible_content_sha256: null,
            }],
            rowCount: 1,
          };
        }
        if (sql.includes("UPDATE client_session_turn_tape_records")) {
          updateCalls += 1;
        }
        return { rows: [], rowCount: 0 };
      };
      const pool = {
        query: handleQuery,
        async connect() {
          return { query: handleQuery, release() {} };
        },
      } as unknown as Pool;

      const out = await archiveColdTurnTapes(pool, { store, onError: (e) => errs.push(e) });
      assert.equal(out.archivedTapes, 0);
      assert.equal(out.archivedRecords, 0);
      assert.equal(out.skippedRecords, 1);
      assert.equal(updateCalls, 0);
      assert.equal(errs.length, 1);

      assert.equal(resolveTapeColdArchiveEnabled(undefined), false);
      assert.equal(resolveTapeColdArchiveEnabled("0"), false);
      assert.equal(resolveTapeColdArchiveEnabled("1"), true);
      assert.equal(resolveTapeColdArchiveEnabled("true"), true);

      let called = 0;
      const disabledHandle = startTapeColdArchiver({
        pool,
        store,
        enabled: false,
        archiveFn: async () => {
          called += 1;
          return { archivedTapes: 1, archivedRecords: 1, reclaimedPayloadBytes: 100, skippedRecords: 0 };
        },
      });
      const disabledRes = await disabledHandle.runNow();
      assert.equal(called, 0);
      assert.equal(disabledRes.archivedTapes, 0);
      disabledHandle.stop();
      const stopped = startTapeColdArchiver({
        pool, store, enabled: true,
        archiveFn: async () => { called++; throw new Error("stopped scheduler ran"); },
      });
      stopped.stop();
      await stopped.runNow();
      assert.equal(called, 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

test("wrong storage URI on record two preserves the whole hot tape without blocking subsequent tapes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "cold-receipt-"));
  try {
    const store = createLocalCasTapeColdBlobStore(root);
    const write = store.storePhysicalObject.bind(store);
    let writes = 0;
    store.storePhysicalObject = async (bytes) => {
      const receipt = await write(bytes);
      return ++writes === 2 ? { ...receipt, storageUri: "cas://sha256/" + "0".repeat(64) } : receipt;
    };
    const rows = [0, 1].map((ordinal) => {
      const payload = Buffer.from(JSON.stringify({ ordinal }));
      return { ordinal, payload, content_sha256: sha256(payload), payload_encoding: "raw",
        visible_payload: null, visible_payload_encoding: "raw", visible_content_sha256: null };
    });
    let selected = 0;
    const pool = {
      async query(sql: string) {
        if (sql.includes("SELECT t.session_id")) return { rows: ["t1", "t2"].map(tape_id => ({
          tape_id, session_id: "test", user_id: "c:1",
        })) };
        assert.match(sql, /SELECT ordinal/);
        selected++;
        return { rows };
      },
      connect() { throw new Error("must not enter the mutating transaction"); },
    } as unknown as Pool;
    const errors: unknown[] = [];
    const out = await archiveColdTurnTapes(pool, { store, maxConsecutiveFailures: 1, onError: (e) => errors.push(e) });
    assert.equal(out.skippedRecords, 2);
    assert.equal(out.archivedRecords, 0);
    assert.equal(selected, 1);
    assert.match(String(errors[0]), /invalid CAS receipt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
