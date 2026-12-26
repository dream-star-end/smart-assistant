/**
 * /api/admin/ledger — P1-5 ledger 列表(read-only)。
 *
 * 一个 list handler 留在本文件;CSV 导出(handleAdminExportLedgerCsv)
 * 走 ./admin/export.ts(CSV 系列另立),通过 import { parseLedgerFilter }
 * from "./ledger.js" 复用过滤参数解析。
 *
 * 鉴权:requireAdmin(只读 JWT-only)。
 *
 * 出口约定:
 *   - serializeLedger:私有,仅本文件使用
 *   - parseLedgerFilter:**export**(export.ts 的 ledger.csv handler 复用)
 *   - handleAdminListLedger:export(router 调用)
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, sendJson } from "../util.js";
import { admitRequest } from "../../middleware/requestAdmission.js";
import { LEDGER_REASONS, type LedgerReason } from "../../billing/ledger.js";
import {
  listLedger,
  LEDGER_MAX_LIMIT,
  type AdminLedgerRow,
} from "../../admin/ledger.js";
import { LEDGER_FILTERS } from "../../admin/ledgerSources.js";
import type { CommercialHttpDeps, RequestContext } from "../handlers.js";
import { parsePositiveInt, translateRangeError } from "./_shared.js";

function serializeLedger(r: AdminLedgerRow) {
  // readAdminLedger 仅投影白名单列，永不序列化原始业务表或日志 JSON。
  return { ...r, created_at: r.created_at.toISOString() };
}

export function parseLedgerFilter(sp: URLSearchParams) {
  const userIdRaw = sp.get("user_id");
  const reasonRaw = sp.get("reason");
  const fromRaw = sp.get("from");
  const toRaw = sp.get("to");
  let reason: LedgerReason | undefined;
  if (reasonRaw !== null && reasonRaw !== "") {
    if (!(LEDGER_REASONS as readonly string[]).includes(reasonRaw)) {
      throw new HttpError(400, "VALIDATION", "invalid reason", {
        issues: [{ path: "reason", message: reasonRaw }],
      });
    }
    reason = reasonRaw as LedgerReason;
  }
  return {
    userId: userIdRaw === null || userIdRaw === "" ? undefined : userIdRaw,
    reason,
    scope: sp.get("scope") || undefined,
    source: sp.get("source") || undefined,
    bucket: sp.get("bucket") || undefined,
    refId: sp.get("ref_id") || undefined,
    refType: sp.get("ref_type") || undefined,
    from: fromRaw === null || fromRaw === "" ? undefined : fromRaw,
    to: toRaw === null || toRaw === "" ? undefined : toRaw,
  };
}

export async function handleAdminListLedger(
  req: IncomingMessage,
  res: ServerResponse,
  _ctx: RequestContext,
  deps: CommercialHttpDeps,
): Promise<void> {
  await admitRequest("admin-read", req, deps);
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "x.invalid"}`);
  const sp = url.searchParams;
  const filter = parseLedgerFilter(sp);
  const beforeRaw = sp.get("before");
  const limit = parsePositiveInt(sp.get("limit"), "limit", LEDGER_MAX_LIMIT);

  try {
    const r = await listLedger({
      ...filter,
      before: beforeRaw === null || beforeRaw === "" ? undefined : beforeRaw,
      limit,
    });
    sendJson(res, 200, {
      rows: r.rows.map(serializeLedger),
      filters: LEDGER_FILTERS,
      next_before: r.next_before,
    });
  } catch (err) { translateRangeError(err); }
}
