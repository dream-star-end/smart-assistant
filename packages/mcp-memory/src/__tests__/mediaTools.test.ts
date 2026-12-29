import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isAdvisorReadOnlyMcpTool } from '../advisorReadOnlyPolicy.js'
import {
  MEDIA_SEARCH_DEFAULT_TOP_K,
  MEDIA_SEARCH_MAX_TOP_K,
  type MediaIndexResult,
  formatMediaIndexResult,
  formatMediaSearchResult,
  handleMediaIndex,
  handleMediaSearch,
} from '../mediaTools.js'
import { isSkillEvalBlockedTool } from '../skillEvalToolPolicy.js'
import { TOOLS } from '../toolDefs.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const TSX = join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs')
const CLI_ENTRY = join(REPO_ROOT, 'packages/mcp-memory/src/ocMemoryCli.ts')
const CLI_SH = join(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/platform-runtime/bin/oc-memory.sh',
)

function runCli(
  home: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [TSX, CLI_ENTRY, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOME: home,
        OPENCLAUDE_HOME: home,
        OC_AGENT_ID: 'media-test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once('error', reject)
    child.once('close', (code) => done({ code, stdout, stderr }))
  })
}

describe('mediaTools handlers', () => {
  it('validates media_index path and mimeType arguments', async () => {
    let called = false
    const indexFn = async () => {
      called = true
      throw new Error('should not be called')
    }

    for (const args of [
      {},
      { path: 123 },
      { path: '   ' },
      { path: 'a\0b.png' },
      { path: 'a\\b.png' },
    ]) {
      const res = await handleMediaIndex(args, { indexFn })
      assert.equal(res.isError, true)
    }

    const badMime = await handleMediaIndex({ path: '/tmp/a.png', mimeType: 42 }, { indexFn })
    assert.equal(badMime.isError, true)
    assert.equal(called, false)
  })

  it('blocks forbidden system and credential paths including symlinks', async () => {
    let called = false
    const indexFn = async (filePath: string): Promise<MediaIndexResult> => {
      called = true
      return {
        status: 'indexed',
        filePath,
        chunksIndexed: 1,
        chunksTotal: 1,
        records: [],
      }
    }

    for (const badPath of [
      '/etc/passwd',
      '/proc/1/environ',
      '/var/log/syslog',
      '/home/agent/.ssh/id_rsa',
      '/home/agent/.openclaude/.secrets/key.json',
      '../../etc/shadow',
    ]) {
      const res = await handleMediaIndex({ path: badPath }, { cwd: '/tmp/work', indexFn })
      assert.equal(res.isError, true, `expected ${badPath} to be blocked`)
      assert.match(res.content[0]!.text, /路径安全校验失败|禁止访问/)
    }

    const symlinkRes = await handleMediaIndex(
      { path: '/tmp/safe-looking.png' },
      {
        cwd: '/tmp',
        indexFn,
        resolveRealpath: async () => '/etc/shadow',
      },
    )
    assert.equal(symlinkRes.isError, true)
    assert.match(symlinkRes.content[0]!.text, /符号链接指向敏感系统路径/)
    assert.equal(called, false)
  })

  it('resolves relative paths against cwd and remaps host repo paths in container', async () => {
    const calls: Array<{ filePath: string; mimeType?: string }> = []
    const indexFn = async (
      filePath: string,
      opts?: { mimeType?: string },
    ): Promise<MediaIndexResult> => {
      calls.push({ filePath, mimeType: opts?.mimeType })
      return {
        status: 'indexed',
        filePath,
        mimeType: opts?.mimeType ?? 'application/pdf',
        sha256: 'abcdef1234567890fedcba',
        chunksIndexed: 2,
        chunksTotal: 2,
        records: [
          {
            id: 'm-1',
            sha256: 'abcdef1234567890fedcba',
            filePath,
            mimeType: 'application/pdf',
            pageStart: 1,
            pageEnd: 6,
            sizeBytes: 1024,
            mtimeMs: 1,
            createdAt: 1,
          },
          {
            id: 'm-2',
            sha256: 'abcdef1234567890fedcba',
            filePath,
            mimeType: 'application/pdf',
            pageStart: 7,
            pageEnd: 10,
            sizeBytes: 1024,
            mtimeMs: 1,
            createdAt: 1,
          },
        ],
      }
    }

    const relRes = await handleMediaIndex(
      { path: 'docs/manual.pdf', mimeType: 'application/pdf' },
      { cwd: '/home/agent/project', indexFn, resolveRealpath: async (p) => p },
    )
    assert.notEqual(relRes.isError, true)
    assert.equal(calls[0]?.filePath, '/home/agent/project/docs/manual.pdf')
    assert.equal(calls[0]?.mimeType, 'application/pdf')
    assert.match(relRes.content[0]!.text, /status=indexed/)
    assert.match(relRes.content[0]!.text, /chunks: 2\/2/)
    assert.match(relRes.content[0]!.text, /pages: p\.1-6, p\.7-10/)
    assert.match(relRes.content[0]!.text, /sha256: abcdef123456/)

    const hostRes = await handleMediaIndex(
      { path: '/opt/openclaude/openclaude-v5-selfhost/uploads/chart.png' },
      {
        indexFn,
        resolveRealpath: async (p) => p,
        containerPathOpts: {
          containerRoot: '/opt/openclaude',
          hostRoot: '/opt/openclaude/openclaude-v5-selfhost',
          pathExists: async (p) =>
            p === '/opt/openclaude' || p === '/opt/openclaude/uploads/chart.png',
          resolveRealpath: async (p) => p,
        },
      },
    )
    assert.notEqual(hostRes.isError, true)
    assert.equal(calls[1]?.filePath, '/opt/openclaude/uploads/chart.png')
    assert.match(hostRes.content[0]!.text, /\[path-hint\]/)
  })

  it('returns fail-soft toolOk when media_index skips and routes errors to writeErr', async () => {
    const skipped = await handleMediaIndex(
      { path: '/tmp/clip.mp4' },
      {
        resolveRealpath: async (p) => p,
        indexFn: async (filePath) => ({
          status: 'skipped',
          reason: 'video_too_long',
          filePath,
          mimeType: 'video/mp4',
          chunksIndexed: 0,
          chunksTotal: 0,
          records: [],
        }),
      },
    )
    assert.notEqual(skipped.isError, true)
    assert.match(skipped.content[0]!.text, /status=skipped reason=video_too_long/)
    assert.match(skipped.content[0]!.text, /已跳过索引/)

    const errs: string[] = []
    const failed = await handleMediaIndex(
      { path: '/tmp/broken.png' },
      {
        resolveRealpath: async (p) => p,
        writeErr: (line) => errs.push(line),
        indexFn: async () => {
          throw new Error('boom')
        },
      },
    )
    assert.equal(failed.isError, true)
    assert.match(failed.content[0]!.text, /media_index 执行失败: boom/)
    assert.equal(errs.length, 1)
    assert.match(errs[0]!, /boom/)
  })

  it('media_search checks the connection turn policy and stable subject before and after retrieval', async () => {
    const { writeMemoryTurnPolicy } = await import('@openclaude/storage')
    const previous = process.env.OC_MEMORY_POLICY_HOME
    const home = mkdtempSync(join(tmpdir(), 'oc-media-policy-'))
    process.env.OC_MEMORY_POLICY_HOME = home
    const key = 'synthetic-media'
    const env = {
      OC_MANAGED_AGENT_RUNTIME: '1', OPENCLAUDE_SESSION_KEY: key,
      OC_AGENT_ID: 'synthetic', OPENCLAUDE_PROJECT_ID: 'project-a',
    }
    const args = { query: 'recording' }
    const hit = {
      id: 'synthetic', filePath: '/tmp/private.mp4', mimeType: 'video/mp4', score: 1,
      pageStart: null, pageEnd: null, sizeBytes: 10, mtimeMs: 1, sha256: 'abc',
    }
    let calls = 0
    const searchFn = async () => {
      calls++
      return { status: 'ok' as const, hits: [hit] }
    }
    try {
      const missing = await handleMediaSearch(args, { env: { ...env, OPENCLAUDE_SESSION_KEY: '' }, searchFn })
      assert.equal(missing.isError, true)
      for (const reason of ['explicit_ignore', 'inherited_parent_deny', 'on_demand_core', 'inherited_parent_core'] as const) {
        await writeMemoryTurnPolicy(key, { allowed: reason.endsWith('core'), reason })
        const denied = await handleMediaSearch(args, { env, searchFn })
        assert.equal(denied.isError, true)
        assert.doesNotMatch(denied.content[0]!.text, /private/)
      }
      assert.equal(calls, 0)
      await writeMemoryTurnPolicy(key, { allowed: true, reason: 'on_demand_session' })
      const allowed = await handleMediaSearch(args, { env, searchFn: async (_q, opts) => {
        assert.equal(opts?.existingIndexOnly, true)
        assert.equal(opts?.allowPath?.('/tmp/.ssh/private.mp4'), false)
        assert.equal(opts?.allowPath?.(hit.filePath), true)
        return searchFn()
      } })
      assert.match(allowed.content[0]!.text, /private\.mp4.*00:00.*整段/)
      for (const name of ['OC_USER_ID', 'OC_AGENT_ID', 'OPENCLAUDE_PROJECT_ID', 'OPENCLAUDE_SESSION_KEY', 'revoke']) {
        const current = { ...env }
        const revoked = await handleMediaSearch(args, { env: current, searchFn: async () => {
          if (name === 'revoke') await writeMemoryTurnPolicy(key, { allowed: false, reason: 'explicit_ignore' })
          else Object.assign(current, { [name]: 'changed' })
          return searchFn()
        } })
        assert.equal(revoked.isError, true)
        assert.doesNotMatch(revoked.content[0]!.text, /private/)
      }
    } finally {
      if (previous === undefined) Reflect.deleteProperty(process.env, 'OC_MEMORY_POLICY_HOME')
      else process.env.OC_MEMORY_POLICY_HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('validates media_search params, clamps topK, sorts hits, and handles degraded/empty states', async () => {
    const badQuery = await handleMediaSearch(
      { query: '   ' },
      { searchFn: async () => ({ status: 'ok', hits: [] }) },
    )
    assert.equal(badQuery.isError, true)

    for (const badTopK of [0, -2, 1.5, '5']) {
      const res = await handleMediaSearch(
        { query: 'chart', topK: badTopK },
        { searchFn: async () => ({ status: 'ok', hits: [] }) },
      )
      assert.equal(res.isError, true)
    }

    const badPrefix = await handleMediaSearch(
      { query: 'chart', mimePrefix: 123 },
      { searchFn: async () => ({ status: 'ok', hits: [] }) },
    )
    assert.equal(badPrefix.isError, true)

    let capturedOpts: { topK?: number; mimePrefix?: string } | undefined
    const searchRes = await handleMediaSearch(
      { query: 'quarterly revenue', topK: 99, mimePrefix: 'application/pdf' },
      {
        searchFn: async (_q, opts) => {
          capturedOpts = opts
          return {
            status: 'ok',
            hits: [
              {
                id: 'h1',
                filePath: '/tmp/low.pdf',
                mimeType: 'application/pdf',
                pageStart: 1,
                pageEnd: 6,
                sizeBytes: 100,
                mtimeMs: 1,
                sha256: '1111222233334444',
                score: 0.5124,
              },
              {
                id: 'h2',
                filePath: '/tmp/high.png',
                mimeType: 'image/png',
                pageStart: null,
                pageEnd: null,
                sizeBytes: 200,
                mtimeMs: 2,
                sha256: 'aaaabbbbccccdddd',
                score: 0.9184,
              },
            ],
          }
        },
      },
    )
    assert.equal(capturedOpts?.topK, MEDIA_SEARCH_MAX_TOP_K)
    assert.equal(capturedOpts?.mimePrefix, 'application/pdf')
    assert.notEqual(searchRes.isError, true)
    const lines = searchRes.content[0]!.text.split('\n')
    assert.equal(lines[0], 'status=ok hits=2')
    assert.match(
      lines[1]!,
      /^1\. \/tmp\/high\.png \(image\/png\) score=0\.918 sha256=aaaabbbbcccc$/,
    )
    assert.match(
      lines[2]!,
      /^2\. \/tmp\/low\.pdf \(application\/pdf, p\.1-6\) score=0\.512 sha256=111122223333$/,
    )

    await handleMediaSearch(
      { query: 'default topk' },
      {
        searchFn: async (_q, opts) => {
          capturedOpts = opts
          return { status: 'ok', hits: [] }
        },
      },
    )
    assert.equal(capturedOpts?.topK, MEDIA_SEARCH_DEFAULT_TOP_K)

    const emptyRes = formatMediaSearchResult('missing', { status: 'ok', hits: [] })
    assert.match(emptyRes, /hits=0/)
    assert.match(emptyRes, /未找到/)

    const degraded = await handleMediaSearch(
      { query: 'audio clip' },
      {
        searchFn: async () => ({
          status: 'degraded',
          reason: 'non_multimodal_provider',
          hits: [],
        }),
      },
    )
    assert.notEqual(degraded.isError, true)
    assert.match(degraded.content[0]!.text, /status=degraded reason=non_multimodal_provider/)
  })

  it('enforces the media tool schema budget and read-only / skill-eval policies', () => {
    const mediaTools = TOOLS.filter((t) => t.name === 'media_index' || t.name === 'media_search')
    assert.equal(mediaTools.length, 2)
    const bytes = Buffer.byteLength(JSON.stringify(mediaTools), 'utf8')
    const maxBytes = 4 * 1024
    assert.ok(bytes <= maxBytes, `media_index + media_search schema: ${bytes} B exceeds ${maxBytes} B`)

    assert.equal(isAdvisorReadOnlyMcpTool('media_search'), true)
    assert.equal(isAdvisorReadOnlyMcpTool('media_index'), false)
    assert.equal(isSkillEvalBlockedTool('media_index'), true)
    assert.equal(isSkillEvalBlockedTool('media_search'), true)
  })

  it('exposes media-index and media-search in oc-memory CLI help and validates flags', async () => {
    const shContent = readFileSync(CLI_SH, 'utf8')
    assert.match(shContent, /oc-memory media-index/)
    assert.match(shContent, /oc-memory media-search/)

    const home = mkdtempSync(join(tmpdir(), 'oc-media-cli-'))
    try {
      const help = await runCli(home, ['--help'])
      assert.equal(help.code, 0, help.stderr)
      assert.match(help.stdout, /media-index/)
      assert.match(help.stdout, /media-search/)

      const noIndexPath = await runCli(home, ['media-index'])
      assert.equal(noIndexPath.code, 1)
      assert.match(noIndexPath.stderr, /media-index requires a <path>/)

      const noSearchQuery = await runCli(home, ['media-search'])
      assert.equal(noSearchQuery.code, 1)
      assert.match(noSearchQuery.stderr, /media-search requires a "<query>"/)

      const badTopK = await runCli(home, ['media-search', 'diagram', '--top-k', '0'])
      assert.equal(badTopK.code, 1)
      assert.match(badTopK.stderr, /--top-k must be a positive integer/)

      const emptyMime = await runCli(home, ['media-index', '/tmp/x.png', '--mime'])
      assert.equal(emptyMime.code, 1)
      assert.match(emptyMime.stderr, /--mime requires/)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

void formatMediaIndexResult
