import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import * as read from '@openclaude/storage/session-read'
import * as legacy from '../index.js'
import { MEMORY_FILE_RE } from '../launch.js'

test('SQLite and PostgreSQL use the same session projection functions and limits', () => {
  for (const key of [
    'compareMessagesByOrder', 'deriveOrderSeqsForRead', 'deriveArchivedOrderSeqsForRead',
    'normalizeAndAssignOrderSeqs', 'selectEngineContextSuffix', 'toLastMessagePreview',
    'toPlainSessionText', 'hydrateUploadReferenceMessages', 'scanUploadReferenceRows',
    'LAST_MESSAGE_PREVIEW_MAX', 'LAST_MESSAGE_PREVIEW_TAIL_MAX', 'SESSION_LIST_LIMIT_MAX',
    'SESSION_SEARCH_Q_MAX', 'MAX_SESSION_BYTES', 'UPLOAD_REFERENCE_MAX_BYTES',
    'UPLOAD_REFERENCE_MAX_ROWS', 'UPLOAD_REFERENCE_MAX_MS',
  ] as const) assert.equal(legacy[key], read[key], key)
  assert.equal(read.UPLOAD_REFERENCE_MAX_ROWS, 10_000)
  assert.equal(legacy.MEMORY_FILE_RE, MEMORY_FILE_RE)
  assert.equal(MEMORY_FILE_RE.test('note-1.md'), true)
  for (const name of ['../note.md', 'a.b.md', 'a.md.bak', `${'a'.repeat(65)}.md`]) {
    assert.equal(MEMORY_FILE_RE.test(name), false)
  }
})

test('read projections keep archive ordering independent of message revision and leave rows intact', () => {
  const rows: read.MessageLike[] = [{ id: 'b', _seq: 2 }, { id: 'a', _seq: 1 }]
  const saved = structuredClone(rows)
  const archived = read.deriveArchivedOrderSeqsForRead(rows)
  assert.deepEqual(archived.map(row => [row.id, row._orderSeq]), [['a', 1], ['b', 2]])
  const live = read.deriveOrderSeqsForRead(rows, 8)
  assert.deepEqual(live.map(row => [row.id, row._orderSeq]), [['b', 9], ['a', 10]])
  assert.deepEqual(rows, saved)
  assert.equal(read.toLastMessagePreview(' <b>Hello</b>\n ![x](photo) '), 'Hello')
  assert.equal(read.toLastMessagePreview('x'.repeat(90))?.length, 80)
  const assistant = { role: 'assistant', text: 'prior reply' }
  const result = read.selectEngineContextSuffix([
    { system: true, role: 'user', text: 'hidden' }, assistant, { role: 'user', text: 'again', id: 'current' },
  ], { excludeClientMessageId: 'current' })
  assert.deepEqual(result, { messages: [assistant], truncated: false })
})

test('upload reclamation requires complete rows, bounded reads, and verified deferred user content', async () => {
  const full = { id: 'm1', role: 'user', text: 'attachment' }
  const payload = Buffer.from(JSON.stringify(full))
  const contentSha256 = createHash('sha256').update(payload).digest('hex')
  const message = { id: full.id, _userPayloadDeferred: true, _payloadSha256: contentSha256 }
  const row = { userId: 'u1', sessionId: 's1', messages: JSON.stringify([message]) }
  const opts = { userId: 'u1', sinceMs: 0 }
  const record: read.UploadDeferredPayload = {
    payload, totalBytes: payload.length, offset: 0, msgId: full.id, role: 'user', contentSha256,
  }
  const hydrate = (result: read.UploadDeferredPayload | null): read.UploadReferenceHydrator =>
    (_row, messages, budget) => read.hydrateUploadReferenceMessages(messages, budget, {
      tapeBytes: async () => assert.fail('no tape'),
      tapes: async () => assert.fail('no tape'),
      user: async () => result,
    })
  const seen: string[] = []
  const visit = (body: string) => { seen.push(body) }
  for (const invalid of [
    null, { ...record, offset: 1 }, { ...record, totalBytes: 0 }, { ...record, msgId: 'm2' },
    { ...record, contentSha256: 'invalid' },
  ]) assert.equal(await read.scanUploadReferenceRows([row], visit, opts, hydrate(invalid)), false)
  assert.equal(await read.scanUploadReferenceRows([row], visit, opts), false)
  assert.equal(await read.scanUploadReferenceRows([row], visit, { ...opts, maxBytes: 1 }, hydrate(record)), false)
  assert.deepEqual(seen, [])
  assert.equal(await read.scanUploadReferenceRows([row], visit, opts, hydrate(record)), true)
  assert.deepEqual(seen, [row.messages, JSON.stringify([full])])
  assert.equal(await read.scanUploadReferenceRows([row, row], visit, { ...opts, maxRows: 1 }, hydrate(record)), false)
})
