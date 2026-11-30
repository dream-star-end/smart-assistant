/**
 * Unit tests for Remote Swarm `read_board({ seqs })` O(1) lookup & schema parity (OCV5-945).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/remoteSwarmSeqs.test.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { RemoteSwarmRuntime } from '../remoteSwarmRuntime.js'
import { DEFAULT_READ_BOARD_MAX_BYTES, MAX_READ_BOARD_SEQS } from '../remoteSwarmTools.js'

describe('OCV5-945: Remote Swarm read_board({ seqs }) O(1) lookup & non-advancing cursor', () => {
  it('exposes seqs (array of numbers, maxItems 50) in mcp-memory REMOTE_SWARM_TOOLS read_board schema', async () => {
    const toolDefsUrl = new URL('../../../mcp-memory/src/toolDefs.ts', import.meta.url).href
    const { REMOTE_SWARM_TOOLS } = (await import(toolDefsUrl)) as {
      REMOTE_SWARM_TOOLS: Array<{ name: string; inputSchema: { properties: Record<string, any> } }>
    }
    const readTool = REMOTE_SWARM_TOOLS.find((t) => t.name === 'read_board')
    assert.ok(readTool)
    const props = readTool.inputSchema.properties
    assert.equal(props.seqs?.type, 'array')
    assert.equal(props.seqs?.items?.type, 'number')
    assert.equal(props.seqs?.maxItems, 50)
  })

  it('fetches deduplicated ascending positive seqs (up to 50) without advancing last_read_seq and caps total payload <= 32KB', async () => {
    const agyRoot = mkdtempSync(path.join(tmpdir(), 'oc-remote-seqs-'))
    const wsDir = mkdtempSync(path.join(tmpdir(), 'oc-remote-seqs-ws-'))
    const rt = new RemoteSwarmRuntime({ rootBase: agyRoot })
    rt.setExecutor({
      runWorkerTurn: async () => ({ text: 'ok' }),
      releaseWorkerSession: async () => ({ released: true, state: 'released' }),
    })
    const sessionKey = 'agent:main:webchat:dm:remote-seqs-test'
    try {
      rt.registerSession({
        sessionKey,
        model: 'antigravity-gemini-4-neon-remote',
        workspaceCwd: wsDir,
      })
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'channel', op: 'create', channel: 'impl', topic: 'implementation' },
      })
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'worker-a', brief: 'slice A' },
      })
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'swarm',
        args: { action: 'add', name: 'verifier', brief: 'verify slices' },
      })
      // Let initial async `add` turns settle before capturing `ackBefore` and appending s0..s5
      const loc = rt.getActiveSwarmLocation(sessionKey)!
      const settleDeadline = Date.now() + 2_000
      while (Date.now() < settleDeadline) {
        const snap = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
          members: Record<string, { status?: string; last_read_seq?: number }>
        }
        const w = snap.members['worker-a']
        const v = snap.members.verifier
        if (w?.status === 'waiting' && v?.status === 'waiting' && (v.last_read_seq ?? 0) >= 3) break
        await new Promise((r) => setTimeout(r, 20))
      }

      // Append 6 posts across main and #impl and capture their exact assigned seqs
      const postedSeqs: number[] = []
      for (let i = 0; i < 6; i += 1) {
        const res = (await rt.handleToolCall({
          sessionKey,
          callerMember: 'worker-a',
          tool: 'post_message',
          args: {
            channel: i % 2 === 1 ? 'impl' : 'main',
            text: `阶段结论贴 #${i}: module-${i} 单测全绿`,
          },
        })) as { seq: number }
        postedSeqs.push(res.seq)
      }
      const [s0, s1, , , s4, s5] = postedSeqs as [number, number, number, number, number, number]

      const rosterBefore = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { last_read_seq?: number }>
      }
      const ackBefore = rosterBefore.members.verifier?.last_read_seq ?? 0

      // 1. Out-of-order, duplicate, invalid (-1, 0, 2.5), and missing (999) seqs -> deduplicated ascending, missing omitted
      const seqRes = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'verifier',
        tool: 'read_board',
        args: { seqs: [s4, s1, s4, 0, -3, 2.5, 999, s0] },
      })) as {
        ok: boolean
        head_seq: number
        seqs: number[]
        posts: Array<{ seq: number; text: string; channel: string }>
        total_matching: number
      }
      assert.equal(seqRes.ok, true)
      assert.ok(seqRes.head_seq >= s5)
      assert.deepEqual(seqRes.seqs, [s0, s1, s4, 999])
      assert.deepEqual(
        seqRes.posts.map((p) => p.seq),
        [s0, s1, s4],
      )
      assert.equal(seqRes.total_matching, 3)

      // 2. CRITICAL: `last_read_seq` MUST NOT be mutated or advanced by `read_board({ seqs })`!
      const rosterAfter = JSON.parse(readFileSync(path.join(loc.swarmDir, 'members.json'), 'utf8')) as {
        members: Record<string, { last_read_seq?: number }>
      }
      assert.equal(
        rosterAfter.members.verifier?.last_read_seq ?? 0,
        ackBefore,
        'read_board({ seqs }) must never advance last_read_seq',
      )

      // Subsequent `since` read from ackBefore still receives all unread main posts without skipping s0 or s4!
      const sinceRes = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'verifier',
        tool: 'read_board',
        args: { since: ackBefore },
      })) as { posts: Array<{ seq: number }> }
      assert.ok(sinceRes.posts.some((p) => p.seq === s0))
      assert.ok(sinceRes.posts.some((p) => p.seq === s4))

      // 3. >50 seqs capped to 50 items & >32KB response strictly bounded to <= 32KB even if max_bytes=131072
      const largeChunk = '大数据负载验证_UTF8中文块_'.repeat(900) // ~22KB UTF-8 per post
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'worker-a',
        tool: 'post_message',
        args: { text: `大贴A ${largeChunk}` },
      })
      await rt.handleToolCall({
        sessionKey,
        callerMember: 'worker-a',
        tool: 'post_message',
        args: { text: `大贴B ${largeChunk}` },
      })

      const manySeqs = Array.from({ length: 65 }, (_, idx) => idx + 1)
      const cappedRes = (await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'read_board',
        args: { seqs: manySeqs, max_bytes: 131_072 },
      })) as Record<string, unknown>
      assert.equal((cappedRes.seqs as number[]).length, MAX_READ_BOARD_SEQS)
      assert.equal(cappedRes.max_bytes, DEFAULT_READ_BOARD_MAX_BYTES)
      assert.equal(cappedRes.truncated, true)
      const totalResponseBytes = Buffer.byteLength(JSON.stringify(cappedRes), 'utf8')
      assert.ok(
        totalResponseBytes <= DEFAULT_READ_BOARD_MAX_BYTES,
        `serialized response (${totalResponseBytes}B) must stay <= 32KB (${DEFAULT_READ_BOARD_MAX_BYTES}B)`,
      )

      // Single post exceeding 32KB on its own is safely truncated to fit <= 32KB
      const hugeSeq = (seqRes.head_seq ?? 10) + 10
      const hugeSingleLine = `${JSON.stringify({
        seq: hugeSeq,
        agent: 'worker-a',
        channel: 'main',
        text: '超单贴32KB_'.repeat(3000),
        time: '2026-11-29T22:00:00Z',
      })}\n`
      writeFileSync(path.join(loc.swarmDir, 'board.jsonl'), readFileSync(path.join(loc.swarmDir, 'board.jsonl'), 'utf8') + hugeSingleLine)
      const singleHugeRes = await rt.handleToolCall({
        sessionKey,
        callerMember: 'coordinator',
        tool: 'read_board',
        args: { seqs: [hugeSeq] },
      })
      assert.equal(singleHugeRes.byte_budget_hit, true)
      assert.ok(Buffer.byteLength(JSON.stringify(singleHugeRes), 'utf8') <= DEFAULT_READ_BOARD_MAX_BYTES)

      // 4. Symlinked board.jsonl fails closed
      const outsideDir = mkdtempSync(path.join(tmpdir(), 'oc-remote-seqs-out-'))
      try {
        const evilPath = path.join(outsideDir, 'evil.jsonl')
        writeFileSync(evilPath, '')
        rmSync(path.join(loc.swarmDir, 'board.jsonl'))
        symlinkSync(evilPath, path.join(loc.swarmDir, 'board.jsonl'))
        await assert.rejects(
          () =>
            rt.handleToolCall({
              sessionKey,
              callerMember: 'coordinator',
              tool: 'read_board',
              args: { seqs: [1] },
            }),
          /SWARM_BOARD_SYMLINK_REJECTED/,
        )
      } finally {
        mkdirSync(loc.swarmDir, { recursive: true })
        rmSync(outsideDir, { recursive: true, force: true })
      }
    } finally {
      await rt.shutdownAll()
      rmSync(agyRoot, { recursive: true, force: true })
      rmSync(wsDir, { recursive: true, force: true })
    }
  })
})
