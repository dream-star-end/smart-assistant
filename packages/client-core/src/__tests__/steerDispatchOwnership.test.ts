import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { clearPendingDispatchForSocket } from '../chat/socketCore/steerDispatchOwnership'
import type { SocketCoreCtx } from '../chat/socketCore/types'

function makeCtx(
  deletePendingDispatch: (
    sessId: string,
    msgId: string,
    opts?: { attempt?: number; idempotencyKey?: string; terminal?: boolean },
  ) => Promise<void>,
): SocketCoreCtx {
  return {
    offlineQueue: [],
    sessions: new Map([
      [
        'sess-1',
        {
          id: 'sess-1',
          messages: [{ id: 'msg-1', role: 'user', text: 'hi', ts: 1, _sendAttempt: 1 }],
        },
      ],
    ]),
    dispatchTimers: new Map(),
    maybePromoteToConnected: () => {},
    deps: {
      deletePendingDispatch,
      persistSession: () => {},
    },
  } as unknown as SocketCoreCtx
}

describe('OCV5-1729: clearPendingDispatchForSocket streaming watermark short-circuit', () => {
  it('calls deletePendingDispatch once across repeated streaming deltas and still forwards higher attempts and terminal upgrades', async () => {
    const calls: Array<{ sessId: string; msgId: string; opts: unknown }> = []
    const ctx = makeCtx(async (sessId, msgId, opts) => {
      calls.push({ sessId, msgId, opts })
    })

    // Repeated delta acknowledgements for the same attempt=1 message
    for (let i = 0; i < 20; i += 1) {
      clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    }
    assert.equal(calls.length, 1, 'repeated streaming deltas must short-circuit in O(1)')
    assert.deepEqual(calls[0], {
      sessId: 'sess-1',
      msgId: 'msg-1',
      opts: { idempotencyKey: undefined, attempt: 1 },
    })

    // Higher attempt must bypass the watermark and advance it
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1', { attempt: 2, idempotencyKey: 'web:msg-1:2' })
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1', { attempt: 2, idempotencyKey: 'web:msg-1:2' })
    assert.equal(calls.length, 2)

    // Terminal upgrade must bypass non-terminal watermark, then subsequent calls short-circuit
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1', { terminal: true })
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1', { terminal: true })
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1', { attempt: 3 })
    assert.equal(calls.length, 3)
  })

  it('reverts the memory watermark if deletePendingDispatch rejects so the next frame retries', async () => {
    let shouldFail = true
    let count = 0
    const ctx = makeCtx(async () => {
      count += 1
      if (shouldFail) {
        shouldFail = false
        throw new Error('idb busy')
      }
    })

    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    assert.equal(count, 1)
    // Wait for rejection rollback microtask
    await new Promise((r) => setTimeout(r, 0))

    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    assert.equal(count, 2, 'next delta retries after prior settlement failure')
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    assert.equal(count, 2, 'subsequent delta short-circuits once settlement succeeds')
  })

  it('replays a coalesced delta/final settlement when an in-flight deletePendingDispatch rejects', async () => {
    let rejectFirst!: (err: Error) => void
    const calls: Array<unknown> = []
    const ctx = makeCtx((_sessId, _msgId, opts) => {
      calls.push(opts)
      if (calls.length === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      return Promise.resolve()
    })

    // First delta launches in-flight delete
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    // Second delta arrives while first is in flight and coalesces
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    assert.equal(calls.length, 1, 'second delta coalesces while first is in flight')

    // First delete rejects -> coalesced settlement must replay automatically and commit
    rejectFirst(new Error('transient idb abort'))
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(calls.length, 2, 'coalesced delta replayed after in-flight rejection')

    // After replay resolves, committed watermark short-circuits further deltas
    await new Promise((r) => setTimeout(r, 0))
    clearPendingDispatchForSocket(ctx, 'sess-1', 'msg-1')
    assert.equal(calls.length, 2, 'committed watermark blocks redundant deltas after replay succeeds')
  })
})
