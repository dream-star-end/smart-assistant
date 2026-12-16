import {
  buildMobileRefreshTokenKey,
  createMemorySecureStorageBridge,
  createMobileAuthCredentialAdapter,
  normalizeMobileOrigin,
  parseMobileRefreshTokenKey,
} from './adapters/mobileAuthCredential.mjs'
import { createMobileCrossTabSyncAdapter } from './adapters/mobileCrossTabSync.mjs'
import {
  createMemoryPreferencesBridge,
  createMobileKeyValueStorageAdapter,
} from './adapters/mobileKeyValueStorage.mjs'
import { createMobileRefreshLockAdapter } from './adapters/mobileRefreshLock.mjs'
import {
  MOBILE_AUTH_CALLBACK_URI,
  MOBILE_DEEP_LINK_SCHEME,
  createMobileRuntimeEnvAdapter,
  generateMobilePkcePair,
  parseMobileAuthCallbackUrl,
} from './adapters/mobileRuntimeEnv.mjs'
import {
  DEFAULT_MOBILE_DISPATCH_LEASE_TTL_MS,
  DEFAULT_MOBILE_MAX_MESSAGES_PER_SESSION,
  DEFAULT_MOBILE_MAX_PAYLOAD_BYTES,
  DEFAULT_MOBILE_MAX_SESSIONS,
  MOBILE_SESSION_SCHEMA_VERSION,
  buildMobileDispatchStoreKey,
  buildMobileSessionStoreKey,
  createMobileSessionStorageAdapter,
} from './sessionStorageAdapter.mjs'

export {
  DEFAULT_MOBILE_DISPATCH_LEASE_TTL_MS,
  DEFAULT_MOBILE_MAX_MESSAGES_PER_SESSION,
  DEFAULT_MOBILE_MAX_PAYLOAD_BYTES,
  DEFAULT_MOBILE_MAX_SESSIONS,
  MOBILE_AUTH_CALLBACK_URI,
  MOBILE_DEEP_LINK_SCHEME,
  MOBILE_SESSION_SCHEMA_VERSION,
  buildMobileDispatchStoreKey,
  buildMobileRefreshTokenKey,
  buildMobileSessionStoreKey,
  createMemoryPreferencesBridge,
  createMemorySecureStorageBridge,
  createMobileAuthCredentialAdapter,
  createMobileCrossTabSyncAdapter,
  createMobileKeyValueStorageAdapter,
  createMobileRefreshLockAdapter,
  createMobileRuntimeEnvAdapter,
  createMobileSessionStorageAdapter,
  generateMobilePkcePair,
  normalizeMobileOrigin,
  parseMobileAuthCallbackUrl,
  parseMobileRefreshTokenKey,
}

/**
 * Convenience factory assembling all 6 `@openclaude/client-core` ClientHostAdapters
 * (`authCredential`, `runtimeEnv`, `keyValueStorage`, `refreshLock`, `crossTabSync`, `sessionStorage`)
 * for the Capacitor mobile host.
 *
 * @param {{
 *   secureStorageBridge?: any,
 *   resolveCredentialScope?: (profileId: string) => { profileId?: string, origin: string, userId: string },
 *   preferencesBridge?: any,
 *   preferencesNamespace?: string,
 *   sessionStorageBridge?: any,
 *   profileId?: string,
 *   userId?: string,
 *   sessionStorageOptions?: Record<string, any>,
 *   appPlugin?: any,
 *   browserPlugin?: any,
 *   networkPlugin?: any,
 *   clientVersion?: string,
 *   clientBuildId?: string,
 *   platform?: string,
 *   fetchImpl?: (input: string, init?: any) => Promise<any>,
 *   createWebSocket?: (url: string, protocols?: string[]) => any,
 *   now?: () => number,
 * }} [options]
 */
export function createMobileHostAdapters({
  secureStorageBridge,
  resolveCredentialScope,
  preferencesBridge,
  preferencesNamespace,
  sessionStorageBridge,
  profileId = 'prod',
  userId = 'anonymous',
  sessionStorageOptions,
  appPlugin,
  browserPlugin,
  networkPlugin,
  clientVersion,
  clientBuildId,
  platform,
  fetchImpl,
  createWebSocket,
  now,
} = {}) {
  const sharedPreferences = preferencesBridge ?? createMemoryPreferencesBridge()
  const sharedSessionBridge = sessionStorageBridge ?? sharedPreferences
  return {
    authCredential: createMobileAuthCredentialAdapter({
      bridge: secureStorageBridge,
      resolveScope: resolveCredentialScope,
      now,
    }),
    runtimeEnv: createMobileRuntimeEnvAdapter({
      clientVersion,
      clientBuildId,
      platform,
      appPlugin,
      browserPlugin,
      networkPlugin,
      fetchImpl,
      createWebSocket,
    }),
    keyValueStorage: createMobileKeyValueStorageAdapter({
      bridge: sharedPreferences,
      namespace: preferencesNamespace,
    }),
    refreshLock: createMobileRefreshLockAdapter(),
    crossTabSync: createMobileCrossTabSyncAdapter(),
    sessionStorage: createMobileSessionStorageAdapter({
      profileId,
      userId,
      bridge: sharedSessionBridge,
      now,
      ...sessionStorageOptions,
    }),
    createSessionStorage(scopedUserId, overrides = {}) {
      return createMobileSessionStorageAdapter({
        profileId: overrides.profileId ?? profileId,
        userId: scopedUserId,
        bridge: overrides.bridge ?? sharedSessionBridge,
        now,
        ...sessionStorageOptions,
        ...overrides,
      })
    },
  }
}

/**
 * Lazy entry to `@openclaude/client-core`-backed Mobile Pending Decisions runtime.
 * Kept dynamic so pure-Node adapter checks stay zero-TS while tsx/Capacitor runtimes load directly.
 */
export async function loadMobilePendingDecisionsModule() {
  return import('./pendingDecisionsRuntime.mjs')
}

export async function createMobilePendingDecisionsRuntime(options) {
  const { createMobilePendingDecisionsRuntime: createRuntime } = await import(
    './pendingDecisionsRuntime.mjs'
  )
  return createRuntime(options)
}

