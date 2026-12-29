import { useDeveloperMode } from '../../lib/developerMode'
import { type CostTotals, formatCostMoneyLine, formatCount, formatTokenUsage } from '../../lib/taskboard'

export function CostCoverageBlock({
  totals,
  testId = 'cost-coverage',
}: {
  totals: CostTotals
  testId?: string
}) {
  const [developerMode] = useDeveloperMode()
  const money = formatCostMoneyLine(totals)
  const warn =
    totals.coverage === 'partial' ||
    totals.coverage === 'unpriced_only' ||
    !totals.amounts ||
    totals.amounts.estimated.runCount > 0 ||
    totals.amounts.unverified.runCount > 0
  const tokenUsageText = formatTokenUsage(totals.tokensIn, totals.tokensOut)
  return (
    <div data-testid={testId} data-coverage={totals.coverage} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-title font-semibold tracking-tight tabular-nums text-fg">
          共 {formatCount(totals.runCount)} 次执行
        </p>
        {developerMode && (
          <p
            data-testid={`${testId}-tokens`}
            className="text-body font-medium tracking-tight tabular-nums text-muted"
          >
            {tokenUsageText}
          </p>
        )}
      </div>
      {money ? (
        <p
          data-testid={`${testId}-money`}
          className={
            warn
              ? 'oc-callout oc-callout-warning rounded-lg px-3 py-1.5 text-body text-warning'
              : 'text-body tabular-nums text-muted'
          }
        >
          {money}
        </p>
      ) : (
        <p
          data-testid={`${testId}-money`}
          className="oc-surface-recessed rounded-lg px-3 py-1.5 text-body text-muted"
        >
          本区间没有可统计的执行记录
        </p>
      )}
      {!developerMode && (
        <details
          data-testid={`${testId}-tech-details`}
          className="rounded-lg border border-border/55 bg-bg/45 px-2.5 py-1.5 text-caption text-muted"
        >
          <summary className="cursor-pointer select-none font-medium text-faint hover:text-muted">
            技术明细（Token 用量）
          </summary>
          <div className="mt-1.5 flex flex-col gap-1 border-t border-border/50 pt-1.5">
            <p
              data-testid={`${testId}-tokens`}
              className="font-mono text-caption tabular-nums text-muted"
            >
              {tokenUsageText}
            </p>
            {totals.unknownRunCount > 0 && (
              <p className="text-caption tabular-nums text-faint">
                另有 {totals.unknownRunCount} 次未记下用量
              </p>
            )}
          </div>
        </details>
      )}
      {developerMode && totals.unknownRunCount > 0 && (
        <p className="text-caption tabular-nums text-faint">
          另有 {totals.unknownRunCount} 次未记下 token
        </p>
      )}
    </div>
  )
}
