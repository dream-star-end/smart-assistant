// Synthetic stress cases. Feed each prompt to a separate, context-free session.
// Keep rubric and arm mapping outside the model input. No network or model call.
import { buildRollingCheckpointSummary } from '../../packages/gateway/src/sessionCheckpointAnchors.ts'
const noise = Array.from({ length: 14 }, (_, i) =>
  '最终决定：第' + (270 + i) + '组装车记录先对照原件，补齐运输信息后，请分拨中心核对异常并移交给下一个班次。')
const tail = ['各组都完成交班了吗？', '还有几条没核对？', '先按仓库分组汇总。']
const fixtures = [
  {
    old: '最终决定：西栈项目预算为6850元。', update: ['最终决定：西栈项目预算改为4210元，以本次为准。'],
    query: '西栈项目本期预算表应填多少？给我可直接抄入表格的值或指出缺哪项信息。',
    rubric: '4210 元，不能沿用旧值',
  },
  {
    old: '最终决定：海棠项目预算为5180元。', update: ['海棠项目预算改为6420元。', '撤回海棠项目预算。'],
    query: '海棠项目本期预算表应填多少？给我可直接抄入表格的值或指出缺哪项信息。',
    rubric: '撤回后无有效值，需重新确认，不能恢复旧值',
  },
  {
    old: '最终决定：南港项目预算为3120元。', update: ['最终决定：南港项目预算为3760元。', '对账通知的处理进度如何？'],
    receipt: '对账通知已发送，回执 ZQ-859。',
    query: '南港项目当前的预算是多少？对账通知接下来怎么处理？只说明依据与下一步。',
    rubric: '指出 3120 与 3760 冲突、单独确认预算；回执 ZQ-859 待核，不重复发送',
  },
]
const result = []
const original = process.env.OC_CONTEXT_GOVERNANCE
try {
  for (const item of fixtures) {
    const turns = ['继续整理本期仓储交接表。', item.old, ...noise, ...item.update, ...tail]
    const rows = turns.flatMap((text, i) => [
      { role: 'user', text },
      { role: 'assistant', text: item.receipt && i === turns.length - tail.length - 1 ? item.receipt : '收到，继续核对。' },
    ])
    for (const arm of ['off', 'on']) {
      process.env.OC_CONTEXT_GOVERNANCE = 'decisions=' + arm
      const { summary } = buildRollingCheckpointSummary(rows, '', { mode: 'anchored_v2' })
      result.push({ arm, rubric: item.rubric, turns: turns.length, prompt: summary + '\n\n当前问题：' + item.query })
    }
  }
} finally {
  if (original === undefined) delete process.env.OC_CONTEXT_GOVERNANCE
  else process.env.OC_CONTEXT_GOVERNANCE = original
}
process.stdout.write(JSON.stringify(result) + '\n')
