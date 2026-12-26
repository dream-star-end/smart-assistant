import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { allocate } from './ci.mjs'
import { loadIndex, route } from './domains.mjs'
import { analyze, validate } from './plan.mjs'

// Reuse the caller's selected checks; do not spawn a second Node/tsx runtime.
// No import graph, evidence scan, test execution or Git operation belongs here.
export function brief(root, files, selected) {
  const map = validate(JSON.parse(readFileSync(join(root, 'arch/business-flows.json'), 'utf8')))
  const plan = analyze(map, files)
  const domains = route(loadIndex(root), plan)
  const lines = [
    `本地快选 · 业务未验：${plan.flows.length} 条精确契约 / ${domains.routes.length} 项领域提示 / ${domains.unmatched.length} 条未知`,
  ]
  if (domains.unowned.length || domains.stale.length) lines.push('模块索引有缺口，需复核归属。')
  if (domains.unmatched.length)
    lines.push(`未知：${domains.unmatched.slice(0, 3).join('、').slice(0, 240)}`)
  for (const f of [...plan.flows, ...domains.routes].slice(0, 4)) {
    lines.push(`${f.id} ${f.title}：${f.expect}`.slice(0, 150))
    lines.push(`${(`  反例：${f.counterexample}`).slice(0, 100)}；参考：${f.tests[0]}`)
  }
  if (plan.artifacts.length) lines.push(`合并树复验：${plan.artifacts.join('、')}`)
  try {
    const a = allocate(files, selected, { root, timeout: 1000, aggregate: true })
    if (a.deferred.length) lines.push(`本地未选，交 CI 核对：${a.deferred.join('、')}`)
  } catch {
    lines.push('未取得完整 CI 分配，需核对原工作流。')
  }
  lines.push('完整影响、测试、目标与未知项：npm run impact -- --changed --json')
  return lines.map((s) => s.replace(/\p{Cc}/gu, ' ')).join('\n')
}
