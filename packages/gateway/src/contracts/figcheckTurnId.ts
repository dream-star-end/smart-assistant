export const FIGCHECK_TURN_ID_ENV = 'OC_FIGCHECK_TURN_ID'

const TURN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const HEX64 = /^[0-9a-f]{64}$/

/** Always present so a turn with no key clears the previous turn's id. */
export function figcheckTurnIdEnv(turnKey: string | undefined): { OC_FIGCHECK_TURN_ID: string } {
  const id = typeof turnKey === 'string' && HEX64.test(turnKey) ? turnKey : ''
  return { OC_FIGCHECK_TURN_ID: id }
}

export function resolveFigcheckTurnId(env: NodeJS.ProcessEnv): string | null {
  const explicit = env[FIGCHECK_TURN_ID_ENV]?.trim() ?? ''
  if (explicit && TURN_ID_RE.test(explicit)) return explicit
  const meta = env.CLAUDE_CODE_EXTRA_METADATA
  if (typeof meta === 'string' && meta.trim()) {
    try {
      const parsed = JSON.parse(meta) as { oc_turn_key?: unknown }
      if (typeof parsed.oc_turn_key === 'string' && HEX64.test(parsed.oc_turn_key)) {
        return parsed.oc_turn_key
      }
    } catch {
      // Malformed metadata is not a turn id.
    }
  }
  return null
}
