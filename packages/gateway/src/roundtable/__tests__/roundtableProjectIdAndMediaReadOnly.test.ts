/**
 * Targeted regression tests for:
 * 1. Roundtable inbound bridge forwarding `boardProjectId` (not `chatProjectId`) to delegates so `project_search` succeeds.
 * 2. Read-only turn policy allowing read-only `media_search` (and denying mutating `media_index`).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  isAllowedInReadOnlyTurn,
  isBrokerIntrinsicReadOnlyTool,
} from '../../remotePool/swarmReadOnlyLeasePolicy.js'
import { createGatewayRoundtableExecutors } from '../gatewayExecutors.js'

describe('roundtable projectId & read-only media_search regressions', () => {
  it('isAllowedInReadOnlyTurn & isBrokerIntrinsicReadOnlyTool allow read-only media_search and deny media_index', () => {
    assert.equal(isBrokerIntrinsicReadOnlyTool('media_search'), true)
    assert.equal(isBrokerIntrinsicReadOnlyTool('mcp__openclaude-memory__media_search'), true)
    assert.equal(isBrokerIntrinsicReadOnlyTool('mcp_openclaude-memory_media_search'), true)
    assert.equal(isBrokerIntrinsicReadOnlyTool('media_index'), false)
    assert.equal(isBrokerIntrinsicReadOnlyTool('mcp__openclaude-memory__media_index'), false)

    assert.equal(isAllowedInReadOnlyTurn('media_search', { query: '合同截图' }), true)
    assert.equal(
      isAllowedInReadOnlyTurn('mcp__openclaude-memory__media_search', { query: '合同截图', topK: 5 }),
      true,
    )
    assert.equal(
      isAllowedInReadOnlyTurn('call_mcp_tool', {
        ServerName: 'openclaude-memory',
        ToolName: 'media_search',
        Arguments: { query: '合同截图' },
      }),
      true,
    )
    assert.equal(
      isAllowedInReadOnlyTurn('ExecuteExtraTool', {
        tool_name: 'mcp__openclaude-memory__media_search',
        arguments: { query: '合同截图' },
      }),
      true,
    )

    // Mutating media_index and mutating flags stay denied
    assert.equal(isAllowedInReadOnlyTurn('media_index', { path: '/tmp/a.png' }), false)
    assert.equal(isAllowedInReadOnlyTurn('mcp__openclaude-memory__media_index', { path: '/tmp/a.png' }), false)
    assert.equal(
      isAllowedInReadOnlyTurn('call_mcp_tool', {
        ServerName: 'openclaude-memory',
        ToolName: 'media_index',
        Arguments: { path: '/tmp/a.png' },
      }),
      false,
    )
    assert.equal(
      isAllowedInReadOnlyTurn('mcp__openclaude-memory__media_search', { query: 'x', overwrite: true }),
      false,
    )
  })

  it('createGatewayRoundtableExecutors passes boardProjectId UUID to planner/member/judge delegates', async () => {
    const seenProjectIds: Array<string | undefined> = []
    const boardUuid = '11111111-2222-4333-8444-555555555555'
    const executors = createGatewayRoundtableExecutors({
      host: {
        _runDelegateTask: async (input) => {
          seenProjectIds.push(input.projectId)
          return {
            kind: 'completed',
            ok: true,
            output: 'ok',
            timedOut: false,
            runId: 'run-rt-proj-1',
            cancelled: false,
          }
        },
        sessions: { interrupt: () => false },
      },
      roundtableId: 'rt-proj-1',
      parentAgentId: 'main',
      projectId: boardUuid,
    })

    const ac = new AbortController()
    await executors.runPlannerTurn({
      prompt: 'plan',
      model: 'antigravity-gemini-4-neon',
      parentSessionKey: 'agent:main:webchat:dm:s1',
      workspaceDir: '/tmp',
      readOnly: true,
      signal: ac.signal,
    })
    await executors.runMemberTurn({
      member: {
        name: 'architect',
        displayName: 'Architect',
        agentId: 'main',
        model: 'antigravity-gemini-4-neon',
        family: 'gemini',
        status: 'waiting',
        joinedAtRound: 1,
        turnsCompleted: 0,
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
      prompt: 'review',
      parentSessionKey: 'agent:main:webchat:dm:s1',
      workspaceDir: '/tmp',
      readOnly: true,
      signal: ac.signal,
    })
    await executors.runJudgeTurn({
      prompt: 'judge',
      model: 'antigravity-gemini-4-neon',
      parentSessionKey: 'agent:main:webchat:dm:s1',
      workspaceDir: '/tmp',
      readOnly: true,
      signal: ac.signal,
    })

    assert.deepEqual(seenProjectIds, [boardUuid, boardUuid, boardUuid])
  })
})
