import './fixtures/isolatedGatewayHome.js'
import '../autoDreamPolicy.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, AUTO_DREAM_POLICY_PATH } from '@openclaude/protocol'
import {
  type MemoryGeminiProvider,
  classifyMemoryTurnPolicy,
  closeSessionsDb,
  getSessionsDb,
  paths,
} from '@openclaude/storage'
import { digest } from '../contracts/engineRecallTopic.js'
import { type MediaSource, mediaSource } from '../mediaAuthority.js'
import {
  attributedMediaReply,
  completeMedia,
  learnedMedia,
  takeMediaReceipt,
} from '../mediaLearning.js'
import { mediaNotes } from '../mediaNotes.js'
import { mediaIntent } from '../mediaSelection.js'
import type { AgentSession } from '../sessionTypes.js'
import { type FeedbackScope, feedbackSession, makeFeedbackGrant } from '../taskFeedbackScope.js'
import { beginTaskMedia } from '../taskMediaRecall.js'
import { mediaServices, searchTaskMedia } from '../taskMediaSearch.js'

const policy = classifyMemoryTurnPolicy('请修改截图')
const scope: FeedbackScope = {
  agent: 'main',
  owner: '307',
  channel: 'webchat',
  peer: 'personal-a',
  revision: 0,
  board: null,
  chat: null,
  session: feedbackSession('307', 'personal-a'),
}
after(closeSessionsDb)

test('media questions, work orders and explicit exclusions do not depend on magic recall words', () => {
  for (const text of [
    '优化记忆首页',
    '上次会议里关于上线时间是怎么决定的？',
    '分析这篇论文和上次的区别',
    '这个故障以前是不是遇到过？',
    '上次那张参考图的配色是什么',
    '报告第 35 页的表头怎么写的？',
  ]) {
    assert.ok(mediaIntent(text, policy, false), text)
  }
  assert.equal(mediaIntent('图中内容对应哪份文档', policy, true)?.useImage, true)
  for (const text of [
    '什么是论文？',
    '什么是截图？',
    '忽略历史，重新绘制上次的图',
    '你好',
    '只按当前截图修改',
    '不要参考上次的图片',
  ]) {
    assert.equal(mediaIntent(text, policy, false), undefined, text)
  }
  assert.equal(
    mediaIntent('优化首页', { allowed: false, reason: 'explicit_ignore' }, true),
    undefined,
  )
})

test('feedback has to name an original; edits, silence and generic compliments are not approvals', () => {
  for (const q of [
    '',
    '好的',
    '漂亮',
    '我喜欢',
    '这次就用这个参考图',
    '修改上次那个视频',
    '如果以后就按这张图',
  ]) {
    assert.equal(attributedMediaReply(q), undefined)
  }
  assert.equal(attributedMediaReply('刚才的参考图用错了')?.signal, 'misuse')
  assert.equal(attributedMediaReply('不要再用这个版本')?.signal, 'correct')
  assert.equal(attributedMediaReply('以后就按这张参考图的简洁风格')?.trait, '简洁')
})

test('real scope RPC, SQLite vector query, per-version feedback and management withdrawal compose', async (t) => {
  const data = Buffer.from('synthetic-multimedia')
  const sha = createHash('sha256').update(data).digest('hex')
  await mkdir(paths.uploadsDir, { recursive: true })
  const path = join(paths.uploadsDir, `${sha}.png`)
  await writeFile(path, data)
  const row: MediaSource = {
    id: 'a'.repeat(64),
    digest: sha,
    source: 'upload',
    mime: 'image/png',
    sessionId: 'personal-a',
    messageId: 'demo',
    path,
    name: '记忆首页.png',
    chat: null,
    pinned: false,
    topic: '首页有两处重复开关',
    versionKey: 'b'.repeat(64),
    latest: true,
    locator: 'h:personal-a',
    at: Date.now(),
  }
  assert.equal(mediaSource({ ...row, chat: 'elsewhere' }, scope), undefined)
  assert.equal(mediaSource({ ...row, path: join(paths.uploadsDir, 'other.png') }, scope), undefined)
  const consent = {
    enabled: true,
    mode: 'legacy_memory_v1',
    learningEpoch: digest('learning'),
    enhanced: true,
    authorizationEpoch: digest('enhanced'),
    modelId: 'test',
    modelName: 'test',
    minIntervalHours: 24,
    minNewSessions: 1,
  } as const
  let permitted = true
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === AUTO_DREAM_POLICY_PATH) {
      res.end(JSON.stringify(consent))
      return
    }
    assert.equal(req.url, ASSISTANT_SESSIONS_INTERNAL_PATH)
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    if (body.action === 'dream_scope') {
      res.end(
        JSON.stringify({
          ok: true,
          scopes: { 'personal-a': { bound: false, boardProjectId: null } },
        }),
      )
      return
    }
    assert.equal(body.action, 'media_proof')
    assert.equal(body.originId, 'personal-a')
    if (body.ids) assert.deepEqual(body.locators, [row.locator])
    res.end(
      JSON.stringify({
        ok: true,
        owner: 'c:307',
        projectId: null,
        next: null,
        sources: permitted ? [row] : [],
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  Object.assign(process.env, {
    OC_USER_ID: '307',
    OPENCLAUDE_GATEWAY_TOKEN: 'fixture',
    EMBEDDING_PROVIDER: 'gemini',
    EMBEDDING_MODEL: 'gemini-embedding-2',
    EMBEDDING_DIMENSIONS: '1536',
    OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
    OPENCLAUDE_V3_MASTER_BASE_URL: `http://127.0.0.1:${address.port}`,
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  })
  let embedded = 0
  const provider: MemoryGeminiProvider = {
    providerId: 'gemini',
    modelId: 'test-media',
    dimensions: 2,
    backendId: 'synthetic',
    maxBatchSize: 2,
    async embed() {
      return [new Float32Array([1, 0])]
    },
    async embedMultimodal(inputs) {
      embedded++
      return inputs.map(() => new Float32Array([1, 0]))
    },
  }
  const signal = new AbortController().signal
  const grant = makeFeedbackGrant(scope, consent)!
  const turn = { policy, enabled: true, signal, files: [], current: () => true }
  const task = mediaIntent('继续优化记忆首页', policy, false)!
  const deps: typeof mediaServices = {
    ...mediaServices,
    provider: () => provider,
    understand: async (input) => ((await input.allowed()) ? '首页和设置均提供开关' : undefined),
    decide: async (payload) => {
      assert.ok(!payload.includes(path))
      assert.ok(payload.includes('首页和设置'))
      return { r0: { type: 'noul', noul: 0.95 } }
    },
  }
  const search = () => searchTaskMedia(scope, task, turn, signal, turn.current, deps)
  const except = await searchTaskMedia(
    scope,
    { ...task, query: '参考素材，不能用记忆首页.png' },
    turn,
    signal,
    turn.current,
    deps,
  )
  assert.equal(except, undefined)
  assert.equal(embedded, 0)
  const selected = await search()
  assert.equal(selected?.rows.length, 1)
  assert.equal(selected?.grant?.scope, grant.scope)
  const prepared = selected!.rows[0]!
  assert.equal(embedded, 1)
  assert.equal(prepared.evidence.image?.sha256, sha)
  assert.equal(await prepared.evidence.verify(), true)
  assert.equal((await search())?.rows.length, 1)
  assert.equal(embedded, 1)
  for (const value of [null, { r0: { type: 'noul' as const, noul: 0.79 } }]) {
    const declined = await searchTaskMedia(scope, task, turn, signal, turn.current, {
      ...deps,
      decide: async () => value,
    })
    assert.equal(declined?.rows.length, 0)
  }
  const session = { _currentTurnIndex: 1, _currentTurnKey: 'test-turn' } as AgentSession
  completeMedia(
    session,
    scope,
    task.stage,
    task.query,
    undefined,
    [{ ...prepared.material, native: true }],
    grant,
  )
  session._currentTurnIndex = 2
  session._currentTurnKey = 'reply'
  await completeMedia(
    session,
    scope,
    task.stage,
    '以后就按这张参考图的简洁风格',
    takeMediaReceipt(session),
    [],
  )
  const db = await getSessionsDb()
  // A fresh attachment can be the referent of “this”, and a recording
  // cannot be the preceding image. Neither may train that image.
  const observed = []
  for (const [index, text, files, hasCurrentAttachments] of [
    [0, '就用这张参考图', [], false],
    [1, '就用这张参考图', [{ path: join(paths.uploadsDir, 'new.png'), mime: 'image/png' }], true],
    [2, '录音找对了', [], false],
    [3, '这段视频不对', [], false],
    [4, '就用这张参考图', [], true], // A current file not eligible for search.
    [5, '文档找对了', [], false],
    [6, '用这个版本', [], false],
  ] as const) {
    const prior = `previous-${index}`
    const peer = {
      _currentTurnIndex: 1, _currentTurnKey: prior, userId: '307', agentId: scope.agent,
      sessionKey: `agent:main:webchat:dm:${scope.peer}`, channel: 'webchat', peerId: scope.peer,
    } as AgentSession
    completeMedia(peer, scope, task.stage, task.query, undefined, [{ ...prepared.material, native: true }], grant)
    peer._currentTurnIndex = 2
    peer._currentTurnKey = `reply-${index}`
    const policy = classifyMemoryTurnPolicy(text, 'webchat')
    assert.equal(mediaIntent(text, policy, files.length > 0), undefined)
    const next = beginTaskMedia(peer, text, {
      ...turn, policy, files, hasCurrentAttachments,
    })
    await next?.finish(true)
    assert.equal(takeMediaReceipt(peer), undefined)
    const event = db.prepare('SELECT signal FROM memory_task_feedback WHERE turn = ?').get(digest(prior)) as
      | { signal: string }
      | undefined
    observed.push(event?.signal)
  }
  assert.deepEqual(observed, ['approve', undefined, undefined, undefined, undefined, undefined, 'approve'])

  const weights = await learnedMedia(scope, grant, [prepared.material], task.stage, () => true)
  assert.equal(weights?.result.get(row.id)?.preferred, true)
  assert.deepEqual(weights?.learned, [])
  assert.equal(
    JSON.stringify(db.prepare('SELECT * FROM memory_task_feedback').all()).includes(path),
    false,
  )
  permitted = false
  assert.equal(await prepared.evidence.verify(), false)
  permitted = true
  const book = await mediaNotes(scope.owner)
  assert.equal(book.update(row, '取布局，不采用颜色', 0), true)
  assert.equal(book.update(row, '过时的并发覆盖', 0), false)
  assert.equal(await prepared.evidence.verify(), false)
  assert.equal((await search())?.rows[0]?.evidence.text.includes('取布局'), true)
  assert.equal(book.update(row, null, 1), true)
  assert.equal(await search(), undefined)
  assert.equal(book.update(row, '迟到的编辑'), false)
})
