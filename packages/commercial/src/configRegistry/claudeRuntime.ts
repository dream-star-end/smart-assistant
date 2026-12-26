/** Runtime identity settings only: no network probes, credentials or account selection. */
export function egressIdentityGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OC_CLAUDE_EGRESS_IDENTITY_GUARD !== "0";
}

export function pinnedEgressIp(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.OC_CLAUDE_EGRESS_PINNED_IP?.trim() || null;
}

export function pinnedEgressCountry(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.OC_CLAUDE_EGRESS_PINNED_COUNTRY?.trim() || null;
}

export function cliVersionForOAuth(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENCLAUDE_CC_VERSION_FOR_OAUTH || "2.1.888";
}

export function isOfficialClaudeCodeEnabled(): boolean {
  return process.env.OC_CCB_OFFICIAL_CC === '1'
}
