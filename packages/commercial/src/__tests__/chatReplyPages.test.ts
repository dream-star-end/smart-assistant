import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { QQBot } from '@tencent-connect/qqbot-nodejs'
import { previewPage, replyPage } from '../chatApps/chatPages.js'
import { dingTemplate } from '../chatApps/dingFormats.js'
import { LinkOnly, type MediaServices } from '../chatApps/mediaStore.js'
import type { Incoming, Platform } from '../chatApps/protocol.js'
import { qqReply } from '../chatApps/qqReply.js'
import { replyTurn } from '../chatApps/replyTurn.js'
import { extractArtifacts, sendArtifacts } from '../chatApps/sendMedia.js'

const caps = { wechat: 1000, qq: 1000, dingtalk: 1000, wecom: 5000, feishu: 4000 }
const signal = new AbortController().signal
const current = async () => true
const advance = '\n\n（回复“继续阅读”查看后文）'
const receipt = `https://example.invalid/?delivery=${'d'.repeat(32)}`
const noop = async () => {}
const original: Incoming = { sender: 'owner', id: 'incoming', text: '问题', reply: noop }

for (const platform of Object.keys(caps) as Platform[]) {
  test(`${platform}: Unicode-safe pages respect paragraphs and keep links, code and tables intact`, () => {
    const cap = caps[platform]
    const lead = '🌟'.repeat(cap - 62)
    for (const block of [
      `https://example.invalid/files/${'x'.repeat(100)}?k=1`,
      `[文档](https://example.invalid/${'文'.repeat(95)})`,
      `\`\`\`ts\n${'const x=345;\n'.repeat(10)}\`\`\``,
      `|项目|金额|\n|---|---|\n${'|长名称|5000元|\n'.repeat(10)}`,
    ]) {
      const body = `${lead}\n${block}\n最后一段`
      const first = replyPage(body, '', platform, '', true)
      assert.equal(first.text, `${lead}\n${advance}`)
      assert.equal(first.rest, `${block}\n最后一段`)
      assert.ok(Array.from(first.text).length <= cap)
      assert.deepEqual(replyPage(first.rest, '', platform, '', true), {
        text: first.rest,
        rest: '',
      })
      assert.ok(!previewPage(body, platform).includes(block.slice(0, 4)))
    }
    const start = `${'甲'.repeat(Math.ceil(cap * 0.8))}\n\n`
    const end = '乙'.repeat(Math.ceil(cap * 0.4))
    const split = replyPage(start + end, '', platform, '', true)
    assert.equal(split.text, start + advance)
    assert.equal(split.rest, end)
  })
}

test('indivisible blocks move to the next page or point to the original; they do not stall or leak half a URL', () => {
  const url = `https://example.invalid/${'x'.repeat(900)}`
  const moved = replyPage(url, `${receipt}\n${'提'.repeat(155)}`, 'wechat', '', true)
  assert.equal(moved.rest, url)
  assert.ok(moved.text.includes(receipt))
  assert.ok(!moved.text.includes(url.slice(0, 100)))
  assert.equal(replyPage(moved.rest, '', 'wechat', '', true).text, url)
  const giant = replyPage(`${url + 'y'.repeat(2000)}\n已完成`, '', 'qq', '', true)
  assert.match(giant.text, /链接过长/)
  assert.doesNotMatch(giant.text, /https/)
  assert.equal(giant.rest, '\n已完成')
  const longTable = `| 项目 | 说明 |\n|---|---|\n${Array.from({ length: 80 }, (_, i) => `| 第${i + 1}项 | 详细状态正常 |`).join('\n')}`
  const tablePage1 = replyPage(longTable, '', 'qq', '', true)
  assert.ok(Array.from(tablePage1.text).length <= 1000)
  assert.match(tablePage1.text, /第1项/)
  assert.doesNotMatch(tablePage1.text, /表格过长/)
  assert.ok(tablePage1.rest.includes('第80项'))
  const longCode = `\`\`\`ts\n${Array.from({ length: 80 }, (_, i) => `const line${i} = ${i};`).join('\n')}\n\`\`\``
  const codePage1 = replyPage(longCode, '', 'qq', '', true)
  assert.ok(Array.from(codePage1.text).length <= 1000)
  assert.match(codePage1.text, /const line0 = 0/)
  assert.doesNotMatch(codePage1.text, /代码过长/)
  assert.ok(codePage1.rest.includes('const line79 = 79'))
  assert.equal(previewPage('说明： https://example.invalid/partial', 'feishu'), '说明：')
  assert.equal(previewPage('说明：\n```ts\nconst v=1', 'wecom'), '说明：')
  assert.equal(
    previewPage('说明：\n```ts\nconst v=1\n```', 'wecom'),
    '说明：\n```ts\nconst v=1\n```',
  )
})

test('a late table header and a long receipt cannot force an immutable QQ prefix rewrite', () => {
  const title = '编号 | 内容'
  const table = `${title}\n --- | --- \n${'1 | 值\n'.repeat(145)}`
  const notice = `${receipt}\n${'提'.repeat(220)}`
  const page = replyPage(table, notice, 'qq', title, true)
  assert.ok(page.text.startsWith(title))
  assert.ok(page.text.includes(receipt))
  assert.equal(page.rest, table)
  assert.equal(replyPage(page.rest, '', 'qq', '', true).text, table)
})

test('QQ uses a single acknowledged stream for a 1050-character answer with attachments and no duplicate fallback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const answers: string[] = []
  const reports: boolean[] = []
  const events: { input_state: number; content_raw: string }[] = []
  const sdk = {
    sendText: async (_: unknown, text: string) => answers.push(text),
    api: {
      post: async (_: unknown, body: (typeof events)[number]) => {
        events.push(body)
        return { id: 'ack' }
      },
    },
  }
  const message = {
    ...original,
    ...qqReply(sdk as unknown as QQBot, { scope: 'c2c', targetId: 'owner', msgId: 'msg1' }, signal),
  }
  const answer = '文'.repeat(1050)
  const committed: string[] = []
  await replyTurn(
    {
      signal,
      current,
      platform: 'qq',
      onRemaining: (rest) => committed.push(rest),
      onStream: (ok) => reports.push(ok),
    },
    message,
    async (preview, drain) => {
      preview!(answer)
      t.mock.timers.tick(350)
      await new Promise<void>((resolve) => setImmediate(resolve))
      await drain()
      return { body: answer, notice: `已发送1个附件。\n请取回：\n${receipt}` }
    },
  )
  assert.deepEqual(
    events.map((e) => e.input_state),
    [1, 10],
  )
  const final = events[1]!.content_raw
  assert.equal(answers.length, 0)
  assert.ok(final.startsWith(events[0]!.content_raw))
  assert.ok(final.endsWith(receipt))
  assert.ok(Array.from(final).length <= 1000)
  assert.equal(final.split(advance)[0] + committed[0]!, answer)
  assert.deepEqual(reports, [true, true])
})

test('pagination commits only after a successful terminal message including a rejected stream fallback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const denied of [true, false]) {
    const events: string[] = []
    const message: Incoming = {
      ...original,
      stream: async () => {
        throw new Error('no card')
      },
      reply: async () => {
        events.push('text')
        if (denied) throw new Error('denied')
      },
    }
    const send = replyTurn(
      {
        signal,
        current,
        platform: 'wecom',
        onStream: (ok) => events.push(`ack:${ok}`),
        onRemaining: (rest) => events.push(`commit:${rest.length}`),
      },
      message,
      async (preview) => {
        preview!('摘要')
        t.mock.timers.tick(350)
        await new Promise<void>((resolve) => setImmediate(resolve))
        return '文'.repeat(5050)
      },
    )
    if (denied) await assert.rejects(send, /denied/)
    else assert.equal(await send, true)
    assert.deepEqual(events, denied ? ['ack:false', 'text'] : ['ack:false', 'text', 'commit:80'])
  }
})

function fixture(platform: Platform, names: string[]) {
  const sent: string[] = []
  const links: string[][] = []
  const checks: boolean[] = []
  const files = extractArtifacts(
    names.map((n) => `/home/agent/.openclaude/generated/${n}`).join('\n'),
    [],
  ).files
  const services: MediaServices = {
    save: async () => assert.fail(),
    open: async (_uid, file, _since, linkOnly) => {
      checks.push(Boolean(linkOnly))
      if (linkOnly) throw new LinkOnly()
      return {
        filename: file.filename,
        content: Buffer.from(file.filename),
        kind: 'file',
        mimeType: 'application/pdf',
      }
    },
    link: async ({ files }) => {
      links.push(files.map((f) => f.filename))
      return receipt
    },
  }
  const opts = {
    platform,
    uid: '7',
    signal,
    current,
    progress: () => {},
    delivery: { peer: 'private', files, since: Date.now(), until: Date.now() + 900000 },
    services,
    message: {
      ...original,
      sendMedia: async (file) => {
        sent.push(file.filename)
      },
    } as Incoming,
  }
  return { opts, sent, links, checks }
}

test('QQ passive quota does not claim failure; retry and explicit retrieval retain separate content fingerprints', async () => {
  const { opts, sent, links } = fixture('qq', ['甲.pdf', '乙.pdf', '丙.pdf'])
  const result = await sendArtifacts(opts)
  assert.equal(result?.mediaState, 'limited')
  assert.match(result!.notice, /已发送1个附件。.*\n.*2件.*乙.pdf、丙.pdf.*未直发/)
  assert.doesNotMatch(result!.notice, /未确认|失败|openclaude/)
  assert.deepEqual(links, [['乙.pdf', '丙.pdf']])
  assert.deepEqual(sent, ['甲.pdf'])
  assert.deepEqual(
    result!.retry!.files.map((f) => f.filename),
    ['乙.pdf', '丙.pdf'],
  )
  assert.equal(result?.archive?.files.length, 3)
  assert.equal(result?.archive?.fingerprints?.size, 3)
  const replaced = await sendArtifacts({
    ...opts,
    delivery: result!.archive!,
    services: {
      ...opts.services,
      open: async (_uid, f) => ({
        filename: f.filename,
        content: Buffer.from('changed'),
        kind: 'file',
        mimeType: 'application/pdf',
      }),
    },
  })
  assert.equal(replaced?.mediaState, 'failed')
  assert.equal(replaced?.archive, undefined)
  assert.equal(replaced?.retry, undefined)
  assert.deepEqual(sent, ['甲.pdf'])
})

test('DingTalk never suggests retry for unsupported PPTX, while ambiguous ACK failures are eligible', async () => {
  const { opts, links } = fixture('dingtalk', ['项目.pptx', '报告.pdf'])
  opts.message.sendMedia = (file, signal) =>
    dingTemplate(
      {
        upload: async () => {
          throw new Error('ambiguous')
        },
      } as unknown as Parameters<typeof dingTemplate>[0],
      file,
      signal,
    ).then(() => {})
  const result = await sendArtifacts(opts)
  assert.match(result!.notice, /钉钉不支持.*项目.pptx/)
  assert.equal(result?.mediaState, 'failed')
  assert.deepEqual(
    result?.retry?.files.map((f) => f.filename),
    ['报告.pdf'],
  )
  assert.deepEqual(
    result?.archive?.files.map((f) => f.filename),
    ['报告.pdf'],
  )
  assert.deepEqual(links, [['项目.pptx', '报告.pdf']])
  opts.delivery.files.pop()
  const limited = await sendArtifacts(opts)
  assert.equal(limited?.mediaState, 'limited')
  assert.equal(limited?.retry, undefined)
  assert.doesNotMatch(limited!.notice, /重发附件|未确认/)
})

test('private overflow checks metadata only for extras, generates a single retrieval; groups do not get private links', async () => {
  for (const group of [undefined, 'room']) {
    const names = Array.from({ length: 30 }, (_, i) => `文档${i}.pdf`)
    const { opts, sent, links, checks } = fixture('wecom', names)
    opts.message.group = group
    const result = await sendArtifacts(opts)
    assert.equal(result?.mediaState, 'limited')
    assert.deepEqual(sent, names.slice(0, 5))
    assert.deepEqual(links, group ? [] : [names.slice(5, 20)])
    assert.equal(checks.filter(Boolean).length, group ? 0 : 15)
    assert.equal(result?.archive?.files.length, 5)
    assert.doesNotMatch(result!.notice, /openclaude/)
    if (group) assert.doesNotMatch(result!.notice, /https/)
  }
})
