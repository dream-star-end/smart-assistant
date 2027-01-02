// Local video editor, including the portal menus used by Flow. No upstream access.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { resolveBrowserExecutable } from '../../../../scripts/lib/resolve-browser.mjs'

const run = runInNewContext(readFileSync(new URL('../studio_browser.js', import.meta.url), 'utf8') + '\nstudioBrowser')
const project = 'test_project_1698'
const url = 'https://flow.google.com/project/' + project
function job(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flow-collect-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { project, step: 'collect', marker: 'current', before: 0, slot: 2, inputs: [],
    kind: 'video', mode: 't2v', seconds: 15, deadline: Date.now() + 90000, dest: join(dir, 'original') }
}
const editor = `<!doctype html><meta charset="utf-8">
<button id="make">Generate</button>
<flow-grid-tile-container style="display:block" aria-label="translated title">
  <flow-video-tile>media</flow-video-tile>
  <button id="more">More options</button>
</flow-grid-tile-container>
<div id="options" role="menu" hidden>
  <button id="down" role="menuitem">download<br>Download</button>
</div>
<div id="formats" role="menu" hidden>
  <button role="menuitem">270p Animated GIF</button>
  <a id="original" role="menuitem" download="original.mp4" href="data:text/plain,original">720p<br>Original size</a>
  <button role="menuitem">1080p Upscaled · 5 credits</button>
  <button role="menuitem">4K Upscaled · 75 credits</button>
</div>
<script>
 const doc = document.documentElement
 doc.dataset.studioJob = doc.dataset.studioSent = 'current'
 const el = id => document.getElementById(id)
 window.actions = []
 function openMenu(trigger, menu) {
   el(trigger).setAttribute('aria-controls', menu)
   el(trigger).setAttribute('aria-expanded', 'true')
   el(menu).hidden = false
 }
 function hideMenu(trigger, menu) {
   el(trigger).removeAttribute('aria-controls')
   el(trigger).setAttribute('aria-expanded', 'false')
   el(menu).hidden = true
 }
 document.onkeydown = e => {
   if (e.key !== 'Escape') return
   if (!el('formats').hidden) hideMenu('down','formats')
   else hideMenu('more','options')
 }
 el('more').onclick = () => setTimeout(() => openMenu('more', 'options'), 60)
 el('down').onmouseenter = () => setTimeout(() => openMenu('down', 'formats'), 75)
 document.onclick = e => {
   if (e.target.id === 'more') return
   actions.push(e.target.closest?.('[role="menuitem"]')?.id || e.target.id || 'other')
   hideMenu('down', 'formats')
   hideMenu('more', 'options')
 }
</script>`

async function fixture(t) {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: editor }))
  await page.goto(url)
  return page
}

test('waits for controls; retries only the original after an interrupted transfer', async t => {
  const page = await fixture(t)
  const j = job(t)
  const saved = []
  const wait = page.waitForEvent.bind(page)
  let attempt = 0
  page.waitForEvent = async (...args) => {
    const file = await wait(...args)
    const path = await file.path()
    return {
      failure: async () => ++attempt === 1 ? 'canceled: private' : null,
      saveAs: async () => saved.push(readFileSync(path, 'utf8')),
    }
  }
  await page.evaluate(() => { document.querySelector('#more').disabled = true })
  assert.equal((await run(page, j)).code, 'WAIT')
  await page.evaluate(() => {
    const more = document.querySelector('#more')
    more.disabled = false
    more.hidden = true
    setTimeout(() => { more.hidden = false }, 300)
  })
  const interrupted = await run(page, j)
  assert.equal(interrupted.code, 'RETRY')
  assert.equal(interrupted.stage, 'transfer')
  assert.deepEqual(saved, [])
  assert.equal((await run(page, j)).code, 'OK')
  assert.deepEqual(saved, ['original'])
  assert.deepEqual(await page.evaluate(() => actions), ['original', 'original'])
})

test('a delayed submenu can be retried; a foreign menu is not touched', async t => {
  const page = await fixture(t)
  const j = job(t)
  await page.evaluate(() => { document.querySelector('#down').onmouseenter = null })
  const res = await run(page, j)
  assert.equal(res.code, 'RETRY')
  assert.equal(res.stage, 'original')
  assert.equal(await page.getByRole('menu').count(), 0)
  await page.evaluate(() => { document.querySelector('#options').hidden = false })
  assert.equal((await run(page, j)).code, 'UNCERTAIN')
  assert.equal(await page.getByRole('menu').count(), 1)
  assert.deepEqual(await page.evaluate(() => actions), [])
})

test('never downloads a replacement tile, multiple tiles, another document, a dialog or an unsent job', async t => {
  const page = await fixture(t)
  const j = job(t)
  const wait = page.waitForEvent.bind(page)
  page.waitForEvent = async (...args) => {
    const file = await wait(...args)
    await file.path()
    return { failure: async () => null, saveAs: async () => { throw Error('private') } }
  }
  const res = await run(page, j)
  assert.equal(res.code, 'RETRY')
  assert.equal(res.stage, 'save')
  await page.evaluate(() => {
    const tile = document.querySelector('flow-grid-tile-container')
    tile.replaceWith(tile.cloneNode(true))
  })
  assert.equal((await run(page, j)).code, 'UNCERTAIN')
  for (const change of [
    () => { delete document.documentElement.dataset.studioSent },
    () => { document.documentElement.dataset.studioJob = 'other' },
    () => { document.body.insertAdjacentHTML('beforeend', '<div role=dialog>verification</div>') },
    () => { const tile = document.querySelector('flow-grid-tile-container'); tile.after(tile.cloneNode(true)) },
    () => { history.replaceState(null, '', '/project/unrelated') },
  ]) {
    await page.goto(url)
    await page.evaluate(change)
    assert.equal((await run(page, j)).code, 'UNCERTAIN')
    assert.deepEqual(await page.evaluate(() => actions), [])
  }
})

test('refuses paid or ambiguous originals, including aria-only cost and a changed route during hover', async t => {
  const page = await fixture(t)
  for (const mutation of [
    () => { document.querySelector('#original').textContent = '720p Original size · 5 credits' },
    () => { document.querySelector('#original').setAttribute('aria-label', '720p Original size 5 点数') },
    () => { document.querySelector('#original').textContent = '1080p Original size' },
    () => { const a = document.querySelector('#original'); a.after(a.cloneNode(true)) },
    () => { document.querySelector('#down').addEventListener('mouseenter', () => { history.replaceState(null, '', '/project/unrelated') }) },
  ]) {
    await page.goto(url)
    await page.evaluate(mutation)
    assert.equal((await run(page, job(t))).code, 'UNCERTAIN')
    assert.deepEqual(await page.evaluate(() => actions), [])
  }
})

test('a pending video or disabled download is not charged to the retry budget; releases only owned menus', async t => {
  const page = await fixture(t)
  const j = job(t)
  await page.locator('flow-video-tile').evaluate(el => el.setAttribute('aria-busy', 'true'))
  assert.equal((await run(page, j)).code, 'WAIT')
  await page.locator('flow-video-tile').evaluate(el => el.removeAttribute('aria-busy'))
  await page.evaluate(() => { document.querySelector('#down').disabled = true })
  assert.equal((await run(page, j)).code, 'WAIT')
  assert.equal(await page.getByRole('menu').count(), 0)
  await page.evaluate(() => {
    document.querySelector('#down').disabled = false
    document.querySelector('#original').textContent = '720p 原始大小'
  })
  assert.equal((await run(page, j)).code, 'OK')
  assert.equal(readFileSync(j.dest, 'utf8'), 'original')
  assert.deepEqual(await page.evaluate(() => actions), ['original'])
  await page.goto(url)
  await page.evaluate(() => {
    document.querySelector('#original').innerHTML = '720p<br>Original size (720p)'
  })
  const j2 = job(t)
  assert.equal((await run(page, j2)).code, 'OK')
  assert.equal(readFileSync(j2.dest, 'utf8'), 'original')
  assert.deepEqual(await page.evaluate(() => actions), ['original'])
})

test('downloads native 2K/1K image original size (including parenthetical resolution) and refuses 4K/mismatched/priced labels', async t => {
  const page = await fixture(t)
  const imageJob = () => ({ ...job(t), kind: 'image', mode: 't2i', model: 'nano3', seconds: undefined })
  const mountImageDom = (originalHtml) => page.evaluate((html) => {
    const tile = document.querySelector('flow-grid-tile-container')
    tile.querySelector('flow-video-tile')?.replaceWith(document.createElement('flow-image-tile'))
    const formats = document.querySelector('#formats')
    formats.innerHTML =
      `<a id="original" role="menuitem" download="original.png" href="data:text/plain,img2k">${html}</a>` +
      '<button role="menuitem"><span class="label">4K</span><span class="caption"> Upscaled </span></button>' +
      '<button role="menuitem"><span class="label">8K</span><span class="caption"> Upscaled </span></button>'
  }, originalHtml)

  for (const okHtml of [
    '<span class="label">2K</span><br><span class="caption"> Original size (2K) </span>',
    '2K<br>原始尺寸（2K）',
    '1K<br>Original size (1K)',
    '1K<br>Original size',
  ]) {
    await page.goto(url)
    await mountImageDom(okHtml)
    const j = imageJob()
    const res = await run(page, j)
    assert.equal(res.code, 'OK', `expected OK for ${okHtml}, got ${JSON.stringify(res)}`)
    assert.equal(readFileSync(j.dest, 'utf8'), 'img2k')
    assert.deepEqual(await page.evaluate(() => actions), ['original'])
  }

  for (const mutate of [
    () => mountImageDom('4K<br>Original size (4K)'),
    () => mountImageDom('2K<br>Original size (2K) · 10 credits'),
    () => mountImageDom('1K<br>Original size (2K)'),
    async () => {
      await mountImageDom('2K<br>Original size (2K)')
      await page.evaluate(() => {
        document.querySelector('#original').setAttribute('aria-label', '2K Original size (2K) 10 点数')
      })
    },
  ]) {
    await page.goto(url)
    await mutate()
    const res = await run(page, imageJob())
    assert.equal(res.code, 'UNCERTAIN')
    assert.equal(res.stage, 'price')
    assert.deepEqual(await page.evaluate(() => actions), [])
  }
})

test('waits for delayed aria-controls binding on root and submenu popups; still refuses unbound foreign menu', async t => {
  const page = await fixture(t)
  // Simulate Angular Material mounting cdk-overlay-pane slightly before binding aria-controls.
  await page.evaluate(() => {
    const more = document.getElementById('more')
    const down = document.getElementById('down')
    const options = document.getElementById('options')
    const formats = document.getElementById('formats')
    more.onclick = () => {
      options.hidden = false
      setTimeout(() => {
        more.setAttribute('aria-controls', 'options')
        more.setAttribute('aria-expanded', 'true')
      }, 220)
    }
    down.onmouseenter = () => {
      formats.hidden = false
      setTimeout(() => {
        down.setAttribute('aria-controls', 'formats')
        down.setAttribute('aria-expanded', 'true')
      }, 220)
    }
  })
  const j = job(t)
  const res = await run(page, j)
  assert.equal(res.code, 'OK', `expected OK after delayed aria-controls, got ${JSON.stringify(res)}`)
  assert.equal(readFileSync(j.dest, 'utf8'), 'original')
  assert.deepEqual(await page.evaluate(() => actions), ['original'])

  // A menu that appears without ever binding to `more` via aria-controls must remain UNCERTAIN and untouched.
  await page.goto(url)
  await page.evaluate(() => {
    const more = document.getElementById('more')
    const options = document.getElementById('options')
    more.onclick = () => { options.hidden = false }
  })
  const foreignRes = await run(page, job(t))
  assert.equal(foreignRes.code, 'UNCERTAIN')
  assert.equal(foreignRes.stage, 'menu')
  assert.equal(await page.getByRole('menu').count(), 1)
  assert.deepEqual(await page.evaluate(() => actions), [])
})

test('tolerates benign native original wording tweaks without allowing paid or upscaled items', async t => {
  const page = await fixture(t)
  await page.evaluate(() => {
    document.querySelector('#original').textContent = 'Original size · 720p (MP4)'
  })
  const j = job(t)
  const res = await run(page, j)
  assert.equal(res.code, 'OK', JSON.stringify(res))
  assert.equal(readFileSync(j.dest, 'utf8'), 'original')
  assert.deepEqual(await page.evaluate(() => actions), ['original'])
})

test('multi-ref i2i survives Angular masonry container remount/recycling via exact prior data-media-id bijection, and still fails closed if any prior ID is lost', async t => {
  const page = await fixture(t)
  const makeMultiRefJob = () => ({
    ...job(t),
    kind: 'image',
    mode: 'i2i',
    model: 'nano3',
    before: 3,
    seconds: undefined,
  })
  const mountGrid = (tiles, priorIds) => page.evaluate(({ tiles, priorIds }) => {
    const doc = document.documentElement
    doc.dataset.studioJob = doc.dataset.studioSent = 'current'
    doc.__ocCollect = undefined
    doc.__ocPriorMedia = { key: 'current', ids: priorIds }
    for (const old of [...document.querySelectorAll('flow-grid-tile-container')]) old.remove()
    const formats = document.querySelector('#formats')
    formats.innerHTML =
      '<a id="original" role="menuitem" download="out.png" href="data:text/plain,generated-s02">2K<br>Original size (2K)</a>'
    const makeBtn = document.getElementById('make')
    for (const t of tiles) {
      const c = document.createElement('flow-grid-tile-container')
      c.style.display = 'block'
      if (t.prior) c.dataset.studioPrior = 'current'
      c.innerHTML = `<flow-image-tile data-media-id="${t.mediaId}">img</flow-image-tile>${t.withMore ? '<button id="more">More options</button>' : '<button>More options</button>'}`
      makeBtn.after(c)
    }
    const more = document.getElementById('more')
    if (more) {
      more.onclick = () => {
        more.setAttribute('aria-controls', 'options')
        more.setAttribute('aria-expanded', 'true')
        document.getElementById('options').hidden = false
      }
    }
  }, { tiles, priorIds })

  const priorIds = [
    '929f0344-b1d7-45e5-b24f-6a8fad232e43',
    'd4b9cc05-b2df-44e3-86fc-7361af090774',
    '2738e1fb-c7a4-46f7-a755-5782988fbd22',
  ]

  // Case 1: Production S02/S14 failure mode — 2 of 3 prior containers remounted (losing dataset.studioPrior)
  // while the newly generated tile appears at index 0.
  await mountGrid([
    { mediaId: priorIds[0], prior: false },
    { mediaId: priorIds[1], prior: true },
    { mediaId: priorIds[2], prior: false },
    { mediaId: '3482a2ba-7024-4d3f-9c18-e567b649cb10', prior: false, withMore: true },
  ], priorIds)
  const j1 = makeMultiRefJob()
  const r1 = await run(page, j1)
  assert.equal(r1.code, 'OK', JSON.stringify(r1))
  assert.equal(r1.mediaId, '3482a2ba-7024-4d3f-9c18-e567b649cb10')
  assert.equal(readFileSync(j1.dest, 'utf8'), 'generated-s02')

  // Case 2: Recycled DOM container — Angular kept dataset.studioPrior on the container now holding the NEW mediaId
  // and moved a prior mediaId into a container without dataset.studioPrior.
  await page.goto(url)
  await mountGrid([
    { mediaId: priorIds[0], prior: false },
    { mediaId: priorIds[1], prior: false },
    { mediaId: priorIds[2], prior: false },
    { mediaId: '77777777-1111-4222-8333-444444444444', prior: true, withMore: true },
  ], priorIds)
  const j2 = makeMultiRefJob()
  const r2 = await run(page, j2)
  assert.equal(r2.code, 'OK', JSON.stringify(r2))
  assert.equal(r2.mediaId, '77777777-1111-4222-8333-444444444444')

  // Case 3: Fail-closed negative guard — one prior mediaId disappeared (virtualization/deletion),
  // replaced by an unknown tile -> MUST refuse with UNCERTAIN and zero clicks.
  await page.goto(url)
  await mountGrid([
    { mediaId: priorIds[0], prior: false },
    { mediaId: priorIds[1], prior: true },
    { mediaId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', prior: false },
    { mediaId: '3482a2ba-7024-4d3f-9c18-e567b649cb10', prior: false, withMore: true },
  ], priorIds)
  const r3 = await run(page, makeMultiRefJob())
  assert.equal(r3.code, 'UNCERTAIN')
  assert.equal(r3.stage, 'identity')
  assert.deepEqual(await page.evaluate(() => actions), [])
})

