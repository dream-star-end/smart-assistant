/**
 * Gateway skillHandlers regression tests:
 *  - P0-1: PUT /api/skills/:name { agentIds: [] } disables a writable skill and reads back as []
 *  - P0-4: _handleSkillTrainStart & _handleSkillTrainMerge reject read-only (hub) skills with 403
 *
 * Run:
 *   npx tsx --test packages/gateway/src/__tests__/skillHandlers.test.ts
 */
import * as assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

const home = await mkdtemp(join(tmpdir(), 'oc-gw-skill-handlers-'))
process.env.OPENCLAUDE_HOME = home

const { marketplaceArtifactHash, paths, syncMarketplaceHub } = await import('@openclaude/storage')
const {
  _handleSkillTrainMerge,
  _handleSkillTrainStart,
  _skillAutoRegressionTick,
  handleUserSkillItem,
  handleUserSkillsList,
  validateSkillAgentScopeInput,
} = await import('../skillHandlers.js')

function mockHost(bodyPayload?: unknown) {
  let statusCode = 0
  let responseBody: unknown = null
  const host = {
    syncMarketplaceHubForManagement: async () => {},
    getUserId: () => 'u1',
    _getAgentsConfigUserView: async () => ({
      agents: [{ id: 'main' }, { id: 'office' }],
      routes: [],
      default: 'main',
    }),
    validateSkillAgentScopeInput(input: unknown) {
      return validateSkillAgentScopeInput.call(this as never, input)
    },
    readJsonBody: async () => bodyPayload ?? {},
    sendJson: (_res: ServerResponse, status: number, payload: unknown) => {
      statusCode = status
      responseBody = payload
    },
    sendError: (_res: ServerResponse, status: number, message: string) => {
      statusCode = status
      responseBody = { error: message }
    },
  }
  return {
    host,
    result: () => ({ status: statusCode, body: responseBody }),
  }
}

describe('handleUserSkillItem PUT { agentIds: [] } disable/enable flow (P0-1)', () => {
  it('accepts empty agentIds [] to disable a self-authored skill and re-enables cleanly', async () => {
    const skillDir = join(paths.sharedSkillsDir, 'my-toggle-skill')
    await mkdir(skillDir, { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: my-toggle-skill\ndescription: "toggle demo"\n---\n\n# Toggle\n',
      'utf-8',
    )

    // 1) Disable with { agentIds: [] }
    const hDisable = mockHost({ agentIds: [] })
    await handleUserSkillItem.call(
      hDisable.host as never,
      { method: 'PUT', url: '/api/skills/my-toggle-skill' } as IncomingMessage,
      {} as ServerResponse,
      'my-toggle-skill',
    )
    assert.equal(hDisable.result().status, 200)
    assert.deepEqual(hDisable.result().body, { ok: true })

    // 2) GET reads back agentIds: [] (not ["main"])
    const hGet1 = mockHost()
    await handleUserSkillItem.call(
      hGet1.host as never,
      { method: 'GET', url: '/api/skills/my-toggle-skill' } as IncomingMessage,
      {} as ServerResponse,
      'my-toggle-skill',
    )
    assert.equal(hGet1.result().status, 200)
    assert.deepEqual((hGet1.result().body as { skill: { agentIds: string[] } }).skill.agentIds, [])

    // 3) Re-enable with { agentIds: ['main'] }
    const hEnable = mockHost({ agentIds: ['main'] })
    await handleUserSkillItem.call(
      hEnable.host as never,
      { method: 'PUT', url: '/api/skills/my-toggle-skill' } as IncomingMessage,
      {} as ServerResponse,
      'my-toggle-skill',
    )
    assert.equal(hEnable.result().status, 200)

    const hGet2 = mockHost()
    await handleUserSkillItem.call(
      hGet2.host as never,
      { method: 'GET', url: '/api/skills/my-toggle-skill' } as IncomingMessage,
      {} as ServerResponse,
      'my-toggle-skill',
    )
    assert.equal(hGet2.result().status, 200)
    assert.deepEqual((hGet2.result().body as { skill: { agentIds: string[] } }).skill.agentIds, [
      'main',
    ])
  })
})

describe('skill training writable guards (P0-4)', () => {
  it('_handleSkillTrainStart returns 403 for read-only hub skills without starting a job', async () => {
    const hubSkillDir = join(paths.hubDir, 'skills', 'hub-ro-skill')
    await mkdir(hubSkillDir, { recursive: true })
    await writeFile(
      join(hubSkillDir, 'SKILL.md'),
      '---\nname: hub-ro-skill\ndescription: "readonly hub skill"\n---\n\n# Hub\n',
      'utf-8',
    )

    let jobCreated = false
    const h = mockHost({})
    Object.assign(h.host, {
      skillTrainJobs: {
        canStart: () => {
          jobCreated = true
          return { ok: true }
        },
      },
    })

    await _handleSkillTrainStart.call(
      h.host as never,
      { method: 'POST', url: '/api/skills/hub-ro-skill/train' } as IncomingMessage,
      {} as ServerResponse,
      'hub-ro-skill',
    )
    assert.equal(h.result().status, 403)
    assert.deepEqual(h.result().body, { error: 'skill is read-only' })
    assert.equal(jobCreated, false)
  })

  it('_handleSkillTrainMerge returns 403 for read-only hub skills and does not create a shared shadow', async () => {
    const hubSkillDir = join(paths.hubDir, 'skills', 'hub-merge-ro')
    await mkdir(hubSkillDir, { recursive: true })
    await writeFile(
      join(hubSkillDir, 'SKILL.md'),
      '---\nname: hub-merge-ro\ndescription: "readonly hub skill"\n---\n\n# Hub\n',
      'utf-8',
    )

    let deletedDraft = false
    const h = mockHost({})
    Object.assign(h.host, {
      _ownedTrainRun: () => ({ runId: 'run-ro', userId: 'u1', status: 'diff_ready' }),
      skillDrafts: {
        listDrafts: async () => [{ name: 'hub-merge-ro', op: 'update' }],
        readDraft: async () => ({
          record: { op: 'update' },
          meta: { name: 'hub-merge-ro', description: 'hijacked' },
          body: '# Hijacked',
        }),
        deleteDraft: async () => {
          deletedDraft = true
        },
      },
      skillTrainJobs: {
        setStatus: async () => {},
        forget: () => {},
      },
    })

    await _handleSkillTrainMerge.call(
      h.host as never,
      { method: 'POST', url: '/api/skill-training/run-ro/merge' } as IncomingMessage,
      {} as ServerResponse,
      'run-ro',
    )
    assert.equal(h.result().status, 403)
    assert.deepEqual(h.result().body, { error: 'skill is read-only' })
    assert.equal(deletedDraft, false)
    assert.equal(existsSync(join(paths.sharedSkillsDir, 'hub-merge-ro', 'SKILL.md')), false)
  })
})

describe('handleUserSkillsList ?sync=1 force hub cleanup on uninstall (Wave 2A)', () => {
  it('bypasses sync TTL and removes uninstalled hub skill directory from container disk', async () => {
    const rawMd = '---\nname: hub-uninstall-sync\ndescription: "hub skill to uninstall"\n---\n\n# Hub Sync\n'
    let installedSkills: Array<{
      slug: string
      version: string
      rawSkillMd: string
      artifactHash: string
      agentIds: string[]
    }> = [
      {
        slug: 'hub-uninstall-sync',
        version: '1.0.0',
        rawSkillMd: rawMd,
        artifactHash: marketplaceArtifactHash(rawMd),
        agentIds: ['main'],
      },
    ]

    const srv = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ skills: installedSkills, agents: [] }))
    })
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const { port } = srv.address() as AddressInfo
    const prevBase = process.env.OPENCLAUDE_V3_MASTER_BASE_URL
    const prevToken = process.env.OPENCLAUDE_V3_CONTAINER_TOKEN
    process.env.OPENCLAUDE_V3_MASTER_BASE_URL = `http://127.0.0.1:${port}`
    process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = 'test-container-token'

    try {
      // 1) Initial sync materializes hub skill on disk and warms the 5s SYNC_TTL_MS cache
      await syncMarketplaceHub({ force: true })
      const hubSkillPath = join(paths.hubDir, 'skills', 'hub-uninstall-sync', 'SKILL.md')
      assert.equal(existsSync(hubSkillPath), true)

      // 2) Master records uninstall immediately (<5s later)
      installedSkills = []

      // 3) GET /api/skills?sync=1 forces hub reconcile, removes disk residue, and omits skill from list
      const h = mockHost()
      await handleUserSkillsList.call(
        h.host as never,
        { method: 'GET', url: '/api/skills?sync=1' } as IncomingMessage,
        {} as ServerResponse,
      )
      assert.equal(h.result().status, 200)
      assert.equal(existsSync(hubSkillPath), false)
      const list = (h.result().body as { skills: Array<{ name: string }> }).skills
      assert.equal(
        list.some((s) => s.name === 'hub-uninstall-sync'),
        false,
      )
    } finally {
      if (prevBase === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_MASTER_BASE_URL')
      else process.env.OPENCLAUDE_V3_MASTER_BASE_URL = prevBase
      if (prevToken === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_V3_CONTAINER_TOKEN')
      else process.env.OPENCLAUDE_V3_CONTAINER_TOKEN = prevToken
      await new Promise<void>((resolve) => srv.close(() => resolve()))
    }
  })
})

describe('auto-regression notice path wording (P1-8)', () => {
  it('points regression notices to 工作台 → 技能 instead of 管理中心', async () => {
    const skillDir = join(paths.sharedSkillsDir, 'reg-notice-skill')
    await mkdir(join(skillDir, 'evals'), { recursive: true })
    await writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: reg-notice-skill\ndescription: "regression notice test"\n---\n\n# Reg\n',
      'utf-8',
    )
    await writeFile(
      join(skillDir, 'evals', 'evals.json'),
      JSON.stringify({
        version: 1,
        autoRegression: true,
        cases: [{ id: 'c1', prompt: 'run check', assertions: ['passes'] }],
      }),
      'utf-8',
    )

    const notices: Array<{ text: string; id?: string }> = []
    const host = {
      log: { warn: () => {} },
      skillEvalJobs: {
        canStart: () => ({ ok: true }),
        create: async () => ({
          runId: 'reg-run-1',
          skillName: 'reg-notice-skill',
          userId: 'default',
          mode: 'baseline',
          model: 'test',
          cases: [],
          status: 'failed',
          error: 'mock regression fail',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 1 },
          benchmark: null,
        }),
        finish: async () => {},
      },
      _runSkillEval: async () => {},
      cron: {
        deliverNotice: async (text: string, opts: { id?: string }) => {
          notices.push({ text, id: opts.id })
        },
      },
    }

    await _skillAutoRegressionTick.call(host as never, 1)
    assert.equal(notices.length, 1)
    assert.equal(notices[0].id, 'skill-regression-reg-notice-skill')
    assert.match(notices[0].text, /工作台 → 技能 → 该技能 → 训练优化/)
    assert.match(notices[0].text, /工作台 → 技能 → 评测/)
    assert.doesNotMatch(notices[0].text, /管理中心/)
  })
})


describe('reviewed training uses the pinned base', () => {
  it('retains a stale draft for review; only a matching proposal consumes its draft and closes the run', async () => {
    const { buildUserSkillStore, SkillDraftStore } = await import('@openclaude/storage')
    const store = buildUserSkillStore()
    const drafts = new SkillDraftStore()
    const name = 'review-gateway'
    const meta = { name, description: 'orders' }
    assert.ok((await store.save(meta, 'stable')).ok)
    const statuses: string[] = []
    const run = async (runId: string, change: boolean) => {
      const baseSkill = await store.view(name)
      assert.ok(baseSkill && typeof baseSkill !== 'string')
      assert.ok((await drafts.writeDraft({ runId, baseSkill, meta, body: 'updated' })).ok)
      if (change) await store.save(meta, 'manual')
      const h = mockHost({ name })
      Object.assign(h.host, {
        _ownedTrainRun: () => ({ runId, userId: 'u1', status: 'diff_ready' }),
        skillDrafts: drafts,
        skillTrainJobs: {
          setStatus: async (id: string, status: string) => { statuses.push(id + ':' + status) },
          forget: () => {},
        },
      })
      await _handleSkillTrainMerge.call(h.host as never, { method: 'POST' } as IncomingMessage, {} as ServerResponse, runId)
      assert.equal(h.result().status, 200)
      const result = h.result().body as { ok: boolean; results: Array<{ ok: boolean }> }
      assert.equal(result.ok, !change)
      assert.equal(result.results[0]?.ok, !change)
      const current = await store.view(name)
      assert.ok(current && typeof current !== 'string')
      assert.equal(current.body.trim(), change ? 'manual' : 'updated')
      assert.equal(Boolean(await drafts.readDraft(runId, name)), change)
    }
    await run('stale', true)
    await run('accepted', false)
    assert.deepEqual(statuses, ['accepted:merged'])
  })
})
