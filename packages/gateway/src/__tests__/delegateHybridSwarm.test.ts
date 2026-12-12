/**
 * OCV5-1209 Hybrid Swarm Delegate tests:
 *   1. Member name & workspace mode validation + model family inference
 *   2. Named resume binding & HTTP handler auto-resume (same vs changed agentId/model)
 *   3. Real temporary git repo worktree isolation (`share`, `branch`, reuse, non-git fallback, git_error fail-closed)
 *   4. SwarmBoard projection lifecycle & `mergeProjectedDelegatesIntoSwarmSnapshot` (`isSwarmSnapshot` invariant)
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/delegateHybridSwarm.test.ts
 */
import * as assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSwarmSnapshot, type SwarmSnapshot } from '@openclaude/protocol'
import {
  SWARM_DELEGATE_MEMBER_NAME_RE,
  clearNamedDelegateBindingsForParent,
  clearProjectedDelegatesForParent,
  finishProjectedDelegateMember,
  hasProjectedDelegatesForParent,
  inferModelFamilyFromId,
  isParentSessionSwarmActive,
  lookupNamedDelegateBinding,
  markParentSessionSwarmActive,
  mergeProjectedDelegatesIntoSwarmSnapshot,
  normalizeDelegateMemberName,
  normalizeDelegateWorkspaceMode,
  recordNamedDelegateBinding,
  startProjectedDelegateMember,
  subscribeProjectedDelegatesForParent,
  updateProjectedDelegateActivity,
} from '../delegate/swarmProjection.js'
import { resolveDelegateWorktree } from '../delegate/worktree.js'
import { mapDelegateResultToHttp, type DelegateRuntimeHost } from '../delegate/runtimeTypes.js'
import { resolveDelegateParentOp } from '../delegate/sessionSpawn.js'
import { handleDelegateTask } from '../delegateRuntime.js'
import { DelegateResumeRegistry } from '../delegateResume.js'

const PRODUCT_ENV = [
  'OC_MODEL_AUTHORITY',
  'OC_SELFHOST_ENGINE_LOCAL_TURNS',
  'OC_AGENT_ID',
  'OC_USER_ID',
  'OPENCLAUDE_V3_MASTER_BASE_URL',
  'OPENCLAUDE_V3_CONTAINER_TOKEN',
] as const
const savedEnv: Record<string, string | undefined> = {}
before(() => {
  for (const key of PRODUCT_ENV) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
})

const tempDirs: string[] = []
after(() => {
  for (const key of PRODUCT_ENV) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initTempGitRepo(prefix = 'oc-hybrid-wt-'): string {
  const dir = makeTempDir(prefix)
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@openclaude.local'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  writeFileSync(join(dir, 'README.md'), '# hybrid swarm test\n')
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  return dir
}

describe('normalizeDelegateMemberName & normalizeDelegateWorkspaceMode', () => {
  it('accepts empty/undefined and trims + lowercases valid names', () => {
    assert.deepEqual(normalizeDelegateMemberName(undefined), { ok: true })
    assert.deepEqual(normalizeDelegateMemberName(null), { ok: true })
    assert.deepEqual(normalizeDelegateMemberName('   '), { ok: true })
    assert.deepEqual(normalizeDelegateMemberName('  Coder_1-Alpha  '), {
      ok: true,
      memberName: 'coder_1-alpha',
    })
    assert.equal(SWARM_DELEGATE_MEMBER_NAME_RE.test('a'), true)
    assert.equal(SWARM_DELEGATE_MEMBER_NAME_RE.test('0worker-1_a'), true)
  })

  it('rejects reserved names, illegal characters, leading symbols, >32 chars, and non-strings', () => {
    for (const bad of ['all', 'ALL', 'coordinator', 'Coordinator', '-bad', '_bad', 'has space', 'a.b', 'a'.repeat(33), 123]) {
      const res = normalizeDelegateMemberName(bad)
      assert.equal(res.ok, false, `expected reject for ${String(bad)}`)
    }
  })

  it('validates workspace modes cleanly', () => {
    assert.deepEqual(normalizeDelegateWorkspaceMode(undefined), { ok: true })
    assert.deepEqual(normalizeDelegateWorkspaceMode(''), { ok: true })
    assert.deepEqual(normalizeDelegateWorkspaceMode('INHERIT'), { ok: true, workspace: 'inherit' })
    assert.deepEqual(normalizeDelegateWorkspaceMode(' share '), { ok: true, workspace: 'share' })
    assert.deepEqual(normalizeDelegateWorkspaceMode('branch'), { ok: true, workspace: 'branch' })
    assert.equal(normalizeDelegateWorkspaceMode('detached').ok, false)
    assert.equal(normalizeDelegateWorkspaceMode(42).ok, false)
  })

  it('infers cross-family model identifiers accurately', () => {
    assert.equal(inferModelFamilyFromId('gpt-6.2-astra'), 'openai')
    assert.equal(inferModelFamilyFromId('codex-5.3'), 'openai')
    assert.equal(inferModelFamilyFromId('openai/o3-mini'), 'openai')
    assert.equal(inferModelFamilyFromId('claude-opus-4-6'), 'anthropic')
    assert.equal(inferModelFamilyFromId('antigravity-claude-sonnet-4.6'), 'anthropic')
    assert.equal(inferModelFamilyFromId('antigravity-gemini-4-neon'), 'google')
    assert.equal(inferModelFamilyFromId('pi-gemini-4-carbon'), 'google')
    assert.equal(inferModelFamilyFromId('deepseek-v4-flash'), 'deepseek')
    assert.equal(inferModelFamilyFromId('MiniMax-M4'), 'minimax')
    assert.equal(inferModelFamilyFromId('kimi-k3'), 'kimi')
    assert.equal(inferModelFamilyFromId('k3.1-pro'), 'kimi')
    assert.equal(inferModelFamilyFromId(''), undefined)
  })
})

describe('Named delegate bindings & HTTP auto-resume preflight', () => {
  const parentKey = 'agent:main:webchat:dm:hybrid-bind-test'

  after(() => clearNamedDelegateBindingsForParent(parentKey))

  it('stores and isolates named bindings by parentSessionKey', () => {
    clearNamedDelegateBindingsForParent(parentKey)
    recordNamedDelegateBinding(parentKey, {
      memberName: 'Coder-GPT',
      sessionKey: 'agent:coding-assistant:delegate:main:1:abc',
      targetAgentId: 'coding-assistant',
      model: 'gpt-6.2-astra',
      workspaceMode: 'share',
      workspacePath: '/tmp/wt-coder-gpt',
    })
    const hit = lookupNamedDelegateBinding(parentKey, 'coder-gpt')
    assert.ok(hit)
    assert.equal(hit.sessionKey, 'agent:coding-assistant:delegate:main:1:abc')
    assert.equal(hit.workspacePath, '/tmp/wt-coder-gpt')
    assert.equal(lookupNamedDelegateBinding('agent:main:webchat:dm:other', 'coder-gpt'), null)
  })

  it('auto-reuses sessionKey on same memberName+agentId+model and mints fresh when agentId or model changes', async () => {
    clearNamedDelegateBindingsForParent(parentKey)
    const resumeRegistry = new DelegateResumeRegistry()
    const capturedInputs: Array<{
      sessionKey?: string
      memberName?: string
      workspaceMode?: string
      model?: string
    }> = []

    const makeMockHost = (): DelegateRuntimeHost =>
      ({
        _delegateResume: resumeRegistry,
        _forgetEvictedDelegateResumes: () => {},
        _delegateResultToHttp: mapDelegateResultToHttp,
        _mapLocalExecutionError: () => null,
        readBody: async () => '',
        sendError: (res: ServerResponse, status: number, message: string) => {
          ;(res as unknown as { statusCode: number; payload: unknown }).statusCode = status
          ;(res as unknown as { statusCode: number; payload: unknown }).payload = { error: message }
        },
        sendJson: (res: ServerResponse, status: number, body: unknown) => {
          ;(res as unknown as { statusCode: number; payload: unknown }).statusCode = status
          ;(res as unknown as { statusCode: number; payload: unknown }).payload = body
        },
        _runDelegateTask: async (input: {
          sessionKey?: string
          memberName?: string
          workspaceMode?: string
          model?: string
          targetAgentId: string
        }) => {
          capturedInputs.push({
            sessionKey: input.sessionKey,
            memberName: input.memberName,
            workspaceMode: input.workspaceMode,
            model: input.model,
          })
          // Simulate completion releasing resume occupancy & recording named binding
          if (input.sessionKey) resumeRegistry.release(input.sessionKey)
          if (input.memberName && input.sessionKey) {
            recordNamedDelegateBinding(parentKey, {
              memberName: input.memberName,
              sessionKey: input.sessionKey,
              targetAgentId: input.targetAgentId,
              model: input.model,
              workspaceMode: input.workspaceMode as 'inherit' | 'share' | 'branch' | undefined,
              workspacePath: '/tmp/wt-shared',
              workspaceBranch: 'swarm/abc-coder',
            })
          }
          return {
            kind: 'completed' as const,
            ok: true,
            output: 'all done',
            timedOut: false,
            runId: 'run-1',
            sessionKey: input.sessionKey,
            memberName: input.memberName,
            workspacePath: '/tmp/wt-shared',
            workspaceBranch: 'swarm/abc-coder',
          }
        },
      }) as unknown as DelegateRuntimeHost

    const post = async (
      targetAgentId: string,
      body: Record<string, unknown>,
    ): Promise<{ statusCode: number; payload: Record<string, unknown> }> => {
      const host = makeMockHost()
      host.readBody = async () => JSON.stringify(body)
      const req = { method: 'POST', headers: {} } as unknown as IncomingMessage
      const res = { statusCode: 0, payload: {} } as unknown as ServerResponse & {
        statusCode: number
        payload: Record<string, unknown>
      }
      await handleDelegateTask.call(host, req, res, targetAgentId)
      return { statusCode: res.statusCode, payload: res.payload }
    }

    // 1. Invalid memberName / workspace -> 400
    const badMember = await post('coding-assistant', {
      goal: 'x',
      parentSessionKey: parentKey,
      sourceAgent: 'main',
      memberName: 'coordinator',
    })
    assert.equal(badMember.statusCode, 400)

    const badWs = await post('coding-assistant', {
      goal: 'x',
      parentSessionKey: parentKey,
      sourceAgent: 'main',
      workspace: 'invalid-mode',
    })
    assert.equal(badWs.statusCode, 400)

    // 2. First named call mints sessionKey and echoes memberName/workspacePath/workspaceBranch
    const r1 = await post('coding-assistant', {
      goal: 'implement feature',
      parentSessionKey: parentKey,
      sourceAgent: 'main',
      memberName: 'coder-1',
      workspace: 'branch',
    })
    assert.equal(r1.statusCode, 200)
    assert.equal(r1.payload.memberName, 'coder-1')
    assert.equal(r1.payload.workspacePath, '/tmp/wt-shared')
    assert.equal(r1.payload.workspaceBranch, 'swarm/abc-coder')
    const firstKey = capturedInputs[0]!.sessionKey
    assert.ok(firstKey)

    // 3. Second call with same memberName + same agentId + omitted model reuses sessionKey
    const r2 = await post('coding-assistant', {
      goal: 'follow-up fix',
      parentSessionKey: parentKey,
      sourceAgent: 'main',
      memberName: 'coder-1',
    })
    assert.equal(r2.statusCode, 200)
    assert.equal(capturedInputs[1]!.sessionKey, firstKey)

    // 4. Changing targetAgentId does NOT reuse old sessionKey
    const r3 = await post('verifier-agent', {
      goal: 'different agent',
      parentSessionKey: parentKey,
      sourceAgent: 'main',
      memberName: 'coder-1',
    })
    assert.equal(r3.statusCode, 200)
    assert.notEqual(capturedInputs[2]!.sessionKey, firstKey)

    // 5. Record binding with explicit model, then switch model -> does NOT reuse
    const seeded = resumeRegistry.preflight({
      parentSessionKey: parentKey,
      targetAgentId: 'coding-assistant',
      sourceAgent: 'main',
    })
    assert.equal(seeded.ok, true)
    if (seeded.ok) {
      resumeRegistry.release(seeded.sessionKey)
      recordNamedDelegateBinding(parentKey, {
        memberName: 'model-worker',
        sessionKey: seeded.sessionKey,
        targetAgentId: 'coding-assistant',
        model: 'antigravity-gemini-4-carbon',
      })
      // Same model -> reuses
      const sameModelRes = await post('coding-assistant', {
        goal: 'same model',
        parentSessionKey: parentKey,
        sourceAgent: 'main',
        memberName: 'model-worker',
        model: 'antigravity-gemini-4-carbon',
      })
      assert.equal(sameModelRes.statusCode, 200)
      assert.equal(capturedInputs[3]!.sessionKey, seeded.sessionKey)

      // Different model -> mints a brand-new sessionKey
      const diffModelRes = await post('coding-assistant', {
        goal: 'different model',
        parentSessionKey: parentKey,
        sourceAgent: 'main',
        memberName: 'model-worker',
        model: 'antigravity-gemini-4-neon',
      })
      assert.equal(diffModelRes.statusCode, 200)
      assert.notEqual(capturedInputs[4]!.sessionKey, seeded.sessionKey)
    }
  })

  it('resolveDelegateParentOp forwards parent.workspaceCwd even without taskboardControl', () => {
    const parentSession = {
      sessionKey: parentKey,
      channel: 'webchat',
      agentId: 'main',
      peerId: 'web-1',
      workspaceMode: 'legacy' as const,
      workspaceCwd: '/tmp/repo-root',
      projectId: 'proj-1',
      frozenProjectContext: null,
    }
    const host = {
      sessions: { getByKey: (k: string) => (k === parentKey ? parentSession : undefined) },
    } as unknown as DelegateRuntimeHost
    const resolved = resolveDelegateParentOp(host, {} as never, {
      parentSessionKey: parentKey,
      sourceAgent: 'main',
    })
    assert.ok(resolved)
    assert.equal(resolved.workspaceCwd, '/tmp/repo-root')
    assert.equal(resolved.projectId, undefined)
  })
})

describe('resolveDelegateWorktree on real git and non-git directories', () => {
  it('creates share & branch worktrees, reuses existing worktree on resume, and respects explicit inherit', () => {
    const repo = initTempGitRepo('oc-hybrid-git-')

    // 1. share mode creates isolated detached worktree
    const shareWt = resolveDelegateWorktree({
      requestedWorkspace: 'share',
      baseCwd: repo,
      parentSessionKey: 'parent-1',
      memberName: 'coder-a',
      targetAgentId: 'coding-assistant',
    })
    assert.equal(shareWt.workspaceMode, 'share')
    assert.equal(shareWt.reused, undefined)
    assert.notEqual(realpathSync(shareWt.workspaceCwd), realpathSync(repo))
    assert.equal(existsSync(join(shareWt.workspaceCwd, 'README.md')), true)

    // 2. named resume without explicit workspace reuses existing worktree
    const existingShareBinding = {
      memberName: 'coder-a',
      sessionKey: 's1',
      targetAgentId: 'coding-assistant',
      workspaceMode: shareWt.workspaceMode,
      workspacePath: shareWt.workspaceCwd,
      updatedAt: Date.now(),
    }
    const implicitReuse = resolveDelegateWorktree({
      baseCwd: repo,
      parentSessionKey: 'parent-1',
      memberName: 'coder-a',
      targetAgentId: 'coding-assistant',
      existingBinding: existingShareBinding,
    })
    assert.equal(implicitReuse.reused, true)
    assert.equal(implicitReuse.workspaceCwd, shareWt.workspaceCwd)
    assert.equal(implicitReuse.workspaceMode, 'share')

    // 3. explicit share also reuses existing worktree
    const explicitReuse = resolveDelegateWorktree({
      requestedWorkspace: 'share',
      baseCwd: repo,
      parentSessionKey: 'parent-1',
      memberName: 'coder-a',
      targetAgentId: 'coding-assistant',
      existingBinding: existingShareBinding,
    })
    assert.equal(explicitReuse.reused, true)
    assert.equal(explicitReuse.workspaceCwd, shareWt.workspaceCwd)

    // 4. explicit inherit bypasses old worktree and stays in baseCwd
    const explicitInherit = resolveDelegateWorktree({
      requestedWorkspace: 'inherit',
      baseCwd: repo,
      parentSessionKey: 'parent-1',
      memberName: 'coder-a',
      targetAgentId: 'coding-assistant',
      existingBinding: existingShareBinding,
    })
    assert.equal(explicitInherit.workspaceMode, 'inherit')
    assert.equal(explicitInherit.workspaceCwd, repo)
    assert.equal(explicitInherit.reused, undefined)

    // 5. branch mode creates a new swarm/* git branch worktree
    const branchWt = resolveDelegateWorktree({
      requestedWorkspace: 'branch',
      baseCwd: repo,
      parentSessionKey: 'parent-1',
      memberName: 'coder-b',
      targetAgentId: 'coding-assistant',
    })
    assert.equal(branchWt.workspaceMode, 'branch')
    assert.ok(branchWt.workspaceBranch?.startsWith('swarm/'))
    assert.equal(existsSync(join(branchWt.workspaceCwd, 'README.md')), true)
    const checkedOut = execFileSync('git', ['-C', branchWt.workspaceCwd, 'symbolic-ref', '--short', 'HEAD'], {
      encoding: 'utf8',
    }).trim()
    assert.equal(checkedOut, branchWt.workspaceBranch)
  })

  it('degrades share -> inherit in non-git dir, fails closed on branch in non-git and broken .git', () => {
    const nonGit = makeTempDir('oc-hybrid-nongit-')
    const warnings: string[] = []
    const degraded = resolveDelegateWorktree({
      requestedWorkspace: 'share',
      baseCwd: nonGit,
      parentSessionKey: 'parent-nongit',
      memberName: 'writer',
      targetAgentId: 'coding-assistant',
      log: { warn: (msg) => warnings.push(msg) },
    })
    assert.equal(degraded.workspaceMode, 'inherit')
    assert.equal(degraded.workspaceCwd, nonGit)
    assert.equal(degraded.fellBackFromShare, true)
    assert.equal(warnings.length > 0, true)

    assert.throws(
      () =>
        resolveDelegateWorktree({
          requestedWorkspace: 'branch',
          baseCwd: nonGit,
          parentSessionKey: 'parent-nongit',
          memberName: 'writer-b',
          targetAgentId: 'coding-assistant',
        }),
      /SWARM_WORKTREE_CREATE_FAILED/,
    )

    // Broken .git file pointer -> git_error -> fail closed even for share
    const brokenGit = makeTempDir('oc-hybrid-broken-git-')
    writeFileSync(join(brokenGit, '.git'), 'gitdir: /nonexistent/path/to/gitdir\n')
    assert.throws(
      () =>
        resolveDelegateWorktree({
          requestedWorkspace: 'share',
          baseCwd: brokenGit,
          parentSessionKey: 'parent-broken',
          memberName: 'writer-c',
          targetAgentId: 'coding-assistant',
        }),
      /SWARM_GIT_PROBE_FAILED/,
    )
  })
})

describe('SwarmDelegateProjectionStore lifecycle & snapshot merging', () => {
  const parentA = 'agent:main:webchat:dm:hybrid-proj-a'
  const parentB = 'agent:main:webchat:dm:hybrid-proj-b'

  after(() => {
    clearProjectedDelegatesForParent(parentA)
    clearProjectedDelegatesForParent(parentB)
  })

  it('skips projection for ordinary non-swarm delegates without memberName', () => {
    clearProjectedDelegatesForParent(parentA)
    assert.equal(isParentSessionSwarmActive(parentA), false)
    const res = startProjectedDelegateMember({
      parentSessionKey: parentA,
      runId: 'run-plain',
      targetAgentId: 'coding-assistant',
      goal: 'ordinary helper call',
    })
    assert.equal(res, null)
    assert.equal(hasProjectedDelegatesForParent(parentA), false)
    assert.equal(mergeProjectedDelegatesIntoSwarmSnapshot(parentA, null), null)
  })

  it('projects named & swarm-active delegates, tracks activity/tokens, writes done/error posts, and merges valid snapshots', () => {
    clearProjectedDelegatesForParent(parentA)
    let notifications = 0
    const unsub = subscribeProjectedDelegatesForParent(parentA, () => {
      notifications += 1
    })
    try {
      // 1. Named worker starts even before swarmActive flag
      const started = startProjectedDelegateMember({
        parentSessionKey: parentA,
        runId: 'run-coder-1',
        memberName: 'gpt-coder',
        targetAgentId: 'coding-assistant',
        model: 'gpt-6.2-astra',
        effort: 'high',
        goal: 'implement hybrid scheduler',
        workspaceMode: 'branch',
        workspacePath: '/repo/.oc-swarm-worktrees/12345678-gpt-coder',
        workspaceBranch: 'swarm/12345678-gpt-coder-1',
        now: 1000,
      })
      assert.deepEqual(started, { memberName: 'gpt-coder' })
      assert.equal(hasProjectedDelegatesForParent(parentA), true)
      assert.equal(notifications, 1)

      // 2. Activity & monotonic token updates
      updateProjectedDelegateActivity({
        parentSessionKey: parentA,
        runId: 'run-coder-1',
        activity: 'Edit: scheduler.ts',
        stepIncrement: 1,
        toolCallIncrement: 1,
        inputTokens: 500,
        outputTokens: 120,
        now: 1500,
      })
      updateProjectedDelegateActivity({
        parentSessionKey: parentA,
        runId: 'run-coder-1',
        inputTokens: 900,
        outputTokens: 250,
        cacheReadTokens: 100,
        now: 2100,
      })

      // 3. Swarm-active anonymous verifier auto-infers verifier role
      markParentSessionSwarmActive(parentA, true)
      assert.equal(isParentSessionSwarmActive(parentA), true)
      const verifier = startProjectedDelegateMember({
        parentSessionKey: parentA,
        runId: 'run-verif-1',
        targetAgentId: 'code-reviewer',
        model: 'deepseek-v4-flash',
        goal: 'audit patch',
        now: 2200,
      })
      assert.deepEqual(verifier, { memberName: 'code-reviewer' })

      // 4. Standalone synthetic snapshot passes isSwarmSnapshot
      const standalone = mergeProjectedDelegatesIntoSwarmSnapshot(parentA, null, {
        coordinatorModel: 'antigravity-gemini-4-neon',
        now: 2300,
      })
      assert.ok(standalone)
      assert.equal(isSwarmSnapshot(standalone), true)
      assert.equal(standalone.phase, 'running')
      assert.equal(standalone.postsMode, 'full')
      assert.equal(standalone.members.length, 3)
      const coderSnap = standalone.members.find((m) => m.name === 'gpt-coder')
      const verifSnap = standalone.members.find((m) => m.name === 'code-reviewer')
      assert.equal(coderSnap?.role, 'worker')
      assert.equal(coderSnap?.family, 'openai')
      assert.equal(coderSnap?.stepCount, 1)
      assert.equal(coderSnap?.toolCalls, 1)
      assert.equal(coderSnap?.inputTokens, 900)
      assert.equal(coderSnap?.outputTokens, 250)
      assert.equal(verifSnap?.role, 'verifier')
      assert.equal(verifSnap?.family, 'deepseek')

      // 5. Finish coder (ok) and verifier (error)
      finishProjectedDelegateMember({
        parentSessionKey: parentA,
        runId: 'run-coder-1',
        ok: true,
        output: 'implemented scheduler and tests pass',
        tokensIn: 1000,
        tokensOut: 300,
        costUsd: 0.04,
        now: 3000,
      })
      finishProjectedDelegateMember({
        parentSessionKey: parentA,
        runId: 'run-verif-1',
        ok: false,
        error: 'lint failed in scheduler.ts',
        now: 3100,
      })

      // 6. Resume same memberName preserves cumulative stepCount/toolCalls/tokens & appends new brief
      startProjectedDelegateMember({
        parentSessionKey: parentA,
        runId: 'run-coder-2',
        memberName: 'gpt-coder',
        targetAgentId: 'coding-assistant',
        model: 'gpt-6.2-astra',
        goal: 'fix lint issue',
        now: 3500,
      })
      updateProjectedDelegateActivity({
        parentSessionKey: parentA,
        runId: 'run-coder-2',
        stepIncrement: 2,
        toolCallIncrement: 1,
        inputTokens: 200,
        outputTokens: 50,
        now: 3800,
      })

      // 7. Merge into existing native delta SwarmSnapshot
      const nativeBase: SwarmSnapshot = {
        swarmId: 'native-swarm-1',
        title: 'Native Swarm',
        phase: 'starting',
        revision: 4,
        updatedAt: 2000,
        members: [
          { name: 'coordinator', role: 'coordinator', status: 'working', stepCount: 2, unreadCount: 0 },
          { name: 'native-worker', role: 'worker', status: 'waiting', stepCount: 3, unreadCount: 0 },
        ],
        channels: [{ name: 'main', memberCount: 2, postCount: 2 }],
        posts: [
          { seq: 2, agent: 'native-worker', text: '[done] @coordinator ready', mentions: ['coordinator'] },
        ],
        totalPosts: 2,
        postsMode: 'delta',
        deltaBaseSeq: 1,
        lastPostSeq: 2,
      }
      const merged = mergeProjectedDelegatesIntoSwarmSnapshot(parentA, nativeBase, { now: 4000 })
      assert.ok(merged)
      assert.equal(isSwarmSnapshot(merged), true)
      assert.equal(merged.swarmId, 'native-swarm-1')
      assert.equal(merged.phase, 'running') // promoted from starting because gpt-coder is working
      assert.equal(merged.postsMode, 'full')
      assert.equal(merged.deltaBaseSeq, undefined)
      assert.ok(merged.revision > nativeBase.revision)
      assert.equal(merged.members.length, 4)

      const resumedCoder = merged.members.find((m) => m.name === 'gpt-coder')
      assert.equal(resumedCoder?.status, 'working')
      assert.equal(resumedCoder?.stepCount, 3) // 1 + 2 preserved across resume
      assert.equal(resumedCoder?.toolCalls, 2) // 1 + 1 preserved across resume
      assert.equal(resumedCoder?.inputTokens, 1200) // 1000 + 200 preserved across resume

      const failedVerif = merged.members.find((m) => m.name === 'code-reviewer')
      assert.equal(failedVerif?.status, 'stopped')
      assert.equal(failedVerif?.failed, true)
      assert.match(String(failedVerif?.lastError), /lint failed/)

      // Verify post seqs are strictly ascending past native base seq 2 and contain done/error posts
      const seqs = merged.posts.map((p) => p.seq)
      for (let i = 1; i < seqs.length; i += 1) {
        assert.ok(seqs[i]! > seqs[i - 1]!, `expected monotonic seqs: ${seqs.join(',')}`)
      }
      assert.ok(merged.posts.some((p) => p.text.includes('[done] @coordinator') && p.text.includes('swarm/12345678-gpt-coder-1')))
      assert.ok(merged.posts.some((p) => p.text.includes('[error] @coordinator lint failed')))
      assert.ok(notifications >= 6)
    } finally {
      unsub()
    }
  })
})
