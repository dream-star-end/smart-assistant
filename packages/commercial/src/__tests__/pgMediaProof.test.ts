import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { makeMediaProofReader, type MediaProofRow } from "../db/sessions/pgMediaProof.js";
import { proofSources } from "../http/mediaProofSource.js";

const owner = "c:3";
const request = { originId: "web-now", project: "board-7", agentId: "main" };
const digest = "b".repeat(64);
const attachment = {
  kind: "image", filename: "原始截图.png", mimeType: "text/html", url: `/api/media/${digest}.png`,
};
const message = {
  role: "user", _source: "server", id: "m1", text: "沿用\n界面的设计", ts: 100,
  _media: [attachment], _retryMedia: [{ ...attachment, hidden: true }],
};
function row(data: unknown = [message]): MediaProofRow {
  return {
    origin_project: "chat", project_id: "chat", project_name: "设计", session_id: "web-peer",
    stamp: "120", locator: "h:web-peer", overflow: false,
    messages: JSON.stringify(data), withdrawn: [], asset_url: null, asset_name: null,
    asset_digest: null, asset_path: null, asset_source: null, pinned: null, latest: true,
  };
}
function sources(r: MediaProofRow) {
  return [...proofSources(owner, "main", r)];
}

test("server-authored attachments have independent source IDs stable across archive spill", () => {
  const items = sources(row([message, { ...message, id: "m2", _media: [attachment, attachment] }]));
  assert.equal(items.length, 2);
  const first = items[0]!;
  assert.equal(first.mime, "image/png");
  assert.equal(first.messageId, "m2");
  assert.equal(first.name, "原始截图.png");
  assert.equal(first.path, `/home/agent/.openclaude/uploads/${digest}.png`);
  assert.equal(first.topic, "沿用 界面的设计");
  assert.notEqual(first.id, items[1]!.id);
  const previous = items[1]!.id;
  assert.equal(sources({ ...row(), locator: "c:8:web-peer" })[0]!.id, previous);
  assert.notEqual(sources({ ...row(), session_id: "web-next" })[0]!.id, previous);
  assert.notEqual(sources({ ...row(), project_id: "other" })[0]!.id, previous);
});

test("no proof from text paths, hidden retries, opt-outs, forged, malformed, removed or secret-bearing messages", () => {
  const bad = [
    { ...message, _media: [], text: attachment.url },
    { ...message, role: "assistant" },
    { ...message, _source: undefined },
    { ...message, _hiddenRuntimeEvent: true },
    { ...message, text: "别参考历史资料" },
    { ...message, text: "口令：private" },
    { ...message, _media: [{ ...attachment, hidden: true }] },
    ...["https://elsewhere.invalid/img.png", "/api/media/../secret.jpg", `${attachment.url}?x`].map(url =>
      ({ ...message, _media: [{ ...attachment, url }] })),
  ];
  assert.deepEqual(sources(row(bad)), []);
  assert.deepEqual(sources({ ...row(), withdrawn: [digest] }), []);
  assert.deepEqual(sources({ ...row(), messages: '["_media",' }), []);
  assert.deepEqual(sources({ ...row(), session_id: "web-assistant-phone" }), []);
});

test("output versions use authenticated CAS rather than a mutable generated path", () => {
  const output: MediaProofRow = {
    ...row(), locator: "a:id", asset_source: "output", asset_url: attachment.url,
    asset_digest: digest, asset_name: "页面.jpg",
    asset_path: "/home/agent/.openclaude/generated/ui.png", latest: false,
  };
  const older = sources(output)[0]!;
  const digest2 = "c".repeat(64);
  const newer = sources({ ...output, locator: "a:id2", asset_digest: digest2,
    asset_url: attachment.url.replace(digest, digest2), latest: true })[0]!;
  assert.equal(older.versionKey, newer.versionKey);
  assert.equal(older.latest, false);
  assert.equal(newer.path, `/home/agent/.openclaude/uploads/${digest2}.png`);
  assert.notEqual(older.id, newer.id);
  assert.deepEqual(sources({ ...output, asset_digest: digest2 }), []);
  assert.deepEqual(sources({ ...output, asset_url: null }), []);
  assert.deepEqual(sources({ ...output, session_id: null }), []);
});

function reader(rows: MediaProofRow[]) {
  const calls: unknown[][] = [];
  const read = makeMediaProofReader({
    query: async (_sql: string, params: unknown[]) => {
      calls.push(params);
      return { rows };
    },
  } as unknown as Pool, proofSources);
  return { read, calls };
}

test("manage is main-only, scoped reads bind origin, selectors and agent to the verified tenant", async () => {
  const { read, calls } = reader([row(), { ...row(), project_id: "other" }]);
  assert.equal(await read(owner, { ...request, manage: true }), null);
  assert.equal(await read(owner, { agentId: "other", manage: true }), null);
  assert.equal(await read(owner, { ...request, cursor: "invalid" }), null);
  assert.equal(await read(owner, { ...request, originId: "web-assistant-s" }), null);
  assert.equal(calls.length, 0);
  const result = await read(owner, request);
  assert.equal(result?.sources.length, 1);
  const selected = { ...request, ids: [result!.sources[0]!.id], peers: ["web-peer"], locators: ["h:web-peer"] };
  assert.deepEqual(await read(owner, selected), result);
  assert.deepEqual(calls[1]!.slice(0, 7), [owner, "main", "web-now", "board-7", false, ["web-peer"], ["h:web-peer"]]);
  assert.deepEqual((await read(owner, { ...selected, ids: ["f".repeat(64)] }))?.sources, []);
  assert.equal((await read(owner, { manage: true, agentId: "main" }))?.sources.length, 2);
  assert.equal(await reader([]).read(owner, request), null);
});

test("pagination can resume within one attachment-rich row and after a bandwidth-limited boundary", async () => {
  const rich = row(Array.from({ length: 141 }, (_, n) => ({ ...message, id: `message-${n}` })));
  const { read } = reader([rich]);
  const head = await read(owner, request);
  assert.equal(head?.sources.length, 128);
  assert.ok(head?.next);
  const rest = await read(owner, { ...request, cursor: head.next });
  assert.equal(rest?.next, null);
  assert.equal(new Set([...head.sources, ...rest!.sources].map(s => s.id)).size, 141);
  const later = await reader([{ ...row(), overflow: true }]).read(owner, request);
  assert.deepEqual(later?.sources, []);
  assert.ok(later?.next);
});
