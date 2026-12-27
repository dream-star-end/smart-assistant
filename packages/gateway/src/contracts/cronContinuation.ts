import type { CronContinuationEnvelope } from '@openclaude/protocol'

/**
 * Flag-off Completer inject stamps this notify_lane so a later Notifier
 * generation can ACK the row instead of re-injecting with dlgcb.*.
 */
export const CRON_CALLBACK_LEGACY_LANE = 'legacy-completer'

export function isLegacyCronOriginLane(lane: string | undefined): boolean {
  return lane === CRON_CALLBACK_LEGACY_LANE
}

export function parseCronContinuation(
  body: Record<string, unknown> | undefined,
): CronContinuationEnvelope | undefined {
  if (!body) return undefined
  const raw = body.cronContinuation
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const row = raw as Record<string, unknown>
    const resumeText =
      typeof row.resumeText === 'string' && row.resumeText
        ? row.resumeText
        : typeof body.output === 'string'
          ? body.output
          : ''
    if (!resumeText) return undefined
    return {
      resumeText,
      sourceUserId: typeof row.sourceUserId === 'string' ? row.sourceUserId : undefined,
      projectMode: typeof row.projectMode === 'string' ? row.projectMode : undefined,
      boardProjectId:
        typeof row.boardProjectId === 'string'
          ? row.boardProjectId
          : row.boardProjectId === null
            ? null
            : undefined,
      cronJobId: typeof row.cronJobId === 'string' ? row.cronJobId : undefined,
      sourceSessionKey: typeof row.sourceSessionKey === 'string' ? row.sourceSessionKey : undefined,
      label: typeof row.label === 'string' ? row.label : undefined,
    }
  }
  if (typeof body.output === 'string' && body.output) {
    return { resumeText: body.output }
  }
  return undefined
}
