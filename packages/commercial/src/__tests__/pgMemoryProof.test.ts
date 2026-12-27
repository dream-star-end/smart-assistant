import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { sha256Hex } from "@openclaude/kernel";
import { makeSessionProofReader } from "../db/sessions/pgMemoryProof.js";

const owner = "c:43";
const request = { originId: "web-now", agentId: "main", project: "board", peers: ["web-peer"] };
const origin = { id: "web-now", project_id: "chat", created_at: "1", history_revision: "1", timeline_generation: "2", messages: null };
const live = { ...origin, id: "web-peer", messages: JSON.stringify([
  {role:"user", text:"Before"},
  {role:"assistant", content:"wrong"},
  {role:"user", content:"hidden", _hiddenRuntimeEvent:true},
  {role:"user", content:"after"},
]) };
function reader(rows: unknown[]) {
  return makeSessionProofReader({query: async (_sql: string, params: unknown[]) => {
    assert.deepEqual(params.slice(0, 5), [owner, "main", ["web-now","web-peer"], "web-now", "board"]);
    return { rows };
  }} as unknown as Pool);
}

test("peer hashes prove exact visible user turns and track authoritative changes", async () => {
  const result = await reader([origin, live])(owner, request);
  assert.deepEqual(result?.grants[0]?.userHashes, [sha256Hex("after"), sha256Hex("Before")]);
  assert.equal(JSON.stringify(result).includes("Before"), false);
  const updated = await reader([origin,{...live, history_revision:"2"}])(owner, request);
  assert.notEqual(result?.grants[0]?.revision, updated?.grants[0]?.revision);
});

test("a missing origin, project mismatch or malformed body does not create a grant", async () => {
  assert.equal(await reader([live])(owner, request), null);
  for (const row of [{...live, project_id:"different"}, {...live,messages:"{"}]) {
    assert.deepEqual((await reader([origin, row])(owner, request))?.grants, []);
  }
});
