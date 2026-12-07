import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  type CronProjectPorts,
  deriveFixedBoardProjectId,
  filterCronJobsForBoard,
  formatCronProjectFailClosedNotice,
  normalizeCronProject,
  originSessionIdFromKey,
  resolveCronFireProject,
  validateFollowSessionBoardProject,
} from '../cronProject.js'
import {
  type CronTaskWebhookHost,
  handleCronApi,
  handleCronItem,
  stampCronProject,
} from '../cronTaskWebhook.js'

const OCV5 = '852859fa-cf1d-481c-96fd-23f2966b8b5f'

describe('normalizeCronProject', () => {
  it('defaults missing fields to follow_session', () => {
    assert.deepEqual(normalizeCronProject({}), {
      projectMode: 'follow_session',
      boardProjectId: null,
    })
  })
})

describe('resolveCronFireProject', () => {
  const ports = {
    async getBoardProject(id: string) {
      if (id === OCV5) return { id, archivedAt: null }
      if (id === 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee') return { id, archivedAt: 9 }
      return null
    },
    async getSessionBoardProject(sessionId: string) {
      return sessionId === 'web-live' ? OCV5 : null
    },
  }

  it('fixed missing/archived fail-closed', async () => {
    const missing = await resolveCronFireProject(
      { id: 'j', schedule: '* * * * *', agent: 'main', prompt: 'p', projectMode: 'fixed' },
      ports,
    )
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.equal(missing.reason, 'fixed_project_missing')
    const archived = await resolveCronFireProject(
      {
        id: 'j',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        projectMode: 'fixed',
        boardProjectId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      },
      ports,
    )
    assert.equal(archived.ok, false)
    if (!archived.ok) assert.equal(archived.reason, 'fixed_project_archived')
  })

  it('follow_session fail-closes when bound board is missing or archived', async () => {
    const missing = await resolveCronFireProject(
      {
        id: 'j',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        resume: 'origin-session',
        sourceSessionKey: 'agent:main:webchat:dm:web-ghost',
      },
      {
        ...ports,
        async getSessionBoardProject() {
          return 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
        },
      },
    )
    assert.equal(missing.ok, false)
    if (!missing.ok) assert.equal(missing.reason, 'follow_project_missing')

    const archived = await resolveCronFireProject(
      {
        id: 'j',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        resume: 'origin-session',
        sourceSessionKey: 'agent:main:webchat:dm:web-arch',
      },
      {
        ...ports,
        async getSessionBoardProject() {
          return 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        },
      },
    )
    assert.equal(archived.ok, false)
    if (!archived.ok) assert.equal(archived.reason, 'follow_project_archived')
  })

  it('follow_session uses current origin bind', async () => {
    const got = await resolveCronFireProject(
      {
        id: 'j',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        resume: 'origin-session',
        sourceSessionKey: 'agent:main:webchat:dm:web-live',
      },
      ports,
    )
    assert.equal(got.ok, true)
    if (got.ok) {
      assert.equal(got.mode, 'follow_session')
      assert.equal(got.boardProjectId, OCV5)
    }
  })

  it('fixed ignores later session moves', async () => {
    const got = await resolveCronFireProject(
      {
        id: 'j',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        projectMode: 'fixed',
        boardProjectId: OCV5,
        sourceSessionKey: 'agent:main:webchat:dm:web-other',
      },
      ports,
    )
    assert.equal(got.ok, true)
    if (got.ok) {
      assert.equal(got.source, 'job_fixed')
      assert.equal(got.boardProjectId, OCV5)
    }
  })
})

describe('filterCronJobsForBoard', () => {
  it('keeps follow_session jobs whose origin currently binds', async () => {
    const ports = {
      async getBoardProject(id: string) {
        return id === OCV5 ? { id, archivedAt: null } : null
      },
      async getSessionBoardProject(sessionId: string) {
        return sessionId === 'web-live' ? OCV5 : null
      },
    }
    const jobs = [
      {
        id: 'follow',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        sourceSessionKey: 'agent:main:webchat:dm:web-live',
      },
      {
        id: 'other',
        schedule: '* * * * *',
        agent: 'main',
        prompt: 'p',
        sourceSessionKey: 'agent:main:webchat:dm:web-other',
      },
    ]
    const got = await filterCronJobsForBoard(jobs, OCV5, ports)
    assert.deepEqual(got.map((j) => j.id), ['follow'])
  })
})

describe('origin + derive', () => {
  it('parses webchat origin peer id', () => {
    assert.equal(
      originSessionIdFromKey('agent:main:webchat:dm:webmt6uqcvnj6p069'),
      'webmt6uqcvnj6p069',
    )
  })
  it('deriveFixed rejects archived', async () => {
    const id = await deriveFixedBoardProjectId(
      {
        async getBoardProject() {
          return { id: OCV5, archivedAt: 1 }
        },
        async getSessionBoardProject() {
          return null
        },
      },
      OCV5,
    )
    assert.equal(id, null)
  })
})

describe('validateFollowSessionBoardProject & formatCronProjectFailClosedNotice (OCV5-1032)', () => {
  const ARCHIVED = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const MISSING = 'bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
  const ports: CronProjectPorts = {
    async getBoardProject(id: string) {
      if (id === OCV5) return { id, archivedAt: null }
      if (id === ARCHIVED) return { id, archivedAt: 1700000000000 }
      return null
    },
    async getSessionBoardProject(sessionId: string) {
      if (sessionId === 'web-live') return OCV5
      if (sessionId === 'web-arch') return ARCHIVED
      if (sessionId === 'web-ghost') return MISSING
      return null
    },
  }

  it('allows unbound or live board sessions and rejects missing/archived boards', async () => {
    assert.deepEqual(await validateFollowSessionBoardProject(ports, undefined), {
      ok: true,
      boardProjectId: null,
    })
    assert.deepEqual(await validateFollowSessionBoardProject(ports, 'web-unbound'), {
      ok: true,
      boardProjectId: null,
    })
    assert.deepEqual(await validateFollowSessionBoardProject(ports, 'web-live'), {
      ok: true,
      boardProjectId: OCV5,
    })

    const archived = await validateFollowSessionBoardProject(ports, 'web-arch')
    assert.equal(archived.ok, false)
    if (!archived.ok) {
      assert.equal(archived.reason, 'follow_project_archived')
      assert.match(archived.error, /已归档/)
    }

    const missing = await validateFollowSessionBoardProject(ports, 'web-ghost')
    assert.equal(missing.ok, false)
    if (!missing.ok) {
      assert.equal(missing.reason, 'follow_project_missing')
      assert.match(missing.error, /不存在/)
    }
  })

  it('formats actionable Chinese notices for all 4 fail-closed reasons (oneshot & recurring)', () => {
    const job = { id: 'remind-1', label: '巡检回调', oneshot: false }
    assert.match(
      formatCronProjectFailClosedNotice(job, 'follow_project_archived', false),
      /巡检回调.*已归档.*重新创建/,
    )
    assert.match(
      formatCronProjectFailClosedNotice(job, 'follow_project_archived', true),
      /巡检回调.*已归档.*已自动停用/,
    )
    assert.match(
      formatCronProjectFailClosedNotice(job, 'follow_project_missing', true),
      /巡检回调.*不存在.*已自动停用/,
    )
    assert.match(
      formatCronProjectFailClosedNotice(job, 'fixed_project_archived', true),
      /巡检回调.*已归档.*已自动停用/,
    )
    assert.match(
      formatCronProjectFailClosedNotice(job, 'fixed_project_missing', false),
      /巡检回调.*不存在.*重新创建/,
    )
  })

  it('POST /api/cron & PUT /api/cron/:id reject follow_session origin jobs bound to archived/missing boards with HTTP 400', async () => {
    const errors: Array<{ status: number; message: string }> = []
    const created: unknown[] = []
    const updated: Array<{ id: string; patch: unknown }> = []

    const makeHost = (
      bodyObj: Record<string, unknown>,
      existingJobs: Array<Record<string, unknown>> = [],
    ): CronTaskWebhookHost => {
      const host = {
        cron: {
          addJob: async (job: unknown) => {
            created.push(job)
          },
          updateJob: async (id: string, patch: unknown) => {
            updated.push({ id, patch })
            return true
          },
          listJobsWithMeta: async () => existingJobs,
        },
        sessions: {
          getByKey: (key: string) => (key.includes(':webchat:dm:') ? { userId: 'u1' } : undefined),
        },
        cronProjectPorts: () => ports,
        stampCronProject(
          parsed: { projectMode?: unknown; boardProjectId?: unknown },
          peerId?: string,
        ) {
          return stampCronProject.call(host as unknown as CronTaskWebhookHost, parsed, peerId)
        },
        readBody: async () => JSON.stringify(bodyObj),
        sendError: (_res: unknown, status: number, message: string) => {
          errors.push({ status, message })
        },
        sendJson: () => {},
      }
      return host as unknown as CronTaskWebhookHost
    }

    // 1. POST origin-session bound to archived board -> 400, not added
    await handleCronApi.call(
      makeHost({
        schedule: '40 21 * * *',
        prompt: 'check progress',
        oneshot: true,
        resume: 'origin-session',
        originSessionKey: 'agent:main:webchat:dm:web-arch',
      }),
      { method: 'POST', url: '/api/cron' } as any,
      {} as any,
    )
    assert.equal(created.length, 0)
    assert.equal(errors.at(-1)?.status, 400)
    assert.match(errors.at(-1)?.message ?? '', /已归档/)

    // 2. POST origin-session bound to missing board -> 400, not added
    await handleCronApi.call(
      makeHost({
        schedule: '40 21 * * *',
        prompt: 'check progress',
        oneshot: true,
        resume: 'origin-session',
        originSessionKey: 'agent:main:webchat:dm:web-ghost',
      }),
      { method: 'POST', url: '/api/cron' } as any,
      {} as any,
    )
    assert.equal(created.length, 0)
    assert.equal(errors.at(-1)?.status, 400)
    assert.match(errors.at(-1)?.message ?? '', /不存在/)

    // 3. POST origin-session bound to live board -> 201, added
    await handleCronApi.call(
      makeHost({
        schedule: '40 21 * * *',
        prompt: 'check progress',
        oneshot: true,
        resume: 'origin-session',
        originSessionKey: 'agent:main:webchat:dm:web-live',
      }),
      { method: 'POST', url: '/api/cron' } as any,
      {} as any,
    )
    assert.equal(created.length, 1)

    // 4. POST origin-session unbound -> 201, added
    await handleCronApi.call(
      makeHost({
        schedule: '40 21 * * *',
        prompt: 'check progress',
        oneshot: true,
        resume: 'origin-session',
        originSessionKey: 'agent:main:webchat:dm:web-unbound',
      }),
      { method: 'POST', url: '/api/cron' } as any,
      {} as any,
    )
    assert.equal(created.length, 2)

    const archivedFollowJob = {
      id: 'remind-arch-follow',
      schedule: '*/15 * * * *',
      agent: 'main',
      prompt: 'follow up',
      enabled: false,
      oneshot: false,
      resume: 'origin-session',
      sourceSessionKey: 'agent:main:webchat:dm:web-arch',
      projectMode: 'follow_session',
      boardProjectId: null,
    }

    // 5. PUT switching/saving projectMode=follow_session on archived board -> 400
    await handleCronItem.call(
      makeHost({ projectMode: 'follow_session' }, [archivedFollowJob]),
      { method: 'PUT', url: '/api/cron/remind-arch-follow' } as any,
      {} as any,
      'remind-arch-follow',
    )
    assert.equal(updated.length, 0)
    assert.equal(errors.at(-1)?.status, 400)
    assert.match(errors.at(-1)?.message ?? '', /已归档/)

    // 6. PUT re-enabling disabled job whose bound board is still archived -> 400
    await handleCronItem.call(
      makeHost({ enabled: true }, [archivedFollowJob]),
      { method: 'PUT', url: '/api/cron/remind-arch-follow' } as any,
      {} as any,
      'remind-arch-follow',
    )
    assert.equal(updated.length, 0)
    assert.equal(errors.at(-1)?.status, 400)
    assert.match(errors.at(-1)?.message ?? '', /已归档/)

    // 7. PUT disabling a job on an archived board is allowed
    await handleCronItem.call(
      makeHost({ enabled: false }, [{ ...archivedFollowJob, enabled: true }]),
      { method: 'PUT', url: '/api/cron/remind-arch-follow' } as any,
      {} as any,
      'remind-arch-follow',
    )
    assert.equal(updated.length, 1)
  })
})
