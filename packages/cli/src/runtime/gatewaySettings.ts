/** Process inputs for the CLI. Never pass proxy URLs or a container bearer
 * into the web mounting logic; only the headless decision is relevant there. */
type Env = Readonly<NodeJS.ProcessEnv>

export function gatewayWebLaunch(env: Env = process.env) {
  return {
    OC_RUNTIME_CHANNEL: env.OC_RUNTIME_CHANNEL,
    OC_WEB_DIR: env.OC_WEB_DIR,
    OC_V5_WEB_OVERLAY_ROOT: env.OC_V5_WEB_OVERLAY_ROOT,
    OC_V5_WEB_ASSETS_POOL: env.OC_V5_WEB_ASSETS_POOL,
    get OC_GATEWAY_HEADLESS() {
      return env.OPENCLAUDE_V3_CONTAINER_TOKEN?.trim() || env.OPENCLAUDE_V3_MASTER_BASE_URL?.trim()
        ? '1'
        : env.OC_GATEWAY_HEADLESS
    },
    // The commercial module is imported asynchronously before port resolution.
    get OPENCLAUDE_GATEWAY_PORT() { return env.OPENCLAUDE_GATEWAY_PORT },
  }
}

export function fatalShutdownSetting(env: Env = process.env) {
  return env.OPENCLAUDE_FATAL_SHUTDOWN_TIMEOUT_MS
}

export function hasHttpProxy(env: Env = process.env) {
  return Boolean(env.HTTP_PROXY || env.HTTPS_PROXY || env.http_proxy || env.https_proxy)
}

export function acceptsCommercialTraffic(env: Env = process.env) {
  return env.COMMERCIAL_ENABLED === '1'
}

export function telegramFallbackToken(env: Env = process.env) {
  return env.OPENCLAUDE_TELEGRAM_BOT_TOKEN
}
