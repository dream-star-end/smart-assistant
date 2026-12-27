// Exercise the native-only card in a real Chromium isolated world, not the
// product JavaScript realm. No desktop credentials or running server needed.
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { showPrivateApprovals } from '../src/private-approvals.mjs'

const browser = await chromium.launch({ executablePath: process.env.OC_E2E_BROWSER })
try {
  const page = await browser.newPage({ viewport: { width: 760, height: 480 } })
  page.setDefaultTimeout(6000)
  const origin = 'https://ui.invalid'
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <!doctype html><style>
    :root{--accent:#0b66c3;--accent-fg:white;--border:#ddd;--fg:#1a1a1a;--muted:#3d3d3c;--surface:white;--bg:#f8f8f7}
    main{position:fixed;inset:auto 24px 20px}textarea{box-sizing:border-box;width:100%;margin-top:10px;height:106px;padding:14px;border-radius:16px;border:1px solid #ddd}
    </style><main><div id="pending-approval-bar-slot" data-session-id="elsewhere"></div><textarea placeholder="发送消息"></textarea></main>` }))
  await page.goto(origin)
  const cdp = await page.context().newCDPSession(page)
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: 'desktop-approval-fixture',
  })
  const view = {
    async executeJavaScriptInIsolatedWorld(id, [{ code }]) {
      assert.notEqual(id, 0)
      const result = await cdp.send('Runtime.evaluate', {
        expression: code, contextId: executionContextId, awaitPromise: true, returnByValue: true,
      })
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description)
      return result.result.value
    },
  }
  const slot = page.locator('#pending-approval-bar-slot')
  const pick = id => slot.evaluate((el, session) => { el.dataset.sessionId = session }, id)
  const ticket = {
    sessionId: 'pc', opId: 'first', deadlineAt: Date.now() + 30000,
    detailText: '操作意图：修改文件：报告.md\n工作文件夹：论文项目\n风险原因：本次修改需要你确认',
  }
  const answer = showPrivateApprovals(view, origin, [ticket])
  await pick('pc')
  await slot.locator('div').waitFor({ state: 'visible' })
  assert.equal(await slot.textContent(), '')
  assert.equal(await slot.locator('div').evaluate(el => el.shadowRoot), null)
  // A document-scripted click is not consent.
  await slot.locator('div').evaluate(el => el.click())
  await pick('elsewhere')
  await slot.locator('div').waitFor({ state: 'detached' })
  await pick('pc')
  await slot.locator('div').waitFor({ state: 'visible' })
  const rect = await slot.boundingBox()
  assert.ok(rect.y + rect.height <= (await page.locator('textarea').boundingBox()).y)
  await page.mouse.click(rect.x + rect.width - 45, rect.y + rect.height - 28)
  assert.deepEqual(await answer, { opId: 'first', allow: true })
  const deny = showPrivateApprovals(view, origin, [ticket])
  await slot.locator('div').waitFor({ state: 'visible' })
  await page.mouse.click(rect.x + rect.width - 132, rect.y + rect.height - 28)
  assert.deepEqual(await deny, { opId: 'first', allow: false })
  const expire = showPrivateApprovals(view, origin, [
    { ...ticket, opId: 'background', sessionId: 'b', deadlineAt: Date.now() + 200 },
    { ...ticket, deadlineAt: Date.now() + 900 },
  ])
  await slot.locator('div').waitFor({ state: 'visible' })
  assert.equal(await expire, null)
  assert.equal(await slot.locator('div').count(), 0)
  console.log('PASS private approval: isolated card above composer, session switches, allow, deny, expiry')
} finally {
  await browser.close()
}
