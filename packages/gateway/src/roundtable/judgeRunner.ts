/**
 * Independent neutral Carbon judge runner with deterministic Failover chain:
 * `antigravity-gemini-4-carbon` (or `-remote`) -> `antigravity-gemini-4-neon`
 * -> `gpt-6.3-astra` -> current leader model.
 */
import type { RoundtableJudgeVerdict, RoundtableWhiteboard } from '@openclaude/protocol'
import { parseJudgeVerdictJson } from './parser.js'
import { DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS } from './planner.js'
import type { CatalogViewLike } from './rosterBuilder.js'
import type {
  ParsedJudgeVerdict,
  RoundtableAbsentSeat,
  RoundtableJudgeCallInput,
  RoundtableJudgeCallResult,
  RoundtableLogger,
  RoundtableMember,
} from './types.js'

export function collectAbsentSeats(members: readonly RoundtableMember[]): RoundtableAbsentSeat[] {
  const absent: RoundtableAbsentSeat[] = []
  for (const m of members) {
    if (m.status === 'killed' || m.turnsCompleted > 0) continue
    const failureCount = m.failureCount ?? 0
    const failedOutcome = m.lastOutcome === 'timeout' || m.lastOutcome === 'failed'
    const hasErr = Boolean(m.lastError?.trim() || m.lastFailureReason?.trim())
    if (failureCount > 0 || failedOutcome || hasErr) {
      absent.push({
        name: m.name,
        displayName: m.displayName,
        model: m.model,
        ...(m.stance ? { stance: m.stance } : {}),
        failureCount: Math.max(1, failureCount),
        ...(m.lastOutcome === 'timeout' || m.lastOutcome === 'failed'
          ? { lastOutcome: m.lastOutcome }
          : {}),
        ...(m.lastError?.trim() || m.lastFailureReason?.trim()
          ? { lastError: (m.lastError?.trim() || m.lastFailureReason?.trim())! }
          : {}),
      })
    }
  }
  return absent
}

export function formatAbsentSeatsAlertBanner(absentSeats: readonly RoundtableAbsentSeat[]): string {
  if (absentSeats.length === 0) return ''
  const lines: string[] = [
    '> **⚠️ 核心审校维度缺失告警**：以下席位全程 0 发言，本决议未覆盖其审校视角，建议针对性补审：',
  ]
  for (const seat of absentSeats) {
    const reason =
      seat.lastError?.trim().replace(/\s+/g, ' ') ||
      (seat.lastOutcome === 'timeout' ? '执行超时' : '执行异常')
    const clippedReason = reason.length > 140 ? `${reason.slice(0, 139)}…` : reason
    const stanceNote = seat.stance ? ` · 审校视角：${seat.stance}` : ''
    lines.push(
      `> - **${seat.displayName}**（\`${seat.name}\` / \`${seat.model}\`${stanceNote}）：累计失败/超时 ${seat.failureCount} 次（${clippedReason}）`,
    )
  }
  return lines.join('\n')
}

function appendAbsentSeatsToVerdict(
  parsed: ParsedJudgeVerdict,
  absentSeats?: readonly RoundtableAbsentSeat[],
): ParsedJudgeVerdict {
  if (!absentSeats || absentSeats.length === 0) return parsed
  const missingList = absentSeats
    .map((s) => `${s.displayName}（\`${s.name}\`，累计失败/超时 ${s.failureCount} 次）`)
    .join('、')
  const riskNote = `【缺席审校维度补审提示】以下席位全程 0 发言：${missingList}；建议针对上述缺失维度补充专项核查后再定稿。`
  if (parsed.resolutionSections) {
    const currentRisks = parsed.resolutionSections.risksAndVerification?.trim() ?? ''
    if (!absentSeats.every((s) => currentRisks.includes(s.displayName) || currentRisks.includes(s.name))) {
      parsed.resolutionSections = {
        ...parsed.resolutionSections,
        risksAndVerification: currentRisks ? `${riskNote}\n\n${currentRisks}` : riskNote,
      }
    }
  }
  return parsed
}

export const CARBON_JUDGE_PRIMARY_MODEL = 'antigravity-gemini-4-carbon'
export const CARBON_JUDGE_REMOTE_MODEL = 'antigravity-gemini-4-carbon-remote'
export const CARBON_JUDGE_FAILOVER_MODELS = [
  CARBON_JUDGE_PRIMARY_MODEL,
  'antigravity-gemini-4-neon',
  'gpt-6.3-astra',
] as const

export function resolveJudgeCandidateChain(opts: {
  leaderModel?: string
  catalogView?: CatalogViewLike | null
  overrideChain?: readonly string[]
}): string[] {
  const rawList: string[] = opts.overrideChain?.length
    ? [...opts.overrideChain]
    : [...CARBON_JUDGE_FAILOVER_MODELS]
  if (opts.leaderModel && opts.leaderModel.trim().length > 0) {
    rawList.push(opts.leaderModel.trim())
  }

  const out: string[] = []
  const seen = new Set<string>()
  const pushUnique = (model: string) => {
    const trimmed = model.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }

  for (const raw of rawList) {
    if (opts.catalogView) {
      if (raw === CARBON_JUDGE_PRIMARY_MODEL) {
        const direct = opts.catalogView.canonicalize(CARBON_JUDGE_PRIMARY_MODEL)
        const remote = opts.catalogView.canonicalize(CARBON_JUDGE_REMOTE_MODEL)
        if (opts.catalogView.isRoutable(direct)) {
          pushUnique(direct)
          continue
        }
        if (opts.catalogView.isRoutable(remote)) {
          pushUnique(remote)
          continue
        }
      }
      const canonical = opts.catalogView.canonicalize(raw)
      if (opts.catalogView.isRoutable(canonical)) {
        pushUnique(canonical)
        continue
      }
    }
    pushUnique(raw)
  }

  return out
}

export interface RunJudgeWithFailoverOptions {
  prompt: string
  topic: string
  round: number
  prevWhiteboard: RoundtableWhiteboard
  workspaceDir: string
  parentSessionKey: string
  traceId?: string
  effort?: string
  leaderModel?: string
  catalogView?: CatalogViewLike | null
  overrideChain?: readonly string[]
  defaultVerdictOnFailure?: RoundtableJudgeVerdict
  absentSeats?: readonly RoundtableAbsentSeat[]
  signal: AbortSignal
  runJudgeTurn: (input: RoundtableJudgeCallInput) => Promise<RoundtableJudgeCallResult>
  log?: RoundtableLogger
  now?: () => number
}

export interface RunJudgeWithFailoverResult {
  ok: boolean
  modelUsed: string
  attemptedModels: string[]
  parsed: ParsedJudgeVerdict
  rawOutput: string
  costUsd: number
  tokensIn: number
  tokensOut: number
  error?: string
  cancelled?: boolean
}

export async function runJudgeWithFailover(
  opts: RunJudgeWithFailoverOptions,
): Promise<RunJudgeWithFailoverResult> {
  const now = opts.now ?? (() => Date.now())
  const candidates = resolveJudgeCandidateChain({
    leaderModel: opts.leaderModel,
    catalogView: opts.catalogView,
    overrideChain: opts.overrideChain,
  })
  const attemptedModels: string[] = []
  let totalCostUsd = 0
  let totalTokensIn = 0
  let totalTokensOut = 0
  let lastError = ''

  for (const model of candidates) {
    if (opts.signal.aborted) {
      const parsed = parseJudgeVerdictJson('', {
        topic: opts.topic,
        round: opts.round,
        prevWhiteboard: opts.prevWhiteboard,
        now: now(),
        defaultVerdict: 'NEED_USER_DECISION',
      })
      return {
        ok: false,
        modelUsed: model,
        attemptedModels,
        parsed,
        rawOutput: '',
        costUsd: totalCostUsd,
        tokensIn: totalTokensIn,
        tokensOut: totalTokensOut,
        error: 'USER_CANCELLED',
        cancelled: true,
      }
    }

    attemptedModels.push(model)
    try {
      const res = await opts.runJudgeTurn({
        model,
        prompt: opts.prompt,
        readOnly: true,
        maxTurns: DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS,
        signal: opts.signal,
        workspaceDir: opts.workspaceDir,
        parentSessionKey: opts.parentSessionKey,
        traceId: opts.traceId,
        effort: opts.effort,
      })
      if (typeof res.costUsd === 'number' && Number.isFinite(res.costUsd) && res.costUsd > 0) {
        totalCostUsd += res.costUsd
      }
      if (typeof res.tokensIn === 'number' && Number.isFinite(res.tokensIn) && res.tokensIn > 0) {
        totalTokensIn += res.tokensIn
      }
      if (typeof res.tokensOut === 'number' && Number.isFinite(res.tokensOut) && res.tokensOut > 0) {
        totalTokensOut += res.tokensOut
      }
      if (res.cancelled || opts.signal.aborted) {
        const parsed = parseJudgeVerdictJson('', {
          topic: opts.topic,
          round: opts.round,
          prevWhiteboard: opts.prevWhiteboard,
          now: now(),
          defaultVerdict: 'NEED_USER_DECISION',
        })
        return {
          ok: false,
          modelUsed: res.actualModel || model,
          attemptedModels,
          parsed,
          rawOutput: res.output ?? '',
          costUsd: totalCostUsd,
          tokensIn: totalTokensIn,
          tokensOut: totalTokensOut,
          error: res.error || 'USER_CANCELLED',
          cancelled: true,
        }
      }
      if (res.ok && res.output.trim().length > 0) {
        const parsed = appendAbsentSeatsToVerdict(
          parseJudgeVerdictJson(res.output, {
            topic: opts.topic,
            round: opts.round,
            prevWhiteboard: opts.prevWhiteboard,
            now: now(),
            defaultVerdict: opts.defaultVerdictOnFailure ?? 'CONTINUE_FOCUSED',
          }),
          opts.absentSeats,
        )
        return {
          ok: true,
          modelUsed: res.actualModel || model,
          attemptedModels,
          parsed,
          rawOutput: res.output,
          costUsd: totalCostUsd,
          tokensIn: totalTokensIn,
          tokensOut: totalTokensOut,
        }
      }
      lastError = res.error || 'judge returned empty output'
      opts.log?.warn('roundtable_judge_failover', {
        failedModel: model,
        error: lastError,
        round: opts.round,
      })
    } catch (err) {
      if (err && typeof err === 'object') {
        const rec = err as Record<string, unknown>
        if (typeof rec.costUsd === 'number' && Number.isFinite(rec.costUsd) && rec.costUsd > 0) {
          totalCostUsd += rec.costUsd
        }
        if (typeof rec.tokensIn === 'number' && Number.isFinite(rec.tokensIn) && rec.tokensIn > 0) {
          totalTokensIn += rec.tokensIn
        }
        if (typeof rec.tokensOut === 'number' && Number.isFinite(rec.tokensOut) && rec.tokensOut > 0) {
          totalTokensOut += rec.tokensOut
        }
      }
      lastError = err instanceof Error ? err.message : String(err)
      opts.log?.warn('roundtable_judge_failover', {
        failedModel: model,
        error: lastError,
        round: opts.round,
      })
    }
  }

  const fallbackParsed = appendAbsentSeatsToVerdict(
    parseJudgeVerdictJson('', {
      topic: opts.topic,
      round: opts.round,
      prevWhiteboard: opts.prevWhiteboard,
      now: now(),
      defaultVerdict: opts.defaultVerdictOnFailure ?? 'NEED_USER_DECISION',
    }),
    opts.absentSeats,
  )
  fallbackParsed.reason = `独立裁判模型调用均失败（${lastError || 'unknown error'}），已暂停等待主席拍板。`
  return {
    ok: false,
    modelUsed: attemptedModels[attemptedModels.length - 1] ?? CARBON_JUDGE_PRIMARY_MODEL,
    attemptedModels,
    parsed: fallbackParsed,
    rawOutput: '',
    costUsd: totalCostUsd,
    tokensIn: totalTokensIn,
    tokensOut: totalTokensOut,
    error: lastError || 'all judge candidates failed',
  }
}
