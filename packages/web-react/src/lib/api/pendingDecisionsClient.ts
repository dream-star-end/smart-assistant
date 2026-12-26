/**
 * Pending Decisions REST client for web-react (OCP-06).
 *
 * Strictly delegates all authenticated requests through `http.ts` (`callWithRefresh`) so the
 * entire web app retains a single 401 token-refresh singleflight + epoch fence authority.
 * Never imports `wave4Api.ts`, keeping Assistant Mode and first-screen chunks light.
 */
import { fetchWithExecutionGuard } from './browserTransport'
import {
  PENDING_DECISIONS_LIST_PATH,
  emptyPendingDecisionCounts,
  type ListPendingDecisionsResponse,
  type PendingDecisionSource,
  type ResolvePendingDecisionRequest,
  type ResolvePendingDecisionResponse,
} from "@openclaude/protocol/browser";
import type { PendingDecisionsTransportError } from "@openclaude/client-core/pendingDecisions/index";
import type { AuthSession } from "../types";
import { ApiError, AuthEpochStaleError, bearerHeaders, callWithRefresh, jsonOrThrow } from "./http";

export interface FetchPendingDecisionsOptions {
  readonly sources?: readonly PendingDecisionSource[];
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface ResolvePendingDecisionCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function buildTimeoutSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal | undefined {
  if (signal) return signal;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function buildListPath(opts: FetchPendingDecisionsOptions): string {
  const hasSources = Boolean(opts.sources && opts.sources.length > 0);
  const hasLimit = opts.limit !== undefined;
  if (!hasSources && !hasLimit) {
    return `${PENDING_DECISIONS_LIST_PATH}?status=pending`;
  }
  const params = new URLSearchParams();
  params.set("status", "pending");
  if (hasSources && opts.sources) {
    params.set("source", opts.sources.join(","));
  }
  if (hasLimit && opts.limit !== undefined) {
    params.set("limit", String(opts.limit));
  }
  return `${PENDING_DECISIONS_LIST_PATH}?${params.toString()}`;
}

export async function fetchPendingDecisions(
  auth: AuthSession,
  opts: FetchPendingDecisionsOptions = {},
): Promise<ListPendingDecisionsResponse> {
  const path = buildListPath(opts);
  const signal = buildTimeoutSignal(opts.signal, opts.timeoutMs ?? 12_000);
  try {
    return await jsonOrThrow<ListPendingDecisionsResponse>(
      callWithRefresh(auth, (token) =>
        fetchWithExecutionGuard(path, {
          method: "GET",
          credentials: "include",
          headers: bearerHeaders(token),
          signal,
        }),
      ),
    );
  } catch (err: unknown) {
    if (err instanceof ApiError && err.status === 404) {
      return {
        items: [],
        counts: { total: 0, bySource: emptyPendingDecisionCounts() },
        generatedAt: "",
      };
    }
    throw err;
  }
}

export async function resolvePendingDecisionRequest(
  auth: AuthSession,
  id: string,
  body: ResolvePendingDecisionRequest,
  opts: ResolvePendingDecisionCallOptions = {},
): Promise<ResolvePendingDecisionResponse> {
  const signal = buildTimeoutSignal(opts.signal, opts.timeoutMs ?? 12_000);
  return jsonOrThrow<ResolvePendingDecisionResponse>(
    callWithRefresh(auth, (token) =>
      fetchWithExecutionGuard(`${PENDING_DECISIONS_LIST_PATH}/${encodeURIComponent(id)}/resolve`, {
        method: "POST",
        credentials: "include",
        headers: bearerHeaders(token, true),
        body: JSON.stringify({ originChannel: "web", ...body }),
        signal,
      }),
    ),
  );
}

export function classifyPendingDecisionError(err: unknown): PendingDecisionsTransportError {
  if (err instanceof AuthEpochStaleError) {
    return { staleAuth: true, message: err.message };
  }
  if (err instanceof ApiError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { message: err.message };
  }
  return { message: String(err) };
}
