/**
 * Regression test for handleCreateReminder:
 * - Does NOT pre-slice `args.message.slice(0, 50)` into `label` (which caused half-cut paths
 *   like `/home/agent/.openclaude/wor` in `cron.yaml`), delegating default label derivation to
 *   gateway `POST /api/cron`.
 * - Forwards trimmed explicit `label` when provided by the caller.
 *
 * Run: npx tsx --test packages/mcp-memory/src/__tests__/memoryServerReminders.test.ts
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import { handleCreateReminder } from '../memoryServerReminders.js'
import type { McpMemorySession } from '../memoryServerSession.js'

describe('handleCreateReminder — label forwarding contract', () => {
  const receivedBodies: Array<Record<string, unknown>> = []
  let server: ReturnType<typeof createServer>
  let port = 0

  before(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        receivedBodies.push(parsed)
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, job: { id: 'remind-test-1', ...parsed } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    port = (server.address() as AddressInfo).port
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function makeSession(): McpMemorySession {
    return {
      ctx: {
        gatewayPort: port,
        env: { OPENCLAUDE_GATEWAY_TOKEN: 'test-token' },
      },
    } as unknown as McpMemorySession
  }

  it('omits label when caller does not specify one (no client-side slice(0, 50) path truncation)', async () => {
    receivedBodies.length = 0
    const longMsg =
      '[自动续跑-12.5周岁分批转存] 工作目录 /home/agent/.openclaude/workspace/sessions/webmxes9fcuhzrfkb/baidu_to_gdrive：检查进度'

    const resTask = await handleCreateReminder(makeSession(), {
      schedule: '30 */3 * * *',
      message: longMsg,
      kind: 'task',
      oneshot: false,
    })
    assert.equal('isError' in resTask, false)
    assert.equal(receivedBodies.length, 1)
    assert.equal('label' in receivedBodies[0]!, false, 'must not pre-slice message into label')
    assert.equal(receivedBodies[0]!.prompt, longMsg)

    const resReminder = await handleCreateReminder(makeSession(), {
      schedule: '0 9 * * *',
      message: longMsg,
      kind: 'reminder',
    })
    assert.equal('isError' in resReminder, false)
    assert.equal(receivedBodies.length, 2)
    assert.equal(
      'label' in receivedBodies[1]!,
      false,
      'reminder must also delegate default label to gateway',
    )
    assert.match(String(receivedBodies[1]!.prompt), /^请直接输出以下提醒内容/)
  })

  it('forwards trimmed explicit label when caller provides one', async () => {
    receivedBodies.length = 0
    const res = await handleCreateReminder(makeSession(), {
      schedule: '30 */3 * * *',
      message: '检查同步目录 /home/agent/.openclaude/workspace/foo',
      label: '  百度网盘同步  ',
      kind: 'task',
    })
    assert.equal('isError' in res, false)
    assert.equal(receivedBodies.length, 1)
    assert.equal(receivedBodies[0]!.label, '百度网盘同步')
  })
})
