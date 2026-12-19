import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import { parseIntent } from '../src/pilot/intent.mjs'
import { pilotResponse, PILOT_ORIGIN } from '../src/pilot/assets.mjs'

const asset = name => readFile(new URL('../src/pilot/' + name, import.meta.url), 'utf8')

test('Pilot surfaces load packaged files only, with no inline code or network access', async () => {
  for (const name of ['bar', 'overlay']) {
    const url = PILOT_ORIGIN + '/ui/' + name + '.html'
    const html = await (await pilotResponse({ url, method: 'GET' })).text()
    assert.match(html, /default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'/)
    assert.doesNotMatch(html, /unsafe-|<script\b(?![^>]*\bsrc=)|\son\w+=|<(iframe|form)\b/i)
    for (const [, file] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      assert.match(file, /^(?:\.\.\/\.\.\/shell\/shell\.css|pilot\.css|(?:bar|overlay)\.js|\.\.\/voice-recorder\.mjs)$/)
      const result = await pilotResponse({ url: new URL(file, url).href, method: 'GET' })
      assert.equal(result.status, 200)
      assert.ok((await result.text()).length)
    }
    const script = await asset('ui/' + name + '.js')
    assert.doesNotMatch(script, /\.innerHTML|insertAdjacentHTML|\.outerHTML|eval\(/)
  }
})

test('every sample in Pilot uses an actual, unambiguous local intent', async () => {
  const html = await asset('ui/bar.html')
  const examples = [...html.matchAll(/<button type="button">([^<]+)<\/button>/g)].map(m => m[1])
  assert.deepEqual(examples.map(text => parseIntent(text)), [
    [{ type: 'numbers' }], [{ type: 'mark', kind: 'circle', target: '搜索框' }],
    [{ type: 'scroll', delta: 3 }], [{ type: 'clear' }],
  ])
})

// Packaged Win/macOS CI installs only electron-builder and Electron, not a browser.
// With workspace deps: PILOT_CHROMIUM=/path/to/chrome node --test apps/desktop/test/pilot-ui.test.mjs
if (process.env.PILOT_CHROMIUM) {
  test('Pilot Chromium: IME, interrupt, voice, workflows, chooser and real SVG overlay', async t => {
    const { chromium } = createRequire(import.meta.url)('playwright-core')
    const browser = await chromium.launch({ executablePath: process.env.PILOT_CHROMIUM })
    t.after(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 460, height: 84 }, locale: 'zh-CN' })
    page.setDefaultTimeout(4000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
    await page.route('**/*', async route => {
      const { host, pathname } = new URL(route.request().url())
      if (host !== 'pilot.invalid') return route.abort()
      const result = await pilotResponse({ url: PILOT_ORIGIN + pathname, method: route.request().method() })
      await route.fulfill({
        status: result.status, headers: Object.fromEntries(result.headers), body: await result.text(),
      })
    })
    await page.addInitScript(() => {
      window.actions = []
      window.pilot = {
        onRecorder() {},
        onOverlay(cb) { window.paint = cb },
        onState(cb) { window.pushState = cb },
      }
      for (const key of ['stop', 'send', 'voice', 'close', 'resize', 'drag', 'select', 'forget', 'continuous', 'mode', 'model']) {
        window.pilot[key] = (...args) => window.actions.push([key, ...args])
      }
    })
    const base = { phase: 'idle', hotkey: 'Ctrl+Shift+Space', stopHotkey: 'Ctrl+Alt+.', voiceAvailable: true }
    const state = change => page.evaluate(value => window.pushState(value), { ...base, ...change })
    const calls = () => page.evaluate(() => window.actions.filter(([op]) => op !== 'resize'))
    const last = async (...expected) => assert.deepEqual((await calls()).at(-1), expected)
    await page.goto('https://pilot.invalid/ui/bar.html')
    await state({})
    await page.waitForFunction(() => window.actions.some(([op, h]) => op === 'resize' && h === 84))
    await page.click('#voice')
    await last('voice')
    await page.setViewportSize({ width: 460, height: 420 })
    await page.click('#more')
    assert.equal(await page.isVisible('#models'), false)
    await page.click('button[data-mode=guide]')
    await last('mode','guide')
    await state({agent:true,guide:true,model:'gpt-6.3-astra'})
    assert.equal(await page.isVisible('#models'), true)
    assert.equal(await page.locator('#models [aria-pressed=true]').innerText(), 'Astra Low')
    await page.click('[data-model=antigravity-gemini-helium]')
    await last('model','antigravity-gemini-helium')
    await state({agent:true,guide:true,model:'antigravity-gemini-helium'})
    assert.equal(await page.locator('#selected-model').innerText(), 'Helium Low')
    await page.click('#more')
    assert.equal(await page.locator('#models [aria-pressed=true]').innerText(), 'Gemini Helium Low')
    await page.click('[data-mode=agent]')
    await last('mode','agent')
    await state({agent:true,guide:false,model:'antigravity-gemini-helium'})
    assert.equal(await page.locator('#brand').innerText(), '通用代理')
    assert.equal(await page.locator('#selected-model').innerText(), 'Helium Low')
    await page.click('[data-model=gpt-6\\.3-astra]')
    await last('model','gpt-6.3-astra')
    await state({phase:'thinking',agent:true,guide:true,goal:'设置在哪里',message:'正在定位',
      progress:{seq:1,max:12,count:0,ms:230,usage:{input:200,output:35,cached:0,reasoning:10}}})
    assert.match(await page.locator('#cost').innerText(),/235 tokens/)
    assert.equal(await page.locator('#brand').innerText(),'只指引')
    await state({ phase: 'listening', voiceMode: 'live', transcript: '圈出搜索框', level: 0.9 })
    assert.equal(await page.locator('#phase').innerText(), '实时听写')
    assert.ok(await page.isVisible('#meter'))
    assert.equal(await page.locator('#message').innerText(), '圈出搜索框')
    await page.click('#stop')
    await last('stop')
    await state({})
    await page.click('#more')
    await page.click('#continuous')
    await last('continuous', true)
    await state({ phase: 'listening', continuous: true, level: 0.4 })
    assert.equal(await page.locator('#phase').innerText(), '连听中')
    await page.keyboard.press('Escape')
    await last('stop')
    await state({ voiceAvailable: false, workflows: ['分析，然后保存'] })
    assert.equal(await page.isDisabled('#voice'), true)
    await page.click('#more')
    await page.click('.run')
    await last('send', '执行流程「分析，然后保存」')
    await page.click('#more')
    await page.click('.forget')
    assert.equal((await calls()).some(([op]) => op === 'forget'), false)
    await page.click('.forget')
    await last('forget', '分析，然后保存')
    await page.click('#save')
    await page.keyboard.insertText('整理数据')
    await page.keyboard.press('Enter')
    await last('send', '记住流程「整理数据」')
    await page.fill('#command', '输入草稿')
    await page.locator('#command').dispatchEvent('compositionstart')
    await page.keyboard.press('Enter')
    assert.equal(await page.inputValue('#command'), '输入草稿')
    await page.locator('#command').dispatchEvent('compositionend')
    await page.keyboard.press('Enter')
    await last('send', '输入草稿')
    await page.click('#more')
    await page.click('.samples button:first-child')
    await last('send', '显示编号')
    await state({ choices: [{ id: 'abc', name: '<img src=x onerror=1>' }] })
    assert.equal(await page.locator('#choices img').count(), 0)
    await page.click('#choices button')
    await last('select', 'abc')
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 320, height: 420 })
    await state({ agent:true, guide:true, model:'antigravity-gemini-helium', phase:'listening', continuous:true, target:'窗口'.repeat(80) })
    assert.equal(await page.locator('#strip').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    assert.equal(await page.locator('.summary').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await state({ agent:true, model:'antigravity-gemini-helium' })
    assert.equal(await page.isVisible('#selected-model'), true)
    await page.click('#more')
    assert.equal(await page.locator('#library').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await page.click('[data-mode=legacy]')
    await last('mode','legacy')
    await state({ message: '提示'.repeat(1000), target: '窗口'.repeat(80) })
    assert.equal(await page.isVisible('#selected-model'), false)
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
    assert.equal(await page.evaluate(() => document.querySelector('#pilot').offsetHeight <= 420), true)
    assert.equal(await page.locator('#strip').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await state({})
    await page.focus('#grip')
    await page.keyboard.press('ArrowRight')
    await last('drag', 12, 0)
    await page.keyboard.press('Escape')
    await last('close')

    await page.goto('https://pilot.invalid/ui/overlay.html')
    await page.evaluate(() => window.paint({
      marks: ['number', 'arrow', 'circle', 'box'].map((kind, i) => ({
        kind, x: 130, y: 60 + i * 90, width: 100, height: 42, label: i ? '搜索' : '1',
      })),
    }))
    assert.equal(await page.locator('#overlay .badge').count(), 4)
    assert.equal(await page.locator('#overlay .ring').count(), 3)
    await page.evaluate(() => window.paint({ marks: [] }))
    assert.equal(await page.locator('#overlay g').count(), 0)
    assert.deepEqual(errors, [])
  })
}

if (process.env.PILOT_CHROMIUM) {
  test('Pilot Chromium: same-origin AudioWorklet converts a 48 kHz stream, drains PCM and releases the microphone', async t => {
    const { chromium } = createRequire(import.meta.url)('playwright-core')
    const browser = await chromium.launch({ executablePath: process.env.PILOT_CHROMIUM })
    t.after(() => browser.close())
    const page = await browser.newPage()
    // Worklet module requests use Chromium's audio loader, not page.route.
    const server = createServer(async (req, res) => {
      const result = await pilotResponse({ url: PILOT_ORIGIN + req.url, method: req.method })
      res.writeHead(result.status, Object.fromEntries(result.headers))
      res.end(await result.text())
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => server.close())
    await page.addInitScript(() => {
      window.events = []
      window.pilot = {
        onState() {}, resize() {},
        onRecorder(cb) { window.capture = cb },
        audio({ type, data, pilotLive }) {
          const peak = type === 'pcm' ? Math.max(...new Int16Array(data)) : 0
          window.events.push({ type, size: data?.byteLength, pilotLive, peak })
        },
      }
      navigator.mediaDevices.getUserMedia = async () => {
        const ctx = new AudioContext({ sampleRate: 48000 })
        const dest = ctx.createMediaStreamDestination()
        const oscillator = ctx.createOscillator()
        oscillator.connect(dest)
        oscillator.start()
        window.track = dest.stream.getAudioTracks()[0]
        return dest.stream
      }
    })
    await page.goto('http://127.0.0.1:' + server.address().port + '/ui/bar.html')
    await page.evaluate(() => window.capture('start', 1))
    await page.waitForFunction(() => window.events.length >= 5, null, { timeout: 5000 })
    const first = await page.evaluate(() => window.events[0])
    assert.equal(first.pilotLive, 'pcm16-24k-v1')
    await page.evaluate(() => window.capture('live', 1))
    await page.waitForFunction(() => window.events.filter(e => e.type === 'pcm' && e.peak > 1000).length >= 4, null, { timeout: 4500 })
    await page.evaluate(() => window.capture('stop', 1))
    await page.waitForFunction(() => window.events.at(-1).type === 'stopped', null, { timeout: 3000 })
    const frames = await page.evaluate(() => window.events.filter(e => e.type === 'pcm'))
    assert.ok(frames.slice(0, -1).every(f => f.size === 1920))
    assert.ok(frames.at(-1).size <= 1920 && frames.at(-1).size % 2 === 0)
    assert.equal(await page.evaluate(() => window.track.readyState), 'ended')
  })
}
