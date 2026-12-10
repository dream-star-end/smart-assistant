import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  TOOL_ERROR_ENVELOPE_TAG_CLOSE,
  TOOL_ERROR_ENVELOPE_TAG_OPEN,
  type ToolErrorEnvelope,
  formatToolErrorEnvelopeText,
  tryParseToolErrorEnvelope,
} from '../toolErrorEnvelope.js'
import {
  TOOL_FAILED_REDACTED_SENTINEL,
  classifyToolFailure,
  classifyToolFailureError,
  sanitizeToolFailureErrorMsg,
} from '../toolFailureAudit.js'

describe('toolErrorEnvelope (OCV5-1185 P1-4A)', () => {
  it('remains strictly free of @sinclair/typebox and node:* imports (ultra-light L0 bundle)', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../toolErrorEnvelope.ts', import.meta.url)),
      'utf8',
    )
    assert.doesNotMatch(src, /from\s+['"]@sinclair\/typebox/)
    assert.doesNotMatch(src, /from\s+['"]node:/)
  })

  it('formats human-readable diagnostics + embedded envelope and round-trips cleanly', () => {
    const env: ToolErrorEnvelope = {
      code: 'taskboard_create_validation_400',
      message: 'projectId、type、title 必填 (missing: type)',
      errorClass: 'validation_error',
      missing_fields: ['type'],
      allowed_values: {
        type: ['bug', 'feature', 'spike', 'chore'],
      },
      hint: 'Pass type as one of "bug" | "feature" | "spike" | "chore" (alias "task" -> "chore").',
    }

    const formatted = formatToolErrorEnvelopeText(env)
    assert.match(formatted, /^error: projectId、type、title 必填/)
    assert.match(formatted, /missing_fields: \[type\]/)
    assert.match(formatted, /allowed_values: type: "bug" \| "feature" \| "spike" \| "chore"/)
    assert.match(formatted, /hint: Pass type as one of/)
    assert.ok(formatted.includes(TOOL_ERROR_ENVELOPE_TAG_OPEN))
    assert.ok(formatted.includes(TOOL_ERROR_ENVELOPE_TAG_CLOSE))

    const parsed = tryParseToolErrorEnvelope(formatted)
    assert.deepEqual(parsed, env)

    // Also round-trips when collapsed onto a single line (as sanitizeToolFailureErrorMsg does)
    const collapsed = formatted.replace(/\s+/g, ' ').trim()
    assert.deepEqual(tryParseToolErrorEnvelope(collapsed), env)
  })

  it('rejects malformed or unknown errorClass payloads safely', () => {
    assert.equal(tryParseToolErrorEnvelope(null), null)
    assert.equal(tryParseToolErrorEnvelope('plain legacy error text'), null)
    assert.equal(
      tryParseToolErrorEnvelope({
        code: 'bad',
        message: 'msg',
        errorClass: 'not_a_real_class',
      }),
      null,
    )
    assert.equal(
      tryParseToolErrorEnvelope({
        code: 'bad space code',
        message: 'msg',
        errorClass: 'validation_error',
      }),
      null,
    )
    assert.equal(
      tryParseToolErrorEnvelope('<oc_tool_error>{broken json}</oc_tool_error>'),
      null,
    )
  })

  it('toolFailureAudit prioritizes structured ToolErrorEnvelope over legacy regex heuristics', () => {
    // Message contains ZERO regex keywords ("opaque locale text"), yet structured envelope classifies accurately!
    const text = formatToolErrorEnvelopeText({
      code: 'taskboard_create_validation_400',
      message: 'Falta el campo obligatorio en la solicitud',
      errorClass: 'validation_error',
      missing_fields: ['type'],
      allowed_values: { type: ['bug', 'feature', 'spike', 'chore'] },
      hint: 'Provide type.',
    })

    assert.equal(classifyToolFailureError(text), 'validation_error')
    assert.deepEqual(classifyToolFailure({ outputPreview: text }), {
      errorClass: 'validation_error',
      failureKind: 'tool_error',
    })
    assert.deepEqual(sanitizeToolFailureErrorMsg(text), {
      errorMsg: 'tool_failed:taskboard_create_validation_400',
    })

    // Custom code not in sentinel list falls back cleanly to canonical class sentinel in closed allowlist
    const customCodeText = formatToolErrorEnvelopeText({
      code: 'custom_domain_rate_gate',
      message: 'Cuota agotada temporalmente',
      errorClass: 'rate_limited',
    })
    assert.equal(classifyToolFailureError(customCodeText), 'rate_limited')
    assert.deepEqual(sanitizeToolFailureErrorMsg(customCodeText), {
      errorMsg: 'tool_failed:rate_limited',
    })
  })

  it('toolFailureAudit never allows embedded secrets in ToolErrorEnvelope to bypass redaction', () => {
    const leaked = formatToolErrorEnvelopeText({
      code: 'taskboard_read_not_found',
      message: 'Failed with Authorization: Bearer super-secret-jwt-token',
      errorClass: 'validation_error',
    })
    const sanitized = sanitizeToolFailureErrorMsg(leaked)
    assert.equal(sanitized.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(sanitized.redactedReason, 'secret_pattern')
  })
})
