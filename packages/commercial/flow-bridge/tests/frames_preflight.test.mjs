// Offline Playwright contract. No daemon profile, real Google request or service credits.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { resolveBrowserExecutable } from '../../../../scripts/lib/resolve-browser.mjs'

const run = runInNewContext(readFileSync(new URL('../studio_browser.js', import.meta.url), 'utf8') + '\nstudioBrowser')
const home = 'https://flow.google.com/'
const project = 'isolated_1590'
const url = home + 'project/' + project
const html = `<!doctype html><meta charset="utf-8">
<flow-prompt-box>
  <div role="textbox" contenteditable="true"></div>
  <flow-direct-command-chip>motion_blur Animate close</flow-direct-command-chip>
  <button id="first">Start frame</button><button id="last">End frame</button>
  <button>Settings trigger</button>
  <button id="make">Generate</button>
</flow-prompt-box>
<button aria-label="Select model family">Omni 1.2 Flash</button>
<button role="radio" aria-checked="true">16:9</button>
<button role="radio" aria-checked="true">6 seconds</button>
<button role="radio" aria-checked="true">x1</button>
<a href="#quote">18 credits</a>
<div id="picker"></div>
<script>
  let clicks = 0, uploads = 0, picks = 0, firstName = ''
  document.querySelector('#make').onclick = () => clicks++
  const picker = document.getElementById('picker')
  const attach = (role, name) => {
    const img = document.createElement('img')
    img.alt = name
    img.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACw='
    document.getElementById(role).append(img)
    picker.replaceChildren()
  }
  for (const role of ['first', 'last']) {
    document.getElementById(role).onclick = () => {
      picker.innerHTML = '<button id="up">Upload media</button><input hidden type="file"><div role="listbox"></div>'
      document.querySelector('#up').onclick = () => picker.querySelector('input').click()
      if (firstName) {
        const first = document.createElement('div')
        first.setAttribute('role', 'option')
        first.textContent = firstName
        first.onclick = () => { picks++; attach(role, firstName) }
        const list = picker.querySelector('[role=listbox]')
        list.append(first)
        if (window.duplicateNames) list.append(first.cloneNode(true))
      }
      picker.querySelector('input').onchange = e => {
        uploads++
        const name = e.target.files[0].name
        if (!firstName) firstName = name
        const tile = document.createElement('flow-grid-tile-container')
        tile.setAttribute('aria-label', name)
        tile.innerHTML = '<flow-image-tile></flow-image-tile>'
        document.body.append(tile)
        attach(role, name)
      }
    }
  }
</script>`

async function fixture(t, editor = html) {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: route.request().url() === home
      ? '<button onclick="location.href=\'/project/next_project_1590\'">New project</button>' : editor,
  }))
  await page.goto(url)
  const job = {
    slot: 1, project, seconds: 6, cap: 18, aspect: '16:9', model: 'omni-1.2-flash',
    mode: 'i2v', kind: 'video', marker: 'abcd1234deadbeef', deadline: Date.now() + 60000,
    inputs: [{ role: 'initial_frame', name: 'source-abcd1234-0.png' },
      { role: 'end_frame', name: 'source-abcd1234-1.png', sameAsFirst: true }],
  }
  const step = (step, index) => run(page, { ...job, step, index })
  const upload = async index => {
    const [chooser, opened] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 5000 }),
      step('prepare_open_picker', index),
    ])
    assert.equal(opened.code, 'PICKER')
    await chooser.setFiles({ name: job.inputs[index].name, mimeType: 'image/png', buffer: Buffer.from('frame' + index) })
    assert.equal((await step('prepare_wait_upload', index)).code, 'UPLOADED')
  }
  assert.equal((await step('prepare_begin')).code, 'PREFLIGHT')
  await upload(0)
  return { page, job, step, upload }
}

async function narrowedAfterUpload(t, mismatch) {
  const editor = html.replace('<button role="radio" aria-checked="true">6 seconds</button>', `
    <flow-duration-slider>Length <span>6 Sec</span>
      <input type="range" aria-label="Length" min="0" max="12" step="1" value="3">
    </flow-duration-slider>`)
  const { page, job, step, upload } = await fixture(t, editor)
  delete job.inputs[1].sameAsFirst
  await upload(1)
  // Attaching the end frame narrows Omni's slider without changing the selected seconds.
  await page.evaluate(mismatch => {
    const slider = document.querySelector('input[type=range]')
    slider.max = mismatch === 'range' ? '6' : '7'
    if (mismatch === 'value') slider.value = '4'
    if (mismatch === 'label') document.querySelector('flow-duration-slider span').textContent = '7 Sec'
    if (mismatch === 'quote') document.querySelector('a').textContent = '21 credits'
    slider.oninput = () => { sessionStorage.edited = 'yes' }
  }, mismatch)
  return { page, job, step }
}

test('Omni 6s: narrowed range after both uploads needs no edits; submit rejects drift', async t => {
  const { page, job, step } = await narrowedAfterUpload(t)
  const ready = await step('prepare_finish')
  assert.equal(ready.code, 'READY')
  assert.equal(ready.quote, 18)
  const slider = page.getByRole('slider')
  assert.equal(await slider.inputValue(), '3')
  const submit = { ...job, ...ready, step: 'submit', prompt: 'pull back' }
  await slider.evaluate(el => { el.value = '4' })
  const rejected = await run(page, submit)
  assert.equal(rejected.code, 'SETUP')
  assert.equal(rejected.stage, 'duration')
  assert.equal(await slider.inputValue(), '4')
  assert.equal(await page.evaluate(() => clicks), 0)
  await slider.evaluate(el => { el.value = '3' })
  assert.equal((await run(page, submit)).code, 'SENT')
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.deepEqual(await page.evaluate(() => [uploads, clicks, sessionStorage.edited]), [2, 1, undefined])
})

for (const mismatch of ['label', 'value', 'range', 'quote']) {
  test('narrowed Omni slider fails closed without edits on invalid ' + mismatch, async t => {
    const { page, step } = await narrowedAfterUpload(t, mismatch)
    const rejected = await step('prepare_finish')
    assert.equal(rejected.code, 'SETUP')
    assert.equal(rejected.stage, mismatch === 'quote' ? 'credits' : 'duration')
    assert.equal(await page.evaluate(() => sessionStorage.edited), undefined)
  })
}

test('identical frames reuse only this project’s unique first upload and still require a separate end frame', async t => {
  const { page, job, step } = await fixture(t)
  assert.equal((await step('prepare_open_picker', 1)).code, 'REUSED')
  job.inputs[1].reused = true
  assert.equal((await step('prepare_wait_upload', 1)).code, 'UPLOADED')
  assert.deepEqual(await page.evaluate(() => [uploads, picks, clicks]), [1, 1, 0])
  assert.equal(await page.locator('#first img').count(), 1)
  assert.equal(await page.locator('#last img').count(), 1)
  const ready = await step('prepare_finish')
  assert.equal(ready.code, 'READY')
  const submit = { ...job, ...ready, step: 'submit', prompt: 'one loop' }
  assert.equal((await run(page, submit)).code, 'SENT')
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.equal(await page.evaluate(() => clicks), 1)
})

test('distinct frames upload twice; rejected final quote only leaves an owned, unsubmitted pooled editor', async t => {
  const { page, job, step, upload } = await fixture(t)
  delete job.inputs[1].sameAsFirst
  await upload(1)
  assert.deepEqual(await page.evaluate(() => [uploads, picks, clicks]), [2, 0, 0])
  await page.locator('a').evaluate(a => { a.textContent = '20 credits' })
  const rejected = await step('prepare_finish')
  assert.equal(rejected.code, 'SETUP')
  assert.equal(rejected.stage, 'credits')
  assert.equal(rejected.returned, true)
  assert.equal(page.url(), home)
  assert.equal(page.context().pages().length, 1)
})

test('missing end control after first upload: the next pooled job gets a new blank editor, not BUSY', async t => {
  const { page, job, step } = await fixture(t)
  await page.locator('#last').evaluate(button => button.remove())
  const failed = await step('prepare_open_picker', 1)
  assert.equal(failed.code, 'SETUP')
  assert.equal(failed.stage, 'picker')
  assert.equal(failed.returned, true)
  const next = await run(page, { step: 'resume', slot: job.slot, deadline: job.deadline })
  assert.equal(next.code, 'PROJECT')
  assert.equal(next.project, 'next_project_1590')
  assert.equal(await page.locator('flow-prompt-box img').count(), 0)
  assert.equal(await page.getByRole('textbox').innerText(), '')
  const begin = await run(page, { ...job, project: next.project, marker: 'next1590', step: 'prepare_begin' })
  assert.equal(begin.code, 'PREFLIGHT')
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('ambiguous end-frame source is never selected; picker, draft and changed media are left intact', async t => {
  const { page, step, job } = await fixture(t)
  await page.evaluate(() => { window.duplicateNames = true })
  const result = await step('prepare_open_picker', 1)
  assert.equal(result.code, 'SETUP')
  assert.equal(result.stage, 'picker')
  assert.equal(result.returned, undefined)
  assert.deepEqual(await page.evaluate(() => [uploads, picks, clicks]), [1, 0, 0])
  assert.equal(page.url(), url)
  await page.evaluate(() => document.getElementById('picker').replaceChildren())
  await page.getByRole('textbox').fill('do not discard this draft')
  assert.equal((await step('prepare_open_picker', 1)).code, 'BUSY')
  assert.equal(await page.getByRole('textbox').innerText(), 'do not discard this draft')
  await page.getByRole('textbox').fill('')
  await page.locator('#first img').evaluate(img => img.replaceWith(img.cloneNode(true)))
  const changed = await step('prepare_open_picker', 1)
  assert.equal(changed.stage, 'frame_binding')
  assert.equal(changed.returned, undefined)
  assert.equal(await page.locator('#first img').getAttribute('alt'), job.inputs[0].name)
  assert.equal(page.url(), url)
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('changed quote cannot discard a dialog or unknown grid item; submit rechecks source identity', async t => {
  const { page, job, step } = await fixture(t)
  job.inputs.length = 1
  await page.evaluate(() => {
    document.querySelector('a').textContent = '19 credits'
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog">Keep this open</div>')
  })
  assert.equal((await step('prepare_finish')).returned, undefined)
  assert.equal(await page.getByRole('dialog').innerText(), 'Keep this open')
  await page.evaluate(() => {
    document.querySelector('[role=dialog]').remove()
    document.querySelector('flow-grid-tile-container').setAttribute('aria-label', 'other.png')
  })
  const mismatch = await step('prepare_finish')
  assert.equal(mismatch.code, 'SETUP')
  assert.equal(mismatch.returned, undefined)
  assert.equal(page.url(), url)
  await page.evaluate(name => {
    document.querySelector('flow-grid-tile-container').setAttribute('aria-label', name)
    document.querySelector('a').textContent = '18 credits'
  }, job.inputs[0].name)
  const ready = await step('prepare_finish')
  assert.equal(ready.code, 'READY')
  await page.locator('#first img').evaluate(el => { el.src += '#changed' })
  const submit = await run(page, { ...job, ...ready, step: 'submit', prompt: 'moon' })
  assert.equal(submit.code, 'SETUP')
  assert.equal(submit.stage, 'frame_binding')
  assert.equal(submit.returned, undefined)
  assert.equal(await page.evaluate(() => clicks), 0)
  assert.equal(page.url(), url)
})

test('an unchanged auto-title is not a draft; focus, edits and unknown fields still prevent handoff', async t => {
  const editor = html + `
    <flow-agent-centric-nav-rail>
      <flow-editable-text class="project-title-editable"><input type="text" id="title"></flow-editable-text>
    </flow-agent-centric-nav-rail>
    <script>document.getElementById('title').value = 'Dec 26 - 08:04'</script>`
  const { page, job, step, upload } = await fixture(t, editor)
  delete job.inputs[1].sameAsFirst
  await upload(1)
  await page.locator('a').evaluate(a => { a.textContent = '21 credits' })
  const title = page.locator('#title')
  const original = await title.inputValue()
  const held = async () => {
    const result = await step('prepare_finish')
    assert.equal(result.code, 'SETUP')
    assert.equal(result.returned, undefined)
    assert.equal(page.url(), url)
    assert.deepEqual(await page.evaluate(() => [uploads, clicks]), [2, 0])
  }
  await title.fill('manual edit')
  await title.blur()
  await held()
  await title.fill(original)
  await held()
  await title.blur()
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type="text" id="draft" value="keep">'))
  await held()
  await page.locator('#draft').evaluate(el => el.remove())
  const rejected = await step('prepare_finish')
  assert.equal(rejected.stage, 'credits')
  assert.equal(rejected.returned, true)
  assert.equal(page.url(), home)
  const next = await run(page, { step: 'resume', slot: job.slot, deadline: job.deadline })
  assert.equal(next.code, 'PROJECT')
  assert.notEqual(next.project, job.project)
})
