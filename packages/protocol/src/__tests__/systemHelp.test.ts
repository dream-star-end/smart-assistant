import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  SYSTEM_HELP_BOOTSTRAP_FIELD,
  SYSTEM_HELP_MAX_INVALID_FIELDS,
  formatSystemHelpInvalidFieldsHint,
  getSystemHelpSafeErrorTemplate,
  isSystemHelpSafeErrorCode,
  sanitizeSystemHelpInvalidFields,
  takeSystemHelpBootstrap,
} from '../systemHelp.js'

describe('systemHelp protocol helpers', () => {
  it('sanitizes valid INVALID_INPUT fields, normalizes root/whitespace, dedupes and bounds to max 8', () => {
    const raw = [
      { path: 'theme', hint: 'expected "light" | "dark" | "system"' },
      { path: 'theme', hint: 'expected "light" | "dark" | "system"' }, // duplicate
      { path: '', hint: '  must\nbe\tan   object  ' },
      { path: 'items[0].name', hint: 'expected concise string label matching schema: ' + 'token '.repeat(25) },
      { path: 'a.b', hint: 'expected number' },
      { path: 'a.c', hint: 'expected boolean' },
      { path: 'a.d', hint: 'min length 1' },
      { path: 'a.e', hint: 'max length 64' },
      { path: 'a.f', hint: 'required field' },
      { path: 'a.g', hint: 'invalid enum' },
      { path: 'a.h', hint: 'should be truncated by cap' },
    ]
    const clean = sanitizeSystemHelpInvalidFields(raw)
    assert.equal(clean.length, SYSTEM_HELP_MAX_INVALID_FIELDS)
    assert.deepEqual(clean[0], { path: 'theme', hint: 'expected "light" | "dark" | "system"' })
    assert.deepEqual(clean[1], { path: '(root)', hint: 'must be an object' })
    assert.equal(clean[2]!.path, 'items[0].name')
    assert.equal(clean[2]!.hint.length, 120)
    assert.ok(clean[2]!.hint.endsWith('…'))
    assert.match(formatSystemHelpInvalidFieldsHint(clean.slice(0, 2)), /theme: expected "light" \| "dark" \| "system"; \(root\): must be an object/)
  })

  it('drops non-arrays, malformed entries, unsafe paths, and hints leaking SQL/URLs/paths/stacks/secrets', () => {
    assert.deepEqual(sanitizeSystemHelpInvalidFields(null), [])
    assert.deepEqual(sanitizeSystemHelpInvalidFields('not-an-array'), [])
    assert.deepEqual(sanitizeSystemHelpInvalidFields({ path: 'x', hint: 'y' }), [])

    const unsafe = [
      null,
      'string',
      { path: 123, hint: 'bad' },
      { path: 'bad/path', hint: 'slash disallowed' },
      { path: 'bad path', hint: 'space disallowed' },
      { path: 'x'.repeat(81), hint: 'too long path' },
      { path: 'url', hint: 'failed calling https://internal.example/api' },
      { path: 'sql', hint: 'SELECT * FROM users WHERE id = 1' },
      { path: 'stack', hint: 'boom at /app/src/handler.ts:42' },
      { path: 'fs', hint: 'cannot read /etc/passwd' },
      { path: 'auth', hint: 'invalid Bearer super-secret-jwt' },
      { path: 'key', hint: 'bad key sk-1234567890abcdef' },
      { path: 'pw', hint: 'column password_hash mismatch' },
      { path: 'hex', hint: 'token 0123456789abcdef0123456789abcdef rejected' },
      { path: 'blob', hint: 'A'.repeat(48) },
      { path: 'ctrl', hint: 'bad\u0000byte' },
      { path: 'safeField', hint: 'expected boolean' },
    ]
    assert.deepEqual(sanitizeSystemHelpInvalidFields(unsafe), [
      { path: 'safeField', hint: 'expected boolean' },
    ])
    assert.equal(formatSystemHelpInvalidFieldsHint([]), '')
  })

  it('preserves existing safe error code and bootstrap helpers', () => {
    assert.equal(isSystemHelpSafeErrorCode('INVALID_INPUT'), true)
    assert.equal(isSystemHelpSafeErrorCode('UNKNOWN_CUSTOM'), false)
    assert.equal(getSystemHelpSafeErrorTemplate('INVALID_INPUT').httpStatus, 400)
    const frame: Record<string, unknown> = { [SYSTEM_HELP_BOOTSTRAP_FIELD]: 'opaque-token' }
    assert.equal(takeSystemHelpBootstrap(frame), 'opaque-token')
    assert.equal(SYSTEM_HELP_BOOTSTRAP_FIELD in frame, false)
  })
})
