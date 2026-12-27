import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativeBinding } from '../nativeBindings.js'
import { CONNECTOR_PROVIDERS } from '../registry.js'

test('native binding catalogue matches the published entry surfaces; unknown providers never fall through', () => {
  for (const entry of Object.values(CONNECTOR_PROVIDERS)) {
    const binding = nativeBinding(entry.id)
    if (entry.authKind === 'github') assert.equal(binding, null)
    else if (entry.authKind === 'oauth') assert.equal(binding?.kind, 'byoa')
    else {
      assert.equal(binding?.kind, 'form')
      assert.equal(binding.provider, entry.id)
    }
  }
  for (const key of ['unregistered', '__proto__', 'constructor', 'toString']) {
    assert.equal(nativeBinding(key), null)
  }
})

test('the form handlers reject missing inputs before provider I/O and preserve the SMTP port boundary', async () => {
  for (const [id, field] of [['webdav', 'serverUrl'], ['imap', 'email'], ['notion', 'token']] as const) {
    const binding = nativeBinding(id)
    assert.equal(binding?.kind, 'form')
    await assert.rejects(binding.verify({}), new RegExp(`field ${field} required`))
  }
  const mail = nativeBinding('imap')
  assert.equal(mail?.kind, 'form')
  await assert.rejects(mail.verify({
    email: 'user@example.invalid',
    password: 'unused',
    smtpHost: 'example.invalid',
    imapHost: 'example.invalid',
    smtpPort: '25',
  }), /smtp port must be 465\/587/)
})
