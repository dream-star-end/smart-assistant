/**
 * Pure single-flight tests for AskUserWaiter.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/askUserWaiter.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  ASK_USER_WAIT_MS_MAX,
  AskUserWaiter,
  askUserHttpUnwritable,
  askUserHttpWriteSucceeded,
  resolveAskUserWaitMs,
} from '../askUserWaiter.js'

describe('resolveAskUserWaitMs', () => {
  it('omitting waitMs (legacy clients) yields 0; only explicit numbers enter the window', () => {
    assert.equal(resolveAskUserWaitMs(undefined), 0)
    assert.equal(resolveAskUserWaitMs(null), 0)
    assert.equal(resolveAskUserWaitMs(''), 0)
    assert.equal(resolveAskUserWaitMs('nope'), 0)
    assert.equal(resolveAskUserWaitMs(Number.NaN), 0)
    assert.equal(resolveAskUserWaitMs(-10), 0)
    assert.equal(resolveAskUserWaitMs(0), 0)
    assert.equal(resolveAskUserWaitMs(1_000), 1_000)
    assert.equal(resolveAskUserWaitMs('1000'), 1_000)
    assert.equal(resolveAskUserWaitMs(120_000), ASK_USER_WAIT_MS_MAX)
    assert.equal(resolveAskUserWaitMs(55_000.9), 55_000)
    assert.equal(resolveAskUserWaitMs(55_000), ASK_USER_WAIT_MS_MAX)
  })
})

describe('AskUserWaiter single-flight', () => {
  it('tryAnswer wins: later tryRelease is a no-op', async () => {
    const waiter = new AskUserWaiter()
    assert.equal(waiter.tryAnswer({ behavior: 'allow', answers: { q: 'Vim' }, answerText: 'Vim' }), true)
    assert.equal(waiter.tryRelease(), false)
    assert.equal(waiter.getPhase(), 'answered_in_window')
    const result = await waiter.wait()
    assert.equal(result.status, 'answered')
    if (result.status === 'answered') {
      assert.equal(result.answer.answers?.q, 'Vim')
    }
  })

  it('tryRelease wins: later tryAnswer is a no-op (answer is not consumed in-window)', async () => {
    const waiter = new AskUserWaiter()
    assert.equal(waiter.tryRelease(), true)
    assert.equal(waiter.tryAnswer({ behavior: 'allow', answers: { q: 'Vim' } }), false)
    assert.equal(waiter.getPhase(), 'released_to_detached')
    const result = await waiter.wait()
    assert.equal(result.status, 'posted')
  })

  for (const answerFirst of [true, false]) {
    it(`same-tick race: the first microtask wins (${answerFirst ? 'answer' : 'release'})`, async () => {
      const waiter = new AskUserWaiter()
      const answer = { behavior: 'allow' as const, answers: { q: 'Vim' } }
      const claim = () => waiter.tryAnswer(answer)
      const release = () => waiter.tryRelease()
      const order = answerFirst ? [claim, release] : [release, claim]
      assert.deepEqual(await Promise.all(order.map((action) => Promise.resolve().then(action))), [true, false])
      assert.deepEqual(await waiter.wait(), answerFirst ? { status: 'answered', answer } : { status: 'posted' })
      assert.equal(waiter.getPhase(), answerFirst ? 'answered_in_window' : 'released_to_detached')
      assert.equal(waiter.tryRelease(), false)
      assert.equal(waiter.tryAnswer({ behavior: 'deny' }), false)
    })
  }

  it('timer release cannot steal an already-claimed answer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const waiter = new AskUserWaiter()
    waiter.startTimer(20)
    assert.equal(waiter.tryAnswer({ behavior: 'allow', answers: { q: 'Emacs' } }), true)
    const result = await waiter.wait()
    assert.equal(result.status, 'answered')
    t.mock.timers.tick(20)
    assert.equal(waiter.getPhase(), 'answered_in_window')
    assert.equal(waiter.tryRelease(), false)
  })

  it('timer fires posted when nobody answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const waiter = new AskUserWaiter()
    waiter.startTimer(25)
    t.mock.timers.tick(24)
    assert.equal(waiter.getPhase(), 'waiting', 'the full window must remain available')
    t.mock.timers.tick(1)
    assert.equal(waiter.getPhase(), 'released_to_detached')
    assert.deepEqual(await waiter.wait(), { status: 'posted' })
    assert.equal(waiter.tryAnswer({ behavior: 'allow' }), false)
  })

  it('startTimer(0) releases immediately', async () => {
    const waiter = new AskUserWaiter()
    waiter.startTimer(0)
    assert.equal(waiter.getPhase(), 'released_to_detached')
    const result = await waiter.wait()
    assert.equal(result.status, 'posted')
  })

  it('startTimer is a no-op after the waiter is already terminal', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const waiter = new AskUserWaiter()
    waiter.tryAnswer({ behavior: 'deny' })
    waiter.startTimer(5)
    t.mock.timers.tick(5)
    assert.equal(waiter.getPhase(), 'answered_in_window')
    const result = await waiter.wait()
    assert.equal(result.status, 'answered')
  })
})

describe('AskUserWaiter tryClaimDelivery', () => {
  it('is a one-shot that only succeeds after answered_in_window', () => {
    const waiter = new AskUserWaiter()
    assert.equal(waiter.tryClaimDelivery(), false)
    assert.equal(waiter.tryAnswer({ behavior: 'allow', answerText: 'Vim', answers: { q: 'Vim' } }), true)
    assert.equal(waiter.tryClaimDelivery(), true)
    assert.equal(waiter.tryClaimDelivery(), false)
    assert.equal(waiter.tryClaimDelivery(), false)
  })

  it('does not claim after release (detached path owns later answers)', () => {
    const waiter = new AskUserWaiter()
    assert.equal(waiter.tryRelease(), true)
    assert.equal(waiter.tryClaimDelivery(), false)
    assert.equal(waiter.getAnswer(), null)
  })
})

describe('askUserHttpUnwritable / askUserHttpWriteSucceeded', () => {
  it('treats aborted, destroyed, and already-ended responses as unwritable', () => {
    const idleReq = {}
    const idleRes = {}
    assert.equal(askUserHttpUnwritable(idleReq, idleRes), false)
    assert.equal(askUserHttpUnwritable({ aborted: true }, idleRes), true)
    assert.equal(askUserHttpUnwritable({ destroyed: true }, idleRes), true)
    assert.equal(askUserHttpUnwritable({ socket: { destroyed: true } }, idleRes), true)
    assert.equal(askUserHttpUnwritable(idleReq, { headersSent: true }), true)
    assert.equal(askUserHttpUnwritable(idleReq, { writableEnded: true }), true)
    assert.equal(askUserHttpUnwritable(idleReq, { destroyed: true }), true)
    assert.equal(askUserHttpUnwritable(idleReq, { writable: false }), true)
    assert.equal(askUserHttpUnwritable(idleReq, { socket: { destroyed: true } }), true)
  })

  it('treats a completed undestroyed write as success', () => {
    assert.equal(askUserHttpWriteSucceeded({ headersSent: true, writableEnded: true }), true)
    assert.equal(askUserHttpWriteSucceeded({ headersSent: true, writableEnded: true, destroyed: true }), false)
    assert.equal(askUserHttpWriteSucceeded({ headersSent: true, writableEnded: false }), false)
    assert.equal(askUserHttpWriteSucceeded({ headersSent: false, writableEnded: false }), false)
  })
})
