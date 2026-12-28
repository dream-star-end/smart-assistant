/**
 * Static regression tests for the memdir memory API glue in `server.ts`.
 *
 * 运行时路由测试要构造完整 Gateway(config / channel factories / commercial hooks +
 * storage MemoryDir),成本高且被 storage 就绪与否耦合。这里沿用 wechatBindingRoutes
 * 的做法:把 server.ts 当文本抽方法体,只锁「改造后必须成立」的契约:
 *   - user 目标底层换 userProfile,响应结构不变;
 *   - memory 目标 GET 返 {kind:'index', text, files, version} 且 GET 前 ensureMigrated;
 *   - PUT memory → 410 gone;
 *   - files/:file 子路由 CRUD + 文件名双保险(basename + MEMORY_FILE_RE)+ 409 结构对齐 user;
 *   - dispatch 注册了 files/:file。
 *
 * 跑法:npx tsx --test packages/gateway/src/__tests__/memoryRoutes.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { createMemoryDirForAgentDir } from '@openclaude/storage'
import { AGENT_ROUTES, type AgentRoutesIo } from '../routes/agents.js'
import { dispatchRoutes } from '../routes/routeTable.js'
import { handleAutoDreamReport, type AgentHandlersHost } from '../agentHandlers.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
installMemoryControlsPort()
import {
  deriveMemoryDescription,
  ensureMemoryContentDescription,
} from '../agentHandlers.js'
import {
  handleAgentContextHealth,
  handleAgentMemoryFilesBatchDelete,
} from '../contextHealthApi.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SERVER_TS = readFileSync(join(__dirname, '..', 'gatewayApplication.ts'), 'utf-8')
// FINDINGS §7.6 S2: the memory / auto-dream handler bodies live in agentHandlers.ts
const AGENT_HANDLERS_TS = readFileSync(join(__dirname, '..', 'agentHandlers.ts'), 'utf-8')

function extractMethodBody(source: string, methodName: string): string {
  // `(` after the name: the Gateway's route io adapters list `handleMemory: (...args) => …` too
  const startRe = new RegExp(
    `^(?:  (private|public|protected)?\\s*(async\\s+)?|export (?:async )?function )${methodName}\\(`,
    'm',
  )
  const startMatch = startRe.exec(source)
  if (!startMatch) throw new Error(`method ${methodName} not found`)
  const startIdx = startMatch.index
  const rest = source.slice(startIdx + startMatch[0].length)
  const nextMatch = /^(?:  (private|public|protected|async|static)\b|export |\/\*\*)/m.exec(rest)
  const endIdx = nextMatch ? startIdx + startMatch[0].length + nextMatch.index : source.length
  return source.slice(startIdx, endIdx)
}

const handleMemory = extractMethodBody(AGENT_HANDLERS_TS, 'handleMemory')
const handleMemoryFile = extractMethodBody(AGENT_HANDLERS_TS, 'handleMemoryFile')

describe('handleMemory(memdir)', () => {
  it('user 目标底层换 userProfile(读/写),结构不变', () => {
    assert.match(handleMemory, /readUserProfile\(\)/, 'user GET/PUT 必须走 readUserProfile')
    assert.match(handleMemory, /writeUserProfile\(/, 'user PUT 必须走 writeUserProfile')
    // limit 用注入侧 cap 单一权威
    assert.match(handleMemory, /USER_PROFILE_INJECT_MAX_CHARS/)
    // 409 冲突把 storage 三态的 conflict.current 映射为历史的 text 字段
    assert.match(handleMemory, /r\.conflict\.current/)
    assert.match(handleMemory, /sendJson\(\s*res\s*,\s*409\s*,/)
    // GET 仍回 target 字段
    assert.match(handleMemory, /target,/)
  })

  it('memory 目标 GET 返回 index 三元组 + GET 前 ensureMigrated', () => {
    assert.match(handleMemory, /new MemoryDir\(agentId\)/)
    assert.match(handleMemory, /ensureMigrated\(\)/, 'GET 前必须懒迁移')
    assert.match(handleMemory, /reconcileIndex\(\)/, 'index 文本来自 reconcileIndex(读侧自愈)')
    assert.match(handleMemory, /kind: 'index'/)
    assert.match(handleMemory, /files,/, '必须带逐文件元信息 files')
  })

  it('PUT memory → 410 gone(索引不再手写)', () => {
    // 410 且文案指向 files/<file>
    assert.match(handleMemory, /sendError\(\s*res\s*,\s*410\s*,/)
    assert.match(handleMemory, /auto-managed/)
    // 不得残留旧的 MemoryStore.overwrite 覆盖语义
    assert.doesNotMatch(handleMemory, /\.overwrite\(/)
    assert.doesNotMatch(handleMemory, /new MemoryStore\(/)
  })
})

describe('handleMemoryFile(memdir files/:file)', () => {
  it('文件名双保险:basename + MEMORY_FILE_RE,非法名 400', () => {
    assert.match(handleMemoryFile, /basename\(file\)/)
    assert.match(handleMemoryFile, /MEMORY_FILE_RE\.test\(/)
    assert.match(handleMemoryFile, /sendError\(\s*res\s*,\s*400\s*,\s*'invalid memory file name'/)
  })

  it('GET:ensureMigrated → read → {file, content, version} | 404', () => {
    assert.match(handleMemoryFile, /ensureMigrated\(\)/)
    assert.match(handleMemoryFile, /md\.read\(safe\)/)
    assert.match(handleMemoryFile, /content: hit\.content/)
    assert.match(handleMemoryFile, /sendError\(\s*res\s*,\s*404\s*,/)
  })

  it('PUT:write 三态 → 200 {ok,version} / 409 {text,version} / 400', () => {
    assert.match(handleMemoryFile, /md\.write\(safe/)
    // 409 结构对齐 user:conflict.current → text
    assert.match(handleMemoryFile, /sendJson\(\s*res\s*,\s*409\s*,/)
    assert.match(handleMemoryFile, /text: r\.conflict\.current/)
    assert.match(handleMemoryFile, /version: r\.conflict\.version/)
  })

  it('DELETE:remove → {ok} | 404', () => {
    assert.match(handleMemoryFile, /md\.remove\(safe\)/)
    assert.match(handleMemoryFile, /ok: true, file: safe/)
  })
})

describe('dispatch 注册 files/:file 路由', () => {
  it('/memory/files/:file 路由存在并派发到 handleMemoryFile', () => {
    const calls: string[][] = []
    const io = {
      handleMemoryFile: async (_req: IncomingMessage, _res: ServerResponse, id: string, file: string) => {
        calls.push([id, file])
      },
    } as unknown as AgentRoutesIo
    const dispatch = (file: string) => dispatchRoutes(AGENT_ROUTES, io, mockReq('GET'), mockRes().res,
      new URL('http://localhost/api/agents/main/memory/files/' + file))
    assert.equal(dispatch('project-a.md'), true)
    assert.equal(dispatch('subdir/project-a.md'), false)
    assert.deepEqual(calls, [['main', 'project-a.md']])
    // The thin Gateway adapter must still forward into this route table.
    assert.match(SERVER_TS, /handleMemoryFile: \(\.\.\.args\) => gw\.handleMemoryFile\(\.\.\.args\)/)
  })
})

describe('Auto-Dream 用户可见报告路由', () => {
  it('只允许 GET、隐藏系统 agent 返回 404，并调用严格投影服务', async () => {
    const calls: string[] = []
    const publicStatus = { state: 'idle' }
    const result = async (method: string, agentId: string) => {
      const r = mockRes()
      const host = {
        sendError: (_res: ServerResponse, status: number) => r.res.writeHead(status),
        sendJson: (_res: ServerResponse, status: number, body: unknown) => r.res.writeHead(status).end(JSON.stringify(body)),
        autoDream: { getPublicStatus: async (id: string) => { calls.push(id); return publicStatus } },
      } as unknown as AgentHandlersHost
      let completed: Promise<void> | undefined
      const io = {
        handleAutoDreamReport(req: IncomingMessage, res: ServerResponse, id: string) {
          completed = handleAutoDreamReport.call(host, req, res, id)
          return completed
        },
        sendInternalError: () => {},
      } as unknown as AgentRoutesIo
      assert.ok(dispatchRoutes(AGENT_ROUTES, io, mockReq(method), r.res,
        new URL(`http://localhost/api/agents/${agentId}/auto-dream-report`)))
      assert.ok(completed)
      await completed
      return r
    }
    assert.equal((await result('POST', 'main')).status(), 405)
    assert.equal((await result('GET', 'hidden-reviewer')).status(), 404)
    assert.deepEqual(calls, [])
    const r = await result('GET', 'main')
    assert.equal(r.status(), 200)
    assert.deepEqual(r.json(), publicStatus)
    assert.deepEqual(calls, ['main'])
  })
})

function mockReq(method: string, body?: unknown): IncomingMessage {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const stream = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : []) as IncomingMessage
  stream.method = method
  stream.headers = { 'content-type': 'application/json' }
  return stream
}

function mockRes() {
  let status = 200
  let raw = ''
  const res = {
    writeHead(code: number) {
      status = code
      return res
    },
    end(chunk?: string | Buffer) {
      if (chunk) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    },
  } as unknown as ServerResponse
  return {
    res,
    status: () => status,
    json: <T = Record<string, unknown>>() => JSON.parse(raw) as T,
  }
}

describe('OCV5-1007 后端记忆接口升级', () => {
  it('deriveMemoryDescription & ensureMemoryContentDescription 自动兜底空/缺失 description 且 ≤120 字', () => {
    assert.equal(deriveMemoryDescription('# 标题\n- 第一句说明。第二句补充'), '标题')
    assert.equal(deriveMemoryDescription('默认使用 pnpm 与 TypeScript 进行开发。后续还有说明。'), '默认使用 pnpm 与 TypeScript 进行开发。')
    const longBody = '很长的记忆内容'.repeat(40)
    const derived = deriveMemoryDescription(longBody, 120)
    assert.ok(derived.length <= 120)
    assert.ok(derived.endsWith('…'))

    const missingDesc = ['---', 'name: 部署习惯', 'type: user', '---', '', '默认使用 pnpm 与 TypeScript 严格模式。'].join('\n')
    const filled = ensureMemoryContentDescription(missingDesc)
    assert.match(filled, /description: 默认使用 pnpm 与 TypeScript 严格模式。/)

    const emptyDesc = ['---', 'name: 部署习惯', 'description: ""', 'type: user', '---', '', '使用 vitest 跑单测'].join('\n')
    const filledEmpty = ensureMemoryContentDescription(emptyDesc)
    assert.match(filledEmpty, /description: 使用 vitest 跑单测/)

    const kept = ['---', 'name: 部署习惯', 'description: 已有描述', 'type: user', '---', '', '其他正文'].join('\n')
    assert.equal(ensureMemoryContentDescription(kept), kept)

    const plain = '没有 frontmatter 的旧文本'
    assert.equal(ensureMemoryContentDescription(plain), plain)
  })

  it('POST /api/agents/:id/memory/files/batch-delete 安全校验文件名、删除并同步 MEMORY.md 索引', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'oc-mem-batch-del-'))
    try {
      const agentDir = join(tmp, 'agent-main')
      const md = createMemoryDirForAgentDir(agentDir, 'main')
      await md.write('keep.md', '---\nname: 保留\ndescription: 保留项\ntype: user\n---\n\n内容 A')
      await md.write('drop-1.md', '---\nname: 删除1\ndescription: 删除项1\ntype: project\n---\n\n内容 B')
      await md.write('drop-2.md', '---\nname: 删除2\ndescription: 删除项2\ntype: feedback\n---\n\n内容 C')

      const deps = { agentDir: () => agentDir }
      const r = mockRes()
      await handleAgentMemoryFilesBatchDelete(
        mockReq('POST', {
          files: ['drop-1.md', 'drop-2.md', '../escape.md', 'missing.md', 'bad name.txt'],
        }),
        r.res,
        'main',
        deps,
      )
      assert.equal(r.status(), 200)
      const data = r.json<{ ok: boolean; deleted: string[]; failed: Array<{ file: string; error: string }> }>()
      assert.equal(data.ok, true)
      assert.deepEqual(data.deleted, ['drop-1.md', 'drop-2.md'])
      assert.equal(data.failed.length, 3)
      assert.equal(data.failed[0].file, '../escape.md')
      assert.equal(data.failed[0].error, 'invalid memory file name')
      assert.equal(data.failed[1].file, 'missing.md')
      assert.equal(data.failed[1].error, 'memory file not found')
      assert.equal(data.failed[2].file, 'bad name.txt')
      assert.equal(data.failed[2].error, 'invalid memory file name')

      const remaining = await md.list()
      assert.deepEqual(remaining.map((f) => f.file), ['keep.md'])
      const indexText = readFileSync(md.indexPath(), 'utf-8')
      assert.match(indexText, /keep\.md/)
      assert.doesNotMatch(indexText, /drop-1\.md/)
      assert.doesNotMatch(indexText, /drop-2\.md/)

      const badRes = mockRes()
      await handleAgentMemoryFilesBatchDelete(mockReq('POST', { files: [] }), badRes.res, 'main', deps)
      assert.equal(badRes.status(), 400)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('GET /api/agents/:id/context-health?scope=memory 仅统计记忆数据，不混入技能候选与计数', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'oc-ctx-scope-mem-'))
    try {
      const agentDir = join(tmp, 'agent-main')
      const skillsDir = join(tmp, 'skills')
      mkdirSync(join(skillsDir, 'cold-demo-skill'), { recursive: true })
      writeFileSync(
        join(skillsDir, 'cold-demo-skill', 'SKILL.md'),
        '---\nname: cold-demo-skill\ndescription: demo skill\n---\n\nbody\n',
        'utf-8',
      )
      const md = createMemoryDirForAgentDir(agentDir, 'main')
      await md.write(
        'expired-note.md',
        '---\nname: 过期记忆\ndescription: 过期\ntype: project\nexpires: 2020-01-01\n---\n\n已过期的记录',
      )

      const deps = {
        agentDir: () => agentDir,
        skillsDir,
        userProfilePath: join(tmp, 'user.md'),
        getSessionsDb: async () => undefined,
      }

      const rAll = mockRes()
      await handleAgentContextHealth(
        mockReq('GET'),
        rAll.res,
        'main',
        new URL('http://localhost/api/agents/main/context-health'),
        deps,
      )
      const allData = rAll.json<{
        slots: Array<{ id: string }>
        summary: { activeSkillCount: number; coreMemoryCount: number; expiredMemoryCount: number }
      }>()
      assert.equal(allData.summary.activeSkillCount, 1)
      assert.ok(allData.slots.some((s) => s.id === 'skills'))

      const rMem = mockRes()
      await handleAgentContextHealth(
        mockReq('GET'),
        rMem.res,
        'main',
        new URL('http://localhost/api/agents/main/context-health?scope=memory'),
        deps,
      )
      assert.equal(rMem.status(), 200)
      const memData = rMem.json<{
        scope?: string
        slots: Array<{ id: string }>
        slimCandidates: Array<{ kind: string }>
        summary: {
          activeSkillCount: number
          coldSkillCount: number
          archivedSkillCount: number
          coreMemoryCount: number
          expiredMemoryCount: number
        }
      }>()
      assert.equal(memData.scope, 'memory')
      assert.equal(memData.summary.activeSkillCount, 0)
      assert.equal(memData.summary.coldSkillCount, 0)
      assert.equal(memData.summary.archivedSkillCount, 0)
      assert.equal(memData.summary.coreMemoryCount, 1)
      assert.equal(memData.summary.expiredMemoryCount, 1)
      assert.ok(!memData.slots.some((s) => s.id === 'skills'))
      assert.ok(memData.slimCandidates.every((c) => !c.kind.includes('skill')))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('来源仅在详情按本人和当前内容核验，列表不暴露会话标识；注册 batch-delete', () => {
    assert.match(handleMemory, /source/)
    assert.doesNotMatch(handleMemory, /sourceSessionId|fm\.source_session/)
    assert.match(handleMemoryFile, /verifiedMemoryOrigin\(this\.getUserId\?\.\(req\), agentId, safe, hit\.content\)/)
    const r = mockRes()
    const io = {
      handleMemoryFile: () => assert.fail('batch-delete must not dispatch as a file name'),
    } as unknown as AgentRoutesIo
    assert.ok(dispatchRoutes(AGENT_ROUTES, io, mockReq('GET'), r.res,
      new URL('http://localhost/api/agents/main/memory/files/batch-delete')))
    assert.equal(r.status(), 405, 'only the dedicated POST handler rejects GET before reading storage')
  })
})
