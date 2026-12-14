/**
 * Pure zero-TypeBox, zero-`node:*` types and constants for unified `GET /api/client/bootstrap`
 * (V5 single-trunk multi-client architecture, OCV5-1169 / OCV5-1151).
 *
 * Web / Desktop / Mobile clients import from `@openclaude/protocol/bootstrapTypes` so that
 * `@sinclair/typebox` never enters the first-screen bundle. The TypeBox validation schema lives
 * in `./httpContracts.ts` (`ClientBootstrapResponseSchema`).
 */
import type { ServerFeatures } from './serverFeatures.js'

export const CLIENT_BOOTSTRAP_PROTOCOL_VERSION = 1 as const
export const CLIENT_BOOTSTRAP_MIN_SUPPORTED_PROTOCOL = 1 as const

export const CLIENT_KINDS = ['web', 'desktop', 'mobile'] as const
export type ClientKind = (typeof CLIENT_KINDS)[number]

export const CLIENT_DEPLOY_ENVS = ['prod', 'dogfood', 'staging'] as const
export type ClientDeployEnv = (typeof CLIENT_DEPLOY_ENVS)[number]

export const CLIENT_UPGRADE_POLICIES = ['none', 'recommended', 'required'] as const
export type ClientUpgradePolicy = (typeof CLIENT_UPGRADE_POLICIES)[number]

export const CLIENT_OAUTH_PROVIDERS = ['linuxdo', 'github'] as const
export type ClientOAuthProvider = (typeof CLIENT_OAUTH_PROVIDERS)[number]

export const CLIENT_BOOTSTRAP_HEADERS = {
  clientKind: 'x-openclaude-client-kind',
  clientVersion: 'x-openclaude-client-version',
  protocolVersion: 'x-openclaude-protocol-version',
} as const

export function isClientKind(value: unknown): value is ClientKind {
  return typeof value === 'string' && (CLIENT_KINDS as readonly string[]).includes(value)
}

export function isClientDeployEnv(value: unknown): value is ClientDeployEnv {
  return typeof value === 'string' && (CLIENT_DEPLOY_ENVS as readonly string[]).includes(value)
}

export interface ClientMinVersionSpec {
  desktop?: string
  mobile?: string
  webBuildId?: string
}

export interface ClientCapabilities {
  billingEnabled: boolean
  oauthProviders: ClientOAuthProvider[]
  nativePkceEnabled: boolean
  desktopLocalModeEnabled: boolean
  mobilePushEnabled: boolean
}

export interface ClientAuthBootstrapBlock {
  browserAuthorizePath: string
  browserAuthorizePagePath: string
  supportsLoopbackCallback: boolean
}

export interface ClientDesktopBootstrapBlock {
  registerOrigin: string
  egressOrigin: string
  spkiPin: string
  deviceCaPem: string
  keyringFp: string
  deepLinkScheme?: string
}

export interface ClientBootstrapResponse {
  /** 协议版本协商 */
  protocolVersion: number
  minSupportedProtocol: number
  /** 客户端强制更新门禁（按 clientKind 分发） */
  minClientVersion: ClientMinVersionSpec
  upgradePolicy: ClientUpgradePolicy
  /** 实例环境标识（彻底取代 isSelfhost） */
  deployEnv: ClientDeployEnv
  instanceName: string
  /** 合并原 /api/features 的服务端特性开关 */
  features: ServerFeatures
  /** 实例级能力声明（对应 configRegistry 开关） */
  capabilities: ClientCapabilities
  /** 原生浏览器 PKCE 授权与回调能力声明（增量向后兼容） */
  auth?: ClientAuthBootstrapBlock
  /** Desktop 本地通道引导信息（仅 desktop/assembled 时下发） */
  desktop?: ClientDesktopBootstrapBlock
}
