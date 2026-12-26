/**
 * connectors 纯逻辑单测(无 DB):
 *   - registry:目录形状 / 参数严格校验(未知字段拒绝)/ 结果 allowlist Clean
 *   - 结果硬限(256KB / 深度8 / 数组200)
 *   - ledger classifyForExecute 状态机纯逻辑全路径
 *   - 确认卡 summary/detail 构造(含"detail 不含文件内容"防泄漏)
 *   - RPC 信封:401(身份失败)/ 业务错误 200 {kind:'error',code,...guidance} / canary 防泄漏
 *   - 用户路由 401(无 Bearer)
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, test } from 'node:test'
import type { Pool } from 'pg'
import { ConnectorError } from '../connectors/errors.js'
import { dispatchConnectorsRoute } from '../connectors/handlers.js'
import { classifyForExecute, writeFinalizeStatus } from '../connectors/ledger.js'
import { oauthCookieName, startOauthPending } from '../connectors/oauthPending.js'
import { resetPool, setPoolOverride } from '../db/index.js'
import {
  type ConnectorRedis,
  checkFeishuScopes,
  normalizeScopes,
  startLeaseRenewal,
} from '../connectors/providers/feishu.js'
import { presetImapConfig } from '../connectors/providers/imap.js'
import {
  RESULT_MAX_ARRAY,
  enforceResultLimits,
  isMaybeDelivered,
  mapFetchFailure,
  mapUpstreamStatus,
  readBoundedBody,
  readBoundedJson,
  truncateText,
} from '../connectors/providers/shared.js'
import {
  CONNECTOR_PROVIDERS,
  DB_PROVIDER_IDS,
  cleanActionResult,
  getActionDecl,
  getProviderDecl,
  isDbProvider,
  validateActionParams,
} from '../connectors/registry.js'
import { makeConnectorsRpcHandler } from '../connectors/rpc.js'
import { buildWriteDetail, buildWriteSummary, requireAction } from '../connectors/service.js'
import { HttpError } from '../http/util.js'
import {
  connectorRpcErrorEnvelope,
  connectorRpcReplayEnvelope,
} from '../plugins/pluginErrorGuidance.js'
import { PluginRuntimeFacadeError } from '../plugins/runtime.js'

// ─── registry ────────────────────────────────────────────────────────────

describe('registry 目录', () => {
  test('五 provider 齐全;github 只读;写 action 标记正确(§1 矩阵)', () => {
    assert.deepEqual(Object.keys(CONNECTOR_PROVIDERS).sort(), [
      'feishu',
      'github',
      'imap',
      'notion',
      'webdav',
    ])
    // github 全只读
    for (const a of CONNECTOR_PROVIDERS.github.actions) {
      assert.equal(a.readOnly, true, `github ${a.id} must be readOnly`)
    }
    // 写 action 清单 = 设计 §1 的 ★ 集
    const writes: string[] = []
    for (const p of Object.values(CONNECTOR_PROVIDERS)) {
      for (const a of p.actions) if (!a.readOnly) writes.push(`${p.id}/${a.id}`)
    }
    assert.deepEqual(writes.sort(), [
      'feishu/create_calendar_event',
      'feishu/send_message',
      'imap/send_email',
      'notion/create_page',
      'webdav/put_file',
    ])
    // send 类标记
    assert.equal(getActionDecl('imap', 'send_email')?.sendClass, true)
    assert.equal(getActionDecl('feishu', 'send_message')?.sendClass, true)
    assert.notEqual(getActionDecl('webdav', 'put_file')?.sendClass, true)
  })

  test('DB provider 集合不含 github(§4:github 无 connections 行)', () => {
    assert.deepEqual([...DB_PROVIDER_IDS].sort(), ['feishu', 'imap', 'notion', 'webdav'])
    assert.equal(isDbProvider('github'), false)
    assert.equal(isDbProvider('webdav'), true)
  })

  test('getProviderDecl / getActionDecl 未知返回 null', () => {
    assert.equal(getProviderDecl('nope'), null)
    assert.equal(getActionDecl('webdav', 'nope'), null)
    assert.equal(getActionDecl('nope', 'list_dir'), null)
  })

  test('requireAction 未知抛 ACTION_UNKNOWN', () => {
    assert.throws(
      () => requireAction('webdav', 'rm_rf'),
      (e: unknown) => e instanceof ConnectorError && e.code === 'ACTION_UNKNOWN',
    )
  })
})

describe('validateActionParams(TypeBox 严格)', () => {
  const sendEmail = getActionDecl('imap', 'send_email')!

  test('合法参数通过', () => {
    const p = validateActionParams(sendEmail.params, {
      to: ['a@b.com'],
      subject: 'hi',
      text: 'body',
    })
    assert.deepEqual(p.to, ['a@b.com'])
  })

  test('未知字段拒绝(additionalProperties:false)', () => {
    assert.throws(
      () =>
        validateActionParams(sendEmail.params, {
          to: ['a@b.com'],
          subject: 'hi',
          text: 'body',
          bcc: ['x@y.com'], // 未声明字段
        }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'VALIDATION_FAILED',
    )
  })

  test('缺必填 / 类型错 / 越界拒绝', () => {
    assert.throws(
      () => validateActionParams(sendEmail.params, { subject: 'hi', text: 'b' }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'VALIDATION_FAILED',
    )
    assert.throws(
      () => validateActionParams(sendEmail.params, { to: 'a@b.com', subject: 'x', text: 'b' }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'VALIDATION_FAILED',
    )
    assert.throws(
      () =>
        validateActionParams(sendEmail.params, {
          to: Array.from({ length: 21 }, (_, i) => `u${i}@x.com`), // >20
          subject: 'x',
          text: 'b',
        }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'VALIDATION_FAILED',
    )
  })

  test('params 为 undefined 时按 {} 校验(无参 action)', () => {
    const listMailboxes = getActionDecl('imap', 'list_mailboxes')!
    assert.deepEqual(validateActionParams(listMailboxes.params, undefined), {})
  })
})

describe('cleanActionResult(结果 allowlist)', () => {
  test('白名单外字段被剥离(上游多余字段不外泄)', () => {
    const decl = getActionDecl('notion', 'search')!
    const cleaned = cleanActionResult(decl.result, {
      results: [
        {
          id: 'x',
          object: 'page',
          title: 't',
          url: 'https://notion.so/x',
          internalToken: 'LEAK', // 白名单外
        },
      ],
      requestId: 'LEAK2', // 白名单外
    }) as Record<string, unknown>
    assert.equal(JSON.stringify(cleaned).includes('LEAK'), false)
    assert.deepEqual(Object.keys(cleaned), ['results'])
  })

  test('形状不符(编程错误)→ INTERNAL', () => {
    const decl = getActionDecl('notion', 'search')!
    assert.throws(
      () => cleanActionResult(decl.result, { results: 'not-an-array' }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'INTERNAL',
    )
  })
})

describe('enforceResultLimits(§6 硬限)', () => {
  test('数组 >200 拒绝', () => {
    assert.throws(
      () => enforceResultLimits({ arr: Array.from({ length: RESULT_MAX_ARRAY + 1 }, () => 1) }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'RESULT_TOO_LARGE',
    )
  })
  test('深度 >8 拒绝', () => {
    let v: Record<string, unknown> = { leaf: 1 }
    for (let i = 0; i < 9; i++) v = { nest: v }
    assert.throws(
      () => enforceResultLimits(v),
      (e: unknown) => e instanceof ConnectorError && e.code === 'RESULT_TOO_LARGE',
    )
  })
  test('>256KB 拒绝;正常大小通过', () => {
    assert.throws(
      () => enforceResultLimits({ s: 'x'.repeat(257 * 1024) }),
      (e: unknown) => e instanceof ConnectorError && e.code === 'RESULT_TOO_LARGE',
    )
    assert.deepEqual(enforceResultLimits({ ok: true }), { ok: true })
  })
})

// ─── ledger 状态机纯逻辑 ─────────────────────────────────────────────────

describe('classifyForExecute(状态机全路径)', () => {
  const future = new Date(Date.now() + 60_000)
  const past = new Date(Date.now() - 60_000)
  const row = (status: string, expires: Date) =>
    ({ status, expires_at: expires, error_code: null, result_digest: null }) as never

  test('executing → in_progress', () => {
    assert.deepEqual(classifyForExecute(row('executing', future)), { kind: 'in_progress' })
  })
  test('终态 → replay(带 errorCode/resultDigest)', () => {
    for (const s of ['succeeded', 'failed', 'unknown', 'expired', 'denied']) {
      const r = classifyForExecute({
        status: s as never,
        expires_at: past,
        error_code: 'E',
        result_digest: 'd',
      })
      assert.deepEqual(r, { kind: 'replay', status: s, errorCode: 'E', resultDigest: 'd' })
    }
  })
  test('pending → not_approved(即使未过期)', () => {
    assert.deepEqual(classifyForExecute(row('pending', future)), { kind: 'not_approved' })
  })
  test('approved 未过期 → ok;过期 → expired', () => {
    assert.deepEqual(classifyForExecute(row('approved', future)), { kind: 'ok' })
    assert.deepEqual(classifyForExecute(row('approved', past)), { kind: 'expired' })
  })
  test('approved 恰好到期(边界 ≤)→ expired', () => {
    const now = Date.now()
    assert.deepEqual(classifyForExecute(row('approved', new Date(now)), now), { kind: 'expired' })
  })
})

// ─── summary / detail ────────────────────────────────────────────────────

describe('buildWriteSummary / buildWriteDetail', () => {
  test('send_email 摘要含主题与收件人;≤2000', () => {
    const s = buildWriteSummary(
      'imap',
      'send_email',
      { to: ['boss@corp.com'], cc: ['x@y.com'], subject: '周报', text: 'A'.repeat(5000) },
      'me@qq.com',
    )
    assert.ok(s.includes('周报'))
    assert.ok(s.includes('boss@corp.com'))
    assert.ok(s.length <= 2000)
  })
  test('put_file detail = 路径/大小/sha256,**不含**文件内容(防确认页泄漏)', () => {
    const content = Buffer.from('hello world').toString('base64')
    const d = buildWriteDetail('webdav', 'put_file', { path: '/a.txt', contentBase64: content })
    assert.equal(d.kind, 'file')
    assert.equal(d.path, '/a.txt')
    assert.equal(d.sizeBytes, 11)
    assert.match(String(d.sha256), /^[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(d).includes(content), false)
  })
  test('send_email detail 含完整正文(批准针对服务端存参 §3②)', () => {
    const d = buildWriteDetail('imap', 'send_email', {
      to: ['a@b.com'],
      subject: 's',
      text: '完整正文'.repeat(100),
    })
    assert.equal(d.kind, 'email')
    assert.equal(String(d.text).length, '完整正文'.repeat(100).length)
  })
  test('知识星球编辑确认详情展示服务端快照中实际保留的媒体 ID', () => {
    const d = buildWriteDetail('knowledge-planet', 'edit_topic', {
      groupId: '123456789',
      topicId: '223456789',
      text: '正文',
      editSnapshot: {
        previousText: '旧正文',
        keepImageIds: ['323456789'],
        keepFileIds: ['423456789'],
      },
    })
    assert.deepEqual(d.existingImageIds, ['323456789'])
    assert.deepEqual(d.existingFileIds, ['423456789'])
  })
  test('未登记 write action 兜底 detail 返回 params 原样', () => {
    const d = buildWriteDetail('x', 'y', { a: 1 })
    assert.deepEqual(d, { kind: 'params', params: { a: 1 } })
  })
})

// ─── 上游错误映射(canary) ───────────────────────────────────────────────

describe('mapUpstreamStatus(不透传上游 body)', () => {
  test('状态映射矩阵', () => {
    assert.equal(mapUpstreamStatus(401, 'x').code, 'UPSTREAM_AUTH_FAILED')
    assert.equal(mapUpstreamStatus(403, 'x').code, 'UPSTREAM_AUTH_FAILED')
    assert.equal(mapUpstreamStatus(404, 'x').code, 'UPSTREAM_NOT_FOUND')
    assert.equal(mapUpstreamStatus(429, 'x').code, 'UPSTREAM_RATE_LIMITED')
    assert.equal(mapUpstreamStatus(500, 'x').code, 'UPSTREAM_ERROR')
    assert.equal(mapUpstreamStatus(418, 'x').code, 'UPSTREAM_ERROR')
  })
})

// ─── P1#4:写送达不确定性(pre-dispatch vs post-dispatch)─────────────────────

describe('mapUpstreamStatus / mapFetchFailure 的 maybeDelivered 标记(P1#4)', () => {
  test('5xx = 服务端可能已处理 → maybeDelivered', () => {
    for (const s of [500, 502, 503, 504]) {
      const e = mapUpstreamStatus(s, 'notion')
      assert.equal(e.code, 'UPSTREAM_ERROR')
      assert.equal(isMaybeDelivered(e), true, `status ${s} 应标 maybeDelivered`)
    }
  })
  test('明确 4xx(400/409/422/404/401/403/429)= 服务端拒绝 → 不标(确定未写入)', () => {
    for (const s of [400, 409, 422]) {
      assert.equal(isMaybeDelivered(mapUpstreamStatus(s, 'feishu')), false, `status ${s}`)
    }
    for (const s of [401, 403, 404, 429]) {
      assert.equal(isMaybeDelivered(mapUpstreamStatus(s, 'feishu')), false, `status ${s}`)
    }
  })
  test('post-dispatch socket 断裂(ECONNRESET,含 undici .cause 包裹)→ maybeDelivered', () => {
    const raw = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })
    const e = mapFetchFailure(raw, 'webdav')
    assert.equal(e.code, 'UPSTREAM_ERROR')
    assert.equal(isMaybeDelivered(e), true)
  })
  test('已建连后超时(AbortError)→ UPSTREAM_TIMEOUT + maybeDelivered', () => {
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' })
    const e = mapFetchFailure(abort, 'feishu')
    assert.equal(e.code, 'UPSTREAM_TIMEOUT')
    assert.equal(isMaybeDelivered(e), true)
  })
  test('pre-dispatch 连接失败(ECONNREFUSED/ENOTFOUND/连接超时)= 未送出 → 不标', () => {
    const refused = mapFetchFailure({ code: 'ECONNREFUSED' }, 'webdav')
    assert.equal(refused.code, 'UPSTREAM_ERROR')
    assert.equal(isMaybeDelivered(refused), false)
    const dns = mapFetchFailure({ code: 'ENOTFOUND' }, 'notion')
    assert.equal(isMaybeDelivered(dns), false)
    const connTimeout = mapFetchFailure({ code: 'UND_ERR_CONNECT_TIMEOUT' }, 'feishu')
    assert.equal(connTimeout.code, 'UPSTREAM_TIMEOUT')
    assert.equal(isMaybeDelivered(connTimeout), false, '连接期超时=未送出,不标')
  })
})

describe('body 读取阶段断连(P1#4 Codex R2:2xx headers 后 body stream 断开)', () => {
  test('响应头已到、body stream 中途 error → maybeDelivered(写路径→unknown)', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
      },
    })
    const res = new Response(stream, { status: 200 })
    await assert.rejects(
      readBoundedBody(res, 4096, 'notion'),
      (e: unknown) =>
        e instanceof ConnectorError && e.code === 'UPSTREAM_ERROR' && isMaybeDelivered(e),
    )
  })
  test('2xx 后响应体非 JSON/截断 → maybeDelivered(写路径→unknown,不误判 failed)', async () => {
    const res = new Response('<html>not json</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })
    await assert.rejects(
      readBoundedJson(res, 4096, 'feishu'),
      (e: unknown) =>
        e instanceof ConnectorError && e.code === 'UPSTREAM_ERROR' && isMaybeDelivered(e),
    )
  })
  test('正常 2xx JSON body 不受影响', async () => {
    const res = new Response(JSON.stringify({ ok: 1 }), { status: 200 })
    assert.deepEqual(await readBoundedJson(res, 4096, 'notion'), { ok: 1 })
  })
  test('2xx body 超上限 → RESULT_TOO_LARGE + maybeDelivered(写路径→unknown,Codex R3)', async () => {
    const res = new Response('x'.repeat(5000), { status: 200 })
    await assert.rejects(
      readBoundedBody(res, 1024, 'notion'),
      (e: unknown) =>
        e instanceof ConnectorError && e.code === 'RESULT_TOO_LARGE' && isMaybeDelivered(e),
    )
  })
})

describe('writeFinalizeStatus(P1#4:Notion/飞书/WebDAV 服务端已收包后断连)', () => {
  test('post-dispatch 断连 / 5xx / 已建连超时 → unknown(不盲重试防重复写)', () => {
    assert.equal(
      writeFinalizeStatus(
        mapFetchFailure(
          Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }),
          'notion',
        ),
      ),
      'unknown',
    )
    assert.equal(writeFinalizeStatus(mapUpstreamStatus(502, 'feishu')), 'unknown')
    // 到达 rpc catch 的错误恒为 provider 已映射的 ConnectorError(已建连后 AbortError→timeout+标)
    assert.equal(
      writeFinalizeStatus(
        mapFetchFailure(Object.assign(new Error('x'), { name: 'AbortError' }), 'feishu'),
      ),
      'unknown',
    )
  })
  test('确定未送达(校验错 / 明确 4xx / 门限拒绝 / pre-dispatch 连接失败)→ failed', () => {
    assert.equal(writeFinalizeStatus(new ConnectorError('VALIDATION_FAILED')), 'failed')
    assert.equal(writeFinalizeStatus(new ConnectorError('SEND_DAILY_CAP')), 'failed')
    assert.equal(writeFinalizeStatus(mapUpstreamStatus(404, 'webdav')), 'failed')
    assert.equal(writeFinalizeStatus(mapUpstreamStatus(409, 'notion')), 'failed')
    assert.equal(writeFinalizeStatus(mapFetchFailure({ code: 'ECONNREFUSED' }, 'webdav')), 'failed')
  })
})

// ─── P2#12:飞书 granted scopes 校验 ─────────────────────────────────────────

describe('checkFeishuScopes / normalizeScopes(P2#12)', () => {
  const REQUIRED = [
    'docx:document:readonly',
    'calendar:calendar.event:read',
    'calendar:calendar.event:create',
    'im:message:send_as_bot',
  ]
  test('normalizeScopes:空白/逗号切分 + trim + 去重保序', () => {
    assert.deepEqual(normalizeScopes('  a  b,c , a  '), ['a', 'b', 'c'])
    assert.deepEqual(normalizeScopes(''), [])
  })
  test('全部必需授予 → verified,missing 空', () => {
    const r = checkFeishuScopes(REQUIRED.join(' '))
    assert.equal(r.verified, true)
    assert.deepEqual(r.missing, [])
  })
  test('部分授权(缺 calendar create + im send)→ missing 非空 → 调用方拒绑', () => {
    const r = checkFeishuScopes('docx:document:readonly calendar:calendar.event:read')
    assert.equal(r.verified, false)
    assert.deepEqual(r.missing.sort(), ['calendar:calendar.event:create', 'im:message:send_as_bot'])
  })
  test('多余 scope 不影响 verified', () => {
    const r = checkFeishuScopes(`${REQUIRED.join(' ')} extra:scope another:one`)
    assert.equal(r.verified, true)
    assert.deepEqual(r.missing, [])
  })
  test('飞书未回报 scope(空串)→ fail-closed:missing=全部必需集,verified=false(拒绝绑定)', () => {
    // Codex R2 P2#12:空 granted 不再放行(旧行为 missing=[] 会激活全写能力=fail-open),
    // 现视为"全部必需 scope 都缺"→ 调用方(handler)据 missing 非空拒绝绑定。
    const r = checkFeishuScopes('')
    assert.equal(r.verified, false)
    assert.deepEqual(r.missing.sort(), [...REQUIRED].sort())
    assert.deepEqual(r.granted, [])
  })
})

// ─── P1#3:飞书刷新锁续租(compare-and-PEXPIRE)─────────────────────────────

describe('startLeaseRenewal(P1#3:锁续租 + lease 丢失中止)', () => {
  test('持有期间周期性续租成功 → 不触发 onLost', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const renewCalls: unknown[][] = []
    const redis: ConnectorRedis = {
      async eval(_script, _n, ...args) {
        renewCalls.push(args)
        return 1 // 始终持有
      },
    }
    let lost = false
    const stop = startLeaseRenewal({
      redis,
      lockKey: 'k',
      lease: 'lease-1',
      ttlMs: 30_000,
      intervalMs: 10,
      onLost: () => {
        lost = true
      },
    })
    t.mock.timers.tick(9)
    assert.equal(renewCalls.length, 0)
    t.mock.timers.tick(1)
    await Promise.resolve()
    t.mock.timers.tick(10)
    await Promise.resolve()
    assert.equal(lost, false)
    assert.equal(renewCalls.length, 2)
    stop()
    // 每次续租带 lockKey + lease + ttl(compare-and-PEXPIRE 语义)
    assert.equal(renewCalls[0]![0], 'k')
    assert.equal(renewCalls[0]![1], 'lease-1')
    assert.equal(renewCalls[0]![2], 30_000)
  })

  test('lease 被抢走(eval 返回 0)→ 调 onLost(据此 abort 在飞请求)', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const redis: ConnectorRedis = {
      async eval() {
        return 0 // 续租失败=锁已不在我手
      },
    }
    let lost = 0
    const stop = startLeaseRenewal({
      redis,
      lockKey: 'k',
      lease: 'lease-x',
      ttlMs: 1_000,
      intervalMs: 10,
      onLost: () => {
        lost += 1
      },
    })
    t.mock.timers.tick(10)
    await Promise.resolve()
    assert.equal(lost, 1, 'lease 丢失必须触发 onLost')
    stop()
  })

  test('Redis 抖动(eval 抛错)→ 不误报 onLost(真 fencing 在 DB CAS)', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let attempts = 0
    const redis: ConnectorRedis = {
      async eval() {
        attempts++
        throw new Error('redis down')
      },
    }
    let lost = false
    const stop = startLeaseRenewal({
      redis,
      lockKey: 'k',
      lease: 'l',
      ttlMs: 1_000,
      intervalMs: 10,
      onLost: () => {
        lost = true
      },
    })
    t.mock.timers.tick(10)
    await Promise.resolve()
    t.mock.timers.tick(10)
    await Promise.resolve()
    assert.equal(attempts, 2, '抖动后仍需尝试续租')
    assert.equal(lost, false)
    stop()
  })

  test('stop() 后不再续租(幂等)', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let calls = 0
    const redis: ConnectorRedis = {
      async eval() {
        calls += 1
        return 1
      },
    }
    const stop = startLeaseRenewal({
      redis,
      lockKey: 'k',
      lease: 'l',
      ttlMs: 1_000,
      intervalMs: 10,
      onLost: () => {},
    })
    t.mock.timers.tick(10)
    await Promise.resolve()
    assert.equal(calls, 1)
    stop()
    stop() // 幂等
    const after = calls
    t.mock.timers.tick(30)
    await Promise.resolve()
    assert.equal(calls, after, 'stop 后不应再有续租调用')
  })
})

describe('truncateText / presetImapConfig', () => {
  test('截断标记', () => {
    assert.deepEqual(truncateText('abc', 10), ['abc', false])
    assert.deepEqual(truncateText('abcdef', 3), ['abc', true])
  })
  test('QQ/163 预设;未知域 null', () => {
    assert.equal(presetImapConfig('u@qq.com')?.imapHost, 'imap.qq.com')
    assert.equal(presetImapConfig('u@163.com')?.smtpHost, 'smtp.163.com')
    assert.equal(presetImapConfig('u@foxmail.com')?.imapHost, 'imap.qq.com')
    assert.equal(presetImapConfig('u@corp.example.com'), null)
    assert.equal(presetImapConfig('not-an-email'), null)
  })
})

// ─── RPC 信封 / 401(mock req/res,无 DB) ────────────────────────────────

interface FakeRes {
  statusCode: number
  headers: Record<string, string>
  body: string
  ended: boolean
}

function makeFakeRes(): { res: ServerResponse; state: FakeRes } {
  const state: FakeRes = { statusCode: 200, headers: {}, body: '', ended: false }
  const res = {
    get statusCode() {
      return state.statusCode
    },
    set statusCode(v: number) {
      state.statusCode = v
    },
    headersSent: false,
    setHeader(k: string, v: string) {
      state.headers[k.toLowerCase()] = v
    },
    end(chunk?: string) {
      if (chunk) state.body += chunk
      state.ended = true
    },
    destroy() {
      state.ended = true
    },
  } as unknown as ServerResponse
  return { res, state }
}

function makeFakeReq(opts: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: string
}): IncomingMessage {
  const em = new EventEmitter() as EventEmitter &
    Record<string, unknown> & { [Symbol.asyncIterator]?: unknown }
  em.method = opts.method
  em.url = opts.url
  em.headers = opts.headers ?? {}
  em[Symbol.asyncIterator] = async function* () {
    if (opts.body) yield Buffer.from(opts.body, 'utf8')
  }
  return em as unknown as IncomingMessage
}

const deniedRepo = {
  async findActiveByHostAndBoundIp() {
    return null
  },
}

describe('RPC 信封契约', () => {
  test('容器身份失败 → HTTP 401(唯一非 200 业务外错误面)', async () => {
    const handler = makeConnectorsRpcHandler({ identityRepo: deniedRepo, log: () => {} })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/connectors/list',
        headers: { authorization: `Bearer oc-v3.1.${'a'.repeat(64)}` },
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.equal(state.statusCode, 401)
    const parsed = JSON.parse(state.body) as { error: { code: string } }
    assert.equal(parsed.error.code, 'UNAUTHORIZED')
  })

  test('身份 OK 但 body 非法 → HTTP 200 + {kind:error, code, guidance},无泄漏字段(canary)', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    // pool 注入 stub:本用例在触达 DB 前就应以 BAD_REQUEST 结束(不许碰 pool)
    const poolStub = new Proxy(
      {},
      {
        get() {
          throw new Error('pool must not be touched for bad-body request')
        },
      },
    ) as never
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: poolStub,
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/connectors/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: '{"connectionId":""}', // 非法:空 id
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.equal(state.statusCode, 200) // 业务错误恒 200(CLI 非 2xx 当传输层失败)
    const parsed = JSON.parse(state.body) as Record<string, unknown>
    assert.deepEqual(parsed, connectorRpcErrorEnvelope('BAD_REQUEST'))
    assert.deepEqual(Object.keys(parsed).sort(), [
      'code',
      'kind',
      'message',
      'nextAction',
      'requiresReauth',
      'retrySafe',
      'sideEffect',
    ])
  })

  test('/v3/plugins/call 复用身份与信封，并把非声明式 target 交给 Plugin facade', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    let callInput: unknown
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => 'read',
        proposeWrite: async () => {
          throw new Error('unexpected write')
        },
        executeConfirmedWrite: async () => {
          throw new Error('unexpected confirmation')
        },
        call: async (input) => {
          callInput = input
          return { posts: 2 }
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({ connectionId: '41', action: 'search', params: { q: 'hello' } }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.equal(state.statusCode, 200)
    assert.deepEqual(JSON.parse(state.body), {
      kind: 'result',
      result: { posts: 2 },
      pluginType: 'managed-browser',
    })
    assert.deepEqual(callInput, {
      userId: 7,
      targetId: '41',
      actionId: 'search',
      params: { q: 'hello' },
    })
  })

  test('/v3/plugins/call 的写动作只创建服务端确认，不会直调运行时', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    let proposedInput: unknown
    let directCalls = 0
    const confirmId = '11111111-1111-4111-8111-111111111111'
    const expiresAt = new Date('2026-07-17T01:02:03.000Z')
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      redis: { eval: async () => 1 } as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => 'write',
        proposeWrite: async (input) => {
          proposedInput = input
          return {
            confirmId,
            provider: 'knowledge-planet',
            summary: '发布知识星球主题',
            expiresAt,
            approvalMode: 'interactive',
          }
        },
        executeConfirmedWrite: async () => {
          throw new Error('unexpected confirmation')
        },
        call: async () => {
          directCalls += 1
          return {}
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({
          connectionId: '41',
          action: 'create_topic',
          params: { groupId: '123', text: 'hello' },
        }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(JSON.parse(state.body), {
      kind: 'confirmation_required',
      id: confirmId,
      provider: 'knowledge-planet',
      action: 'create_topic',
      summary: '发布知识星球主题',
      expiresAt: expiresAt.toISOString(),
    })
    assert.deepEqual(proposedInput, {
      userId: 7,
      targetId: '41',
      actionId: 'create_topic',
      params: { groupId: '123', text: 'hello' },
    })
    assert.equal(directCalls, 0)
  })

  test('/v3/plugins/call 在账号免确认授权下沿同一账本立即执行', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    const confirmId = '33333333-3333-4333-8333-333333333333'
    let executionInput: unknown
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      redis: { eval: async () => 1 } as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => 'write',
        proposeWrite: async () => ({
          confirmId,
          provider: 'knowledge-planet',
          summary: '点赞主题',
          expiresAt: new Date('2026-07-17T01:02:03.000Z'),
          approvalMode: 'account_preapproval',
        }),
        executeConfirmedWrite: async (input) => {
          executionInput = input
          return { kind: 'result', result: { liked: true } }
        },
        call: async () => {
          throw new Error('unexpected read')
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({
          connectionId: '41',
          action: 'set_topic_like',
          params: { topicId: '123', liked: true },
        }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(executionInput, { userId: 7, targetId: '41', confirmId })
    assert.deepEqual(JSON.parse(state.body), {
      kind: 'result',
      result: { liked: true },
      pluginType: 'managed-browser',
    })
  })

  test('/v3/plugins/call 的 confirmId 完全委托账本执行并保留 unknown replay', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    let executionInput: unknown
    const confirmId = '22222222-2222-4222-8222-222222222222'
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => {
          throw new Error('body action must not be authoritative')
        },
        proposeWrite: async () => {
          throw new Error('unexpected propose')
        },
        executeConfirmedWrite: async (input) => {
          executionInput = input
          return {
            kind: 'replay',
            status: 'unknown',
            errorCode: 'CONNECTION_ERROR',
            resultDigest: null,
          }
        },
        call: async () => {
          throw new Error('unexpected direct call')
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({ connectionId: '41', confirmId }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(executionInput, { userId: 7, targetId: '41', confirmId })
    assert.deepEqual(
      JSON.parse(state.body),
      connectorRpcReplayEnvelope({
        status: 'unknown',
        errorCode: 'CONNECTION_ERROR',
      }),
    )
  })

  test('/v3/plugins/call 稳定映射默认关闭的写开关', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      redis: { eval: async () => 1 } as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => 'write',
        proposeWrite: async () => {
          throw new PluginRuntimeFacadeError('WRITE_DISABLED')
        },
        executeConfirmedWrite: async () => {
          throw new Error('unexpected confirmation')
        },
        call: async () => {
          throw new Error('unexpected direct call')
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({ connectionId: '41', action: 'create_topic', params: {} }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(JSON.parse(state.body), connectorRpcErrorEnvelope('WRITE_DISABLED'))
  })

  test('/v3/plugins/call 稳定映射容量饱和与账号登录过期', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    for (const [runtimeCode, expected] of [
      ['RUNTIME_BUSY', 'RATE_LIMITED'],
      ['RELINK_REQUIRED', 'RELINK_REQUIRED'],
    ] as const) {
      const handler = makeConnectorsRpcHandler({
        identityRepo: okRepo,
        pool: {} as never,
        pluginFacade: {
          catalog: async () => [],
          list: async () => [],
          classifyTarget: async () => 'managed-browser',
          actionEffect: async () => 'read',
          proposeWrite: async () => {
            throw new Error('unexpected write')
          },
          executeConfirmedWrite: async () => {
            throw new Error('unexpected confirmation')
          },
          call: async () => {
            throw new PluginRuntimeFacadeError(runtimeCode)
          },
        },
        log: () => {},
      })
      const { res, state } = makeFakeRes()
      await handler(
        makeFakeReq({
          method: 'POST',
          url: '/v3/plugins/call',
          headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
          body: JSON.stringify({ connectionId: '41', action: 'search', params: {} }),
        }),
        res,
        { hostUuid: 'h', boundIp: '1.2.3.4' },
      )
      assert.deepEqual(JSON.parse(state.body), connectorRpcErrorEnvelope(expected))
    }
  })

  test('/v3/plugins/call 放行微博已知错误码并附带 agent 指引，不再吞成 CONNECTION_ERROR', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    for (const code of ['WEIBO_ACTION_FAILED', 'LOGIN_EXPIRED_ACCOUNT', 'DOCUMENT_EXPIRED', 'TIMEOUT', 'RESPONSE_INVALID'] as const) {
      const handler = makeConnectorsRpcHandler({
        identityRepo: okRepo,
        pool: {} as never,
        pluginFacade: {
          catalog: async () => [],
          list: async () => [],
          classifyTarget: async () => 'managed-browser',
          actionEffect: async () => 'read',
          proposeWrite: async () => {
            throw new Error('unexpected write')
          },
          executeConfirmedWrite: async () => {
            throw new Error('unexpected confirmation')
          },
          call: async () => {
            throw Object.assign(new Error('Weibo action failed'), { code })
          },
        },
        log: () => {},
      })
      const { res, state } = makeFakeRes()
      await handler(
        makeFakeReq({
          method: 'POST',
          url: '/v3/plugins/call',
          headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
          body: JSON.stringify({ connectionId: '41', action: 'get_self', params: {} }),
        }),
        res,
        { hostUuid: 'h', boundIp: '1.2.3.4' },
      )
      assert.deepEqual(JSON.parse(state.body), connectorRpcErrorEnvelope(code))
      assert.notEqual(JSON.parse(state.body).code, 'CONNECTION_ERROR')
    }
  })

  test('/v3/plugins/call 未知码仍兜底 CONNECTION_ERROR', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: {} as never,
      pluginFacade: {
        catalog: async () => [],
        list: async () => [],
        classifyTarget: async () => 'managed-browser',
        actionEffect: async () => 'read',
        proposeWrite: async () => {
          throw new Error('unexpected write')
        },
        executeConfirmedWrite: async () => {
          throw new Error('unexpected confirmation')
        },
        call: async () => {
          throw Object.assign(new Error('mystery'), { code: 'WEATHER_FORECAST' })
        },
      },
      log: () => {},
    })
    const { res, state } = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/call',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: JSON.stringify({ connectionId: '41', action: 'get_self', params: {} }),
      }),
      res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(JSON.parse(state.body), connectorRpcErrorEnvelope('CONNECTION_ERROR'))
  })

  test('连接器列表不混入 runtime target，Plugin 列表只聚合一次', async () => {
    const okRepo = {
      async findActiveByHostAndBoundIp() {
        return {
          id: 1,
          user_id: 7,
          bound_ip: '1.2.3.4',
          host_uuid: 'h',
          secret_hash: (await import('node:crypto'))
            .createHash('sha256')
            .update(Buffer.from('b'.repeat(64), 'hex'))
            .digest(),
        }
      },
    }
    const emptyPool = {
      async query() {
        return { rows: [], rowCount: 0 }
      },
    } as never
    let facadeListCalls = 0
    const runtimeTarget = {
      id: '41',
      provider: 'browser-reader',
      displayName: 'Browser Reader',
      accountHint: '',
      status: 'active' as const,
      pluginType: 'managed-browser' as const,
      actions: [{ id: 'search', description: 'Search', readOnly: true as const }],
    }
    const handler = makeConnectorsRpcHandler({
      identityRepo: okRepo,
      pool: emptyPool,
      pluginFacade: {
        catalog: async () => [],
        list: async () => {
          facadeListCalls += 1
          return [runtimeTarget]
        },
        classifyTarget: async () => null,
        actionEffect: async () => 'read',
        proposeWrite: async () => {
          throw new Error('unexpected write')
        },
        executeConfirmedWrite: async () => {
          throw new Error('unexpected confirmation')
        },
        call: async () => ({}),
      },
      log: () => {},
    })

    const connectorResponse = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/connectors/list',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: '{}',
      }),
      connectorResponse.res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(JSON.parse(connectorResponse.state.body), { connections: [] })
    assert.equal(facadeListCalls, 0)

    const pluginResponse = makeFakeRes()
    await handler(
      makeFakeReq({
        method: 'POST',
        url: '/v3/plugins/list',
        headers: { authorization: `Bearer oc-v3.1.${'b'.repeat(64)}` },
        body: '{}',
      }),
      pluginResponse.res,
      { hostUuid: 'h', boundIp: '1.2.3.4' },
    )
    assert.deepEqual(JSON.parse(pluginResponse.state.body), { plugins: [runtimeTarget] })
    assert.equal(facadeListCalls, 1)
  })
})

describe('用户路由 401(handler 内自调 requireAuth)', () => {
  const ctx = {
    requestId: 'r',
    clientIp: '1.1.1.1',
    authBoundIp: '127.0.0.1',
    userAgent: null,
    log: { info() {}, warn() {}, error() {} },
  } as never
  const deps = { jwtSecret: 'test-secret-not-used-to-mint', redis: {} } as never

  test('GET /api/connectors 无 Bearer → HttpError 401', async () => {
    const { res } = makeFakeRes()
    await assert.rejects(
      dispatchConnectorsRoute(
        makeFakeReq({ method: 'GET', url: '/api/connectors', headers: { host: 'x' } }),
        res,
        ctx,
        deps,
      ),
      (e: unknown) => e instanceof HttpError && e.status === 401,
    )
  })

  test('POST /api/connectors/webdav 无 Bearer → 401(先鉴权后校验)', async () => {
    const { res } = makeFakeRes()
    await assert.rejects(
      dispatchConnectorsRoute(
        makeFakeReq({
          method: 'POST',
          url: '/api/connectors/webdav',
          headers: { host: 'x' },
          body: '{}',
        }),
        res,
        ctx,
        deps,
      ),
      (e: unknown) => e instanceof HttpError && e.status === 401,
    )
  })

  test('未知子路由(已鉴权前置的 404 面)→ 非 200', async () => {
    const { res } = makeFakeRes()
    await assert.rejects(
      dispatchConnectorsRoute(
        makeFakeReq({
          method: 'PUT',
          url: '/api/connectors/webdav',
          headers: { host: 'x' },
        }),
        res,
        ctx,
        deps,
      ),
      (e: unknown) => e instanceof HttpError && (e.status === 405 || e.status === 401),
    )
  })
})

describe('GET /api/connectors/oauth/callback 错误区分与 slug 透传(无 DB)', () => {
  const ctx = {
    requestId: 'r-oauth',
    clientIp: '1.1.1.1',
    authBoundIp: '127.0.0.1',
    userAgent: null,
    log: { info() {}, warn() {}, error() {} },
  } as never
  const deps = {
    jwtSecret: 'test-secret-not-used',
    redis: {},
    refreshCookieSecure: false,
  } as never

  interface PendingMemRow {
    state_hash: Buffer
    user_id: number
    provider: string
    cookie_nonce_hash: Buffer
    draft_enc: Buffer | null
    draft_nonce: Buffer | null
    aad_seed: string
    expires_at: Date
    consumed_at: Date | null
    connector_version_id: string | null
    spec_hash: Buffer | null
    exec_contract_hash: Buffer | null
    auth_contract_version: number | null
  }

  function makeOauthPendingPool(): Pool {
    const rows = new Map<string, PendingMemRow>()
    const queryImpl = async (sql: string, params: unknown[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim()
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') {
        return { rows: [], rowCount: 0 }
      }
      if (s.startsWith('INSERT INTO connector_oauth_pending')) {
        const [
          stateHash,
          userId,
          provider,
          cookieNonceHash,
          draftEnc,
          draftNonce,
          aadSeed,
          connectorVersionId,
          specHash,
          execContractHash,
          authContractVersion,
        ] = params as [
          Buffer,
          number,
          string,
          Buffer,
          Buffer,
          Buffer,
          string,
          number | null,
          Buffer | null,
          Buffer | null,
          number | null,
        ]
        rows.set(stateHash.toString('hex'), {
          state_hash: stateHash,
          user_id: userId,
          provider,
          cookie_nonce_hash: cookieNonceHash,
          draft_enc: draftEnc,
          draft_nonce: draftNonce,
          aad_seed: aadSeed,
          expires_at: new Date(Date.now() + 600_000),
          consumed_at: null,
          connector_version_id: connectorVersionId === null ? null : String(connectorVersionId),
          spec_hash: specHash,
          exec_contract_hash: execContractHash,
          auth_contract_version: authContractVersion,
        })
        return { rows: [], rowCount: 1 }
      }
      if (s.startsWith('SELECT provider FROM connector_oauth_pending')) {
        const [stateHash] = params as [Buffer]
        const found = rows.get(stateHash.toString('hex'))
        return { rows: found ? [{ provider: found.provider }] : [], rowCount: found ? 1 : 0 }
      }
      if (s.startsWith('SELECT user_id::int AS user_id')) {
        const [stateHash] = params as [Buffer]
        const found = rows.get(stateHash.toString('hex'))
        return { rows: found ? [{ ...found }] : [], rowCount: found ? 1 : 0 }
      }
      if (s.startsWith('UPDATE connector_oauth_pending SET consumed_at = now()')) {
        const [stateHash] = params as [Buffer]
        const found = rows.get(stateHash.toString('hex'))
        if (found) {
          found.consumed_at = new Date()
          found.draft_enc = null
          found.draft_nonce = null
        }
        return { rows: [], rowCount: found ? 1 : 0 }
      }
      throw new Error(`Unhandled SQL in oauth callback test fake: ${s}`)
    }
    return {
      query: queryImpl,
      connect: async () => ({
        query: queryImpl,
        release() {},
      }),
      end: async () => {},
    } as unknown as Pool
  }

  function makeOauthRes(): {
    res: ServerResponse
    statusCode: () => number
    headers: Record<string, string | string[]>
  } {
    let status = 200
    const headers: Record<string, string | string[]> = {}
    const res = {
      get statusCode() {
        return status
      },
      set statusCode(v: number) {
        status = v
      },
      setHeader(name: string, value: string | string[]) {
        headers[name.toLowerCase()] = value
      },
      getHeader(name: string) {
        return headers[name.toLowerCase()]
      },
      end() {},
    } as unknown as ServerResponse
    return { res, statusCode: () => status, headers }
  }

  test('?error=access_denied 302 到 OAUTH_CANCELLED 并透传 connector_slug', async () => {
    const prevKms = process.env.OPENCLAUDE_KMS_KEY
    process.env.OPENCLAUDE_KMS_KEY = randomBytes(32).toString('base64')
    const pool = makeOauthPendingPool()
    await resetPool()
    setPoolOverride(pool)
    try {
      const started = await startOauthPending(
        {
          userId: 11,
          provider: 'feishu',
          draft: { clientId: 'cid', clientSecret: 'csec', pkceVerifier: 'v'.repeat(48) },
        },
        pool,
      )
      const out = makeOauthRes()
      await dispatchConnectorsRoute(
        makeFakeReq({
          method: 'GET',
          url: `/api/connectors/oauth/callback?state=${encodeURIComponent(started.state)}&error=access_denied`,
          headers: {
            host: 'app.test',
            cookie: `${oauthCookieName('feishu')}=${encodeURIComponent(started.cookieNonce)}`,
          },
        }),
        out.res,
        ctx,
        deps,
      )
      assert.equal(out.statusCode(), 302)
      assert.equal(
        out.headers.location,
        '/?connector_error=OAUTH_CANCELLED&connector_slug=feishu',
      )
    } finally {
      await resetPool()
      if (prevKms === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_KMS_KEY')
      else process.env.OPENCLAUDE_KMS_KEY = prevKms
    }
  })

  test('非 access_denied 上游报错 302 到 TOKEN_EXCHANGE_FAILED 并透传 connector_slug', async () => {
    const prevKms = process.env.OPENCLAUDE_KMS_KEY
    process.env.OPENCLAUDE_KMS_KEY = randomBytes(32).toString('base64')
    const pool = makeOauthPendingPool()
    await resetPool()
    setPoolOverride(pool)
    try {
      const started = await startOauthPending(
        {
          userId: 12,
          provider: 'feishu',
          draft: { clientId: 'cid', clientSecret: 'csec', pkceVerifier: 'v'.repeat(48) },
        },
        pool,
      )
      const out = makeOauthRes()
      await dispatchConnectorsRoute(
        makeFakeReq({
          method: 'GET',
          url: `/api/connectors/oauth/callback?state=${encodeURIComponent(started.state)}&error=server_error`,
          headers: {
            host: 'app.test',
            cookie: `${oauthCookieName('feishu')}=${encodeURIComponent(started.cookieNonce)}`,
          },
        }),
        out.res,
        ctx,
        deps,
      )
      assert.equal(out.statusCode(), 302)
      assert.equal(
        out.headers.location,
        '/?connector_error=TOKEN_EXCHANGE_FAILED&connector_slug=feishu',
      )
    } finally {
      await resetPool()
      if (prevKms === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_KMS_KEY')
      else process.env.OPENCLAUDE_KMS_KEY = prevKms
    }
  })

  test('缺 cookie 仍仅返回 STATE_MISMATCH 不泄露 slug', async () => {
    const prevKms = process.env.OPENCLAUDE_KMS_KEY
    process.env.OPENCLAUDE_KMS_KEY = randomBytes(32).toString('base64')
    const pool = makeOauthPendingPool()
    await resetPool()
    setPoolOverride(pool)
    try {
      const started = await startOauthPending(
        {
          userId: 13,
          provider: 'feishu',
          draft: { clientId: 'cid', clientSecret: 'csec', pkceVerifier: 'v'.repeat(48) },
        },
        pool,
      )
      const out = makeOauthRes()
      await dispatchConnectorsRoute(
        makeFakeReq({
          method: 'GET',
          url: `/api/connectors/oauth/callback?state=${encodeURIComponent(started.state)}&error=access_denied`,
          headers: { host: 'app.test' },
        }),
        out.res,
        ctx,
        deps,
      )
      assert.equal(out.statusCode(), 302)
      assert.equal(out.headers.location, '/?connector_error=STATE_MISMATCH')
    } finally {
      await resetPool()
      if (prevKms === undefined) Reflect.deleteProperty(process.env, 'OPENCLAUDE_KMS_KEY')
      else process.env.OPENCLAUDE_KMS_KEY = prevKms
    }
  })
})
