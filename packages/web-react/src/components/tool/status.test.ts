import { describe, expect, test } from 'vitest'
import { errorSummaryLine, resolveToolStatus } from './status'

describe('resolveToolStatus:卡片与面板共用的单一权威状态(T-05)', () => {
  test('四态 + 受阻 + 取消', () => {
    expect(resolveToolStatus({ name: 'Bash', tool: { _completed: false } }).kind).toBe('running')
    expect(resolveToolStatus({ name: 'Bash', tool: { _completed: true } }).kind).toBe('done')
    expect(resolveToolStatus({ name: 'Write', tool: { _completed: true, error: true } }).kind).toBe(
      'error',
    )
    expect(
      resolveToolStatus({
        name: 'Bash',
        tool: { _completed: true, output: 'oc-web: blocked: Cloudflare' },
      }).kind,
    ).toBe('blocked')
    expect(
      resolveToolStatus({ name: 'Bash', tool: { _completed: true, cancelled: true } }).kind,
    ).toBe('cancelled')
    expect(
      resolveToolStatus({
        name: 'Agent',
        tool: { _completed: false, _timelineRecord: true, _dispatchOutcome: 'interrupted' },
      }).kind,
    ).toBe('cancelled')
  })

  test('Bash 启发式:Cursor 信封非 0 exitCode / markdown Error 算未成功;exitCode 0 的 stderr 前缀不算', () => {
    const failed = JSON.stringify({
      success: { command: 'x', exitCode: 1, stdout: '', stderr: 'boom' },
    })
    expect(
      resolveToolStatus({ name: 'Bash', tool: { _completed: true, output: failed } }).kind,
    ).toBe('error')
    const ok = JSON.stringify({
      success: { command: 'x', exitCode: 0, stdout: '', stderr: 'oc-cursor: slot 2/3' },
    })
    expect(resolveToolStatus({ name: 'Bash', tool: { _completed: true, output: ok } }).kind).toBe(
      'done',
    )
    expect(
      resolveToolStatus({
        name: 'Bash',
        tool: { _completed: true, output: '### Error\nTimeout 30000ms' },
      }).kind,
    ).toBe('error')
    // 非 Bash 工具不套 Bash 启发式
    expect(
      resolveToolStatus({ name: 'Read', tool: { _completed: true, output: failed } }).kind,
    ).toBe('done')
  })

  test('label / tone 随 kind 走,F1 口径是「未成功」而非「失败」', () => {
    const s = resolveToolStatus({
      name: 'Write',
      tool: { _completed: true, error: true, output: 'denied' },
    })
    expect(s.label).toBe('未成功')
    expect(s.tone).toBe('danger')
    expect(s.errorFirstLine).toBe('denied')
    expect(
      resolveToolStatus(
        { name: 'Write', tool: { _completed: true, error: true, output: 'denied' } },
        { developerMode: true },
      ).errorFirstLine,
    ).toBe('denied')
    const b = resolveToolStatus({
      name: 'Bash',
      tool: { _completed: true, output: 'oc-web: blocked: x' },
    })
    expect(b.label).toBe('受阻')
    expect(b.tone).toBe('warning')
    expect(b.errorFirstLine).toBe('')
  })

  test('确认触发标记', () => {
    const s = resolveToolStatus({
      name: 'Bash',
      tool: { _completed: true, output: '{"oc_connect":{"type":"confirmation_required"}}' },
    })
    expect(s.isConfirmation).toBe(true)

    // OCV5-920: 搜索源码命中 "kind":"task_approval" 不得误判为确认卡自动展开
    const grepHit = resolveToolStatus({
      name: 'oc_grep',
      tool: {
        _completed: true,
        output: 'src/lib/sessionStatus.ts:374: m.output.includes(\'"kind":"task_approval"\')',
      },
    })
    expect(grepHit.isConfirmation).toBe(false)

    const approvalCard = resolveToolStatus({
      name: 'mcp__openclaude-memory__present_task_approval',
      tool: {
        _completed: true,
        output: '{"ok":true,"kind":"task_approval","status":"presented"}',
      },
    })
    expect(approvalCard.isConfirmation).toBe(true)
  })
})

describe('errorSummaryLine:表头错误摘要不露 JSON(T-02)', () => {
  test('Cursor 信封 → 开发者模式保留 stderr 首行与退出码，普通模式转为中文人话', () => {
    const failEnv = JSON.stringify({
      success: {
        command: 'npm test',
        exitCode: 1,
        stdout: '',
        stderr: 'FAIL a.test.ts\nAssertionError',
      },
      isBackground: false,
    })
    expect(errorSummaryLine(failEnv, { developerMode: true })).toBe('FAIL a.test.ts')
    expect(errorSummaryLine(failEnv, { developerMode: false })).toBe('FAIL a.test.ts')

    const codeOnly = JSON.stringify({
      success: { command: 'x', exitCode: 2, stdout: '', stderr: '' },
    })
    expect(errorSummaryLine(codeOnly, { developerMode: true })).toBe('退出码 2')
    expect(errorSummaryLine(codeOnly, { developerMode: false })).toBe('命令执行未成功')
    // 裸 shell 结果对象同样解
    expect(
      errorSummaryLine(JSON.stringify({ command: 'x', exit_code: 1, stderr: 'nope' }), {
        developerMode: true,
      }),
    ).toBe('nope')
  })

  test('确认触发 → 固定文案「待确认」', () => {
    expect(errorSummaryLine('{"oc_connect":{"type":"confirmation_required","id":"cf_1"}}')).toBe(
      '待确认',
    )
  })

  test('其它 JSON:开发者模式取原文，普通模式经 userFacingError 过滤;认不出 → 空', () => {
    expect(
      errorSummaryLine('{"ok":false,"error":"Invalid IP address"}', { developerMode: true }),
    ).toBe('Invalid IP address')
    expect(
      errorSummaryLine('{"ok":false,"error":"Invalid IP address"}', { developerMode: false }),
    ).toBe('Invalid IP address')
    expect(
      errorSummaryLine('{"error":{"message":"quota exceeded"}}', { developerMode: true }),
    ).toBe('quota exceeded')
    expect(errorSummaryLine('{"message":"not found"}', { developerMode: true })).toBe('not found')
    expect(errorSummaryLine('{"foo":"bar"}')).toBe('')
    expect(errorSummaryLine('{"success":{"command":"x","exitCo')).toBe('')
  })

  test('普通文本:首个非空行,剥 markdown # 与 error: 前缀,夹到 120 字', () => {
    expect(errorSummaryLine('\n### Error\nTimeout 30000ms exceeded', { developerMode: true })).toBe(
      'Timeout 30000ms exceeded',
    )
    expect(errorSummaryLine('### Error', { developerMode: true })).toBe('Error')
    expect(errorSummaryLine('error: 创建提醒失败: bad cron', { developerMode: true })).toBe(
      '创建提醒失败: bad cron',
    )
    expect(errorSummaryLine('error: 创建提醒失败：时间格式有误', { developerMode: false })).toBe(
      '创建提醒失败：时间格式有误',
    )
    const long = 'x'.repeat(200)
    expect(errorSummaryLine(long, { developerMode: true })).toHaveLength(121)
    expect(errorSummaryLine(long, { developerMode: true }).endsWith('…')).toBe(true)
    expect(errorSummaryLine('   ')).toBe('')
  })

  test('oc_bash 输出：普通模式去退出码后缀与英文 stderr，开发者模式保留完整诊断', () => {
    expect(errorSummaryLine('exit=141', { developerMode: false })).toBe('输出管道提前关闭')
    expect(errorSummaryLine('exit=141', { developerMode: true })).toBe(
      '输出管道提前关闭（退出码 141）',
    )
    expect(errorSummaryLine('exit=1', { developerMode: false })).toBe('命令执行未成功')
    expect(errorSummaryLine('exit=1', { developerMode: true })).toBe('命令返回异常（退出码 1）')
    expect(
      errorSummaryLine('Encountered error in tool execution: exit=127', { developerMode: false }),
    ).toBe('未找到目标命令')
    expect(
      errorSummaryLine('Encountered error in tool execution: exit=127', { developerMode: true }),
    ).toBe('未找到目标命令（退出码 127）')
    expect(
      errorSummaryLine(
        'exit=1\n=== 1. CHECK ===\nok\n--- stderr ---\nfatal: not a git repository: /tmp/x',
        { developerMode: true },
      ),
    ).toBe('fatal: not a git repository: /tmp/x')
    expect(
      errorSummaryLine(
        'exit=1\n=== 1. CHECK ===\nok\n--- stderr ---\nfatal: not a git repository: /tmp/x',
        { developerMode: false },
      ),
    ).toBe('fatal: not a git repository: /tmp/x')
    expect(errorSummaryLine('exit=124 timed out after 60000ms')).toBe('命令执行超时（超过 60 秒）')
    expect(
      errorSummaryLine(
        'status=terminated_idle job_id=ocb-1 exit=none elapsed_ms=120000\n[oc_bash] 任务因无人续等超过空闲租约已被自动终止（vitest）。',
      ),
    ).toBe('任务因无人续等超过空闲租约已被自动终止（vitest）。')
  })
})
