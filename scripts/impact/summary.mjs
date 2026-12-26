// Only render bounded, escaped fields. Raw diffs and receipt contents are not PR prose.
import { read } from './graph.mjs'
const r = read(process.argv[2])
const safe = (s) => String(s).replace(/[&<>"'\p{Cc}]/gu, (c) => `&#${c.charCodeAt(0)};`)
const lines = [
  `业务验收：${r.acceptance.overall}（不等于部署状态）`,
  `变更 ${r.files.length} 项，契约 ${r.flows.length} 条，待归属 ${r.unknown.length} 项`,
  `直接引用：${r.imports.coverage}，同行 PR 清单：${r.peersComplete ? '已取当前文件' : '不完整'}`,
]
if (!r.assignment.available) lines.push('选测对照不可用，须核对完整 CI')
else if (r.assignment.deferred.length)
  lines.push(`本地未选，交 CI 核对：${r.assignment.deferred.join('、')}`)
for (const flow of r.flows)
  lines.push(
    '',
    `${flow.id} ${flow.title}`,
    flow.journey,
    `  应验 ${flow.targets.join(' / ')}：${flow.expect}`,
    `  反例 ${flow.counterexample}`,
    `  测试 ${flow.tests.join(', ')}`,
  )
for (const p of r.peers.filter((x) => x.action !== 'independent'))
  lines.push(
    [p.name, p.action, ...p.files, ...p.artifacts, ...p.writers, ...p.consumers]
      .join(' ')
      .slice(0, 500),
  )
if (r.removed.length) lines.push(`须核对旧契约：${r.removed.join(' ')}`)
if (r.unknown.length) lines.push(`未知：${r.unknown.slice(0, 10).join('、')}`)
console.log(`<pre>${safe(lines.join('\n').slice(0, 28000))}</pre>`)
