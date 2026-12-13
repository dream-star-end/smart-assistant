import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  MAX_ARTIFACT_PREVIEW_BYTES,
  extractAssistantArtifacts,
  previewAssistantArtifact,
} from '../artifacts.js'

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
})
