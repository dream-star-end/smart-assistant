import type { AgentStatus, AuthSession } from '../types'
import { bearerHeaders, callWithRefresh, fetchWithExecutionGuard, jsonOrThrow } from './http'

type AgentStatusWire = {
  runtime_ready: boolean
  ondemand?: boolean
  subscription: {
    id: string
    plan: string
    status: string
    start_at: string
    end_at: string
    auto_renew: boolean
    last_renewed_at: string | null
  } | null
  container: {
    id: string
    subscription_id: string | null
    docker_id: string | null
    docker_name: string | null
    image: string | null
    status: string
    last_started_at: string | null
    last_stopped_at: string | null
    volume_gc_at: string | null
    last_error: string | null
  } | null
}

/**
 * Direct GET /api/agent/status fetch for workspace boot gate (`useAgentGate`) and
 * container readiness polling (`pollAgentReady`), kept out of `secondaryAccountApiImpl`
 * so opening `/s/<id>` never waits on unrelated lazy API chunks before checking readiness.
 */
export function fetchAgentStatus(a: AuthSession): Promise<AgentStatus> {
  return jsonOrThrow<AgentStatusWire>(
    callWithRefresh(a, (t) =>
      fetchWithExecutionGuard('/api/agent/status', {
        credentials: 'include',
        headers: bearerHeaders(t),
      }),
    ),
  ).then((b) => ({
    runtimeReady: b.runtime_ready,
    ondemand: Boolean(b.ondemand),
    subscription: b.subscription
      ? {
          id: b.subscription.id,
          plan: b.subscription.plan,
          status: b.subscription.status,
          startAt: b.subscription.start_at,
          endAt: b.subscription.end_at,
          autoRenew: b.subscription.auto_renew,
          lastRenewedAt: b.subscription.last_renewed_at,
        }
      : null,
    container: b.container
      ? {
          id: b.container.id,
          subscriptionId: b.container.subscription_id,
          dockerId: b.container.docker_id,
          dockerName: b.container.docker_name,
          image: b.container.image,
          status: b.container.status,
          lastStartedAt: b.container.last_started_at,
          lastStoppedAt: b.container.last_stopped_at,
          volumeGcAt: b.container.volume_gc_at,
          lastError: b.container.last_error,
        }
      : null,
  }))
}
