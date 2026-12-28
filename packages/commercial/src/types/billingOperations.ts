import type { Pool, QueryResult, QueryResultRow } from "pg";
import { requiredPort } from "./requiredPort.js";

// Domain consumers can request the specific policy, not an arbitrary grant or catalog change.
export const loginSubscription = requiredPort<{
  ensureFreeSubscription(userId: string): Promise<void>;
}>("LOGIN_SUBSCRIPTION");

export const autoDreamSelection = requiredPort<{
  assertSelectable(modelId: string): Promise<void>;
}>("AUTO_DREAM_SELECTION");

/**
 * journal.ctx 键:承载该行的 gateway 进程在该时刻退出(优雅停机或即将被杀)。
 * 这不是「turn 已死」——引擎可能仍在容器里跑。重启后的对账用它走秒~分钟级快路径,
 * 仍必须先看容器/租约,绝不能单凭此键 abort 一轮还在跑的 accepted turn。
 */
export const GATEWAY_EXITED_AT_CTX_KEY = "gatewayExitedAt";
export const GATEWAY_EXIT_REASON_CTX_KEY = "gatewayExitReason";

export interface JournalQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

export interface AbortedJournalRowRef {
  userId: string;
  requestId: string;
}

// Abort operations must always reuse the transaction that locked the dispatch.
// Shutdown evidence has no authority to mark a running request as aborted.
export const dispatchJournal = requiredPort<{
  abortNeverExecutedInTx(client: JournalQueryable, dispatchId: string): Promise<AbortedJournalRowRef[]>;
  abortSessionDeletedInTx(client: JournalQueryable, dispatchId: string): Promise<AbortedJournalRowRef[]>;
  markShutdown(): Promise<number>;
  clearShutdown(pool: Pool, dispatchId: string): Promise<number>;
}>("DISPATCH_JOURNAL");
