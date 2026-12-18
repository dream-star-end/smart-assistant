import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  MAX_ARTIFACT_PREVIEW_BYTES,
  extractAssistantArtifacts,
  listAssistantArtifactShelf,
  previewAssistantArtifact,
} from '../artifacts.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'

describe('assistant artifacts extraction & sandboxed preview (OCV5-1252 P1-2)', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  function setupSandbox() {
    const root = mkdtempSync(join(tmpdir(), 'oc-assistant-artifacts-'))
    dirs.push(root)
    const generatedDir = join(root, 'generated')
    const workspaceRoot = join(root, 'workspace')
    const ownedSessionDir = join(workspaceRoot, 'sessions', 'web-owned-1')
    const foreignSessionDir = join(workspaceRoot, 'sessions', 'web-foreign-2')
    const credentialsDir = join(root, 'credentials')
    const secretsDir = join(root, '.secrets')
    const agentsDir = join(root, 'agents', 'main')
    for (const d of [generatedDir, ownedSessionDir, foreignSessionDir, credentialsDir, secretsDir, agentsDir]) {
      mkdirSync(d, { recursive: true })
    }
    return {
      root,
      generatedDir,
      workspaceRoot,
      ownedSessionDir,
      foreignSessionDir,
      credentialsDir,
      secretsDir,
      agentsDir,
      opts: {
        userId: 'u1',
        generatedDir,
        workspaceRoot,
        checkSessionOwner: async (uid: string, sid: string) => uid === 'u1' && sid === 'web-owned-1',
      },
    }
  }

  it('extracts markdown file links and raw authorized paths, deduplicates, caps at 8, and filters unauthorized paths', async () => {
    const sb = setupSandbox()
    const reportPath = join(sb.generatedDir, 'summary.md')
    const codePath = join(sb.ownedSessionDir, 'app.ts')
    const foreignPath = join(sb.foreignSessionDir, 'secret.md')
    const credPath = join(sb.credentialsDir, 'token.json')
    writeFileSync(reportPath, '# Summary')
    writeFileSync(codePath, 'export const x = 1\n')
    writeFileSync(foreignPath, 'private')
    writeFileSync(credPath, '{"secret":true}')

    const extraPaths: string[] = []
    for (let i = 0; i < 9; i++) {
      const p = join(sb.generatedDir, `extra-${i}.txt`)
      writeFileSync(p, `item ${i}`)
      extraPaths.push(p)
    }

    const text = [
      `已完成：[交付报告](file://${reportPath})`,
      `重复路径：${reportPath}`,
      `源码：${codePath}`,
      `他人会话：${foreignPath}`,
      `凭据：${credPath}`,
      `不存在：${join(sb.generatedDir, 'missing.md')}`,
      ...extraPaths,
    ].join('\n')

    const artifacts = await extractAssistantArtifacts(text, sb.opts)
    assert.equal(artifacts.length, 8)
    assert.equal(artifacts[0].name, '交付报告')
    assert.equal(artifacts[0].kind, 'markdown')
    assert.equal(artifacts[1].name, 'app.ts')
    assert.equal(artifacts[1].kind, 'code')
    assert.equal(artifacts.some(a => a.path.includes('web-foreign-2')), false)
    assert.equal(artifacts.some(a => a.path.includes('credentials')), false)
  })

  it('previews text/markdown/json/code/html with 256KB truncation and blocks traversal, symlink escapes, secrets, and binaries', async () => {
    const sb = setupSandbox()
    const mdPath = join(sb.generatedDir, 'notes.md')
    const htmlPath = join(sb.ownedSessionDir, 'demo.html')
    const bigPath = join(sb.generatedDir, 'large.txt')
    const binExtPath = join(sb.generatedDir, 'img.png')
    const fakeTextBinPath = join(sb.generatedDir, 'corrupt.txt')
    const credPath = join(sb.credentialsDir, 'oauth.json')
    const secretPath = join(sb.secretsDir, 'api.txt')
    const agentPath = join(sb.agentsDir, 'MEMORY.md')
    const symlinkEscape = join(sb.generatedDir, 'escape.md')
    const foreignPath = join(sb.foreignSessionDir, 'other.md')

    writeFileSync(mdPath, '# Hello World\n中文预览')
    writeFileSync(htmlPath, '<h1>Hi</h1>')
    writeFileSync(bigPath, 'a'.repeat(MAX_ARTIFACT_PREVIEW_BYTES + 1024))
    writeFileSync(binExtPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(fakeTextBinPath, Buffer.from([0x68, 0x69, 0x00, 0x01, 0x02]))
    writeFileSync(credPath, '{"token":"x"}')
    writeFileSync(secretPath, 'secret')
    writeFileSync(agentPath, 'private memory')
    writeFileSync(foreignPath, 'foreign')
    symlinkSync(credPath, symlinkEscape)

    const mdPreview = await previewAssistantArtifact(mdPath, sb.opts)
    assert.equal(mdPreview.ok, true)
    assert.equal(mdPreview.kind, 'markdown')
    assert.equal(mdPreview.contentType, 'text/markdown; charset=utf-8')
    assert.equal(mdPreview.truncated, false)
    assert.match(mdPreview.content, /中文预览/)

    const htmlPreview = await previewAssistantArtifact(htmlPath, sb.opts)
    assert.equal(htmlPreview.kind, 'html')
    assert.equal(htmlPreview.content, '<h1>Hi</h1>')

    const bigPreview = await previewAssistantArtifact(bigPath, sb.opts)
    assert.equal(bigPreview.truncated, true)
    assert.equal(bigPreview.byteLength, MAX_ARTIFACT_PREVIEW_BYTES + 1024)
    assert.equal(Buffer.byteLength(bigPreview.content, 'utf8'), MAX_ARTIFACT_PREVIEW_BYTES)

    for (const forbidden of [
      `${sb.generatedDir}/../credentials/oauth.json`,
      symlinkEscape,
      credPath,
      secretPath,
      agentPath,
      foreignPath,
    ]) {
      await assert.rejects(
        () => previewAssistantArtifact(forbidden, sb.opts),
        (err: { status?: number; code?: string }) => err?.status === 403 && err?.code === 'ARTIFACT_ACCESS_DENIED',
        `Expected 403 for ${forbidden}`,
      )
    }

    for (const nonPreviewable of [binExtPath, fakeTextBinPath]) {
      await assert.rejects(
        () => previewAssistantArtifact(nonPreviewable, sb.opts),
        (err: { status?: number; code?: string }) => err?.status === 415 && err?.code === 'ARTIFACT_NOT_PREVIEWABLE',
        `Expected 415 for ${nonPreviewable}`,
      )
    }

    await assert.rejects(
      () => previewAssistantArtifact(join(sb.generatedDir, 'nope.md'), sb.opts),
      (err: { status?: number; code?: string }) => err?.status === 404 && err?.code === 'ARTIFACT_NOT_FOUND',
    )
  })

  it('lists artifact shelf in createdAt DESC order, deduplicates by path, supports kind/limit, and strips unsafe paths', async () => {
    const sb = setupSandbox()
    const inbox = new AssistantCallbackInbox(':memory:')
    try {
      const reportPath = join(sb.generatedDir, 'report.md')
      const codePath = join(sb.ownedSessionDir, 'index.ts')
      const dataPath = join(sb.generatedDir, 'metrics.csv')
      const envPath = join(sb.generatedDir, '.env')
      const envProdPath = join(sb.generatedDir, '.env.production')
      const gcliPath = join(sb.generatedDir, 'gcli.json')
      const authPath = join(sb.generatedDir, 'container-auth.json')
      const foreignPath = join(sb.foreignSessionDir, 'private.md')
      const credPath = join(sb.credentialsDir, 'token.json')
      const symlinkEscape = join(sb.generatedDir, 'escape.md')
      writeFileSync(reportPath, '# v2')
      writeFileSync(codePath, 'export const a = 1\n')
      writeFileSync(credPath, '{"secret":1}')
      symlinkSync(credPath, symlinkEscape)

      const originKey = 'agent:main:webchat:dm:web-owned-1'
      // Older callback containing reportPath + unsafe entries
      inbox.enqueueCallback({
        userId: 'u1',
        originSessionKey: originKey,
        jobId: 'job-old',
        terminalVersion: 1,
        notifyPolicy: 'immediate',
        createdAt: 1000,
        payload: {
          goal: '初版分析报告',
          artifacts: [
            { path: reportPath, name: 'report-v1.md', kind: 'markdown' },
            { path: envPath, name: '.env', kind: 'file' },
            { path: envProdPath, name: '.env.production', kind: 'file' },
            { path: gcliPath, name: 'gcli.json', kind: 'data' },
            { path: authPath, name: 'container-auth.json', kind: 'data' },
            { path: foreignPath, name: 'private.md', kind: 'markdown' },
            { path: `${sb.generatedDir}/../credentials/token.json`, name: 'token.json', kind: 'data' },
            { path: symlinkEscape, name: 'escape.md', kind: 'markdown' },
          ],
        },
      })

      // 60 non-artifact callbacks afterwards should NOT hide older artifact-bearing callbacks
      for (let i = 0; i < 60; i++) {
        inbox.enqueueCallback({
          userId: 'u1',
          originSessionKey: originKey,
          jobId: `job-text-${i}`,
          terminalVersion: 1,
          notifyPolicy: 'quiet_pill',
          createdAt: 1100 + i,
          payload: { goal: `纯文本任务 ${i}`, output: 'done' },
        })
      }

      // Newer callback updating reportPath + adding code + historical data file (not on disk)
      inbox.enqueueCallback({
        userId: 'u1',
        originSessionKey: originKey,
        jobId: 'job-new',
        terminalVersion: 1,
        notifyPolicy: 'immediate',
        createdAt: 3000,
        payload: {
          goal: '终版报告与脚本',
          artifacts: [
            { path: reportPath, name: 'report-v2.md', kind: 'markdown' },
            { path: codePath, name: 'index.ts', kind: 'code' },
            { path: dataPath, name: 'metrics.csv', kind: 'data' },
            { path: '/etc/passwd', name: 'passwd', kind: 'file' },
          ],
        },
      })

      const all = await listAssistantArtifactShelf(inbox, 'u1', {
        generatedDir: sb.generatedDir,
        workspaceRoot: sb.workspaceRoot,
        checkSessionOwner: sb.opts.checkSessionOwner,
      })
      assert.equal(all.ok, true)
      assert.equal(all.total, 3)
      assert.equal(all.items.length, 3)
      assert.equal(all.items[0].path, reportPath)
      assert.equal(all.items[0].name, 'report-v2.md')
      assert.equal(all.items[0].jobId, 'job-new')
      assert.equal(all.items[0].taskTitle, '终版报告与脚本')
      assert.equal(all.items[0].createdAt, 3000)
      assert.deepEqual(
        all.items.map(i => i.kind),
        ['markdown', 'code', 'data'],
      )
      // Verify none of the sensitive/unsafe paths leaked
      for (const item of all.items) {
        assert.equal(item.path.includes('.env'), false)
        assert.equal(item.path.includes('gcli.json'), false)
        assert.equal(item.path.includes('container-auth.json'), false)
        assert.equal(item.path.includes('web-foreign-2'), false)
        assert.equal(item.path.includes('escape.md'), false)
        assert.equal(item.path.includes('/etc/passwd'), false)
      }

      // Filter by kind and respect limit while keeping accurate total
      const codeOnly = await listAssistantArtifactShelf(inbox, 'u1', {
        generatedDir: sb.generatedDir,
        workspaceRoot: sb.workspaceRoot,
        checkSessionOwner: sb.opts.checkSessionOwner,
        kind: 'code',
      })
      assert.equal(codeOnly.total, 1)
      assert.equal(codeOnly.items[0].path, codePath)

      const limited = await listAssistantArtifactShelf(inbox, 'u1', {
        generatedDir: sb.generatedDir,
        workspaceRoot: sb.workspaceRoot,
        checkSessionOwner: sb.opts.checkSessionOwner,
        limit: 2,
      })
      assert.equal(limited.total, 3)
      assert.equal(limited.items.length, 2)

      await assert.rejects(
        () =>
          listAssistantArtifactShelf(inbox, 'u1', {
            kind: 'invalid_kind' as never,
          }),
        (err: { status?: number; code?: string }) => err?.status === 400 && err?.code === 'INVALID_kind',
      )
    } finally {
      inbox.close()
    }
  })

  it('OCV5-1369: continues sparse filtered scans and tied timestamps without crossing owner/sandbox boundaries', async () => {
    const sb = setupSandbox()
    const inbox = new AssistantCallbackInbox(':memory:')
    try {
      const add = (jobId: string, userId: string, files: string[]) => inbox.enqueueCallback({
        userId, jobId, originSessionKey: 'agent:main:webchat:dm:web-owned-1',
        terminalVersion: 1, notifyPolicy: 'immediate', createdAt: 1000,
        payload: {
          artifacts: files.map(name => ({
            name, path: join(sb.generatedDir, name), kind: name.endsWith('.png') ? 'image' : 'markdown',
          })),
        },
      })
      add('old', 'u1', ['first.png', '.env', 'second.png'])
      add('foreign', 'u2', ['not-yours.png'])
      for (let i = 0; i < 30; i++) add(`job-${i}`, 'u1', [`title-${i}.md`])
      let ownerLookups = 0
      inbox.enqueueCallback({
        userId: 'u1', jobId: 'session-files', originSessionKey: 'agent:main:webchat:dm:web-owned-1',
        terminalVersion: 1, notifyPolicy: 'immediate', createdAt: 1000,
        payload: { artifacts: [
          { name: 'old.md', path: join(sb.ownedSessionDir, 'old.md'), kind: 'markdown' },
          { name: 'foreign.png', path: join(sb.foreignSessionDir, 'foreign.png'), kind: 'image' },
        ] },
      })
      const opts = { ...sb.opts, kind: 'image' as const, checkSessionOwner: async (uid: string, sid: string) => {
        ownerLookups++
        assert.equal(sid, 'web-foreign-2', 'do not remotely check unrelated document sessions')
        return sb.opts.checkSessionOwner(uid, sid)
      } }
      const page = await listAssistantArtifactShelf(inbox, 'u1', opts)
      assert.deepEqual(page.items.map(row => row.name), ['first.png', 'second.png'])
      assert.equal(ownerLookups, 1)
      const sparse = await listAssistantArtifactShelf(inbox, 'u1', { ...opts, scanLimit: 30 })
      assert.equal(sparse.items.length, 0)
      assert.ok(sparse.nextCursor)
      add('new', 'u1', ['inserted.png'])
      const one = await listAssistantArtifactShelf(inbox, 'u1', { ...opts, cursor: sparse.nextCursor, limit: 1 })
      assert.deepEqual(one.items.map(row => row.name), ['first.png'])
      assert.ok(one.nextCursor)
      const two = await listAssistantArtifactShelf(inbox, 'u1', { ...opts, cursor: one.nextCursor })
      assert.deepEqual(two.items.map(row => row.name), ['second.png'])
      assert.equal(two.nextCursor, undefined)
      const foreign = await listAssistantArtifactShelf(inbox, 'u2', { ...opts, cursor: one.nextCursor })
      assert.equal(foreign.items.length, 0)
      await assert.rejects(() => listAssistantArtifactShelf(inbox, 'u1', {
        ...opts, kind: 'doc', cursor: one.nextCursor,
      }), { code: 'INVALID_cursor' })
    } finally {
      inbox.close()
    }
  })

  it('OCV5-1301: allows non-session workspace root deliverables only when allowWorkspaceRootFiles is true while keeping foreign sessions and dotfiles blocked', async () => {
    const sb = setupSandbox()
    const rootReport = join(sb.workspaceRoot, 'assistant-live-walkthrough.md')
    const subReport = join(sb.workspaceRoot, 'reports', 'q4.md')
    const dotEnvPath = join(sb.workspaceRoot, '.env')
    const dotGitConfig = join(sb.workspaceRoot, '.git', 'config')
    const nodeModulesFile = join(sb.workspaceRoot, 'node_modules', 'pkg', 'index.js')
    const foreignSessionFile = join(sb.foreignSessionDir, 'private.md')
    const credFile = join(sb.credentialsDir, 'oauth.json')
    const symlinkEscape = join(sb.workspaceRoot, 'escape.md')
    const symlinkForeignSession = join(sb.workspaceRoot, 'foreign-link.md')
    const wsKeyFile = join(sb.workspaceRoot, 'prod.pem')
    const wsSecretsFile = join(sb.workspaceRoot, 'secrets', 'token.txt')

    mkdirSync(join(sb.workspaceRoot, 'reports'), { recursive: true })
    mkdirSync(join(sb.workspaceRoot, '.git'), { recursive: true })
    mkdirSync(join(sb.workspaceRoot, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(sb.workspaceRoot, 'secrets'), { recursive: true })
    writeFileSync(rootReport, '# Walkthrough\nSQLite WAL vs PG')
    writeFileSync(subReport, '# Q4 Summary')
    writeFileSync(dotEnvPath, 'SECRET=1')
    writeFileSync(dotGitConfig, '[core]')
    writeFileSync(nodeModulesFile, 'export const a = 1')
    writeFileSync(foreignSessionFile, 'do not read')
    writeFileSync(credFile, '{"secret":true}')
    writeFileSync(wsKeyFile, '-----BEGIN PRIVATE KEY-----')
    writeFileSync(wsSecretsFile, 'secret-token')
    symlinkSync(credFile, symlinkEscape)
    symlinkSync(foreignSessionFile, symlinkForeignSession)

    // Multi-tenant default (allowWorkspaceRootFiles unset): rootReport MUST remain rejected
    const strictExtracted = await extractAssistantArtifacts(
      `已生成：${rootReport}\n${subReport}`,
      sb.opts,
    )
    assert.equal(strictExtracted.length, 0)
    await assert.rejects(
      () => previewAssistantArtifact(rootReport, sb.opts),
      (err: any) => err?.status === 403 && err?.code === 'ARTIFACT_ACCESS_DENIED',
    )

    // Single-user container owner (allowWorkspaceRootFiles: true): allows root/subdir deliverables
    const containerOpts = { ...sb.opts, allowWorkspaceRootFiles: true }
    const extracted = await extractAssistantArtifacts(
      [
        `对比文档：[assistant-live-walkthrough.md](file://${rootReport})`,
        `季度报告：${subReport}`,
        `敏感：${dotEnvPath} ${dotGitConfig} ${nodeModulesFile} ${foreignSessionFile} ${symlinkEscape}`,
      ].join('\n'),
      containerOpts,
    )
    assert.deepEqual(
      extracted.map(a => a.path),
      [rootReport, subReport],
    )

    const preview = await previewAssistantArtifact(rootReport, containerOpts)
    assert.equal(preview.ok, true)
    assert.equal(preview.kind, 'markdown')
    assert.match(preview.content, /SQLite WAL vs PG/)

    // Forbidden paths STILL strictly blocked even with allowWorkspaceRootFiles: true
    for (const forbidden of [
      dotEnvPath,
      dotGitConfig,
      nodeModulesFile,
      foreignSessionFile,
      symlinkEscape,
      symlinkForeignSession,
      wsKeyFile,
      wsSecretsFile,
    ]) {
      await assert.rejects(
        () => previewAssistantArtifact(forbidden, containerOpts),
        (err: any) => err?.status === 403 && err?.code === 'ARTIFACT_ACCESS_DENIED',
      )
    }

    // Shelf listing honors allowWorkspaceRootFiles and filters out forbidden paths
    const dbPath = join(sb.root, 'inbox-workspace-root.db')
    const inbox = new AssistantCallbackInbox(dbPath)
    try {
      inbox.enqueueCallback({
        userId: 'u1',
        originSessionKey: 'agent:main:webchat:dm:web-owned-1',
        jobId: 'job-ws-root',
        terminalVersion: 1,
        notifyPolicy: 'immediate',
        payload: {
          goal: '输出工作区对比文档',
          artifacts: [
            ...extracted,
            { path: foreignSessionFile, name: 'private.md', kind: 'markdown' },
            { path: dotEnvPath, name: '.env', kind: 'file' },
          ],
        },
      })
      const shelfAllowed = await listAssistantArtifactShelf(inbox, 'u1', containerOpts)
      assert.deepEqual(
        shelfAllowed.items.map(i => i.path),
        [rootReport, subReport],
      )
      const shelfStrict = await listAssistantArtifactShelf(inbox, 'u1', sb.opts)
      assert.equal(shelfStrict.total, 0)
    } finally {
      inbox.close()
    }
  })
})
