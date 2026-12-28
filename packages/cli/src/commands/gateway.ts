import {
  acceptsCommercialTraffic,
  fatalShutdownSetting,
  gatewayWebLaunch,
  hasHttpProxy,
  telegramFallbackToken,
} from '../runtime/gatewaySettings.js'
import { installGatewayHttpProxy } from '../runtime/gatewayTransport.js'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type CommercialHook,
  type Gateway,
  log,
  prepareGateway,
  readV3WechatOutboundConfig,
} from '@openclaude/gateway/launch'
import { resolveV5WebAssetsPool, resolveV5WebRoot } from '@openclaude/gateway/web-assets'
import type { ChannelAdapter } from '@openclaude/plugin-sdk'
import { type OpenClaudeConfig, readAgentsConfig, readConfig } from '@openclaude/storage'

/** Resolve effective gateway listen port honoring OPENCLAUDE_GATEWAY_PORT override (dual-slot A=18791/B=18795). */
export function resolveEffectiveGatewayPort(
  configPort: number,
  env: Readonly<Record<string, string | undefined>>,
): number {
  const trimmed = String(env.OPENCLAUDE_GATEWAY_PORT ?? '').trim()
  if (!trimmed || !/^[0-9]+$/.test(trimmed)) return configPort
  const parsed = Number(trimmed)
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : configPort
}

export interface GatewayCmdOptions {
  dev?: boolean
  webDir?: string
}

export interface GatewayStaticOptions {
  webRoot: string | undefined
  staticMode: 'vanilla' | 'spa'
  webAssetsPool: string | undefined
  webRootReason: string
  webRootOverlay: boolean
}

/**
 * Resolve static web asset mounting for gateway startup (OCV5-928):
 * - Explicit `opts.webDir` / `OC_WEB_DIR` always wins.
 * - V5 headless containers (`OPENCLAUDE_V3_CONTAINER_TOKEN` / `OPENCLAUDE_V3_MASTER_BASE_URL` /
 *   `OC_GATEWAY_HEADLESS=1`) skip static web mounting by default.
 * - V5 master (`OC_RUNTIME_CHANNEL=v5`) serves `packages/web-react/dist` (or overlay) in `spa` mode.
 * - Legacy `packages/web` has been removed; non-V5 default mode disables static web mounting
 *   unless `--web-dir` or `OC_WEB_DIR` is explicitly provided.
 */
export function resolveGatewayStaticOptions(
  opts: Pick<GatewayCmdOptions, 'webDir'>,
  env: Readonly<Record<string, string | undefined>>,
  here: string,
): GatewayStaticOptions {
  const isV5Channel = (env.OC_RUNTIME_CHANNEL?.trim() || 'v3') === 'v5'
  const staticMode: 'vanilla' | 'spa' = isV5Channel ? 'spa' : 'vanilla'
  const explicitWebDir = opts.webDir?.trim() || env.OC_WEB_DIR?.trim() || ''
  if (explicitWebDir) {
    return {
      webRoot: resolve(explicitWebDir),
      staticMode,
      webAssetsPool: isV5Channel ? resolveV5WebAssetsPool(env.OC_V5_WEB_ASSETS_POOL) : undefined,
      webRootReason: 'explicit webDir',
      webRootOverlay: false,
    }
  }

  const isContainerHeadless = Boolean(
    env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim() ||
      env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim() ||
      env.OC_GATEWAY_HEADLESS === '1',
  )
  if (isContainerHeadless) {
    return {
      webRoot: undefined,
      staticMode,
      webAssetsPool: undefined,
      webRootReason: 'headless container (no static mount)',
      webRootOverlay: false,
    }
  }

  if (isV5Channel) {
    const decision = resolveV5WebRoot({
      releaseDist: resolve(here, '../../../web-react/dist'),
      releaseRoot: resolve(here, '../../../..'),
      overlayRoot: env.OC_V5_WEB_OVERLAY_ROOT,
    })
    return {
      webRoot: decision.webRoot,
      staticMode: 'spa',
      webAssetsPool: resolveV5WebAssetsPool(env.OC_V5_WEB_ASSETS_POOL),
      webRootReason: decision.reason,
      webRootOverlay: decision.overlay,
    }
  }

  return {
    webRoot: undefined,
    staticMode: 'vanilla',
    webAssetsPool: undefined,
    webRootReason: 'disabled (legacy packages/web removed; pass --web-dir or OC_WEB_DIR)',
    webRootOverlay: false,
  }
}

type ChannelFactory = (deps: { config: OpenClaudeConfig }) => ChannelAdapter

// Role and commercial registration are independent. A partially configured
// container is not a worker; an explicit worker may also host commercial hooks.
async function loadGatewayRole() {
  const outbound = readV3WechatOutboundConfig()
  if (!outbound) {
    const { gatewayRuntime } = await import('@openclaude/gateway/embedded')
    return { create: await prepareGateway(gatewayRuntime), wireOutbound: undefined }
  }

  const { gatewayRuntime, makeV3WechatOutboundAdapter, makeV3QqbotOutboundAdapter } =
    await import('@openclaude/gateway/worker')
  return {
    create: await prepareGateway(gatewayRuntime),
    wireOutbound(factories: ChannelFactory[]) {
      // Keep the endpoint in the two factories, not in the web or commercial options.
      factories.push(() => makeV3WechatOutboundAdapter({ config: outbound }))
      factories.push(() => makeV3QqbotOutboundAdapter({ config: outbound }))
      console.log('[cli] v3 wechat outbound adapter wired (container mode)')
      console.log('[cli] v3 qqbot outbound adapter wired (container mode)')
    },
  }
}

// Register before constructing WeChat: inbound traffic must never escape the
// broker into a personal session. Standalone launches do not load commercial.
async function registerLaunchHooks(
  webDistDir: string | undefined,
  effectivePort: () => number,
): Promise<CommercialHook | undefined> {
  if (!acceptsCommercialTraffic()) return undefined
  try {
    const { registerCommercial } = await import('@openclaude/commercial/registration')
    // Read the live slot override after module loading, not at CLI parse time.
    const commercial = await registerCommercial(null, { webDistDir, gatewayPort: effectivePort() })
    console.log('[cli] commercial module registered (v3 mode)')
    return commercial
  } catch (err) {
    console.error('[cli] COMMERCIAL_ENABLED=1 但 registerCommercial 失败:', err)
    process.exit(1)
  }
}

async function configuredChannelFactories(
  channels: OpenClaudeConfig['channels'],
  commercial: Pick<CommercialHook, 'wechatBroker'> | undefined,
): Promise<ChannelFactory[]> {
  const channelFactories: ChannelFactory[] = []
  // WeChat (iLink): enabled when channels.wechat.enabled = true.
  // Bindings are per-user and live in the wechat_bindings table — no static
  // config token. The manager picks them up on init() + reconcile interval.
  //
  // P1.7 slice 7c — commercial.wechatBroker 存在时,把 broker.onInbound 作为
  // override hook 注入 manager;由 broker 接管 inbound 并按 wsess-* 命名空间
  // 走自己的 dispatcher → container 链路。broker 未启用(WECHAT_BROKER_ENABLED!=1
  // / personal / commercial 未挂)时 override 为 undefined,manager 走 legacy
  // ctx.dispatch 原路径,行为不变。
  const wxCfg = channels.wechat
  if (wxCfg?.enabled) {
    try {
      const mod = await import('@openclaude/channel-wechat')
      const broker = commercial?.wechatBroker
      channelFactories.push(() =>
        mod.wechatChannelFactory({
          onInboundOverride: broker ? (evt) => broker.onInbound(evt) : undefined,
        }),
      )
      console.log(
        broker
          ? '[cli] wechat (iLink) channel wired up (broker override active)'
          : '[cli] wechat (iLink) channel wired up',
      )
    } catch (err) {
      console.error('[cli] failed to load @openclaude/channel-wechat:', err)
    }
  }

  // Telegram (optional): enabled when channels.telegram.enabled = true AND token is provided
  // Legacy profiles may supply the inline token and mention preference.
  const tgCfg: (NonNullable<OpenClaudeConfig['channels']['telegram']> & {
    botToken?: string
    mentionRequired?: boolean
  }) | undefined = channels.telegram
  if (tgCfg?.enabled) {
    const token = tgCfg.botToken || telegramFallbackToken()
    if (!token) {
      console.warn(
        '[cli] telegram channel is enabled but no botToken found; skip. Run `openclaude pairing telegram add <token>` first.',
      )
    } else {
      try {
        const mod = await import('@openclaude/channel-telegram')
        channelFactories.push(() =>
          mod.telegramChannelFactory({
            botToken: token,
            mentionRequired: tgCfg.mentionRequired !== false,
          }),
        )
        console.log('[cli] telegram channel wired up')
      } catch (err) {
        console.error('[cli] failed to load @openclaude/channel-telegram:', err)
      }
    }
  }
  return channelFactories
}

function installEmergencyHandlers(currentGateway: () => Pick<Gateway, 'shutdown'> | null): void {
  let emergencyActive = false

  // Hard-deadline for emergency shutdown. Clamped to [500ms, 30s].
  const rawTimeout = Number(fatalShutdownSetting())
  const fatalShutdownTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0
      ? Math.min(Math.max(rawTimeout, 500), 30_000)
      : 3_000

  // Fatal crash handler: structured log, best-effort graceful shutdown, then exit(1).
  // A hard-deadline timer guarantees we exit even if shutdown hangs.
  const emergencyExit = (
    kind: 'uncaughtException' | 'unhandledRejection',
    err: unknown,
  ): void => {
    // Ensure any natural event-loop drain after this point yields exit code 1.
    process.exitCode = 1

    if (emergencyActive) {
      try {
        log.error(`additional ${kind} during emergency shutdown`, undefined, err)
      } catch {
        console.error(`[FATAL] additional ${kind} during emergency shutdown:`, err)
      }
      process.exit(1)
    }
    emergencyActive = true
    try {
      log.error(`fatal ${kind}`, undefined, err)
    } catch {
      console.error(`[FATAL] ${kind}:`, err)
    }
    // Hard deadline so we never hang if shutdown misbehaves. Intentionally
    // NOT unref'd: we want this timer to keep the event loop alive so the
    // fatal exit(1) actually fires even if all other handles closed.
    setTimeout(() => {
      try {
        log.error('emergency shutdown timeout, force exit')
      } catch {
        console.error('[FATAL] emergency shutdown timeout, force exit')
      }
      process.exit(1)
    }, fatalShutdownTimeoutMs)

    const finish = () => process.exit(1)
    const g = currentGateway()
    if (g) {
      // exit=false so we control the final exit code (1, not 0)
      g.shutdown(false)
        .catch((shutdownErr) => {
          try {
            log.error('error during emergency shutdown', undefined, shutdownErr)
          } catch {}
        })
        .finally(finish)
    } else {
      finish()
    }
  }

  // Install handlers BEFORE any async work so bootstrap failures are caught too
  process.on('uncaughtException', (err) => emergencyExit('uncaughtException', err))
  process.on('unhandledRejection', (reason) => emergencyExit('unhandledRejection', reason))
}

export async function gatewayCmd(opts: GatewayCmdOptions = {}): Promise<void> {
  let gw: Gateway | null = null
  installEmergencyHandlers(() => gw)

  // The selected entry installs gateway ports before any commercial bootstrap.
  const role = await loadGatewayRole()
  if (hasHttpProxy()) {
    await installGatewayHttpProxy()
    log.info('gateway: routing fetch via HTTP_PROXY (EnvHttpProxyAgent)')
  }

  const config = await readConfig()
  if (!config) {
    console.error('未找到配置。请先运行 `openclaude onboard`')
    process.exit(1)
  }
  const agentsConfig = await readAgentsConfig()
  const here = fileURLToPath(new URL('.', import.meta.url))
  // 静态与商业端口 env 决策共用这一次读取。
  const v5WebEnv = gatewayWebLaunch()
  const {
    webRoot,
    staticMode,
    webAssetsPool,
    webRootReason,
    webRootOverlay,
  } = resolveGatewayStaticOptions(opts, v5WebEnv, here)
  if (webRoot) {
    log.info(`gateway: web root ${webRootOverlay ? 'overlay' : 'release'} (${webRootReason})`)
    if (webAssetsPool) log.info(`gateway: /assets fallback pool ${webAssetsPool}`)
  } else {
    log.info(`gateway: static web disabled (${webRootReason})`)
  }

  const commercial = await registerLaunchHooks(
    staticMode === 'spa' ? webRoot : undefined,
    () => resolveEffectiveGatewayPort(config.gateway.port, v5WebEnv),
  )
  const channelFactories = await configuredChannelFactories(config.channels, commercial)
  role.wireOutbound?.(channelFactories)

  gw = role.create({ config, agentsConfig, webRoot, staticMode, webAssetsPool, channelFactories, commercial })
  await gw.start()
}
