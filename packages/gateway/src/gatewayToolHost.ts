import { dispatchLocalRelay } from './v3LocalRelayBindings.js'
import { handleQmdEmbedLocal, QMD_EMBED_LOCAL_MAX_BODY_BYTES, type QmdEmbedLocalRequest } from './qmdEmbedLocal.js'
import {
  handleMemoryDecideLocal,
  handleMemoryEmbedLocal,
  MEMORY_DECIDE_LOCAL_MAX_BODY_BYTES,
  MEMORY_EMBED_LOCAL_MAX_BODY_BYTES,
  type MemoryManagedLocalRequest,
} from './memoryManagedLocal.js'
import { stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { disposeStandbyCc5ToolHostPool, prewarmStandbyCc5ToolHost } from './cc5ToolHost.js'
import type { DelegateRuntimeHost } from './delegate/runtimeTypes.js'
import { observeNativeDelegation } from './engine/nativeDelegation.js'
import { CC5_AUTHORITY_KEYRING_FILE } from './execEnv/remoteToolPrimitives.js'
import { hasContainerCatalogEnv } from './gatewayRuntimeSettings.js'
import type { Logger } from './logger.js'
import { bindNativeHookAdmission } from './nativeHookAdmission.js'
import {
  createGatewayToolBrokerRuntime,
  type GatewayToolBrokerRuntime,
  type GatewayToolBrokerRuntimeOptions,
} from './remoteSwarmLocal.js'
import { handleSystemHelpLocal } from './systemHelpHttp.js'
import {
  activeSystemHelpAttemptBinding,
  activeSystemHelpAttemptContextFile,
  getSystemHelpRelay,
  installSystemHelpRelay,
} from './systemHelpRelay.js'

type BrokerInputs = Pick<GatewayToolBrokerRuntimeOptions, 'baselineSkillsDir' | 'defaultMainModel'> &
  Required<Pick<GatewayToolBrokerRuntimeOptions,
    'homeDir' | 'approvalBridge' | 'resolveGatewayPort' | 'resolveGatewayPortAuthority' | 'log'>>

/** One binding per gateway, not a global relay or broker. Help can exist
 * without a self-host broker; attempts always resolve against the live
 * session manager. The caller owns the opt-in gate and runtime lifetime. */
export function bindGatewayTools(
  host: DelegateRuntimeHost,
  sessions: () => object,
  logger: () => Pick<Logger, 'warn'>,
) {
  installSystemHelpRelay(sessions())
  return {
    dispatchLocalRelay,
    embedQuery(input: Pick<QmdEmbedLocalRequest, 'method' | 'authorized' | 'remoteAddress'>, read: (limit: number) => Promise<string>) {
      return handleQmdEmbedLocal({ ...input, readBody: () => read(QMD_EMBED_LOCAL_MAX_BODY_BYTES) })
    },
    memoryEmbedLocal(input: Pick<MemoryManagedLocalRequest, 'method' | 'authorized' | 'remoteAddress'>, read: (limit: number) => Promise<string>) {
      return handleMemoryEmbedLocal({ ...input, readBody: () => read(MEMORY_EMBED_LOCAL_MAX_BODY_BYTES) })
    },
    memoryDecideLocal(input: Pick<MemoryManagedLocalRequest, 'method' | 'authorized' | 'remoteAddress'>, read: (limit: number) => Promise<string>) {
      return handleMemoryDecideLocal({ ...input, readBody: () => read(MEMORY_DECIDE_LOCAL_MAX_BODY_BYTES) })
    },
    // Only load the container tool adapter after this request passes both bridge checks.
    handleCodexNative: (req: IncomingMessage, res: ServerResponse) =>
      import('./codexNativeHandler.js').then(({ handleCodexNative }) => handleCodexNative(req, res)),
    hasSystemHelpRelay: () => Boolean(getSystemHelpRelay(sessions())),
    handleSystemHelp: (req: IncomingMessage, res: ServerResponse) =>
      handleSystemHelpLocal(req, res, getSystemHelpRelay(sessions())),

    createBroker(options: BrokerInputs): GatewayToolBrokerRuntime {
      return createGatewayToolBrokerRuntime({
        ...options,
        bindNativeAdmission: observeNativeDelegation()
          ? key => bindNativeHookAdmission(host, key) : undefined,
        resolveSystemHelpAttempt: key => activeSystemHelpAttemptBinding(sessions(), key),
        resolveSystemHelpContextFile: key => activeSystemHelpAttemptContextFile(sessions(), key),
        registerAntigravityHook: true,
        registerEfficiencyHook: true,
        registerRemoteLaneBroker: true,
      })
    },

    prewarmStandbyIfContainer(homeDir: string): void {
      if (!hasContainerCatalogEnv()) return
      const executionRoot = join(homeDir, '.cc5-native-tools')
      void stat(CC5_AUTHORITY_KEYRING_FILE)
        .then(() => prewarmStandbyCc5ToolHost(executionRoot))
        .catch((err) => {
          const code = (err as NodeJS.ErrnoException | undefined)?.code
          if (code !== 'ENOENT' && code !== 'EACCES') {
            logger().warn('standby cc5 toolhost prewarm failed', undefined, err)
          }
        })
    },

    disposeStandby(): Promise<void> {
      return disposeStandbyCc5ToolHostPool().catch((err) => {
        logger().warn('standby cc5 toolhost dispose failed', undefined, err)
      })
    },
  }
}
