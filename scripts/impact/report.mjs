#!/usr/bin/env node
import { realpathSync } from 'node:fs'
import { relative, resolve, isAbsolute } from 'node:path'
import { allocate } from './ci.mjs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadIndex, makeIndex, route, domainPath, modulesPath } from './domains.mjs'
import { project, readObservations } from './evidence.mjs'
import { consumers, git, linkedTests, nul, read, revision } from './graph.mjs'
import { analyze, compare, paths, validate } from './plan.mjs'
const flag = { type: 'boolean' }
const value = { type: 'string' }
const mapPath = 'arch/business-flows.json'

// Do not auto-execute commands from PR data. These are routing hints, not verified coverage.
function domainCheck(path) {
  const [dir, name] = path.split('/')
  if (dir === 'apps') return `应用专轨：${name} / 原生或壳验证`
  if (dir === 'packages') return `包级验证：${name} / 下游契约`
  if (dir === 'scripts' || dir === 'deploy' || dir === '.github') return '运维验证与发布轨检查'
  return '未识别模块：人工归属与扩大验证范围'
}

function render(r) {
  const lines = [
    `变更影响 · ${r.files.length} 路径 / ${r.flows.length} 业务链 · 业务验收 ${r.acceptance.overall}（非发布状态）`,
  ]
  if (!r.assignment.available) lines.push('选测对照不可用，按域核对完整 CI。')
  else if (r.assignment.deferred.length)
    lines.push(`本地未选，交 CI 核对：${r.assignment.deferred.join('、')}（不是已执行）`)
  for (const f of r.flows) {
    lines.push(
      `${f.id} ${f.title} ← ${f.reasons.slice(0, 2).join(', ')}`,
      `  ${f.journey}`,
      `  核对：${f.expect}；反例：${f.counterexample}`,
      `  测试：${f.tests.join('、')}`,
      `  目标：${r.acceptance.results
        .filter((x) => x.key.startsWith(`${f.id}:`))
        .map((x) => `${x.key.split(':')[1]}=${x.outcome}`)
        .join(' ')}`,
    )
  }
  lines.push(
    `领域建议 ${r.domains.routes.length} 组（不计入精确覆盖），无归属 ${r.domains.unmatched.length} 项`,
  )
  for (const row of r.domains.routes.slice(0, 6))
    lines.push(
      `${row.id} ${row.title}`,
      `  ${row.journey}`,
      `  核对：${row.expect}；反例：${row.counterexample}`,
      `  参考：${row.tests.slice(0, 2).join('、')}`,
    )
  if (r.domains.retired.length || r.domains.unowned.length || r.domains.stale.length)
    lines.push(
      `责任变动或缺失，须复核：${[...r.domains.retired, ...r.domains.unowned, ...r.domains.stale].join('、')}`,
    )
  if (r.relatedTests.length) lines.push(`直接引用测试：${r.relatedTests.slice(0, 5).join('、')}`)
  if (r.artifacts.length) lines.push(`共享产物（合并树重验）：${r.artifacts.join('、')}`)
  for (const peer of r.peers)
    lines.push(
      `并发 ${peer.name}：${peer.action} ${[...peer.files, ...peer.artifacts, ...peer.writers, ...peer.consumers].slice(0, 6).join(', ')}`,
    )
  if (!r.peersComplete) lines.push('未取得完整在飞清单，不代表无冲突。')
  if (r.removed.length) lines.push(`原契约已删除，请逐项确认替代：${r.removed.join(', ')}`)
  if (r.unknown.length)
    lines.push(`无精确契约 ${r.unknown.length} 项，补域级验证：${r.unknown.slice(0, 6).join('、')}`)
  if (r.fallback.length) lines.push(`延后：${r.fallback.join('；')}`)
  lines.push(
    `直接引用提示 ${r.imports.paths.length}（${r.imports.coverage}）；关联门 ${r.gates.length}，事故 ${r.incidents.length}。完整明细用 --json。`,
  )
  return lines.map((line) => line.replace(/[\p{Cc}]/gu, ' ')).join('\n')
}
function outside(file) {
  const path = relative(process.cwd(), realpathSync(file))
  return isAbsolute(path) || /^\.\.(?:[\\/]|$)/.test(path)
}
function cleanTree() {
  return git('status', '--porcelain', '-z', '--untracked-files=all')
    ? null
    : git('rev-parse', 'HEAD^{tree}').trim()
}
async function main() {
  const { values: o } = parseArgs({
    options: {
      base: value,
      intent: value,
      stdin: flag,
      json: flag,
      peers: value,
      peer: { type: 'string', multiple: true },
      manifest: value,
      observations: value,
      brief: flag,
      changed: flag,
    },
  })
  if (!!o.manifest !== !!o.observations) throw Error('manifest and observations must be paired')
  if (o.stdin && o.changed) throw Error('use one source of changes')
  if (o.manifest && (!outside(o.manifest) || !outside(o.observations)))
    throw Error('evidence must come from outside the repository')
  const initialTree = o.manifest ? cleanTree() : null
  const map = validate(read(mapPath))
  const index = loadIndex()
  let previousIndex
  let base = o.base ? revision(o.base) : undefined
  let files
  let tree = null
  let previous
  if (o.stdin) files = paths(read(0))
  else if (base || o.changed || !o.intent) {
    const start =
      base ?? git('merge-base', revision('origin/feat/v5-aurora-rewrite'), 'HEAD').trim()
    base = start
    files = paths([
      ...nul(git('diff', '--no-renames', '--name-only', '-z', start, '--')),
      ...nul(git('ls-files', '--others', '--exclude-standard', '-z')),
    ])
    tree = cleanTree()
    if (!o.brief && git('ls-tree', '--name-only', start, '--', domainPath).trim())
      previousIndex = makeIndex(
        JSON.parse(git('show', `${start}:${modulesPath}`)),
        JSON.parse(git('show', `${start}:${domainPath}`)),
      )
    if (git('ls-tree', '--name-only', start, '--', mapPath).trim())
      previous = validate(JSON.parse(git('show', `${start}:${mapPath}`)))
  } else files = []
  const imports = o.brief ? { paths: [], coverage: 'deferred' } : consumers(files, base)
  const plan = analyze(map, files, { previous, intent: o.intent, dependents: imports.paths })
  const domains = route(index, plan, { previous: previousIndex, intent: o.intent })
  const relatedTests = imports.paths.filter((f) =>
    /\/(?:__tests__|tests?)\/|\.(?:test|spec)\./.test(f),
  )
  const linked = linkedTests(
    [...files, ...relatedTests],
    [...plan.flows, ...domains.routes],
    read('arch/gate-couplings.json'),
    read('e2e/session-display/incidents.json'),
  )
  const input = o.peers ? read(o.peers) : { peers: [], complete: false }
  const peers = input.peers.map((p) => {
    const result = compare(plan, analyze(map, p.files, { previous }))
    const complete = (p.complete ?? input.complete) === true
    if (!complete && result.action === 'independent') result.action = 'unknown'
    return { name: p.name, ...result, complete }
  })
  for (const name of o.peer ?? []) {
    const end = revision(name)
    const start = git('merge-base', base ?? 'HEAD', end).trim()
    const changes = nul(git('diff', '--no-renames', '--name-only', '-z', start, end, '--'))
    peers.push({ name, ...compare(plan, analyze(map, changes, { previous })) })
  }
  const restricted = ['index-unavailable', 'broad-diff-use-domain-tests', 'deferred'].includes(
    imports.coverage,
  )
  let assignment = { available: false }
  try {
    const { selectGates } = await import('../select-gates.ts')
    assignment = allocate(files, selectGates(files).selected)
  } catch {
    // Unsupported runtime, failed Bash classifier or missing TS loader: no parity credit.
  }
  if (o.manifest && (initialTree !== tree || tree !== cleanTree())) throw Error('tree changed')
  const acceptance = project(
    plan,
    restricted ||
      !assignment.available ||
      domains.retired.length ||
      domains.unowned.length ||
      domains.stale.length
      ? null
      : tree,
    o.manifest ? read(o.manifest) : undefined,
    o.observations ? readObservations(o.observations) : [],
  )
  const fallback = [...new Set(plan.unknown.map(domainCheck))]
  const report = {
    schema: 1,
    fallback,
    assignment,
    domains,
    relatedTests,
    tree,
    base: base ?? null,
    ...plan,
    ...linked,
    imports,
    peers,
    peersComplete: input.complete === true && peers.every(p => p.complete !== false),
    acceptance,
  }
  console.log(o.json ? JSON.stringify(report, null, 2) : render(report))
}
try {
  const cwd = process.cwd()
  const root = fileURLToPath(new URL('../../', import.meta.url))
  if (resolve(cwd) !== resolve(root)) throw Error('run at repository root')
  await main()
} catch (e) {
  console.error(`变更范围未知，不能据此跳过验证：${e.message.split('\n')[0].slice(0, 200)}`)
  process.exitCode = 2
}
