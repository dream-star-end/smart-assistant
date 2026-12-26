/** Keep the origin itself untrimmed; the consuming route owns URL validation. */
export function configuredPublicOrigin(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCLAUDE_PUBLIC_ORIGIN ?? "";
}

export function wechatSessionBase(fallback: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCLAUDE_PUBLIC_BASE_URL?.trim() || env.OPENCLAUDE_WEB_BASE_URL?.trim() || fallback;
}
