import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createChatTasks } from '../bootstrap/chatTasks.js'
import type { getPool } from '../db/index.js'
import { cardFiles, pairedStopFrame } from '../ws/bridge/pairedAnswer.js'
import { collectAnswer, type PairedTurn } from '../ws/bridge/pairedTurn.js'

const ctx = { env: { OPENCLAUDE_PUBLIC_ORIGIN: 'https://chat.example.org/x?scope=wrong' } }
const target = {
  uid: '7',
  peer: `im${'a'.repeat(28)}`,
  message: `im-${'b'.repeat(32)}`,
  group: false,
}
const url = `https://chat.example.org/s/${target.peer}`
const verify = async () => 'owner' as const
const finished = {
  status: 'terminal',
  outcome: 'completed',
  tape: 't',
  sha: 'sha',
  anchor: 'a',
  ordinal: 3,
}
const file = '/home/agent/.openclaude/generated/报告.pdf'
const card = (paths: string[]) =>
  [
    '```ui',
    JSON.stringify({ type: 'deliverables', items: paths.map((path) => ({ path })) }),
    '```',
  ].join('\n')

test('task state is dispatch-specific; pending permission is not completion or failure', async () => {
  for (const [row, state] of [
    [undefined, 'unknown'],
    [{ status: 'unexpected' }, 'unknown'],
    [{ status: 'admitted' }, 'running'],
    [{ status: 'accepted' }, 'running'],
    [{ status: 'accepted', approval: true }, 'approval'],
    [{ status: 'terminal', outcome: 'interrupted' }, 'stopped'],
    [{ status: 'terminal', outcome: 'not_accepted', failure: 'USER_CANCELLED' }, 'stopped'],
    [{ status: 'terminal', outcome: 'crashed', body: 'never forward' }, 'failed'],
    [{ status: 'terminal', outcome: 'completed', approval: true }, 'completed'],
  ] as const) {
    const tasks = createChatTasks(ctx, { verify, load: async () => row })
    assert.deepEqual(await tasks.read(target), { state, url })
  }
})

test('only completed turns get an exact file cutoff, never the time of the lookup', async () => {
  const completedAt = 1789000000000
  const ended = new Date(completedAt)
  for (const [row, expected] of [
    [{ ...finished, ended }, completedAt],
    [{ ...finished, ended: null }, undefined],
    [{ ...finished, ended: new Date(Number.NaN) }, undefined],
    [{ status: 'accepted', ended }, undefined],
    [{ ...finished, ended, outcome: 'crashed' }, undefined],
  ] as const) {
    const tasks = createChatTasks(ctx, { verify, load: async () => row })
    assert.equal((await tasks.read(target)).completedAt, expected)
  }
})

test('invalid and non-owned targets never resolve a dispatch or accept Stop', async () => {
  let reads = 0
  const tasks = createChatTasks(ctx, {
    verify: async (id, user) => (id === target.peer && user === 'c:7' ? 'owner' : 'forbidden'),
    load: async () => {
      reads++
      return { status: 'accepted' }
    },
  })
  for (const candidate of [
    { ...target, uid: '8' },
    { ...target, peer: `im${'0'.repeat(28)}` },
    { ...target, peer: 'web-assistant-7', group: true },
    { ...target, peer: 'im-unsafe' },
    { ...target, uid: 'c:7' },
    { ...target, message: 'web-123' },
  ]) {
    assert.deepEqual(await tasks.read(candidate), { state: 'unknown' })
    assert.equal(await tasks.stop({ ...candidate, current: async () => true }), false)
  }
  assert.equal(reads, 0)
})

test('backend ownership and soft deletion fence both task reads and Stop, including races', async () => {
  for (const revoked of ['not_found', 'forbidden'] as const) {
    let owner = false
    let reads = 0
    const tasks = createChatTasks(ctx, {
      verify: async (id, user) => {
        assert.deepEqual([id, user], [target.peer, 'c:7'])
        return owner ? 'owner' : revoked
      },
      load: async () => {
        owner = false
        reads++
        return reads === 1 ? { ...finished, body: file } : { status: 'accepted' }
      },
      admit: async () => assert.fail('revoked session must not receive controls'),
      pool: () => assert.fail('revoked session must not reach the writer'),
    })
    const stop = () => tasks.stop({ ...target, current: async () => true })
    assert.deepEqual(await tasks.read(target), { state: 'unknown' })
    assert.equal(await stop(), false)
    assert.equal(reads, 0)
    owner = true
    assert.deepEqual(await tasks.read(target), { state: 'unknown' })
    owner = true
    assert.equal(await stop(), false)
    assert.equal(reads, 2)
  }
})

test('a session deleted while loading the final tape cannot disclose even a result link', async () => {
  let deleted = false
  const tasks = createChatTasks(ctx, {
    verify: async () => (deleted ? 'not_found' : 'owner'),
    load: async () => finished,
    payload: async () => {
      deleted = true
      const payload = Buffer.from(JSON.stringify({ id: 'a', role: 'assistant', text: file }))
      return {
        payload,
        totalBytes: payload.length,
        offset: 0,
        msgId: 'a',
        role: 'assistant',
        contentSha256: 'content',
        tapeSha256: 'sha',
      }
    },
  })
  assert.deepEqual(await tasks.read(target), { state: 'unknown' })
  assert.equal(deleted, true)
})

test('only explicit direct messages receive trusted, non-identifying session links', async () => {
  const deps = { verify, load: async () => ({ status: 'accepted' }) }
  const tasks = createChatTasks(ctx, deps)
  const assistant = { ...target, peer: 'web-assistant-7' }
  assert.deepEqual(await tasks.read(assistant), {
    state: 'running',
    url: 'https://chat.example.org/s/web-assistant-primary',
  })
  assert.deepEqual(await tasks.read({ ...assistant, group: true }), { state: 'unknown' })
  assert.deepEqual(await tasks.read({ ...target, group: true }), { state: 'running' })
  assert.deepEqual(await tasks.read({ ...target, group: undefined }), { state: 'running' })
  const local = createChatTasks({ env: { COMMERCIAL_BASE_URL: 'http://localhost:1234' } }, deps)
  assert.deepEqual(await local.read(target), { state: 'running' })
})

test('query only one matching root attempt and reject ambiguous results', async () => {
  const rows = [{ status: 'accepted' }]
  const pool = () =>
    ({
      query: async (sql: string, values: unknown[]) => {
        assert.deepEqual(values, ['7', target.peer, target.message, 'c:7'])
        for (const clause of [
          'd.user_id=$1::bigint AND d.session_id=$2 AND d.client_message_id=$3',
          't.session_id=d.session_id AND t.user_id=$4',
          'r.session_id=t.session_id AND r.user_id=t.user_id',
          't.agent_id=d.agent_id',
          't.dispatch_id=d.dispatch_id',
          't.attempt_no=d.attempt_no',
          't.continuation_of_turn_key IS NULL',
          't.parent_turn_key IS NULL',
          'p.client_message_id=d.client_message_id',
        ])
          assert.ok(sql.includes(clause), clause)
        return { rows }
      },
    }) as unknown as ReturnType<typeof getPool>
  const tasks = createChatTasks(ctx, { verify, pool })
  assert.deepEqual(await tasks.read(target), { state: 'running', url })
  rows.push({ status: 'terminal' })
  assert.deepEqual(await tasks.read(target), { state: 'unknown', url })
})

test('recall uses only final text, keeps clean DM paths, redacts secrets/groups, strips prediction/UI, deduplicates deliverables', async () => {
  const second = '/home/agent/.openclaude/generated/图.png'
  const body = [
    `整理完毕：${file}`,
    '/home/agent/.openclaude/workspace/private.txt',
    '/home/agent/.openclaude/.secrets/token.env',
    card([file, second, 'https://unrelated.test/blob']),
    '```ui',
    '{"type":"next","text":"hidden"}',
    '```',
  ].join('\n')
  const tasks = createChatTasks(ctx, { verify, load: async () => ({ ...finished, body }) })
  assert.deepEqual(await tasks.read(target), {
    state: 'completed',
    url,
    text: '整理完毕：报告.pdf\nworkspace/private.txt\n（请在从简查看）',
    files: [file, second],
  })
  assert.deepEqual(await tasks.read({ ...target, group: true }), {
    state: 'completed',
    text: '整理完毕：报告.pdf\n（请在从简查看）\n（请在从简查看）',
    files: [file, second],
  })
  const failed = createChatTasks(ctx, {
    verify,
    load: async () => ({ ...finished, body: `[error] not for IM\n${card([file])}` }),
  })
  assert.deepEqual(await failed.read(target), { state: 'failed', url })
  const failedMapped = createChatTasks(ctx, {
    verify,
    load: async () => ({ status: 'terminal', outcome: 'failed', failure: 'INSUFFICIENT_BALANCE' }),
  })
  assert.deepEqual(await failedMapped.read(target), {
    state: 'failed',
    url,
    reason: '账户余额不足，请充值后重试。',
  })
  const paths = Array.from({ length: 24 }, (_, i) => `${file}${i}.txt`)
  assert.deepEqual(cardFiles(card([paths[0]!, ...paths])), paths.slice(0, 21))
  assert.deepEqual(
    cardFiles(
      card([
        '/home/agent/.openclaude/generated/reports/2026/summary.pdf',
        '/home/agent/.openclaude/generated/../secret.txt',
        '/home/agent/.openclaude/generated/sub/.hidden.txt',
        '/home/agent/.openclaude/generated/sub//bad.txt',
      ]),
    ),
    ['/home/agent/.openclaude/generated/reports/2026/summary.pdf'],
  )
})

test('readWebNotice returns owner-verified web session title, cleaned body and deliverables, with headPreview fallback', async () => {
  let owner = true
  let title: string | undefined = '  宿主机排查  '
  let row: {
    status: string
    outcome?: string
    body?: string
    headPreview?: string
    tape?: string
    sha?: string
    anchor?: string
    ordinal?: number
  } = {
    ...finished,
    body: `结论已完成，报告见 ${file}\n\`\`\`ui\n{"type":"next","text":"hidden"}\n\`\`\``,
  }
  const tasks = createChatTasks(ctx, {
    verify: async () => (owner ? 'owner' : 'forbidden'),
    load: async () => row,
    sessionTitle: async (peer, userId) => {
      assert.deepEqual([peer, userId], ['webmy7zefec73autu', 'c:7'])
      return title
    },
  })
  const webTarget = { uid: '7', peer: 'webmy7zefec73autu', message: 'm-my86hp80-e-8g0u', group: false }
  assert.deepEqual(await tasks.readWebNotice!(webTarget), {
    title: '宿主机排查',
    text: '结论已完成，报告见 报告.pdf',
    files: [file],
  })
  title = '新会话'
  row = { status: 'terminal', outcome: 'completed', headPreview: '阶段性完整摘要' }
  assert.deepEqual(await tasks.readWebNotice!(webTarget), {
    text: '阶段性完整摘要',
  })
  assert.equal(
    await tasks.readWebNotice!({ ...webTarget, peer: 'web-assistant-7' }),
    undefined,
  )
  owner = false
  assert.equal(await tasks.readWebNotice!(webTarget), undefined)
})

test('materialized tape fallback requires complete, scoped, visible assistant anchor', async () => {
  const record = { id: 'a', role: 'assistant', text: '最终结果', _clientMessageId: target.message }
  const chunk = (extra: Record<string, unknown> = {}) => {
    const payload = Buffer.from(JSON.stringify({ ...record, ...extra }))
    return {
      payload,
      totalBytes: payload.length,
      offset: 0,
      msgId: 'a',
      role: 'assistant',
      contentSha256: 'content',
      tapeSha256: 'sha',
    }
  }
  const load = async () => finished
  const tasks = createChatTasks(ctx, {
    verify,
    load,
    payload: async (...args) => {
      assert.deepEqual(args, [target.peer, 'c:7', 't', 3, 0, 1024 * 1024])
      return chunk()
    },
  })
  assert.deepEqual(await tasks.read(target), { state: 'completed', url, text: '最终结果' })
  for (const invalid of [
    null,
    { ...chunk(), offset: 1 },
    { ...chunk(), msgId: 'other' },
    { ...chunk(), role: 'user' },
    { ...chunk(), tapeSha256: 'different' },
    { ...chunk(), totalBytes: 123456 },
    chunk({ role: 'tool_result' }),
    chunk({ id: 'other' }),
    chunk({ _clientMessageId: 'other' }),
    chunk({ _errorCode: 'INTERNAL' }),
    chunk({ parentToolUseId: 'delegate' }),
    chunk({ text: undefined, toolUse: { input: 'do not forward' } }),
  ]) {
    const bad = createChatTasks(ctx, { verify, load, payload: async () => invalid })
    assert.deepEqual(await bad.read(target), { state: 'completed', url })
  }
})

test('Stop has one durable identity and rechecks revocation immediately before admission', async () => {
  const frame = pairedStopFrame(target.uid, target.peer, target.message)
  assert.deepEqual(frame, {
    type: 'inbound.control.stop',
    channel: 'webchat',
    controlId: `im-stop:7:${target.message}`,
    clientMessageId: target.message,
    peer: { id: target.peer, kind: 'dm' },
  })
  let calls = 0
  let status: 'pending' | 'terminal' | 'leased' | 'applied' = 'pending'
  let row = { status: 'accepted', approval: true }
  const tasks = createChatTasks(ctx, {
    verify,
    load: async () => row,
    pool: () => ({}) as ReturnType<typeof getPool>,
    admit: async (_pool, input) => {
      calls++
      assert.deepEqual(input, {
        controlId: frame!.controlId,
        userId: 7n,
        sessionId: target.peer,
        rootClientMessageId: target.message,
        kind: 'stop',
        payload: frame,
      })
      return { inserted: calls === 1, status }
    },
  })
  const stop = (current = async () => true) => tasks.stop({ ...target, current })
  assert.equal(await stop(), true)
  status = 'leased'
  assert.equal(await stop(), true)
  status = 'applied'
  assert.equal(await stop(), true)
  status = 'terminal'
  assert.equal(await stop(), false)
  let n = 0
  assert.equal(await stop(async () => n++ === 0), false)
  assert.equal(await stop(async () => false), false)
  row = { status: 'terminal', approval: false }
  assert.equal(await stop(), false)
  assert.equal(calls, 4)
})

test('only a matching pending request prompts once; never relay permission input', () => {
  const pending: string[] = []
  const replies: string[] = []
  const turn: PairedTurn = {
    uid: 7n,
    peer: target.peer,
    message: target.message,
    agent: 'main',
    model: 'test',
    text: 'ask',
    current: async () => true,
    signal: new AbortController().signal,
    onPending: (value) => pending.push(value),
  }
  const receive = collectAnswer(
    turn,
    () => {},
    (text) => replies.push(text),
  )
  const request = {
    type: 'outbound.permission_request',
    peer: { id: target.peer },
    clientMessageId: target.message,
    input: 'private',
  }
  receive(request)
  receive({ type: 'sys.relay_ready' })
  receive({ ...request, clientMessageId: 'other' })
  receive({ ...request, peer: { id: 'other' } })
  assert.deepEqual(pending, [])
  receive(request)
  receive(request)
  receive({
    ...request,
    type: 'outbound.message',
    isFinal: true,
    blocks: [{ kind: 'text', text: 'late' }],
  })
  assert.deepEqual(pending, ['approval'])
  assert.deepEqual(replies, ['这一步需要你在从简网页中确认。'])
})
