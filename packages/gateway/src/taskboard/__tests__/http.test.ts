/**
 * Taskboard HTTP 层单测。库文件落 os.tmpdir(),跑完删除,绝不碰真实 ~/.openclaude。
 *
 * Run: npx tsx --test packages/gateway/src/taskboard/__tests__/http.test.ts
 */
import * as assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { signJwt } from '../../auth.js'
import { listActivities } from '../db/activity.js'
import { listComments } from '../db/comments.js'
import { type TaskboardDb, openTaskboardDb } from '../db/index.js'
import { createStage, getStage, listPipelines, listStages, updateStage } from '../db/pipelines.js'
import { archiveProject, createProject } from '../db/projects.js'
import { getSettings, updateSettings } from '../db/settings.js'
import { seedDefaultPipelines } from '../db/seed.js'
import { updateTicket } from '../db/tickets.js'
import {
  type TaskboardHttpContext,
  handleTaskboardApi,
  resolveTaskboardActor,
  resolveTaskboardActorId,
} from '../http.js'

const dirs: string[] = []

function freshDb(): TaskboardDb {
  const dir = mkdtempSync(join(tmpdir(), 'oc-tb-http-'))
  dirs.push(dir)
  return openTaskboardDb(join(dir, 'taskboard.db'))
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

interface JsonRes {
  status: number
  body: Record<string, unknown>
}

async function withServer(
  ctx: TaskboardHttpContext,
  fn: (base: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((req, res) => {
    handleTaskboardApi(req, res, ctx)
      .then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'not found', code: 'not_found' }))
        }
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: 'internal error' }))
        }
        void err
      })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  }
}

async function call(base: string, method: string, path: string, body?: unknown): Promise<JsonRes> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: Record<string, unknown> = {}
  if (text) {
    parsed = JSON.parse(text) as Record<string, unknown>
  }
  return { status: res.status, body: parsed }
}

function humanCtx(db: TaskboardDb, over: Partial<TaskboardHttpContext> = {}): TaskboardHttpContext {
  return {
    db,
    actor: 'human',
    preflightStages: async (stages) => stages.map(() => null),
    listAgents: async () => [
      { id: 'main', name: '主助手', model: 'x', description: '' },
      { id: 'coding-assistant', name: '编码', model: 'x', description: '' },
      { id: 'hidden-reviewer', name: '隐藏审查员', model: 'x', description: '不可见' },
    ],
    isAvailableStageModel: async (id) => id === 'glm-5.2' || id === 'deepseek-v4-pro',
    ...over,
  }
}

function agentCtx(db: TaskboardDb, over: Partial<TaskboardHttpContext> = {}): TaskboardHttpContext {
  return { ...humanCtx(db), actor: 'agent', ...over }
}

async function seedProject(
  base: string,
): Promise<{ projectId: string; ticket: Record<string, unknown> }> {
  const created = await call(base, 'POST', '/api/board/projects', {
    executionAgentId: 'main',
    key: 'OCV5',
    name: 'V5 自用',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const project = created.body.project as { id: string }
  const ticketRes = await call(base, 'POST', '/api/board/tickets', {
    projectId: project.id,
    type: 'bug',
    title: '登录 500',
  })
  assert.equal(ticketRes.status, 201, JSON.stringify(ticketRes.body))
  return { projectId: project.id, ticket: ticketRes.body.ticket as Record<string, unknown> }
}

describe('404 / 400 / 405 基本形状', () => {
  it('未知子路径 404,错误形状带 code', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'GET', '/api/board/nope')
      assert.equal(res.status, 404)
      assert.equal(res.body.error, 'not found')
      assert.equal(res.body.code, 'not_found')
    })
    db.close()
  })

  it('方法不对 405', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'PUT', '/api/board/projects')
      assert.equal(res.status, 405)
      assert.equal(res.body.error, 'method not allowed')
    })
    db.close()
  })

  it('坏 JSON 400;缺字段 400 validation', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const bad = await fetch(`${base}/api/board/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      })
      assert.equal(bad.status, 400)
      assert.equal(((await bad.json()) as { error: string }).error, 'invalid JSON')

      const missing = await call(base, 'POST', '/api/board/tickets', { type: 'bug' })
      assert.equal(missing.status, 400)
      assert.equal(missing.body.code, 'validation')
    })
    db.close()
  })

  it('未初始化库 503', async () => {
    await withServer({ db: null, actor: 'human' }, async (base) => {
      const res = await call(base, 'GET', '/api/board/projects')
      assert.equal(res.status, 503)
      assert.equal(res.body.error, 'taskboard not initialized')
    })
  })

  it('非 /api/board 前缀返回 false', async () => {
    const db = freshDb()
    let handled: boolean | undefined
    const server = createServer((req, res) => {
      handleTaskboardApi(req, res, humanCtx(db)).then((h) => {
        handled = h
        if (!h) {
          res.writeHead(299)
          res.end('{}')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/cron`)
      assert.equal(res.status, 299)
      assert.equal(handled, false)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      })
      db.close()
    }
  })
})

describe('建项目自动 seed / 建单挂默认流水线', () => {
  it('POST 项目后已有四条默认流水线', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/projects', {
    executionAgentId: 'main',
        key: 'ocv5',
        name: 'V5',
      })
      assert.equal(created.status, 201)
      const project = created.body.project as { id: string; key: string }
      assert.equal(project.key, 'OCV5')
      const pipes = await call(base, 'GET', `/api/board/pipelines?projectId=${project.id}`)
      assert.equal(pipes.status, 200)
      const items = pipes.body.items as { ticketType: string; isDefault: boolean }[]
      assert.equal(items.length, 4)
      assert.deepEqual(items.map((p) => p.ticketType).sort(), ['bug', 'chore', 'feature', 'spike'])
      assert.ok(items.every((p) => p.isDefault))
      assert.equal(listPipelines(db, project.id).length, 4)
    })
    db.close()
  })

  it('建单未传 pipelineId 时挂默认线与第一站', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const { projectId, ticket } = await seedProject(base)
      const pipes = listPipelines(db, projectId)
      const bug = pipes.find((p) => p.ticketType === 'bug')
      assert.ok(bug)
      const first = listStages(db, bug.id)[0]
      assert.ok(first)
      assert.equal(ticket.pipelineId, bug.id)
      assert.equal(ticket.stageId, first.id)
      assert.equal(ticket.status, 'backlog')
      assert.equal(ticket.identifier, 'OCV5-1')
      assert.equal(typeof ticket.version, 'number')
    })
    db.close()
  })
})

describe('状态机越权 403', () => {
  it('agent 调 POST …/done:缺审计 400;带理由与证据 200 并落审计;不能重开', async () => {
    const db = freshDb()
    let ticketId = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ticketId = seeded.ticket.id as string
      version = seeded.ticket.version as number
    })
    await withServer(agentCtx(db), async (base) => {
      const ready = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: version,
        owner: 'agent:main',
      })
      assert.equal(ready.status, 200, JSON.stringify(ready.body))
      assert.equal((ready.body.ticket as { status: string }).status, 'ready')
      assert.equal((ready.body.ticket as { approvedBy: string }).approvedBy, 'agent:main')
      version = (ready.body.ticket as { version: number }).version

      const bare = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
        expectedVersion: version,
      })
      assert.equal(bare.status, 400, JSON.stringify(bare.body))
      assert.match(String(bare.body.error), /reason.*evidence/)
      // review r1:agent 自报 user:* 不能在审计里冒充人。
      const spoof = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
        expectedVersion: version,
        owner: 'user:default',
        reason: '已上线',
        evidence: 'https://example.invalid/pr/1',
      })
      assert.equal(spoof.status, 400, JSON.stringify(spoof.body))
      for (const owner of ['human', 'user:default ', 'system:x']) {
        const r = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
          expectedVersion: version,
          owner,
          reason: '已上线',
          evidence: 'https://example.invalid/pr/1',
        })
        if (owner === 'human') {
          // 无前缀的名字按 agent:<name> 记,不会变成人。
          assert.equal(r.status, 200, JSON.stringify(r.body))
          const t = r.body.ticket as { version: number }
          const a = listActivities(db, ticketId, { limit: 50, offset: 0 }).find((x) => x.action === 'close_audit')
          assert.equal(a?.actorId, 'agent:human')
          assert.equal(a?.actor, 'agent')
          // 复原成 ready 继续后面的断言(测试直写库,不走权限)。
          updateTicket(db, ticketId, t.version, { status: 'ready', closedAt: null })
          version = t.version + 1
          continue
        }
        assert.equal(r.status, 400, `${owner}: ${JSON.stringify(r.body)}`)
      }
      const reasonOnly = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
        expectedVersion: version,
        reason: '已上线',
      })
      assert.equal(reasonOnly.status, 400, JSON.stringify(reasonOnly.body))
      const tooLong = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
        expectedVersion: version,
        reason: 'x'.repeat(2001),
        evidence: 'https://example.invalid/pr/1',
      })
      assert.equal(tooLong.status, 400, JSON.stringify(tooLong.body))

      const done = await call(base, 'POST', `/api/board/tickets/${ticketId}/done`, {
        expectedVersion: version,
        owner: 'agent:main',
        reason: '已上线并核验',
        evidence: 'https://example.invalid/pr/693 $H/CONTINUE.md',
      })
      assert.equal(done.status, 200, JSON.stringify(done.body))
      const closed = done.body.ticket as { status: string; closedAt: number | null; version: number }
      assert.equal(closed.status, 'done')
      assert.ok(closed.closedAt && closed.closedAt > 0)

      const acts = listActivities(db, ticketId, { limit: 50, offset: 0 })
      const audit = acts.filter((a) => a.action === 'close_audit').at(-1)
      assert.ok(audit, JSON.stringify(acts))
      assert.equal(audit.actor, 'agent')
      assert.equal(audit.actorId, 'agent:main')
      assert.equal(audit.fromValue, 'ready')
      const payload = JSON.parse(audit.toValue ?? '{}')
      assert.deepEqual(payload, {
        actor: 'agent',
        actorId: 'agent:main',
        identitySource: 'client_owner',
        from: 'ready',
        to: 'done',
        reason: '已上线并核验',
        evidence: 'https://example.invalid/pr/693 $H/CONTINUE.md',
      })
      const statusAct = acts.filter((a) => a.action === 'status_changed' && a.toValue === 'done').at(-1)
      assert.equal(statusAct?.actorId, 'agent:main')
      const comments = listComments(db, ticketId, { limit: 50, offset: 0 })
      const note = comments.find((c) => c.body.includes('关单（agent，自报身份 agent:main）'))
      assert.ok(note, JSON.stringify(comments))
      assert.equal(note.authorKind, 'agent')
      assert.match(note.body, /理由：已上线并核验/)
      assert.match(note.body, /证据：https:\/\/example\.invalid\/pr\/693/)

      // 重开(done→ready)仍只属于人:agent 走 /ready 也被状态机拒绝。
      const reopen = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: closed.version,
        owner: 'agent:main',
      })
      assert.equal(reopen.status, 403, JSON.stringify(reopen.body))
    })
    db.close()
  })

  it('agent 把待执行标为受阻:必须给理由;落 block_audit', async () => {
    const db = freshDb()
    let ticketId = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ticketId = seeded.ticket.id as string
      version = seeded.ticket.version as number
    })
    await withServer(agentCtx(db), async (base) => {
      const ready = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: version,
        owner: 'agent:main',
      })
      assert.equal(ready.status, 200, JSON.stringify(ready.body))
      version = (ready.body.ticket as { version: number }).version
      const bare = await call(base, 'POST', `/api/board/tickets/${ticketId}/block`, {
        expectedVersion: version,
      })
      assert.equal(bare.status, 400, JSON.stringify(bare.body))
      const blocked = await call(base, 'POST', `/api/board/tickets/${ticketId}/block`, {
        expectedVersion: version,
        owner: 'agent:main',
        reason: '已上线待人工完成',
        evidence: 'https://example.invalid/pr/699',
      })
      assert.equal(blocked.status, 200, JSON.stringify(blocked.body))
      const t = blocked.body.ticket as { status: string; blockedReason: string }
      assert.equal(t.status, 'blocked')
      assert.equal(t.blockedReason, '已上线待人工完成')
      const audit = listActivities(db, ticketId, { limit: 50, offset: 0 }).find(
        (a) => a.action === 'block_audit',
      )
      assert.ok(audit)
      assert.equal(JSON.parse(audit.toValue ?? '{}').evidence, 'https://example.invalid/pr/699')
    })
    db.close()
  })

  it('OCV5-1024: 商业版/默认 allowAgentCancelWithAudit=false 时 agent 带完整审计取消仍 403 forbidden', async () => {
    const db = freshDb()
    let ticketId = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ticketId = seeded.ticket.id as string
      version = seeded.ticket.version as number
    })
    const prevEnv = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      for (const ctx of [agentCtx(db), agentCtx(db, { allowAgentCancelWithAudit: false })]) {
        await withServer(ctx, async (base) => {
          const withAudit = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
            expectedVersion: version,
            owner: 'agent:main',
            reason: '重复工单',
            evidence: 'https://example.invalid/chat/1024',
          })
          assert.equal(withAudit.status, 403, JSON.stringify(withAudit.body))
          assert.equal(withAudit.body.code, 'forbidden')

          const withoutAudit = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
            expectedVersion: version,
          })
          assert.equal(withoutAudit.status, 403, JSON.stringify(withoutAudit.body))
          assert.equal(withoutAudit.body.code, 'forbidden')
        })
      }
      assert.equal(
        listActivities(db, ticketId, { limit: 50, offset: 0 }).some((a) => a.action === 'cancel_audit'),
        false,
      )
    } finally {
      if (prevEnv !== undefined) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevEnv
      else Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      db.close()
    }
  })

  it('OCV5-1024: 个人版 allowAgentCancelWithAudit=true / env=1 时 agent 带审计取消落 cancel_audit、拦截冒充且不能重开', async () => {
    const db = freshDb()
    let ticketId = ''
    let version = 0
    let projectId = ''
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      projectId = seeded.projectId
      ticketId = seeded.ticket.id as string
      version = seeded.ticket.version as number
    })

    await withServer(agentCtx(db, { allowAgentCancelWithAudit: true }), async (base) => {
      const ready = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: version,
        owner: 'agent:main',
      })
      assert.equal(ready.status, 200, JSON.stringify(ready.body))
      version = (ready.body.ticket as { version: number }).version

      // 缺 reason/evidence → 400
      for (const payload of [
        { expectedVersion: version },
        { expectedVersion: version, reason: '仅理由' },
        { expectedVersion: version, evidence: 'https://example.invalid/chat/1' },
        { expectedVersion: version, reason: '   ', evidence: 'https://example.invalid/chat/1' },
      ]) {
        const res = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, payload)
        assert.equal(res.status, 400, JSON.stringify(res.body))
        assert.match(String(res.body.error), /reason.*evidence/)
      }

      // 超长 → 400
      const longReason = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
        expectedVersion: version,
        reason: 'x'.repeat(2001),
        evidence: 'https://example.invalid/chat/1',
      })
      assert.equal(longReason.status, 400, JSON.stringify(longReason.body))
      const longEvidence = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
        expectedVersion: version,
        reason: '取消',
        evidence: 'e'.repeat(4001),
      })
      assert.equal(longEvidence.status, 400, JSON.stringify(longEvidence.body))

      // 冒充 user:* / system:* → 400
      for (const owner of ['user:default', 'user:default ', 'system:x']) {
        const spoof = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
          expectedVersion: version,
          owner,
          reason: '用户要求取消',
          evidence: 'https://example.invalid/chat/1024',
        })
        assert.equal(spoof.status, 400, `${owner}: ${JSON.stringify(spoof.body)}`)
      }

      // 合法取消 → 200 + 原子落 status/closedAt/blockedReason/status_changed/cancel_audit + 可见评论
      const canceled = await call(base, 'POST', `/api/board/tickets/${ticketId}/cancel`, {
        expectedVersion: version,
        owner: 'agent:main',
        reason: '用户确认需求作废，改走新单 OCV5-999',
        evidence: 'https://example.invalid/chat/1024',
      })
      assert.equal(canceled.status, 200, JSON.stringify(canceled.body))
      const t = canceled.body.ticket as {
        status: string
        closedAt: number | null
        blockedReason: string | null
        version: number
      }
      assert.equal(t.status, 'canceled')
      assert.ok(t.closedAt && t.closedAt > 0)
      assert.equal(t.blockedReason, '用户确认需求作废，改走新单 OCV5-999')

      const acts = listActivities(db, ticketId, { limit: 50, offset: 0 })
      const audit = acts.filter((a) => a.action === 'cancel_audit').at(-1)
      assert.ok(audit, JSON.stringify(acts))
      assert.equal(audit.actor, 'agent')
      assert.equal(audit.actorId, 'agent:main')
      assert.equal(audit.fromValue, 'ready')
      assert.deepEqual(JSON.parse(audit.toValue ?? '{}'), {
        actor: 'agent',
        actorId: 'agent:main',
        identitySource: 'client_owner',
        from: 'ready',
        to: 'canceled',
        reason: '用户确认需求作废，改走新单 OCV5-999',
        evidence: 'https://example.invalid/chat/1024',
      })
      const statusAct = acts
        .filter((a) => a.action === 'status_changed' && a.toValue === 'canceled')
        .at(-1)
      assert.equal(statusAct?.actorId, 'agent:main')
      const comments = listComments(db, ticketId, { limit: 50, offset: 0 })
      const note = comments.find((c) => c.body.includes('取消单据（agent，自报身份 agent:main）'))
      assert.ok(note, JSON.stringify(comments))
      assert.equal(note.authorKind, 'agent')
      assert.match(note.body, /理由：用户确认需求作废，改走新单 OCV5-999/)
      assert.match(note.body, /证据：https:\/\/example\.invalid\/chat\/1024/)

      // 取消后 agent 重开仍 403
      const reopen = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: t.version,
        owner: 'agent:main',
      })
      assert.equal(reopen.status, 403, JSON.stringify(reopen.body))
    })

    // 环境变量 OC_SELFHOST_ENGINE_LOCAL_TURNS=1 判定个人版
    let envTicketId = ''
    let envTicketVer = 0
    await withServer(humanCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'chore',
        title: 'env 个人版取消单',
      })
      assert.equal(created.status, 201)
      envTicketId = (created.body.ticket as { id: string }).id
      envTicketVer = (created.body.ticket as { version: number }).version
    })
    const prevEnv = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = '1'
    try {
      await withServer(agentCtx(db), async (base) => {
        const res = await call(base, 'POST', `/api/board/tickets/${envTicketId}/cancel`, {
          expectedVersion: envTicketVer,
          owner: 'agent:coding-assistant',
          reason: '个人版 env 开启带审计取消',
          evidence: 'session:env-1024',
        })
        assert.equal(res.status, 200, JSON.stringify(res.body))
        assert.equal((res.body.ticket as { status: string }).status, 'canceled')
      })
    } finally {
      if (prevEnv !== undefined) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevEnv
      else Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    }

    // human 取消向后兼容:不传 reason/evidence 不额外写审计评论;传了则同步落 cancel_audit
    await withServer(humanCtx(db), async (base) => {
      const t1 = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'bug',
        title: '人工静默取消',
      })
      const id1 = (t1.body.ticket as { id: string }).id
      const ver1 = (t1.body.ticket as { version: number }).version
      const c1 = await call(base, 'POST', `/api/board/tickets/${id1}/cancel`, {
        expectedVersion: ver1,
      })
      assert.equal(c1.status, 200, JSON.stringify(c1.body))
      assert.equal((c1.body.ticket as { status: string }).status, 'canceled')
      assert.equal(
        listActivities(db, id1, { limit: 50, offset: 0 }).some((a) => a.action === 'cancel_audit'),
        false,
      )
      assert.equal(listComments(db, id1, { limit: 50, offset: 0 }).length, 0)

      const t2 = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'bug',
        title: '人工带理由取消',
      })
      const id2 = (t2.body.ticket as { id: string }).id
      const ver2 = (t2.body.ticket as { version: number }).version
      const c2 = await call(base, 'POST', `/api/board/tickets/${id2}/cancel`, {
        expectedVersion: ver2,
        reason: '人工确认重复',
        evidence: 'OCV5-1',
      })
      assert.equal(c2.status, 200, JSON.stringify(c2.body))
      assert.equal((c2.body.ticket as { blockedReason: string }).blockedReason, '人工确认重复')
      const humanAudit = listActivities(db, id2, { limit: 50, offset: 0 }).find(
        (a) => a.action === 'cancel_audit',
      )
      assert.ok(humanAudit)
      assert.equal(JSON.parse(humanAudit.toValue ?? '{}').identitySource, 'server_human')
    })

    db.close()
  })

  it('OCV5-1361: 个人版 allowAgentVerbalApprove=true 时 agent 可带完整审计口头批准 waiting_human 推进或验收关单，商业版默认 403', async () => {
    const db = freshDb()
    let ticketId = ''
    let version = 0
    let decisionNotifyCount = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ticketId = seeded.ticket.id as string
      version = seeded.ticket.version as number
      // Put ticket into waiting_human directly via DB (PATCH ignores status, /move resets to backlog when toStageId is omitted)
      const ready = await call(base, 'POST', `/api/board/tickets/${ticketId}/ready`, {
        expectedVersion: version,
      })
      assert.equal(ready.status, 200)
      version = (ready.body.ticket as { version: number }).version
      db.prepare("UPDATE tb_ticket SET status = 'waiting_human' WHERE id = ?").run(ticketId)
    })

    // Commercial/default allowAgentVerbalApprove=false: close=false waiting_human -> ready is 403 forbidden
    const prevEnv = process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS
    Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
    try {
      await withServer(agentCtx(db, { allowAgentVerbalApprove: false }), async (base) => {
        const denied = await call(base, 'POST', `/api/board/tickets/${ticketId}/approve`, {
          expectedVersion: version,
          owner: 'agent:main',
          close: false,
          reason: '用户口头同意继续推进',
          evidence: 'session:web-assistant-1',
        })
        assert.equal(denied.status, 403, JSON.stringify(denied.body))
      })

      // Personal edition allowAgentVerbalApprove=true: missing reason/evidence -> 400 validation error
      await withServer(
        agentCtx(db, {
          allowAgentVerbalApprove: true,
          onTicketDecisionChanged: () => {
            decisionNotifyCount++
          },
        }),
        async (base) => {
          const missingAudit = await call(base, 'POST', `/api/board/tickets/${ticketId}/approve`, {
            expectedVersion: version,
            owner: 'agent:main',
            close: false,
            reason: '只有理由缺证据',
          })
          assert.equal(missingAudit.status, 400, JSON.stringify(missingAudit.body))
          assert.equal(decisionNotifyCount, 0)

          // Valid verbal approve (close: false -> ready + verbal_approve_audit + onTicketDecisionChanged)
          const advanced = await call(base, 'POST', `/api/board/tickets/${ticketId}/approve`, {
            expectedVersion: version,
            owner: 'agent:main',
            close: false,
            reason: '用户口头指示「你接手推进」',
            evidence: 'session:agent:main:webchat:dm:web-assistant-1',
          })
          assert.equal(advanced.status, 200, JSON.stringify(advanced.body))
          const tReady = advanced.body.ticket as { status: string; version: number }
          assert.equal(tReady.status, 'ready')
          assert.equal(decisionNotifyCount, 1)
          version = tReady.version
          const verbalAudit = listActivities(db, ticketId, { limit: 50, offset: 0 }).find(
            (a) => a.action === 'verbal_approve_audit',
          )
          assert.ok(verbalAudit)
          assert.equal(JSON.parse(verbalAudit.toValue ?? '{}').to, 'ready')
        },
      )

      // Move back to waiting_human and test close: true -> done + close_audit
      db.prepare("UPDATE tb_ticket SET status = 'waiting_human' WHERE id = ?").run(ticketId)
      await withServer(
        agentCtx(db, {
          allowAgentVerbalApprove: true,
          onTicketDecisionChanged: () => {
            decisionNotifyCount++
          },
        }),
        async (base) => {
          const closed = await call(base, 'POST', `/api/board/tickets/${ticketId}/approve`, {
            expectedVersion: version,
            owner: 'agent:main',
            close: true,
            reason: '用户口头验收通过',
            evidence: 'session:agent:main:webchat:dm:web-assistant-1',
          })
          assert.equal(closed.status, 200, JSON.stringify(closed.body))
          assert.equal((closed.body.ticket as { status: string }).status, 'done')
          assert.equal(decisionNotifyCount, 2)
          const closeAudit = listActivities(db, ticketId, { limit: 50, offset: 0 }).find(
            (a) => a.action === 'close_audit',
          )
          assert.ok(closeAudit)
        },
      )
    } finally {
      if (prevEnv !== undefined) process.env.OC_SELFHOST_ENGINE_LOCAL_TURNS = prevEnv
      else Reflect.deleteProperty(process.env, 'OC_SELFHOST_ENGINE_LOCAL_TURNS')
      db.close()
    }
  })
})

describe('乐观锁 409', () => {
  it('过期 expectedVersion → 409 version_conflict', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const { ticket } = await seedProject(base)
      const res = await call(base, 'PATCH', `/api/board/tickets/${ticket.identifier}`, {
        expectedVersion: 0,
        title: '过期写',
      })
      assert.equal(res.status, 409)
      assert.equal(res.body.code, 'version_conflict')
      assert.equal(res.body.expectedVersion, 0)
      assert.equal(res.body.actualVersion, ticket.version)
    })
    db.close()
  })
})

describe('lease 423', () => {
  it('重复 claim → 423 lease_held', async () => {
    const db = freshDb()
    let ident = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ident = seeded.ticket.identifier as string
      version = seeded.ticket.version as number
      const ready = await call(base, 'POST', `/api/board/tickets/${ident}/ready`, {
        expectedVersion: version,
      })
      assert.equal(ready.status, 200, JSON.stringify(ready.body))
      version = (ready.body.ticket as { version: number }).version
    })
    await withServer(agentCtx(db), async (base) => {
      const first = await call(base, 'POST', `/api/board/tickets/${ident}/claim`, {
        expectedVersion: version,
        owner: 'agent:coding-assistant',
      })
      assert.equal(first.status, 200, JSON.stringify(first.body))
      const nextVersion = (first.body.ticket as { version: number }).version
      const second = await call(base, 'POST', `/api/board/tickets/${ident}/claim`, {
        expectedVersion: nextVersion,
        owner: 'agent:explorer',
      })
      assert.equal(second.status, 423, JSON.stringify(second.body))
      assert.equal(second.body.code, 'lease_held')
      assert.equal(second.body.error, 'lease held')
    })
    db.close()
  })
})

describe('GET /agents 排除 hidden-reviewer', () => {
  it('列表不含 hidden-reviewer', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'GET', '/api/board/agents')
      assert.equal(res.status, 200)
      const items = res.body.items as { id: string }[]
      assert.ok(items.some((a) => a.id === 'main'))
      assert.ok(items.some((a) => a.id === 'coding-assistant'))
      assert.ok(!items.some((a) => a.id === 'hidden-reviewer'))
    })
    db.close()
  })
})

describe('actor 判定', () => {
  it('浏览器 JWT → human;raw token / 无 JWT → agent', () => {
    const secret = 'test-jwt-secret'
    const jwt = signJwt({ userId: 'default', exp: Math.floor(Date.now() / 1000) + 3600 }, secret)
    const fakeReq = (headers: Record<string, string>) =>
      ({ headers }) as unknown as import('node:http').IncomingMessage
    assert.equal(
      resolveTaskboardActor(fakeReq({ authorization: `Bearer ${jwt}` }), { jwtSecret: secret }),
      'human',
    )
    assert.equal(
      resolveTaskboardActor(fakeReq({ authorization: 'Bearer deadbeefdeadbeef' }), {
        jwtSecret: secret,
      }),
      'agent',
    )
  })

  it('提权回归:伪造 bridge 头不得升成 human,只认已校验的 bridgeVerified', () => {
    const secret = 'test-jwt-secret'
    const fakeReq = (headers: Record<string, string>) =>
      ({ headers }) as unknown as import('node:http').IncomingMessage
    // 容器内 agent 可以任意设置请求头。哪怕伪造出形态完全合法的 64 位 hex nonce,
    // 也必须仍是 agent —— 真正的校验(源 IP + container-id + timingSafeEqual)在
    // server.ts checkBridgeBypass(),其结论经 bridgeVerified 传入。
    for (const forged of ['ab'.repeat(32), 'x', '1']) {
      assert.equal(
        resolveTaskboardActor(fakeReq({ 'x-openclaude-bridge-nonce': forged }), {
          jwtSecret: secret,
        }),
        'agent',
        `伪造 nonce "${forged}" 不应被判成 human`,
      )
    }
    // 只有 server.ts 校验通过后显式传入 true,才认成浏览器经 master 代理进来的请求。
    assert.equal(
      resolveTaskboardActor(fakeReq({ 'x-openclaude-bridge-nonce': 'ab'.repeat(32) }), {
        jwtSecret: secret,
        bridgeVerified: true,
      }),
      'human',
    )
  })

  it('不信 body.actor:agent 自称 human,取消仍 403、关单仍要审计', async () => {
    const db = freshDb()
    let ident = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ident = seeded.ticket.identifier as string
      version = seeded.ticket.version as number
    })
    await withServer(agentCtx(db), async (base) => {
      const cancel = await call(base, 'POST', `/api/board/tickets/${ident}/cancel`, {
        expectedVersion: version,
        actor: 'human',
      })
      assert.equal(cancel.status, 403)
      assert.equal(cancel.body.code, 'forbidden')
      const done = await call(base, 'POST', `/api/board/tickets/${ident}/done`, {
        expectedVersion: version,
        actor: 'human',
      })
      assert.equal(done.status, 400, JSON.stringify(done.body))
    })
    db.close()
  })
})

describe('settings / 本人确认存量长任务升级', () => {
  function fixture() {
    const db = freshDb()
    const p = createProject(db, { key: 'OLD', name: '老项目' })
    const other = createProject(db, { key: 'OTH', name: '其他项目' })
    const seed = (projectId: string) => {
      seedDefaultPipelines(db, projectId, undefined, { executionAgentId: 'main' })
      return listPipelines(db, projectId).flatMap(pipe => listStages(db, pipe.id))
        .filter(stage => stage.kind === 'ai')
    }
    const [first, second, disabled, custom] = seed(p.id)
    const foreign = seed(other.id)[0]
    for (const s of [first, second, disabled, foreign]) updateStage(db, s.id, { timeoutSec: 480 })
    updateStage(db, disabled.id, { patrolEnabled: false })
    updateStage(db, custom.id, { timeoutSec: 900 })
    const userStage = createStage(db, {
      pipelineId: first.pipelineId, name: '自己新增', kind: 'ai', ordinal: 99,
      patrolEnabled: true, timeoutSec: 480, agentId: 'main',
    })
    updateSettings(db, { maxConcurrentRuns: 2, maxRunsPerTick: 2, patrolPaused: true, maxRunsPerDay: 99 })
    return { db, p, first, second, disabled, custom, foreign, userStage }
  }
  const path = '/api/board/settings'
  async function preview(base: string, projectId: string) {
    const r = await call(base, 'GET', `${path}?longTaskProjectId=${projectId}`)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return r.body.longTaskPreview as { revision: string; stageCount: number; upgradeGlobal: boolean }
  }

  it('预览无写入；仅本人可原子应用，精确限定项目/来源/启用状态/旧值且重复无副作用', async () => {
    const { db, p, first, second, disabled, custom, foreign, userStage } = fixture()
    await withServer(humanCtx(db), async base => {
      const plan = await preview(base, p.id)
      assert.equal(plan.stageCount, 2)
      assert.equal(plan.upgradeGlobal, true)
      const body = { applyLongTaskSettings: { projectId: p.id, revision: plan.revision } }
      await withServer(agentCtx(db), async agent => {
        assert.equal((await call(agent, 'PATCH', path, { ...body, actor: 'human' })).status, 403)
      })
      assert.equal((await call(base, 'PATCH', path, { ...body, patrolPaused: false })).status, 400)
      assert.equal(getStage(db, first.id)?.timeoutSec, 480)
      assert.equal(getSettings(db).maxConcurrentRuns, 2)
      const result = await call(base, 'PATCH', path, body)
      assert.equal(result.status, 200)
      assert.deepEqual(result.body.longTaskApplied, plan)
      assert.equal(result.body.maxConcurrentRuns, 3)
      assert.equal(result.body.maxRunsPerTick, 3)
      assert.equal(result.body.maxRunsPerDay, 99)
      assert.equal(result.body.patrolPaused, true)
      for (const s of [first, second]) assert.equal(getStage(db, s.id)?.timeoutSec, 2400)
      for (const s of [disabled, foreign, userStage]) assert.equal(getStage(db, s.id)?.timeoutSec, 480)
      assert.equal(getStage(db, custom.id)?.timeoutSec, 900)
      const replay = await call(base, 'PATCH', path, body)
      assert.equal(replay.status, 200)
      assert.equal((replay.body.longTaskApplied as { stageCount: number }).stageCount, 0)
      assert.equal((await preview(base, p.id)).upgradeGlobal, false)
    })
    db.close()
  })

  it('确认前发生改动整批拒绝；新预览保留自定义全局组合；归档项目拒绝', async () => {
    const { db, p, first, second } = fixture()
    await withServer(humanCtx(db), async base => {
      const apply = (revision: string) => call(base, 'PATCH', path, {
        applyLongTaskSettings: { projectId: p.id, revision },
      })
      const old = await preview(base, p.id)
      updateStage(db, second.id, { timeoutSec: 1000 })
      assert.equal((await apply(old.revision)).status, 409)
      assert.equal(getStage(db, first.id)?.timeoutSec, 480)
      assert.equal(getSettings(db).maxRunsPerTick, 2)
      const newer = await preview(base, p.id)
      updateSettings(db, { maxRunsPerTick: 5 })
      assert.equal((await apply(newer.revision)).status, 409)
      const fresh = await preview(base, p.id)
      assert.equal(fresh.stageCount, 1)
      assert.equal(fresh.upgradeGlobal, false)
      assert.equal((await apply(fresh.revision)).status, 200)
      assert.equal(getSettings(db).maxRunsPerTick, 5)
      assert.equal(getSettings(db).maxConcurrentRuns, 2)
      assert.equal(getStage(db, second.id)?.timeoutSec, 1000)
      archiveProject(db, p.id)
      assert.equal((await apply(fresh.revision)).status, 404)
    })
    db.close()
  })

  it('全局写入失败时一并回滚阶段修改', async () => {
    const { db, p, first } = fixture()
    await withServer(humanCtx(db), async base => {
      const plan = await preview(base, p.id)
      db.exec("CREATE TRIGGER stop_write BEFORE UPDATE ON tb_settings BEGIN SELECT RAISE(ABORT, 'test'); END")
      const result = await call(base, 'PATCH', path, {
        applyLongTaskSettings: { projectId: p.id, revision: plan.revision },
      })
      assert.equal(result.status, 500)
      assert.equal(getStage(db, first.id)?.timeoutSec, 480)
      assert.equal(getSettings(db).maxConcurrentRuns, 2)
    })
    db.close()
  })
})

describe('settings / 超大 body', () => {
  it('GET settings 带 usage;agent PATCH 403', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'GET', '/api/board/settings')
      assert.equal(res.status, 200)
      assert.equal(res.body.maxConcurrentRuns, 3)
      assert.equal(res.body.maxRunsPerTick, 3)
      assert.ok(
        res.body.usage && typeof (res.body.usage as { runsToday: number }).runsToday === 'number',
      )
      const patched = await call(base, 'PATCH', '/api/board/settings', { patrolPaused: true })
      assert.equal(patched.status, 200)
      assert.equal(patched.body.patrolPaused, true)
    })
    await withServer(agentCtx(db), async (base) => {
      const res = await call(base, 'PATCH', '/api/board/settings', { patrolPaused: false })
      assert.equal(res.status, 403)
    })
    db.close()
  })

  it('超大 body → 413', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const huge = { title: 'x'.repeat(512 * 1024 + 64), projectId: 'p', type: 'bug' }
      const res = await fetch(`${base}/api/board/tickets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(huge),
      })
      assert.equal(res.status, 413)
      assert.equal(((await res.json()) as { error: string }).error, 'payload too large')
    })
    db.close()
  })
})

type PipelineJson = {
  id: string
  name: string
  ticketType: string | null
  isDefault: boolean
}

type StageJson = {
  id: string
  pipelineId: string
  ordinal: number
  name: string
  kind: string
  agentId: string | null
  promptTemplate: string | null
  patrolCron: string | null
  patrolEnabled: boolean
  entryCondition: string | null
  autoClose: boolean
  timeoutSec: number
  model: string | null
}

async function createProjectOnly(base: string): Promise<string> {
  const created = await call(base, 'POST', '/api/board/projects', {
    executionAgentId: 'main',
    key: 'OCV5',
    name: 'V5 自用',
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  return (created.body.project as { id: string }).id
}

async function createEmptyPipeline(
  base: string,
  projectId: string,
  over: Record<string, unknown> = {},
): Promise<PipelineJson> {
  const res = await call(base, 'POST', '/api/board/pipelines', {
    projectId,
    name: 'hotfix',
    ticketType: 'bug',
    isDefault: false,
    ...over,
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return res.body.pipeline as PipelineJson
}

describe('POST /pipelines 建线', () => {
  it('建线成功,回 201 且可 GET 到', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const res = await call(base, 'POST', '/api/board/pipelines', {
        projectId,
        name: 'hotfix',
        ticketType: 'bug',
        isDefault: false,
      })
      assert.equal(res.status, 201, JSON.stringify(res.body))
      assert.equal(res.body.ok, true)
      const pipeline = res.body.pipeline as PipelineJson
      assert.equal(pipeline.name, 'hotfix')
      assert.equal(pipeline.ticketType, 'bug')
      assert.equal(pipeline.isDefault, false)
      assert.equal(typeof pipeline.id, 'string')

      const got = await call(base, 'GET', `/api/board/pipelines/${pipeline.id}`)
      assert.equal(got.status, 200)
      assert.equal((got.body.pipeline as PipelineJson).id, pipeline.id)
      assert.deepEqual(got.body.stages, [])
    })
    db.close()
  })

  it('缺 projectId / name → 400 validation', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const noName = await call(base, 'POST', '/api/board/pipelines', {
        projectId,
        ticketType: 'bug',
      })
      assert.equal(noName.status, 400, JSON.stringify(noName.body))
      assert.equal(noName.body.code, 'validation')

      const noProject = await call(base, 'POST', '/api/board/pipelines', {
        name: 'hotfix',
        ticketType: 'bug',
      })
      assert.equal(noProject.status, 400, JSON.stringify(noProject.body))
      assert.equal(noProject.body.code, 'validation')
    })
    db.close()
  })

  it('不存在的 projectId → 404', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'POST', '/api/board/pipelines', {
        projectId: 'no-such-project',
        name: 'hotfix',
      })
      assert.equal(res.status, 404, JSON.stringify(res.body))
      assert.equal(res.body.code, 'not_found')
    })
    db.close()
  })
})

describe('POST /pipelines/:id/stages 建站与 ordinal', () => {
  it('未传 ordinal 时按现有站数追加(0, 1);显式 ordinal 生效', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)

      const first = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修这个 bug',
      })
      assert.equal(first.status, 201, JSON.stringify(first.body))
      const s0 = first.body.stage as StageJson
      assert.equal(s0.ordinal, 0)
      assert.equal(s0.kind, 'ai')
      assert.equal(s0.agentId, 'coding-assistant')
      assert.equal(s0.pipelineId, pipeline.id)

      const second = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
        kind: 'human',
      })
      assert.equal(second.status, 201, JSON.stringify(second.body))
      assert.equal((second.body.stage as StageJson).ordinal, 1)

      const explicit = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '收尾',
        kind: 'human',
        ordinal: 5,
      })
      assert.equal(explicit.status, 201, JSON.stringify(explicit.body))
      assert.equal((explicit.body.stage as StageJson).ordinal, 5)

      const dup = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '撞号',
        kind: 'human',
        ordinal: 0,
      })
      assert.equal(dup.status, 400, JSON.stringify(dup.body))
      assert.equal(dup.body.code, 'validation')
      assert.match(String(dup.body.error), /ordinal/)
    })
    db.close()
  })

  it('缺 name / kind → 400;不存在的 pipelineId → 404', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)

      const missing = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        kind: 'human',
      })
      assert.equal(missing.status, 400, JSON.stringify(missing.body))
      assert.equal(missing.body.code, 'validation')

      const noKind = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
      })
      assert.equal(noKind.status, 400, JSON.stringify(noKind.body))
      assert.equal(noKind.body.code, 'validation')

      const missingPipe = await call(base, 'POST', '/api/board/pipelines/no-such-pipe/stages', {
        name: '确认',
        kind: 'human',
      })
      assert.equal(missingPipe.status, 404, JSON.stringify(missingPipe.body))
      assert.equal(missingPipe.body.code, 'not_found')
    })
    db.close()
  })
})

describe('PATCH /stages/:id 可写字段', () => {
  it('能改 agentId / promptTemplate / patrolCron / entryCondition / autoClose / timeoutSec', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'main',
        promptTemplate: '初稿',
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const stageId = (created.body.stage as StageJson).id

      const patched = await call(base, 'PATCH', `/api/board/stages/${stageId}`, {
        agentId: 'coding-assistant',
        promptTemplate: '按复现步骤修',
        patrolCron: '0 9 * * *',
        entryCondition: 'no_open_blockers',
        autoClose: true,
        timeoutSec: 1800,
      })
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      const stage = patched.body.stage as StageJson
      assert.equal(stage.agentId, 'coding-assistant')
      assert.equal(stage.promptTemplate, '按复现步骤修')
      assert.equal(stage.patrolCron, '0 9 * * *')
      assert.equal(stage.entryCondition, 'no_open_blockers')
      assert.equal(stage.autoClose, true)
      assert.equal(stage.timeoutSec, 1800)
    })
    db.close()
  })

  it('PATCH 合法 model 成功;非法 400;空串/null 清除', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'main',
        promptTemplate: '初稿',
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const stage = created.body.stage as StageJson
      assert.equal(stage.model, null)
      const stageId = stage.id

      const ok = await call(base, 'PATCH', `/api/board/stages/${stageId}`, { model: 'glm-5.2' })
      assert.equal(ok.status, 200, JSON.stringify(ok.body))
      assert.equal((ok.body.stage as StageJson).model, 'glm-5.2')

      const bad = await call(base, 'PATCH', `/api/board/stages/${stageId}`, {
        model: 'not-a-real-model',
      })
      assert.equal(bad.status, 400, JSON.stringify(bad.body))
      assert.equal(bad.body.code, 'validation')
      assert.match(String(bad.body.error), /model not available/)
      const afterBad = await call(base, 'GET', `/api/board/stages/${stageId}`)
      assert.equal((afterBad.body.stage as StageJson).model, 'glm-5.2')

      const clearedEmpty = await call(base, 'PATCH', `/api/board/stages/${stageId}`, { model: '' })
      assert.equal(clearedEmpty.status, 200, JSON.stringify(clearedEmpty.body))
      assert.equal((clearedEmpty.body.stage as StageJson).model, null)

      const setAgain = await call(base, 'PATCH', `/api/board/stages/${stageId}`, {
        model: 'deepseek-v4-pro',
      })
      assert.equal(setAgain.status, 200, JSON.stringify(setAgain.body))
      assert.equal((setAgain.body.stage as StageJson).model, 'deepseek-v4-pro')

      const clearedNull = await call(base, 'PATCH', `/api/board/stages/${stageId}`, { model: null })
      assert.equal(clearedNull.status, 200, JSON.stringify(clearedNull.body))
      assert.equal((clearedNull.body.stage as StageJson).model, null)
    })
    db.close()
  })
})

describe('PUT /pipelines/:id/reorder', () => {
  it('human 一次请求重排；agent 403；缺项 400', async () => {
    const db = freshDb()
    let pipelineId = ''
    let ids: string[] = []
    await withServer(humanCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/projects', { key: 'OCV5', name: 'V5', executionAgentId: 'main' })
      const projectId = (created.body.project as { id: string }).id
      const listed = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const pipes = listed.body.items as Array<{ id: string; ticketType: string }>
      const bug = pipes.find((p) => p.ticketType === 'bug')
      assert.ok(bug)
      pipelineId = bug.id
      const stagesRes = await call(base, 'GET', `/api/board/pipelines/${pipelineId}/stages`)
      const stages = stagesRes.body.items as Array<{ id: string; ordinal: number }>
      assert.ok(stages.length >= 2)
      ids = stages.map((s) => s.id).reverse()
      const res = await call(base, 'PUT', `/api/board/pipelines/${pipelineId}/reorder`, {
        orderedIds: ids,
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const items = res.body.items as Array<{ id: string; ordinal: number }>
      assert.deepEqual(
        items.map((s) => s.id),
        ids,
      )
      assert.deepEqual(
        items.map((s) => s.ordinal),
        ids.map((_, i) => i),
      )
      const missing = await call(base, 'PUT', `/api/board/pipelines/${pipelineId}/reorder`, {
        orderedIds: ids.slice(1),
      })
      assert.equal(missing.status, 400)
    })
    await withServer(agentCtx(db), async (base) => {
      const forbidden = await call(base, 'PUT', `/api/board/pipelines/${pipelineId}/reorder`, {
        orderedIds: ids,
      })
      assert.equal(forbidden.status, 403)
      assert.equal(forbidden.body.code, 'forbidden')
    })
    db.close()
  })
})

describe('stage 写路径校验', () => {
  it('绑定 hidden-reviewer → 400', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '审查',
        kind: 'ai',
        agentId: 'hidden-reviewer',
        promptTemplate: '审',
      })
      assert.equal(created.status, 400, JSON.stringify(created.body))
      assert.equal(created.body.code, 'validation')
      assert.match(String(created.body.error), /hidden-reviewer/)

      const ok = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
      })
      assert.equal(ok.status, 201, JSON.stringify(ok.body))
      const patched = await call(
        base,
        'PATCH',
        `/api/board/stages/${(ok.body.stage as StageJson).id}`,
        {
          agentId: 'hidden-reviewer',
        },
      )
      assert.equal(patched.status, 400, JSON.stringify(patched.body))
      assert.equal(patched.body.code, 'validation')
    })
    db.close()
  })

  it('kind=human 且 patrolEnabled=true → 400', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
        kind: 'human',
        patrolEnabled: true,
      })
      assert.equal(created.status, 400, JSON.stringify(created.body))
      assert.equal(created.body.code, 'validation')
      assert.match(String(created.body.error), /human/i)

      const human = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
        kind: 'human',
      })
      assert.equal(human.status, 201, JSON.stringify(human.body))
      const patched = await call(
        base,
        'PATCH',
        `/api/board/stages/${(human.body.stage as StageJson).id}`,
        { patrolEnabled: true },
      )
      assert.equal(patched.status, 400, JSON.stringify(patched.body))
      assert.equal(patched.body.code, 'validation')
    })
    db.close()
  })

  it('无活动 timeoutSec 超过 2700 → 400;2700 边界可通过', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const over = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
        timeoutSec: 2701,
      })
      assert.equal(over.status, 400, JSON.stringify(over.body))
      assert.equal(over.body.code, 'validation')
      assert.match(String(over.body.error), /2700/)

      const atCap = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
        timeoutSec: 2700,
      })
      assert.equal(atCap.status, 201, JSON.stringify(atCap.body))
      assert.equal((atCap.body.stage as StageJson).timeoutSec, 2700)

      const patched = await call(
        base,
        'PATCH',
        `/api/board/stages/${(atCap.body.stage as StageJson).id}`,
        { timeoutSec: 2701 },
      )
      assert.equal(patched.status, 400, JSON.stringify(patched.body))
      assert.equal(patched.body.code, 'validation')
    })
    db.close()
  })

  // BUG-1: validateStageWrite 只拦 patrolEnabled,不拦 patrolCron。human+cron 会 201 入库。
  it('kind=human 带 patrolCron → 400', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
        kind: 'human',
        patrolCron: '0 9 * * *',
      })
      assert.equal(created.status, 400, JSON.stringify(created.body))
      assert.equal(created.body.code, 'validation')

      const human = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '确认',
        kind: 'human',
      })
      assert.equal(human.status, 201, JSON.stringify(human.body))
      const patchedCron = await call(
        base,
        'PATCH',
        `/api/board/stages/${(human.body.stage as StageJson).id}`,
        { patrolCron: '0 9 * * *' },
      )
      assert.equal(patchedCron.status, 400, JSON.stringify(patchedCron.body))
      assert.equal(patchedCron.body.code, 'validation')

      const ai = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
        patrolCron: '0 9 * * *',
        patrolEnabled: false,
      })
      assert.equal(ai.status, 201, JSON.stringify(ai.body))
      const patchedKind = await call(
        base,
        'PATCH',
        `/api/board/stages/${(ai.body.stage as StageJson).id}`,
        { kind: 'human' },
      )
      assert.equal(patchedKind.status, 400, JSON.stringify(patchedKind.body))
      assert.equal(patchedKind.body.code, 'validation')
    })
    db.close()
  })

  // BUG-2: handleCreateStage/handlePatchStage 未调用 parseEntryCondition,非法 DSL 原样入库。
  it('非法 entryCondition DSL → 400 且错误可读', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const pipeline = await createEmptyPipeline(base, projectId)
      const created = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
        entryCondition: 'has_repro',
      })
      assert.equal(created.status, 400, JSON.stringify(created.body))
      assert.equal(created.body.code, 'validation')
      assert.match(String(created.body.error), /未知谓词|不能识别|不完整|谓词/)

      const ok = await call(base, 'POST', `/api/board/pipelines/${pipeline.id}/stages`, {
        name: '实现2',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: '修',
      })
      assert.equal(ok.status, 201, JSON.stringify(ok.body))
      const patched = await call(
        base,
        'PATCH',
        `/api/board/stages/${(ok.body.stage as StageJson).id}`,
        { entryCondition: 'always &&' },
      )
      assert.equal(patched.status, 400, JSON.stringify(patched.body))
      assert.match(String(patched.body.error), /不完整|谓词|不能识别/)
    })
    db.close()
  })

  it('PATCH 不存在的 stage → 404', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const res = await call(base, 'PATCH', '/api/board/stages/no-such-stage', {
        name: 'x',
      })
      assert.equal(res.status, 404, JSON.stringify(res.body))
      assert.equal(res.body.code, 'not_found')
    })
    db.close()
  })
})

describe('isDefault 互斥经 HTTP 生效', () => {
  it('同项目同 ticketType 把 B 设为默认后 A 自动降为非默认', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const listed = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      assert.equal(listed.status, 200)
      const seedBug = (listed.body.items as PipelineJson[]).find(
        (p) => p.ticketType === 'bug' && p.isDefault,
      )
      assert.ok(seedBug)
      const seedFeature = (listed.body.items as PipelineJson[]).find(
        (p) => p.ticketType === 'feature' && p.isDefault,
      )
      assert.ok(seedFeature)

      const createdB = await call(base, 'POST', '/api/board/pipelines', {
        projectId,
        name: 'bug-b',
        ticketType: 'bug',
        isDefault: false,
      })
      assert.equal(createdB.status, 201, JSON.stringify(createdB.body))
      const pipeB = createdB.body.pipeline as PipelineJson
      assert.equal(pipeB.isDefault, false)

      const patched = await call(base, 'PATCH', `/api/board/pipelines/${pipeB.id}`, {
        isDefault: true,
      })
      assert.equal(patched.status, 200, JSON.stringify(patched.body))
      assert.equal((patched.body.pipeline as PipelineJson).isDefault, true)

      const after = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const items = after.body.items as PipelineJson[]
      const a = items.find((p) => p.id === seedBug.id)
      const b = items.find((p) => p.id === pipeB.id)
      const feature = items.find((p) => p.id === seedFeature.id)
      assert.equal(a?.isDefault, false, '原 bug 默认线应被降')
      assert.equal(b?.isDefault, true)
      assert.equal(feature?.isDefault, true, '不同类型默认线不受影响')
    })
    db.close()
  })

  it('POST 直接 isDefault=true 也会把同类型原默认线降掉', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const projectId = await createProjectOnly(base)
      const listed = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const seedBug = (listed.body.items as PipelineJson[]).find(
        (p) => p.ticketType === 'bug' && p.isDefault,
      )
      assert.ok(seedBug)

      const created = await call(base, 'POST', '/api/board/pipelines', {
        projectId,
        name: 'bug-new-default',
        ticketType: 'bug',
        isDefault: true,
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.equal((created.body.pipeline as PipelineJson).isDefault, true)

      const after = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const items = after.body.items as PipelineJson[]
      assert.equal(items.find((p) => p.id === seedBug.id)?.isDefault, false)
      assert.equal(
        items.find((p) => p.id === (created.body.pipeline as PipelineJson).id)?.isDefault,
        true,
      )
    })
    db.close()
  })
})

describe('advance 换站清零 stageLoopCount', () => {
  it('agent 自己 advance 到下一站时 stageLoopCount 归零,作者带上 stage agent', async () => {
    const db = freshDb()
    let ident = ''
    let version = 0
    let nextStageId = ''
    await withServer(humanCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/projects', {
    executionAgentId: 'main',
        key: 'OCV5',
        name: 'V5 自用',
      })
      const projectId = (created.body.project as { id: string }).id
      const ticketRes = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'feature',
        title: '换站清零',
      })
      assert.equal(ticketRes.status, 201, JSON.stringify(ticketRes.body))
      const ticket = ticketRes.body.ticket as {
        identifier: string
        version: number
        id: string
        stageId: string
        pipelineId: string
      }
      ident = ticket.identifier
      const stages = listStages(db, ticket.pipelineId)
      nextStageId = stages.find((s) => s.ordinal === 1)?.id ?? ''
      const bumped = updateTicket(db, ticket.id, ticket.version, { stageLoopCount: 3 })
      version = bumped.version
      const ready = await call(base, 'POST', `/api/board/tickets/${ident}/ready`, {
        expectedVersion: version,
      })
      assert.equal(ready.status, 200, JSON.stringify(ready.body))
      version = (ready.body.ticket as { version: number }).version
    })
    await withServer(agentCtx(db), async (base) => {
      const claimed = await call(base, 'POST', `/api/board/tickets/${ident}/claim`, {
        expectedVersion: version,
        owner: 'agent:general-assistant',
      })
      assert.equal(claimed.status, 200, JSON.stringify(claimed.body))
      version = (claimed.body.ticket as { version: number }).version
      const adv = await call(base, 'POST', `/api/board/tickets/${ident}/advance`, {
        expectedVersion: version,
        summary: '澄清完成',
        owner: 'agent:general-assistant',
      })
      assert.equal(adv.status, 200, JSON.stringify(adv.body))
      const after = adv.body.ticket as {
        stageLoopCount: number
        stageId: string
        status: string
        id: string
      }
      assert.equal(after.stageLoopCount, 0)
      assert.equal(after.stageId, nextStageId)
      assert.equal(after.status, 'ready')
      const comments = listComments(db, after.id)
      assert.ok(
        comments.some((c) => c.author === 'agent:general-assistant' && c.body.includes('澄清完成')),
      )
    })
    db.close()
  })
})

describe('agent 身份回落', () => {
  it('resolveTaskboardActorId: 显式 owner / stage / unidentified,不再用 unknown', () => {
    const prevA = process.env.OPENCLAUDE_AGENT_ID
    const prevB = process.env.OC_AGENT_ID
    process.env.OPENCLAUDE_AGENT_ID = ''
    process.env.OC_AGENT_ID = ''
    try {
      assert.equal(resolveTaskboardActorId('human'), 'user:default')
      assert.equal(resolveTaskboardActorId('agent', 'agent:explorer'), 'agent:explorer')
      assert.equal(
        resolveTaskboardActorId('agent', null, 'coding-assistant'),
        'agent:coding-assistant',
      )
      assert.equal(resolveTaskboardActorId('agent'), 'agent:unidentified')
      assert.notEqual(resolveTaskboardActorId('agent'), 'agent:unknown')
    } finally {
      if (prevA !== undefined) process.env.OPENCLAUDE_AGENT_ID = prevA
      else process.env.OPENCLAUDE_AGENT_ID = ''
      if (prevB !== undefined) process.env.OC_AGENT_ID = prevB
      else process.env.OC_AGENT_ID = ''
    }
  })

  it('评论不带 author 时用当前 stage 绑定的 agentId', async () => {
    const db = freshDb()
    let ident = ''
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ident = seeded.ticket.identifier as string
    })
    await withServer(agentCtx(db), async (base) => {
      const res = await call(base, 'POST', `/api/board/tickets/${ident}/comment`, {
        body: '定位中',
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const comment = res.body.comment as { author: string }
      assert.match(comment.author, /^agent:/)
      assert.notEqual(comment.author, 'agent:unknown')
    })
    db.close()
  })
})

describe('stage ops actor hardening', () => {
  it('agent 不能创建阶段、套模板或在建项目时走 templateIds 旁路', async () => {
    const db = freshDb()
    await withServer(agentCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/projects', {
        key: 'AGT',
        name: 'Agent project',
      })
      assert.equal(created.status, 201)
      const projectId = (created.body.project as { id: string }).id
      const pipelines = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const pipelineId = (pipelines.body.items as Array<{ id: string }>)[0].id

      const stage = await call(base, 'POST', `/api/board/pipelines/${pipelineId}/stages`, {
        name: '绕过阶段',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: 'do it',
        model: 'glm-5.2',
      })
      assert.equal(stage.status, 403)

      const apply = await call(base, 'POST', '/api/board/templates/builtin:bug/apply', {
        projectId,
      })
      assert.equal(apply.status, 403)

      const bypass = await call(base, 'POST', '/api/board/projects', {
    executionAgentId: 'main',
        key: 'BYP',
        name: 'Bypass',
        templateIds: ['builtin:bug'],
      })
      assert.equal(bypass.status, 403)
      const listed = await call(base, 'GET', '/api/board/projects')
      assert.equal(
        (listed.body.items as Array<{ key: string }>).some((project) => project.key === 'BYP'),
        false,
      )
    })
    db.close()
  })

  it('model 未变化时 catalog 短故障不阻断其它字段保存', async () => {
    const db = freshDb()
    let stageId = ''
    await withServer(humanCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/projects', { key: 'UX', name: 'UX', executionAgentId: 'main' })
      const projectId = (created.body.project as { id: string }).id
      const pipelines = await call(base, 'GET', `/api/board/pipelines?projectId=${projectId}`)
      const pipelineId = (pipelines.body.items as Array<{ id: string }>)[0].id
      const stage = await call(base, 'POST', `/api/board/pipelines/${pipelineId}/stages`, {
        name: '额外阶段',
        kind: 'ai',
        agentId: 'coding-assistant',
        promptTemplate: 'do it',
        model: 'glm-5.2',
      })
      assert.equal(stage.status, 201)
      stageId = (stage.body.stage as { id: string }).id
    })

    await withServer(
      humanCtx(db, {
        isAvailableStageModel: async () => {
          throw new Error('catalog down')
        },
      }),
      async (base) => {
        const patched = await call(base, 'PATCH', `/api/board/stages/${stageId}`, {
          model: 'glm-5.2',
          timeoutSec: 600,
        })
        assert.equal(patched.status, 200, JSON.stringify(patched.body))
      },
    )
    db.close()
  })
})

describe('POST /tickets/:id/approve 积压批准', () => {
  it('human 把 backlog 批成 ready,记下批准人;旧 version 409', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      const ticket = seeded.ticket as {
        identifier: string
        version: number
        status: string
      }
      assert.equal(ticket.status, 'backlog')
      const stale = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: ticket.version - 1,
      })
      assert.equal(stale.status, 409)
      const res = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: ticket.version,
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const approved = res.body.ticket as {
        status: string
        approvedBy: string | null
        approvedAt: number | null
      }
      assert.equal(approved.status, 'ready')
      assert.equal(approved.approvedBy, 'user:default')
      assert.ok(typeof approved.approvedAt === 'number' && approved.approvedAt > 0)
    })
    db.close()
  })

  it('agent 可批准积压并写 activity;已是 ready 再批准 403', async () => {
    const db = freshDb()
    let projectId = ''
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      projectId = seeded.projectId
    })
    await withServer(agentCtx(db), async (base) => {
      const created = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'bug',
        title: 'AI 批准积压',
      })
      const ticket = created.body.ticket as {
        identifier: string
        version: number
        status: string
      }
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.equal(ticket.status, 'backlog')
      const res = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: ticket.version,
        owner: 'agent:main',
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      const approved = res.body.ticket as {
        status: string
        approvedBy: string | null
        version: number
      }
      assert.equal(approved.status, 'ready')
      assert.equal(approved.approvedBy, 'agent:main')
      const timeline = await call(base, 'GET', `/api/board/tickets/${ticket.identifier}/activity`)
      const items = timeline.body.items as Array<{ action: string; actor: string; actorId: string }>
      assert.ok(
        items.some(
          (a) =>
            a.action === 'ticket_approved' && a.actor === 'agent' && a.actorId === 'agent:main',
        ),
        JSON.stringify(items),
      )
      const again = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: approved.version,
      })
      assert.equal(again.status, 403)
    })
    db.close()
  })

  it('agent 不能用 /approve 把 waiting_human 当人确认过站', async () => {
    const db = freshDb()
    let ident = ''
    let version = 0
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      ident = (seeded.ticket as { identifier: string; id: string }).identifier
      const id = (seeded.ticket as { id: string }).id
      version = (seeded.ticket as { version: number }).version
      updateTicket(db, id, version, { status: 'waiting_human' })
      const fresh = await call(base, 'GET', `/api/board/tickets/${ident}`)
      version = (fresh.body.ticket as { version: number }).version
    })
    await withServer(agentCtx(db), async (base) => {
      const res = await call(base, 'POST', `/api/board/tickets/${ident}/approve`, {
        expectedVersion: version,
        owner: 'agent:main',
      })
      assert.equal(res.status, 403)
    })
    db.close()
  })

  it('P0-3: 最后阶段 waiting_human 点 /approve 默认关闭进 done，仅显式 close=false 回到 ready', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const seeded = await seedProject(base)
      const ticket = seeded.ticket as { id: string; identifier: string; version: number; pipelineId: string }
      const stages = listStages(db, ticket.pipelineId)
      const lastStage = stages.at(-1)!
      const waitingLast = updateTicket(db, ticket.id, ticket.version, {
        status: 'waiting_human',
        stageId: lastStage.id,
      })

      // 显式传 close: false 才走非关单路径（回到 ready）
      const keepOpen = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: waitingLast.version,
        close: false,
      })
      assert.equal(keepOpen.status, 200, JSON.stringify(keepOpen.body))
      assert.equal((keepOpen.body.ticket as { status: string }).status, 'ready')

      // 重新置回 waiting_human，不传 close 时默认直接关单进入 done
      const backToWaiting = updateTicket(db, ticket.id, (keepOpen.body.ticket as { version: number }).version, {
        status: 'waiting_human',
        stageId: lastStage.id,
      })
      const autoClose = await call(base, 'POST', `/api/board/tickets/${ticket.identifier}/approve`, {
        expectedVersion: backToWaiting.version,
      })
      assert.equal(autoClose.status, 200, JSON.stringify(autoClose.body))
      const closed = autoClose.body.ticket as { status: string; closedAt: number | null }
      assert.equal(closed.status, 'done')
      assert.ok(closed.closedAt && closed.closedAt > 0)
    })
    db.close()
  })
})


describe('explicit builtin execution binding', () => {
  it('validates the selected installed helper before creating any project or stages', async () => {
    const db = freshDb()
    const seen: Array<Array<string | null>> = []
    await withServer(humanCtx(db, { preflightStages: async (stages) => {
      seen.push(stages.map((s) => s.agentId))
      return stages.map((s) => s.kind === 'ai' && s.agentId !== 'main' ? { code: 'stage_agent_unavailable', status: 422, message: '请重新选择已安装助手' } : null)
    } }), async (base) => {
      const missing = await call(base, 'POST', '/api/board/projects', { key: 'MISS', name: '未选择' })
      assert.equal(missing.status, 400)
      const unavailable = await call(base, 'POST', '/api/board/projects', { key: 'BAD', name: '不存在', executionAgentId: 'absent' })
      assert.equal(unavailable.status, 422)
      assert.deepEqual((await call(base, 'GET', '/api/board/projects')).body.items, [])
      const created = await call(base, 'POST', '/api/board/projects', { key: 'GOOD', name: '明确助手', executionAgentId: 'main' })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      assert.ok(seen.at(-1)!.filter(Boolean).every((id) => id === 'main'))
      const project = created.body.project as { id: string }
      for (const pipe of listPipelines(db, project.id)) {
        for (const stage of listStages(db, pipe.id).filter((s) => s.kind === 'ai')) {
          assert.equal(stage.agentId, 'main')
          assert.equal(stage.model, null)
        }
      }
    })
    await withServer(agentCtx(db), async (base) => {
      const explicit = await call(base, 'POST', '/api/board/projects', { key: 'DENY', name: '权限', executionAgentId: 'main' })
      assert.equal(explicit.status, 403)
      const inert = await call(base, 'POST', '/api/board/projects', { key: 'INERT', name: '待配置' })
      assert.equal(inert.status, 201)
      for (const pipe of listPipelines(db, (inert.body.project as { id: string }).id)) {
        assert.ok(listStages(db, pipe.id).filter((s) => s.kind === 'ai').every((s) => s.agentId === null && !s.patrolEnabled))
      }
    })
    db.close()
  })
})

describe('OCV5-910: board HTTP API 枚举别名归一与合法枚举回吐', () => {
  it('支持 type=task 归一为 chore 与 status=in_progress/wip 归一为 running，非法值 400 回吐完整合法枚举', async () => {
    const db = freshDb()
    await withServer(humanCtx(db), async (base) => {
      const proj = await call(base, 'POST', '/api/board/projects', { key: 'ALI', name: '别名测试', executionAgentId: 'main' })
      assert.equal(proj.status, 201)
      const projectId = (proj.body.project as { id: string }).id

      const created = await call(base, 'POST', '/api/board/tickets', {
        projectId,
        type: 'task',
        title: '用别名建杂务单',
        priority: 'p1',
      })
      assert.equal(created.status, 201, JSON.stringify(created.body))
      const ticket = created.body.ticket as { id: string; type: string; priority: string; version: number }
      assert.equal(ticket.type, 'chore')
      assert.equal(ticket.priority, 'P1')

      updateTicket(db, ticket.id, ticket.version, { status: 'running' })

      const listed = await call(base, 'GET', `/api/board/tickets?projectId=${projectId}&status=in_progress&type=task`)
      assert.equal(listed.status, 200, JSON.stringify(listed.body))
      assert.equal((listed.body.items as Array<{ id: string }>).length, 1)

      const badStatus = await call(base, 'GET', `/api/board/tickets?projectId=${projectId}&status=bogus`)
      assert.equal(badStatus.status, 400)
      assert.match(String(badStatus.body.error), /backlog, ready, running, waiting_human, blocked, done, canceled/)

      const badType = await call(base, 'POST', '/api/board/tickets', { projectId, type: 'epic', title: '非法类型' })
      assert.equal(badType.status, 400)
      assert.match(String(badType.body.error), /bug, feature, spike, chore/)
    })
    db.close()
  })
})
