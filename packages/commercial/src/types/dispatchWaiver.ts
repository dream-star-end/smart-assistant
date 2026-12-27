/** Prefix marking a permanently waived Codex journal that can never be reopened. */
export const PERMANENT_CODEX_WAIVER_PREFIX = "permanent_codex_waiver:";

export function permanentCodexWaiverReason(reason: string): string {
  return `${PERMANENT_CODEX_WAIVER_PREFIX}${reason}`.slice(0, 500);
}

export function isPermanentCodexWaiver(reason: unknown): reason is string {
  return typeof reason === "string" && reason.startsWith(PERMANENT_CODEX_WAIVER_PREFIX);
}
