/** Generate public prose only from reviewed fragments at an exact Git revision.
 * The published text lives in changelog.json; neither Git subjects nor ticket metadata are copy.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  bumpChangelogVersion,
  compareChangelogVersions,
  filterChangelogForEdition,
  findInternalLeakViolations,
  isSafeChangelogMediaSrc,
  parseChangelogVersion,
  resolveReleaseChannel,
  type ChangelogHighlight,
  type ChangelogRelease,
} from '@openclaude/protocol/changelog'

const dir = 'deploy/v5/changelog-candidates/'
const scriptDir = dirname(dirname(fileURLToPath(import.meta.url)))
const shaPattern = /^[a-f0-9]{40}$/
const ticketPattern = /^OCV5-[1-9][0-9]*$/
const banner = '## 同批确认：商业版更新日志'
type Meta = { id: string; source: string; base: string; ids: string[]; ticket: string }
type Entry = ChangelogRelease & { publication?: Meta }
type Log = { schemaVersion: 2; currentVersion: string; releases: Entry[] }
type Draft = ReturnType<typeof draft>

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd()
}
function parents(root: string, base: string, sha: string) {
  check(shaPattern.test(base) && shaPattern.test(sha), '需要完整的基线和目标 SHA')
  git(root, 'merge-base', '--is-ancestor', base, sha)
}
function readLog(root: string, sha: string): Log {
  check(shaPattern.test(sha), '需要完整 SHA')
  const log = JSON.parse(git(root, 'show', `${sha}:changelog.json`))
  check(log?.schemaVersion === 2 && Array.isArray(log.releases), '更新日志需要 schemaVersion 2')
  return log
}

function publicEntries(root: string, sha: string) {
  const log = JSON.parse(git(root, 'show', `${sha}:changelog.json`))
  if (log?.schemaVersion !== 2) return null
  check(Array.isArray(log.releases), '正式日志结构无效')
  return (log.releases as Entry[]).filter((r) => resolveReleaseChannel(r) === 'public')
}

function clean(text: unknown, limit: number): text is string {
  return (
    typeof text === 'string' &&
    !!text.trim() &&
    text.length <= limit &&
    !/[\p{Cc}\p{Cf}<>]|:\/\/|www\.|@|(?:^|\s)[a-f0-9]{7,40}(?:$|\s)|\]\(/iu.test(text)
  )
}
function highlight(root: string, source: string, raw: ChangelogHighlight): ChangelogHighlight {
  const { tag, title, description, tip, image } = raw
  check(
    ['feature', 'improvement', 'fix'].includes(tag) &&
      clean(title, 64) &&
      clean(description, 400) &&
      (tip === undefined || clean(tip, 240)),
    '候选内容格式不正确',
  )
  const h: ChangelogHighlight = { tag, title, description }
  if (tip) h.tip = tip
  if (image !== undefined) {
    check(
      image &&
        typeof image.src === 'string' &&
        isSafeChangelogMediaSrc(image.src) &&
        /^\/(?:changelog|tutorials)\/[\w/-]+\.(?:png|webp|jpe?g)$/.test(image.src) &&
        clean(image.alt, 120) &&
        (image.caption === undefined || clean(image.caption, 180)),
      '配图必须为站内公开图',
    )
    const path = `packages/web-react/public${image.src}`
    check(/^100644 blob /.test(git(root, 'ls-tree', source, '--', path)), `缺少配图：${path}`)
    h.image = { src: image.src, alt: image.alt }
    if (image.caption) h.image.caption = image.caption
  }
  check(isDeepStrictEqual(h, raw), '候选内容包含非公开字段')
  check(
    !findInternalLeakViolations({ title, version: '', date: '', highlights: [h] }).length,
    '候选包含内部信息，禁止发布',
  )
  return h
}

export function draft(root: string, base: string, source: string) {
  parents(root, base, source)
  const log = readLog(root, source)
  const used = new Set(log.releases.flatMap((r) => r.publication?.ids ?? []))
  const files = git(root, 'ls-tree', '-r', '--name-only', source, '--', dir)
    .split('\n')
    .filter(Boolean)
  const pending: { id: string; h: ChangelogHighlight }[] = []
  const carried = new Set(git(root, 'ls-tree', '-r', '--name-only', base, '--', dir).split('\n'))
  for (const file of files) {
    const id = file.slice(dir.length, -5)
    check(/^[a-z][a-z0-9-]{1,79}$/.test(id) && file === `${dir}${id}.json`, '候选路径不合法')
    if (used.has(id)) continue
    const { since = source, ...raw } = JSON.parse(git(root, 'show', `${source}:${file}`))
    parents(root, since, source)
    // A hotfix already present in the baseline is still owed if its fragment was not published.
    if (!carried.has(file) && since !== source) {
      const seen = spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', since, base])
      check(seen.status === 0 || seen.status === 1, '无法确认变更范围')
      if (seen.status === 0) continue
    }
    pending.push({ id, h: highlight(root, source, raw) })
  }
  const rank = ['feature', 'improvement', 'fix']
  pending.sort((a, b) => rank.indexOf(a.h.tag) - rank.indexOf(b.h.tag))
  const ids = pending.map((p) => p.id)
  const highlights = pending.map((p) => p.h)
  check(new Set(highlights.map((h) => h.title)).size === ids.length, '请合并重复标题的候选')
  if (!ids.length)
    return {
      base,
      source,
      log,
      ids,
      entry: null,
      id: '',
      message: '没有待发布的用户变化，保留现有版本。',
    }
  const previous = filterChangelogForEdition(log, { includePreview: true }).currentVersion
  const version = bumpChangelogVersion(previous, 'patch')
  check(
    parseChangelogVersion(version)?.channel === 'public' &&
      compareChangelogVersions(version, previous) > 0,
    '正式版本号无效',
  )
  const summary = `${['新功能', '体验优化', '问题修复']
    .flatMap((label, i) => {
      const count = highlights.filter((h) => h.tag === rank[i]).length
      return count ? [`${count} 项${label}`] : []
    })
    .join('、')}。`
  const date = new Date(Number(git(root, 'show', '-s', '--format=%ct', source)) * 1000 + 28800000)
    .toISOString()
    .slice(0, 10)
  const entry: ChangelogRelease = {
    version,
    date,
    channel: 'public',
    title: highlights
      .slice(0, 2)
      .map((h) => h.title)
      .join(' · '),
    summary,
    highlights,
  }
  const id = createHash('sha256').update(JSON.stringify({ base, source, ids, entry })).digest('hex')
  const message = [
    banner,
    `v${version} · ${entry.title}`,
    summary,
    '仅随本次商业版验证成功后公开，日期取实际生效日。回滚随版本恢复。',
    ...highlights.flatMap((h) => [
      `- ${h.title}：${h.description}`,
      ...(h.tip ? [`  使用提示：${h.tip}`] : []),
      ...(h.image ? [`  配图：${h.image.src} · ${h.image.alt} ${h.image.caption ?? ''}`] : []),
    ]),
    `发布基线：${base}`,
    `候选代码：${source}`,
    `公告校验：${id}`,
  ].join('\n')
  return { base, source, log, ids, entry, id, message }
}

function board(...args: string[]) {
  const output = execFileSync(
    join(scriptDir, 'v5-task-host.sh'),
    ['--uid', '3', 'ticket', ...args],
    {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  return JSON.parse(output)
}

// Git activity is an internal checklist, never announcement copy. Reviewers
// can spot unannotated changes without sending raw commits to the public API.
export function reviewCandidates(root: string, base: string, source: string) {
  parents(root, base, source)
  return git(
    root,
    'log',
    '--first-parent',
    '--format=%H',
    `${base}..${source}`,
    '--',
    'packages/web-react/src/components',
    'packages/web-react/src/hooks',
    'packages/commercial/src/http/routes',
    ':(exclude)**/*.test.*',
    ':(exclude)**/__tests__/**',
  )
    .split('\n')
    .filter(Boolean)
}

type Approval = {
  ticket: {
    id: string
    identifier: string
    approvedBy: string
    approvedAt: number
    body: string
    status: string
  }
  activity: {
    ticketId: string
    actor: string
    actorId: string
    action: string
    fromValue: string
    toValue: string
    field: string
    createdAt: number
  }[]
}
export function approved(proof: Approval, ticket: string, plan: Draft) {
  const { ticket: t, activity } = proof
  check(
    ticketPattern.test(ticket) &&
      t?.identifier === ticket &&
      ['ready', 'running', 'done'].includes(t.status) &&
      t.approvedBy === 'user:default' &&
      Number.isSafeInteger(t.approvedAt) &&
      t.approvedAt > 0 &&
      t.body.trimEnd().endsWith(`\n\n${plan.message}`) &&
      t.body.split(banner).length === 2 &&
      Array.isArray(activity) &&
      activity.every((e) => e.ticketId === t.id && Number.isSafeInteger(e.createdAt)),
    '缺少本次发布及日志的本人批准，或候选内容已漂移',
  )
  const approvals = activity.filter((e) => e.action === 'ticket_approved')
  const a = approvals[0]
  check(
    approvals.length === 1 &&
      a?.ticketId === t.id &&
      a.actor === 'human' &&
      a.actorId === t.approvedBy &&
      a.field === 'status' &&
      a.fromValue === 'backlog' &&
      a.toValue === 'ready' &&
      !activity.some(
        (e) => e.action === 'field_updated' && e.createdAt >= Math.min(a.createdAt, t.approvedAt),
      ),
    '审批来源非本人或批准后已改动，需重新确认',
  )
}
function verify(ticket: string, plan: Draft) {
  check(ticketPattern.test(ticket), '需要本人确认的发布单号')
  approved(board('get', ticket, '--with-activity'), ticket, plan)
}
export function materialize(plan: Draft, ticket: string): Log {
  const { id, source, base, ids, entry, log } = plan
  check(entry && ticketPattern.test(ticket), '没有可写入的日志')
  return {
    ...log,
    currentVersion: entry.version,
    releases: [{ ...entry, publication: { id, source, base, ids, ticket } }, ...log.releases],
  }
}

/** Rebuild the approved document from Git. A different tree must go through approval again. */
export function verifyBatch(root: string, base: string, target: string, authorize = verify) {
  parents(root, base, target)
  // Older installations predate the illustrated log. Only the exact original
  // release is grandfathered, never arbitrary copy claiming the same version.
  const before =
    publicEntries(root, base) ?? publicEntries(root, '31e719cd09755e36c471c37a937af614d5b90745')
  check(before, '无法确认既有正式公告')
  const after = publicEntries(root, target)
  if (isDeepStrictEqual(before, after)) return '-'
  const log = readLog(root, target)
  const latest = log.releases[0]?.publication
  check(
    latest && latest.base === base && shaPattern.test(latest.source),
    '发布基线变化或缺少公告审批',
  )
  parents(root, latest.source, target)
  check(
    git(root, 'diff', '--name-only', latest.source, target) === 'changelog.json',
    '批准后出现其他代码变化',
  )
  const plan = draft(root, base, latest.source)
  const history = publicEntries(root, latest.source)
  check(isDeepStrictEqual(before, history), '禁止改写已发布的历史')
  check(isDeepStrictEqual(materialize(plan, latest.ticket), log), '审批后公告内容或历史已改动')
  authorize(latest.ticket, plan)
  return plan.id
}

function main() {
  const { values: v } = parseArgs({
    options: {
      root: { type: 'string' },
      sha: { type: 'string' },
      base: { type: 'string' },
      request: { type: 'string' },
      apply: { type: 'string' },
      verify: { type: 'boolean' },
      pin: { type: 'boolean' },
      review: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  })
  const root = v.root ?? process.cwd()
  const source = v.sha ?? git(root, 'rev-parse', 'HEAD')
  const base = v.base
  check(
    base && shaPattern.test(base) && shaPattern.test(source),
    '请指定上次商业稳定版 --base 和目标 --sha 完整提交',
  )
  check(
    [v.request, v.apply, v.verify, v.pin, v.json, v.review].filter(Boolean).length <= 1,
    '操作互斥',
  )
  if (v.verify) return console.log(verifyBatch(root, base, source))
  const plan = draft(root, base, source)
  if (v.review) {
    return console.log(
      JSON.stringify({
        base,
        source,
        candidates: plan.ids,
        checkCommits: reviewCandidates(root, base, source),
      }),
    )
  }
  if (v.json)
    return console.log(
      JSON.stringify({ base, source, ids: plan.ids, entry: plan.entry, id: plan.id }),
    )
  if (v.pin) {
    if (plan.entry) {
      console.error(`有 ${plan.ids.length} 项待发布变化：${plan.entry.summary}`)
      throw new Error(
        '有待确认的更新日志：先走 notes --request / --apply，紧急或明确延期用 pin --defer-notes 原因',
      )
    }
    if (plan.log.releases[0]?.publication?.base !== base) {
      const changes = reviewCandidates(root, base, source)
      if (changes.length)
        console.error(
          `[更新日志] 本批有 ${changes.length} 个界面或入口提交但无待发素材。可用 notes --review 核对；不自动编造公告。`,
        )
    }
    return
  }
  if (v.request) {
    const text = readFileSync(v.request, 'utf8').trim()
    check(text && !text.includes(banner) && plan.entry, '发布说明为空、已含公告或本次无更新')
    const result = board(
      'create',
      '--project-id',
      'OCV5',
      '--type',
      'chore',
      '--priority',
      'P1',
      '--reporter',
      'agent:main',
      '--source',
      'chat',
      '--title',
      `[商业版发布审批] ${text.split('\n')[0]!.slice(0, 72)} · v${plan.entry.version} 更新日志`,
      '--body',
      `${text}\n\n${plan.message}`,
    )
    check(
      ticketPattern.test(result.ticket?.identifier) && result.ticket.status === 'backlog',
      '未能核实审批单，请先回查勿重复提交',
    )
    return console.log(`${result.ticket.identifier}\n${plan.message}`)
  }
  if (!v.apply) return console.log(plan.message)
  const path = join(root, 'changelog.json')
  check(
    plan.entry &&
      git(root, 'rev-parse', 'HEAD') === source &&
      !git(root, 'status', '--porcelain') &&
      lstatSync(path).isFile(),
    '须在候选提交的干净独立工作树写入，且草案非空',
  )
  verify(v.apply, plan)
  const next = materialize(plan, v.apply)
  check(
    git(root, 'rev-parse', 'HEAD') === source && !git(root, 'status', '--porcelain'),
    '工作树已变化',
  )
  const staging = `${path}.new-${process.pid}`
  writeFileSync(staging, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' })
  renameSync(staging, path)
  console.log(`已写入经本人确认的 v${next.currentVersion}，仅将 changelog.json 提交受保护 PR。`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main()
  } catch (e) {
    console.error(`[更新日志] ${e instanceof Error ? e.message : '处理失败'}`)
    process.exitCode = 2
  }
}
