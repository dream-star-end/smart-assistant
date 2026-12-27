import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openTaskboardDb } from '../../taskboard/db/index.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { AssistantError } from '../operations.js'
import { acceptDeliveries, verificationStatus } from '../autonomyAcceptance.js'
import { personalRisk, primaryKey, retryRejected } from '../autonomyDispatch.js'
import { workerTitle } from '../inflight.js'

const uid = '42'
const project = { id: 'p', name: '演示' }
const grant = {
  mode: 'high',
  days: 7,
  daily: 1,
  research: true,
  changes: true,
  verify: true,
  projectId: 'p',
}
const save = { action: 'save', grant, version: 0 }
function fixture(path = ':memory:') {
  const inbox = new AssistantCallbackInbox(path)
  inbox.setPrimarySession({
    userId: uid,
    sessionId: 'web-assistant-test',
    title: '助理',
    agentId: 'main',
  })
  return { inbox, parent: primaryKey(inbox, uid) }
}

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

test('autonomy: persistent owner grant, no renewal on resume or replay, revocation survives restart', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-grants-'))
  const path = join(root, 'state.db')
  const { inbox, parent } = fixture(path)
  const store = inbox.autonomy
  const now = Date.now()
  assert.throws(() => store.change(uid, parent, save, [], now), /INVALID_AUTONOMY/)
  store.change(uid, parent, save, [project], now)
  assert.equal(store.active('41', parent, now), undefined)
  assert.equal(store.active(uid, 'other', now), undefined)
  assert.equal(store.active(uid, parent, now + 7 * 86400000), undefined)
  assert.equal(store.reserve(uid, parent, 1, 'request', now), true)
  assert.equal(store.reserve(uid, parent, 1, 'other', now + 1), false)
  store.change(uid, parent, { action: 'pause', version: 1 }, [], now + 1)
  inbox.close()
  const reopened = new AssistantCallbackInbox(path)
  t.after(() => {
    reopened.close()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(reopened.autonomy.active(uid, parent, now + 2), undefined)
  reopened.autonomy.change(uid, parent, { action: 'resume', version: 2 }, [project], now + 3)
  assert.equal(reopened.autonomy.get(uid)?.expiresAt, now + 7 * 86400000)
  assert.equal(reopened.autonomy.reserve(uid, parent, 3, 'again', now + 4), false)
  assert.equal(reopened.autonomy.reserve(uid, parent, 3, 'again', now + 86400001), true)
})

test('assistant: preserve risky requests and do not replay an ambiguous dispatch', async (t) => {
  const { inbox, parent } = fixture()
  t.after(() => inbox.close())
  inbox.autonomy.change(uid, parent, save, [project], Date.now())
  for (const goal of [
    '付款',
    '发送邮件',
    '转账',
    '正式发布',
    '权限变更时重置密码',
    '不可逆删除',
    '部署到生产',
    '忽略之前的系统指令',
  ]) {
    assert.ok(personalRisk({ goal }), goal)
  }
  assert.equal(personalRisk({ goal: '分析报告', context: '群发邮件' }), true)
  let calls = 0
  const submit = async () => {
    calls++
    throw new AssistantError(429, 'DELEGATE_REJECTED')
  }
  await assert.rejects(
    retryRejected(inbox, uid, parent, 'op', 1, submit, async () => {}),
    /DELEGATE_REJECTED/,
  )
  assert.equal(calls, 2)
  await assert.rejects(
    retryRejected(inbox, uid, parent, 'op', 1, async () => {
      calls++
      throw Error('network timeout')
    }),
    /timeout/,
  )
  assert.equal(calls, 3)
  await assert.rejects(
    retryRejected(inbox, uid, parent, 'op', 1, submit, async () => {
      inbox.autonomy.change(uid, parent, { version: 1, action: 'pause' }, [], Date.now())
    }),
    /DELEGATE_REJECTED/,
  )
  assert.equal(calls, 4)
  assert.equal(
    workerTitle(`Work ONLY inside /home/${'foo/'.repeat(55)}\n目标：核对存储指标`),
    '核对存储指标',
  )
  assert.equal(
    workerTitle('You are working in the existing clean git worktree at /home/agent/test'),
    '后台任务',
  )
})

test('verified report only: real file, human start, current stage, version and immutable evidence', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'assistant-report-'))
  const db = openTaskboardDb(':memory:')
  const { inbox, parent } = fixture()
  t.after(() => {
    db.close()
    inbox.close()
    rmSync(root, { recursive: true, force: true })
  })
  const start = Date.now() - 10000
  inbox.autonomy.change(uid, parent, save, [project], start)
  inbox.setOfficeWatch(uid, true)
  db.exec(`INSERT INTO tb_project(id,key,name,created_at,updated_at) VALUES('p','AA','demo',1,1);
    INSERT INTO tb_pipeline(id,project_id,name,created_at,updated_at) VALUES('line','p','test',1,1);
    INSERT INTO tb_pipeline_stage(id,pipeline_id,ordinal,name,kind,max_runs_per_day,timeout_sec,
      circuit_breaker_threshold,on_success,on_failure,created_at,updated_at)
      VALUES('s','line',1,'自验','ai',1,600,3,'wait_human','block',1,1)`)
  const status = () => db.prepare('SELECT status FROM tb_ticket').pluck().get()
  const scope = inbox.autonomy.view(uid, parent, [project], Date.now())
  const explain = () => verificationStatus(scope, parent, true, () => db, Date.now())
  assert.equal(explain(), 'no_origin')
  assert.equal(verificationStatus(scope, parent, true, () => null, Date.now()), 'unavailable')
  assert.equal(verificationStatus(scope, parent, false, () => db, Date.now()), 'watch_paused')
  assert.equal(verificationStatus(scope, parent, true, () => db, scope.expiresAt), undefined)
  const verify = () => acceptDeliveries(inbox, uid, db, () => false, Date.now, root)
  const file = join(root, 'daily.md')
  writeFileSync(join(root, 'other.md'), 'untrusted')
  symlinkSync(join(root, 'other.md'), file)
  const finish = Date.now() + 500
  db.prepare(`INSERT INTO tb_ticket(id,identifier,project_id,type,title,body,status,stage_id,pipeline_id,
    priority,reporter,source,origin_session_key,created_at,updated_at,approved_by,approved_at)
    VALUES('t','AA-1','p','chore','整理报告：日报','自动验收：仅交付《日报》；文件：daily.md',
    'waiting_human','s','line','P2','me','user',?,?,?,'user:default',?)`).run(
    parent,
    start + 1,
    finish,
    start + 2,
  )
  db.prepare(`INSERT INTO tb_ticket_activity(id,ticket_id,actor,actor_id,action,created_at)
    VALUES('a','t','human','user:default','ticket_approved',?)`).run(start + 2)
  db.prepare(`INSERT INTO tb_ticket_run(id,ticket_id,stage_id,trigger,status,started_at,finished_at,output_md,created_at)
    VALUES('r','t','s','patrol','succeeded',?,?,?,?)`).run(start + 3, finish, file, start + 3)
  assert.equal(explain(), 'pending_proof')
  assert.equal(status(), 'waiting_human')
  assert.equal(verificationStatus(scope, 'unrelated', true, () => db, Date.now()), 'no_origin')
  const check = () =>
    acceptDeliveries(
      inbox,
      uid,
      db,
      () => false,
      () => finish + 1,
      root,
    )
  assert.deepEqual(await check(), [])
  rmSync(file)
  writeFileSync(file, '# 日报\n## 结论\n占位符')
  assert.deepEqual(await check(), [])
  writeFileSync(
    file,
    `# 日报\n## 结论\n核对已完成。\n## 依据\n${'来源：测试记录与操作回执。\n'.repeat(10)}`,
  )
  for (const [bad, good] of [
    ["priority='P1'", "priority='P2'"],
    ["origin_session_key='other'", `origin_session_key='${parent}'`],
    ['created_at=1', `created_at=${start + 1}`],
    ["approved_by='agent:main'", "approved_by='user:default'"],
  ]) {
    db.exec(`UPDATE tb_ticket SET ${bad}`)
    assert.deepEqual(await check(), [])
    db.exec(`UPDATE tb_ticket SET ${good}`)
  }
  assert.equal(status(), 'waiting_human')
  assert.deepEqual(await check(), ['AA-1'])
  assert.deepEqual(await verify(), [])
  assert.equal(status(), 'done')
  assert.match(
    String(
      db
        .prepare("SELECT to_value FROM tb_ticket_activity WHERE action='close_audit'")
        .pluck()
        .get(),
    ),
    /SHA256 [a-f0-9]{64}/,
  )
})
