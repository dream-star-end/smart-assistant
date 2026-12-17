import { bearerHeaders, callWithRefresh, jsonOrThrow } from './api'
import { fetchWithExecutionGuard, type RequestExecutionGuard } from './api/http'
import { syncTicketApprovalFromTicket } from './taskboardFeature'
import type { TimelineItem } from './taskboardModel'
import type { AuthSession } from './types'

export function tapTicketApprovalPayload(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return
  const rec = payload as Record<string, unknown>
  if (rec.ticket && typeof rec.ticket === 'object') {
    syncTicketApprovalFromTicket(rec.ticket as { id?: unknown; identifier?: unknown; status?: unknown })
  }
  if (Array.isArray(rec.items)) {
    for (const item of rec.items) {
      if (item && typeof item === 'object' && 'identifier' in (item as Record<string, unknown>)) {
        syncTicketApprovalFromTicket(item as { id?: unknown; identifier?: unknown; status?: unknown })
      }
    }
  }
  if (Array.isArray(rec.columns)) {
    for (const col of rec.columns) {
      if (col && typeof col === 'object' && Array.isArray((col as Record<string, unknown>).tickets)) {
        for (const t of (col as { tickets: unknown[] }).tickets) {
          syncTicketApprovalFromTicket(t as { id?: unknown; identifier?: unknown; status?: unknown })
        }
      }
    }
  }
  if (
    rec.backlog &&
    typeof rec.backlog === 'object' &&
    Array.isArray((rec.backlog as Record<string, unknown>).tickets)
  ) {
    for (const t of (rec.backlog as { tickets: unknown[] }).tickets) {
      syncTicketApprovalFromTicket(t as { id?: unknown; identifier?: unknown; status?: unknown })
    }
  }
}

export function boardGet<T>(a: AuthSession, path: string, guard?: RequestExecutionGuard): Promise<T> {
  return jsonOrThrow<T>(
    callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(path, { credentials: 'include', headers: bearerHeaders(t) }, guard),
    ),
  ).then((res) => {
    tapTicketApprovalPayload(res)
    return res
  })
}

export function boardSend<T>(
  a: AuthSession,
  path: string,
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: unknown,
  guard?: RequestExecutionGuard,
): Promise<T> {
  return jsonOrThrow<T>(
    callWithRefresh(a, (t) =>
      fetchWithExecutionGuard(
        path,
        {
          method,
          credentials: 'include',
          headers: body === undefined ? bearerHeaders(t) : bearerHeaders(t, true),
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        guard,
      ),
    ),
  ).then((res) => {
    tapTicketApprovalPayload(res)
    return res
  })
}

export function ticketActionPath(idOrIdent: string, action: string): string {
  return `/api/board/tickets/${encodeURIComponent(idOrIdent)}/${action}`
}

export type { TimelineItem } from './taskboardModel'

/** 旧时间线默认只回最旧的 100 条，显式请求上限以包含较新的评论。 */
export function listTimeline(auth: AuthSession, id: string): Promise<TimelineItem[]> {
  return boardGet<{ items: TimelineItem[] }>(
    auth,
    `${ticketActionPath(id, 'timeline')}?limit=500`,
  ).then((body) => body.items || [])
}
