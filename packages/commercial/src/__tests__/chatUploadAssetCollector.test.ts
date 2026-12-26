import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import type { ProjectAssetCreateInput, ProjectAssetCreateResult } from '@openclaude/storage'
import {
  collectChatUploadAssets,
  extractCollectibleChatFiles,
} from '../ws/bridge/chatUploadAssetCollector.js'
import { admitOrPersistUserMessage } from '../ws/bridge/masterTurnAdmission.js'
import type { BridgeConnectionCtx } from '../ws/bridge/types.js'

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const DIGEST_C = 'c'.repeat(64)

function fakeAsset(
  userId: string,
  input: ProjectAssetCreateInput,
  created = true,
): ProjectAssetCreateResult {
  const now = Date.now()
  return {
    ok: true,
    created,
    asset: {
      id: `asset-${String(input.digest ?? 'x').slice(0, 8)}`,
      projectId: typeof input.projectId === 'string' ? input.projectId : null,
      source: 'upload',
      sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
      name: String(input.name ?? ''),
      url: typeof input.url === 'string' ? input.url : null,
      containerPath: null,
      mime: typeof input.mime === 'string' ? input.mime : null,
      sizeBytes: typeof input.size === 'number' ? input.size : null,
      digest: typeof input.digest === 'string' ? input.digest : null,
      excerpt: typeof input.excerpt === 'string' ? input.excerpt : null,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    },
  }
}

describe('extractCollectibleChatFiles', () => {
  test('selects only non-hidden kind=file CAS uploads and deduplicates by digest', () => {
    const items = extractCollectibleChatFiles([
      {
        kind: 'image',
        url: `/api/media/${DIGEST_A}.png`,
        filename: 'screenshot.png',
        mimeType: 'image/png',
      },
      {
        kind: 'audio',
        url: `/api/media/${DIGEST_A}.mp3`,
        filename: 'voice.mp3',
        mimeType: 'audio/mpeg',
      },
      {
        kind: 'video',
        url: `/api/media/${DIGEST_A}.mp4`,
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
      },
      { kind: 'file', hidden: true, url: `/api/media/${DIGEST_A}.pdf`, filename: 'secret.pdf' },
      { kind: 'file', url: 'https://evil.example/a.pdf', filename: 'remote.pdf' },
      { kind: 'file', url: '/api/media/not-a-sha.pdf', filename: 'legacy.pdf' },
      {
        kind: 'file',
        url: `/api/media/${DIGEST_A}.pdf`,
        filename: 'Q4方案.pdf',
        mimeType: 'application/pdf',
      },
      {
        kind: 'file',
        url: `/api/media/${DIGEST_A}.pdf`,
        filename: 'duplicate.pdf',
        mimeType: 'application/pdf',
      },
      { kind: 'file', url: `/api/media/${DIGEST_B}.md`, filename: 'notes.md' },
    ])

    assert.equal(items.length, 2)
    assert.deepEqual(items[0], {
      name: 'Q4方案.pdf',
      url: `/api/media/${DIGEST_A}.pdf`,
      digest: DIGEST_A,
      mime: 'application/pdf',
    })
    assert.deepEqual(items[1], {
      name: 'notes.md',
      url: `/api/media/${DIGEST_B}.md`,
      digest: DIGEST_B,
      mime: 'text/markdown',
    })
  })

  test('truncates overly long filenames while keeping extension', () => {
    const longName = `${'文档'.repeat(120)}.docx`
    const items = extractCollectibleChatFiles([
      { kind: 'file', url: `/api/media/${DIGEST_C}.docx`, filename: longName },
    ])
    assert.equal(items.length, 1)
    assert.ok(items[0]!.name.length <= 200)
    assert.ok(items[0]!.name.endsWith('.docx'))
  })
})

describe('collectChatUploadAssets', () => {
  test('extracts local file size & plain-text excerpt, ignores symlink escape, and degrades when file is remote', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-chat-upload-assets-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'oc-chat-upload-outside-'))
    try {
      const mdBytes = Buffer.from(
        '# 设计方案\n\n核心目标：自动收录对话文档。\u0000忽略空字节',
        'utf8',
      )
      const pdfBytes = Buffer.from('%PDF-1.7 mock bytes', 'utf8')
      writeFileSync(join(dir, `${DIGEST_A}.md`), mdBytes)
      writeFileSync(join(dir, `${DIGEST_B}.pdf`), pdfBytes)
      writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret-outside')
      symlinkSync(join(outsideDir, 'secret.txt'), join(dir, `${DIGEST_C}.txt`))

      const calls: Array<{ userId: string; input: ProjectAssetCreateInput }> = []
      const res = await collectChatUploadAssets({
        uid: 42n,
        sessionId: 'sess-chat-1',
        persistedMedia: [
          {
            kind: 'file',
            url: `/api/media/${DIGEST_A}.md`,
            filename: 'design.md',
            mimeType: 'text/markdown',
          },
          {
            kind: 'file',
            url: `/api/media/${DIGEST_B}.pdf`,
            filename: 'report.pdf',
            mimeType: 'application/pdf',
          },
          {
            kind: 'file',
            url: `/api/media/${DIGEST_C}.txt`,
            filename: 'symlink.txt',
            mimeType: 'text/plain',
          },
          {
            kind: 'file',
            url: `/api/media/${'d'.repeat(64)}.csv`,
            filename: 'remote.csv',
            mimeType: 'text/csv',
          },
        ],
        resolveUploadsDir: () => dir,
        createProjectAsset: async (userId, input) => {
          calls.push({ userId, input })
          return fakeAsset(userId, input)
        },
      })

      assert.deepEqual(res, { registered: 4, reused: 0, skipped: 0 })
      assert.equal(calls.length, 4)

      assert.equal(calls[0]!.userId, 'c:42')
      assert.equal(calls[0]!.input.source, 'upload')
      assert.equal(calls[0]!.input.sessionId, 'sess-chat-1')
      assert.equal('projectId' in calls[0]!.input, false)
      assert.equal(calls[0]!.input.size, mdBytes.length)
      assert.match(String(calls[0]!.input.excerpt), /设计方案/)
      assert.ok(!String(calls[0]!.input.excerpt).includes('\u0000'))

      assert.equal(calls[1]!.input.size, pdfBytes.length)
      assert.equal(calls[1]!.input.excerpt, undefined)

      // Symlink opened with O_NOFOLLOW fails safely -> no secret excerpt leaked, still registers metadata
      assert.equal(calls[2]!.input.size, undefined)
      assert.equal(calls[2]!.input.excerpt, undefined)

      // Missing/remote file degrades gracefully
      assert.equal(calls[3]!.input.size, undefined)
      assert.equal(calls[3]!.input.excerpt, undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  test('continues collecting remaining files when one hits limit_exceeded or throws', async () => {
    const calls: string[] = []
    const res = await collectChatUploadAssets({
      uid: 7n,
      sessionId: 'sess-err',
      persistedMedia: [
        { kind: 'file', url: `/api/media/${DIGEST_A}.pdf`, filename: 'first.pdf' },
        { kind: 'file', url: `/api/media/${DIGEST_B}.pdf`, filename: 'second.pdf' },
        { kind: 'file', url: `/api/media/${DIGEST_C}.pdf`, filename: 'third.pdf' },
      ],
      createProjectAsset: async (userId, input) => {
        const name = String(input.name)
        calls.push(name)
        if (name === 'first.pdf') return { ok: false, error: 'limit_exceeded' }
        if (name === 'second.pdf') throw new Error('transient db error')
        return fakeAsset(userId, input, false)
      },
    })
    assert.deepEqual(calls, ['first.pdf', 'second.pdf', 'third.pdf'])
    assert.deepEqual(res, { registered: 0, reused: 1, skipped: 2 })
  })
})

describe('admitOrPersistUserMessage chat upload asset hook', () => {
  function makeStubCtx(overrides: {
    admitKind?: 'admitted' | 'deduplicated'
    persistResult?: { applied: boolean; reason?: 'already_exists' }
    createProjectAsset: (
      userId: string,
      input: ProjectAssetCreateInput,
    ) => Promise<ProjectAssetCreateResult>
  }): BridgeConnectionCtx {
    return {
      uid: 3n,
      connId: 'conn-1',
      cleaned: false,
      userWs: { readyState: 1, send: () => {} },
      admittedDispatches: new Map(),
      enrichmentDispatches: new Map(),
      enrichmentDeadlineChecks: new Map(),
      dispatchHeartbeatTimer: null,
      endpoint: {},
      cleanup: () => {},
      shared: {
        config: {
          promptQueuePreparationTimeoutMs: 5_000,
          dispatchLeaseHeartbeatMs: 60_000,
        },
        log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
        deps: {
          createProjectAsset: overrides.createProjectAsset,
          ...(overrides.admitKind
            ? {
                admitUserTurn: async () =>
                  overrides.admitKind === 'admitted'
                    ? {
                        kind: 'admitted' as const,
                        workspaceMode: null,
                        dispatch: {
                          dispatchId: 'disp-1',
                          agentId: 'main',
                          billingRequestId: 'req-1',
                          attemptNo: 1,
                          leaseEpoch: 1,
                          ownerId: 'conn-1',
                          anchorSeq: 1n,
                        },
                      }
                    : { kind: 'deduplicated' as const, workspaceMode: null },
              }
            : {}),
          ...(overrides.persistResult
            ? {
                persistMasterUserMessage: async () => overrides.persistResult!,
              }
            : {}),
        },
      },
    } as unknown as BridgeConnectionCtx
  }

  test('registers chat file attachment on durable admission, but skips deduplicated and recovery replays', async () => {
    const calls: Array<{ userId: string; input: ProjectAssetCreateInput }> = []
    const createProjectAsset = async (userId: string, input: ProjectAssetCreateInput) => {
      calls.push({ userId, input })
      return fakeAsset(userId, input)
    }

    const frameObj = {
      type: 'inbound.message',
      content: {
        text: '请帮我看这份文档',
        media: [
          {
            kind: 'file',
            url: `/api/media/${DIGEST_A}.pdf`,
            filename: '合同.pdf',
            mimeType: 'application/pdf',
          },
          {
            kind: 'image',
            url: `/api/media/${DIGEST_B}.png`,
            filename: '截图.png',
            mimeType: 'image/png',
          },
        ],
      },
    }

    // This fixture omits resolveUserUploadsDir: collection only awaits in-memory
    // promises, so a check-phase barrier drains the collector without a sleep.
    const ctxAdmit = makeStubCtx({ admitKind: 'admitted', createProjectAsset })
    const clearCtxTimers = (ctx: BridgeConnectionCtx) => {
      for (const s of ctx.enrichmentDispatches.values()) {
        if (s.timer) clearTimeout(s.timer)
      }
      if (ctx.dispatchHeartbeatTimer) clearInterval(ctx.dispatchHeartbeatTimer)
    }
    try {
      const res1 = await admitOrPersistUserMessage({
        ctx: ctxAdmit,
        frameObj,
        frameContent: null,
        recovery: null,
        replyTo: undefined,
        peerId: 'sess-durable-1',
        clientMessageId: 'cmsg-1',
        traceId: null,
        useDispatchAdmission: true,
        validatedRecovery: undefined,
        recoveryJob: undefined,
        turnLog: null,
      })
      assert.equal(res1.ok, true)
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.userId, 'c:3')
      assert.equal(calls[0]!.input.sessionId, 'sess-durable-1')
      assert.equal(calls[0]!.input.name, '合同.pdf')
    } finally {
      clearCtxTimers(ctxAdmit)
    }

    // Deduplicated admission must NOT trigger again
    const ctxDedup = makeStubCtx({ admitKind: 'deduplicated', createProjectAsset })
    await admitOrPersistUserMessage({
      ctx: ctxDedup,
      frameObj,
      frameContent: null,
      recovery: null,
      replyTo: undefined,
      peerId: 'sess-durable-1',
      clientMessageId: 'cmsg-1',
      traceId: null,
      useDispatchAdmission: true,
      validatedRecovery: undefined,
      recoveryJob: undefined,
      turnLog: null,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(calls.length, 1)

    // Automatic recovery replay must NOT trigger again
    const ctxRecovery = makeStubCtx({ admitKind: 'admitted', createProjectAsset })
    try {
      await admitOrPersistUserMessage({
        ctx: ctxRecovery,
        frameObj,
        frameContent: null,
        recovery: null,
        replyTo: undefined,
        peerId: 'sess-durable-1',
        clientMessageId: 'cmsg-2',
        traceId: null,
        useDispatchAdmission: true,
        validatedRecovery: undefined,
        recoveryJob: { jobId: 'rj-1', leaseOwner: 'o', leaseEpoch: 1 } as never,
        turnLog: null,
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(calls.length, 1)
    } finally {
      clearCtxTimers(ctxRecovery)
    }
  })

  test('registers on legacy persist only when newly applied (not already_exists)', async () => {
    const calls: string[] = []
    const createProjectAsset = async (userId: string, input: ProjectAssetCreateInput) => {
      calls.push(String(input.name))
      return fakeAsset(userId, input)
    }
    const frameObj = {
      type: 'inbound.message',
      content: {
        text: '分析表格',
        media: [{ kind: 'file', url: `/api/media/${DIGEST_B}.xlsx`, filename: 'budget.xlsx' }],
      },
    }

    const ctxApplied = makeStubCtx({ persistResult: { applied: true }, createProjectAsset })
    await admitOrPersistUserMessage({
      ctx: ctxApplied,
      frameObj,
      frameContent: null,
      recovery: null,
      replyTo: undefined,
      peerId: 'sess-legacy-1',
      clientMessageId: 'cmsg-l1',
      traceId: null,
      useDispatchAdmission: false,
      validatedRecovery: undefined,
      recoveryJob: undefined,
      turnLog: null,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ['budget.xlsx'])

    const ctxExists = makeStubCtx({
      persistResult: { applied: false, reason: 'already_exists' },
      createProjectAsset,
    })
    await admitOrPersistUserMessage({
      ctx: ctxExists,
      frameObj,
      frameContent: null,
      recovery: null,
      replyTo: undefined,
      peerId: 'sess-legacy-1',
      clientMessageId: 'cmsg-l1',
      traceId: null,
      useDispatchAdmission: false,
      validatedRecovery: undefined,
      recoveryJob: undefined,
      turnLog: null,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ['budget.xlsx'])
  })
})
