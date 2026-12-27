import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as cursorAdmin from '../admin/cursorSessionUsage.js'
import * as grokAdmin from '../admin/grokAccountUsage.js'
import * as cursor from '../providers/cursorSessionUsage.js'
import * as grok from '../providers/grokAccountUsage.js'
import * as outbox from '../admin/alertOutbox.js'
import * as producer from '../db/alertEnqueue.js'
import { listDispatchableChannels } from '../admin/alertChannels.js'
import { listDispatchableChannels as readSubscriptions } from '../db/alertSubscriptions.js'

test('provider sweeps and admin reads share entries, but not across providers or accounts', () => {
  const seenAt = 1000
  const account = '42'
  const first = cursor.emptySnapshot(seenAt)
  const second = grok.emptyGrokUsageSnapshot(seenAt)
  try {
    cursor.setCachedCursorUsage(account, first, seenAt)
    grok.setCachedGrokUsage(account, second, seenAt)
    assert.equal(cursorAdmin.getCachedCursorUsage('43', seenAt), null)
    assert.equal(grokAdmin.getCachedGrokUsage('43', seenAt), null)
    assert.equal(cursorAdmin.getCachedCursorUsage(account, seenAt + 60_000), first)
    assert.equal(grokAdmin.getCachedGrokUsage(account, seenAt + 60_000), second)
    cursorAdmin.clearCursorUsageCache(account)
    assert.equal(cursorAdmin.getCachedCursorUsage(account, seenAt), null)
    assert.equal(grokAdmin.getCachedGrokUsage(account, seenAt), second)
    cursorAdmin.setCachedCursorUsage(account, first, seenAt)
    assert.equal(cursorAdmin.getCachedCursorUsage(account, seenAt + 60_001), null)
    assert.equal(grokAdmin.getCachedGrokUsage(account, seenAt + 60_001), null)
    assert.equal(cursorAdmin.getCachedCursorUsage(account, seenAt), null)
    assert.equal(grokAdmin.getCachedGrokUsage(account, seenAt), null)
  } finally {
    cursorAdmin.clearCursorUsageCache()
    grokAdmin.clearGrokUsageCache()
  }
})

test('admin and worker error classes retain identity for typed retry decisions', () => {
  assert.equal(cursor.CursorUsageUnavailableError, cursorAdmin.CursorUsageUnavailableError)
  assert.equal(grok.GrokUsageUnavailableError, grokAdmin.GrokUsageUnavailableError)
  assert.equal(cursor.fetchCursorSessionUsage, cursorAdmin.fetchCursorSessionUsage)
  assert.equal(grok.fetchGrokAccountUsage, grokAdmin.fetchGrokAccountUsage)
})

test('subscription reads and all alert producers use the same fan-out and silence policy', () => {
  assert.equal(listDispatchableChannels, readSubscriptions)
  assert.equal(outbox.enqueueAlert, producer.enqueueAlert)
  assert.equal(outbox.safeEnqueueAlert, producer.safeEnqueueAlert)
  assert.equal(outbox.findActiveSilence, producer.findActiveSilence)
  assert.equal(outbox.resolveAdminAlertThreadKey, producer.resolveAdminAlertThreadKey)
  assert.equal(outbox.resolveAdminAlertInboxCategory, producer.resolveAdminAlertInboxCategory)
})
