import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Pool } from 'pg'
import { readSwitchContext } from '../billing/modelSwitchCostContext.js'
const tape = (id: string, model: string, status = 'completed', output = 7) => ({
  tape_id: id,
  tape_sha256: id,
  agent_id: 'main',
  status,
  usage: {
    model,
    inputTokens: status === 'completed' ? 200453 : 0,
    outputTokens: status === 'completed' ? output : 0,
  },
  finalized_at: 'now',
  created_at: id,
})
function db(
  tapes: ReturnType<typeof tape>[],
  payload: Buffer | null = Buffer.from(
    JSON.stringify({
      role: 'assistant',
      _callUsage: { callId: 'exact', usage: { inputTokens: 200453, outputTokens: 7 } },
    }),
  ),
) {
  return {
    query: async (sql: string) => {
      if (sql.includes('FROM client_sessions cs'))
        return {
          rows: [
            {
              history_revision: '7',
              timeline_generation: '2',
              has_content: true,
              deleted_at: null,
              archived: false,
            },
          ],
        }
      if (sql.includes('model-switch-failed-start')) return { rows: [] }
      if (sql.includes('model-switch-history-shape'))
        return { rows: [{ peak_tokens: '200460', has_unknown: false, has_shrunk: false }] }
      if (sql.includes('FROM client_session_turn_tapes')) return { rows: tapes }
      if (sql.includes('EXISTS(SELECT 1 FROM usage_records')) {
        assert.ok(sql.includes('u.model<>'))
        return { rows: [] }
      }
      if (sql.includes("status<>'terminal'")) return { rows: [] }
      if (sql.includes('WITH tail')) return { rows: [{ ordinal: 2, payload }] }
      throw Error('unexpected query')
    },
  } as unknown as Pool
}
test('sticky cost preview needs the saved model, executing model and agent to agree', async () => {
  const astra = 'gpt-6.3-astra-400k'
  const neon = 'antigravity-gemini-4-neon'
  const options = { targetModel: astra, targetAgent: 'main', previewStickyModel: neon }
  const base = db([tape('2', neon)], null)
  let savedModel = astra
  const pool = {
    query: (sql: string, params: unknown[]) => sql.includes('model-switch-session-meta')
      ? { rows: [{ model_id: savedModel, history_revision: '7', has_content: true }] }
      : base.query(sql, params),
  } as unknown as Pool
  const read = (override: Partial<typeof options> = {}) =>
    readSwitchContext(pool, '765', 'own', 'm-sticky', { ...options, ...override })
  assert.equal((await read()).source, 'unchanged')
  assert.equal((await read({ previewStickyModel: undefined })).source, 'unknown')
  assert.equal((await read({ previewStickyModel: 'antigravity-gemini-4-carbon' })).source, 'unknown')
  assert.equal((await read({ targetAgent: 'other' })).source, 'unknown')
  savedModel = neon
  assert.equal((await read()).source, 'unknown')
})

test('only exact last-call counters give a numeric context; optional exact cache fields mean zero', async () => {
  const ctx = await readSwitchContext(db([tape('2', 'cheap')]), '765', 'own', 'm-test-1', {
    targetModel: 'expensive',
  })
  assert.equal(ctx.tokens, 200453)
  assert.equal(ctx.source, 'last-call')
})
test('oversized or partial last-call payload becomes B, never a zero estimate', async () => {
  for (const payload of [
    null,
    Buffer.from('{'),
    Buffer.from(JSON.stringify({ _callUsage: { callId: 'x', usage: { outputTokens: 7 } } })),
  ]) {
    const ctx = await readSwitchContext(
      db([tape('2', 'cheap')], payload),
      '765',
      'own',
      'm-test-1',
      { targetModel: 'expensive' },
    )
    assert.equal(ctx.tokens, null)
    assert.equal(ctx.source, 'unknown')
  }
})
test('failed zero-usage target is not treated as an executed same-model switch', async () => {
  const ctx = await readSwitchContext(
    db([tape('3', 'expensive', 'crashed'), tape('2', 'cheap')]),
    '765',
    'own',
    'm-test-1',
    { targetModel: 'expensive' },
  )
  assert.equal(ctx.sourceModel, 'cheap')
  assert.equal(ctx.source, 'unknown')
  assert.equal(ctx.tokens, null)
})
test('image feature does not become the chat source or an output prediction sample', async () => {
  const ctx = await readSwitchContext(
    db([tape('3', 'gpt-image-2', 'completed', 0), tape('2', 'cheap')]),
    '765',
    'own',
    'm-test-1',
    { targetModel: 'expensive' },
  )
  assert.equal(ctx.sourceModel, 'cheap')
  assert.deepEqual(ctx.outputs, [7])
  assert.equal(ctx.source, 'unknown')
})

test('missing latest call snapshot cannot borrow an earlier small call', async () => {
  const old = db([tape('2', 'cheap')])
  const pool = {
    query: async (sql: string, params: unknown[]) =>
      sql.includes('WITH tail')
        ? {
            rows: [
              {
                ordinal: 3,
                payload: Buffer.from(
                  JSON.stringify({ role: 'assistant', text: 'latest response with no counters' }),
                ),
              },
              {
                ordinal: 2,
                payload: Buffer.from(
                  JSON.stringify({
                    role: 'assistant',
                    _callUsage: {
                      callId: 'old-call',
                      usage: { inputTokens: 1000, outputTokens: 7 },
                    },
                  }),
                ),
              },
            ],
          }
        : old.query(sql, params),
  } as unknown as Pool
  const context = await readSwitchContext(pool, '765', 'own', 'm-cost-test', {
    targetModel: 'gpt-6-astra',
  })
  assert.equal(context.source, 'unknown')
  assert.equal(context.tokens, null)
})

test('late child and delegate continuation invalidate old small parent counts without replacing its model', async () => {
  for (const kind of ['child', 'continuation']) {
    const old = db([tape('2', 'cheap')])
    const pool = {
      query: async (sql: string, params: unknown[]) =>
        sql.includes('model-switch-latest-tape')
          ? {
              rows: [
                {
                  tape_id: `late-${kind}`,
                  tape_sha256: 'late',
                  parent_turn_key: kind === 'child' ? 'parent' : null,
                  continuation_of_turn_key: kind === 'continuation' ? 'parent' : null,
                },
              ],
            }
          : old.query(sql, params),
    } as unknown as Pool
    const context = await readSwitchContext(pool, '765', 'own', 'm-late-tape', {
      targetModel: 'gpt-6-astra',
    })
    assert.equal(context.sourceModel, 'cheap')
    assert.equal(context.source, 'unknown')
    assert.equal(context.tokens, null)
  }
})

test('native shrink/compact and incomplete historical counters use B without hydrating history', async () => {
  for (const shape of [
    { peak_tokens: '900000', has_unknown: false, has_shrunk: false },
    { peak_tokens: '200460', has_unknown: false, has_shrunk: true },
    { peak_tokens: '200460', has_unknown: true, has_shrunk: false },
  ]) {
    const old = db([tape('2', 'cheap')])
    const pool = {
      query: async (sql: string, params: unknown[]) =>
        sql.includes('model-switch-history-shape') ? { rows: [shape] } : old.query(sql, params),
    } as unknown as Pool
    const context = await readSwitchContext(pool, '765', 'own', 'm-compact-guard', {
      targetModel: 'gpt-6-astra',
    })
    assert.equal(context.source, 'unknown')
    assert.equal(context.tokens, null)
  }
})

test('same model only takes the fast path for the same agent routing', async () => {
  const context = await readSwitchContext(
    db([tape('2', 'cheap')]),
    '765',
    'own',
    'm-other-agent-context',
    { targetModel: 'cheap', targetAgent: 'other-agent' },
  )
  assert.equal(context.source, 'last-call')
  assert.equal(context.sourceAgent, 'main')
})

// A first turn that crashed at zero tokens is the one case where the session has
// no executed source but the reader still sees a tape. The failed attempt may
// name its own route; it must never become a numeric context or an empty session.
const crashedFirstTurn = {
  tape_id: '9',
  tape_sha256: '9',
  agent_id: 'main',
  status: 'crashed',
  usage: {
    model: 'cheap',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  },
  finalized_at: 'now',
  created_at: '9',
  client_message_id: 'msg-1',
}
const failedDb = (failedRows: unknown[]) =>
  ({
    query: async (sql: string) => {
      if (sql.includes('model-switch-failed-start')) return { rows: failedRows }
      if (sql.includes('FROM client_sessions cs'))
        return {
          rows: [
            {
              history_revision: '3',
              timeline_generation: '1',
              has_content: true,
              deleted_at: null,
              archived: false,
            },
          ],
        }
      if (sql.includes('FROM client_session_turn_tapes')) return { rows: [crashedFirstTurn] }
      return { rows: [] }
    },
  }) as unknown as Pool
const failedRow = {
  dispatch_id: 'd-1',
  tape_sha256: '9',
  model: 'cheap',
  agent_id: 'main',
  messages: JSON.stringify([
    { role: 'user', id: 'msg-1' },
    { id: 'anchor', role: 'assistant', _source: 'server', _turnTapeId: '9', _turnTapeSha256: '9', _turnTapeComplete: true },
    { role: 'user', id: 'req-next' },
  ]),
}

test('a zero-token first-turn crash continues on the same model without a switch', async () => {
  const ctx = await readSwitchContext(failedDb([failedRow]), '765', 'own', 'req-next', {
    targetModel: 'cheap',
    targetAgent: 'main',
  })
  assert.equal(ctx.source, 'unchanged')
  assert.equal(ctx.sourceModel, 'cheap')
  assert.equal(ctx.sourceAgent, 'main')
  assert.equal(ctx.tokens, null)
})

test('the same failed first turn is still risk when the model really changes', async () => {
  const ctx = await readSwitchContext(failedDb([failedRow]), '765', 'own', 'req-next', {
    targetModel: 'expensive',
    targetAgent: 'main',
  })
  assert.equal(ctx.source, 'unknown')
  assert.equal(ctx.sourceModel, null)
  assert.equal(ctx.tokens, null)
})

test('without the authoritative crashed dispatch the failed first turn stays undecided', async () => {
  for (const rows of [[], [{ ...failedRow, dispatch_id: 'd-1', model: null }]]) {
    const ctx = await readSwitchContext(failedDb(rows), '765', 'own', 'req-next', {
      targetModel: 'cheap',
      targetAgent: 'main',
    })
    assert.equal(ctx.source, 'unknown')
    assert.equal(ctx.sourceModel, null)
  }
})

test('a changed failed-attempt identity changes the fingerprint a quote was signed over', async () => {
  const first = await readSwitchContext(failedDb([failedRow]), '765', 'own', 'req-next', {
    targetModel: 'cheap',
    targetAgent: 'main',
  })
  const second = await readSwitchContext(
    failedDb([{ ...failedRow, dispatch_id: 'd-2' }]),
    '765',
    'own',
    'req-next',
    { targetModel: 'cheap', targetAgent: 'main' },
  )
  assert.notEqual(first.fingerprint, second.fingerprint)
})

test('consecutive zero-token failed starts on the same model continue without triggering model switch confirmation (OCV5-970)', async () => {
  let capturedSql = ''
  const db = {
    query: async (sql: string) => {
      if (sql.includes('model-switch-failed-start')) {
        capturedSql = sql
        return {
          rows: [
            {
              dispatch_id: 'd-2',
              tape_sha256: '9',
              model: 'antigravity-gemini-4-neon-remote',
              agent_id: 'main',
              prior_failed_client_message_ids: ['msg-0-seal-rejected'],
              prior_zero_crashed_tapes: [{ tapeId: '8', tapeSha256: '8' }],
              messages: JSON.stringify([
                { role: 'user', id: 'msg-0-seal-rejected' },
                { id: 'anchor-0', role: 'assistant', _source: 'server', _turnTapeId: '8', _turnTapeSha256: '8', _turnTapeComplete: true },
                { role: 'user', id: 'msg-1' },
                { id: 'anchor', role: 'assistant', _source: 'server', _turnTapeId: '9', _turnTapeSha256: '9', _turnTapeComplete: true },
              ]),
            },
          ],
        }
      }
      if (sql.includes('FROM client_sessions cs')) {
        return {
          rows: [
            {
              history_revision: '5',
              timeline_generation: '1',
              has_content: true,
              deleted_at: null,
              archived: false,
            },
          ],
        }
      }
      if (sql.includes('FROM client_session_turn_tapes')) {
        return {
          rows: [
            {
              ...crashedFirstTurn,
              usage: { ...crashedFirstTurn.usage, model: 'antigravity-gemini-4-neon-remote' },
            },
          ],
        }
      }
      return { rows: [] }
    },
  } as unknown as Pool

  const ctx = await readSwitchContext(db, '3', 'webmx4oqx0aahh4pa', 'm-recover-1', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'main',
  })
  assert.equal(ctx.source, 'unchanged')
  assert.equal(ctx.sourceModel, 'antigravity-gemini-4-neon-remote')
  assert.equal(ctx.sourceAgent, 'main')
  assert.match(capturedSql, /d2\.outcome IN \('crashed','interrupted','executed_error','not_accepted'\)/)
  assert.match(capturedSql, /d2\.model=f\.model AND d2\.agent_id=f\.agent_id/)

  // Switching to a different model still requires confirmation (fail-closed)
  const diffModelCtx = await readSwitchContext(db, '3', 'webmx4oqx0aahh4pa', 'm-recover-1', {
    targetModel: 'gpt-6.2-astra',
    targetAgent: 'main',
  })
  assert.equal(diffModelCtx.source, 'unknown')
  assert.equal(diffModelCtx.sourceModel, null)
})

test('unknown hot user row not backed by a same-model failed dispatch still fails closed (OCV5-970)', async () => {
  const ctx = await readSwitchContext(
    failedDb([
      {
        ...failedRow,
        prior_failed_client_message_ids: ['msg-0-known'],
        messages: JSON.stringify([
          { role: 'user', id: 'msg-unproven-stranger' },
          { role: 'user', id: 'msg-1' },
          { id: 'anchor', role: 'assistant', _source: 'server', _turnTapeId: '9', _turnTapeSha256: '9', _turnTapeComplete: true },
        ]),
      },
    ]),
    '765',
    'own',
    'req-next',
    { targetModel: 'cheap', targetAgent: 'main' },
  )
  assert.equal(ctx.source, 'unknown')
  assert.equal(ctx.sourceModel, null)
})

test('cross-pool automatic fallback to local same-logical model stays unchanged on next turn (OCV5-1010)', async () => {
  const localTape = {
    ...tape('2', 'antigravity-gemini-4-neon'),
    dispatch_id: '73d43d47-52e8-4564-b08b-73a2c5eb4f2a',
    client_message_id: 'm-1',
  }
  const makePool = (dispatchModel: string, dispatchAgent = 'main') => {
    let fallbackQueries = 0
    const base = db([localTape])
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('model-switch-fallback-dispatch')) {
          fallbackQueries++
          return {
            rows: [
              {
                model: dispatchModel,
                agent_id: dispatchAgent,
                dispatch_id: localTape.dispatch_id,
              },
            ],
          }
        }
        return base.query(sql, params)
      },
    } as unknown as Pool
    return { pool, getFallbackQueries: () => fallbackQueries }
  }

  // Turn 1 requested -remote, automatically fell back to local; Turn 2 still sends -remote -> unchanged.
  const autoFallback = makePool('antigravity-gemini-4-neon-remote')
  const unchanged = await readSwitchContext(autoFallback.pool, '3', 'own', 'm-2', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'main',
  })
  assert.equal(unchanged.source, 'unchanged')
  assert.equal(unchanged.sourceModel, 'antigravity-gemini-4-neon')
  assert.equal(unchanged.sourceRequestedModel, 'antigravity-gemini-4-neon-remote')
  assert.equal(autoFallback.getFallbackQueries(), 1)

  // Manual switch from local -> remote (Turn 1 dispatch was actually local) MUST NOT be exempt.
  const manualSwitch = makePool('antigravity-gemini-4-neon')
  const manual = await readSwitchContext(manualSwitch.pool, '3', 'own', 'm-2', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'main',
  })
  assert.equal(manual.source, 'last-call')
  assert.equal(manual.sourceRequestedModel, 'antigravity-gemini-4-neon')

  // Agent change after cross-pool fallback MUST NOT be exempt.
  const agentChange = await readSwitchContext(autoFallback.pool, '3', 'own', 'm-2', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'research-assistant',
  })
  assert.equal(agentChange.source, 'last-call')

  // Switching to a different logical model skips fallback lookup and stays chargeable.
  const otherModel = makePool('antigravity-gemini-4-neon-remote')
  const switched = await readSwitchContext(otherModel.pool, '3', 'own', 'm-2', {
    targetModel: 'antigravity-gemini-4-carbon-remote',
    targetAgent: 'main',
  })
  assert.equal(switched.source, 'last-call')
  assert.equal(otherModel.getFallbackQueries(), 0)
})

test('empty-usage crashed first turn (SERVICE_RESTART) continues on the same model without confirmation while blocking cross-model switch', async () => {
  let capturedSql = ''
  const emptyUsageCrashedTape = {
    tape_id: 'ec9b3e6844e5218b10cce0a91a0955eac27a2c7d8b6997cc9bbc14c135b817cc',
    tape_sha256: 'dfe165bb22f45d7e11fc50ceff5be8de9856e08331074e116c24ebebcb42ef23',
    agent_id: 'main',
    status: 'crashed',
    usage: {},
    finalized_at: '1796355584348',
    created_at: '1796352718408',
    client_message_id: 'm-mx8e0w8u-9-5na4',
    dispatch_id: 'a31ca792-42cc-4503-a669-001283648abc',
  }
  const pool = {
    query: async (sql: string) => {
      if (sql.includes('model-switch-failed-start')) {
        capturedSql = sql
        return {
          rows: [
            {
              dispatch_id: emptyUsageCrashedTape.dispatch_id,
              tape_sha256: emptyUsageCrashedTape.tape_sha256,
              model: 'antigravity-gemini-4-neon-remote',
              agent_id: 'main',
              messages: JSON.stringify([
                { id: 'm-mx8e0w8u-9-5na4', role: 'user', text: '这是啥问题修一下' },
                {
                  id: 'srv-webmx8e0maxqkcbov-main-t1',
                  role: 'assistant',
                  ts: 1796352718408,
                  _source: 'server',
                  _turnTapeId: emptyUsageCrashedTape.tape_id,
                  _turnTapeSha256: emptyUsageCrashedTape.tape_sha256,
                  _turnTapeComplete: true,
                  _turnTapeRecordCount: 114,
                  _turnTapePhysicalRecordCount: 114,
                  _turnTapeLogicalRecordCount: 114,
                  _seq: 3,
                  _orderSeq: 2,
                },
              ]),
            },
          ],
        }
      }
      if (sql.includes('FROM client_sessions cs')) {
        return {
          rows: [
            {
              history_revision: '3',
              timeline_generation: '4',
              has_content: true,
              deleted_at: null,
              archived: false,
            },
          ],
        }
      }
      if (sql.includes('FROM client_session_turn_tapes')) return { rows: [emptyUsageCrashedTape] }
      return { rows: [] }
    },
  } as unknown as Pool

  const sameModel = await readSwitchContext(pool, '3', 'webmx8e0maxqkcbov', 'm-next', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'main',
  })
  assert.equal(sameModel.source, 'unchanged')
  assert.equal(sameModel.sourceModel, 'antigravity-gemini-4-neon-remote')
  assert.equal(sameModel.sourceAgent, 'main')
  assert.equal(sameModel.tokens, null)
  assert.match(capturedSql, /root\.usage='\{\}'::jsonb/)
  assert.match(capturedSql, /d\.model IS NOT NULL AND d\.model<>'gpt-image-2'/)

  const diffModel = await readSwitchContext(pool, '3', 'webmx8e0maxqkcbov', 'm-next', {
    targetModel: 'box-claude-opus-5-5',
    targetAgent: 'main',
  })
  assert.equal(diffModel.source, 'unknown')
  assert.equal(diffModel.sourceModel, null)
  assert.equal(diffModel.tokens, null)

  const diffAgent = await readSwitchContext(pool, '3', 'webmx8e0maxqkcbov', 'm-next', {
    targetModel: 'antigravity-gemini-4-neon-remote',
    targetAgent: 'other-agent',
  })
  assert.equal(diffAgent.source, 'unknown')
  assert.equal(diffAgent.sourceModel, null)
})

test('disabled -remote source transitioning to same logical model stays unchanged for both failed-start and completed turns (OCV5-1137)', async () => {
  const remoteCrashedTape = {
    ...crashedFirstTurn,
    usage: { ...crashedFirstTurn.usage, model: 'antigravity-gemini-4-neon-remote' },
  }
  const remoteFailedRow = {
    ...failedRow,
    model: 'antigravity-gemini-4-neon-remote',
  }
  let capturedParams: unknown[] = []
  const failedPool = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('model-switch-failed-start')) {
        capturedParams = params
        return { rows: [remoteFailedRow] }
      }
      if (sql.includes('FROM client_sessions cs')) {
        return {
          rows: [
            {
              history_revision: '3',
              timeline_generation: '1',
              has_content: true,
              deleted_at: null,
              archived: false,
            },
          ],
        }
      }
      if (sql.includes('FROM client_session_turn_tapes')) return { rows: [remoteCrashedTape] }
      return { rows: [] }
    },
  } as unknown as Pool

  const isSourceModelRoutable = (m: string) => m !== 'antigravity-gemini-4-neon-remote'

  // 1) Failed first turn on disabled -remote continuing on logical model -> unchanged.
  const unchangedFailed = await readSwitchContext(failedPool, '3', 'webmxe6tlori5ajqx', 'req-next', {
    targetModel: 'antigravity-gemini-4-neon',
    targetAgent: 'main',
    isSourceModelRoutable,
  })
  assert.equal(unchangedFailed.source, 'unchanged')
  assert.equal(unchangedFailed.sourceModel, 'antigravity-gemini-4-neon-remote')
  assert.equal(unchangedFailed.sourceAgent, 'main')
  assert.equal(capturedParams[5], 'antigravity-gemini-4-neon')
  assert.equal(capturedParams[6], 'antigravity-gemini-4-neon-remote')

  // 2) If -remote is still routable (manual switch), failed start stays unknown (fail-closed).
  const routableManual = await readSwitchContext(failedPool, '3', 'webmxe6tlori5ajqx', 'req-next', {
    targetModel: 'antigravity-gemini-4-neon',
    targetAgent: 'main',
    isSourceModelRoutable: () => true,
  })
  assert.equal(routableManual.source, 'unknown')
  assert.equal(routableManual.sourceModel, null)

  // 3) Different logical model or different agent stays unknown even when -remote is disabled.
  const diffLogical = await readSwitchContext(failedPool, '3', 'webmxe6tlori5ajqx', 'req-next', {
    targetModel: 'antigravity-gemini-4-carbon',
    targetAgent: 'main',
    isSourceModelRoutable,
  })
  assert.equal(diffLogical.source, 'unknown')
  assert.equal(diffLogical.sourceModel, null)

  const diffAgent = await readSwitchContext(failedPool, '3', 'webmxe6tlori5ajqx', 'req-next', {
    targetModel: 'antigravity-gemini-4-neon',
    targetAgent: 'other-agent',
    isSourceModelRoutable,
  })
  assert.equal(diffAgent.source, 'unknown')
  assert.equal(diffAgent.sourceModel, null)

  // 4) Completed turn on disabled -remote continuing on logical model -> unchanged without fallback lookup.
  let fallbackQueries = 0
  const base = db([tape('2', 'antigravity-gemini-4-neon-remote')])
  const completedPool = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('model-switch-fallback-dispatch')) fallbackQueries++
      return base.query(sql, params)
    },
  } as unknown as Pool
  const unchangedCompleted = await readSwitchContext(completedPool, '3', 'own', 'm-2', {
    targetModel: 'antigravity-gemini-4-neon',
    targetAgent: 'main',
    isSourceModelRoutable,
  })
  assert.equal(unchangedCompleted.source, 'unchanged')
  assert.equal(unchangedCompleted.sourceModel, 'antigravity-gemini-4-neon-remote')
  assert.equal(fallbackQueries, 0)
})
