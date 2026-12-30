import { sha256Hex } from "@openclaude/kernel";
import { isAssistantPrimarySessionId, isCanonicalSessionId } from "@openclaude/protocol";
import {
  PROJECT_ASSET_CONTAINER_PREFIXES, PROJECT_ASSET_URL_RE, canEmbedMemoryText,
  classifyMemoryTurnPolicy, digestFromProjectAssetUrl, inferMediaMimeFromPath,
  parseProjectAssetContainerPath, parseProjectAssetName,
} from "@openclaude/storage";

import type { MediaProofRow, MediaProofSource } from "../db/sessions/pgMediaProof.js";

function label(raw: unknown) {
  const value = parseProjectAssetName(raw);
  return value && canEmbedMemoryText(value) ? value : undefined;
}

// The URL must name an immutable local CAS copy. Display names, client MIME,
// message text and mutable output paths never participate in opening a file.
function original(url: unknown, name: unknown) {
  if (typeof url !== "string" || !PROJECT_ASSET_URL_RE.test(url)) return;
  const digest = digestFromProjectAssetUrl(url);
  const mime = inferMediaMimeFromPath(url);
  if (!digest || !mime) return;
  const filename = url.slice("/api/media/".length);
  return {
    digest, mime, path: PROJECT_ASSET_CONTAINER_PREFIXES[0] + filename,
    name: label(name) ?? `附件.${filename.split(".").pop()}`,
  };
}

const key = (...parts: unknown[]) => sha256Hex(JSON.stringify(parts));

// Source identity survives moving a message from the hot tail to an archive
// chunk. A repeated attachment in a second message has its own revocation key.
export function* proofSources(owner: string, agent: string, row: MediaProofRow): Generator<MediaProofSource> {
  const { session_id: sessionId, project_id: chat, locator } = row;
  if (sessionId !== null && (!isCanonicalSessionId(sessionId) || isAssistantPrimarySessionId(sessionId))) return;
  const scope = key(owner, agent, chat);
  const projectName = label(row.project_name);
  const shared = { chat, sessionId, locator, ...(projectName ? { projectName } : {}) };
  if (row.asset_source) {
    const file = original(row.asset_url, row.asset_name);
    if (!file || (row.asset_digest !== null && file.digest !== row.asset_digest)) return;
    const output = row.asset_source === "output";
    const path = parseProjectAssetContainerPath(row.asset_path);
    if (output && (!sessionId || !path?.startsWith(PROJECT_ASSET_CONTAINER_PREFIXES[1]))) return;
    // A registered output is a work product, not evidence of user approval.
    // Group versions by origin path without exposing that mutable path.
    yield {
      ...shared, ...file, source: output ? "output" : "project",
      id: key(scope, locator, sessionId, file.digest), messageId: null,
      versionKey: key(scope, output ? path : locator),
      latest: row.latest, at: Number(row.stamp), topic: "", pinned: row.pinned === true,
    };
    return;
  }
  if (!sessionId || !row.messages?.includes('"_media"')) return;
  let messages: unknown;
  try {
    messages = JSON.parse(row.messages);
  } catch {
    // Legacy rows are TEXT. A malformed row should not discard healthy peers.
    return;
  }
  if (!Array.isArray(messages)) return;
  const withdrawn = new Set(row.withdrawn);
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user" || m._hiddenRuntimeEvent === true || m._source !== "server" ||
        typeof m.id !== "string" || !m.id || m.id.length > 256 ||
        !Number.isSafeInteger(m.ts) || m.ts < 0 || !Array.isArray(m._media)) continue;
    const text = typeof m.text === "string" ? m.text : "";
    if (text && (!classifyMemoryTurnPolicy(text, "webchat").allowed || !canEmbedMemoryText(text))) continue;
    const topic = text.replace(/\s+/gu, " ").trim().slice(0, 180);
    const seen = new Set<string>();
    for (const item of m._media) {
      if (!item || item.hidden === true) continue;
      const file = original(item.url, item.filename);
      if (!file || seen.has(file.digest) || withdrawn.has(file.digest)) continue;
      seen.add(file.digest);
      const id = key(scope, sessionId, m.id, file.digest);
      yield {
        ...shared, ...file, id, topic, at: m.ts, messageId: m.id,
        source: "upload", versionKey: id, latest: true, pinned: false,
      };
    }
  }
}
