import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { pilotResponse, PILOT_ORIGIN } from '../src/pilot/assets.mjs'
import { submitSmokeCommand } from '../src/pilot/smoke.mjs'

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

test('Quick input is a chat handoff only, with real office examples and no secondary modes', async () => {
  const html = await asset('ui/bar.html')
  const sampleBlock = html.match(/<div class="samples">([\s\S]*?)<\/div>/)?.[1] || ''
  const examples = [...sampleBlock.matchAll(/<button type="button">([^<]+)<\/button>/g)].map(m => m[1])
  assert.equal(examples.length, 4)
  for (const debugWord of ['显示编号', '清除标注', '圈出搜索框', '向下滚动']) {
    assert.equal(examples.includes(debugWord), false, `debug sample must be removed: ${debugWord}`)
  }
  assert.ok(examples.some((t) => /PDF|导出|文档/.test(t)))
  assert.ok(examples.some((t) => /整理|文件夹|表单|汇总/.test(t)))
  assert.ok(examples.some(text => text.startsWith('打开')))
  assert.ok(examples.some(text => text.startsWith('教我')))
  assert.doesNotMatch(html, /data-mode|id="(?:models|modes|workflows|record|save|continuous)"|Skydive|Pilot/)
  assert.match(html, /回车发送到对话/)
  const preload = await asset('preload.cjs')
  assert.doesNotMatch(preload, /call\('(?:mode|model|select|forget|continuous|act|screenshot)'\)/)
  const controller = await asset('controller.mjs')
  assert.doesNotMatch(controller, /(?:planner|session|decision-client|windows|mac|workflows|observe-image)\.mjs/)
  assert.match(controller, /await onSubmit\(/)
})

test('packaged smoke submits through the existing input without redeclaring renderer globals', () => {
  const events = []
  const field = { value: '', dispatchEvent: event => events.push(event.type) }
  const send = { click: () => events.push(field.value) }
  const scope = { Event, document: { querySelector: selector => ({ '#command': field, '#send': send })[selector] } }
  runInNewContext("const command = document.querySelector('#command')", scope)
  runInNewContext(submitSmokeCommand, scope)
  assert.deepEqual(events, ['input', '打开计算器'])
  assert.equal(runInNewContext('command', scope), field)
})

// Packaged Win/macOS CI installs only electron-builder and Electron, not a browser.
// With workspace deps: PILOT_CHROMIUM=/path/to/chrome node --test apps/desktop/test/pilot-ui.test.mjs
if (process.env.PILOT_CHROMIUM) {
  test('Quick input Chromium: IME, edit, stop, voice drafts, examples, errors and real SVG overlay', async t => {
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
      for (const key of ['stop', 'send', 'voice', 'close', 'resize', 'drag', 'editing']) {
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
    await state({ phase: 'listening', transcript: '圈出搜索框', level: 0.9 })
    assert.equal(await page.locator('#phase').innerText(), '在听')
    assert.ok(await page.isVisible('#meter'))
    assert.equal(await page.locator('#message').innerText(), '圈出搜索框')
    assert.equal(await page.locator('#command').isEditable(), false)
    await page.click('#stop')
    await last('stop')
    await state({})
    await page.click('#more')
    assert.equal(await page.locator('#modes, #models, #workflows').count(), 0)
    const sample = page.locator('.samples button').first()
    const expected = await sample.innerText()
    await sample.click()
    assert.equal(await page.inputValue('#command'), expected)
    assert.equal((await calls()).some(([op]) => op === 'send'), false)
    await last('editing', true)
    assert.equal(await page.isVisible('#more'), false)
    await page.fill('#command', '输入草稿')
    await page.locator('#command').dispatchEvent('compositionstart')
    await page.keyboard.press('Enter')
    assert.equal(await page.inputValue('#command'), '输入草稿')
    await page.locator('#command').dispatchEvent('compositionend')
    await page.keyboard.press('Shift+Enter')
    await page.keyboard.insertText('下一行')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await last('send', '输入草稿\n下一行')
    assert.equal((await calls()).filter(([op]) => op === 'send').length, 1)
    assert.equal(await page.locator('#command').isEditable(), false)
    await state({ phase: 'sending' })
    await page.keyboard.press('Escape')
    await last('stop')
    const unsafe = '<img src=x onerror=1>'
    await state({ phase: 'error', message: unsafe })
    assert.equal(await page.locator('#message img').count(), 0)
    assert.equal(await page.locator('#message').innerText(), unsafe)
    assert.equal(await page.inputValue('#command'), '输入草稿\n下一行')
    assert.ok(await page.locator('#command').isEditable())
    await page.fill('#command', '')
    await last('editing', false)
    await state({ phase: 'transcribing', transcript: '预览' })
    await state({ draft: '编辑语音稿' })
    assert.equal(await page.inputValue('#command'), '编辑语音稿')
    await page.fill('#command', '更正')
    await state({ theme: 'dark' })
    assert.equal(await page.inputValue('#command'), '更正')
    await page.click('#send')
    await last('send', '更正')
    await state({ phase: 'error', message: '重试' })
    await page.fill('#command', '文'.repeat(4097))
    await page.keyboard.press('Enter')
    assert.match(await page.locator('#message').innerText(), /4096/)
    assert.equal((await calls()).filter(([op]) => op === 'send').length, 2)
    await page.fill('#command', '')
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await page.setViewportSize({ width: 320, height: 420 })
    await state({ phase: 'listening', transcript: '输入长句'.repeat(80), level: 0.5 })
    assert.equal(await page.locator('#strip').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    assert.equal(await page.locator('.summary').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await state({})
    await page.click('#more')
    assert.equal(await page.locator('#library').evaluate(el => el.scrollWidth <= el.clientWidth), true)
    await page.keyboard.press('Escape')
    assert.ok(await page.isHidden('#library'))
    await state({ message: '提示'.repeat(1000) })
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
