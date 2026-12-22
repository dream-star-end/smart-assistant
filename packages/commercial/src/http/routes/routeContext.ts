/**
 * Pure leaf types shared across commercial HTTP handlers, proxies, and route tables.
 *
 * Intentionally has ZERO imports from `http/handlers.ts`, `http/router.ts`,
 * `http/routes/shared.ts`, or sibling route modules so every HTTP module can
 * depend downward on these primitives without forming import cycles.
 */
import type Docker from 'dockerode'
import type { LifecycleLogger, ProvisionContainerOptions } from '../../agent/index.js'
import type { V3ContainerStatus } from '../../agent-sandbox/v3supervisor.js'
import type { ColdVolumeFileRehydrator } from '../../agent-sandbox/coldVolumeFiles.js'
import type { Logger } from '../../logging/logger.js'
import type { ContainerInternalClientDeps } from '../containerInternalClient.js'
import type { OfficePreviewRouteDeps } from '../officePreviewRoutes.js'

export type AuthenticatedHttpUser = {
  id: string
  role: 'user' | 'admin'
}

export interface RequestContext {
  requestId: string
  clientIp: string
  authBoundIp: string
  userAgent: string | null
  log: Logger
}

/**
 * HTTP handler 需要的 agent 运行时依赖。gateway 装配时若所有 env 到位就填完整,
 * 否则传 undefined(handler 返 503)。
 */
export interface AgentHttpDeps {
  /** dockerode 实例(provisionContainer / lifecycle 共用) */
  docker: Docker
  /** 容器镜像(AGENT_IMAGE) */
  image: string
  /** agent 专用 bridge 网络名(AGENT_NETWORK,带白名单校验见 config.ts) */
  network: string
  /** 透明代理 URL(AGENT_PROXY_URL) */
  proxyUrl: string
  /** seccomp profile JSON 内容(非路径,启动时 readFile) */
  seccompProfileJson: string
  /** RPC socket host 父目录(绝对路径,启动时自愈 mkdirSync) */
  rpcSocketHostDir: string
  /** 资源限制覆盖(可选) */
  limits?: ProvisionContainerOptions['limits']
  /** 额外 env 注入给容器(可选) */
  extraEnv?: ProvisionContainerOptions['extraEnv']
  /** 订阅价(单位:分),未传 → 默认 2900 (¥29) */
  priceCredits?: bigint
  /** 订阅时长(天),未传 → 默认 30 */
  durationDays?: number
  /** 日志(测试/观测) */
  logger?: LifecycleLogger
}

export interface CommercialOfficePreviewDeps extends Omit<OfficePreviewRouteDeps, 'jwtSecret'> {
  skipDbActiveCheck?: boolean
  containerClientOverrides?: Partial<ContainerInternalClientDeps>
  coldFileRehydrator?: ColdVolumeFileRehydrator | null
}

export interface CommercialSwarmCommandDeps {
  /** Test seam: override session ownership lookup ('owner' | 'forbidden' | 'not_found'). */
  verifySessionOwnership?: (
    userId: string,
    sessionId: string,
  ) => Promise<'owner' | 'forbidden' | 'not_found'>
  /** Test seam: override container internal client (e.g., loopback test container). */
  containerClientOverrides?: Partial<ContainerInternalClientDeps>
  /** Test seam: skip DB active account check in unit tests without PG. */
  skipDbActiveCheck?: boolean
}

export interface CommercialSessionBackgroundTasksDeps {
  /** Test seam: override PG session ownership lookup ('owner' | 'forbidden' | 'not_found'). */
  verifySessionOwnership?: (
    userId: string,
    sessionId: string,
  ) => Promise<'owner' | 'forbidden' | 'not_found'>
  /** Test seam: override container status lookup without PG/Docker. */
  getContainerStatus?: (uid: number) => Promise<V3ContainerStatus | null>
  /** Test seam: override container internal client (e.g., loopback test container). */
  containerClientOverrides?: Partial<ContainerInternalClientDeps>
  /** Test seam: skip DB active account check in unit tests without PG. */
  skipDbActiveCheck?: boolean
  /** Test seam: override `delegateInflightSurfaceAdvertised()`. */
  isInflightSurfaceAdvertised?: () => boolean
}

export interface CommercialWebhookIngressDeps {
  /** Test seam: override container internal client (e.g. fake container HTTP / tunnel). */
  containerClientOverrides?: Partial<ContainerInternalClientDeps>
}
