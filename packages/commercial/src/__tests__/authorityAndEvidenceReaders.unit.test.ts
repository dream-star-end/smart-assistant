import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as signer from "../ws/authoritySigner.js";
import * as journal from "../billing/boxJournalEvidence.js";
import { assertWritableBoxHandoff, parseBoxStoredToolHandoff } from "../http/proxy/boxStoredToolHandoff.js";
import { parseBoxReplayMessagePointer } from "../http/proxy/boxReplayMessageFile.js";

test("public-only reader shares the signer API but cannot create, rotate, or silently repair files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "public-ring-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture.public");
  const reader = signer.AuthorityKeyringReader.open(file, () => {});
  assert.equal("rotate" in reader, false);
  assert.equal("sign" in reader, false);
  assert.equal(reader.keyring().size, 0);
  assert.deepEqual(readdirSync(dir), []);
  writeFileSync(file, "malformed");
  assert.throws(() => reader.keyring(), /not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), "malformed");
  writeFileSync(file, JSON.stringify({ v: 1, keys: [] }));
  assert.deepEqual(reader.keyIds(), []);
  assert.deepEqual(readdirSync(dir), ["fixture.public"]);
});

test("recovery and proxy validate the same handoff and pointer before file or database access", () => {
  assert.equal(parseBoxStoredToolHandoff, journal.parseBoxStoredToolHandoff);
  assert.equal(parseBoxReplayMessagePointer, journal.parseBoxReplayMessagePointer);
  assert.throws(() => assertWritableBoxHandoff({}), /BOX_TOOL_HANDOFF_EVIDENCE_INVALID/);
  const valid = {
    version: 1, uid: "1", requestId: "fixture", runNonce: "a".repeat(24), leaseEpoch: "b".repeat(32),
    roundNo: 128, bytes: 16 * 1024 * 1024, sha256: "c".repeat(64),
  };
  assert.equal(journal.parseBoxReplayMessagePointer(valid), valid);
  assert.equal(journal.parseBoxReplayMessagePointer({ ...valid, bytes: valid.bytes + 1 }), null);
  assert.equal(journal.parseBoxReplayMessagePointer({ ...valid, roundNo: 129 }), null);
});
