import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  sessionExpiredBackoffMs,
  shouldLogSessionExpired,
  shouldMarkSessionExpiredTerminal,
} from '../worker.js'

describe('WechatWorker session-expired backoff helpers', () => {
  it('backs off 5s → 10s → 20s → 40s → 60s cap', () => {
    assert.equal(sessionExpiredBackoffMs(1), 5_000)
    assert.equal(sessionExpiredBackoffMs(2), 10_000)
    assert.equal(sessionExpiredBackoffMs(3), 20_000)
    assert.equal(sessionExpiredBackoffMs(4), 40_000)
    assert.equal(sessionExpiredBackoffMs(5), 60_000)
    assert.equal(sessionExpiredBackoffMs(99), 60_000)
  })

  it('logs first expiry and then only after the next log deadline', () => {
    assert.equal(shouldLogSessionExpired(1, 1_000, 999_999), true)
    assert.equal(shouldLogSessionExpired(2, 2_000, 10_000), false)
    assert.equal(shouldLogSessionExpired(9, 10_000, 10_000), true)
  })

  it('marks persistent session expiry terminal at the threshold', () => {
    assert.equal(shouldMarkSessionExpiredTerminal(0), false)
    assert.equal(shouldMarkSessionExpiredTerminal(4), false)
    assert.equal(shouldMarkSessionExpiredTerminal(5), true)
    assert.equal(shouldMarkSessionExpiredTerminal(9), true)
    assert.equal(shouldMarkSessionExpiredTerminal(2, 2), true)
  })
})
