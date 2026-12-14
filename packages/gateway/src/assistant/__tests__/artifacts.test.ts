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
})
