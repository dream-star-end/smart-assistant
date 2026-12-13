import { watch } from "node:fs";
import type { ServerResponse } from "node:http";
import type { Database } from "better-sqlite3";
import type { Pool } from "pg";
import { getPool } from "../db/index.js";
import { forgetBusyRelease, rememberBusyRelease } from "../db/sessions/releaseIdleHints.js";
import type { CronOriginInjectInput, CronOriginInjectResult } from "../ws/userChatBridge.js";
import { authenticateActiveCommercialUser } from "./activeUserAuth.js";
import type { RouteHandler } from "./routes/shared.js";
import { HttpError, sendJson } from "./util.js";

type Identity = { uid: string; sessionId: string; agentId: string };
const ledgerRoot = "/var/lib/openclaude-v5-selfhost";
const key = (i: Identity) => `agent:${i.agentId}:webchat:dm:${i.sessionId}`;

export async function releaseProject(pool: Pick<Pool, "query">, i: Identity) {
  const account = await pool.query<{ project: string }>(
    `SELECT coalesce(cs.project_id,'') AS project FROM client_sessions cs
       JOIN users u ON u.id=$1::bigint AND u.status='active' AND u.role='admin'
      WHERE cs.user_id='c:'||$1::text AND cs.id=$2 AND cs.agent_id=$3 AND cs.deleted_at IS NULL
        AND (cs.project_id IS NULL OR EXISTS (SELECT 1 FROM chat_projects p
          WHERE p.user_id=cs.user_id AND p.id=cs.project_id AND p.deleted_at IS NULL))`,
    [i.uid, i.sessionId, i.agentId]);
  return account.rows[0]?.project ?? null;
}

async function snapshot<T>(read: (db: Database) => T): Promise<T> {
  const { default: Sqlite } = await import("better-sqlite3");
  const db = new Sqlite(ledgerRoot + "/lease.db",
    { readonly: true, fileMustExist: true, timeout: 30 });
  try { return read(db); } finally { db.close(); }
}

export function releasePage(db: Database, i: Identity, project: string, after: number) {
  // A fresh mount gets the newest page. Reconnects drain forward without gaps.
  const rows = db.prepare(`SELECT n.revision,n.lease_id AS id,n.phase,n.recorded,n.incident,
       s.on_success AS policy, coalesce(l.ticket_ref,p.ticket_ref) AS ticket,
       n.sha,
       p.want_pr AS pr
     FROM release_subscription_v1 s JOIN release_notice_v1 n ON n.lease_id=s.lease_id
     LEFT JOIN lease l ON l.id=s.lease_id LEFT JOIN pr_lease p ON p.id=s.lease_id
     WHERE s.uid=? AND s.session_key=? AND s.project=? AND n.revision>?
     ORDER BY n.revision ${after ? "ASC" : "DESC"} LIMIT 50`)
    .all(i.uid, key(i), project, after);
  return after ? rows : rows.reverse();
}

// One bounded foreground wait. A WAL change is just a hint; it never carries
// data/authority. Re-read even on timeout (checkpoint, coalesced or lost event).
// Do not hold SQLite/PG handles across the wait, or keep cutover drains open.
export function waitForReleaseWrite(res: ServerResponse, directory = ledgerRoot): Promise<void> {
  if (res.destroyed) return Promise.resolve();
  return new Promise(resolve => {
    let watcher: ReturnType<typeof watch> | undefined;
    const timer = setTimeout(finish, 3000);
    function finish() {
      clearTimeout(timer);
      res.off("close", finish);
      watcher?.close();
      resolve();
    }
    res.once("close", finish);
    try {
      watcher = watch(directory, { persistent: false }, (_event, name) => {
        if (name === "lease.db-wal" || name === "lease.db") finish();
      });
      watcher.on("error", () => watcher?.close());
    } catch { /* bounded timeout still supplies catch-up */ }
  });
}

export const handleReleaseNotices: RouteHandler = async (req, res, _ctx, deps) => {
  if (!deps.isSelfhostV5) throw new HttpError(404, "NOT_FOUND", "not available");
  const user = await authenticateActiveCommercialUser(req, deps.jwtSecret,
    { pool: deps.v3Supervisor?.pool, verifyActiveAccount: deps.verifyActiveAccount });
  const q = new URL(req.url ?? "/", "http://localhost").searchParams;
  const i = { uid: user.id, sessionId: q.get("session") ?? "", agentId: q.get("agent") ?? "" };
  const after = Number(q.get("after") ?? 0);
  if (!/^[\w-]{1,128}$/.test(i.sessionId) || !/^[\w-]{1,64}$/.test(i.agentId)
      || !Number.isSafeInteger(after) || after < 0) throw new HttpError(400, "INVALID_REQUEST", "bad scope");
  const project = await releaseProject(getPool(), i);
  if (project === null || project !== q.get("project")) throw new HttpError(403, "FORBIDDEN", "invalid scope");
  const load = () => snapshot(db => releasePage(db, i, project, after));
  let notices = await load();
  if (!notices.length && q.get("wait") === "1") {
    await waitForReleaseWrite(res);
    if (res.destroyed) return;
    if (await releaseProject(getPool(), i) !== project) throw new HttpError(403, "FORBIDDEN", "scope changed");
    notices = await load();
  }
  sendJson(res, 200, { notices });
};

export function validReleaseAction(db: Database, i: Identity, project: string, input: CronOriginInjectInput) {
  return Boolean(db.prepare(`SELECT 1 FROM outbox o
    JOIN release_subscription_v1 s ON s.lease_id=o.lease_id
    LEFT JOIN lease l ON l.id=o.lease_id LEFT JOIN pr_lease p ON p.id=o.lease_id
    WHERE o.transport_id=? AND o.status='pending' AND o.target_kind='session'
      AND o.target=s.session_key AND s.uid=? AND s.session_key=? AND s.project=?
      AND trim(o.body)=? AND o.deadline>strftime('%Y-%m-%dT%H:%M:%SZ','now')
      AND ((o.kind='alert' AND l.status='registered' AND o.id LIKE 'lease:%:ci-failed:%')
        OR (o.kind='satisfied' AND s.on_success='verify' AND l.status='satisfied')
        OR (o.kind='failed' AND l.status='failed')
        OR (o.kind='alert' AND p.status='waiting' AND p.last_error LIKE 'ci-failed:%'
          AND o.id='lease:'||p.id||':pr-ci-failed:'||json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')))`)
    .get(input.clientMessageId, i.uid, key(i), project, input.text));
}

type Inject = (input: CronOriginInjectInput) => Promise<CronOriginInjectResult>;
export function makeReleaseDelivery(
  leader: () => boolean, inject: Inject,
  projectFor = (i: Identity) => releaseProject(getPool(), i),
  read = snapshot,
) {
  async function dispatch(input: CronOriginInjectInput): Promise<CronOriginInjectResult | { kind: "superseded" }> {
    const i = { uid: String(input.uid), sessionId: input.sessionId, agentId: input.agentId };
    const project = await projectFor(i);
    if (project === null) return { kind: "gone" };
    const status = await read(db => {
      const subscription = db.prepare(`SELECT s.project FROM release_subscription_v1 s JOIN outbox o
        ON o.lease_id=s.lease_id WHERE o.transport_id=? AND s.uid=? AND s.session_key=?`)
        .get(input.clientMessageId, i.uid, key(i)) as { project: string } | undefined;
      if (!subscription || project !== subscription.project) return "gone";
      return validReleaseAction(db, i, project, input) ? "current" : "superseded";
    });
    if (status !== "current") return { kind: status };
    if (!leader()) return { kind: "no_transport" };
    const result = await inject(input);
    if (result.kind === "in_flight") {
      rememberBusyRelease(input.clientMessageId, `c:${i.uid}:${i.sessionId}`, async () => { await dispatch(input); });
    } else {
      forgetBusyRelease(input.clientMessageId);
    }
    return result;
  }
  return { projectFor, dispatch };
}
