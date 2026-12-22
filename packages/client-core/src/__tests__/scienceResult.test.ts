import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dispatchOutboundFrame } from '../chat/socketCore/outboundFramePump'
import type { SocketCoreCtx } from '../chat/socketCore/types'
import type { ScienceResultWire } from '../chat/frames'

test('science terminal hints sync only a known origin; they cannot inject a reply or dispatch a turn', () => {
  const synced: string[] = []
  const ctx = {
    sessions: new Map([['origin', {}]]),
    deps: { syncSession: (id: string) => { synced.push(id) } },
  } as unknown as SocketCoreCtx
  const hint: ScienceResultWire = { type: 'sys.science_result', sessionId: 'unknown', jobId: 'job', ts: 1 }
  dispatchOutboundFrame(ctx, hint)
  assert.deepEqual(synced, [])
  dispatchOutboundFrame(ctx, { ...hint, sessionId: 'origin' })
  assert.deepEqual(synced, ['origin'])
})
