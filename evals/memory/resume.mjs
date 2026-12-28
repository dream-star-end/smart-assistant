// Synthetic project, real SQLite, loopback membership endpoint and on-disk file
// verification. Measures what the task runner receives, not model task quality.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'oc-resume-'))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
const gateway = process.argv.includes('--compiled') ? '../../packages/gateway/dist/' : '../../packages/gateway/src/'
const board = '11111111-1111-4111-8111-111111111111'
const chat = '22222222-2222-4222-8222-222222222222'
const proof = { boardProjectId: board, chatProjectId: chat, userId: 'c:3', assetsRevision: 1, pinnedAssets: [] }
const requests = []
let db
const server = createServer()
try {
  const { PROJECT_CONTEXT_PATH } = await import('@openclaude/protocol')
  const { paths } = await import('@openclaude/storage')
  assert.equal(paths.home, home)
  const { openTaskboardDb } = await import(`${gateway}taskboard/db/index.js`)
  const { projectContinuationReader } = await import(`${gateway}assistant/projectContinuation.js`)
  const { attachBrief, readAssistantTail, withAssistantTail } = await import(`${gateway}assistant/contextPort.js`)
  db = openTaskboardDb(':memory:')
  const now = Date.now()
  const key = peer => `agent:main:webchat:dm:${peer}`
  const session = {
    userId: 'c:3', agentId: 'main', peerId: 'here', sessionKey: key('here'), projectId: board,
    turnChatProjectId: chat, channel: 'webchat', _externalTurnAbort: new AbortController(),
  }
  db.prepare("INSERT INTO tb_project(id,key,name,created_at,updated_at) VALUES(?,'LAB','示例',1,1)").run(board)
  const insert = db.prepare(
    'INSERT INTO tb_ticket(id,identifier,project_id,title,body,status,priority,type,reporter,source,created_at,updated_at,origin_session_key)' +
    " VALUES(?,?,?,?,'hidden-content',?,'P1','task','agent:main','chat',?,?,?)")
  for (const [id, title, status] of [
    [1, '购物车导出与校验', 'ready'], [2, '接入埋点', 'done'], [3, '报表预览移动版', 'running'],
    [4, '报表预览桌面版', 'ready'], [5, '清单导入', 'blocked'], [10, '修订月报', 'ready'],
  ]) insert.run(String(id), `LAB-${id}`, board, title, status, now - 30, now - 30 + id, key('source'))
  await mkdir(paths.generatedDir, { recursive: true })
  for (const [id, name, mime] of [
    ['a.png', '收银台-旧版.png', 'image/png'], ['b.png', '对账页.png', 'image/png'],
    ['c.mp3', '销售培训.mp3', 'audio/mpeg'], ['d.pdf', '项目立项书-v12.pdf', 'application/pdf'],
    ['e.pdf', '项目立项书-v1.pdf', 'application/pdf'], ['f.mp4', '路演录像.mp4', 'video/mp4'],
  ]) {
    const bytes = Buffer.from(`hidden-content-${id}`)
    await writeFile(join(paths.generatedDir, id), bytes)
    proof.pinnedAssets.push({
      id, projectId: chat, source: 'output', name, url: null, pinned: true, mime, sizeBytes: bytes.length,
      containerPath: `/home/agent/.openclaude/generated/${id}`, digest: createHash('sha256').update(bytes).digest('hex'),
      sessionId: 'source', excerpt: 'hidden-content', createdAt: now, updatedAt: now,
    })
  }
  server.on('request', (req, res) => {
    requests.push(req.url)
    assert.equal(req.method, 'GET')
    assert.ok(['here', 'source'].some(peer => req.url === `${PROJECT_CONTEXT_PATH}?sessionId=${peer}`))
    res.end(JSON.stringify(proof))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${server.address().port}`
  process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'synthetic-only'
  const host = {}
  attachBrief(host, async () => { throw Error('unexpected office fallback') },
    projectContinuationReader({ uid: '3', board: () => db }))
  const cases = [
    ['继续上次没做完的购物车导出任务', 'LAB-1'],
    ['继续上次没做完的 LAB-1 工单', 'LAB-1'],
    ['接着处理 lab-3', 'LAB-3'],
    ['继续上次没做完的工作', 'LAB-10'],
    ['把上次那张收银台截图改成双栏布局', 'a.png'],
    ['继续调整之前那张对账页图片', 'b.png'],
    ['继续分析那份项目立项书-v1 PDF', 'e.pdf'],
    ['接着整理上次那段销售培训录音', 'c.mp3'],
    ['继续剪上次那段路演录像视频', 'f.mp4'],
    ['继续上次没做完的报表预览任务', null],
    ['继续上次没做完的 LAB-2 任务', null],
    ['继续上次没做完的清单导入任务', null],
    ['继续上次没做完的客服排班任务', null],
    ['接着处理 LAB-3', null, 'off'],
    ['继续分析那份项目立项书 PDF', null],
    ['继续改上次那张图', null],
    ['继续改上次那张对账页截图', null, 'attached'],
    ['继续整理那段销售培训录音', null, 'off'],
    ['继续调整之前那张收银台截图', null, 'moved'],
    ['接着做上次的购物车导出任务', null, 'moved'],
    ['接着分析那份项目立项书-v1 PDF', null, 'changed'],
  ]
  const counts = { positive: 0, correct: 0, wrong: 0, negative: 0, unwanted: 0 }
  for (const [index, [query, goal, mode]] of cases.entries()) {
    proof.chatProjectId = mode === 'moved' ? 'other' : chat
    if (mode === 'changed') await writeFile(join(paths.generatedDir, 'e.pdf'), 'replacement')
    const before = requests.length
    const started = performance.now()
    const tail = await readAssistantTail(host, session, query, mode !== 'off')
    const ms = Math.round(performance.now() - started)
    if (mode === 'off') assert.equal(requests.length, before)
    const input = mode === 'attached' ? [{ type: 'image' }] : ''
    const payload = withAssistantTail(input, tail)
    const hint = typeof payload === 'string' ? payload : payload[0]?.text || ''
    assert.doesNotMatch(hint, /hidden-content|agent:main:/)
    const actual = hint.match(/LAB-\d+\b/)?.[0] ?? hint.match(/\/([a-f]\.\w+)。/)?.[1] ?? (hint ? 'unknown' : null)
    if (goal) {
      counts.positive++
      if (goal === actual) counts.correct++
      else if (actual) counts.wrong++
    } else {
      counts.negative++
      if (actual) counts.unwanted++
    }
    if (goal !== actual || process.argv.includes('--timings'))
      console.log(JSON.stringify({ index, goal, actual, ms, requests: requests.length - before }))
  }
  console.log(JSON.stringify(counts))
  if (!process.argv.includes('--baseline')) assert.ok(counts.correct === counts.positive && !counts.unwanted && !counts.wrong)
} finally {
  server.close()
  db?.close()
  await rm(home, { recursive: true, force: true })
}
