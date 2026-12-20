import { CODEX_ASTRA_400K_ID } from '@openclaude/protocol'
import { decryptToBuffer } from '../crypto/aead.js'
import { loadKmsKey, zeroBuffer } from '../crypto/keys.js'
import { query, type QueryRunner } from '../db/queries.js'
import {
  groupLookupModelId, hashRouteToken, pickRelayCredentialForGroup, type ResolvedCodexRouteContext,
} from './groups.js'

/**
 * An API route owns one sliding token, not an OAuth concurrency slot. Keep that
 * token and its existing owner, model, endpoint and expiry. A competing rebind,
 * admin edit or closed turn makes the compare-and-swap fail before any send.
 */
export async function rebindCodexApiRoute(args: {
  token: string
  userId: bigint
  containerId: number
  route: ResolvedCodexRouteContext
  previousAuth: string
  signal: AbortSignal
  runner?: QueryRunner
  keyFn?: () => Buffer
}): Promise<ResolvedCodexRouteContext | null> {
  const { group, modelId, credential: old } = args.route
  const { runner, signal } = args
  if (!group.enabled || group.kind !== 'api_relay' || group.provider !== 'codex' ||
      modelId === CODEX_ASTRA_400K_ID || group.id !== old.group_id ||
      old.preferred_auth_method !== 'apikey' || old.wire_api !== 'responses' || signal.aborted) return null
  const next = await pickRelayCredentialForGroup(group.id, runner, old)
  if (!next || signal.aborted) return null
  const secret = await query<{ api_key_enc: Buffer; api_key_nonce: Buffer }>(
    'SELECT api_key_enc, api_key_nonce FROM api_relay_credentials WHERE id = $1',
    [String(next.id)], runner,
  )
  const row = secret.rows[0]
  if (!row || signal.aborted) return null
  const key = (args.keyFn ?? loadKmsKey)()
  let apiKey: Buffer | undefined
  try {
    apiKey = decryptToBuffer(row.api_key_enc, row.api_key_nonce, key)
    const value = apiKey.toString('utf8')
    if (!/^[!-~]+$/.test(value) || args.previousAuth === 'Bearer ' + value) return null
    const moved = await query(
      `UPDATE codex_route_contexts AS r SET credential_id = k.id
         FROM api_relay_credentials k, account_groups g, account_group_models gm
        WHERE r.token_hash = $1 AND r.user_id = $2 AND r.container_id = $3
          AND r.status = 'active' AND r.expires_at > NOW() AND r.model_id = $4
          AND r.group_id = $5 AND r.credential_id = $6
          AND g.id = r.group_id AND g.enabled AND g.provider = 'codex' AND g.kind = 'api_relay'
          AND gm.group_id = g.id AND gm.model_id = $7
          AND k.id = $8 AND k.id <> r.credential_id AND k.group_id = r.group_id
          AND k.status = 'active' AND (k.cooldown_until IS NULL OR k.cooldown_until <= NOW())
          AND k.health_score > 0 AND k.wire_api = 'responses' AND k.preferred_auth_method = 'apikey'
          AND k.model_provider = $9 AND k.base_url = $10 AND k.disable_response_storage = $11
          AND k.api_key_enc = $12 AND k.api_key_nonce = $13`,
      [hashRouteToken(args.token), String(args.userId), String(args.containerId), modelId,
        String(group.id), String(old.id), groupLookupModelId(modelId, 'codex'), String(next.id),
        old.model_provider, old.base_url, old.disable_response_storage, row.api_key_enc, row.api_key_nonce],
      runner,
    )
    if (moved.rowCount !== 1 || signal.aborted) return null
    const result = { group, modelId, credential: next, apiKey }
    apiKey = undefined // ownership transfers to the relay
    return result
  } finally {
    if (apiKey) zeroBuffer(apiKey)
    zeroBuffer(key)
  }
}
