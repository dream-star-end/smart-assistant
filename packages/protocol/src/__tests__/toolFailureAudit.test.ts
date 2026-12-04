import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  TOOL_FAILED_EMPTY_SENTINEL,
  TOOL_FAILED_REDACTED_SENTINEL,
  classifyToolFailure,
  classifyToolFailureError,
  codePointLength,
  isLegacyToolFailureErrorClass,
  isToolExitCode,
  isToolFailureErrorClass,
  isToolFailureKind,
  isToolTerminationReason,
  projectClassToLegacy,
  sanitizeToolFailureErrorMsg,
  synthesizeEmptyFailedToolPreview,
  truncateCodePoints,
} from '../toolFailureAudit.js'

describe('classifyToolFailureError', () => {
  test('maps representative runtime errors to bounded categories', () => {
    assert.equal(
      classifyToolFailureError('Unknown skill: macro-investment-framework'),
      'unknown_skill',
    )
    assert.equal(classifyToolFailureError('/bin/sh: file: command not found'), 'command_not_found')
    assert.equal(classifyToolFailureError('spawn /vendor/ripgrep/rg ENOENT'), 'file_not_found')
    assert.equal(classifyToolFailureError('old_string was not found in the file'), 'edit_conflict')
    assert.equal(classifyToolFailureError('request timed out after 30s'), 'timeout')
    assert.equal(classifyToolFailureError('HTTP 503 Service Unavailable'), 'service_unavailable')
    assert.equal(classifyToolFailureError('Authorization: Bearer secret-token'), 'other')
    assert.equal(classifyToolFailureError(undefined), 'empty_output')
    assert.equal(classifyToolFailureError(''), 'empty_output')
    assert.equal(classifyToolFailureError('No task found with ID: abc'), 'task_not_found')
    assert.equal(classifyToolFailureError('task 455287 already killed'), 'task_dead')
    assert.equal(
      classifyToolFailureError(
        'TaskOutput: empty failed output task_id=455287 engine=cursor status=failed',
      ),
      'empty_output',
    )
  })
})

describe('classifyToolFailure', () => {
  test('trusts structured termination before exit code and text', () => {
    assert.deepEqual(
      classifyToolFailure({
        outputPreview: 'command not found',
        exitCode: 127,
        terminationReason: 'timeout',
      }),
      { errorClass: 'timeout', failureKind: 'timeout' },
    )
    assert.deepEqual(classifyToolFailure({ exitCode: 127, terminationReason: 'exit_code' }), {
      errorClass: 'command_not_found',
      failureKind: 'process_exit',
    })
    assert.deepEqual(classifyToolFailure({ exitCode: 126, terminationReason: 'exit_code' }), {
      errorClass: 'not_executable',
      failureKind: 'process_exit',
    })
    assert.deepEqual(classifyToolFailure({ exitCode: 2, terminationReason: 'exit_code' }), {
      errorClass: 'process_exit',
      failureKind: 'process_exit',
    })
    assert.deepEqual(classifyToolFailure({ terminationReason: 'signal' }), {
      errorClass: 'process_exit',
      failureKind: 'process_exit',
    })
    assert.deepEqual(classifyToolFailure({ terminationReason: 'exit_code' }), {
      errorClass: 'process_exit',
      failureKind: 'process_exit',
    })
    assert.deepEqual(
      classifyToolFailure({
        outputPreview: 'HTTP 503 Service Unavailable',
        terminationReason: 'tool_error',
      }),
      { errorClass: 'service_unavailable', failureKind: 'tool_error' },
    )
    assert.deepEqual(
      classifyToolFailure({
        outputPreview: 'bad request: invalid input',
        terminationReason: 'unknown',
      }),
      { errorClass: 'validation_error', failureKind: 'unknown' },
    )
  })

  test('maps regex-only classes to bounded kinds without inventing engine metadata', () => {
    assert.deepEqual(classifyToolFailure({ outputPreview: 'HTTP 503 Service Unavailable' }), {
      errorClass: 'service_unavailable',
      failureKind: 'external',
    })
    assert.deepEqual(classifyToolFailure({ outputPreview: 'bad request: invalid input' }), {
      errorClass: 'validation_error',
      failureKind: 'tool_error',
    })
    assert.deepEqual(classifyToolFailure({ outputPreview: 'opaque failure' }), {
      errorClass: 'other',
      failureKind: 'unknown',
    })
    assert.deepEqual(classifyToolFailure({ outputPreview: '' }), {
      errorClass: 'empty_output',
      failureKind: 'unknown',
    })
    assert.deepEqual(
      classifyToolFailure({
        outputPreview: 'TaskOutput: empty failed output task_id=x engine=grok status=failed',
        terminationReason: 'tool_error',
      }),
      { errorClass: 'empty_output', failureKind: 'unknown' },
    )
    assert.deepEqual(classifyToolFailure({ outputPreview: 'No task found with ID: xyz' }), {
      errorClass: 'task_not_found',
      failureKind: 'tool_error',
    })
    assert.deepEqual(classifyToolFailure({ outputPreview: 'task xyz already killed' }), {
      errorClass: 'task_dead',
      failureKind: 'tool_error',
    })
  })
})

describe('isToolFailureErrorClass', () => {
  test('accepts only the bounded public category enum', () => {
    assert.equal(isToolFailureErrorClass('timeout'), true)
    assert.equal(isToolFailureErrorClass('empty_output'), true)
    assert.equal(isToolFailureErrorClass('task_not_found'), true)
    assert.equal(isToolFailureErrorClass('task_dead'), true)
    assert.equal(isToolFailureErrorClass('raw private error'), false)
    assert.equal(isToolFailureErrorClass('invented_fourth'), false)
    assert.equal(isToolFailureErrorClass(null), false)
    assert.equal(isLegacyToolFailureErrorClass('timeout'), true)
    assert.equal(isLegacyToolFailureErrorClass('empty_output'), false)
    assert.equal(isToolFailureKind('external'), true)
    assert.equal(isToolFailureKind('platform'), false)
    assert.equal(isToolTerminationReason('exit_code'), true)
    assert.equal(isToolTerminationReason('oom'), false)
    assert.equal(isToolExitCode(127), true)
    assert.equal(isToolExitCode(256), false)
    assert.equal(isToolExitCode(1.5), false)
    assert.equal(projectClassToLegacy('empty_output'), 'other')
    assert.equal(projectClassToLegacy('task_not_found'), 'other')
    assert.equal(projectClassToLegacy('task_dead'), 'other')
    assert.equal(projectClassToLegacy('timeout'), 'timeout')
  })
})

describe('sanitizeToolFailureErrorMsg', () => {
  test('empty input becomes empty_output sentinel', () => {
    assert.deepEqual(sanitizeToolFailureErrorMsg(undefined), {
      errorMsg: TOOL_FAILED_EMPTY_SENTINEL,
      redactedReason: 'empty',
    })
    assert.deepEqual(sanitizeToolFailureErrorMsg('   '), {
      errorMsg: TOOL_FAILED_EMPTY_SENTINEL,
      redactedReason: 'empty',
    })
  })

  test('allowlist command-not-found normalizes to constant sentinel without redacted_reason', () => {
    const result = sanitizeToolFailureErrorMsg('/bin/sh: file: command not found')
    assert.equal(result.errorMsg, 'tool_failed:command_not_found')
    assert.equal(result.redactedReason, undefined)
    assert.deepEqual(sanitizeToolFailureErrorMsg('command not found'), {
      errorMsg: 'command not found',
    })
  })

  test('truncated PEM without END is fully redacted and never stores key material', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC' + 'A'.repeat(80)
    const result = sanitizeToolFailureErrorMsg(pem)
    assert.equal(result.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(result.redactedReason, 'secret_pattern')
    assert.equal(result.errorMsg.includes('BEGIN'), false)
    assert.equal(result.errorMsg.includes('MIIE'), false)
    assert.equal(result.errorMsg.includes('PRIVATE KEY'), false)
  })

  test('Authorization Bearer does not leave the secret', () => {
    const result = sanitizeToolFailureErrorMsg('Authorization: Bearer super-secret-token-value')
    assert.equal(result.errorMsg.includes('super-secret-token-value'), false)
    assert.equal(result.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(result.redactedReason, 'secret_pattern')
  })

  test('JWT, password=, and unmatched dumps become redacted_output', () => {
    const jwt = sanitizeToolFailureErrorMsg(
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturexx',
    )
    assert.equal(jwt.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(jwt.errorMsg.includes('eyJ'), false)

    const password = sanitizeToolFailureErrorMsg('login failed password=hunter2 extra')
    assert.equal(password.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(password.errorMsg.includes('hunter2'), false)

    const dump = sanitizeToolFailureErrorMsg('random dump from a core file with no known template')
    assert.equal(dump.errorMsg, TOOL_FAILED_REDACTED_SENTINEL)
    assert.equal(dump.redactedReason, 'unmatched_template')
    assert.equal(dump.errorMsg.includes('core file'), false)
  })

  test('home paths and customer PII are never persisted verbatim', () => {
    const result = sanitizeToolFailureErrorMsg('command not found /home/alice/.ssh/id_rsa')
    assert.equal(result.errorMsg, 'tool_failed:command_not_found')
    assert.equal(result.errorMsg.includes('/home/alice'), false)
    assert.equal(result.errorMsg.includes('id_rsa'), false)

    const permEmail = sanitizeToolFailureErrorMsg('permission denied for alice@example.com')
    assert.deepEqual(permEmail, { errorMsg: 'tool_failed:permission_denied' })
    assert.equal(permEmail.errorMsg.includes('alice@example.com'), false)
  })

  test('counts length in Unicode code points; 120/121 emoji do not truncate, 241 does', () => {
    const emoji = '😀'
    assert.equal(codePointLength(emoji), 1)
    assert.equal(emoji.length, 2)
    assert.equal(truncateCodePoints(emoji.repeat(120), 240), emoji.repeat(120))
    assert.equal(truncateCodePoints(emoji.repeat(121), 240), emoji.repeat(121))
    const truncated = truncateCodePoints(emoji.repeat(241), 240)
    assert.equal(codePointLength(truncated), 240)
    assert.ok(truncated.endsWith('…[truncated]'))

    const longAllowlist = `command not found ${emoji.repeat(250)}`
    const sanitized = sanitizeToolFailureErrorMsg(longAllowlist)
    assert.equal(sanitized.errorMsg, 'tool_failed:command_not_found')
    assert.equal(codePointLength(sanitized.errorMsg) <= 240, true)
  })

  test('synthesized TaskOutput empty-failed preview stays empty_output, not task_dead', () => {
    const preview = synthesizeEmptyFailedToolPreview({
      toolName: 'TaskOutput',
      engine: 'cursor',
      taskId: 'abc',
      status: 'failed',
    })
    assert.equal(
      preview,
      'TaskOutput: empty failed output task_id=abc engine=cursor status=failed',
    )
    assert.equal(preview.includes('no structured terminal'), false)
    assert.equal(preview.includes('not across turns'), false)
    assert.equal(classifyToolFailureError(preview), 'empty_output')
    const sanitized = sanitizeToolFailureErrorMsg(preview)
    assert.equal(sanitized.errorMsg, TOOL_FAILED_EMPTY_SENTINEL)
    assert.equal(sanitized.redactedReason, undefined)
  })

  test('OCV5-925: normalizes Chinese Taskboard/Skill/MCP failures to stable privacy-safe sentinels', () => {
    const cases: Array<[string, string]> = [
      ['error: 读取任务单失败: 404 not_found ticket OCV5-999 敏感标题', 'tool_failed:taskboard_read_not_found'],
      ['error: 更新任务单失败: 409 version_conflict expected 1 actual 3', 'tool_failed:taskboard_update_version_conflict_409'],
      ['error: 版本冲突(409): 409 version_conflict。请 task_get 重读', 'tool_failed:taskboard_version_conflict_409'],
      ['error: 创建任务单失败: 400 validation invalid type: task', 'tool_failed:taskboard_create_validation_400'],
      ['error: 批准任务单失败: 403 forbidden actor_denied', 'tool_failed:taskboard_approve_forbidden'],
      ['error: 评论任务单失败: 500 internal error', 'tool_failed:taskboard_comment_generic'],
      ['error: 写评论失败: 404 not_found', 'tool_failed:taskboard_comment_not_found'],
      ['error: 列出任务单失败: 400 invalid status: in_progress', 'tool_failed:taskboard_list_validation_400'],
      ['error: expectedVersion 必填(整数)', 'tool_failed:taskboard_missing_expected_version'],
      ['error: id 必填(用面板返回的 identifier 或 uuid)', 'tool_failed:taskboard_missing_id'],
      ['error: skill not found', 'tool_failed:skill_not_found'],
      ['skill_view: 未找到技能 deploy-helper', 'tool_failed:skill_not_found'],
      ['oc_grep: 容器内仓库路径为 /opt/openclaude（/opt/openclaude/openclaude-v5-selfhost 是宿主机路径）', 'tool_failed:container_path_mismatch'],
      ['oc_grep: pattern 不能为空', 'tool_failed:mcp_validation_400'],
    ]
    for (const [raw, expected] of cases) {
      const first = sanitizeToolFailureErrorMsg(raw)
      assert.equal(first.errorMsg, expected, raw)
      assert.equal(first.redactedReason, undefined, raw)
      assert.equal(first.errorMsg.includes('敏感标题'), false)
      // Idempotency: master re-sanitizing v5 wire errorMsg must keep sentinel intact
      const second = sanitizeToolFailureErrorMsg(first.errorMsg)
      assert.deepEqual(second, { errorMsg: expected })
    }
  })

  test('OCV5-925: rescues Read ENOENT/EISDIR and Bash non-zero exits from redacted_output', () => {
    const readMissing = sanitizeToolFailureErrorMsg('File does not exist. Note: /private/payroll.xlsx')
    assert.deepEqual(readMissing, { errorMsg: 'tool_failed:file_not_found' })
    assert.equal(readMissing.errorMsg.includes('payroll'), false)
    assert.equal(classifyToolFailureError('File does not exist.'), 'file_not_found')
    assert.equal(classifyToolFailureError(readMissing.errorMsg), 'file_not_found')

    const isDir = sanitizeToolFailureErrorMsg('EISDIR: illegal operation on a directory, read /secret/dir')
    assert.deepEqual(isDir, { errorMsg: 'tool_failed:file_is_directory' })
    assert.equal(isDir.errorMsg.includes('/secret/dir'), false)

    const enoent = sanitizeToolFailureErrorMsg('ENOENT: no such file or directory, open /home/bob/a.txt')
    assert.deepEqual(enoent, { errorMsg: 'tool_failed:file_not_found' })
    assert.equal(enoent.errorMsg.includes('/home/bob'), false)
    assert.equal(classifyToolFailureError(enoent.errorMsg), 'file_not_found')

    const eacces = sanitizeToolFailureErrorMsg('EACCES: permission denied, open /etc/shadow')
    assert.deepEqual(eacces, { errorMsg: 'tool_failed:permission_denied' })
    assert.equal(eacces.errorMsg.includes('/etc/shadow'), false)
    assert.equal(classifyToolFailureError(eacces.errorMsg), 'permission_denied')

    const bashExit1 = sanitizeToolFailureErrorMsg('Command failed with exit code 1\nnpm ERR! private stack')
    assert.deepEqual(bashExit1, { errorMsg: 'tool_failed:bash_exit_code:1' })
    assert.equal(bashExit1.errorMsg.includes('private stack'), false)
    assert.equal(classifyToolFailureError(bashExit1.errorMsg), 'process_exit')

    const bashExit127 = sanitizeToolFailureErrorMsg('exit=127\n--- stderr ---\nmissingbin')
    assert.deepEqual(bashExit127, { errorMsg: 'tool_failed:bash_exit_code:127' })
    assert.equal(classifyToolFailureError(bashExit127.errorMsg), 'command_not_found')

    const exitZeroDump = sanitizeToolFailureErrorMsg('exit=0 arbitrary unstructured dump')
    assert.deepEqual(exitZeroDump, {
      errorMsg: TOOL_FAILED_REDACTED_SENTINEL,
      redactedReason: 'unmatched_template',
    })
  })

  test('OCV5-925: SECRET_RULES and stillLooksSecret stay strictly enforced even when sentinel keywords appear', () => {
    const secretCases = [
      'error: 读取任务单失败: 401 Authorization: Bearer super-secret-token-value',
      'error: 更新任务单失败: 500 postgres://admin:s3cr3tpass@db.internal:5432/prod',
      'File does not exist: sk-live1234567890abcdef',
      'Command failed with exit code 1: api_key=my_ultra_secret_key_999',
      'error: 创建任务单失败: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'Command failed with exit code 2: AKIAIOSFODNN7EXAMPLE',
    ]
    const leakedNeedles = [
      'super-secret-token-value',
      's3cr3tpass',
      'db.internal',
      'sk-live1234567890abcdef',
      'my_ultra_secret_key_999',
      'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
      'AKIAIOSFODNN7EXAMPLE',
    ]
    for (const raw of secretCases) {
      const res = sanitizeToolFailureErrorMsg(raw)
      assert.equal(res.redactedReason, 'secret_pattern', raw)
      for (const needle of leakedNeedles) {
        assert.equal(res.errorMsg.includes(needle), false, `leaked ${needle} from ${raw}`)
      }
    }

    // High-entropy base64 blob alongside a matched keyword must still hit stillLooksSecret -> redacted_output
    const highEntropy = `Command failed with exit code 1: ${'A'.repeat(48)}`
    assert.deepEqual(sanitizeToolFailureErrorMsg(highEntropy), {
      errorMsg: TOOL_FAILED_REDACTED_SENTINEL,
      redactedReason: 'secret_pattern',
    })
  })

  test('OCV5-925: classifyToolFailureText recognizes BASH_NONZERO_EXIT_RE without structured exitCode', () => {
    assert.deepEqual(
      classifyToolFailure({ outputPreview: 'Encountered error in tool execution: Exit code 1' }),
      { errorClass: 'process_exit', failureKind: 'process_exit' },
    )
    assert.deepEqual(
      classifyToolFailure({ outputPreview: 'exit=127\n--- stderr ---\nmissingbin' }),
      { errorClass: 'command_not_found', failureKind: 'process_exit' },
    )
    assert.deepEqual(
      classifyToolFailure({ outputPreview: 'Command failed with exit code 126' }),
      { errorClass: 'not_executable', failureKind: 'process_exit' },
    )
    assert.deepEqual(
      classifyToolFailure({ outputPreview: 'exited with 2\nsome stderr' }),
      { errorClass: 'process_exit', failureKind: 'process_exit' },
    )
    assert.deepEqual(
      classifyToolFailure({ outputPreview: 'exit=0 arbitrary unstructured dump' }),
      { errorClass: 'other', failureKind: 'unknown' },
    )
  })

  test('OCV5-925: sanitizeToolFailureErrorMsg supports opts.exitCode fallback without bypassing secret rules', () => {
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('arbitrary opaque stderr line', { exitCode: 1 }),
      { errorMsg: 'tool_failed:bash_exit_code:1' },
    )
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('', { exitCode: 127 }),
      { errorMsg: 'tool_failed:bash_exit_code:127' },
    )
    assert.deepEqual(
      sanitizeToolFailureErrorMsg(undefined, { exitCode: 2 }),
      { errorMsg: 'tool_failed:bash_exit_code:2' },
    )
    // exitCode 0 or out-of-range must not synthesize a bash_exit_code sentinel
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('arbitrary opaque stderr line', { exitCode: 0 }),
      { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'unmatched_template' },
    )
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('arbitrary opaque stderr line', { exitCode: 256 }),
      { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'unmatched_template' },
    )
    // More specific templates/sentinels win over generic opts.exitCode fallback
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('File does not exist: /private/file.txt', { exitCode: 1 }),
      { errorMsg: 'tool_failed:file_not_found' },
    )
    // Secrets must still be redacted even when opts.exitCode is provided
    assert.deepEqual(
      sanitizeToolFailureErrorMsg('Authorization: Bearer secret-tok', { exitCode: 1 }),
      { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'secret_pattern' },
    )
    assert.deepEqual(
      sanitizeToolFailureErrorMsg(`opaque dump ${'B'.repeat(48)}`, { exitCode: 2 }),
      { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'secret_pattern' },
    )
  })

  test('OCV5-925: normalizes delegate, deferred-tool, and oc_grep/rg failures to constant sentinels', () => {
    const cases: Array<[string, string, string]> = [
      [
        'DELEGATE_MODEL_FAMILY_NOT_ALLOWED: model claude-secret-proj not allowed',
        'tool_failed:delegate_model_family_not_allowed',
        'validation_error',
      ],
      [
        'DELEGATE_MODEL_UNKNOWN: unknown slug foo-bar-private',
        'tool_failed:delegate_model_invalid',
        'validation_error',
      ],
      [
        'MODEL_CATALOG_UNAVAILABLE: upstream catalog error',
        'tool_failed:model_catalog_unavailable',
        'service_unavailable',
      ],
      [
        '不能把任务委派给自己(agentId 与当前成员相同)。确需自调用请传 allowSelf: true',
        'tool_failed:delegate_self_not_allowed',
        'validation_error',
      ],
      [
        'Cursor MCP 已不再提供 delegate_task（tools/call 60 秒硬超时）',
        'tool_failed:delegate_unsupported',
        'validation_error',
      ],
      [
        'capacity_queue_full: too many pending jobs for private-user',
        'tool_failed:delegate_queue_full',
        'rate_limited',
      ],
      [
        'goal required:唯一必填字段是 goal, 你填的 "prompt" 请改名为 "goal"',
        'tool_failed:delegate_validation_400',
        'validation_error',
      ],
      [
        'tasks 必填,且至少 1 个子任务',
        'tool_failed:delegate_validation_400',
        'validation_error',
      ],
      [
        'No such tool available: mcp__secret__tool',
        'tool_failed:tool_not_available',
        'validation_error',
      ],
      [
        'Tool mcp__slack__send has not been discovered yet',
        'tool_failed:tool_not_available',
        'validation_error',
      ],
      [
        'oc_grep: regex parse error:\n  (my_secret_pattern\n  ^\nerror: unclosed group',
        'tool_failed:grep_invalid_pattern',
        'validation_error',
      ],
      [
        'oc_grep: no matches',
        'tool_failed:grep_no_matches',
        'other',
      ],
      [
        'oc_bash: 启动失败: spawn EAGAIN /private/cmd',
        'tool_failed:mcp_spawn_error',
        'process_exit',
      ],
      [
        'oc_bash: 未找到任务 job_id=secret_job_123',
        'tool_failed:task_not_found',
        'task_not_found',
      ],
    ]
    for (const [raw, expectedSentinel, expectedClass] of cases) {
      const sanitized = sanitizeToolFailureErrorMsg(raw)
      assert.equal(sanitized.errorMsg, expectedSentinel, raw)
      assert.equal(sanitized.redactedReason, undefined, raw)
      assert.equal(sanitized.errorMsg.includes('secret'), false, raw)
      assert.equal(sanitized.errorMsg.includes('private'), false, raw)
      // Idempotency
      assert.deepEqual(sanitizeToolFailureErrorMsg(sanitized.errorMsg), { errorMsg: expectedSentinel })
      // Classification on both raw and sentinel
      assert.equal(classifyToolFailureError(raw), expectedClass, `raw class: ${raw}`)
      assert.equal(classifyToolFailureError(expectedSentinel), expectedClass, `sentinel class: ${expectedSentinel}`)
    }
  })

  test('OCV5-1028: rejects unlisted tool_failed:* identifiers and out-of-range exit codes fail-closed', () => {
    const blockedSentinels = [
      'tool_failed:other:customer_12345',
      'tool_failed:user:alice.smith',
      'tool_failed:timeout:customer_12345',
      'tool_failed:validation:customer_12345',
      'Tool_Failed:timeout:customer_12345',
      'tool_failed:unknown_custom_code',
      'tool_failed:bash_exit_code:0',
      'tool_failed:bash_exit_code:256',
      'tool_failed:bash_exit_code:1_customer',
      'tool_failed:file_not_found:customer_12345',
      'tool_failed:file_not_found leaked raw text',
    ]
    for (const raw of blockedSentinels) {
      assert.deepEqual(
        sanitizeToolFailureErrorMsg(raw),
        { errorMsg: TOOL_FAILED_REDACTED_SENTINEL, redactedReason: 'unmatched_template' },
        `must redact unlisted sentinel: ${raw}`,
      )
    }
  })
})
