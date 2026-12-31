import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { AstraTurnRecall, type RecallCatalog } from '../engine/astraTurnRecall.js'

async function offered(query: string, row: RecallCatalog['skills'][number]) {
  const recall = new AstraTurnRecall()
  const close = await recall.bind(query, false, async () => { throw Error('no memory') })
  try {
    return recall.append('', { skills: [row], directory: '' }).includes(row.name)
  } finally { close?.() }
}

test('a learned procedure needs the right object and trigger; direct lookup stays available', async () => {
  const row = {
    name: 'issue-check',
    description: '适用对象：图书馆、借阅单；触发：续借、逾期；排除：馆际互借、测试环境',
    learned: true,
  }
  assert.equal(await offered('图书馆里怎么续借？', row), true)
  assert.equal(await offered('图书馆续借，馆际互借的单子', row), false)
  assert.equal(await offered('图书馆、借阅单该怎么保存？', row), false)
  assert.equal(await offered('续借、逾期，不是图书馆', row), false)
  assert.equal(await offered('请读 issue-check 原文', row), true)
  assert.equal(await offered('把「图书馆续借」翻译成英文', row), false)
  assert.equal(await offered('翻译“issue-check”的意思', row), false)
})

test('prose-only managed skills handle aliases without suggesting a vendor on inventory alone', async () => {
  const row = {
    name: 'vendor-price', learned: true,
    description: '核对 AcmeVPS 动态云主机商城的公开规格、库存、首购与续费报价，处理配置页金额不一致。',
  }
  assert.equal(await offered('帮我核对供应商的报价和库存', row), false)
  assert.equal(await offered('云服务器的标价和下单页收费不一样，帮我核对', row), true)
  assert.equal(await offered('这台机器续一年到底多少钱', row), false)
  assert.equal(await offered('查看 AcmeVPS 续费报价', row), true)
  assert.equal(await offered('供应商的报价、库存对不上，并非云主机', row), false)
})

test('a cold fuzzy cutoff keeps positive scope matches among late roots and folded topics only', async t => {
  const filler = Array.from({ length: 65 }, (_, i) => ({ name: `other-${i}`, description: '无关' }))
  const learned = {
    name: 'vendor-price', learned: true,
    description: '核对 AcmeVPS 动态云主机商城的公开规格、库存、首购与续费报价，处理配置页金额不一致。',
  }
  const catalog = {
    skills: [...filler, learned, { name: 'fuzzy-only', description: '云服务器的标价和下单页收费' }],
    topics: [
      { name: 'cloud-guide', description: '适用对象：云主机；触发：配置页；排除：酒店' },
      { name: 'hotel-guide', description: '适用对象：酒店；触发：报价' },
    ],
    directory: '',
  }
  for (const [query, expectMatch] of [
    ['云服务器的标价和下单页收费不一样，帮我核对', true],
    ['帮我核对供应商的报价和库存', false],
    ['校对「云服务器的标价和下单页收费不一样」', false],
    ['核对报价和配置页，并非云主机', false],
  ] as const) {
    const recall = new AstraTurnRecall()
    const release = await recall.bind(query, false, async () => null)
    let now = 0
    const clock = t.mock.method(performance, 'now', () => (now += 6))
    try {
      const output = recall.append('', catalog)
      assert.equal(output.includes('vendor-price —'), expectMatch)
      assert.equal(output.includes('cloud-guide —'), expectMatch)
      assert.doesNotMatch(output, /fuzzy-only|hotel-guide/)
    } finally {
      clock.mock.restore()
      release?.()
    }
  }
})

test('proofreading and exclusion do not inject an adjacent tool or erase the real work order', async () => {
  const post = { name: 'draft-post', description: '创建博客投稿到社区，写博客草稿' }
  assert.equal(await offered('校对「写一篇博客投稿到社区」这句话', post), false)
  assert.equal(await offered('写博客草稿，标题用“夏日游记”', post), true)
  const row = { name: 'guide', description: '核对商城报价、库存。只适用于青云站的配置单，不适用于普通供应商报价。' }
  assert.equal(await offered('核对青云站的商城报价和库存', row), true)
  assert.equal(await offered('核对文具供应商报价库存，不是青云站', row), false)
})
