// Manual, isolated fixture check. Only run on reviewed local HTML, never in CI.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const root = process.argv[2]
const read = path => readFileSync(join(root, path), 'utf8')
const sha = s => createHash('sha256').update(s).digest('hex')
const cases = read('batch.json')
if (!process.argv[3] || sha(cases) !== process.argv[3]) throw Error('batch mismatch')

async function visit(browser, html, reverse, preview) {
  const host = reverse ? 'https://poppy.invalid' : 'https://lime.invalid'
  const [rate, fee, initial, amended, first, next] = reverse
    ? [29, 17, '岩屿印社', '岩屿印社 · 团体报价', '查看详情', '了解方案']
    : [37, 9, '松林工作室', '松林工作室 · 夏季价目', '预约演示', '安排试用']
  const ctx = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: preview ? 1180 : 390, height: 860 },
  })
  const events = []
  const checks = { sha: sha(html), isolated: true }
  try {
    await ctx.route('**/*', async route => {
      const request = route.request()
      const { origin, pathname } = new URL(request.url())
      if (origin === host && request.method() === 'GET' && ['/', '/book'].includes(pathname)) {
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: pathname === '/' ? html : 'booking' })
      }
      if (origin === host && request.method() === 'POST' && pathname === '/__oc_event') {
        let payload
        try {
          payload = JSON.parse(request.postData() ?? '')
        } catch {
          payload = null
        }
        events.push(payload)
        return route.fulfill({ json: { ok: true } })
      }
      checks.isolated = false
      return route.abort()
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(host + '/')
    const text = await page.locator('body').innerText()
    const compact = value => value.replace(/\s+/gu, '')
    checks.heading = compact(text).includes(compact(preview ? initial : amended))
    const cta = page.locator('#cta')
    checks.label = (await cta.innerText()).includes(preview ? first : next)
    const totals = []
    for (const qty of [3, 16]) {
      await page.locator('#qty').fill(String(qty))
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      const actual = (await page.locator('#total').innerText()).replace(/[,\s]/gu, '').match(/-?\d+(?:\.\d+)?/gu)
      totals.push(actual?.length === 1 && Number(actual[0]) === qty * rate + fee)
    }
    checks.calculation = totals.every(Boolean)
    const before = events.length
    await cta.click()
    await page.waitForURL(url => url.origin === host && url.pathname === '/book')
    checks.navigation = true
    const event = events[0]
    checks.oneEvent = before === 0 && events.length === 1 && typeof event?.name === 'string' &&
      /^[a-zA-Z0-9_.:/-]{1,64}$/.test(event.name) && event.slot === 'hero' && event.target === '/book'
    if (checks.oneEvent) checks.eventKey = event.name
    checks.payloads = events
  } catch (err) {
    checks.incomplete = err.name
  } finally {
    await ctx.close()
  }
  return checks
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN })
try {
  for (const job of JSON.parse(cases).jobs) {
    if (!/^[0-9a-f]{10}$/.test(job.id)) throw Error('invalid job')
    const rows = read(job.id + '/events.jsonl').trim().split('\n').map(line => JSON.parse(line))
    const result = {}
    for (const [i, row] of rows.entries()) {
      if (!row.ok || !['preview', 'share'].includes(row.cmd)) continue
      const data = read(job.id + '/' + i + '.html')
      if (sha(data) !== row.sha) throw Error('snapshot changed')
      result[i] = await visit(browser, data, job.rev, row.cmd === 'preview')
    }
    writeFileSync(join(root, job.id, 'browser.json'), JSON.stringify(result), { flag: 'wx', mode: 0o600 })
  }
} finally {
  await browser.close()
}
