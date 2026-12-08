/**
 * Independent neutral Carbon judge runner with deterministic Failover chain:
 * `antigravity-gemini-4-carbon` (or `-remote`) -> `antigravity-gemini-4-neon`
 * -> `gpt-6.2-astra` -> current leader model.
 */
import type { RoundtableJudgeVerdict, RoundtableWhiteboard } from '@openclaude/protocol'
import { parseJudgeVerdictJson } from './parser.js'
import { DEFAULT_ROUNDTABLE_JUDGE_MAX_TURNS } from './planner.js'
import type { CatalogViewLike } from './rosterBuilder.js'
import type {
  ParsedJudgeVerdict,
  RoundtableJudgeCallInput,
  RoundtableJudgeCallResult,
  RoundtableLogger,
} from './types.js'

export const CARBON_JUDGE_PRIMARY_MODEL = 'antigravity-gemini-4-carbon'
export const CARBON_JUDGE_REMOTE_MODEL = 'antigravity-gemini-4-carbon-remote'
export const CARBON_JUDGE_FAILOVER_MODELS = [
  CARBON_JUDGE_PRIMARY_MODEL,
  'antigravity-gemini-4-neon',
  'gpt-6.2-astra',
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
        const parsed = parseJudgeVerdictJson(res.output, {
          topic: opts.topic,
          round: opts.round,
          prevWhiteboard: opts.prevWhiteboard,
          now: now(),
          defaultVerdict: opts.defaultVerdictOnFailure ?? 'CONTINUE_FOCUSED',
        })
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
      lastError = err instanceof Error ? err.message : String(err)
      opts.log?.warn('roundtable_judge_failover', {
        failedModel: model,
        error: lastError,
        round: opts.round,
      })
    }
  }

  const fallbackParsed = parseJudgeVerdictJson('', {
    topic: opts.topic,
    round: opts.round,
    prevWhiteboard: opts.prevWhiteboard,
    now: now(),
    defaultVerdict: opts.defaultVerdictOnFailure ?? 'NEED_USER_DECISION',
  })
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
