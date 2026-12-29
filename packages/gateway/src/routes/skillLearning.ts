import type { IncomingMessage, ServerResponse } from 'node:http'
import { createLimitRegistry, readBoundedJson, sendJson } from '@openclaude/kernel'
import { HTTP_REST_CONTRACTS, withUserError } from '@openclaude/protocol'
import type { HttpRestContractMap } from '@openclaude/protocol/httpContractsTypes'
import { skillLearningSettings } from '@openclaude/storage'
import { Value } from '@sinclair/typebox/value'
import { SKILL_LEARNING_BRIDGE_HEADER } from '../bridgeApiAllowlist.js'
import { predicateRoute } from './routeTable.js'
import type { WorkspaceApiRoutesIo } from './workspaceApi.js'

const limits = createLimitRegistry()
const bodyLimit = 'gateway.skill_learning.control_bytes'
limits.register({
  id: bodyLimit, domain: 'gateway.skill_learning', owner: 'gateway',
  value: 4096, unit: 'bytes', tier: 'L1_protocol', onHit: 'fail_loud',
  rationale: 'Same bounded control envelope as the authenticated owner bridge, never a skill body.',
})
const schema = HTTP_REST_CONTRACTS['POST /api/skills/lifecycle/settings']!
type Action = HttpRestContractMap['POST /api/skills/lifecycle/settings']['request']

function validAction(value: unknown): value is Action {
  return Value.Check(schema.request!, value)
}

function reply(res: ServerResponse, status: number, body: unknown) {
  sendJson(res, status, withUserError(body, status), { 'Cache-Control': 'no-store' })
}

/** Only the trusted owner route below supplies this handler's storage capability.
 * The requesting principal always comes from the current, private container. */
export async function handleSkillLearning(
  req: IncomingMessage,
  res: ServerResponse,
  settings: typeof skillLearningSettings,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') return reply(res, 405, { error: 'method not allowed' })
  if (req.url?.includes('?')) return reply(res, 400, { error: 'unexpected query parameters' })
  let action: Action | undefined
  if (req.method === 'POST') {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return reply(res, 400, { error: 'expected JSON' })
    }
    let parsed: unknown
    try {
      parsed = await readBoundedJson(req, limits.resolve(bodyLimit), { fatalUtf8: true })
    } catch (err) {
      const oversized = (err as { code?: string } | null)?.code === 'PAYLOAD_TOO_LARGE'
      return reply(res, oversized ? 413 : 400, { error: 'invalid JSON body' })
    }
    if (!validAction(parsed)) return reply(res, 400, { error: 'invalid learning settings' })
    action = parsed
  }
  try {
    const data = action ? await settings(action) : await settings()
    if (Value.Check(schema.response, data)) return reply(res, 200, data)
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    if (code === 'SKILL_LEARNING_CONFLICT') return reply(res, 409, { error: 'learning settings changed' })
    if (code === 'SKILL_LEARNING_INVALID') return reply(res, 400, { error: 'invalid learning settings' })
  }
  reply(res, 500, { error: 'skill learning unavailable' })
}

export const skillLearningRoute = predicateRoute<WorkspaceApiRoutesIo>(
  '/api/skills/lifecycle/settings',
  (req, url) => url.pathname === '/api/skills/lifecycle/settings' && (req.method === 'GET' || req.method === 'POST'),
  (io, req, res, url) => {
    if (!io.checkBridgeBypass(req, url) || req.headers[SKILL_LEARNING_BRIDGE_HEADER] !== 'selfhost') {
      io.sendJson(res, 403, { error: 'forbidden' })
      return true
    }
    void handleSkillLearning(req, res, skillLearningSettings).catch(err => io.sendInternalError(res, err))
    return true
  },
)
