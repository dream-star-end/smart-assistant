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
import { createMobileHostAdapters } from '../src/index.mjs'

interface ClientHostAdaptersBundle {
  readonly authCredential: AuthCredentialAdapter
  readonly runtimeEnv: RuntimeEnvAdapter
  readonly keyValueStorage: KeyValueStorageAdapter
  readonly refreshLock: RefreshLockAdapter
  readonly crossTabSync: CrossTabSyncAdapter
  readonly sessionStorage: SessionStorageAdapter
}

describe('Mobile @openclaude/client-core 6-adapter strong-type conformance (P1-3C)', () => {
  it('conforms at compile-time and runtime to all 6 ClientHostAdapters and drives ChatSocketCore', async () => {
    const raw = createMobileHostAdapters({
      clientVersion: '0.1.0-mobile',
      profileId: 'prod',
      userId: 'u-mobile-1',
      resolveCredentialScope: (profileId: string) => ({
        profileId,
        origin: 'https://claudeai.chat',
        userId: 'u-mobile-1',
      }),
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

    const adapters: ClientHostAdaptersBundle = raw
    assert.equal(adapters.runtimeEnv.clientKind, 'mobile')
    assert.equal(adapters.authCredential.mode, 'token')
    assert.equal(adapters.crossTabSync.mode, 'noop')
    assert.equal(adapters.sessionStorage.userId, 'u-mobile-1')

    await adapters.keyValueStorage.setItem('theme', 'dark')
    assert.equal(await adapters.keyValueStorage.getItem('theme'), 'dark')

    await adapters.authCredential.setRefreshToken('prod', 'rt-mob', Date.now() + 60_000)
    assert.equal(await adapters.authCredential.getRefreshToken('prod'), 'rt-mob')

    const authSession = createMemoryAuthSession(() => {})
    const epoch = authSession.beginIdentity()
    authSession.commitToken(epoch, 'jwt-mob')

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
    await socket.sendMessage({ sessId: 's-mob-1', agentId: 'main', text: 'ping from mobile' })
    assert.equal(socket.offlineQueue.length, 1)
    socket.stop()
    await adapters.sessionStorage.wipe()
  })
})
