import { sha256Hex } from "@openclaude/kernel";
import { isAssistantPrimarySessionId, isCanonicalSessionId } from "@openclaude/protocol";
import type { Pool } from "pg";

type SessionProofRequest = { originId: string; agentId: string; project: string; peers: string[] };
type Grant = { sessionId: string; revision: string; userHashes: string[] };
export type ReadSessionProof = (owner: string, request: SessionProofRequest) => Promise<{
  owner: string; projectId: string | null; originRevision: string; grants: Grant[];
} | null>;
type Row = {
  id: string; project_id: string | null; created_at: string; history_revision: string;
  timeline_generation: string; messages: string | null;
};

// The origin's live project defines the scope. One statement binds owner,
// membership and hot messages. Bound per-row and aggregate bytes before
// returning tails to Node. Do not cast TEXT to jsonb (see migration 0176).
const READ_PROOF = `WITH live AS (
  SELECT c.id, c.project_id, c.created_at, c.history_revision, c.timeline_generation,
         c.messages, octet_length(c.messages) AS bytes
    FROM client_sessions c
   WHERE c.user_id = $1 AND c.agent_id = $2 AND c.id = ANY($3::text[])
     AND c.deleted_at IS NULL AND c.archived_at IS NULL
     AND (c.origin_channel IS NULL OR c.origin_channel = 'webchat')
), origin AS (
  SELECT c.* FROM live c LEFT JOIN chat_projects p
    ON p.id = c.project_id AND p.user_id = $1 AND p.deleted_at IS NULL AND p.archived_at IS NULL
   WHERE c.id = $4 AND (c.project_id IS NULL OR p.id IS NOT NULL)
     AND COALESCE(p.board_project_id, '') = $5
), eligible AS (
  SELECT c.*, SUM(c.bytes) OVER (ORDER BY array_position($3::text[], c.id)) AS total_bytes
    FROM live c JOIN origin o ON c.project_id IS NOT DISTINCT FROM o.project_id
   WHERE c.id <> $4 AND c.bytes <= $6
)
SELECT id, project_id, created_at, history_revision, timeline_generation, NULL::text AS messages FROM origin
UNION ALL
SELECT id, project_id, created_at, history_revision, timeline_generation, messages
  FROM eligible WHERE total_bytes <= $7`;

function visibleHashes(raw: string): string[] {
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(rows)) return [];
  const hashes = new Set<string>();
  for (let i = rows.length - 1; i >= 0 && hashes.size < 12; i--) {
    const message = rows[i];
    if (message?.role !== "user" || message._hiddenRuntimeEvent === true || message._source === "system") continue;
    const text = message.text ?? message.content;
    if (typeof text === "string" && text.trim()) hashes.add(sha256Hex(text));
  }
  return [...hashes];
}

function revision(row: Row) {
  return sha256Hex(JSON.stringify([row.id, row.project_id, row.created_at, row.history_revision, row.timeline_generation]));
}

export function makeSessionProofReader(db: Pick<Pool, "query">): ReadSessionProof {
  return async (owner, {originId, agentId, project, peers}) => {
    if (!isCanonicalSessionId(originId) || isAssistantPrimarySessionId(originId)) return null;
    const ids = [originId, ...new Set(peers.filter(id => !isAssistantPrimarySessionId(id)))];
    const {rows} = await db.query<Row>(READ_PROOF, [owner, agentId, ids, originId, project, 512 * 1024, 4 * 1024 * 1024]);
    const origin = rows.find(row => row.id === originId);
    if (!origin) return null;
    const grants: Grant[] = [];
    for (const row of rows) {
      if (!row.messages || row.id === originId || row.project_id !== origin.project_id) continue;
      const userHashes = visibleHashes(row.messages);
      if (userHashes.length) grants.push({sessionId: row.id, revision: revision(row), userHashes});
    }
    return {owner, projectId: origin.project_id, originRevision: revision(origin), grants};
  };
}
