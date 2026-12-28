import type { ExecContractT } from '../plugins/contracts/connectorSchema.js'
import { validateDeclarativeParams } from '../plugins/contracts/declarativeParams.js'
import type { OfficialMarketConnector } from '../plugins/contracts/official/index.js'
/** 每个动作都用实际编译出的合同走引擎；此模块没有发布或审批写入能力。 */
import { type EngineHttpDeps, engineHttpRequest } from './engine/driver.js'

export interface LiveCheck {
  action: string
  ok: boolean
  /** 只记录形状(条数、业务码),不记录内容。 */
  detail: string
}

/** 每个官方连接器的实测剧本:按顺序跑,后一步可以用前一步的结果拿参数。 */
type LivePlan = (
  run: (action: string, params: Record<string, unknown>) => Promise<unknown>,
) => Promise<LiveCheck[]>

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
}

function arrLen(v: unknown): number {
  return Array.isArray(v) ? v.length : -1
}

const BILI_LIVE_PLAN: LivePlan = async (run) => {
  const checks: LiveCheck[] = []
  const check = (action: string, ok: boolean, detail: string) => {
    checks.push({ action, ok, detail })
    return ok
  }
  const pop = asRecord(await run('popular', { ps: 3 }))
  const popList = asRecord(pop.data).list
  check('popular', pop.code === 0 && arrLen(popList) > 0, `code=${pop.code} n=${arrLen(popList)}`)
  const first = asRecord(Array.isArray(popList) ? popList[0] : undefined)
  const bvid = typeof first.bvid === 'string' ? first.bvid : ''

  const rank = asRecord(await run('rank', {}))
  const rankList = asRecord(rank.data).list
  check('rank', rank.code === 0 && arrLen(rankList) > 0, `code=${rank.code} n=${arrLen(rankList)}`)

  const search = asRecord(await run('search', { keyword: '科技' }))
  const hits = asRecord(search.data).result
  check('search', search.code === 0 && arrLen(hits) > 0, `code=${search.code} n=${arrLen(hits)}`)

  const video = asRecord(await run('video', { bvid }))
  const vd = asRecord(video.data)
  check(
    'video',
    video.code === 0 && typeof vd.aid === 'number' && typeof vd.cid === 'number',
    `code=${video.code} pages=${arrLen(vd.pages)}`,
  )

  const comments = asRecord(await run('comments', { oid: vd.aid, mode: 3 }))
  const replies = asRecord(comments.data).replies
  check(
    'comments',
    comments.code === 0 && arrLen(replies) >= 0,
    `code=${comments.code} n=${arrLen(replies)}`,
  )

  const dm = asRecord(await run('danmaku', { cid: vd.cid }))
  check(
    'danmaku',
    dm.code === 0 && dm.cid === vd.cid && typeof dm.total === 'number' && arrLen(dm.density) >= 0,
    `code=${dm.code} total=${String(dm.total)} n=${arrLen(dm.items)}`,
  )
  return checks
}

const LIVE_PLANS: Readonly<Record<string, LivePlan>> = { bili: BILI_LIVE_PLAN }

function soleOrigin(contract: ExecContractT): string {
  const origins = contract.credentialAudiencePolicy.apiOrigins
  if (origins.length !== 1) throw new Error('official connector must have exactly one api origin')
  return origins[0]
}

export async function verifyOfficialConnector(
  official: OfficialMarketConnector,
  contract: ExecContractT,
  deps: EngineHttpDeps | undefined,
): Promise<LiveCheck[]> {
  const plan = LIVE_PLANS[official.slug]
  if (plan === undefined) throw new Error(`no live verification plan for ${official.slug}`)
  const targetOrigin = soleOrigin(contract)
  const covered = new Set<string>()
  const checks = await plan(async (actionId, params) => {
    const action = contract.actions.find((a) => a.id === actionId)
    if (action === undefined) throw new Error(`live plan references unknown action ${actionId}`)
    covered.add(actionId)
    return engineHttpRequest({
      contract,
      action,
      credentialAudience: 'api',
      targetOrigin,
      resolvedCreds: {},
      params: validateDeclarativeParams(action, params),
      deps,
    })
  })
  // 每个动作都必须被实测覆盖,少一个就不算验证过。
  for (const a of contract.actions)
    if (!covered.has(a.id)) checks.push({ action: a.id, ok: false, detail: 'not exercised' })
  return checks
}
