// Offline browser contract: all routes are in-memory and scoped to this context.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { resolveBrowserExecutable } from '../../../../scripts/lib/resolve-browser.mjs'

const source = readFileSync(new URL('../../src/flow/retentionBrowser.ts', import.meta.url), 'utf8')
const program = source.split('const CLEAN_BROWSER = String.raw`')[1].split('`')[0]
const seal = readFileSync(new URL('../project_seal.js', import.meta.url), 'utf8')
const run = runInNewContext(`${seal}\n(async (page,job)=>{${program}})`)
const sign = runInNewContext(`${seal}\nflowProjectSeal`)
async function setup(t) {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const ctx = await browser.newContext()
  return { ctx, page: await ctx.newPage() }
}

test('committed service project: exact card, exact fingerprint; reject extra media, draft and renamed project', async (t) => {
  const { ctx, page } = await setup(t)
  const project = 'fresh_qa_1460'
  const root = 'https://flow.google.com'
  const path = `/project/${project}`
  const url = root + path
  const editor =
    '<flow-prompt-box><div contenteditable="true" role="textbox"></div></flow-prompt-box>'
  const item =
    '<flow-grid-tile-container aria-label="qa"><flow-image-tile><img data-media-id="m1"></flow-image-tile></flow-grid-tile-container>'
  let grid = editor + item
  let deleted = false
  const clicked = []
  await ctx.exposeFunction('picked', (id) => {
    clicked.push(id)
    deleted = true
  })
  function card(id) {
    return `<flow-project-card><a href="/project/${id}">${id}</a><button onclick="show(this)">Delete project</button></flow-project-card>`
  }
  await ctx.route('**/*', async (r) => {
    const u = r.request().url()
    if (u === url && deleted)
      return r.fulfill({
        contentType: 'text/html',
        body: '<script>history.replaceState(null,"","/gone")</script>Project not found',
      })
    const list = `${card('manual') + card(project)}<dialog role="dialog">Are you sure you want to delete this project? <p>All your clips, ingredients, and prompts will be permanently deleted.</p><button>Cancel</button> <button id="yes">Delete project</button></dialog><script>function show(b){document.querySelector("dialog").showModal();document.getElementById("yes").onclick=async()=>{await window.picked(b.parentNode.firstChild.textContent);b.parentNode.remove()}}</script>`
    return r.fulfill({
      contentType: 'text/html',
      body: u === url ? grid : u === `${root}/projects` ? list : 'Project not found',
    })
  })
  const fixture = await ctx.newPage()
  await fixture.goto(url)
  const target = { kind: 'project', project, count: 1, seal: await fixture.evaluate(sign, 1) }
  assert.match(target.seal, /^[a-f0-9]{64}$/)
  const sessionThumb =
    '<flow-agent-session-picker><flow-agent-session-thumbnail><span class="thumbnail-box"><img class="thumbnail-image" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></span></flow-agent-session-thumbnail></flow-agent-session-picker>'
  await fixture.setContent(editor.replace('<div', `${sessionThumb}<div`) + item)
  assert.equal(await fixture.evaluate(sign, 1), target.seal)
  await fixture.setContent(editor.replace('<div', '<img class="chip-image"><div') + item)
  assert.equal(await fixture.evaluate(sign, 1), null)
  await fixture.setContent(editor + item.replace('data-media-id="m1"', ''))
  assert.equal(await fixture.evaluate(sign, 1), null)
  await fixture.setContent(editor + item.replaceAll('flow-image-tile', 'flow-video-tile'))
  assert.notEqual(await fixture.evaluate(sign, 1), target.seal)
  assert.equal(await run(page, target), 'busy')
  await fixture.close()
  for (const other of [
    editor + item + item,
    editor + item.replace('m1', 'm2'),
    editor.replace('</div>', 'changed</div>') + item,
    `<title>changed</title>${editor}${item}`,
  ]) {
    grid = other
    assert.equal(await run(page, target), 'review')
    assert.deepEqual(clicked, [])
  }
  grid = editor + item
  assert.equal(await run(page, target), 'done')
  assert.deepEqual(clicked, [project])
  assert.equal(ctx.pages().length, 1)
})

test('requires an unchecked one-song option; recheck song library after chat disappears', async (t) => {
  const { ctx, page } = await setup(t)
  const home = 'https://www.flowmusic.app/'
  const id = '032fdd44-eb60-4abc-a23f-c8eea20bb648'
  const j = {
    kind: 'music',
    session: id,
    song: `song-${id}`,
    request: `CJ${'a'.repeat(32)}`,
    key: `${id}:user-msg-${id}`,
  }
  const route = `${home}session/${id}?side=1`
  const member = '<button aria-label="Settings menu"><span>MEMBER</span></button>'
  const link = `<a href="/song/${id}">Test song</a>`
  let checked = true
  let extra = false
  let deleted = false
  const actions = []
  await ctx.exposeFunction('confirmChat', (flag) => {
    actions.push(flag)
    deleted = true
  })
  await ctx.route('**/*', async (r) => {
    const url = r.request().url()
    if (deleted && url === route)
      return r.fulfill({
        contentType: 'text/html',
        body: `${member}<script>history.replaceState(null,"","/")</script>`,
      })
    const user = `<div data-turn-key="${j.key}" data-quote-role="user">Request ID: ${j.request}</div>`
    const chat = `<main><header><button aria-label="Test options" aria-haspopup="menu" onclick="this.setAttribute(\'aria-expanded\',\'true\');menu.hidden=false">Options</button></header>${user}${extra ? user.replace(j.key, 'other') : ''}<div id="${j.song}"><div data-clip-row>${link}</div></div><textarea aria-label="Chat message"></textarea></main><section id="menu" hidden><div role="menuitem">Rename</div><div role="menuitem" onclick="d.showModal()">Delete</div></section><dialog role="dialog" id="d">Delete chat? <p>This will permanently delete this chat and its history.</p>Also delete what you made in this chat: <button role="checkbox" aria-checked="${checked}" data-state="${checked ? 'checked' : 'unchecked'}">Delete 1 song</button> <input type=checkbox ${checked ? 'checked' : ''}> <button>Cancel</button> <button onclick="confirmChat(document.querySelector(\'input\').checked).then(()=>location.href=\'/\')">Delete</button></dialog>`
    return r.fulfill({
      contentType: 'text/html',
      body: member + (url === route ? chat : url === `${home}library/my-songs` ? link : ''),
    })
  })
  assert.equal(await run(page, j), 'review')
  checked = false
  extra = true
  assert.equal(await run(page, j), 'review')
  extra = false
  assert.deepEqual(actions, [])
  assert.equal(await run(page, j), 'done')
  assert.deepEqual(actions, [false])
})
