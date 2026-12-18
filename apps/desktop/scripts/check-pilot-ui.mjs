/**
 * Real Chromium interaction check. Run with workspace dependencies installed:
 *   PILOT_CHROMIUM=/path/to/chrome node apps/desktop/scripts/check-pilot-ui.mjs [output-folder]
 * Production session, intent parser, recipe rules, Pilot bar and SVG marks. The
 * test substitutes a local browser document for native UIA/AX, iframe messaging
 * for Electron IPC, an in-memory recipe map for encrypted disk and no audio/LLM.
 * It does not validate Excel, system input hooks, OS permissions or voice.
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pilotResponse, PILOT_ORIGIN } from '../src/pilot/assets.mjs'
import { createPilotSession } from '../src/pilot/session.mjs'
import { recipe, validName } from '../src/pilot/workflows.mjs'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const output = process.argv[2]
const viewport = { width: 1280, height: 824 }
const origin = 'https://pilot.invalid'

// Local business fixture. It has no access to the Pilot bridge. The test driver
// discovers only visible inputs/buttons and dispatches Chromium input events.
const sheet = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>区域销售进度</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f6f7;color:#1b2932;font:14px/1.5 "Segoe UI","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif;font-variant-numeric:tabular-nums}
header,.head,.toolbar,.filters,.track,.metrics{display:flex;align-items:center}
header,.toolbar,.head{justify-content:space-between}
header{height:64px;padding:0 5%;background:#182f36;color:white;font-weight:600;font-size:16px}
header div{display:flex;align-items:center;gap:13px}
header small{font-size:13px;color:#c2d1d2;font-weight:400}
.logo{display:flex;align-items:end;height:24px;gap:3px}
.logo i{display:block;width:6px;border-radius:2px;background:#77d6b5;height:12px}
.logo i:nth-child(2){height:22px}.logo i:nth-child(3){height:16px}
main{width:90%;margin:30px auto}
h1,h2,p{margin:0} h1{font-size:28px;letter-spacing:-.03em}h2{font-size:22px}
.head p,small,.sub{color:#627581;font-size:13px} .head p{margin-top:5px}
.metrics{gap:30px} .metrics section{border-left:1px solid #d9e2e5;padding-left:28px}
.metrics strong{font-size:23px;display:block}
article{background:white;border-radius:15px;border:1px solid #dce4e5;margin-top:24px;box-shadow:0 2px 6px #18304106;overflow:hidden}
.toolbar{padding:17px 22px} .filters{gap:8px}
input,button{font:inherit;color:inherit;outline-offset:3px}
button,input{padding:8px 16px;border:1px solid #d9e2e5;background:white;border-radius:8px;cursor:pointer}
button[aria-pressed=true]{background:#deefe8;color:#146148;border-color:#aad0c1}
input{width:240px;cursor:text;background:#f9fafb}
table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:11px 22px;border-top:1px solid #e9edef}
th{font-weight:500;font-size:13px;color:#51636d;background:#f7f9fa}
td:first-child{font-weight:600} .amount{text-align:right}
td:last-child,th:last-child{text-align:right}
td button{border:none;color:#126454;padding:5px 12px;background:#f0f6f4}
.track{gap:18px} .track strong{min-width:54px;text-align:right}
.gauge{height:7px;border-radius:4px;background:#e7eeed;width:148px}
.gauge i{display:block;border-radius:4px;height:100%;background:#37947b}
tr.low{background:#fffaed} .low .gauge i{background:#e3a746} .low .track{color:#925a00}
.status{font-size:12px;color:#536a78}.low .status{color:#965607;font-weight:600}
.status:before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:currentColor;vertical-align:middle;margin-right:8px}
.sub{margin-top:13px;padding-left:2px}
dialog{width:384px;border:1px solid #dfe4e5;padding:28px 30px;border-radius:16px;box-shadow:0 7px 32px #19343124;color:#182f36;top:180px;margin:0 auto}
dialog::backdrop{background:#19293040} dialog p{font-size:16px;margin:20px 0 48px}
dialog button{background:#205f51;border-color:#205f51;color:white}
</style>
<header><div><span class="logo"><i></i><i></i><i></i></span>销售工作台</div><small>Chromium 交互测试　 /　 示例数据</small></header>
<main>
<div class="head"><div><h1>区域销售进度</h1><p>2026 年 12 月　·　单位：万元</p></div>
<div class="metrics"><section><small>销售额</small><strong id="sum"></strong></section>
<section><small>总体完成率</small><strong id="overall"></strong></section>
<section><small>低于 80%</small><strong id="below"></strong></section></div></div>
<article>
<div class="toolbar"><input id="search" type="search" aria-label="搜索框" placeholder="搜索区域">
<div class="filters"><button id="sort">完成率排序</button><button id="highlight">高亮低于 80%</button><button id="reset">重置视图</button></div></div>
<table><thead><tr><th>销售区域</th><th class="amount">销售额</th><th class="amount">目标额</th><th>完成率</th><th>进度</th><th>操作</th></tr></thead><tbody></tbody></table>
</article><div class="sub"></div>
<dialog><h2></h2><p></p><button id="back">返回列表</button></dialog>
</main>
<script>
const entries = [['华东',86],['华南',73],['华北',115],['西南',68],['华中',96],['西北',82]]
const get = s => document.querySelector(s)
const presses = []
let sorted=false, marked=false
const paint = () => {
  const rows=entries.filter(([name]) => name.includes(get('#search').value.trim()))
  if (sorted) rows.sort((a,b)=>b[1]-a[1])
  const total=rows.reduce((n,r)=>n+r[1],0)
  get('#sum').textContent=total
  get('#overall').textContent=rows.length?(total/rows.length).toFixed(1)+'%':'—'
  get('#below').textContent=rows.filter(r=>r[1]<80).length+' 个区域'
  get('#sort').setAttribute('aria-pressed',sorted)
  get('#highlight').setAttribute('aria-pressed',marked)
  get('tbody').replaceChildren(...rows.map(([name,n])=>{
    const row=document.createElement('tr')
    if (marked && n<80) row.className='low'
    row.innerHTML='<td>'+name+'</td><td class="amount">'+n+'</td><td class="amount">100</td>'+
      '<td><div class="track"><div class="gauge"><i style="width:'+Math.min(100,n)+'%"></i></div><strong>'+n+'%</strong></div></td>'+
      '<td><span class="status">'+(n>=100?'已达标':n<80?'需跟进':'推进中')+'</span></td><td><button id="detail-'+name+'">详情</button></td>'
    row.querySelector('button').onclick=()=>{
      get('dialog h2').textContent=name+' · 销售明细'
      get('dialog p').textContent='本月销售额 '+n+' 万元，完成率 '+n+'%。'
      get('dialog').showModal()
    }
    return row
  }))
  get('.sub').textContent='共 '+rows.length+' 个区域'+(sorted?'　·　完成率从高到低':'')+(marked?'　·　已高亮低于 80% 的区域':'')
}
document.addEventListener('click',e=>{if(e.target.matches('button,input')) presses.push(e.target.id)})
get('#back').onclick=()=>get('dialog').close()
get('#sort').onclick=()=>{sorted=!sorted;paint()}
get('#highlight').onclick=()=>{marked=!marked;paint()}
get('#search').oninput=paint
get('#reset').onclick=()=>{sorted=marked=false;get('#search').value='';paint()}
paint()
</script></html>`

const stage = `<!doctype html><meta charset="utf-8">
<style>body{margin:0}iframe{position:fixed;border:0;inset:0;width:100%;height:100%;background:transparent}
#overlay{pointer-events:none} #bar{inset:auto auto 32px 50%;transform:translateX(-50%);width:min(460px, 100vw);height:84px}</style>
<iframe name="target" src="https://sheet.invalid/"></iframe>
<iframe name="overlay" id="overlay"></iframe><iframe name="bar" id="bar"></iframe>`

async function exercise(browser) {
  const page = await browser.newPage({ viewport, locale: 'zh-CN', reducedMotion: 'reduce', deviceScaleFactor: 1.25 })
  page.setDefaultTimeout(6000)
  const errors = []
  const frames = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', event => { if (event.type() === 'error') errors.push(event.text()) })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.hostname === 'sheet.invalid') return route.fulfill({ contentType: 'text/html', body: sheet })
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/ui/check.html') return route.fulfill({ contentType: 'text/html', body: stage })
    const res = await pilotResponse({ url: PILOT_ORIGIN + url.pathname, method: route.request().method() })
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() })
  })
  await page.addInitScript(() => {
    if (window.name === 'bar') {
      window.pilot = {
        onState(cb) { window.render = cb },
        resize(height) { window.frameElement.style.height = height + 'px' },
      }
      for (const op of ['send', 'stop', 'select', 'forget']) {
        window.pilot[op] = value => window.dispatchPilot(op, value)
      }
    } else if (window.name === 'overlay') window.pilot = { onOverlay(cb) { window.draw = cb } }
  })
  await page.goto(origin + '/ui/check.html')
  // srcdoc gives the transparent renderers one composite Chromium screenshot.
  // The original HTML (including its CSP meta tag), CSS and JS are unmodified.
  for (const name of ['overlay', 'bar']) {
    const response = await pilotResponse({ url: PILOT_ORIGIN + '/ui/' + name + '.html', method: 'GET' })
    assert.equal(response.status, 200)
    await page.locator('#' + name).evaluate((el, html) => { el.srcdoc = html }, await response.text())
  }
  const target = page.frame({ name: 'target' })
  const bar = page.frame({ name: 'bar' })
  const overlay = page.frame({ name: 'overlay' })
  await Promise.all([
    bar.waitForFunction(() => !!window.render), overlay.waitForFunction(() => !!window.draw),
    target.waitForSelector('#sort'),
  ])

  const driver = {
    async observe({ signal }) {
      signal.throwIfAborted()
      return target.evaluate(() => {
        const root = document.querySelector('dialog[open]') || document
        const controls = Array.from(root.querySelectorAll('input,button'), element => {
          const { x, y, width, height } = element.getBoundingClientRect()
          const { id, ariaLabel, innerText, tagName } = element
          return { id, name: ariaLabel || innerText, role: tagName === 'INPUT' ? '输入框' : '按钮', x, y, width, height }
        }).filter(c => c.width && c.height)
        return { window: { id: 'sheet', title: document.title, app: 'Chromium · 示例表格' }, windows: [], controls }
      })
    },
    async act(action, { signal }) {
      signal.throwIfAborted()
      if (action.type === 'click') {
        const { x, y } = action
        assert.equal(await target.evaluate(p => document.elementFromPoint(p.x, p.y)?.id, { x, y }), action.targetId)
        await page.mouse.click(x, y)
      } else if (action.type === 'type') {
        await page.keyboard.insertText(action.text)
      } else throw Error('Unexpected desktop action: ' + action.type)
      return { ok: true }
    },
    stop() {},
    dispose() {},
  }
  const flows = new Map()
  const state = { phase: 'idle', message: '', voiceAvailable: false }
  let renders = Promise.resolve()
  let hold = false
  const session = createPilotSession({
    driver,
    wait: (ms, signal) => delay(hold ? 10000 : ms, undefined, { signal }),
    store: {
      async save(name, steps) {
        assert.ok(validName(name) && recipe(steps))
        flows.set(name, recipe(steps))
        return [...flows.keys()]
      },
      async get(name) { return flows.get(name) },
    },
    update(patch) {
      const next = { ...Object.assign(state, patch) }
      renders = renders.then(() => bar.evaluate(v => window.render(v), next))
    },
    paint(marks) {
      renders = renders.then(() => overlay.evaluate(v => window.draw({ marks: v }), marks))
    },
    launch() { throw Error('No OS launch in browser checks') },
  })

  let notify
  await page.exposeBinding('dispatchPilot', ({ frame }, op, value) => {
    assert.equal(frame, bar)
    const task = { send: () => session.run(value), stop: () => session.stop(), select: () => session.select(value) }[op]
    assert.ok(task && notify, 'unexpected bridge call: ' + op)
    const resolve = notify
    notify = undefined
    resolve({ result: task() })
  })
  async function trigger(action, { holdOpen = false } = {}) {
    const received = new Promise(resolve => { notify = resolve })
    const deadline = setTimeout(() => notify?.({ error: 'Missing Pilot bridge call' }), 6000)
    try {
      await action()
      const event = await received
      assert.ok(!event.error, event.error)
      if (holdOpen) return event
      await event.result
      await renders
      assert.notEqual(state.phase, 'error', state.message)
    } finally { clearTimeout(deadline) }
  }
  const say = (text, options) => trigger(async () => {
    await bar.fill('#command', text)
    await bar.press('#command', 'Enter')
  }, options)
  const rows = (selector = 'tbody tr') => target.locator(selector + ' td:first-child').allTextContents()
  const marks = () => overlay.locator('#overlay .badge').count()
  async function capture(name) {
    if (!output) return
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    frames.push({ name, bytes: await page.screenshot() })
  }

  try {
    await session.refresh()
    await renders
    await say('显示编号')
    assert.equal(await marks(), 10)
    await say('点击 2')
    assert.equal(await marks(), 0)
    assert.equal((await rows())[0], '华北')
    await say('点击高亮低于 80%，不对，改成重置视图')
    assert.deepEqual(await target.evaluate(() => presses), ['sort', 'reset'])

    await say('点击搜索框，然后输入「华」')
    assert.equal(await target.inputValue('#search'), '华')
    assert.deepEqual(await rows(), ['华东', '华南', '华北', '华中'])
    await say('点击详情')
    assert.equal(await marks(), 4)
    assert.equal(await bar.locator('#choices button').count(), 4)
    assert.equal(await target.locator('dialog').isVisible(), false)
    await capture('01-selection')
    await trigger(() => bar.locator('#choices button').nth(1).click())
    assert.equal(await target.locator('dialog').isVisible(), true)
    assert.equal(await target.locator('dialog h2').innerText(), '华南 · 销售明细')
    await say('圈出返回列表')
    assert.equal(await overlay.locator('ellipse.ring').count(), 1)
    await capture('02-guide')
    await say('点击返回列表')
    assert.equal(await target.locator('dialog').isVisible(), false)

    // Stretch only the gap between native steps so the stop click is deterministic.
    hold = true
    const interrupted = await say('点击重置视图，然后点击完成率排序', { holdOpen: true })
    await target.waitForFunction(() => presses.at(-1) === 'reset')
    await trigger(() => bar.click('#stop'))
    await interrupted.result
    hold = false
    assert.equal(state.phase, 'paused')
    assert.equal((await rows())[0], '华东')
    await say('继续')
    assert.equal((await rows())[0], '华北')

    const run = '点击重置视图，然后点击完成率排序，然后点击高亮低于 80%，然后用箭头指向完成率排序'
    await say(run)
    assert.deepEqual(await rows('tbody tr.low'), ['华南', '西南'])
    await bar.click('#more')
    await bar.click('#save')
    await page.keyboard.insertText('区域销售复盘')
    await trigger(() => bar.press('#command', 'Enter'))
    assert.equal(flows.get('区域销售复盘')?.length, 4)
    await target.click('#reset')
    assert.deepEqual(await rows('tbody tr.low'), [])
    await bar.click('#more')
    await trigger(() => bar.click('.run'))
    assert.deepEqual(await rows(), ['华北', '华中', '华东', '西北', '华南', '西南'])
    assert.deepEqual(await rows('tbody tr.low'), ['华南', '西南'])
    assert.equal(await overlay.locator('path.ring').count(), 1)
    assert.equal(await target.locator('#sum').textContent(), '520')
    assert.equal(await target.locator('#overall').textContent(), '86.7%')
    await page.mouse.move(2, 2)
    await capture('03-workflow')
    await say('清除标注')
    assert.equal(await marks(), 0)
    // Tiny controls at the corners and both edges of a 320-DIP display.
    await page.setViewportSize({ width: 320, height: 480 })
    await target.evaluate(() => {
      document.body.replaceChildren()
      for (const x of [0, 76, 152, 228, 304]) {
        for (const y of [0, 464]) {
          const button = document.createElement('button')
          button.textContent = '+'
          button.id = 'small-' + x + '-' + y
          Object.assign(button.style, {
            position: 'fixed', left: x + 'px', top: y + 'px', width: '16px', height: '16px', padding: 0,
          })
          document.body.append(button)
        }
      }
    })
    await say('显示编号')
    const bounds = el => {
      const { left, top, right, bottom } = el.getBoundingClientRect()
      return { left, top, right, bottom }
    }
    const seen = await target.locator('button').evaluateAll(els => els.map(el => el.getBoundingClientRect().toJSON()))
    const badges = overlay.locator('.badge')
    assert.equal(await badges.count(), 10)
    for (const badge of await badges.all()) {
      const box = await badge.evaluate(bounds)
      assert.ok(box.left >= 0 && box.right <= 320 && box.top >= 0 && box.bottom <= 480)
      for (const r of seen) {
        assert.ok(box.left >= r.right || box.right <= r.left || box.top >= r.bottom || box.bottom <= r.top)
      }
      seen.push(box)
    }
    assert.deepEqual(errors, [])
    if (output) {
      await mkdir(output, { recursive: true })
      for (const { name, bytes } of frames) {
        const path = join(output, 'OCV5-1370-Pilot-' + name + '.png')
        await writeFile(path, bytes)
        console.log(path)
      }
    }
    console.log('Pilot Chromium passed: numbering, correction, input, disambiguation, dialog, marks, stop/resume and replay.')
  } finally {
    session.dispose()
    await renders
  }
}

const browser = await chromium.launch({ executablePath: process.env.PILOT_CHROMIUM })
try { await exercise(browser) } finally { await browser.close() }
