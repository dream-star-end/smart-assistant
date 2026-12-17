import type { SystemEvalMetricRow } from '../../../lib/api/systemEvalApi'
import type { TraceWaterfallStage } from '../../../lib/api/traceWaterfallApi'
import type {
  PlainEvalMetricCard,
  PlainTraceStageRow,
  StatusWallIssue,
  StatusWallSloWindow,
  StatusWallSnapshot,
  StatusWallSubsystemCard,
  StatusWallTone,
  StatusWallVerdict,
} from './types'

const PLAIN_METRIC_COPY: Record<string, { name: string; desc: string }> = {
  turn_ttft_p95: {
    name: 'AI 开口响应速度',
    desc: '发消息后多久看到第一个字，越短越流畅',
  },
  turn_latency_p95: {
    name: '完整回复耗时',
    desc: '大多数复杂对话从提问到答完的耗时',
  },
  turn_failure_rate: {
    name: '对话出错比例',
    desc: '每 100 次对话中失败的占比，越接近 0% 越稳',
  },
  blank_viewport_rate: {
    name: '切回页面白屏率',
    desc: '后台切回窗口出现短暂空白的比例，理想为 0%',
  },
  ws_disconnect_abandon_rate: {
    name: '断线重连失败率',
    desc: '网络波动后未能自动接回会话的比例',
  },
  unknown_error_ratio: {
    name: '原因不明报错占比',
    desc: '报错归类不清的比例，越低说明故障越透明',
  },
  trace_linked_ratio: {
    name: '全链路可追踪覆盖率',
    desc: '每次请求都能一路查到源头的完整比例',
  },
  limit_hit_count: {
    name: '安全限流触发次数',
    desc: '防止超载而触发保护上限的次数，过高需扩容',
  },
  hard_limits_baseline: {
    name: '历史硬编码上限存量',
    desc: '逐步收归统一管理的老参数数量，持续下降更健康',
  },
  governance_fast_ms: {
    name: '代码发版自检速度',
    desc: '发版前自动安全检查耗时，越快迭代越稳',
  },
  auto_recovery_rate: {
    name: '异常自动恢复率',
    desc: '遇到小故障时系统自动修复不打扰用户的比例',
  },
  rsi_harbor_pass_rate: {
    name: '自动回归体检通过率',
    desc: '后台定时回放历史问题用例的通过比例',
  },
}

const PLAIN_STAGE_COPY: Record<string, { name: string; desc: string }> = {
  queue: { name: '排队等待', desc: '消息进入系统等待分配处理槽位' },
  routing: { name: '选模型路由', desc: '挑选最合适的可用模型与账号' },
  first_visible: { name: '吐出首字', desc: 'AI 开始输出第一批可见文字' },
  engine: { name: 'AI 思考生成', desc: '大模型持续推理并流式回复' },
  tools: { name: '调用工具', desc: '执行查资料、跑命令或读写文件' },
  persist: { name: '保存记录', desc: '把对话结果安全写入数据库' },
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '暂无'
  if (ms < 1000) return `${Math.round(ms)} 毫秒`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`
  return `${(ms / 60_000).toFixed(1)} 分钟`
}

export function formatUptimePlain(sec: number | undefined): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return '运行中'
  const days = Math.floor(sec / 86_400)
  const hrs = Math.floor((sec % 86_400) / 3600)
  const mins = Math.floor((sec % 3600) / 60)
  if (days > 0) return `已连续稳定运行 ${days} 天 ${hrs} 小时`
  if (hrs > 0) return `已连续稳定运行 ${hrs} 小时 ${mins} 分钟`
  return `已连续稳定运行 ${Math.max(1, mins)} 分钟`
}

export function formatPctPlain(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—'
  return `${(ratio * 100).toFixed(digits)}%`
}

export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleTimeString('zh-CN', { hour12: false })
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '暂无记录'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '暂无记录'
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function computeWindowSuccessRate(win: StatusWallSloWindow | undefined): {
  total: number
  rate: number | null
} {
  if (!win) return { total: 0, rate: null }
  const total = (win.success || 0) + (win.failure || 0)
  if (total <= 0) return { total: 0, rate: null }
  return { total, rate: win.success / total }
}

function formatMetricNumber(val: number | null, unit: string): string {
  if (val === null || !Number.isFinite(val)) return '等待采集'
  if (unit === 'ms') return formatDurationMs(val)
  if (unit === '%' || unit === 'pct') return `${val.toFixed(1)}%`
  if (unit === 'ratio') return `${(val * 100).toFixed(1)}%`
  if (Number.isInteger(val)) return `${val.toLocaleString('zh-CN')}${unit ? ` ${unit}` : ''}`
  return `${val.toFixed(2)}${unit ? ` ${unit}` : ''}`
}

export function translateEvalMetricToPlain(m: SystemEvalMetricRow): PlainEvalMetricCard {
  const known = PLAIN_METRIC_COPY[m.id]
  const plainName = known?.name ?? m.name
  const plainDesc = known?.desc ?? (m.remediation || `目标标准：${m.targetLabel}`)
  const tone: StatusWallTone =
    m.status === 'breach'
      ? 'danger'
      : m.status === 'warn'
        ? 'warning'
        : m.status === 'ok'
          ? 'success'
          : 'neutral'
  const statusLabel =
    m.status === 'breach'
      ? '超标需处理'
      : m.status === 'warn'
        ? '轻度波动'
        : m.status === 'ok'
          ? '达标'
          : '采集中'
  const deltaText =
    m.deltaPct === null || !Number.isFinite(m.deltaPct)
      ? '基线对照中'
      : `${m.deltaPct > 0 ? '+' : ''}${m.deltaPct.toFixed(1)}%`
  return {
    id: m.id,
    plainName,
    plainDesc,
    tone,
    statusLabel,
    currentText: formatMetricNumber(m.currentValue, m.unit),
    targetText: m.targetLabel || '保持平稳',
    deltaText,
  }
}

export function translateTraceStagesToPlain(
  stages: readonly TraceWaterfallStage[],
  totalMs: number | null,
): PlainTraceStageRow[] {
  const maxEnd = Math.max(
    totalMs ?? 0,
    ...stages.map((s) => (s.offsetMs ?? 0) + (s.durationMs ?? 0)),
    1,
  )
  return stages.map((stage) => {
    const copy = PLAIN_STAGE_COPY[stage.key] ?? { name: stage.label, desc: stage.source }
    const tone: StatusWallTone =
      stage.status === 'error'
        ? 'danger'
        : stage.status === 'warn'
          ? 'warning'
          : stage.status === 'ok'
            ? 'success'
            : 'neutral'
    const dur = stage.durationMs
    const off = stage.offsetMs ?? 0
    const widthPct =
      dur === null || dur <= 0 ? 0 : Math.min(100, Math.max(3, Math.round((dur / maxEnd) * 100)))
    const offsetPct =
      dur === null || dur <= 0 ? 0 : Math.min(97, Math.max(0, Math.round((off / maxEnd) * 100)))
    return {
      key: stage.key,
      plainName: copy.name,
      plainDesc: copy.desc,
      tone,
      durationText: dur === null ? '未经过/未记录' : formatDurationMs(dur),
      widthPct,
      offsetPct,
      detail: stage.detail,
    }
  })
}

export function computeOverallVerdict(snap: StatusWallSnapshot | null): StatusWallVerdict {
  if (!snap) {
    return {
      tone: 'neutral',
      scorePct: 100,
      headline: '正在实时体检全平台状态…',
      subline: '正在同步对话成功率、数据库、模型号池、服务器与后台巡检数据',
      issues: [],
    }
  }

  const issues: StatusWallIssue[] = []
  let penalty = 0

  const firingAlerts =
    snap.opsOverview?.current_actions?.firing_alerts.length ??
    snap.alertsSummary?.rules.firing ??
    0
  const openIncidents = snap.opsOverview?.current_actions?.open_incidents.length ?? 0
  if (firingAlerts > 0) {
    penalty += Math.min(35, firingAlerts * 15)
    issues.push({
      id: 'firing-alerts',
      tone: 'danger',
      label: `${firingAlerts} 条实时告警触发中`,
      detail: '点此查看具体告警原因与建议动作',
      targetTab: 'alerts',
    })
  }
  if (openIncidents > 0) {
    penalty += Math.min(30, openIncidents * 15)
    issues.push({
      id: 'open-incidents',
      tone: 'danger',
      label: `${openIncidents} 个待处理故障事件`,
      detail: '系统记录了尚未关闭的运行事故',
      targetTab: 'health',
    })
  }

  const dbWaiting = snap.diagnostics?.db?.pool_waiting ?? 0
  if (dbWaiting >= 10) {
    penalty += 25
    issues.push({
      id: 'pg-waiting',
      tone: 'danger',
      label: `数据库连接排队偏多（等待 ${dbWaiting} 个）`,
      detail: '数据库繁忙可能导致响应变慢，建议查看运行健康页',
      targetTab: 'health',
    })
  }

  const win1h = computeWindowSuccessRate(snap.opsOverview?.slo?.windows?.last_1h)
  if (win1h.total >= 5 && win1h.rate !== null && win1h.rate < 0.95) {
    const severe = win1h.rate < 0.9
    penalty += severe ? 25 : 12
    issues.push({
      id: 'slo-1h',
      tone: severe ? 'danger' : 'warning',
      label: `近 1 小时对话成功率偏低（${formatPctPlain(win1h.rate, 1)}）`,
      detail: '正常应高于 95%，建议点开健康与排查页',
      targetTab: 'health',
    })
  }

  if (snap.pool) {
    if (snap.pool.banned > 0) {
      penalty += 15
      issues.push({
        id: 'pool-banned',
        tone: 'danger',
        label: `${snap.pool.banned} 个模型账号异常封禁`,
        detail: '已自动隔离，建议检查替换备用账号',
        targetTab: 'pools',
      })
    }
    if (snap.pool.cooldown > 0) {
      penalty += 6
      issues.push({
        id: 'pool-cooldown',
        tone: 'warning',
        label: `${snap.pool.cooldown} 个模型账号暂时冷却`,
        detail: '触达上游频率限额，冷却结束后会自动恢复',
        targetTab: 'pools',
      })
    }
  }

  if (snap.hosts && snap.hosts.capacity > 0) {
    const util = snap.hosts.used / snap.hosts.capacity
    if (util >= 0.8) {
      const severe = util >= 0.92
      penalty += severe ? 20 : 10
      issues.push({
        id: 'hosts-util',
        tone: severe ? 'danger' : 'warning',
        label: `服务器容器水位较高（${formatPctPlain(util, 0)}）`,
        detail: '快接近容量上限，可检查或清理空闲容器',
        targetTab: 'hosts',
      })
    }
  }

  const evalBreaches = snap.systemEval?.summary.breachCount ?? 0
  if (evalBreaches > 0) {
    penalty += Math.min(18, evalBreaches * 8)
    issues.push({
      id: 'eval-breach',
      tone: 'warning',
      label: `量化体检有 ${evalBreaches} 项指标超标`,
      detail: '点开系统量化评估查看哪项偏离目标',
      targetTab: 'systemEval',
    })
  }

  const scorePct = Math.max(0, Math.min(100, 100 - penalty))
  const hasDanger = issues.some((item) => item.tone === 'danger')
  if (hasDanger) {
    return {
      tone: 'danger',
      scorePct,
      headline: `存在 ${issues.length} 项异常需要关注`,
      subline: '重点异常已列在下方，点击任一红色标签即可直达对应页面处理',
      issues,
    }
  }
  if (issues.length > 0) {
    return {
      tone: 'warning',
      scorePct,
      headline: `整体运转可用，有 ${issues.length} 项建议留意`,
      subline: '核心对话与数据服务正常，以下轻度提示不阻断正常使用',
      issues,
    }
  }
  return {
    tone: 'success',
    scorePct,
    headline: '全平台运转良好 · 可以放心',
    subline: '对话回复、数据库、模型号池、容器主机与后台定时巡检全部正常绿灯',
    issues: [],
  }
}

export function buildSubsystemCards(snap: StatusWallSnapshot | null): StatusWallSubsystemCard[] {
  const win24 = computeWindowSuccessRate(snap?.opsOverview?.slo?.windows?.last_24h)
  const reqTotal = snap?.reqSeries?.reduce((a, r) => a + (Number(r.total) || 0), 0) ?? 0
  const reqSuccess = snap?.reqSeries?.reduce((a, r) => a + (Number(r.success) || 0), 0) ?? 0
  const effectiveRate = win24.rate ?? (reqTotal > 0 ? reqSuccess / reqTotal : null)
  const p50 = snap?.opsOverview?.slo?.windows?.last_24h?.latency_ms.p50
  const p95 = snap?.opsOverview?.slo?.windows?.last_24h?.latency_ms.p95

  const chatTone: StatusWallTone =
    effectiveRate === null
      ? 'neutral'
      : effectiveRate >= 0.98
        ? 'success'
        : effectiveRate >= 0.94
          ? 'warning'
          : 'danger'

  const firing =
    snap?.opsOverview?.current_actions?.firing_alerts.length ??
    snap?.alertsSummary?.rules.firing ??
    0
  const openInc = snap?.opsOverview?.current_actions?.open_incidents.length ?? 0
  const alertTone: StatusWallTone = firing > 0 || openInc > 0 ? 'danger' : 'success'

  const dbInfo = snap?.diagnostics?.db
  const dbWaiting = dbInfo?.pool_waiting ?? 0
  const dbTone: StatusWallTone = !dbInfo
    ? 'neutral'
    : dbWaiting >= 10
      ? 'danger'
      : dbWaiting >= 3
        ? 'warning'
        : 'success'

  const pool = snap?.pool
  const poolTone: StatusWallTone = !pool
    ? 'neutral'
    : pool.banned > 0 || (pool.total > 0 && pool.active === 0)
      ? 'danger'
      : pool.cooldown > 0
        ? 'warning'
        : 'success'

  const hosts = snap?.hosts
  const hostPct = hosts && hosts.capacity > 0 ? hosts.used / hosts.capacity : null
  const hostTone: StatusWallTone =
    hostPct === null
      ? 'neutral'
      : hostPct >= 0.9
        ? 'danger'
        : hostPct >= 0.75
          ? 'warning'
          : 'success'

  const harborLatest = snap?.rsiCockpit?.harborHistory?.latest ?? null
  const timerBacked = Boolean(
    snap?.rsiCockpit?.harborHistory?.recentRuns?.some((r) => !r.dryRun && r.persisted),
  )
  const rsiTone: StatusWallTone = !snap?.rsiCockpit
    ? 'neutral'
    : snap.rsiCockpit.health.status === 'degraded'
      ? 'danger'
      : snap.rsiCockpit.health.status === 'attention'
        ? 'warning'
        : 'success'

  return [
    {
      id: 'chat-slo',
      title: '用户对话成功率（24h）',
      tone: chatTone,
      statusLabel:
        chatTone === 'success'
          ? '很稳定'
          : chatTone === 'warning'
            ? '有波动'
            : chatTone === 'danger'
              ? '偏低'
              : '暂无对话',
      primaryValue: effectiveRate === null ? '100%' : formatPctPlain(effectiveRate, 1),
      secondaryValue:
        p50 !== null && p50 !== undefined
          ? `普通回复 ${formatDurationMs(p50)} · 慢请求 ${formatDurationMs(p95)}`
          : `24h 累计 ${reqTotal.toLocaleString('zh-CN')} 次请求`,
      plainHint: '每 100 次用户发消息成功回复的比例，≥98% 为理想状态',
      targetTab: 'health',
    },
    {
      id: 'alerts',
      title: '实时告警与故障',
      tone: alertTone,
      statusLabel: alertTone === 'success' ? '零异常' : '需处理',
      primaryValue: `${firing + openInc} 项`,
      secondaryValue:
        firing + openInc === 0
          ? '所有监控规则绿灯，无未关闭事故'
          : `活跃告警 ${firing} 条 · 进行中故障 ${openInc} 个`,
      plainHint: '只要显示 0 项，就说明后台没有任何报警在响',
      targetTab: 'alerts',
    },
    {
      id: 'db-core',
      title: '核心服务与数据库',
      tone: dbTone,
      statusLabel:
        dbTone === 'success'
          ? '在线正常'
          : dbTone === 'warning'
            ? '轻微排队'
            : dbTone === 'danger'
              ? '繁忙'
              : '检测中',
      primaryValue: dbInfo ? `连接池 ${dbInfo.pool_total ?? 0}（空 ${dbInfo.pool_idle ?? 0}）` : '核心在线',
      secondaryValue: formatUptimePlain(snap?.diagnostics?.server?.uptime_sec),
      plainHint: '控制面主服务、数据库连接池与连续运行时长',
      targetTab: 'health',
    },
    {
      id: 'model-pool',
      title: '模型账号池',
      tone: poolTone,
      statusLabel:
        poolTone === 'success'
          ? '充裕'
          : poolTone === 'warning'
            ? '部分冷却'
            : poolTone === 'danger'
              ? '有异常'
              : '未配置',
      primaryValue: pool ? `${pool.active} / ${pool.total} 可用` : '—',
      secondaryValue: pool
        ? `冷却 ${pool.cooldown} · 异常 ${pool.banned} · 健康度 ${Math.round(pool.avg_health)}%`
        : '暂未获取到账号池统计',
      plainHint: '给 AI 提供算力的账号池，可用数充足就不容易排队或报错',
      targetTab: 'pools',
    },
    {
      id: 'hosts-containers',
      title: '服务器与容器容量',
      tone: hostTone,
      statusLabel:
        hostTone === 'success'
          ? '宽裕'
          : hostTone === 'warning'
            ? '偏高'
            : hostTone === 'danger'
              ? '紧张'
              : '未上报',
      primaryValue: hosts ? `${hosts.used} / ${hosts.capacity}` : '—',
      secondaryValue:
        hosts && hosts.per_host.length > 0
          ? `在线主机 ${hosts.per_host.length} 台 · 水位 ${formatPctPlain(hostPct, 0)}`
          : '单机容器运行中',
      plainHint: '用户工作容器占用比例，低于 75% 表示算力与内存很宽裕',
      targetTab: 'hosts',
    },
    {
      id: 'auto-inspect',
      title: '后台自动体检（6h 定时）',
      tone: rsiTone,
      statusLabel: timerBacked ? '定时运行中' : harborLatest ? '已就绪' : '待首跑',
      primaryValue: `${snap?.rsiCockpit?.harborHistory?.totalRecorded ?? 0} 次留档`,
      secondaryValue: harborLatest
        ? `最近一次 ${formatShortDateTime(harborLatest.executedAt)}`
        : '每 6 小时零成本自动回归验证',
      plainHint: '后台自动回放排查系统隐患，不消耗额外模型额度',
      targetTab: 'rsiCockpit',
    },
  ]
}
