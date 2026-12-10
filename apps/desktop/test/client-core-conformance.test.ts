import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type AuthCredentialAdapter,
  type CrossTabSyncAdapter,
  type KeyValueStorageAdapter,
  type RefreshLockAdapter,
  type RuntimeEnvAdapter,
  type SessionStorageAdapter,
  type WebSocketLike,
  createMemoryAuthSession,
} from '@openclaude/client-core'
import { ChatSocketCore } from '@openclaude/client-core/chat/socketCore/chatSocketCore'
import { createDesktopHostAdapters } from '../src/hostAdapters.mjs'

interface ClientHostAdaptersBundle {
  readonly authCredential: AuthCredentialAdapter
  readonly runtimeEnv: RuntimeEnvAdapter
  readonly keyValueStorage: KeyValueStorageAdapter
  readonly refreshLock: RefreshLockAdapter
  readonly crossTabSync: CrossTabSyncAdapter
  readonly sessionStorage: SessionStorageAdapter
}

describe('Desktop @openclaude/client-core 6-adapter strong-type conformance (P1-3C)', () => {
  it('conforms at compile-time and runtime to all 6 ClientHostAdapters and drives ChatSocketCore', async () => {
    const adapters: ClientHostAdaptersBundle = createDesktopHostAdapters({
      clientVersion: '0.5.0-desktop',
      profileId: 'prod',
      userId: 'u-desktop-1',
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
        text: async () => '{"ok":true}',
      }),
      createWebSocket: (): WebSocketLike => ({
        readyState: 1,
        send: () => {},
        close: () => {},
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      }),
    })

    assert.equal(adapters.runtimeEnv.clientKind, 'desktop')
    assert.equal(adapters.authCredential.mode, 'token')
    assert.equal(adapters.crossTabSync.mode, 'memory')
    assert.equal(adapters.sessionStorage.userId, 'u-desktop-1')

    await adapters.keyValueStorage.setItem('window_theme', 'aurora')
    assert.equal(await adapters.keyValueStorage.getItem('window_theme'), 'aurora')

    await adapters.authCredential.setRefreshToken('prod', 'rt-desk', Date.now() + 60_000)
    assert.equal(await adapters.authCredential.getRefreshToken('prod'), 'rt-desk')

    const lockVal = await adapters.refreshLock.withRefreshLock('prod', async () => 'locked-ok')
    assert.equal(lockVal, 'locked-ok')

    const authSession = createMemoryAuthSession(() => {})
    const epoch = authSession.beginIdentity()
    authSession.commitToken(epoch, 'jwt-desk')

    const socket = new ChatSocketCore({
      getToken: () => authSession.snapshot().token,
      getAuthEpoch: () => authSession.snapshot().epoch,
      silentRefresh: async (expectedEpoch) => ({
        kind: 'transient',
        epoch: expectedEpoch,
        retryAfterMs: 500,
      }),
      onAuthExpired: (expectedEpoch) => {
        authSession.expire(expectedEpoch)
      },
      persistPendingDispatch: (sessId, item) =>
        adapters.sessionStorage.putPendingDispatch(sessId, item),
      claimPendingDispatch: (sessId, item, opts) =>
        adapters.sessionStorage.claimPendingDispatch(sessId, item, opts),
      deletePendingDispatch: (sessId, msgId, opts) =>
        adapters.sessionStorage.deletePendingDispatch(sessId, msgId, opts),
      host: {
        runtimeEnv: adapters.runtimeEnv,
        resolveWsUrl: () => 'wss://claudeai.chat/ws/user-chat-bridge',
      },
    })
    socket.start()
    await socket.sendMessage({ sessId: 's-desk-1', agentId: 'main', text: 'ping from desktop' })
    assert.equal(socket.offlineQueue.length, 1)
    socket.stop()
    adapters.crossTabSync.close()
    await adapters.sessionStorage.wipe()
  })
})
