/** Per-use settings. Do not cache credentials or merge an injected source with process state. */
export function geminiFallbackSetting(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.GEMINI_API_KEY
}

/** Development exception only; URL validation and hostname matching stay in the MCP client. */
export function remoteMcpHttpHosts(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OPENCLAUDE_REMOTE_MCP_ALLOW_HTTP_HOSTS
}

/** Raw candidate only. The HTTP route owns trusted origin selection and validation. */
export function nativeProfileHintBase(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.COMMERCIAL_BASE_URL
}

export function antigravityOauthSecret(env: NodeJS.ProcessEnv = process.env): string {
  return env.OC_ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim() ?? ''
}

export function connectorsRedirectUri(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.OC_CONNECTORS_OAUTH_REDIRECT_URI?.trim()
}

export function telegramAlertSettings(env: NodeJS.ProcessEnv = process.env) {
  return { token: env.ALERT_TG_BOT_TOKEN ?? '', chat: env.ALERT_TG_CHAT ?? '' }
}

export function inboxDeliverySettings(env: NodeJS.ProcessEnv = process.env) {
  return {
    provider: env.RESEND_API_KEY?.trim() ? 'resend' as const : 'stub' as const,
    enabled: env.COMMERCIAL_INBOX_EMAIL_DISABLED !== '1',
  }
}

export function lowBalanceMailSettings(env: NodeJS.ProcessEnv = process.env) {
  return { resendKey: env.RESEND_API_KEY?.trim(), mailFrom: env.MAIL_FROM?.trim() || 'auth@claudeai.chat' }
}

/** Retain the original source, but only inspect the fallback after the pool lookup. */
export function openAiFallbackReader(env: NodeJS.ProcessEnv = process.env): () => string | undefined {
  return () => env.OPENAI_API_KEY
}

export function miniMaxMediaSources(env: NodeJS.ProcessEnv = process.env) {
  return {
    get MINIMAX_MEDIA_KEY_FILE() { return env.MINIMAX_MEDIA_KEY_FILE },
    get MINIMAX_TOKEN_PLAN_KEY() { return env.MINIMAX_TOKEN_PLAN_KEY },
  }
}
