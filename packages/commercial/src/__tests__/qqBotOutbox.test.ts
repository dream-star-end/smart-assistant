import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'

import type { ContainerIdentityRepo } from '../auth/containerIdentity.js'
import { makeQqOutboundReceiver } from '../qqbot/receiver.js'

import { MediaFileType } from '@tencent-connect/qqbot-nodejs'

import {
  QqOutboundMediaFormatError,
  QqOutboundMediaTooLargeError,
  expandTextWithQqMediaParts,
  makeQqOutboundMediaResolver,
  normalizeQqMediaKind,
  qqMediaFileType,
} from '../qqbot/outboundMedia.js'
import { drainOneQqOutbox } from '../qqbot/outbox.js'

const SECRET = 'a'.repeat(64)
const OPENID = 'qq-openid-1'
const BINDING_VERSION = 'b'.repeat(32)

interface FakeState {
  status: 'queued' | 'sending' | 'sent' | 'cancelled'
  nextChunk: number
  attempts: number
  lastError?: string
}

function makeOutboxPool(
  payload: unknown,
  options: {
    bindingVersion?: string
    targetOpenid?: string
    activeBindingVersion?: string
    activeOpenid?: string
  } = {},
): { pool: Pool; state: FakeState } {
  const state: FakeState = { status: 'queued', nextChunk: 0, attempts: 0 }
  const bindingVersion = options.bindingVersion ?? BINDING_VERSION
  const targetOpenid = options.targetOpenid ?? OPENID
  const activeBindingVersion = options.activeBindingVersion ?? BINDING_VERSION
  const activeOpenid = options.activeOpenid ?? OPENID
  const query = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    const normalized = sql.trim()
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(normalized)) return { rows: [], rowCount: 0 }
    if (/SELECT id, user_id[\s\S]+FROM qq_outbox/.test(sql)) {
      return state.status === 'queued'
        ? { rows: [{ id: '7', user_id: '42' }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    }
    if (/SELECT bot_openid, binding_version[\s\S]+FROM qq_bot_bindings/.test(sql)) {
      return {
        rows: [{ bot_openid: activeOpenid, binding_version: activeBindingVersion }],
        rowCount: 1,
      }
    }
    if (/SELECT id, binding_version, target_openid, payload/.test(sql)) {
      return state.status === 'queued'
        ? {
            rows: [
              {
                id: '7',
                binding_version: bindingVersion,
                target_openid: targetOpenid,
                payload,
                next_chunk: state.nextChunk,
                attempts: state.attempts,
              },
            ],
            rowCount: 1,
          }
        : { rows: [], rowCount: 0 }
    }
    if (/SET status = 'sending'/.test(sql)) {
      state.status = 'sending'
      return { rows: [], rowCount: 1 }
    }
    if (/SET status = 'sent'/.test(sql)) {
      state.status = 'sent'
      state.nextChunk = Number(params[1])
      return { rows: [], rowCount: 1 }
    }
    if (/SET status = 'queued'/.test(sql)) {
      state.status = 'queued'
      state.attempts = Number(params[1])
      state.lastError = String(params[2])
      return { rows: [], rowCount: 1 }
    }
    if (/SET status = 'cancelled'/.test(sql)) {
      state.status = 'cancelled'
      return { rows: [], rowCount: 1 }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  }
  const client = { query, release() {} }
  return {
    pool: {
      query,
      async connect() {
        return client
      },
    } as unknown as Pool,
    state,
  }
}

describe('QQ outbox Stage A media consumer', () => {
  test('keeps the legacy text payload behavior unchanged', async () => {
    const { pool, state } = makeOutboxPool({ chunks: ['原有文字'] })
    const sent: string[] = []
    assert.equal(
      await drainOneQqOutbox(
        {
          pool,
          sendText: async (openid, text) => {
            assert.equal(openid, OPENID)
            sent.push(text)
          },
        },
        () => 1_000,
      ),
      true,
    )
    assert.deepEqual(sent, ['原有文字'])
    assert.equal(state.status, 'sent')
  })

  test('consumes a media-root tombstone without sending a QQ message', async () => {
    const { pool, state } = makeOutboxPool({ mediaRoot: true })
    let sends = 0
    await drainOneQqOutbox(
      {
        pool,
        sendText: async () => {
          sends += 1
        },
        sendMedia: async () => {
          sends += 1
        },
      },
      () => 1_000,
    )
    assert.equal(sends, 0)
    assert.equal(state.status, 'sent')
  })

  test('resolves and sends a media row for the fenced binding user', async () => {
    const payload = {
      media: {
        type: 'video',
        containerPath: '/home/agent/.openclaude/generated/demo.mp4',
        filename: 'demo.mp4',
        mimeType: 'video/mp4',
      },
    }
    const { pool, state } = makeOutboxPool(payload)
    let sent = 0
    await drainOneQqOutbox(
      {
        pool,
        sendText: async () => {
          throw new Error('text must not be sent')
        },
        resolveMediaPart: async ({ bindingUserId, part }) => {
          assert.equal(bindingUserId, '42')
          assert.equal(part.filename, 'demo.mp4')
          return {
            kind: 'video',
            filename: 'demo.mp4',
            mimeType: 'video/mp4',
            content: Buffer.from('video'),
          }
        },
        sendMedia: async (openid, media) => {
          assert.equal(openid, OPENID)
          assert.equal(media.kind, 'video')
          sent += 1
        },
      },
      () => 1_000,
    )
    assert.equal(sent, 1)
    assert.equal(state.status, 'sent')
  })

  test('binding-version mismatch cancels before resolving or sending media', async () => {
    const { pool, state } = makeOutboxPool(
      {
        media: {
          type: 'file',
          containerPath: '/home/agent/.openclaude/generated/report.pdf',
          filename: 'report.pdf',
        },
      },
      { activeBindingVersion: 'c'.repeat(32) },
    )
    let touched = false
    await drainOneQqOutbox(
      {
        pool,
        sendText: async () => {
          touched = true
        },
        resolveMediaPart: async () => {
          touched = true
          throw new Error('must not resolve')
        },
        sendMedia: async () => {
          touched = true
        },
      },
      () => 1_000,
    )
    assert.equal(touched, false)
    assert.equal(state.status, 'cancelled')
  })

  test('transient media failure stays queued with uncapped retry semantics', async () => {
    const { pool, state } = makeOutboxPool({
      media: {
        type: 'image',
        containerPath: '/home/agent/.openclaude/generated/result.png',
        filename: 'result.png',
      },
    })
    await drainOneQqOutbox(
      {
        pool,
        sendText: async () => {},
        resolveMediaPart: async () => ({
          kind: 'image',
          filename: 'result.png',
          content: Buffer.from('png'),
        }),
        sendMedia: async () => {
          throw new Error('QQ upload unavailable')
        },
      },
      () => 1_000,
    )
    assert.equal(state.status, 'queued')
    assert.equal(state.attempts, 1)
    assert.equal(state.lastError, 'QQ upload unavailable')
  })

  test('oversize is terminal only after its explicit QQ notice succeeds', async () => {
    const payload = {
      media: {
        type: 'voice',
        containerPath: '/home/agent/.openclaude/generated/large.wav',
        filename: 'large.wav',
      },
    }
    const first = makeOutboxPool(payload)
    const notices: string[] = []
    await drainOneQqOutbox(
      {
        pool: first.pool,
        sendText: async (_openid, text) => {
          notices.push(text)
        },
        resolveMediaPart: async () => {
          throw new QqOutboundMediaTooLargeError('超过 QQ 语音 20 MB 上限')
        },
        sendMedia: async () => {
          throw new Error('must not upload')
        },
      },
      () => 1_000,
    )
    assert.deepEqual(notices, ['超过 QQ 语音 20 MB 上限'])
    assert.equal(first.state.status, 'sent')

    const second = makeOutboxPool(payload)
    await drainOneQqOutbox(
      {
        pool: second.pool,
        sendText: async () => {
          throw new Error('QQ notice unavailable')
        },
        resolveMediaPart: async () => {
          throw new QqOutboundMediaTooLargeError('超过 QQ 语音 20 MB 上限')
        },
        sendMedia: async () => {
          throw new Error('must not upload')
        },
      },
      () => 1_000,
    )
    assert.equal(second.state.status, 'queued')
    assert.equal(second.state.attempts, 1)
    assert.equal(second.state.lastError, 'QQ notice unavailable')
  })

  test('unsupported QQ media format is terminal only after its explicit notice succeeds', async () => {
    const { pool, state } = makeOutboxPool({
      media: {
        type: 'image',
        containerPath: '/home/agent/.openclaude/generated/tiny.png',
        filename: 'tiny.png',
      },
    })
    const notices: string[] = []
    await drainOneQqOutbox(
      {
        pool,
        sendText: async (_openid, text) => {
          notices.push(text)
        },
        resolveMediaPart: async () => ({
          kind: 'image',
          filename: 'tiny.png',
          content: Buffer.from('png'),
        }),
        sendMedia: async () => {
          throw new QqOutboundMediaFormatError('QQ 不支持“tiny.png”的当前媒体格式')
        },
      },
      () => 1_000,
    )
    assert.deepEqual(notices, ['QQ 不支持“tiny.png”的当前媒体格式'])
    assert.equal(state.status, 'sent')
  })
})

describe('QQ outbound media contracts', () => {
  test('maps all four QQ media types to the Tencent SDK contract', () => {
    assert.equal(qqMediaFileType('image'), MediaFileType.IMAGE)
    assert.equal(qqMediaFileType('video'), MediaFileType.VIDEO)
    assert.equal(qqMediaFileType('voice'), MediaFileType.VOICE)
    assert.equal(qqMediaFileType('file'), MediaFileType.FILE)
  })

  test('only QQ-native wav/mp3/silk stay voice; other audio is sent as a file', () => {
    assert.equal(normalizeQqMediaKind('voice', 'answer.wav'), 'voice')
    assert.equal(normalizeQqMediaKind('voice', 'answer.MP3'), 'voice')
    assert.equal(normalizeQqMediaKind('voice', 'answer.silk'), 'voice')
    assert.equal(normalizeQqMediaKind('voice', 'answer.ogg'), 'file')
    assert.equal(normalizeQqMediaKind('voice', 'answer.oga'), 'file')
    assert.equal(normalizeQqMediaKind('voice', 'answer.amr'), 'file')
  })

  test('extracts every supported final-answer path without the WeChat five-file cap', () => {
    const paths = [
      'one.png',
      'two.jpg',
      'three.mp4',
      'four.wav',
      'five.pdf',
      'six.zip',
      'seven.ogg',
      'eight.7z',
      'nine.py',
    ].map((name) => `/home/agent/.openclaude/generated/${name}`)
    const expanded = expandTextWithQqMediaParts(`文件如下：\n${paths.join('\n')}\n请查收。`)

    assert.equal(expanded.text, '文件如下：\n\n请查收。')
    assert.deepEqual(
      expanded.media.map(({ type, filename }) => ({ type, filename })),
      [
        { type: 'image', filename: 'one.png' },
        { type: 'image', filename: 'two.jpg' },
        { type: 'video', filename: 'three.mp4' },
        { type: 'voice', filename: 'four.wav' },
        { type: 'file', filename: 'five.pdf' },
        { type: 'file', filename: 'six.zip' },
        { type: 'file', filename: 'seven.ogg' },
        { type: 'file', filename: 'eight.7z' },
        { type: 'file', filename: 'nine.py' },
      ],
    )
  })

  test('enforces the SDK image ceiling after resolving the current user file', async () => {
    const resolve = makeQqOutboundMediaResolver({
      resolveUserMediaDirs: async () => ({
        kind: 'fail',
        reason: 'remote-host',
        uid: 42,
        hostUuid: 'host-1',
        uploads: '/remote/uploads',
        generated: '/remote/generated',
        logCtx: {},
      }),
      pullRemoteHostMedia: async () => Buffer.alloc(30 * 1024 * 1024 + 1),
    })

    await assert.rejects(
      resolve({
        bindingUserId: '42',
        part: {
          type: 'image',
          containerPath: '/home/agent/.openclaude/generated/large.png',
          filename: 'large.png',
        },
      }),
      (err) => {
        assert.ok(err instanceof QqOutboundMediaTooLargeError)
        assert.match(err.userMessage, /QQ 图片 30 MB 上限/)
        return true
      },
    )
  })

  test('does not let WeChat media sniffing upgrade unsupported QQ audio to voice', async () => {
    const resolve = makeQqOutboundMediaResolver({
      resolveUserMediaDirs: async () => ({
        kind: 'fail',
        reason: 'remote-host',
        uid: 42,
        hostUuid: 'host-1',
        uploads: '/remote/uploads',
        generated: '/remote/generated',
        logCtx: {},
      }),
      pullRemoteHostMedia: async () => Buffer.from('OggS fake audio'),
    })

    const media = await resolve({
      bindingUserId: '42',
      part: {
        type: 'voice',
        containerPath: '/home/agent/.openclaude/generated/answer.ogg',
        filename: 'answer.ogg',
      },
    })
    assert.equal(media.kind, 'file')
  })
})

function makeRepo(): ContainerIdentityRepo {
  const secretHash = createHash('sha256').update(Buffer.from(SECRET, 'hex')).digest()
  return {
    async findActiveByHostAndBoundIp() {
      return {
        id: 7,
        user_id: 42,
        bound_ip: '172.31.0.7',
        host_uuid: 'host-1',
        secret_hash: secretHash,
      }
    },
  }
}

function makePool(options: { rebindBeforeEnqueue?: boolean } = {}): {
  pool: Pool
  inserted: Array<{ deliveryId: string; payload: unknown }>
} {
  const inserted: Array<{ deliveryId: string; payload: unknown }> = []
  let bindingReads = 0
  const query = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    if (/FROM qq_bot_bindings/.test(sql)) {
      bindingReads += 1
      const rebound = options.rebindBeforeEnqueue === true && bindingReads > 1
      return {
        rows: [
          {
            user_id: '42',
            bot_openid: rebound ? 'qq-openid-2' : OPENID,
            binding_version: rebound ? 'c'.repeat(32) : BINDING_VERSION,
            bound_at: '1',
            last_interaction_at: '1',
          },
        ],
        rowCount: 1,
      }
    }
    if (/INSERT INTO qq_outbox/.test(sql)) {
      inserted.push({
        deliveryId: String(params[0]),
        payload: JSON.parse(String(params[6])),
      })
      return { rows: [], rowCount: 1 }
    }
    if (/SELECT id, status, binding_version, target_openid/.test(sql)) {
      return {
        rows: [
          {
            id: '9',
            status: 'queued',
            binding_version: BINDING_VERSION,
            target_openid: OPENID,
          },
        ],
        rowCount: 1,
      }
    }
    if (/delivery_id = ANY/.test(sql)) {
      const deliveryIds = params[1] as string[]
      return {
        rows: deliveryIds.map((deliveryId) => ({
          delivery_id: deliveryId,
          status: 'queued',
        })),
        rowCount: deliveryIds.length,
      }
    }
    if (/DELETE FROM qq_running_sessions/.test(sql)) {
      return { rows: [], rowCount: 1 }
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) {
      return { rows: [], rowCount: 0 }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  }
  const client = { query, release() {} }
  return {
    pool: {
      query,
      async connect() {
        return client
      },
    } as unknown as Pool,
    inserted,
  }
}

function makeReq(body: unknown): IncomingMessage {
  const req = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage
  req.method = 'POST'
  req.headers = { authorization: `Bearer oc-v3.7.${SECRET}` }
  return req
}

function makeRes(): {
  res: ServerResponse
  read: () => { status: number | undefined; body: unknown }
} {
  let body = ''
  const res = {
    statusCode: undefined as number | undefined,
    headersSent: false,
    setHeader() {},
    writeHead(this: { headersSent: boolean }, nextStatus: number) {
      ;(this as { statusCode?: number }).statusCode = nextStatus
      this.headersSent = true
    },
    end(chunk?: string) {
      if (chunk) body += chunk
    },
  } as unknown as ServerResponse
  return {
    res,
    read: () => ({ status: res.statusCode, body: body ? JSON.parse(body) : null }),
  }
}

test('QQ outbound accepts the gateway wire payload including createdAt', async () => {
  const { pool, inserted } = makePool()
  const handler = makeQqOutboundReceiver({ pool, identityRepo: makeRepo() })
  const response = makeRes()

  await handler(
    makeReq({
      sessionId: 'wsess-0123456789abcdef',
      channel: 'qqbot',
      outboundId: '0123456789abcdef.wxlive.1.final',
      peer: { kind: 'dm', meta: { senderId: OPENID } },
      blocks: [{ kind: 'text', text: 'QQ端到端测试通过', messageId: 'msg-1' }],
      createdAt: 1_784_799_592_927,
      isFinal: true,
      traceId: '0123456789abcdef0123456789abcdef',
    }),
    response.res,
    { hostUuid: 'host-1', boundIp: '172.31.0.7' },
  )

  assert.equal(response.read().status, 202)
  assert.deepEqual(response.read().body, { ok: true, outcome: 'queued', outboxId: 9 })
  assert.equal(inserted.length, 1)
  assert.deepEqual(inserted[0]?.payload, { chunks: ['QQ端到端测试通过'] })
})

test('QQ outbound queues text first and each final-answer media path after it', async () => {
  const { pool, inserted } = makePool()
  const handler = makeQqOutboundReceiver({ pool, identityRepo: makeRepo() })
  const response = makeRes()

  await handler(
    makeReq({
      sessionId: 'wsess-0123456789abcdef',
      channel: 'qqbot',
      outboundId: '0123456789abcdef.media.1.final',
      peer: { kind: 'dm', meta: { senderId: OPENID } },
      blocks: [
        {
          kind: 'text',
          text: [
            '都准备好了：',
            '/home/agent/.openclaude/generated/photo.jpg',
            '/home/agent/.openclaude/generated/voice.wav',
            '/home/agent/.openclaude/generated/report.pdf',
          ].join('\n'),
        },
      ],
      isFinal: true,
      traceId: '0123456789abcdef0123456789abcdef',
    }),
    response.res,
    { hostUuid: 'host-1', boundIp: '172.31.0.7' },
  )

  assert.equal(response.read().status, 202)
  assert.deepEqual(
    inserted.map(({ payload }) => payload),
    [
      { chunks: ['都准备好了：'] },
      {
        media: {
          type: 'image',
          containerPath: '/home/agent/.openclaude/generated/photo.jpg',
          filename: 'photo.jpg',
          mimeType: 'image/jpeg',
        },
      },
      {
        media: {
          type: 'voice',
          containerPath: '/home/agent/.openclaude/generated/voice.wav',
          filename: 'voice.wav',
          mimeType: 'audio/wav',
        },
      },
      {
        media: {
          type: 'file',
          containerPath: '/home/agent/.openclaude/generated/report.pdf',
          filename: 'report.pdf',
          mimeType: 'application/pdf',
        },
      },
    ],
  )
  assert.equal(new Set(inserted.map(({ deliveryId }) => deliveryId)).size, 4)
})

test('QQ outbound keeps a silent root tombstone for a media-only final answer', async () => {
  const { pool, inserted } = makePool()
  const handler = makeQqOutboundReceiver({ pool, identityRepo: makeRepo() })
  const response = makeRes()

  await handler(
    makeReq({
      sessionId: 'wsess-0123456789abcdef',
      channel: 'qqbot',
      outboundId: '0123456789abcdef.media.only',
      peer: { kind: 'dm', meta: { senderId: OPENID } },
      blocks: [
        {
          kind: 'text',
          text: '/home/agent/.openclaude/generated/result.mp4',
        },
      ],
    }),
    response.res,
    { hostUuid: 'host-1', boundIp: '172.31.0.7' },
  )

  assert.equal(response.read().status, 202)
  assert.deepEqual(
    inserted.map(({ payload }) => payload),
    [
      { mediaRoot: true },
      {
        media: {
          type: 'video',
          containerPath: '/home/agent/.openclaude/generated/result.mp4',
          filename: 'result.mp4',
          mimeType: 'video/mp4',
        },
      },
    ],
  )
})

test('QQ outbound rejects a late old-OpenID reply if the binding changes before enqueue', async () => {
  const { pool, inserted } = makePool({ rebindBeforeEnqueue: true })
  const handler = makeQqOutboundReceiver({ pool, identityRepo: makeRepo() })
  const response = makeRes()

  await handler(
    makeReq({
      sessionId: 'wsess-0123456789abcdef',
      channel: 'qqbot',
      outboundId: '0123456789abcdef.binding.race',
      peer: { kind: 'dm', meta: { senderId: OPENID } },
      blocks: [
        {
          kind: 'text',
          text: '/home/agent/.openclaude/generated/private.pdf',
        },
      ],
    }),
    response.res,
    { hostUuid: 'host-1', boundIp: '172.31.0.7' },
  )

  assert.equal(response.read().status, 410)
  assert.equal(inserted.length, 0)
})
