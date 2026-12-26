// Only native Codex/Grok report token usage directly. Their switch quotes
// use cold input for cache writes. External-billing engines are not in this
// class even when their signed frames also require a billing request ID.
const reported = { engineReported: true, coldMode: 'input', agentMultiplier: true } as const
const standard = { engineReported: false, coldMode: 'max', agentMultiplier: false } as const
const usageClasses = new Map<unknown, typeof reported>([
  ['codex', reported],
  ['grok', reported],
])

export function modelUsageClass(engine: unknown) {
  return usageClasses.get(engine) ?? standard
}
