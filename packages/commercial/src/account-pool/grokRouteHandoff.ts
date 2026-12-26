import { query, tx } from '../db/queries.js'
import { getRuntimeChannel } from '../configRegistry/runtimeChannel.js'
import { hashRouteToken, type ResolvedGrokRouteContext } from './groups.js'
import type { AccountScheduler } from './scheduler.js'

export type GrokHandoffScheduler = Pick<AccountScheduler, 'pick' | 'releaseCodexSlot' | 'maxConcurrent'>

/**
 * Transfer the existing durable lease, never mint a second independently
 * billable route. Retain the original journal identity in the slot so either
 * the original bridge or a reconnected master can reap it. One move per route.
 */
export async function moveGrokRoute(args: {
  token: string; containerId: number; userId: bigint; current: ResolvedGrokRouteContext
  scheduler: GrokHandoffScheduler; signal: AbortSignal
}): Promise<ResolvedGrokRouteContext | null> {
  const { current, scheduler, signal } = args
  if (current.slotId.startsWith('hop:') || signal.aborted) return null
  const channel = getRuntimeChannel()
  const origin = await query<{ group_id: string }>(
    `SELECT a.group_id::text AS group_id FROM claude_accounts a
       JOIN grok_route_contexts c ON c.account_id = a.id
      WHERE a.id = $1 AND a.provider = 'grok' AND a.runtime_channel = $2 AND a.status = 'cooldown'
        AND c.token_hash = $3 AND c.user_id = $4 AND c.container_id = $5 AND c.slot_id = $6
        AND c.model_id = $7 AND c.status = 'active' AND c.expires_at > NOW()`,
    [String(current.accountId), channel, hashRouteToken(args.token), String(args.userId),
      String(args.containerId), current.slotId, current.modelId],
  )
  const group = origin.rows[0]?.group_id
  if (!group || signal.aborted) return null
  const pick = await scheduler.pick({
    mode: 'agent', provider: 'grok', groupId: BigInt(group), userId: args.userId,
    sessionId: 'grok-handoff:' + current.slotId,
  })
  const next = pick.account_id
  try {
    pick.token.fill(0)
    pick.refresh?.fill(0)
    if (next === current.accountId || signal.aborted) return null
    const slotId = 'hop:' + current.accountId + ':' + current.slotId
    return await tx(async client => {
      // Same advisory lock as createGrokRouteContextForModel. Count in a
      // separate statement so a concurrent admission's commit is visible.
      await client.query("SET LOCAL lock_timeout = '1200ms'")
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('grok-route:' || $1::text, 0))", [String(next)])
      if (signal.aborted) return null
      const moved = await client.query(
        `UPDATE grok_route_contexts c SET account_id = b.id, slot_id = $8, last_used_at = NOW()
           FROM claude_accounts a, claude_accounts b, account_groups g, account_group_models m
          WHERE c.token_hash = $1 AND c.user_id = $2 AND c.container_id = $3
            AND c.account_id = $4 AND c.slot_id = $5 AND c.model_id = $6 AND c.kind = $7
            AND c.status = 'active' AND c.expires_at > NOW()
            AND a.id = c.account_id AND a.status = 'cooldown' AND a.provider = 'grok'
            AND b.id = $9 AND b.id <> a.id AND b.status = 'active' AND b.provider = a.provider
            AND a.runtime_channel = $10 AND b.runtime_channel = a.runtime_channel
            AND a.group_id = $11 AND b.group_id = a.group_id AND g.id = a.group_id
            AND g.enabled AND g.provider = 'grok' AND g.kind = 'official_oauth'
            AND m.group_id = g.id AND m.model_id = c.model_id
            AND (SELECT COUNT(*) FROM grok_route_contexts r WHERE r.account_id = b.id
                   AND r.status = 'active' AND r.expires_at > NOW()) < $12`,
        [hashRouteToken(args.token), String(args.userId), String(args.containerId), String(current.accountId),
          current.slotId, current.modelId, current.kind ?? 'bridge', slotId, String(next), channel, group, scheduler.maxConcurrent],
      )
      if (signal.aborted) throw new Error('GROK_HANDOFF_ABORTED')
      return moved.rowCount === 1 ? { ...current, accountId: next, slotId } : null
    })
  } finally {
    // The scheduler's provisional ID is not the durable route slot.
    scheduler.releaseCodexSlot(next, pick.slotId)
  }
}
