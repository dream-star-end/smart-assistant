import assert from 'node:assert/strict'
import { linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { paths } from '@openclaude/storage/paths'
import { chatDeliveryInput, matchesDeliveryVersion } from '../files/chatDelivery.js'

test('chatDeliveryInput accepts safe generated/ subpaths and rejects traversal or hidden segments', () => {
  const future = String(Date.now() + 60_000)
  const params = new URLSearchParams({ deliveryVersion: '10:1:1:1', deliveryUntil: future })

  const top = chatDeliveryInput('chat-delivery/report.pdf', params)
  assert.equal(top?.path, join(paths.generatedDir, 'report.pdf'))

  const nested = chatDeliveryInput('chat-delivery/reports/2026/summary.pdf', params)
  assert.equal(nested?.path, join(paths.generatedDir, 'reports/2026/summary.pdf'))

  for (const bad of [
    'chat-delivery/',
    'chat-delivery/.hidden.pdf',
    'chat-delivery/sub/.hidden.pdf',
    'chat-delivery/../secret.txt',
    'chat-delivery/sub/../secret.txt',
    'chat-delivery/sub//file.txt',
    'chat-delivery/sub/',
    'chat-delivery/sub\\file.txt',
    'chat-delivery/bad\u0000name.txt',
  ]) {
    assert.equal(chatDeliveryInput(bad, params), null, `expected null for ${bad}`)
  }
})

test('matchesDeliveryVersion accepts hardlinked regular files (nlink > 1)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-chat-delivery-'))
  try {
    const first = join(dir, 'orig.txt')
    const second = join(dir, 'hardlink.txt')
    writeFileSync(first, 'hello hardlink')
    linkSync(first, second)
    const st = statSync(first)
    assert.ok(st.nlink >= 2)
    const exactVersion = [st.size, st.mtimeMs, st.ctimeMs, st.ino].join(':')
    const remoteVersion = [st.size, Math.floor(st.mtimeMs), Math.ceil(st.ctimeMs) + 1000].join(':')
    assert.equal(matchesDeliveryVersion(st, exactVersion), true)
    assert.equal(matchesDeliveryVersion(st, remoteVersion), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
