import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { Pool, PoolClient, QueryResult } from 'pg'

import { signAccess } from '../auth/jwt.js'
import type { CommercialConfig } from '../config.js'
import type { FlowBridgeHub } from '../flow/hub.js'
import type { GrokRunner } from '../grok/visionProxy.js'
import { authenticateActiveCommercialUser } from '../http/activeUserAuth.js'
import { pilotRoute } from '../http/routes/pilotDecision.js'
import type { Decision } from '../http/routes/pilotProtocol.js'
import type { CommercialHttpDeps, RequestContext } from '../http/routes/shared.js'
import { HttpError } from '../http/util.js'
import { createStudioFromConfig } from '../media-studio/assemble.js'
import type { StudioBlobStore } from '../media-studio/blobs.js'
import type { CreativeJob } from '../media-studio/orchestrator/creativeContract.js'
import {
  type CreativeRunner,
  audioOutput,
  localSound,
  makePersonalRunner,
} from '../media-studio/orchestrator/creativeRunner.js'
import {
  creativeJobCreditPrice,
  directorQuotes,
  failCreative,
  queueCreative,
  runCreative,
} from '../media-studio/orchestrator/creativeStudio.js'
import { executeTask } from '../media-studio/orchestrator/execute.js'
import type { ExecuteDeps } from '../media-studio/orchestrator/executeHelpers.js'
import { type AudioPool, withGoogleAudio } from '../media-studio/orchestrator/googleAudio.js'
import type { ProviderRegistry } from '../media-studio/providers/registry.js'
import type { StudioTask } from '../media-studio/queue.js'
import { PILOT_DECISION_MODEL } from '../platformDefaults.js'

const emptyRegistry: ProviderRegistry = {
  list: () => [],
  get: () => undefined,
  candidates: () => [],
  describe: () => ({ kinds: [] }),
}

interface MockBillingDb {
  users: Map<string, { credits: bigint; periodCredits: bigint }>
  orgs: Map<string, { id: string; credits: bigint; periodCredits: bigint; status: string }>
  memberships: Map<
    string,
    { orgId: string; billingEnabled: boolean; monthlyOrgBudget: bigint | null; status: string }
  >
  projects: Map<
    string,
    {
      id: string
      userId: string
      status: string
      budgetCredits: bigint
      spentCredits: bigint
      reservedCredits: bigint
      settings: Record<string, unknown>
    }
  >
  assets: Map<
    string,
    {
      id: string
      projectId: string
      userId: string
      kind: string
      name: string
      blobSha: string | null
      meta: Record<string, unknown>
    }
  >
  takes: Map<
    string,
    {
      id: string
      projectId: string
      ownerKind: string
      ownerId: string
      provider: string
      model: string
      op: string
      status: string
      costCredits: bigint
      blobSha: string | null
      errorCode: string | null
      meta: Record<string, unknown>
    }
  >
  tasks: Map<
    string,
    {
      id: string
      projectId: string
      kind: string
      status: string
      payload: Record<string, unknown>
      idempotencyKey: string
      reservedCredits: bigint
      leaseOwner: string | null
      leaseEpoch: number
      attempts: number
      execRequestId: string
      lastError: string | null
    }
  >
  charges: Map<
    string,
    {
      id: number
      userId: string
      projectId: string
      requestId: string
      kind: string
      costCredits: bigint
      ledgerId: bigint | null
    }
  >
  ledger: Array<{
    id: bigint
    userId: string
    orgId: string | null
    delta: bigint
    balanceAfter: bigint
    reason: string
    bucket: string
    refType: string | null
    refId: string | null
    memo: string | null
  }>
  rateEvents: Array<{ scope: string; key: string }>
  pool: Pool
  client: PoolClient
  leaseTask(taskId: string, owner?: string): StudioTask
}

function createMockBillingDb(): MockBillingDb {
  const users = new Map<string, { credits: bigint; periodCredits: bigint }>()
  const orgs = new Map<string, { id: string; credits: bigint; periodCredits: bigint; status: string }>()
  const memberships = new Map<
    string,
    { orgId: string; billingEnabled: boolean; monthlyOrgBudget: bigint | null; status: string }
  >()
  const projects = new Map<
    string,
    {
      id: string
      userId: string
      status: string
      budgetCredits: bigint
      spentCredits: bigint
      reservedCredits: bigint
      settings: Record<string, unknown>
    }
  >()
  const assets = new Map<
    string,
    {
      id: string
      projectId: string
      userId: string
      kind: string
      name: string
      blobSha: string | null
      meta: Record<string, unknown>
    }
  >()
  const takes = new Map<
    string,
    {
      id: string
      projectId: string
      ownerKind: string
      ownerId: string
      provider: string
      model: string
      op: string
      status: string
      costCredits: bigint
      blobSha: string | null
      errorCode: string | null
      meta: Record<string, unknown>
    }
  >()
  const tasks = new Map<
    string,
    {
      id: string
      projectId: string
      kind: string
      status: string
      payload: Record<string, unknown>
      idempotencyKey: string
      reservedCredits: bigint
      leaseOwner: string | null
      leaseEpoch: number
      attempts: number
      execRequestId: string
      lastError: string | null
    }
  >()
  const charges = new Map<
    string,
    {
      id: number
      userId: string
      projectId: string
      requestId: string
      kind: string
      costCredits: bigint
      ledgerId: bigint | null
    }
  >()
  const ledger: MockBillingDb['ledger'] = []
  const rateEvents: Array<{ scope: string; key: string }> = []
  let nextLedgerId = 1n
  let nextChargeId = 1

  const ok = <T extends Record<string, unknown>>(rows: T[], rowCount = rows.length): QueryResult<T> =>
    ({ rows, rowCount, command: '', oid: 0, fields: [] }) as QueryResult<T>

  async function runQuery(sqlRaw: string, params: unknown[] = []): Promise<QueryResult<any>> {
    const sql = sqlRaw.replace(/\s+/g, ' ').trim()

    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return ok([])
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) return ok([{ pg_advisory_xact_lock: '' }])

    // Lock / inspect studio_projects
    if (sql.startsWith('SELECT status,settings FROM studio_projects WHERE id=$1 AND user_id=$2')) {
      const p = projects.get(String(params[0]))
      if (!p || p.userId !== String(params[1])) return ok([])
      return ok([{ status: p.status, settings: p.settings }])
    }
    if (
      sql.startsWith(
        "SELECT 1 FROM studio_projects WHERE id=$1 AND user_id=$2 AND status NOT IN ('failed','canceled')",
      )
    ) {
      const p = projects.get(String(params[0]))
      if (!p || p.userId !== String(params[1]) || p.status === 'failed' || p.status === 'canceled')
        return ok([])
      return ok([{ '?column?': 1 }])
    }
    if (sql.startsWith("SELECT status, deleted_at IS NOT NULL AS deleted, settings->>'awaitingReason' AS reason FROM studio_projects")) {
      const p = projects.get(String(params[0]))
      if (!p) return ok([])
      return ok([{ status: p.status, deleted: false, reason: (p.settings.awaitingReason as string | null) ?? null }])
    }

    // Duplicate creative asset check
    if (sql.includes("FROM studio_assets WHERE project_id=$1 AND user_id=$2 AND meta->>'source'='director_tools' AND meta->>'requestId'=$3")) {
      const [projectId, uid, reqId, jobJson] = params.map(String)
      for (const a of assets.values()) {
        if (
          a.projectId === projectId &&
          a.userId === uid &&
          a.meta.source === 'director_tools' &&
          a.meta.requestId === reqId
        ) {
          return ok([{ id: a.id, same: JSON.stringify(a.meta.job) === jobJson }])
        }
      }
      return ok([])
    }

    // Active studio_tasks count
    if (sql.startsWith("SELECT 1 FROM studio_tasks WHERE project_id=$1 AND status IN ('queued','leased') AND kind IN ('gen','creative','qa')")) {
      const projectId = String(params[0])
      const active = [...tasks.values()].filter(
        (t) =>
          t.projectId === projectId &&
          (t.status === 'queued' || t.status === 'leased') &&
          ['gen', 'creative', 'qa'].includes(t.kind),
      )
      return ok(active.map(() => ({ '?column?': 1 })))
    }

    // getBalanceBreakdown
    if (sql.startsWith('SELECT u.credits::text AS wallet, COALESCE(us.period_credits, 0)::text AS period FROM users u')) {
      const u = users.get(String(params[0]))
      if (!u) return ok([])
      return ok([{ wallet: u.credits.toString(), period: u.periodCredits.toString() }])
    }

    // getOrgSpendableForUser
    if (sql.includes('FROM org_memberships m JOIN orgs o ON o.id = m.org_id LEFT JOIN org_subscriptions os')) {
      const m = memberships.get(String(params[0]))
      if (!m || m.status !== 'active' || !m.billingEnabled) return ok([])
      const o = orgs.get(m.orgId)
      if (!o || o.status !== 'active') return ok([])
      return ok([
        {
          spendable: (o.credits + o.periodCredits).toString(),
          org_id: o.id,
          monthly_org_budget: m.monthlyOrgBudget?.toString() ?? null,
        },
      ])
    }

    // resolveOrgBillingContext
    if (sql.includes('SELECT m.org_id::text AS org_id, m.billing_enabled, m.monthly_org_budget::text AS monthly_org_budget FROM org_memberships m')) {
      const m = memberships.get(String(params[0]))
      if (!m || m.status !== 'active') return ok([])
      const o = orgs.get(m.orgId)
      if (!o || o.status !== 'active') return ok([])
      return ok([
        {
          org_id: o.id,
          billing_enabled: m.billingEnabled,
          monthly_org_budget: m.monthlyOrgBudget?.toString() ?? null,
        },
      ])
    }

    // sumMemberOrgMonthSpend
    if (sql.includes('SELECT COALESCE(SUM(-cl.delta), 0)::text AS spent FROM credit_ledger cl')) {
      const [orgId, uid] = params.map(String)
      let sum = 0n
      for (const row of ledger) {
        if (
          row.orgId === orgId &&
          row.userId === uid &&
          (row.bucket === 'org_period' || row.bucket === 'org_wallet') &&
          row.delta < 0n
        ) {
          sum += -row.delta
        }
      }
      return ok([{ spent: sum.toString() }])
    }

    // In-flight reserved credits sum (personal or other org members)
    if (sql.startsWith('SELECT COALESCE(SUM(t.reserved_credits), 0)::text AS reserved FROM studio_tasks t JOIN studio_projects p')) {
      if (sql.includes('JOIN org_memberships m')) {
        const orgId = String(params[0])
        const excludeUid = String(params[1])
        let sum = 0n
        for (const t of tasks.values()) {
          const p = projects.get(t.projectId)
          if (!p || p.userId === excludeUid) continue
          const m = memberships.get(p.userId)
          if (
            m &&
            m.orgId === orgId &&
            m.status === 'active' &&
            m.billingEnabled &&
            (t.status === 'queued' || t.status === 'leased') &&
            t.reservedCredits > 0n
          ) {
            sum += t.reservedCredits
          }
        }
        return ok([{ reserved: sum.toString() }])
      }
      const uid = String(params[0])
      let sum = 0n
      for (const t of tasks.values()) {
        const p = projects.get(t.projectId)
        if (p?.userId === uid && (t.status === 'queued' || t.status === 'leased') && t.reservedCredits > 0n) {
          sum += t.reservedCredits
        }
      }
      return ok([{ reserved: sum.toString() }])
    }

    // reserveAudio rate_limit_events
    if (sql.includes("FROM rate_limit_events WHERE scope='studio.google-audio'")) {
      const uid = String(params[0])
      const total = rateEvents.filter((e) => e.scope === 'studio.google-audio').length
      const mine = rateEvents.filter((e) => e.scope === 'studio.google-audio' && e.key === uid).length
      const pending = [...tasks.values()].filter(
        (t) =>
          (t.status === 'queued' || t.status === 'leased') &&
          t.payload.sharedAudio === true,
      ).length
      return ok([{ mine, total, pending }])
    }
    if (sql.startsWith("INSERT INTO rate_limit_events(scope,key,blocked) SELECT 'studio.google-audio'")) {
      const uid = String(params[0])
      const count = Number(params[1])
      for (let i = 0; i < count; i++) rateEvents.push({ scope: 'studio.google-audio', key: uid })
      return ok([], count)
    }

    // Insert studio_assets
    if (sql.startsWith('INSERT INTO studio_assets(')) {
      const [id, projectId, userId, name, metaJson] = params.map(String)
      assets.set(id!, {
        id: id!,
        projectId: projectId!,
        userId: userId!,
        kind: 'reference',
        name: name!,
        blobSha: null,
        meta: JSON.parse(metaJson!),
      })
      return ok([], 1)
    }

    // Insert studio_takes
    if (sql.startsWith('INSERT INTO studio_takes(')) {
      const [id, projectId, ownerId, model, op] = params.map(String)
      takes.set(id!, {
        id: id!,
        projectId: projectId!,
        ownerKind: 'bible',
        ownerId: ownerId!,
        provider: 'studio-creative',
        model: model!,
        op: op!,
        status: 'queued',
        costCredits: 0n,
        blobSha: null,
        errorCode: null,
        meta: {},
      })
      return ok([], 1)
    }

    // Increment project reserved_credits (with budget_credits check when called via reserveBudget)
    if (sql.startsWith('UPDATE studio_projects SET reserved_credits = reserved_credits + $2')) {
      const p = projects.get(String(params[0]))
      if (!p) return ok([], 0)
      const est = BigInt(String(params[1]))
      if (sql.includes('budget_credits') && p.spentCredits + p.reservedCredits + est > p.budgetCredits) {
        return ok([], 0)
      }
      p.reservedCredits += est
      return ok([{ id: p.id }], 1)
    }

    // enqueueStudioTask
    if (sql.startsWith('INSERT INTO studio_tasks(')) {
      const id = String(params[0])
      const projectId = String(params[1])
      const kind = String(params[2])
      const payload = JSON.parse(String(params[3]))
      const idempotencyKey = String(params[4])
      const reservedCredits = BigInt(String(params[8]))
      const execRequestId = String(params[9])
      for (const existing of tasks.values()) {
        if (existing.idempotencyKey === idempotencyKey) return ok([], 0)
      }
      tasks.set(id, {
        id,
        projectId,
        kind,
        status: 'queued',
        payload,
        idempotencyKey,
        reservedCredits,
        leaseOwner: null,
        leaseEpoch: 0,
        attempts: 0,
        execRequestId,
        lastError: null,
      })
      return ok([{ id }], 1)
    }

    // appendStudioEvent
    if (sql.startsWith('INSERT INTO studio_events(')) return ok([], 1)

    // withLease ownership check
    if (sql.startsWith("SELECT 1 FROM studio_tasks WHERE id = $1 AND lease_owner = $2 AND lease_epoch = $3 AND status = 'leased' FOR UPDATE")) {
      const t = tasks.get(String(params[0]))
      if (!t || t.leaseOwner !== String(params[1]) || t.leaseEpoch !== Number(params[2]) || t.status !== 'leased')
        return ok([])
      return ok([{ '?column?': 1 }])
    }

    // runCreative: queued -> running
    if (sql.startsWith("UPDATE studio_takes t SET status='running' FROM studio_assets a")) {
      const [assetId, projectId, takeId] = params.map(String)
      const a = assets.get(assetId!)
      const tk = takes.get(takeId!)
      const p = projects.get(projectId!)
      if (
        !a ||
        !tk ||
        !p ||
        a.projectId !== projectId ||
        tk.projectId !== projectId ||
        tk.ownerId !== assetId ||
        tk.status !== 'queued' ||
        p.status === 'failed' ||
        p.status === 'canceled'
      )
        return ok([])
      tk.status = 'running'
      return ok([{ uid: a.userId, job: a.meta.job }])
    }

    // runCreative: running -> succeeded
    if (sql.startsWith("UPDATE studio_takes SET status='succeeded',blob_sha=$2,cost_credits=$3")) {
      const [takeId, blobSha, costStr, infoJson, projectId] = params
      const tk = takes.get(String(takeId))
      if (!tk || tk.projectId !== String(projectId) || tk.status !== 'running') return ok([], 0)
      tk.status = 'succeeded'
      tk.blobSha = blobSha ? String(blobSha) : null
      tk.costCredits = BigInt(String(costStr))
      tk.meta = { ...tk.meta, ...JSON.parse(String(infoJson)) }
      return ok([{ id: tk.id }], 1)
    }

    if (sql.startsWith('UPDATE studio_takes SET cost_credits=$2 WHERE id=$1 AND project_id=$3')) {
      const tk = takes.get(String(params[0]))
      if (!tk || tk.projectId !== String(params[2])) return ok([], 0)
      tk.costCredits = BigInt(String(params[1]))
      return ok([], 1)
    }

    if (sql.startsWith('UPDATE studio_assets SET blob_sha=$2,meta=meta||$3::jsonb WHERE id=$1 AND project_id=$4')) {
      const a = assets.get(String(params[0]))
      if (!a || a.projectId !== String(params[3])) return ok([], 0)
      a.blobSha = params[1] ? String(params[1]) : null
      a.meta = { ...a.meta, ...JSON.parse(String(params[2])) }
      return ok([], 1)
    }

    // failCreative / cancel take
    if (sql.startsWith("UPDATE studio_takes SET status='failed',error_code='CREATIVE_FAILED'")) {
      const tk = takes.get(String(params[0]))
      if (!tk || tk.projectId !== String(params[1]) || !['queued', 'running'].includes(tk.status))
        return ok([], 0)
      tk.status = 'failed'
      tk.errorCode = 'CREATIVE_FAILED'
      return ok([], 1)
    }
    if (sql.startsWith("UPDATE studio_takes SET status='canceled',finished_at=NOW() WHERE id=$1 AND project_id=$2")) {
      const tk = takes.get(String(params[0]))
      if (!tk || tk.projectId !== String(params[1]) || !['queued', 'running'].includes(tk.status))
        return ok([], 0)
      tk.status = 'canceled'
      return ok([], 1)
    }

    // studio_charges SELECT & INSERT
    if (sql.startsWith('SELECT cost_credits::text AS cost_credits FROM studio_charges WHERE user_id=$1 AND request_id=$2')) {
      const key = `${params[0]}:${params[1]}`
      const c = charges.get(key)
      return c ? ok([{ cost_credits: c.costCredits.toString() }]) : ok([])
    }
    if (sql.startsWith('INSERT INTO studio_charges(')) {
      const [uid, projectId, requestId, costStr, ledgerIdStr] = params
      const key = `${uid}:${requestId}`
      if (charges.has(key)) return ok([], 0)
      const id = nextChargeId++
      charges.set(key, {
        id,
        userId: String(uid),
        projectId: String(projectId),
        requestId: String(requestId),
        kind: 'music',
        costCredits: BigInt(String(costStr)),
        ledgerId: ledgerIdStr ? BigInt(String(ledgerIdStr)) : null,
      })
      return ok([{ id: String(id) }], 1)
    }

    // spendTwoBucket locks & updates
    if (sql.startsWith("SELECT credits::text AS credits FROM orgs WHERE id = $1::bigint AND status = 'active' FOR UPDATE")) {
      const o = orgs.get(String(params[0]))
      if (!o || o.status !== 'active') return ok([])
      return ok([{ credits: o.credits.toString() }])
    }
    if (sql.startsWith('SELECT id::text AS id, period_credits::text AS period_credits FROM org_subscriptions')) {
      const o = orgs.get(String(params[0]))
      if (!o || o.periodCredits <= 0n) return ok([])
      return ok([{ id: `os-${o.id}`, period_credits: o.periodCredits.toString() }])
    }
    if (sql.startsWith('SELECT credits::text AS credits FROM users WHERE id = $1 FOR UPDATE')) {
      const u = users.get(String(params[0]))
      if (!u) return ok([])
      return ok([{ credits: u.credits.toString() }])
    }
    if (sql.startsWith('SELECT id::text AS id, period_credits::text AS period_credits FROM user_subscriptions')) {
      const uid = String(params[0])
      const u = users.get(uid)
      if (!u || u.periodCredits <= 0n) return ok([])
      return ok([{ id: `us-${uid}`, period_credits: u.periodCredits.toString() }])
    }
    if (sql.startsWith('UPDATE org_subscriptions SET period_credits = $1')) {
      const orgId = String(params[1]).replace(/^os-/, '')
      const o = orgs.get(orgId)
      if (o) o.periodCredits = BigInt(String(params[0]))
      return ok([], 1)
    }
    if (sql.startsWith('UPDATE orgs SET credits = $1')) {
      const o = orgs.get(String(params[1]))
      if (o) o.credits = BigInt(String(params[0]))
      return ok([], 1)
    }
    if (sql.startsWith('UPDATE user_subscriptions SET period_credits = $1')) {
      const uid = String(params[1]).replace(/^us-/, '')
      const u = users.get(uid)
      if (u) u.periodCredits = BigInt(String(params[0]))
      return ok([], 1)
    }
    if (sql.startsWith('UPDATE users SET credits = $1 WHERE id = $2')) {
      const u = users.get(String(params[1]))
      if (u) u.credits = BigInt(String(params[0]))
      return ok([], 1)
    }
    if (sql.startsWith('INSERT INTO credit_ledger')) {
      const id = nextLedgerId++
      ledger.push({
        id,
        userId: String(params[0]),
        delta: BigInt(String(params[1])),
        balanceAfter: BigInt(String(params[2])),
        reason: String(params[3]),
        bucket: String(params[4]),
        refType: params[5] ? String(params[5]) : null,
        refId: params[6] ? String(params[6]) : null,
        memo: params[7] ? String(params[7]) : null,
        orgId: params[8] ? String(params[8]) : null,
      })
      return ok([{ id: id.toString() }], 1)
    }

    // bookTaskCharge
    if (sql.startsWith('WITH t AS ( SELECT id, reserved_credits AS held')) {
      const taskId = String(params[0])
      const projectId = String(params[1])
      const charged = BigInt(String(params[2]))
      const release = Boolean(params[3])
      const t = tasks.get(taskId)
      const p = projects.get(projectId)
      if (!t || !p || t.projectId !== projectId) return ok([])
      const held = t.reservedCredits
      const booked = BigInt(String(t.payload.booked ?? '0'))
      t.payload = { ...t.payload, booked: charged.toString() }
      if (release) t.reservedCredits = 0n
      const delta = charged - booked
      const released = release ? held : 0n
      p.spentCredits = p.spentCredits + delta > 0n ? p.spentCredits + delta : 0n
      p.reservedCredits = p.reservedCredits - released > 0n ? p.reservedCredits - released : 0n
      return ok([{ delta: delta.toString(), released: released.toString() }], 1)
    }

    // finishStudioTask
    if (sql.startsWith('UPDATE studio_tasks SET status=$4, last_error=$5, lease_owner=NULL')) {
      const t = tasks.get(String(params[0]))
      if (!t || t.leaseOwner !== String(params[1]) || t.leaseEpoch !== Number(params[2]) || t.status !== 'leased')
        return ok([], 0)
      t.status = String(params[3])
      t.lastError = params[4] ? String(params[4]) : null
      t.leaseOwner = null
      return ok([], 1)
    }

    throw new Error(`Unexpected SQL in MockBillingDb: ${sql}`)
  }

  const client = {
    query: runQuery,
    release() {},
  } as unknown as PoolClient

  const pool = {
    query: runQuery,
    connect: async () => client,
  } as unknown as Pool

  return {
    users,
    orgs,
    memberships,
    projects,
    assets,
    takes,
    tasks,
    charges,
    ledger,
    rateEvents,
    pool,
    client,
    leaseTask(taskId: string, owner = 'worker-a'): StudioTask {
      const t = tasks.get(taskId)
      assert.ok(t, `task ${taskId} exists`)
      t.status = 'leased'
      t.leaseOwner = owner
      t.leaseEpoch += 1
      t.attempts += 1
      return {
        id: t.id,
        owner,
        epoch: t.leaseEpoch,
        projectId: t.projectId,
        kind: t.kind,
        payload: { ...t.payload },
        attempts: t.attempts,
        execRequestId: t.execRequestId,
        affinity: null,
        providerJobRef: null,
        reservedCredits: t.reservedCredits,
        failover: false,
      }
    },
  }
}

describe('OCV5-1564 Track 2: Commercial Creative decoupling, fixed-credit billing & Pilot', () => {
  test('createStudioFromConfig assembles creative in commercial edition (personalStudio=false), allows non-uid3 audio/music/upscale/ambient, and blocks gcli even for uid=3', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'oc-studio-commercial-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const flowCalls: string[] = []
    const wavBytes = localSound({ kind: 'ambient', sound: 'chime', seconds: 2 })
    const mp4Bytes = Buffer.from('00000018ftypmp42')

    const fakeFlowHub = {
      isAllowed: (uid: string) => uid !== '999',
      bridgeOnline: () => true,
      pricingSummary: () => ({ multiplier: 10, imageCredits: 10 }),
      view: async () => null,
      poolView: () => ({ managed: true }),
      musicReady: () => true,
      musicDelivery: () => undefined,
      withMusic: async (uid: string, fn: (slot: unknown) => Promise<Buffer>) => {
        flowCalls.push(`music:${uid}`)
        void fn
        return wavBytes
      },
      poolUpscaleOnline: () => true,
      upscalePooled: async (uid: string, flowJob: string, scale: '1080p' | '4k') => {
        flowCalls.push(`upscale:${uid}:${flowJob}:${scale}`)
        return { bytes: mp4Bytes, mime: 'video/mp4', durationMs: 5000 }
      },
    } as unknown as FlowBridgeHub

    const audioPool: AudioPool = {
      state: (route) => (route === 'gemini' || route === 'openai' ? 'ready' : 'empty'),
      select: async () => ({ memberId: 'm1', apiKey: 'test-key' }),
      report: async () => {},
    }

    const cfg = {
      OC_STUDIO_ENABLED: true,
      OC_STUDIO_ROOT: root,
      OC_STUDIO_ALLOW_ALL: true,
    } as unknown as CommercialConfig

    const fakePool = {
      query: async () => ({ rows: [], rowCount: 0 }),
    } as unknown as Pool

    const studio = await createStudioFromConfig(cfg, fakePool, {
      personalStudio: false,
      flowHub: fakeFlowHub,
      audioPool,
    })

    assert.ok(studio?.creative, 'commercial studio must assemble creative when flowHub/audioPool present')
    const creative = studio!.creative!

    assert.equal(creative.allowed('52'), true)
    assert.equal(creative.allowed('3'), true)
    assert.equal(creative.allowed('999'), false)

    // Both uid=52 and uid=3 must have engine=false (gcli strictly disabled in commercial mode!)
    for (const uid of ['52', '3']) {
      const caps = creative.capabilities(uid)
      assert.equal(caps.engine, false, `commercial uid=${uid} must never have gcli engine`)
      assert.equal(caps.audioOnly, true)
      assert.equal(caps.sharedAudio, true)
      assert.equal(caps.audioReady, true)
      assert.equal(caps.openaiReady, true)
      assert.equal(caps.subscriptionMusic, true)
      assert.equal(caps.upscale, true)
      assert.equal(caps.sharedUpscale, true)
      assert.equal(caps.sharedAmbient, true)
    }

    // Strictly forbid gcli paths (captions, or non-shared voice/music) even for uid=3
    await assert.rejects(
      creative.run('3', { kind: 'captions', sourceId: randomUUID() }, {}, new AbortController().signal, false),
      { message: 'CREATIVE_DISABLED' },
    )
    await assert.rejects(
      creative.run('3', { kind: 'voice', voice: 'Kore', prompt: '测试' }, {}, new AbortController().signal, false),
      { message: 'CREATIVE_DISABLED' },
    )

    // Commercial non-uid3 user runs Flow Music, Flow 4K Upscale, and local Ambient
    const musicOut = await creative.run(
      '52',
      { kind: 'music', channel: 'flow-music', prompt: '温暖钢琴', instrumental: true },
      {},
      new AbortController().signal,
      true,
    )
    assert.equal(musicOut.mime, 'audio/wav')
    assert.equal(musicOut.durationMs, 2000)

    const upOut = await creative.run(
      '52',
      { kind: 'upscale', sourceId: randomUUID(), scale: '4k' },
      { flowJob: 'fj-commercial-1', durationMs: 5000 },
      new AbortController().signal,
      false,
    )
    assert.equal(upOut.mime, 'video/mp4')
    assert.equal(upOut.durationMs, 5000)

    const ambOut = await creative.run(
      '52',
      { kind: 'ambient', sound: 'rain', seconds: 2 },
      {},
      new AbortController().signal,
      false,
    )
    assert.equal(ambOut.mime, 'audio/wav')
    assert.equal(ambOut.durationMs, 2000)

    assert.deepEqual(flowCalls, ['music:52', 'upscale:52:fj-commercial-1:4k'])

    // Commercial edition WITHOUT flowHub still assembles creative for studioAudioPool + ambient
    const studioNoHub = await createStudioFromConfig(cfg, fakePool, {
      personalStudio: false,
      audioPool,
    })
    assert.ok(studioNoHub?.creative)
    assert.equal(studioNoHub!.creative!.allowed('77'), true)
    assert.equal(studioNoHub!.creative!.capabilities('77').engine, false)
    assert.equal(studioNoHub!.creative!.capabilities('77').audioReady, true)
    assert.equal(studioNoHub!.creative!.capabilities('77').sharedAmbient, true)
  })

  test('makePersonalRunner with personalStudio=false refuses uid=3 and withGoogleAudio supports shared SFX without gcli', async () => {
    const personalDisabled = await makePersonalRunner(
      { isAllowed: () => true, bridgeOnline: () => true, view: async () => null },
      'el-key',
      { personalStudio: false },
    )
    assert.equal(personalDisabled.allowed('3'), false)
    assert.equal(personalDisabled.capabilities('3').engine, false)
    await assert.rejects(
      personalDisabled.run('3', { kind: 'ambient', sound: 'rain', seconds: 1 }, {}, new AbortController().signal),
      { message: 'CREATIVE_DISABLED' },
    )

    let sfxCalled = 0
    const sfxRunner = withGoogleAudio(
      {
        allowed: () => false,
        capabilities: () => ({ engine: false, edge: false, upscale: false, sfx: true }),
        run: async () => assert.fail('must never call privateRunner'),
      },
      () => true,
      { state: () => 'empty', select: async () => null, report: async () => {} },
      fetch,
      undefined,
      {
        sharedAmbient: true,
        sharedSfx: true,
        runSfx: async (job) => {
          sfxCalled++
          return audioOutput(localSound({ kind: 'ambient', sound: 'impact', seconds: job.seconds }))
        },
      },
    )
    assert.equal(sfxRunner.capabilities('88').sfx, true)
    assert.equal(sfxRunner.capabilities('88').sharedSfx, true)
    const out = await sfxRunner.run(
      '88',
      { kind: 'sfx', prompt: 'thunder clap', seconds: 2 },
      {},
      new AbortController().signal,
      false,
    )
    assert.equal(sfxCalled, 1)
    assert.equal(out.durationMs, 2000)
  })

  test('creativeJobCreditPrice and directorQuotes return exact fixed prices (10 / 20 / 0)', () => {
    const sid = randomUUID()
    const jobs: CreativeJob[] = [
      { kind: 'voice', voice: 'Kore', prompt: '你好' },
      { kind: 'voice', channel: 'openai', voice: 'coral', prompt: 'hello' },
      { kind: 'dialogue', voice: 'Kore', voice2: 'Puck', prompt: 'A: 你好\nB: 在呢' },
      { kind: 'edge', voice: 'zh-CN-XiaoxiaoNeural', prompt: '微软朗读' },
      { kind: 'sfx', prompt: 'door slam', seconds: 3 },
      { kind: 'music', prompt: 'jazz', instrumental: true },
      { kind: 'music', channel: 'flow-music', prompt: 'piano', instrumental: true },
      { kind: 'upscale', sourceId: sid, scale: '1080p' },
      { kind: 'upscale', sourceId: sid, scale: '4k' },
      { kind: 'ambient', sound: 'rain', seconds: 3 },
      { kind: 'captions', sourceId: sid },
    ]
    assert.deepEqual(
      jobs.map((j) => creativeJobCreditPrice(j)),
      [10n, 10n, 10n, 10n, 10n, 20n, 20n, 20n, 20n, 0n, 0n],
    )

    const runner: CreativeRunner = {
      allowed: () => true,
      capabilities: () => ({
        sharedAudio: true,
        audioReady: true,
        openaiReady: true,
        apiMusicReady: true,
        subscriptionMusic: true,
        sharedEdge: true,
        sharedUpscale: true,
        sharedAmbient: true,
        sharedSfx: true,
        sfx: true,
        engine: false,
        upscale: true,
        edge: true,
        audioOnly: true,
      }),
      run: async () => ({ mime: 'audio/wav', bytes: Buffer.alloc(0), durationMs: 1000 }),
    }
    const deps = {
      pool: {} as Pool,
      blobs: {} as StudioBlobStore,
      providers: emptyRegistry,
      creative: runner,
      systemVoices: async () => [],
    } satisfies ExecuteDeps

    assert.deepEqual(
      directorQuotes(deps, '52', [
        { kind: 'voice', voice: 'Kore', prompt: '旁白' },
        { kind: 'music', channel: 'flow-music', prompt: '配乐', instrumental: true },
        { kind: 'ambient', sound: 'wind', seconds: 2 },
      ]),
      [10, 20, 0],
    )
    assert.deepEqual(
      directorQuotes(deps, '52', [
        { kind: 'sfx', prompt: 'footsteps', seconds: 2 },
        { kind: 'upscale', sourceId: sid, scale: '4k' },
      ]),
      [10, 20],
    )
  })

  test('Creative billing closed loop: 402 on insufficient balance, reserve+debit+studio_charges on success, idempotent no double-charge, 0 charge + release on fail/cancel, org wallet support', async () => {
    const db = createMockBillingDb()
    const uid = '52'
    const projectId = randomUUID()
    db.users.set(uid, { credits: 15n, periodCredits: 0n })
    db.projects.set(projectId, {
      id: projectId,
      userId: uid,
      status: 'running',
      budgetCredits: 500n,
      spentCredits: 0n,
      reservedCredits: 0n,
      settings: {},
    })

    let failRun = false
    const wav = localSound({ kind: 'ambient', sound: 'rain', seconds: 2 })
    const runner: CreativeRunner = {
      allowed: () => true,
      capabilities: () => ({
        sharedAudio: true,
        audioReady: true,
        apiMusicReady: true,
        sharedAmbient: true,
        sfx: false,
        engine: false,
        upscale: false,
        edge: false,
        audioOnly: true,
      }),
      run: async (_uid, job) => {
        if (failRun) throw new Error('CREATIVE_PROVIDER_FAILED')
        if (job.kind === 'ambient') return audioOutput(localSound(job))
        return audioOutput(wav)
      },
    }

    const fakeBlobs = {
      put: async ({ source }: { source: Buffer }) => ({
        sha: 'a'.repeat(64),
        mime: 'audio/wav',
        bytes: source.length,
      }),
      open: async () => null,
    } as unknown as StudioBlobStore

    const advanceDeps = { pool: db.pool, providers: emptyRegistry, creative: runner }
    const execDeps: ExecuteDeps = {
      pool: db.pool,
      blobs: fakeBlobs,
      providers: emptyRegistry,
      creative: runner,
      systemVoices: async () => [],
    }

    // 1. Balance 15 < 20 (music) -> 402 ERR_INSUFFICIENT_CREDITS
    await assert.rejects(
      queueCreative(db.client, advanceDeps, uid, projectId, {
        requestId: randomUUID(),
        confirmed: true,
        sharedAudio: true,
        job: { kind: 'music', prompt: '钢琴曲', instrumental: true },
      }),
      (err: unknown) =>
        err instanceof HttpError && err.status === 402 && err.code === 'ERR_INSUFFICIENT_CREDITS',
    )
    assert.equal(db.tasks.size, 0)
    assert.equal(db.projects.get(projectId)!.reservedCredits, 0n)

    // 2. Balance 15 >= 10 (voice) -> queues & reserves 10; replay with same requestId is idempotent
    const voiceReqId = randomUUID()
    const voiceBody = {
      requestId: voiceReqId,
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', voice: 'Kore', prompt: '第一句旁白' },
    }
    const q1 = await queueCreative(db.client, advanceDeps, uid, projectId, voiceBody)
    const q1Replay = await queueCreative(db.client, advanceDeps, uid, projectId, voiceBody)
    assert.deepEqual(q1, q1Replay)
    assert.equal(db.tasks.size, 1)
    assert.equal(db.projects.get(projectId)!.reservedCredits, 10n)
    const task1Id = [...db.tasks.keys()][0]!
    assert.equal(db.tasks.get(task1Id)!.reservedCredits, 10n)

    // 3. Second concurrent voice (10) while 10 is already reserved -> remaining spendable 15 - 10 = 5 < 10 -> 402!
    await assert.rejects(
      queueCreative(db.client, advanceDeps, uid, projectId, {
        requestId: randomUUID(),
        confirmed: true,
        sharedAudio: true,
        job: { kind: 'voice', voice: 'Kore', prompt: '第二句旁白' },
      }),
      (err: unknown) =>
        err instanceof HttpError && err.status === 402 && err.code === 'ERR_INSUFFICIENT_CREDITS',
    )

    // 4. Execute task1 -> succeeds, debits 10, records studio_charges + credit_ledger, releases reservation
    const leased1 = db.leaseTask(task1Id)
    await runCreative(execDeps, leased1, new AbortController().signal)
    assert.equal(db.users.get(uid)!.credits, 5n)
    assert.equal(db.projects.get(projectId)!.spentCredits, 10n)
    assert.equal(db.projects.get(projectId)!.reservedCredits, 0n)
    assert.equal(db.tasks.get(task1Id)!.reservedCredits, 0n)
    assert.equal(db.charges.size, 1)
    const take1Id = String(leased1.payload.takeId)
    assert.equal(db.takes.get(take1Id)!.costCredits, 10n)
    assert.equal(db.charges.get(`${uid}:creative:${take1Id}`)!.costCredits, 10n)
    assert.equal(db.ledger.length, 1)
    assert.equal(db.ledger[0]!.reason, 'media_studio')
    assert.equal(db.ledger[0]!.delta, -10n)

    // 5. Idempotency: re-running settlement when studio_charges already exists MUST NOT double-charge
    db.takes.get(take1Id)!.status = 'queued'
    const replayLease = db.leaseTask(task1Id)
    await runCreative(execDeps, replayLease, new AbortController().signal)
    assert.equal(db.users.get(uid)!.credits, 5n, 'wallet must never be debited twice for same takeId')
    assert.equal(db.ledger.length, 1, 'no second credit_ledger row')
    assert.equal(db.charges.size, 1, 'no second studio_charges row')
    assert.equal(db.projects.get(projectId)!.spentCredits, 10n, 'spent_credits must not double-count')

    // 6. Failure path: top up to 25, queue music (20), fail upstream -> 0 charge, reservation released!
    db.users.get(uid)!.credits = 25n
    await queueCreative(db.client, advanceDeps, uid, projectId, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'music', prompt: '失败配乐', instrumental: true },
    })
    const task2Id = [...db.tasks.keys()][1]!
    assert.equal(db.projects.get(projectId)!.reservedCredits, 20n)
    failRun = true
    const leased2 = db.leaseTask(task2Id)
    await executeTask(execDeps, leased2, new AbortController().signal)
    assert.equal(db.users.get(uid)!.credits, 25n, 'failed creative task must charge 0')
    assert.equal(db.projects.get(projectId)!.reservedCredits, 0n, 'failed task must release reservation')
    assert.equal(db.projects.get(projectId)!.spentCredits, 10n, 'spent_credits unchanged on failure')
    assert.equal(db.tasks.get(task2Id)!.reservedCredits, 0n)
    assert.equal(db.charges.size, 1)
    assert.equal(db.ledger.length, 1)

    // 7. Cancel path (project canceled while creative task is leased -> executeTask gate): 0 charge, reservation released!
    failRun = false
    await queueCreative(db.client, advanceDeps, uid, projectId, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', voice: 'Kore', prompt: '取消测试' },
    })
    const task3Id = [...db.tasks.keys()][2]!
    assert.equal(db.projects.get(projectId)!.reservedCredits, 10n)
    db.projects.get(projectId)!.status = 'canceled'
    const leased3 = db.leaseTask(task3Id)
    await executeTask(execDeps, leased3, new AbortController().signal)
    assert.equal(db.users.get(uid)!.credits, 25n, 'canceled creative task must charge 0')
    assert.equal(db.projects.get(projectId)!.reservedCredits, 0n, 'canceled task must release reservation')
    assert.equal(db.tasks.get(task3Id)!.status, 'canceled')
    assert.equal(db.ledger.length, 1)

    // 8. Org wallet member with 0 personal credits + 50 org credits -> succeeds and debits org_wallet
    const orgUid = '88'
    const orgProjectId = randomUUID()
    db.users.set(orgUid, { credits: 0n, periodCredits: 0n })
    db.orgs.set('100', { id: '100', credits: 50n, periodCredits: 0n, status: 'active' })
    db.memberships.set(orgUid, {
      orgId: '100',
      billingEnabled: true,
      monthlyOrgBudget: null,
      status: 'active',
    })
    db.projects.set(orgProjectId, {
      id: orgProjectId,
      userId: orgUid,
      status: 'running',
      budgetCredits: 500n,
      spentCredits: 0n,
      reservedCredits: 0n,
      settings: {},
    })
    await queueCreative(db.client, advanceDeps, orgUid, orgProjectId, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'music', prompt: '企业钱包配乐', instrumental: true },
    })
    const orgTaskId = [...db.tasks.keys()].at(-1)!
    await runCreative(execDeps, db.leaseTask(orgTaskId), new AbortController().signal)
    assert.equal(db.orgs.get('100')!.credits, 30n, 'org wallet debited by 20')
    assert.equal(db.users.get(orgUid)!.credits, 0n)
    assert.equal(db.ledger.at(-1)!.bucket, 'org_wallet')
    assert.equal(db.ledger.at(-1)!.orgId, '100')
    assert.equal(db.projects.get(orgProjectId)!.spentCredits, 20n)
    assert.equal(db.projects.get(orgProjectId)!.reservedCredits, 0n)

    // 9. Ambient (0 credits) succeeds even with 0 personal & 0 org balance, 0 charges written
    const brokeUid = '99'
    const brokeProjectId = randomUUID()
    db.users.set(brokeUid, { credits: 0n, periodCredits: 0n })
    db.projects.set(brokeProjectId, {
      id: brokeProjectId,
      userId: brokeUid,
      status: 'running',
      budgetCredits: 100n,
      spentCredits: 0n,
      reservedCredits: 0n,
      settings: {},
    })
    await queueCreative(db.client, advanceDeps, brokeUid, brokeProjectId, {
      requestId: randomUUID(),
      confirmed: true,
      job: { kind: 'ambient', sound: 'rain', seconds: 2 },
    })
    const ambTaskId = [...db.tasks.keys()].at(-1)!
    await runCreative(execDeps, db.leaseTask(ambTaskId), new AbortController().signal)
    assert.equal(db.projects.get(brokeProjectId)!.spentCredits, 0n)
    assert.equal(db.charges.size, 2, 'ambient writes no studio_charges row')
    assert.equal(db.ledger.length, 2, 'ambient writes no credit_ledger row')

    // 10. Direct failCreative helper releases reservation with 0 debit
    db.users.get(uid)!.credits = 25n
    db.projects.get(projectId)!.status = 'running'
    await queueCreative(db.client, advanceDeps, uid, projectId, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', voice: 'Kore', prompt: 'failCreative 直接测试' },
    })
    const directFailTaskId = [...db.tasks.keys()].at(-1)!
    assert.equal(db.projects.get(projectId)!.reservedCredits, 10n)
    await failCreative(execDeps, db.leaseTask(directFailTaskId))
    assert.equal(db.projects.get(projectId)!.reservedCredits, 0n)
    assert.equal(db.users.get(uid)!.credits, 25n)

    // 11. OCV5-1601: low project budget_credits does not block creative enqueue/settlement
    //     when real user wallet has sufficient balance, while spent/reserved counters stay accurate.
    const tightProjectId = randomUUID()
    db.projects.set(tightProjectId, {
      id: tightProjectId,
      userId: uid,
      status: 'running',
      budgetCredits: 5n,
      spentCredits: 0n,
      reservedCredits: 0n,
      settings: {},
    })
    await queueCreative(db.client, advanceDeps, uid, tightProjectId, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', voice: 'Kore', prompt: '不受项目预算上限拦截' },
    })
    const tightTaskId = [...db.tasks.keys()].at(-1)!
    assert.equal(db.projects.get(tightProjectId)!.reservedCredits, 10n)
    await runCreative(execDeps, db.leaseTask(tightTaskId), new AbortController().signal)
    assert.equal(db.projects.get(tightProjectId)!.spentCredits, 10n)
    assert.equal(db.projects.get(tightProjectId)!.reservedCredits, 0n)
    assert.equal(db.users.get(uid)!.credits, 15n)

    // 12. Org-wallet concurrent reservation guard across members (and personal credits remain usable)
    const orgMemberA = '9101'
    const orgMemberB = '9102'
    const orgMemberC = '9103'
    const org2Id = '702'
    db.orgs.set(org2Id, { id: org2Id, credits: 20n, periodCredits: 0n, status: 'active' })
    db.users.set(orgMemberA, { credits: 0n, periodCredits: 0n })
    db.users.set(orgMemberB, { credits: 0n, periodCredits: 0n })
    db.users.set(orgMemberC, { credits: 15n, periodCredits: 0n })
    db.memberships.set(orgMemberA, { orgId: org2Id, billingEnabled: true, monthlyOrgBudget: null, status: 'active' })
    db.memberships.set(orgMemberB, { orgId: org2Id, billingEnabled: true, monthlyOrgBudget: null, status: 'active' })
    db.memberships.set(orgMemberC, { orgId: org2Id, billingEnabled: true, monthlyOrgBudget: null, status: 'active' })
    const orgProjA = randomUUID()
    const orgProjB = randomUUID()
    const orgProjC = randomUUID()
    for (const [pid, member] of [
      [orgProjA, orgMemberA],
      [orgProjB, orgMemberB],
      [orgProjC, orgMemberC],
    ] as const) {
      db.projects.set(pid, {
        id: pid,
        userId: member,
        status: 'running',
        budgetCredits: 500n,
        spentCredits: 0n,
        reservedCredits: 0n,
        settings: {},
      })
    }
    // Member A queues 20-credit music (reserves entire 20n org wallet)
    await queueCreative(db.client, advanceDeps, orgMemberA, orgProjA, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'music', prompt: 'org A music', instrumental: true },
    })
    // Member B (0 personal) must be rejected 402 while Member A's 20n org reservation is in-flight
    await assert.rejects(
      queueCreative(db.client, advanceDeps, orgMemberB, orgProjB, {
        requestId: randomUUID(),
        confirmed: true,
        sharedAudio: true,
        job: { kind: 'voice', voice: 'Kore', prompt: 'org B blocked' },
      }),
      (err: unknown) => err instanceof HttpError && err.status === 402 && err.code === 'ERR_INSUFFICIENT_CREDITS',
    )
    // Member C (15n personal) still succeeds using own personal balance even though org wallet is reserved
    await queueCreative(db.client, advanceDeps, orgMemberC, orgProjC, {
      requestId: randomUUID(),
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', voice: 'Kore', prompt: 'org C uses personal' },
    })
  })

  test('pilotRoute allows active commercial users (isSelfhostV5=false), rejects unauthenticated 401, and respects pilotEnabled=false kill-switch', async (t) => {
    const secret = randomUUID() + randomUUID()
    const seen: Array<{ userId: bigint; billTo?: string; model?: string; rateKey?: string }> = []
    const proposal = { message: '打开设置', steps: [{ op: 'click', ref: 'c1' }] }
    const run: GrokRunner = async (input) => {
      seen.push({
        userId: input.userId,
        billTo: input.billTo,
        model: input.model,
        rateKey: input.rateKey,
      })
      return {
        model: PILOT_DECISION_MODEL,
        requestId: input.requestId,
        text: JSON.stringify(proposal),
        usage: {
          input_tokens: 30,
          output_tokens: 10,
          reasoning_output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      }
    }

    let active = true
    const deps = {
      jwtSecret: secret,
      isSelfhostV5: false,
      redis: { incr: async () => 1, expire: async () => 1 },
    } as unknown as CommercialHttpDeps

    const route = pilotRoute(
      (req, k) => authenticateActiveCommercialUser(req, k, { verifyActiveAccount: async () => active }),
      async () => run,
    )
    const server = createServer((req, res) => {
      void route(req, res, {} as RequestContext, deps).catch((e) => {
        res.statusCode = e instanceof HttpError ? e.status : 500
        res.end()
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const addr = server.address()
    assert.ok(addr && typeof addr !== 'string')
    const url = `http://127.0.0.1:${addr.port}/api/desktop/pilot/decision`

    // 1. Unauthenticated -> 401
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)

    const { token } = await signAccess({ sub: '42', role: 'user' }, secret)
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    // 2. Inactive user -> 403
    active = false
    assert.equal((await fetch(url, { headers })).status, 403)
    active = true

    // 3. Commercial active user GET -> 200 with gpt-6.3-astra
    const getRes = await fetch(url, { headers })
    assert.equal(getRes.status, 200)
    const caps = (await getRes.json()) as { model: string; vision: boolean; effort: string }
    assert.equal(caps.model, PILOT_DECISION_MODEL)
    assert.equal(caps.vision, true)
    assert.equal(caps.effort, 'low')

    // 4. Commercial active user POST -> 200, billTo='user', rateKey='desktop-pilot:42'
    const sample: Decision = {
      v: 1,
      task: randomUUID(),
      rev: 1,
      seq: 1,
      frame: 'a'.repeat(24),
      goal: '打开设置',
      mode: 'act',
      history: [],
      initial: '',
      scene: {
        app: 'Settings',
        controls: [{ ref: 'c1', name: '设置', role: 'button', enabled: true }],
        windows: [],
        partial: false,
      },
    }
    const postRes = await fetch(url, { method: 'POST', headers, body: JSON.stringify(sample) })
    assert.equal(postRes.status, 200)
    const body = (await postRes.json()) as { model: string; proposal: unknown }
    assert.equal(body.model, PILOT_DECISION_MODEL)
    assert.deepEqual(body.proposal, proposal)
    assert.deepEqual(seen, [
      { userId: 42n, billTo: 'user', model: PILOT_DECISION_MODEL, rateKey: 'desktop-pilot:42' },
    ])

    // 5. Optional kill-switch pilotEnabled=false -> 404
    deps.pilotEnabled = false
    assert.equal((await fetch(url, { headers })).status, 404)
    assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify(sample) })).status, 404)
  })
})
