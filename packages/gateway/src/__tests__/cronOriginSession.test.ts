import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildCronContinuationEnvelope,
  buildCronOriginResumeText,
  cronOriginClientMessageId,
  cronOriginIdempotencyKey,
  decideCronOriginDispatchAfterPersist,
  isCronOriginInjectAcked,
  isCronIsolatedSessionKey,
  parseOriginWebchatSessionKey,
  resolveCronOriginInjectPayload,
  resolveCronOriginStampRequest,
} from '../cronOriginSession.js'

import * as origin from '../contracts/originWebchatSession.js'
import * as duties from '../contracts/assistantDuty.js'
import { ASSISTANT_DUTY_PREFIX, REPORT_PREFIX } from '../cronTypes.js'

it('keeps old scheduler APIs bound to the same origin parser and duty namespaces', () => {
  assert.equal(parseOriginWebchatSessionKey, origin.parseOriginWebchatSessionKey)
  assert.equal(isCronIsolatedSessionKey, origin.isCronIsolatedSessionKey)
  assert.equal(ASSISTANT_DUTY_PREFIX, duties.ASSISTANT_DUTY_PREFIX)
  assert.equal(REPORT_PREFIX, duties.REPORT_PREFIX)
  assert.equal(REPORT_PREFIX, 'oc-assistant-duty-report-')
})

describe('parseOriginWebchatSessionKey', () => {
  it('accepts webchat dm keys and keeps peerId', () => {
    const key = 'agent:main:webchat:dm:webmt3uvt2lh1ex2t'
    assert.deepEqual(parseOriginWebchatSessionKey(key), {
      sessionKey: key,
      agentId: 'main',
      channel: 'webchat',
      peerKind: 'dm',
      peerId: 'webmt3uvt2lh1ex2t',
    })
  })

  it('rejects cron isolated keys, groups, main, and garbage', () => {
    assert.equal(
      parseOriginWebchatSessionKey('agent:main:cron:dm:remind-1:abc'),
      null,
    )
    assert.equal(parseOriginWebchatSessionKey('agent:main:wechat:dm:sess-1'), null)
    assert.equal(parseOriginWebchatSessionKey('agent:main:webchat:group:g1'), null)
    assert.equal(parseOriginWebchatSessionKey('agent:main:main'), null)
    assert.equal(parseOriginWebchatSessionKey('not-a-key'), null)
    assert.equal(parseOriginWebchatSessionKey(''), null)
  })
})

describe('isCronIsolatedSessionKey', () => {
  it('detects the isolated cron execution key shape', () => {
    assert.equal(isCronIsolatedSessionKey('agent:main:cron:dm:remind-x:deliv'), true)
    assert.equal(isCronIsolatedSessionKey('agent:main:webchat:dm:sess'), false)
  })
})

describe('buildCronOriginResumeText', () => {
  it('includes the original prompt and a continue instruction', () => {
    const text = buildCronOriginResumeText({
      label: '升级插件',
      prompt: '确认发布完成后升级插件并短文配图',
    })
    assert.match(text, /定时续跑「升级插件」/)
    assert.match(text, /确认发布完成后升级插件并短文配图/)
    assert.match(text, /带着本对话已有上下文/)
  })
})

describe('cron continuation envelope', () => {
  it('keeps full prompt and stamps user/project fields', () => {
    const prompt = `${'B'.repeat(9000)}TAIL`
    const envelope = buildCronContinuationEnvelope(
      {
        id: 'remind-1',
        prompt,
        label: '长任务',
        sourceUserId: 'uid-3',
        sourceSessionKey: 'agent:main:webchat:dm:p1',
        projectMode: 'follow_session',
      },
      { mode: 'fixed', boardProjectId: 'board-9' },
    )
    assert.ok(envelope.resumeText.includes('TAIL'))
    assert.ok(envelope.resumeText.length > 8_000)
    assert.equal(envelope.sourceUserId, 'uid-3')
    assert.equal(envelope.projectMode, 'fixed')
    assert.equal(envelope.boardProjectId, 'board-9')
    assert.equal(envelope.cronJobId, 'remind-1')
  })

  it('resolveCronOriginInjectPayload uses dlgcb id and untruncated text', () => {
    const resumeText = `${'C'.repeat(8010)}UNIQUE_SUFFIX`
    const payload = resolveCronOriginInjectPayload({
      jobId: 'dlgjob-x',
      state: 'completed',
      parentSessionKey: 'agent:main:webchat:dm:p1',
      parentEngine: 'cursor',
      callback: 'cron-origin-inject',
      callbackEpoch: 1,
      parallelPolicy: 'all',
      agentId: 'main',
      resultRef: resumeText.slice(0, 8_000),
      callbackOriginUserId: 'uid-3',
      cronContinuation: {
        resumeText,
        sourceUserId: 'uid-3',
        projectMode: 'fixed',
        boardProjectId: 'board-9',
        cronJobId: 'remind-1',
        sourceSessionKey: 'agent:main:webchat:dm:p1',
      },
    })
    assert.ok(payload)
    assert.equal(payload.override.clientMessageId, 'dlgcb-dlgjob-x-1')
    assert.ok(payload.override.text.endsWith('UNIQUE_SUFFIX'))
    assert.equal(payload.job.sourceUserId, 'uid-3')
    assert.equal(payload.job.projectMode, 'fixed')
    assert.equal(payload.job.boardProjectId, 'board-9')
  })
})

describe('cron origin inject receipts', () => {
  it('acks delivered/skipped/abandoned and not none/pending', () => {
    assert.equal(isCronOriginInjectAcked('delivered'), true)
    assert.equal(isCronOriginInjectAcked('skipped_silent'), true)
    assert.equal(isCronOriginInjectAcked('abandoned'), true)
    assert.equal(isCronOriginInjectAcked('none'), false)
    assert.equal(isCronOriginInjectAcked('pending'), false)
    assert.equal(isCronOriginInjectAcked('injecting'), false)
    assert.equal(isCronOriginInjectAcked(undefined), false)
  })

  it('already_exists is a durable ACK and does not dispatch', () => {
    assert.equal(decideCronOriginDispatchAfterPersist({ applied: true }), 'dispatch')
    assert.equal(
      decideCronOriginDispatchAfterPersist({ applied: false, reason: 'already_exists' }),
      'ack_injected',
    )
    assert.equal(
      decideCronOriginDispatchAfterPersist({ applied: false, reason: 'session_deleted' }),
      'fallback',
    )
    assert.equal(
      decideCronOriginDispatchAfterPersist({ applied: false, reason: 'malformed' }),
      'retry_persist',
    )
  })
})

describe('cron origin ids', () => {
  it('are stable per job+delivery', () => {
    assert.equal(
      cronOriginIdempotencyKey('remind-a', 'del-1'),
      'cron-origin:remind-a:del-1',
    )
    assert.equal(
      cronOriginClientMessageId('cron.abc-def'),
      cronOriginClientMessageId('cron.abc-def'),
    )
  })

  it('clientMessageId satisfies the browser id contract', () => {
    const id = cronOriginClientMessageId('cron.remind-a.123')
    assert.match(id, /^cron-origin-[A-Za-z0-9_-]+$/)
    assert.ok(id.length <= 128)
  })

  it('separator-only differences no longer collide across jobs', () => {
    // 旧实现剥掉 `.` 后这两个 deliveryId 同串,跨 job 互相幂等吞掉。
    assert.notEqual(
      cronOriginClientMessageId('cron.remind-a.123'),
      cronOriginClientMessageId('cron.remind-a1.23'),
    )
  })

  it('mints distinct valid clientMessageIds when callbackEpoch bumps past 1 (OCV5-73)', () => {
    const idDefault = cronOriginClientMessageId('cron.remind-a.123')
    const idEpoch1 = cronOriginClientMessageId('cron.remind-a.123', 1)
    assert.equal(idEpoch1, idDefault)
    const ids = new Set<string>([idEpoch1])
    for (let epoch = 2; epoch <= 5; epoch += 1) {
      const id = cronOriginClientMessageId('cron.remind-a.123', epoch)
      assert.match(id, /^cron-origin-[A-Za-z0-9_-]+$/)
      assert.ok(id.length <= 128)
      assert.equal(ids.has(id), false, `epoch ${epoch} collided`)
      ids.add(id)
    }
    assert.equal(ids.size, 5)
  })
})

describe('resolveCronOriginStampRequest', () => {
  it('accepts sourceSessionKey as well as originSessionKey for live webchat DM and rejects non-webchat', () => {
    const webKey = 'agent:main:webchat:dm:sess-web-1'
    const liveMap = new Map<string, { userId?: string }>([[webKey, { userId: 'u-42' }]])

    const viaSource = resolveCronOriginStampRequest({
      rawSourceSessionKey: webKey,
      getLiveSession: (k) => liveMap.get(k),
      containerUserId: 'u-42',
    })
    assert.deepEqual(viaSource, {
      ok: true,
      resume: 'origin-session',
      sourceSessionKey: webKey,
      sourceUserId: 'u-42',
    })

    const viaOrigin = resolveCronOriginStampRequest({
      rawOriginSessionKey: webKey,
      getLiveSession: (k) => liveMap.get(k),
      containerUserId: 'u-42',
    })
    assert.equal(viaOrigin.ok, true)

    // Cross-channel non-webchat key stays rejected (cross-channel delivery uses job.deliver)
    const nonWebchat = resolveCronOriginStampRequest({
      rawSourceSessionKey: 'agent:main:wechat:dm:wx-1',
      getLiveSession: () => ({ userId: 'u-42' }),
      containerUserId: 'u-42',
    })
    assert.equal(nonWebchat.ok, false)
    if (!nonWebchat.ok) assert.equal(nonWebchat.status, 400)

    // Existing origin-session job edited without re-sending session key preserves existing sourceSessionKey
    const preserved = resolveCronOriginStampRequest({
      existingResume: 'origin-session',
      existingSourceSessionKey: webKey,
      existingSourceUserId: 'u-42',
      getLiveSession: () => undefined,
      containerUserId: 'u-42',
    })
    assert.deepEqual(preserved, {
      ok: true,
      resume: 'origin-session',
      sourceSessionKey: webKey,
      sourceUserId: 'u-42',
    })
  })
})
