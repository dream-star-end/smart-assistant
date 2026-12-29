import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  deriveAssistantConfirmationShortCode,
  formatAssistantCallbackChatAppsText as callback,
  formatAssistantConfirmationChatAppsText as confirmation,
  pushMasterChatAppsNotification,
  pushMasterChatAppsOutcome,
} from '../masterSessionsBridge.js'
import { chatNotificationText } from '../chatNotificationText.js'
import { formatAssistantCronChatAppsText } from '../schedules.js'

const prediction = '```ui\n{"type":"next","text":"不应外发"}\n```'
const generated = '/home/agent/.openclaude/generated/验收结果.pdf'
const link = 'https://example.invalid/report/2026/?doc=123456789999'

test('callbacks hide controls, prediction and local paths, keep filenames and complete links', () => {
  const text = callback({
    goal: `检查报告${prediction}`,
    output: [
      '报告完成',
      generated,
      prediction,
      '~~~openui-lang',
      'root = Col(["不应外发"])',
      '~~~',
      link,
      '参考：',
      '```ts',
      'const ok = true',
      '```',
      '```ui',
      '{"type":"secret","text":"不应外发"}',
    ].join('\n'),
  })
  assert.match(text, /检查报告\n报告完成/)
  assert.match(text, /验收结果\.pdf/)
  assert.match(text, /原会话/)
  assert.ok(text.includes(link))
  const web = 'https://example.invalid/tmp/report'
  assert.equal(chatNotificationText(web, 100), web)
  assert.doesNotMatch(callback({ output: '[本地文件](/tmp/local.pdf)' }), /tmp|local.pdf/)
  assert.ok(text.includes('const ok = true'))
  assert.doesNotMatch(text, /不应外发|\/home|\.openclaude|next|openui|secret/)
  assert.match(callback({ output: '前```ui{"type":"next","text":"不应外发"}```后' }), /前\n+后/)
  assert.doesNotMatch(callback({ output: `[下载](sandbox:${generated})` }), /sandbox|\/home|\]\(/)
  const nested = chatNotificationText(
    '已生成 /home/agent/.openclaude/generated/reports/2026/weekly.pdf?v=1',
    200,
  )
  assert.match(nested, /weekly\.pdf/)
  assert.match(nested, /附件请在从简原会话查看。/)
  assert.doesNotMatch(nested, /\/home|reports\/2026|\?v=1/)
  for (const unsafe of [
    '/home/agent/.openclaude/generated/../workspace/secret.log',
    '/home/agent/.openclaude/generated/.hidden/a.txt',
    '/home/agent/.openclaude/generated/a/b/c/d/e/f/g.pdf',
  ]) {
    const sanitized = chatNotificationText(`查看 ${unsafe}`, 200)
    assert.match(sanitized, /（本地文件）/)
    assert.doesNotMatch(sanitized, /secret\.log|a\.txt|g\.pdf|附件请在从简原会话查看/)
  }
})

test('callback errors are not successes even when the error is a UI block', () => {
  const error = callback({ error: prediction, output: '不应外发' })
  assert.match(error, /未完成.*\n.*原会话/)
  assert.doesNotMatch(error, /不应外发|next/)
  assert.doesNotMatch(
    callback({ error: '/home/agent/.openclaude/workspace/private.log' }),
    /\/home|private\.log/,
  )
})

test('UTF-16 caps never split a link, a surrogate pair or a compound emoji', () => {
  for (const atom of [link, `[查看链接](${link})`, `www.example.invalid/${'w'.repeat(80)}`]) {
    const text = callback({ output: `${'字'.repeat(775)} ${atom}` })
    assert.doesNotMatch(text, /https?:|www\.|example|查看链接/)
    assert.match(text, /完整内容/)
    assert.ok(text.split('\n')[1]!.length <= 800)
  }
  for (let i = 0; i < 10; i++) {
    const clipped = chatNotificationText(`${'文'.repeat(80 + i)}👩🏽‍💻${'🌟'.repeat(100)}`, 100)
    assert.ok(clipped.length <= 100)
    assert.doesNotMatch(clipped.replaceAll('👩🏽‍💻', ''), /👩|🏽|‍|💻|[\uD800-\uDFFF]/u)
  }
  assert.doesNotMatch(callback({ output: `${'字'.repeat(799)}🌟` }), /[\uD800-\uDFFF]/u)
})

test('confirmation commands match the original decision and survive long previews', () => {
  const input = {
    userId: '2506',
    confirmationId: 'cfm-budget',
    goal: generated,
    reason: `${prediction}\n${'长'.repeat(4000)}`,
  }
  const code = deriveAssistantConfirmationShortCode(input.userId, input.confirmationId)
  const budget = confirmation({ ...input, confirmationKind: 'budget' })
  const risk = confirmation({ ...input, confirmationKind: 'risk' })
  for (const text of [budget, risk]) {
    assert.ok(text.length < 1000)
    assert.ok(text.includes(`确认 ${code}`))
    assert.ok(text.includes(`取消 ${code}`))
    assert.doesNotMatch(text, /\/home|不应外发|next/)
  }
  assert.match(budget, /预算/)
  assert.ok(budget.includes(`轻量 ${code}`))
  assert.doesNotMatch(budget, /高风险/)
  assert.match(risk, /高风险/)
  assert.doesNotMatch(risk, /轻量|预算/)
})

test('reminders use clean previews; execution receipts do not include private prompts', () => {
  const prefix = '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: '
  const text = formatAssistantCronChatAppsText({
    label: `资料检查\n${prediction}`,
    prompt: `${prefix + generated}\n${'题'.repeat(450)} ${link}`,
  })
  assert.match(text, /^⏰ 资料检查\n验收结果.pdf/)
  assert.doesNotMatch(text, /不应外发|\/home|https?:/)
  const receipt = formatAssistantCronChatAppsText({ prompt: '原始保密指令', label: '原始保密指令' })
  assert.match(receipt, /已投递/)
  assert.doesNotMatch(receipt, /原始保密指令|已完成/)
})

const cfg = { baseUrl: 'https://example.invalid', bearer: 'test' }
const input = { outboundId: 'test-out', kind: 'callback', text: '提醒' } as const

test('HTTP acceptance, delivery, quiet, unavailable, duplicate and unknown are distinct; never retry blindly', async () => {
  for (const [body, expected] of [
    [{ ok: true, delivered: 1 }, 'delivered'],
    [{ ok: true, delivered: 2, outcome: 'delivered' }, 'delivered'],
    [{ ok: true, delivered: 0, outcome: 'quiet' }, 'quiet'],
    [{ ok: true, delivered: 0, outcome: 'duplicate' }, 'duplicate'],
    [{ ok: true, delivered: 0, outcome: 'failed' }, 'failed'],
    [{ ok: true, delivered: 0, outcome: 'unavailable' }, 'unavailable'],
    [{ ok: true, delivered: 0, outcome: 'unknown' }, 'unknown'],
    [{ ok: true, delivered: 0 }, 'unknown'],
    [{ ok: true, delivered: 0, outcome: 'delivered' }, 'unknown'],
    [{ ok: true, delivered: -1 }, 'unknown'],
    [{ ok: true, delivered: 0.8 }, 'unknown'],
    [{ ok: true }, 'unknown'],
    [{ ok: false }, 'failed'],
  ] as const) {
    let calls = 0
    const mock = async () => {
      calls++
      return Response.json(body)
    }
    assert.equal(await pushMasterChatAppsOutcome(cfg, input, mock), expected)
    assert.equal(calls, 1)
    assert.equal(await pushMasterChatAppsNotification(cfg, input, mock), expected === 'delivered')
    assert.equal(calls, 2)
  }
  assert.equal(await pushMasterChatAppsOutcome(null, input), 'unavailable')
  assert.equal(
    await pushMasterChatAppsOutcome(cfg, input, async () => Response.json({}, { status: 503 })),
    'unknown',
  )
  assert.equal(
    await pushMasterChatAppsOutcome(cfg, input, async () => Response.json({}, { status: 408 })),
    'unknown',
  )
  assert.equal(
    await pushMasterChatAppsOutcome(cfg, input, async () => Response.json({}, { status: 403 })),
    'failed',
  )
})

test('the RPC boundary sanitizes raw alerts too and does not post an empty UI block', async () => {
  const calls: string[] = []
  const mock: typeof fetch = async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)).text)
    return Response.json({ ok: true, delivered: 1 })
  }
  assert.equal(
    await pushMasterChatAppsNotification(cfg, { ...input, text: prediction }, mock),
    false,
  )
  assert.equal(
    await pushMasterChatAppsNotification(
      cfg,
      { ...input, text: `提醒\n${prediction}\n${generated}` },
      mock,
    ),
    true,
  )
  assert.equal(calls.length, 1)
  assert.match(calls[0]!, /提醒.*\n[\s\S]*验收结果.pdf/)
  assert.doesNotMatch(calls[0]!, /\/home|不应外发|next/)
})
