import assert from 'node:assert/strict'
import { it } from 'node:test'
import { settleTurnStopSettlement } from '../chat/controlReceipts'
import type { StoredPendingControl, StoredSession } from '../chat/sessionStoreTypes'
import { ChatSocketCore } from '../chat/socketCore/chatSocketCore'
import { applyControlReceiptFrame } from '../chat/socketCore/controlAndOfflineQueue'

const peer = { id: 's', kind: 'dm' } as const

function snapshot(controlId: string): StoredSession {
  const stop: StoredPendingControl = {
    kind: 'control', controlKind: 'stop', controlId, sessId: peer.id, clientMessageId: 'm1',
    attempt: 0, enqueuedAt: 1, agentId: 'main',
    payload: {
      type: 'inbound.control.stop', controlId, clientMessageId: 'm1',
      channel: 'webchat', agentId: 'main', peer,
    },
  }
  return { id: peer.id, title: 'chat', createdAt: 0, lastAt: 0, agentId: 'main', messages: [], _pendingControls: [stop] }
}

for (const source of ['receipt', 'final'] as const) {
  it(`a delayed journal read must not resurrect a stop settled by ${source} or clear the next turn`, t => {
    const socket = new ChatSocketCore({
      getToken: () => '', getAuthEpoch: () => 1, onAuthExpired: () => {},
      silentRefresh: async epoch => ({ kind: 'transient', epoch, retryAfterMs: 500 }),
      deletePendingControl: async () => { throw new Error('storage transaction aborted') },
    })
    t.after(() => socket.stop())
    const controlId = 'control:stop:m1'
    const stored = snapshot(controlId)
    socket.loadStored(stored)
    const session = socket.sessions.get(peer.id)!
    const frame = {
      type: 'outbound.control.receipt', controlKind: 'stop', peer, clientMessageId: 'm1', controlId,
    } as const
    for (const status of ['persisted', 'applied'] as const) {
      applyControlReceiptFrame(socket, { ...frame, status })
      assert.equal(session._recoveryStatus?.kind, 'stopping')
    }
    applyControlReceiptFrame(socket, { ...frame, clientMessageId: 'different', status: 'terminal' })
    assert.equal(socket.controlQueue.length, 1)
    if (source === 'receipt') {
      applyControlReceiptFrame(socket, { ...frame, status: 'terminal' })
    } else {
      settleTurnStopSettlement(session, 'm1', (id, status) => socket.settleControl(id, status))
    }
    assert.equal(socket.controlQueue.length, 0)
    session._sendingInFlight = true
    session._activeClientMessageId = 'm2'
    socket.loadStored(stored)
    assert.equal(socket.controlQueue.length, 0)
    assert.equal(session._activeClientMessageId, 'm2')
    assert.equal(session._stopSettlement, undefined)
    applyControlReceiptFrame(socket, { ...frame, status: 'terminal' })
    assert.equal(session._activeClientMessageId, 'm2')

    session._activeClientMessageId = 'm1'
    const retryId = 'control:stop:m1:attempt:2'
    socket.loadStored(snapshot(retryId))
    assert.deepEqual(socket.controlQueue.map(x => x.controlId), [retryId])
  })
}
