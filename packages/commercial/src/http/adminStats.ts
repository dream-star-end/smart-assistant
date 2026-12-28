/**
 * /api/admin/stats/* HTTP handlers — dashboard tab 聚合数据源。
 *
 * 全部 GET + requireAdmin(JWT 即可,无需 VerifyDb:只读不影响状态)。
 *
 *   GET /api/admin/stats/dau?window=24h|7d|30d      活跃度统计
 *   GET /api/admin/stats/revenue-by-day?days=14     按日营收
 *   GET /api/admin/stats/request-series?hours=24    请求趋势
 *   GET /api/admin/stats/alerts-summary             告警摘要
 *   GET /api/admin/stats/account-pool               账号池快照
 *
 * 所有端点都是"幂等 + 相对短查询",dashboard 前端并行拉。
 * 查询参数在 handler 侧 clamp,SQL 层再 clamp 一次(double-guard)。
 */

import { getHostsUtilization } from "../admin/application/computeHosts.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { HttpError, sendJson } from "./util.js";
import { admitRequest } from "../middleware/requestAdmission.js";
import type { CommercialHttpDeps, RequestContext } from "./handlers.js";
import {
  getActivityStats,
  getRevenueByDay,
  getSignupsByDay,
  getRequestSeries,
  getAlertsSummary,
  getAccountPoolSnapshot,
  getAlertEvents7d,
  getLifetimeStats,
  type ActivityWindow,
} from "../admin/stats.js";
import { getFunnelStats } from "../admin/usersStats.js";
import { getPool } from "../db/index.js";
import { query } from "../db/queries.js";

/** 从 req 抽 URL,带 host fallback(req.headers.host 一定存在)。 */
function urlOf(req: IncomingMessage): URL {
  return new URL(req.url || "/", `http://${req.headers.host ?? "localhost"}`);
}

const ACTIVITY_WINDOWS: ReadonlySet<ActivityWindow> = new Set(["24h", "7d", "30d"]);

// ─── GET /api/admin/stats/dau ────────────────────────────────────────

export async function handleAdminStatsDau(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = urlOf(req);
  const raw = url.searchParams.get("window") ?? "24h";
  if (!ACTIVITY_WINDOWS.has(raw as ActivityWindow)) {
    throw new HttpError(400, "BAD_PARAM", `window must be one of: 24h, 7d, 30d`);
  }
  const out = await getActivityStats(raw as ActivityWindow);
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/revenue-by-day ─────────────────────────────

export async function handleAdminStatsRevenueByDay(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = urlOf(req);
  const raw = url.searchParams.get("days");
  let days = 14;
  if (raw != null) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      throw new HttpError(400, "BAD_PARAM", "days must be integer in [1, 90]");
    }
    days = n;
  }
  const rows = await getRevenueByDay(days);
  sendJson(res, 200, { rows });
}

// ─── GET /api/admin/stats/signups-by-day ─────────────────────────────

export async function handleAdminStatsSignupsByDay(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = urlOf(req);
  const raw = url.searchParams.get("days");
  let days = 14;
  if (raw != null) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 90) {
      throw new HttpError(400, "BAD_PARAM", "days must be integer in [1, 90]");
    }
    days = n;
  }
  const rows = await getSignupsByDay(days);
  sendJson(res, 200, { rows });
}

// ─── GET /api/admin/stats/request-series ─────────────────────────────

export async function handleAdminStatsRequestSeries(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = urlOf(req);
  const raw = url.searchParams.get("hours");
  let hours = 24;
  if (raw != null) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 168) {
      throw new HttpError(400, "BAD_PARAM", "hours must be integer in [1, 168]");
    }
    hours = n;
  }
  const rows = await getRequestSeries(hours);
  sendJson(res, 200, { rows });
}

// ─── GET /api/admin/stats/alerts-summary ─────────────────────────────

export async function handleAdminStatsAlertsSummary(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const out = await getAlertsSummary();
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/funnel ──────────────────────────────────────
//
// 新用户漏斗 KPI(P-FUNNEL):cohort 阶段绝对值 + D1/D7 留存率 + eligible 分母。
// days = 7 | 30(allowlist),其他值 → 400 BAD_PARAM。
// 所有字段定义见 admin/usersStats.ts FunnelStatsResult。

export async function handleAdminStatsFunnel(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = urlOf(req);
  const raw = url.searchParams.get("days") ?? "7";
  const n = Number(raw);
  if (!Number.isInteger(n) || (n !== 7 && n !== 30)) {
    throw new HttpError(400, "BAD_PARAM", "days must be 7 or 30");
  }
  const out = await getFunnelStats(n);
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/account-pool ────────────────────────────────

export async function handleAdminStatsAccountPool(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const out = await getAccountPoolSnapshot();
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/hosts-utilization (P2 Plan v10) ────────────

export async function handleAdminStatsHostsUtilization(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const out = await getHostsUtilization();
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/lifetime ────────────────────────────────────
//
// 运营至今累计指标(总用户 / 总营收 / 总请求 / 总 token / 运营天数 …)。
// 无 query 参数。requireAdmin(JWT only,与既有 stats 一致)。
//
// 前端策略:dashboard 首屏拉一次 + 手动"刷新"按钮触发;**不**进 30s 自动轮询
// (避免每 30s 在 usage_records 上跑全表 COUNT/SUM)。

export async function handleAdminStatsLifetime(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const out = await getLifetimeStats();
  sendJson(res, 200, out);
}

// ─── GET /api/admin/stats/alert-events-7d (P2 Plan v10) ──────────────

export async function handleAdminStatsAlertEvents7d(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const rows = await getAlertEvents7d();
  sendJson(res, 200, { rows });
}

// ─── GET /api/admin/diagnostics (M8.4 / P2-20) ────────────────────────
//
// 聚合"运维一眼看"页:server / db pool / alerts summary / account pool snapshot。
// 与 stats.* 同等保护级别 — JWT-only requireAdmin。所有 sub-call 并发,任一失败 → 整体 500。

/** VERSION.json 由部署脚本写到 process.cwd();与 gateway /version 行为一致。
 *  进程生命周期内内容不变(变=重新部署=重启),成功读一次即缓存,免每次诊断请求同步 IO。 */
let versionJsonCache: { tag: string; builtAt: string | null; commit?: string } | null = null;
function readVersionJson(): { tag: string; builtAt: string | null; commit?: string } {
  if (versionJsonCache) return versionJsonCache;
  const out: { tag: string; builtAt: string | null; commit?: string } = {
    tag: "unknown",
    builtAt: null,
  };
  try {
    const raw = readFileSync(resolve(process.cwd(), "VERSION.json"), "utf-8");
    const j = JSON.parse(raw);
    if (typeof j.tag === "string") out.tag = j.tag;
    if (typeof j.builtAt === "string") out.builtAt = j.builtAt;
    if (typeof j.commit === "string") out.commit = j.commit;
    versionJsonCache = out; // 只缓存成功读取;失败保持每次重读(文件可能随后被部署脚本补上)
  } catch {
    // 文件缺失 / 不可读 / 不合法 → 返回默认 unknown。
  }
  return out;
}

export async function handleAdminDiagnostics(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const pool = getPool();
  const [alerts, accountPool, pgVersionRow] = await Promise.all([
    getAlertsSummary(),
    getAccountPoolSnapshot(),
    query<{ version: string }>(`SELECT version() AS version`),
  ]);
  sendJson(res, 200, {
    server: {
      version: readVersionJson(),
      node: process.version,
      uptime_sec: Math.floor(process.uptime()),
      now: new Date().toISOString(),
    },
    db: {
      pool_total: pool.totalCount,
      pool_idle: pool.idleCount,
      pool_waiting: pool.waitingCount,
      pg_version: pgVersionRow.rows[0]?.version ?? null,
    },
    alerts,
    account_pool: accountPool,
  });
}
