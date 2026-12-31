// A process-local rollback or trial only. Never populated from chat, project
// content, or model output. No optional experiment is implicit in "all".
const defaults = {
  memory53Ranking: true,
  memory53Wake: true,
  memory53Methods: true,
  decisions: true,
  projectState: true,
  toolClaims: true,
  accounting: true,
  freezeRefresh: true,
  toolReplay: false,
  recallFill: false,
  compactGuide: false,
} as const

export type ContextFeature = keyof typeof defaults

/** Named overrides, e.g. toolReplay=on,compactGuide=off. Malformed or
 * ambiguous values for a feature restore its baseline, never enable a trial. */
export function resolveContextFeature(name: ContextFeature, raw: string | undefined): boolean {
  if (!raw || raw.length > 512) return defaults[name]
  let selected: boolean | undefined
  for (const part of raw.split(',')) {
    const [key, value, ...extra] = part.trim().split('=')
    if (key?.trim() !== name) continue
    if (selected !== undefined || extra.length || !['on', 'off'].includes(value?.trim() ?? '')) {
      return defaults[name]
    }
    selected = value?.trim() === 'on'
  }
  return selected ?? defaults[name]
}
