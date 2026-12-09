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

export {
  MOBILE_AUTH_CALLBACK_URI,
  MOBILE_DEEP_LINK_SCHEME,
  buildMobileRefreshTokenKey,
  createMemoryPreferencesBridge,
  createMemorySecureStorageBridge,
  createMobileAuthCredentialAdapter,
  createMobileCrossTabSyncAdapter,
  createMobileKeyValueStorageAdapter,
  createMobileRefreshLockAdapter,
  createMobileRuntimeEnvAdapter,
  generateMobilePkcePair,
  normalizeMobileOrigin,
  parseMobileAuthCallbackUrl,
  parseMobileRefreshTokenKey,
}

/**
 * Convenience factory assembling all 5 mobile host adapters for Capacitor phase-1 shell.
 */
export function createMobileHostAdapters({
  secureStorageBridge,
  resolveCredentialScope,
  preferencesBridge,
  preferencesNamespace,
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
      bridge: preferencesBridge,
      namespace: preferencesNamespace,
    }),
    refreshLock: createMobileRefreshLockAdapter(),
    crossTabSync: createMobileCrossTabSyncAdapter(),
  }
}
