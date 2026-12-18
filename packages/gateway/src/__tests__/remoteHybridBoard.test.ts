import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SWARM_MAX_MEMBERS, type SwarmSnapshot } from '@openclaude/protocol'
import {
  clearProjectedDelegatesForParent, finishProjectedDelegateMember, markParentSessionSwarmActive,
  mergeProjectedDelegatesIntoSwarmSnapshot, startProjectedDelegateMember, updateProjectedDelegateActivity,
} from '../delegate/swarmProjection.js'
import { readAntigravitySwarmSnapshot, readAntigravitySwarmSnapshotAsync } from '../engine/antigravity/swarmSnapshotReader.js'
import type { TurnToolEntry } from '../engine/engineEvents.js'
import { createRemoteSwarmBoardBridge } from '../remotePool/remoteSwarmBridge.js'
import { remoteSwarmLocationForSession } from '../remoteSwarm/types.js'
import type { RosterFile, RosterMemberRecord } from '../remoteSwarmLocks.js'
import { executeSwarmAddAction, type RemoteSwarmToolHost } from '../remoteSwarmTools.js'

const model = 'antigravity-gemini-4-neon-remote'
function member(killed = false): RosterMemberRecord {
  return {
    role: 'worker', model, phase: killed ? 'KILLED' : 'RUNNING', killed, conversation_id: randomUUID(),
    channels: ['main'], wake_mode: 'mentions', wait_since: 0, last_read_seq: 0,
  }
}

function roster(swarmId: string): RosterFile {
  const members: RosterFile['members'] = {
    coordinator: { ...member(), role: 'coordinator', conversation_id: swarmId },
  }
  for (let i = 1; i < SWARM_MAX_MEMBERS; i++) members['old-' + i] = member(true)
  return { runtime: 'remote', title: '跨家族协作', members, channels: { main: {} } }
}

function fixture(sessionKey: string, engine = 'antigravity') {
  const toolsById = new Map<string, TurnToolEntry>()
  const snaps: SwarmSnapshot[] = []
  const blocks = new Set<string>()
  const bridge = createRemoteSwarmBoardBridge({
    sessionKey, coordinatorModel: model, authorityEngine: engine, turnNumber: 1, startedAtMs: Date.now(),
    effortLevel: undefined, availableRemoteSwarmModels: [model], toolsById,
    pathExists: existsSync, nextOrdinal: () => 1, isFinalized: () => false,
    isCancelledOrInterrupted: () => false, onActivity() {},
    onEvent(event) {
      if (event.kind !== 'block' || event.block.kind !== 'swarm_snapshot') return
      snaps.push(event.block.snapshot)
      blocks.add(event.block.blockId)
    },
  })
  return { bridge, snaps, blocks, toolsById }
}

test('OCV5-1366 remote: queued/running, 31 archived + 4 delegates, live native update, durable single board', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'hybrid-remote-'))
  const prev = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = home
  const key = 'agent:main:webchat:dm:' + randomUUID()
  const loc = remoteSwarmLocationForSession(key)
  const { bridge, snaps, blocks, toolsById } = fixture(key)
  t.after(async () => {
    bridge.finalizeOnTurnEnd(false)
    clearProjectedDelegatesForParent(key)
    if (prev == null) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = prev
    await rm(home, { recursive: true, force: true })
  })
  const spec = { parentSessionKey: key, targetAgentId: 'main', goal: '实现', model: 'gpt-6.3-astra' }
  assert.equal(startProjectedDelegateMember({ ...spec, runId: 'ordinary' }), null)
  markParentSessionSwarmActive(key, true)
  for (let i = 0; i < 4; i++) {
    startProjectedDelegateMember({ ...spec, runId: 'r' + i, jobId: 'j' + i, queued: i > 1 })
  }
  assert.equal(snaps.at(-1)?.members.filter((m) => m.delegateState === 'queued').length, 2)
  assert.equal(snaps[0]?.members[0]?.model, model)
  assert.equal(snaps[0]?.swarmId, loc.swarmId)
  await mkdir(loc.swarmDir, { recursive: true })
  await writeFile(join(loc.swarmDir, 'members.json'), JSON.stringify(roster(loc.swarmId)))
  await writeFile(join(loc.swarmDir, 'board.jsonl'), JSON.stringify({
    seq: 1, agent: 'coordinator', text: '原生进度', channel: 'main', time: new Date().toISOString(),
  }) + '\n')
  bridge.kickIfSwarmTool('swarm')
  await new Promise<void>((resolve, reject) => {
    const deadline = Date.now() + 5000
    const wait = () => {
      if (snaps.at(-1)?.members.length === 36) return resolve()
      if (Date.now() > deadline) return reject(new Error('native roster not merged'))
      setTimeout(wait, 25)
    }
    wait()
  })
  for (const i of [2, 3]) startProjectedDelegateMember({ ...spec, runId: 'r' + i, jobId: 'j' + i })
  const mixed = snaps.at(-1)!
  assert.equal(mixed.members.filter((m) => m.delegateState === 'running').length, 4)
  assert.equal(mixed.posts.filter((p) => p.kind === 'brief').length, 4)
  updateProjectedDelegateActivity({ parentSessionKey: key, runId: 'r2', activity: '进行中', stepIncrement: 1, now: Date.now() + 600 })
  assert.equal(snaps.at(-1)?.members.find((m) => m.delegateJobId === 'j2')?.stepCount, 1)
  for (let i = 0; i < 4; i++) finishProjectedDelegateMember({
    parentSessionKey: key, runId: 'r' + i, ok: i !== 3, output: '已验证', error: i === 3 ? '测试失败' : undefined, tokensOut: 123,
  })
  bridge.commitTerminal('completed', { readDisk: true, emitEvent: true })
  bridge.finalizeOnTurnEnd(false)
  const final = snaps.at(-1)!
  assert.equal(final.phase, 'completed')
  assert.equal(final.members.filter((m) => m.delegateState === 'completed').length, 3)
  assert.equal(final.members.find((m) => m.delegateRunId === 'r3')?.failed, true)
  assert.equal(final.members.find((m) => m.delegateRunId === 'r1')?.outputTokens, 123)
  assert.equal(final.posts.length, 9)
  assert.equal(blocks.size, 1)
  assert.ok(snaps.every((s, i) => !i || s.revision > snaps[i - 1]!.revision))
  assert.equal(toolsById.size, 1)
  const saved = [...toolsById.values()][0]!.inputJson as { snapshot: SwarmSnapshot }
  assert.equal(saved.snapshot.members.filter((m) => m.delegateRunId).length, 4)
  startProjectedDelegateMember({ ...spec, runId: 'after' })
  assert.equal(snaps.at(-1), final)
})

test('OCV5-1366 capacity: both add locks and both readers exclude archived seats, not parked seats', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'roster-capacity-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const location = remoteSwarmLocationForSession('capacity', root)
  const state = roster(location.swarmId)
  await mkdir(location.swarmDir, { recursive: true })
  const host: RemoteSwarmToolHost = {
    location, model, workspaceCwd: root, isWorkerRunning: () => false, getInterruptGeneration: () => 0,
    isSessionStopped: () => false, readRoster: async () => state, mutateRoster: async (fn) => fn(state),
    appendBoardPost: async ({ agent, text }) => ({ agent, text, seq: 1, channel: 'main', time: new Date().toISOString() }),
  }
  await executeSwarmAddAction(host, 'coordinator', { name: 'new-worker', brief: 'work' })
  await writeFile(join(location.swarmDir, 'members.json'), JSON.stringify(state))
  const opts = { brainDir: location.brainDir, conversationId: location.swarmId, phase: 'running' as const, revision: 1 }
  for (const snap of [readAntigravitySwarmSnapshot(opts), await readAntigravitySwarmSnapshotAsync(opts)]) {
    assert.ok(snap)
    assert.ok(snap.members.some((m) => m.name === 'new-worker'))
    assert.equal(snap.members.filter((m) => m.status === 'killed').length, 31)
  }
  for (let i = 2; i < SWARM_MAX_MEMBERS; i++) state.members['park-' + i] = { ...member(), phase: 'WAITING' }
  await assert.rejects(executeSwarmAddAction(host, 'coordinator', { name: 'extra', brief: 'work' }), /SWARM_MEMBER_LIMIT_REACHED/)
})

test('OCV5-1366 remote bridge isolates other engines and children; only admitted live runs survive history pressure', () => {
  for (const [key, engine] of [['test-other', 'codex'], ['agent:main:swarm:child', 'antigravity']] as const) {
    const { bridge, snaps, toolsById } = fixture(key, engine)
    const spec = { parentSessionKey: key, targetAgentId: 'main', goal: 'test' }
    markParentSessionSwarmActive(key, true)
    try {
      for (let i = 0; i < 38; i++) {
        const runId = 'r' + i
        startProjectedDelegateMember({ ...spec, runId })
        if (i < 37) finishProjectedDelegateMember({ ...spec, runId, ok: true })
      }
      const mixed = mergeProjectedDelegatesIntoSwarmSnapshot(key, null)!
      assert.ok(mixed.members.some((m) => m.delegateRunId === 'r37'))
      assert.equal(mixed.members.length, SWARM_MAX_MEMBERS + 2)
      bridge.commitTerminal('interrupted', { emitEvent: true, readDisk: false })
      assert.equal(toolsById.size, 0)
      assert.equal(snaps.length, 0)
    } finally {
      bridge.finalizeOnTurnEnd(false)
      clearProjectedDelegatesForParent(key)
    }
  }
})
