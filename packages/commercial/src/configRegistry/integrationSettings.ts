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
