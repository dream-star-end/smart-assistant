import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthorityKeyringReader, PublicKeyringSource } from "../crypto/authorityKeyring.js";
import { loadOrCreateBridgeSecret, readHostStateUpdate } from "../bridgeSecret.js";
import * as signer from "../ws/authoritySigner.js";
import * as journal from "../billing/boxJournalEvidence.js";
import { assertWritableBoxHandoff, parseBoxStoredToolHandoff } from "../http/proxy/boxStoredToolHandoff.js";
import { parseBoxReplayMessagePointer } from "../http/proxy/boxReplayMessageFile.js";

test("public-only reader shares the signer API but cannot create, rotate, or silently repair files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "public-ring-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture.public");
  assert.equal(AuthorityKeyringReader, signer.AuthorityKeyringReader);
  assert.equal("write" in PublicKeyringSource.prototype, false);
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

test("host state separates missing files, validated cache hits and broken reads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "host-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "fixture");
  const quiet = () => {};
  assert.deepEqual(readHostStateUpdate(path, null), { kind: "missing" });
  const first = loadOrCreateBridgeSecret(path, quiet);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(loadOrCreateBridgeSecret(path, quiet), first);
  const initial = readHostStateUpdate(path, null);
  assert.equal(initial.kind, "changed");
  assert.deepEqual(readHostStateUpdate(path, initial.stamp), { kind: "unchanged" });
  writeFileSync(path, "broken");
  assert.equal(readHostStateUpdate(path, initial.stamp).kind, "changed");
  const replacement = loadOrCreateBridgeSecret(path, quiet);
  assert.match(replacement, /^[a-f0-9]{64}$/);
  assert.notEqual(first, replacement);
  assert.throws(() => readHostStateUpdate(dir, null), { code: "EISDIR" });
});
