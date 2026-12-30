import { createLimitRegistry } from "@openclaude/kernel";
import { watch } from "node:fs";
import type { ServerResponse } from "node:http";
import type { Database } from "better-sqlite3";
import type { BeforeRuntimeVerify, VerifySurface } from "../agent-sandbox/v3supervisor/types.js";
import { getPool } from "../db/index.js";
import { readReleaseClaims, type ReleaseClaim } from "../db/sessions/releaseVerifyLoad.js";
import { lookupReleaseProject } from "../db/pgSessionsBackend.js";
import { forgetBusyRelease, rememberBusyRelease } from "../db/sessions/releaseIdleHints.js";
import type { CronOriginInjectInput, CronOriginInjectResult } from "../ws/userChatBridge.js";
import { authenticateActiveCommercialUser } from "./activeUserAuth.js";
import type { RouteHandler } from "./routes/shared.js";
import { HttpError, sendJson } from "./util.js";

type Identity = { uid: string; sessionId: string; agentId: string };
const ledgerRoot = "/var/lib/openclaude-v5-selfhost";
const key = (i: Identity) => `agent:${i.agentId}:webchat:dm:${i.sessionId}`;

const releaseProject = (i: Identity) => lookupReleaseProject(getPool(), i);

async function snapshot<T>(read: (db: Database) => T, directory = ledgerRoot, timeout = 30): Promise<T> {
  const { default: Sqlite } = await import("better-sqlite3");
  const db = new Sqlite(directory + "/lease.db",
    { readonly: true, fileMustExist: true, timeout });
  try { return read(db); } finally { db.close(); }
}

export function releasePage(db: Database, i: Identity, project: string, after: number) {
  // A fresh mount gets the newest page. Reconnects drain forward without gaps.
  const rows = db.prepare(`SELECT n.revision,n.lease_id AS id,
       CASE WHEN n.phase LIKE 'busy:%' THEN 'busy' ELSE n.phase END AS phase,
       CASE WHEN n.phase IN ('busy:runtime_handoff','busy:verify_capacity','busy:verify_transition',
         'busy:no_transport','busy:awaiting_start') THEN substr(n.phase,6) END AS wait,
       n.recorded,n.incident,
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

// GET only: never replay delivery or busy-release side effects. SQLite's
// synchronous busy handler must not stall unrelated chats on the master.
export async function readNoticePage(res: ServerResponse, i: Identity, project: string,
  after: number, directory = ledgerRoot, projectFor = releaseProject) {
  const waits = [20, 50, 100];
  for (let attempt = 0; !res.destroyed; attempt++) {
    let page;
    try {
      page = await snapshot(db => releasePage(db, i, project, after), directory, 0);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code !== "string" || !/^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) throw error;
      if (res.destroyed) return;
      if (attempt >= waits.length) {
        throw new HttpError(503, "RELEASE_NOTICES_BUSY", "release notices temporarily busy",
          { extraHeaders: { "Retry-After": "1" } });
      }
      // snapshot has already closed the handle. Stop on disconnect even if
      // the close event arrives before the delay expires.
      const closed = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => { res.off("close", close); resolve(false); }, waits[attempt]);
        function close() { clearTimeout(timer); resolve(true); }
        res.once("close", close);
      });
      if (closed) return;
      continue;
    }
    if (res.destroyed) return;
    if (attempt && await projectFor(i) !== project) throw new HttpError(403, "FORBIDDEN", "scope changed");
    return page;
  }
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
  const project = await releaseProject(i);
  if (project === null || project !== q.get("project")) throw new HttpError(403, "FORBIDDEN", "invalid scope");
  const load = () => readNoticePage(res, i, project, after);
  let notices = await load();
  if (!notices || res.destroyed) return;
  if (!notices.length && q.get("wait") === "1") {
    await waitForReleaseWrite(res);
    if (res.destroyed) return;
    if (await releaseProject(i) !== project) throw new HttpError(403, "FORBIDDEN", "scope changed");
    notices = await load();
    if (!notices || res.destroyed) return;
  }
  sendJson(res, 200, { notices });
};

function releaseActionState(db: Database, i: Identity, project: string, input: CronOriginInjectInput) {
  // Unknown mergeability isn't recovery. Keep the same transport pending, but
  // never authorize an alert until the worker reconfirms this head's failure.
  const row = db.prepare(`SELECT CASE
      WHEN o.kind='alert' AND p.status='waiting'
        AND o.id='lease:'||p.id||':pr-ci-failed:'||json_extract(p.result_json,'$.prAutoMerge.lockedHeadSha')
      THEN CASE WHEN p.last_error LIKE 'ci-failed:%' THEN 'current'
                WHEN p.last_error='waiting-ci:unknown' THEN 'in_flight' END
      WHEN (o.kind='alert' AND l.status='registered' AND o.id LIKE 'lease:%:ci-failed:%')
        OR (o.kind='satisfied' AND s.on_success='verify' AND l.status='satisfied')
        OR (o.kind='failed' AND l.status='failed') THEN 'current'
      END AS state FROM outbox o
    JOIN release_subscription_v1 s ON s.lease_id=o.lease_id
    LEFT JOIN lease l ON l.id=o.lease_id LEFT JOIN pr_lease p ON p.id=o.lease_id
    WHERE o.transport_id=? AND o.status='pending' AND o.target_kind='session'
      AND o.target=s.session_key AND s.uid=? AND s.session_key=? AND s.project=?
      AND trim(o.body)=? AND o.deadline>strftime('%Y-%m-%dT%H:%M:%SZ','now')`)
    .get(input.clientMessageId, i.uid, key(i), project, input.text) as
      { state: "current" | "in_flight" | null } | undefined;
  return row?.state ?? "superseded";
}

export function validReleaseAction(db: Database, i: Identity, project: string, input: CronOriginInjectInput) {
  return releaseActionState(db, i, project, input) === "current";
}

const limits = createLimitRegistry();
const verifyBudget = "commercial.runtime_handoff.verify_concurrency";
limits.register({
  id: verifyBudget, domain: "commercial.runtime_handoff", tier: "L2_budget",
  owner: "commercial-supervisor", unit: "turns", value: 6, onHit: "backpressure",
  rationale: "Bound concurrent post-release verification per user independently of worker pacing; never gate user turns or incident alerts.",
});

const transitionBudget = "commercial.runtime_handoff.verify_transition_ms";
limits.register({
  id: transitionBudget, domain: "commercial.runtime_handoff", tier: "L2_budget",
  owner: "commercial-supervisor", unit: "ms", value: 20 * 60_000, onHit: "backpressure",
  rationale: "Give a newer train one bounded window before refilling a just-drained writer; reserve the same final window for delivery.",
});

type Transition = `verify_transition:${string}`;
function transitionFor(db: Database, input: CronOriginInjectInput): Transition | undefined {
  // An old verification wave can wake as soon as an intermediate writer is
  // ready, pinning it for hours just before the next release. Only defer
  // backlog, never fresh work. The worker persists this train's sequence so
  // adjacent builds cannot keep extending the same pause.
  const seconds = Math.floor(limits.resolve(transitionBudget) / 1000);
  const seq = db.prepare(`SELECT CAST(t.seq AS TEXT)
    FROM outbox o JOIN train t ON t.resource='deploy:selfhost'
    WHERE o.transport_id=? AND o.status='pending' AND o.target_kind='session'
      AND o.kind='satisfied' AND o.attempts=0
      AND t.status NOT IN ('committed','failed') AND t.status IN ('planned','building','cutover')
      AND unixepoch(o.created_at)<unixepoch(t.created_at)
      AND unixepoch('now')-unixepoch(t.created_at) BETWEEN 0 AND ?
      AND unixepoch(o.deadline)-unixepoch('now')>?
      AND (o.last_error IN ('runtime_handoff','verify_capacity') OR o.last_error='verify_transition:'||t.seq)`)
    .pluck().get(input.clientMessageId, seconds, seconds);
  return typeof seq === "string" ? `verify_transition:${seq}` : undefined;
}

function ownsReceipt(claims: ReleaseClaim[], input: CronOriginInjectInput) {
  return claims.some(c => c.clientMessageId === input.clientMessageId &&
    c.sessionId === input.sessionId && c.agentId === input.agentId);
}

function atVerifyCapacity(db: Database, uid: string, claims: ReleaseClaim[]) {
  const max = limits.resolve(verifyBudget);
  const isVerify = db.prepare(`SELECT 1 FROM outbox o
    JOIN release_subscription_v1 s ON s.lease_id=o.lease_id
    JOIN lease l ON l.id=s.lease_id
    WHERE o.transport_id=? AND s.uid=? AND s.session_key=?
      AND o.kind='satisfied' AND s.on_success='verify' AND l.resource='deploy:selfhost'`);
  let count = 0;
  for (const c of claims) {
    if (isVerify.get(c.clientMessageId, uid, key({ ...c, uid })) && ++count >= max) return true;
  }
  return false;
}

// Optional acceleration receipt written by the host lease worker into the
// root-owned ledger. Verify only that it still points at the latest committed train.
function verifyScope(db: Database, input: CronOriginInjectInput): VerifySurface | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_verify_scope_v1'").get()) return;
  const row = db.prepare(`SELECT v.surface, t.rel_path AS release
    FROM release_verify_scope_v1 v
    JOIN outbox o ON o.transport_id=v.transport_id AND o.lease_id=v.lease_id
    JOIN lease l ON l.id=v.lease_id AND l.want_sha=v.want
    JOIN train t ON t.id=v.train_id AND t.resource='deploy:selfhost' AND t.target_sha=v.target
    WHERE v.transport_id=? AND v.surface IN ('master','turn')
      AND t.status='committed' AND t.finished_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM train WHERE resource='deploy:selfhost' AND status<>'failed' AND seq>t.seq)`)
    .get(input.clientMessageId) as VerifySurface | undefined;
  if (row?.release) return row;
}

type Inject = (input: CronOriginInjectInput) => Promise<CronOriginInjectResult>;
export function makeReleaseDelivery(
  leader: () => boolean, inject: Inject,
  started: (input: CronOriginInjectInput) => Promise<boolean>,
  projectFor = releaseProject,
  read = snapshot,
  beforeRuntimeVerify?: BeforeRuntimeVerify,
  claimsFor = (input: CronOriginInjectInput) => readReleaseClaims(getPool(), input),
) {
  // The one VIP leader may receive both an idle hint and a worker delivery
  // between the PG snapshot and admission. Never hold a DB lock across inject.
  const admitting = new Set<bigint>();
  async function dispatch(input: CronOriginInjectInput): Promise<
    CronOriginInjectResult | { kind: "superseded" } | { kind: "in_flight"; reason: "runtime_handoff" | "verify_capacity" | "awaiting_start" | Transition }
  > {
    const i = { uid: String(input.uid), sessionId: input.sessionId, agentId: input.agentId };
    const project = await projectFor(i);
    if (project === null) return { kind: "gone" };
    let scope: ReturnType<typeof verifyScope>;
    let retry = false;
    const authorize = (fresh = false) => read<"gone" | "in_flight" | "superseded" | "verify" | "current" | { wait: Transition | "runtime_handoff" }>(db => {
      const subscription = db.prepare(`SELECT s.project,
        (o.attempts>0 OR o.last_error IS NOT NULL) AS retry,
        (o.kind='satisfied' AND s.on_success='verify' AND
         EXISTS (SELECT 1 FROM lease WHERE id=s.lease_id AND resource='deploy:selfhost')) AS verify,
        (o.status='pending' AND o.target_kind='session' AND o.target=s.session_key AND
         o.deadline<=strftime('%Y-%m-%dT%H:%M:%SZ','now')) AS deadline_reached
        FROM release_subscription_v1 s JOIN outbox o
        ON o.lease_id=s.lease_id WHERE o.transport_id=? AND s.uid=? AND s.session_key=?`)
        .get(input.clientMessageId, i.uid, key(i)) as { project: string; verify: number; retry: number; deadline_reached: number } | undefined;
      if (!subscription || project !== subscription.project) return "gone";
      // If the deadline passed between the worker's read and this check,
      // leave the row pending for its normal ticket fallback. "superseded"
      // would tombstone it and discard that notification.
      if (subscription.verify === 1 && subscription.deadline_reached === 1) return "in_flight";
      const action = releaseActionState(db, i, project, input);
      if (action !== "current") return action;
      if (subscription.verify !== 1) return "current";
      retry = subscription.retry === 1;
      if (scope) {
        const latest = verifyScope(db, input);
        if (latest?.release !== scope.release || latest.surface !== scope.surface) return { wait: "runtime_handoff" };
      } else scope = verifyScope(db, input);
      const wait = fresh && transitionFor(db, input);
      return wait ? { wait } : "verify";
    });
    const status = await authorize();
    if (typeof status === "object") return { kind: "in_flight", reason: status.wait };
    if (status === "in_flight") return { kind: "in_flight" };
    if (status !== "verify" && status !== "current") return { kind: status };
    if (!leader()) return { kind: "no_transport" };
    if (status === "verify" && beforeRuntimeVerify) {
      // A queued delivery or an idle hint may have started after the last
      // reply. Reconcile that exact PG receipt before asking a newer writer
      // to do anything. Never replay or infer execution from an inbox ACK.
      if (retry && await started(input)) {
        if (await projectFor(i) !== project) return { kind: "gone" };
        const checked = await authorize();
        if (checked === "gone" || checked === "superseded") return { kind: checked };
        if (checked !== "verify") return { kind: "in_flight" };
        if (!leader()) return { kind: "no_transport" };
        forgetBusyRelease(input.clientMessageId);
        return { kind: "injected" };
      }
      // A wait budget is never proof of activation. While this action is
      // deliverable, every attempt (including an idle hint) checks the writer.
      // Only the original worker owns expiration and ticket fallback.
      // Keep the original wire kind for an older worker during a rolling upgrade.
      // A writer boundary is not evidence that the target session itself is busy.
      if (await beforeRuntimeVerify(input.uid, scope)) return { kind: "in_flight", reason: "runtime_handoff" };
      if (admitting.has(input.uid)) return { kind: "in_flight", reason: "verify_capacity" };
      admitting.add(input.uid);
      try {
        const claims = await claimsFor(input);
        // A lost response must still reach normal idempotent reconciliation,
        // including after a leader change. This is not a local ACK.
        const fresh = !ownsReceipt(claims, input);
        const full = fresh && claims.length >= limits.resolve(verifyBudget)
          && await read(db => atVerifyCapacity(db, i.uid, claims));
        if (await projectFor(i) !== project) return { kind: "gone" };
        const checked = await authorize(fresh);
        if (typeof checked === "object") return { kind: "in_flight", reason: checked.wait };
        if (checked === "in_flight") return { kind: "in_flight" };
        if (checked !== "verify" && checked !== "current") return { kind: checked };
        if (checked === "verify" && full) {
          return { kind: "in_flight", reason: "verify_capacity" };
        }
        if (!leader()) return { kind: "no_transport" };
        return await send(input, i);
      } finally {
        admitting.delete(input.uid);
      }
    }
    return send(input, i);
  }

  async function send(input: CronOriginInjectInput, i: Identity) {
    const result = await inject(input);
    if (result.kind === "in_flight") {
      rememberBusyRelease(input.clientMessageId, `c:${i.uid}:${i.sessionId}`, async () => { await dispatch(input); });
    } else {
      forgetBusyRelease(input.clientMessageId);
    }
    // The generic bridge ACK also covers queued-only receipts. Leave this
    // action in the worker's outbox until execution is confirmed. A later
    // rejection must pass the normal dispatch + billing checks on this ID.
    if (result.kind === "injected" && !await started(input)) {
      return { kind: "in_flight", reason: "awaiting_start" } as const;
    }
    return result;
  }
  return { projectFor, dispatch };
}
