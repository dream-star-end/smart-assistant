// Use the same bounded projection as the gateway, without starting a session.
import { readFileSync } from 'node:fs'
import { buildRollingCheckpointSummary } from '../../packages/gateway/src/sessionCheckpointAnchors.ts'

const tapes = JSON.parse(readFileSync(0, 'utf8'))
const checkpoints = tapes.map(messages => {
  const current = buildRollingCheckpointSummary(messages, '', { mode: 'anchored_v2' })
  const legacy = buildRollingCheckpointSummary(messages, '', { mode: 'legacy_head_tail' })
  return { ...current, legacy: legacy.summary }
})
process.stdout.write(JSON.stringify(checkpoints))
