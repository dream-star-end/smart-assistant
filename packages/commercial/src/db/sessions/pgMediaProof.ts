import { createLimitRegistry } from "@openclaude/kernel";
import { isAssistantPrimarySessionId, isCanonicalSessionId } from "@openclaude/protocol";
import type { Pool } from "pg";

export type MediaProofSource = {
  id: string;
  digest: string;
  locator: string;
  source: "upload" | "output" | "project";
  chat: string | null;
  projectName?: string;
  sessionId: string | null;
  messageId: string | null;
  name: string;
  path: string;
  mime: string;
  at: number;
  topic: string;
  pinned: boolean;
  versionKey: string;
  latest: boolean;
};

export type MediaProofRow = {
  origin_project: string | null;
  project_id: string | null;
  project_name: string | null;
  session_id: string | null;
  stamp: string;
  locator: string;
  overflow: boolean;
  messages: string | null;
  withdrawn: string[];
  asset_url: string | null;
  asset_name: string | null;
  asset_digest: string | null;
  asset_path: string | null;
  asset_source: "upload" | "output" | null;
  pinned: boolean | null;
  latest: boolean;
};

export type MediaProofRequest = {
  agentId: string; originId?: string; project?: string; manage?: boolean;
  cursor?: string; ids?: string[]; peers?: string[]; locators?: string[];
};
export type ReadMediaProof = (owner: string, request: MediaProofRequest) => Promise<{
  owner: string; projectId: string | null; sources: MediaProofSource[]; next: string | null;
} | null>;

// One snapshot even when the source session is moved or deleted concurrently.
// Narrow by scope before paging, then read only the bounded page of message
// bodies. TEXT (including pre-0176 rows) is never cast to jsonb. A locator is a
// performance hint only; neither it nor a cursor can grant access.
const READ_MEDIA = `WITH projects AS (
  SELECT id, name, board_project_id FROM chat_projects
   WHERE user_id = $1 AND deleted_at IS NULL AND archived_at IS NULL
), owned AS (
  SELECT c.id, c.project_id, c.last_at, p.board_project_id
    FROM client_sessions c LEFT JOIN projects p ON p.id = c.project_id
   WHERE c.user_id = $1 AND c.agent_id = $2 AND c.deleted_at IS NULL AND c.archived_at IS NULL
     AND (c.origin_channel IS NULL OR c.origin_channel = 'webchat')
     AND c.id NOT LIKE 'web-assistant-%' AND (c.project_id IS NULL OR p.id IS NOT NULL)
), origin AS (
  SELECT project_id FROM owned WHERE id = $3 AND COALESCE(board_project_id,'') = $4 AND NOT $5::boolean
  UNION ALL SELECT NULL::text WHERE $5
), peers AS (
  SELECT s.* FROM owned s CROSS JOIN origin o
   WHERE ($5 OR s.project_id IS NOT DISTINCT FROM o.project_id)
     AND ($6::text[] IS NULL OR s.id = ANY($6))
), refs AS (
  SELECT 'h:' || s.id AS locator, s.last_at AS stamp, s.id AS session_id, s.project_id,
         NULL::integer AS chunk, NULL::text AS asset_id
    FROM peers s
  UNION ALL
  SELECT 'c:' || c.first_seq || ':' || s.id, c.created_at, s.id, s.project_id, c.first_seq, NULL
    FROM peers s JOIN client_session_archive_chunks c ON c.user_id = $1 AND c.session_id = s.id
  UNION ALL
  SELECT 'a:' || a.id, a.created_at, a.session_id, a.project_id, NULL, a.id
    FROM project_assets a CROSS JOIN origin o LEFT JOIN projects p ON p.id = a.project_id
    LEFT JOIN peers s ON s.id = a.session_id AND s.project_id IS NOT DISTINCT FROM a.project_id
   WHERE a.user_id = $1 AND a.deleted_at IS NULL AND a.url IS NOT NULL
     AND (a.project_id IS NULL OR p.id IS NOT NULL)
     AND ($5 OR a.project_id IS NOT DISTINCT FROM o.project_id)
     AND ((a.session_id IS NULL AND a.source = 'upload' AND $2 = 'main') OR
          (s.id IS NOT NULL AND a.source = 'output'))
), page AS (
  SELECT * FROM refs
   WHERE ($7::text[] IS NULL OR locator = ANY($7))
     AND ($8::bigint IS NULL OR (stamp, locator) <= ($8, $9::text))
   ORDER BY stamp DESC, locator DESC LIMIT $10
), opened AS MATERIALIZED (
  SELECT r.*, CASE WHEN octet_length(COALESCE(c.messages,ch.messages)) <= $11 THEN
    CASE WHEN strpos(COALESCE(c.messages,ch.messages), '"_media"') > 0
          AND strpos(COALESCE(c.messages,ch.messages), '/api/media/') > 0
         THEN COALESCE(c.messages,ch.messages) END END AS body
    FROM page r
    LEFT JOIN client_sessions c ON r.asset_id IS NULL AND r.chunk IS NULL
      AND c.user_id = $1 AND c.id = r.session_id
    LEFT JOIN client_session_archive_chunks ch ON ch.session_id = r.session_id
      AND ch.user_id = $1 AND ch.first_seq = r.chunk
), bounded AS (
  SELECT *, SUM(COALESCE(octet_length(body), 0))
    OVER (ORDER BY stamp DESC, locator DESC) > $12 AS overflow FROM opened
)
SELECT o.project_id AS origin_project, b.project_id, p.name AS project_name, b.session_id,
       b.stamp::text, b.locator, b.overflow,
       CASE WHEN NOT b.overflow THEN b.body END AS messages,
       ARRAY(SELECT x.digest FROM project_assets x
         WHERE b.body IS NOT NULL AND x.user_id = $1 AND x.session_id = b.session_id
           AND x.source = 'upload' AND x.digest IS NOT NULL AND
               (x.deleted_at IS NOT NULL OR x.project_id IS DISTINCT FROM b.project_id)) AS withdrawn,
       a.url AS asset_url, a.name AS asset_name, a.digest AS asset_digest,
       a.container_path AS asset_path, a.source AS asset_source, a.pinned,
       NOT EXISTS (SELECT 1 FROM project_assets n JOIN owned active
          ON active.id = n.session_id AND active.project_id IS NOT DISTINCT FROM n.project_id
         WHERE a.source = 'output' AND n.user_id = $1 AND n.source = 'output' AND n.deleted_at IS NULL
           AND n.project_id IS NOT DISTINCT FROM a.project_id AND n.container_path = a.container_path
           AND (n.created_at, n.id) > (a.created_at, a.id)) AS latest
  FROM origin o LEFT JOIN bounded b ON TRUE
  LEFT JOIN projects p ON p.id = b.project_id
  LEFT JOIN project_assets a ON a.user_id = $1 AND a.id = b.asset_id
 ORDER BY b.stamp DESC, b.locator DESC`;

const proofLimits = createLimitRegistry();
proofLimits.register({
  id: "commercial.media_proof.page_rows", domain: "commercial.media_proof",
  tier: "L2_budget", unit: "rows", owner: "commercial", value: 64, onHit: "backpressure",
  rationale: "Limit the number of hot and cold archive bodies opened in one metadata read",
});
const PAGE_ROWS = proofLimits.resolve("commercial.media_proof.page_rows");
const PAGE_SOURCES = 128;

function cursor(raw: string) {
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 3) return;
    const [stamp, locator, offset] = value;
    if (typeof stamp === "string" && /^\d{1,18}$/.test(stamp) &&
        typeof locator === "string" && locator.length <= 320 && !locator.includes("\0") &&
        Number.isSafeInteger(offset) && offset >= 0) return { stamp, locator, offset };
  } catch {
    return;
  }
}

export function makeMediaProofReader(
  db: Pick<Pool, "query">,
  proofSources: (owner: string, agent: string, row: MediaProofRow) => Iterable<MediaProofSource>,
): ReadMediaProof {
  return async (owner, request) => {
    const { originId, agentId, project, ids, peers, locators, manage } = request;
    if (manage ? agentId !== "main" || originId !== undefined || project !== undefined
      : !originId || !isCanonicalSessionId(originId) || isAssistantPrimarySessionId(originId) ||
        typeof project !== "string") return null;
    const after = request.cursor ? cursor(request.cursor) : undefined;
    if (request.cursor && !after) return null;
    const { rows } = await db.query<MediaProofRow>(READ_MEDIA, [
      owner, agentId, originId ?? null, project ?? "", manage === true, peers ?? null, locators ?? null,
      after?.stamp ?? null, after?.locator ?? null, PAGE_ROWS + 1, 4 * 1024 * 1024, 8 * 1024 * 1024,
    ]);
    if (!rows.length) return null;
    const projectId = rows[0]!.origin_project;
    const sources: MediaProofSource[] = [];
    const wanted = ids && new Set(ids);
    const next = (row: MediaProofRow, offset: number) => ({
      owner, projectId, sources,
      next: Buffer.from(JSON.stringify([row.stamp, row.locator, offset])).toString("base64url"),
    });
    for (const [index, row] of rows.entries()) {
      if (!row.locator || (!manage && row.project_id !== projectId)) continue;
      if (row.overflow || index >= PAGE_ROWS) return next(row, 0);
      let position = 0;
      for (const source of proofSources(owner, agentId, row)) {
        if (wanted && !wanted.has(source.id)) continue;
        if (after?.locator === row.locator && position < after.offset) {
          position++;
          continue;
        }
        if (sources.length === PAGE_SOURCES) return next(row, position);
        sources.push(source);
        position++;
      }
    }
    return { owner, projectId, sources, next: null };
  };
}
