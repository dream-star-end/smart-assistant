// Only render bounded, escaped fields. Raw diffs and receipt contents are not PR prose.
import { read } from './graph.mjs'
const r = read(process.argv[2])
const safe = (s) => String(s).replace(/[&<>"'\p{Cc}]/gu, (c) => `&#${c.charCodeAt(0)};`)
const lines = [
  `业务验收：${r.acceptance.overall}（不等于部署状态）`,
  `变更 ${r.files.length} 项，契约 ${r.flows.length} 条，无精确契约 ${r.unknown.length} 项`,
  `直接引用：${r.imports.coverage}，同行 PR 清单：${r.peersComplete ? '已取当前文件' : '不完整'}`,
]
if (!r.assignment.available) lines.push('选测对照不可用，须核对完整 CI')
else if (r.assignment.deferred.length)
  lines.push(`本地未选，交 CI 核对：${r.assignment.deferred.join('、')}`)
lines.push(
  `领域建议 ${r.domains.routes.length} 组（非验收），无领域归属 ${r.domains.unmatched.length} 项`,
)
if (r.domains.retired.length || r.domains.unowned.length || r.domains.stale.length)
  lines.push(
    `复核责任变动：${[...r.domains.retired, ...r.domains.unowned, ...r.domains.stale].join('、')}`,
  )
// A long test catalog must not push the last journey or a conflict out
// of the bounded summary. The JSON artifact remains the complete list.
lines.push('完整测试、原因和未归属明细见 impact.json，以下仅列参考。')
if (r.removed.length) lines.push(`须核对旧契约：${r.removed.join(' ')}`)
if (r.domains.unmatched.length) lines.push(`未知：${r.domains.unmatched.slice(0, 10).join('、').slice(0, 1000)}`)
const conflicts = r.peers.filter((x) => x.action !== 'independent')
if (conflicts.length) lines.push(`同行需核对 ${conflicts.length} 项：${conflicts.map(p => p.name).join('、').slice(0, 800)}`)
const files = new Set(r.files)
for (const flow of r.flows) {
  const sample = [...flow.tests.filter(t => files.has(t)), ...flow.tests.filter(t => !files.has(t))]
  lines.push(
    '',
    `${flow.id} ${flow.title} · ${flow.basis ?? 'unknown'}`,
    flow.journey,
    `  应验 ${flow.targets.join(' / ')}：${flow.expect}`,
    `  反例 ${flow.counterexample}`,
    `  测试（共 ${flow.tests.length} 项） ${sample.slice(0, 3).join(', ')}`,
  )
}
for (const row of r.domains.routes.slice(0, 6))
  lines.push(
    `参考 · ${row.title}：${row.expect}；负控：${row.counterexample}`,
    `  相关测试：${row.tests.slice(0, 2).join('、')}`,
  )
for (const p of conflicts)
  lines.push(
    [p.name, p.action, ...p.files, ...p.artifacts, ...p.writers, ...p.consumers]
      .join(' ')
      .slice(0, 500),
  )
const text = lines.join('\n')
const summary = text.length > 28000 ? `${text.slice(0, 28000)}\n摘要已截断，须核对 impact.json` : text
console.log(`<pre>${safe(summary)}</pre>`)
