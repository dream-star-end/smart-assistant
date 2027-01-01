// Offline UI contract: every request is intercepted; no Google session or credits.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { chromium } from 'playwright-core'
import { resolveBrowserExecutable } from '../../../../scripts/lib/resolve-browser.mjs'

const run = runInNewContext(readFileSync(new URL('../studio_browser.js', import.meta.url), 'utf8') + '\nstudioBrowser')
const url = 'https://flow.google.com/project/qa_studio_1255'
const html = String.raw`<!doctype html><meta charset="utf-8">
<flow-prompt-box><div contenteditable="true" role="textbox"></div></flow-prompt-box>
<button>设置触发器</button>
<button role="radio" aria-checked="true">图片</button>
<button aria-label="选择模型系列">Nano Banana 3</button>
<button>宽高比：16:9</button>
<button role="radio" aria-checked="true">x1</button>
<a href="#price">0 个点数</a>
<button id="submit">开始生成</button>
<flow-grid-tile-container aria-label="相同标题"><flow-image-tile>old</flow-image-tile></flow-grid-tile-container>
<script>
let clicks = 0
document.querySelector('#submit').onclick = () => {
  clicks++
  document.querySelector('[role=textbox]').innerText = ''
  document.body.insertAdjacentHTML('beforeend',
   '<flow-grid-tile-container aria-label="相同标题"><flow-image-tile>new</flow-image-tile><button aria-controls="options">更多选项</button></flow-grid-tile-container><div id="options" role="menu" hidden><div role="menuitem" aria-controls="formats">下载</div></div><div id="formats" role="menu" hidden><a role="menuitem" download="result.png" href="data:text/plain,new">原始尺寸</a></div>')
  document.querySelector('[aria-controls=options]').onclick = () => { document.querySelector('#options').hidden = false }
  document.querySelector('[aria-controls=formats]').onmouseenter = () => { document.querySelector('#formats').hidden = false }
}
</script>`
test('uses the handed-back tab once; no submission on draft, price, login or document mismatch', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: html }))
  const job = { step: 'prepare', model: 'nano3', kind: 'image', cap: 0, aspect: '16:9',
    marker: 'job01', deadline: Date.now() + 60000, inputs: [] }
  assert.equal((await run(page, job)).code, 'LOGIN')
  await page.goto(url)
  const draft = page.getByRole('textbox')
  await draft.fill('还没写完')
  assert.equal((await run(page, job)).code, 'BUSY')
  assert.equal(await draft.innerText(), '还没写完')
  await draft.fill('')
  await page.getByRole('link').evaluate(el => { el.innerText = '10 个点数' })
  assert.equal((await run(page, job)).code, 'SETUP')
  await page.reload()
  const ready = await run(page, job)
  assert.equal(ready.code, 'READY')
  const submit = { ...job, ...ready, step: 'submit', prompt: 'science: "hello" \n蓝天' }
  await page.reload()
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.equal((await run(page, job)).code, 'READY')
  assert.equal(await page.evaluate(() => clicks), 0)
  const sent = await run(page, submit)
  assert.equal(sent.code, 'SENT')
  assert.equal(sent.before, 1)
  assert.equal((await run(page, submit)).code, 'SETUP')
  const dest = t.mock.fn()
  const collect = { ...job, ...ready, step: 'collect', before: sent.before, dest: 'unused' }
  const wait = page.waitForEvent.bind(page)
  page.waitForEvent = async (...args) => {
    const download = await wait(...args)
    assert.equal(readFileSync(await download.path(), 'utf8'), 'new')
    return { failure: () => download.failure(), saveAs: dest }
  }
  assert.equal((await run(page, collect)).code, 'OK')
  assert.equal(dest.mock.callCount(), 1)
  await page.locator('flow-grid-tile-container').last().evaluate(el => el.after(el.cloneNode(true)))
  assert.equal((await run(page, collect)).code, 'UNCERTAIN')
  assert.equal(await page.evaluate(() => clicks), 1)
  assert.equal(page.context().pages().length, 1)
})

test('video: price must still match on submit; changed credit quote cannot trigger a click', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const video = html.replace('图片', '视频').replace('Nano Banana 3', 'Veo 3.1 - Lite')
    .replace('0 个点数', '10 个点数')
    .replace('<button>宽高比：16:9</button>', '<button role="radio" aria-checked="true">16:9</button><button role="radio" aria-checked="true">8 秒</button>')
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: video }))
  await page.goto(url)
  const job = { step: 'prepare', model: 'veo-lite', kind: 'video', cap: 10, aspect: '16:9',
    mode: 't2v', seconds: 8, marker: 'job02', deadline: Date.now() + 60000, inputs: [] }
  const ready = await run(page, job)
  assert.equal(ready.code, 'READY')
  assert.equal(ready.quote, 10)
  const submit = { ...job, ...ready, step: 'submit', prompt: 'science' }
  await page.getByRole('link').evaluate(el => { el.innerText = '15 个点数' })
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.equal(await page.evaluate(() => clicks), 0)
  await page.getByRole('link').evaluate(el => { el.innerText = '10 个点数' })
  assert.equal((await run(page, submit)).code, 'SENT')
  assert.equal(await page.evaluate(() => clicks), 1)
})

test('Omni duration uses the visible seconds, not the range index, and never repairs drift on submit', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const video = html.replace('图片', '视频').replace('Nano Banana 3', 'Omni 1.2 Flash')
    .replace('0 个点数', '24 个点数')
    .replace('<button>宽高比：16:9</button>', `<button role="radio" aria-checked="true">16:9</button>
      <flow-duration-slider><div>时长<span>8 秒</span><mat-slider>
        <input aria-label="时长" type="range" min="0" max="12" step="1" value="5">
      </mat-slider></div></flow-duration-slider>
      <script>
        document.querySelector('input').oninput = e => {
          const seconds = Number(e.target.value) + 3
          document.querySelector('span').innerText = seconds + ' 秒'
          document.querySelector('a').innerText = (seconds === 15 ? 60 : seconds * 3) + ' 个点数'
        }
      </script>`)
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: video }))
  await page.goto(url)
  const slider = page.getByRole('slider')
  const job = { step: 'prepare', model: 'omni-1.2-flash', kind: 'video', mode: 't2v', aspect: '16:9',
    seconds: 3, cap: 9, marker: 'omni-short', deadline: Date.now() + 60000, inputs: [] }
  const ready = await run(page, job)
  assert.equal(ready.code, 'READY')
  assert.equal(ready.quote, 9)
  assert.equal(await slider.inputValue(), '0')
  const submit = { ...job, ...ready, step: 'submit', prompt: 'paper plane' }
  await slider.fill('1')
  await page.getByRole('link').evaluate(el => { el.textContent = '9 个点数' })
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.equal(await slider.inputValue(), '1')
  await slider.fill('0')
  await page.locator('span').evaluate(el => { el.textContent = '13 秒' })
  assert.equal((await run(page, submit)).code, 'SETUP')
  assert.equal(await page.evaluate(() => clicks), 0)
  await page.locator('span').evaluate(el => { el.textContent = '3 秒' })
  assert.equal((await run(page, submit)).code, 'SENT')
  assert.equal(await page.evaluate(() => clicks), 1)
  await page.reload()
  const params = { ...job, seconds: 15, cap: 60, marker: 'omni-long' }
  const old = await run(page, { ...params, cap: 45 })
  assert.equal(old.code, 'SETUP')
  assert.equal(old.stage, 'credits')
  assert.equal(old.reason, 'QUOTE_OVER_CAP')
  const long = await run(page, params)
  assert.equal(long.code, 'READY')
  assert.equal(long.quote, 60)
  assert.equal(await slider.inputValue(), '12')
  const send = { ...params, ...long, step: 'submit', prompt: 'not sent' }
  const link = page.getByRole('link')
  await link.evaluate(el => { el.innerText = '54 credits' })
  assert.equal((await run(page, send)).reason, 'QUOTE_CHANGED')
  await link.evaluate(el => { el.innerText = '61 credits' })
  assert.equal((await run(page, send)).reason, 'QUOTE_OVER_CAP')
  await link.evaluate(el => { el.after(el.cloneNode(true)) })
  assert.equal((await run(page, send)).reason, 'QUOTE_UNREADABLE')
  assert.equal(await page.getByRole('textbox').innerText(), '')
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('upload stops at the rights declaration and does not accept it for the owner', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const upload = html + '<button>在提示框中添加素材</button><button onclick="document.querySelector(\'input\').click()">上传媒体</button><input hidden type="file" onchange="document.querySelector(\'dialog\').showModal()"><dialog>上传声明<button onclick="clicks++">同意</button></dialog>'
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: upload }))
  await page.goto(url)
  const job = { step: 'prepare', model: 'nano3', kind: 'image', mode: 'i2i', cap: 0, aspect: '16:9',
    marker: 'job03', deadline: Date.now() + 60000, inputs: [{ role: 'ref', file: import.meta.filename }] }
  assert.equal((await run(page, job)).code, 'CONSENT')
  assert.equal(await page.getByRole('dialog').isVisible(), true)
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('resume returns to the saved project, preserves live drafts and stops at account verification', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const landing = 'https://flow.google.com/'
  const login = 'https://accounts.google.com/verification'
  const home = '<button onclick="location.href=\'/project/qa_studio_1255\'">新建项目</button>'
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8', body: route.request().url() === url ? html : home,
  }))
  const resume = { step: 'resume', deadline: Date.now() + 60000 }
  await page.goto(landing)
  const first = await run(page, resume)
  assert.equal(first.code, 'PROJECT')
  assert.equal(first.project, 'qa_studio_1255')
  const next = { ...resume, saved: first.project }
  await page.goto(landing)
  await page.getByRole('button').evaluate(el => el.remove())
  assert.equal((await run(page, next)).code, 'PROJECT')
  assert.equal(page.url(), url)
  await page.getByRole('textbox').fill('已有草稿')
  assert.equal((await run(page, next)).code, 'PROJECT')
  assert.equal(await page.getByRole('textbox').innerText(), '已有草稿')
  assert.equal(await page.evaluate(() => clicks), 0)
  await page.goto(login)
  assert.equal((await run(page, next)).code, 'LOGIN')
  assert.equal(page.url(), login)
  assert.equal(page.context().pages().length, 1)
})

test('a pooled generation needs a brand new, blank project: no recent project or draft reuse', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const next = 'https://flow.google.com/project/new_workspace'
  const clean = html.replace(/<flow-grid-tile-container.*<\/flow-grid-tile-container>/, '')
  const home = '<button onclick="location.href=\'/project/new_workspace\'">新建项目</button>'
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: route.request().url() === url ? html : route.request().url() === next ? clean : home,
  }))
  const job = { step: 'resume', slot: 2, saved: 'qa_studio_1255', deadline: Date.now() + 60000 }
  await page.goto(url)
  await page.getByRole('textbox').fill('draft')
  assert.equal((await run(page, job)).code, 'BUSY')
  assert.equal(page.url(), url)
  await page.getByRole('textbox').fill('')
  assert.equal((await run(page, job)).project, 'new_workspace')
  assert.equal(page.url(), next)
  assert.equal(await page.locator('flow-grid-tile-container').count(), 0)
  assert.equal((await run(page, job)).code, 'SETUP')
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('pooled editor rechecks stale preflight once and never submits an invalid quote', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const blank = html.replace(/<flow-grid-tile-container .*?<\/flow-grid-tile-container>/, '')
  await page.route('**/*', route => route.fulfill({contentType:'text/html',body:blank}))
  await page.goto(url)
  const job = {slot:1,project:'qa_studio_1255',step:'prepare',model:'nano3',kind:'image',
    cap:0,aspect:'16:9',marker:'retry',deadline:Date.now()+30000,inputs:[]}
  await page.evaluate(() => {
    const el = document.querySelector('a')
    el.innerText = '10 个点数'
    setTimeout(() => { el.innerText = '0 个点数' }, 950)
  })
  assert.equal((await run(page, job)).code, 'READY')
  await page.getByRole('link').evaluate(el => { el.innerText = '10 个点数' })
  assert.equal((await run(page, job)).code, 'SETUP')
  assert.equal(await page.evaluate(() => clicks), 0)
})

test('matches logical paragraphs after fill, but rejects missing blank lines and changed text', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const clean = html.replace(/<flow-grid-tile-container .*?<\/flow-grid-tile-container>/, '')
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: clean }))
  const job = { slot: 1, project: 'qa_studio_1255', step: 'prepare', model: 'nano3',
    kind: 'image', cap: 0, aspect: '16:9', marker: 'lines', deadline: Date.now()+60000, inputs: [] }
  for (const [prompt, lines, expected] of [
    ['月球\n星空', ['月球', '星空'], 'SENT'],
    ['月球\n\n星空', ['月球', '', '星空'], 'SENT'],
    ['月球\n\n星空', ['月球', '星空'], 'SETUP'],
    ['月球\n星空', ['月球', '地球'], 'SETUP'],
  ]) {
    await page.goto(url)
    const ready = await run(page, job)
    assert.equal(ready.code, 'READY')
    await page.getByRole('textbox').evaluate((el, parts) => {
      el.oninput = () => el.replaceChildren(...parts.map(value => {
        const p = document.createElement('p')
        if (value) p.textContent = value
        else p.append(document.createElement('br'))
        return p
      }))
    }, lines)
    const result = await run(page, { ...job, ...ready, step: 'submit', prompt })
    assert.equal(result.code, expected)
    assert.equal(await page.evaluate(() => clicks), Number(expected === 'SENT'))
  }
})

// Flow now starts in an empty Agent chat. Exercise the actual DOM transitions,
// including the direct command chip instead of legacy image/video radios.
const agentHome = 'https://flow.google.com/'
const agentChat = url+'/chat/new'
const resumePool = () => ({ step: 'resume', slot: 1, deadline: Date.now()+60000 })
const chatPage = `<flow-chat-empty-state style="display:block">New chat</flow-chat-empty-state>
  <flow-creative-agent-prompt-box><div contenteditable="true" role="textbox"></div></flow-creative-agent-prompt-box>
  <flow-agent-centric-nav-rail><a href="/project/qa_studio_1255">home_storage 所有媒体</a></flow-agent-centric-nav-rail>`
function mediaPage(command) {
  const icon = {image:'image 图片',video:'videocam 视频',animate:'motion_blur 生成动画'}[command]
  const family = command==='image' ? 'Nano Banana 3' : 'Omni 1.2 Flash'
  return `<flow-prompt-box><flow-creative-agent-prompt-box>
    <div contenteditable=true role=textbox></div>
    <button aria-label="Agent settings, Standard">Standard</button>
    <button id="make">开始生成</button>
  </flow-creative-agent-prompt-box></flow-prompt-box>
  <script>
   let clicks=0, choice=''
   const box=document.querySelector('flow-creative-agent-prompt-box'), ed=box.querySelector('div')
   document.getElementById('make').onclick=()=>clicks++
   ed.oninput=()=>{
     if(ed.innerText.trim()!=='/') return
     const item=document.createElement('button')
     item.setAttribute('role','option')
     item.innerHTML='<span>/${command}</span><br>Direct command'
     document.body.append(item)
     item.onclick=()=>{
       ed.innerText=''; choice='${command}'; item.remove()
       box.querySelector('[aria-label^="Agent settings"]').remove()
       box.insertAdjacentHTML('beforeend','<flow-direct-command-chip>${icon} close</flow-direct-command-chip><button>设置触发器</button>')
     }
   }
  </script>
  <button aria-label="选择模型系列">${family}</button><button role="radio" aria-checked="true">x1</button>
  ${command==='image'?'<button>宽高比：16:9</button>':'<button role=radio aria-checked=true>16:9</button><button role=radio aria-checked=true>6 秒</button>'}
  <a href="#price">${command==='image'?0:18} 个点数</a>`
}
test('new pooled chat goes to its own blank media view and binds direct command across submit',async t=>{
  const browser=await chromium.launch({executablePath:resolveBrowserExecutable()})
  t.after(()=>browser.close())
  for(const command of ['image','animate','video']){
    const page=await browser.newPage()
    await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:{
      [agentHome]:'<button onclick="location.href=\'/project/qa_studio_1255/chat/new\'">创建项目</button>',
      [agentChat]:chatPage, [url]:mediaPage(command),
    }[r.request().url()]||''}))
    await page.goto(agentHome)
    const res=await run(page,resumePool())
    assert.equal(res.code,'PROJECT',command)
    assert.equal(page.url(),url)
    const img=command==='image'
    const job={...resumePool(),step:'prepare',model:img?'nano3':'omni-1.2-flash',kind:img?'image':'video',
      mode:img?'t2i':command==='animate'?'i2v':'t2v',seconds:6,project:res.project,
      inputs:[],marker:'agent'+command,aspect:'16:9',cap:img?0:18}
    const ready=await run(page,job)
    assert.equal(ready.code,'READY',command)
    assert.equal(ready.quote,job.cap)
    assert.equal(await page.evaluate(()=>choice),command)
    const send={...job,...ready,step:'submit',prompt:'moon\nlight'}
    const chip=page.locator('flow-direct-command-chip')
    const label=await chip.innerText()
    await chip.evaluate(el=>{el.innerText='unknown command'})
    assert.equal((await run(page,send)).code,'SETUP')
    assert.equal(await page.evaluate(()=>clicks),0)
    await chip.evaluate((el,s)=>{el.innerText=s},label)
    assert.equal((await run(page,send)).code,'SENT')
    assert.equal(await page.evaluate(()=>clicks),1)
    await page.close()
  }
})

test('new chat refuses an unrelated media link, nonempty composer, dialog or unexpected Flow route',async t=>{
  const browser=await chromium.launch({executablePath:resolveBrowserExecutable()})
  t.after(()=>browser.close())
  const page=await browser.newPage()
  let body=chatPage
  await page.route('**/*',r=>r.fulfill({contentType:'text/html; charset=utf-8',
    body:r.request().url()===agentHome?'<button onclick="location.href=\'/project/qa_studio_1255/chat/new\'">新建项目</button>':body}))
  for(const variant of [chatPage.replace('/project/qa_studio_1255','/project/unrelated'),chatPage.replace('></div>','>draft</div>'),
    chatPage+'<div role="dialog">Copyright</div>', chatPage.replace('</flow-creative','<img alt=ref></flow-creative')]){
    body=variant
    await page.goto(agentHome)
    assert.ok(['BUSY','SETUP'].includes((await run(page,resumePool())).code),'reject unsafe editor without claiming logout')
    assert.equal(page.url(),agentChat)
  }
  await page.goto(url+'/chat/unknown')
  const structural = await run(page,resumePool())
  assert.equal(structural.code,'SETUP')
  assert.equal(structural.reason,undefined)
})

test('resume waits for delayed nav-rail All media hydration and classifies real deadline timeouts as RESUME_TIMEOUT', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const delayedChat = `<!doctype html><meta charset="utf-8">
    <flow-chat-empty-state style="display:block">New chat</flow-chat-empty-state>
    <flow-creative-agent-prompt-box><div contenteditable="true" role="textbox"></div></flow-creative-agent-prompt-box>
    <flow-agent-centric-nav-rail id="rail"></flow-agent-centric-nav-rail>
    <script>
      setTimeout(() => {
        document.getElementById('rail').innerHTML = '<a href="/project/qa_studio_1255">home_storage All media</a>'
      }, 250)
    </script>`
  let homeBody = '<button onclick="location.href=\'/project/qa_studio_1255/chat/new\'">New project</button>'
  await page.route('**/*', r => r.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: {
      [agentHome]: homeBody,
      [agentChat]: delayedChat,
      [url]: mediaPage('video'),
    }[r.request().url()] || '',
  }))
  await page.goto(agentHome)
  const ok = await run(page, resumePool())
  assert.equal(ok.code, 'PROJECT')
  assert.equal(ok.project, 'qa_studio_1255')
  assert.equal(page.url(), url)

  // Stalled navigation on New project click past deadline reports RESUME_TIMEOUT, not generic SETUP.
  homeBody = '<button id="stalled">New project</button>'
  await page.goto(agentHome)
  const timedOut = await run(page, { step: 'resume', slot: 2, deadline: Date.now() + 350 })
  assert.deepEqual({ ...timedOut }, { code: 'SETUP', stage: 'resume', reason: 'RESUME_TIMEOUT' })
})

test('split CLI upload attaches exact uploaded file from Flow asset picker and allows source grid tile during preflight retry', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const fname = 'source-abcd1234-0.jpg'
  const pickerHtml = `<!doctype html><meta charset="utf-8">
  <flow-prompt-box><flow-creative-agent-prompt-box>
    <div contenteditable="true" role="textbox"></div>
    <button aria-label="Agent settings, Standard">Standard</button>
    <button id="make">开始生成</button>
  </flow-creative-agent-prompt-box></flow-prompt-box>
  <button aria-label="选择模型系列">Omni 1.2 Flash</button>
  <button role="radio" aria-checked="true">16:9</button>
  <button role="radio" aria-checked="true">5 秒</button>
  <button role="radio" aria-checked="true">x1</button>
  <a href="#price">15 个点数</a>
  <div id="grid"></div>
  <div id="overlay"></div>
  <script>
   let clicks = 0, wrongPicked = 0
   const box = document.querySelector('flow-creative-agent-prompt-box'), ed = box.querySelector('[role=textbox]')
   document.getElementById('make').onclick = () => clicks++
   ed.oninput = () => {
     if (ed.innerText.trim() !== '/') return
     const item = document.createElement('button')
     item.setAttribute('role', 'option')
     item.innerHTML = '<span>/animate</span><br>Animate'
     document.body.append(item)
     item.onclick = () => {
       ed.innerText = ''; item.remove()
       box.querySelector('[aria-label^="Agent settings"]').remove()
       box.insertAdjacentHTML('beforeend',
         '<button id="start">开始</button><flow-direct-command-chip>motion_blur 生成动画 close</flow-direct-command-chip><button>设置触发器</button>')
       document.getElementById('start').onclick = () => {
         document.getElementById('overlay').innerHTML =
           '<button id="up">上传媒体</button><input id="fi" hidden type="file">' +
           '<div role="listbox"><div role="option" aria-selected="false" id="other">other.jpg</div></div>' +
           '<button id="add" disabled>添加到提示</button>'
         document.getElementById('other').onclick = () => { wrongPicked++ }
         document.getElementById('up').onclick = () => document.getElementById('fi').click()
         document.getElementById('fi').onchange = e => {
           const name = e.target.files[0].name
           document.getElementById('grid').insertAdjacentHTML('beforeend', '<flow-grid-tile-container><flow-image-tile></flow-image-tile></flow-grid-tile-container>')
           const list = document.querySelector('[role=listbox]')
           const opt = document.createElement('div')
           opt.setAttribute('role', 'option')
           opt.setAttribute('aria-selected', 'false')
           opt.innerHTML = '<div role="progressbar"></div><span>正在上传</span><br><span>' + name + '</span>'
           list.prepend(opt)
           setTimeout(() => {
             opt.innerHTML = '<span>image</span><br><span>' + name + '</span>'
             opt.onclick = () => {
               opt.setAttribute('aria-selected', 'true')
               document.getElementById('add').disabled = false
             }
             document.getElementById('add').onclick = () => {
               if (opt.getAttribute('aria-selected') !== 'true') return
               document.getElementById('overlay').innerHTML = ''
               setTimeout(() => {
                 box.insertAdjacentHTML('afterbegin', '<img class="chip-image" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">')
               }, 200)
             }
           }, 250)
         }
       }
     }
   }
  </script>`
  await page.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: pickerHtml }))
  await page.goto(url)
  const base = {
    slot: 1, project: 'qa_studio_1255', model: 'omni-1.2-flash', kind: 'video', mode: 'i2v',
    seconds: 5, aspect: '16:9', cap: 15, marker: 'abcd1234deadbeef', deadline: Date.now() + 60000,
    inputs: [{ role: 'initial_frame', file: '/tmp/' + fname, name: fname }],
  }
  assert.equal((await run(page, { ...base, step: 'prepare_begin' })).code, 'PREFLIGHT')
  // Simulate Playwright CLI intercepting the filechooser emitted by prepare_open_picker.
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 4500 }),
    run(page, { ...base, step: 'prepare_open_picker', index: 0 }),
  ])
  await chooser.setFiles({ name: fname, mimeType: 'image/jpeg', buffer: Buffer.from('jpg') })
  assert.equal((await run(page, { ...base, step: 'prepare_wait_upload', index: 0 })).code, 'UPLOADED')
  assert.equal(await page.evaluate(() => wrongPicked), 0)
  // Transient quote mismatch right after upload still retries cleanly despite the 1 uploaded source grid tile.
  await page.evaluate(() => {
    const el = document.querySelector('a')
    el.innerText = '99 个点数'
    setTimeout(() => { el.innerText = '15 个点数' }, 900)
  })
  const ready = await run(page, { ...base, step: 'prepare_finish' })
  assert.equal(ready.code, 'READY')
  assert.equal(ready.quote, 15)
  const sent = await run(page, { ...base, ...ready, step: 'submit', prompt: 'sunrise over lake' })
  assert.equal(sent.code, 'SENT')
  assert.equal(sent.before, 0)
  assert.equal(await page.evaluate(() => clicks), 1)
})

const servicePoolSource = readFileSync(new URL('../../src/flow/servicePool.ts', import.meta.url), 'utf8')
const workspaceCheck = runInNewContext(
  '(' + servicePoolSource.split('export const FLOW_WORKSPACE_CHECK = String.raw`')[1].split('`')[0] + ')',
)

test('session-switcher header thumbnail does not trigger BUSY or miscount attachments; real composer media still blocks', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const prevUrl = 'https://flow.google.com/project/prev_project_1500'
  const sessionHeader =
    '<div class="card-session-header"><flow-agent-session-picker>' +
    '<button class="session-header" aria-label="Switch chat, current: Coastal Train">' +
    '<flow-agent-session-thumbnail class="session-header-thumbnail"><span class="thumbnail-box">' +
    '<img class="thumbnail-image is-loaded" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">' +
    '</span></flow-agent-session-thumbnail></button></flow-agent-session-picker></div>'
  let prevBody = `<!doctype html><meta charset="utf-8"><flow-prompt-box><flow-creative-agent-prompt-box>
    ${sessionHeader}
    <div contenteditable="true" role="textbox"></div>
  </flow-creative-agent-prompt-box></flow-prompt-box>
  <flow-grid-tile-container><flow-image-tile></flow-image-tile></flow-grid-tile-container>`
  const nextBody = mediaPage('image').replace(
    '<div contenteditable=true role=textbox></div>',
    '<div contenteditable=true role=textbox></div>' + sessionHeader,
  )
  await page.route('**/*', r => {
    const u = r.request().url()
    const body =
      u === prevUrl ? prevBody
      : u === agentHome ? '<button onclick="location.href=\'/project/qa_studio_1255/chat/new\'">新建项目</button>'
      : u === agentChat ? chatPage
      : u === url ? nextBody
      : ''
    return r.fulfill({ contentType: 'text/html; charset=utf-8', body })
  })

  // 1. Previous project with only a session-header thumbnail is clean for both FLOW_WORKSPACE_CHECK and pooled resume.
  await page.goto(prevUrl)
  assert.equal(await workspaceCheck(page), true)
  const resumed = await run(page, resumePool())
  assert.equal(resumed.code, 'PROJECT')
  assert.equal(resumed.project, 'qa_studio_1255')
  assert.equal(page.url(), url)

  // 2. Fresh project that also renders the session-header thumbnail still prepares and submits with 0 real attachments.
  const job = {
    ...resumePool(), step: 'prepare', model: 'nano3', kind: 'image', mode: 't2i',
    project: resumed.project, inputs: [], marker: 'thumb1500', aspect: '16:9', cap: 0,
  }
  const ready = await run(page, job)
  assert.equal(ready.code, 'READY')
  const sent = await run(page, { ...job, ...ready, step: 'submit', prompt: 'golden cliffside train' })
  assert.equal(sent.code, 'SENT')
  assert.equal(
    await page.locator('flow-agent-session-thumbnail img').getAttribute('data-studio-input'),
    null,
  )

  // 3. Real composer image or video outside the session picker must still fail closed with BUSY and false workspace check.
  for (const media of [
    '<img class="chip-image" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    '<video></video>',
  ]) {
    prevBody = `<!doctype html><meta charset="utf-8"><flow-prompt-box><flow-creative-agent-prompt-box>
      ${sessionHeader}
      ${media}
      <div contenteditable="true" role="textbox"></div>
    </flow-creative-agent-prompt-box></flow-prompt-box>`
    await page.goto(prevUrl)
    assert.equal(await workspaceCheck(page), false)
    assert.equal((await run(page, resumePool())).code, 'BUSY')
    assert.equal(page.url(), prevUrl)
  }
})

test('English Omni Length slider and pre-filechooser Rights to use consent dialog work cleanly', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const englishOmni = `<!doctype html><meta charset="utf-8">
  <flow-prompt-box><flow-creative-agent-prompt-box>
    <div contenteditable="true" role="textbox"></div>
    <button id="start">Start</button>
    <flow-direct-command-chip>motion_blur Animate close</flow-direct-command-chip>
    <button aria-label="Settings trigger">Omni 1.2 Flash 4s x1</button>
    <button id="make">Start generation</button>
  </flow-creative-agent-prompt-box></flow-prompt-box>
  <button aria-label="Select model family">Omni 1.2 Flash</button>
  <flow-duration-slider>Length<br><span id="dur">4 Sec</span><input id="sl" type="range" min="0" max="12" step="1" value="1" aria-label="Length"></flow-duration-slider>
  <button role="radio" aria-checked="true">16:9</button>
  <button role="radio" aria-checked="true">x1</button>
  <a id="price" href="#price">12 credits</a>
  <div id="overlay"></div>
  <script>
   let agreed = 0
   const sl = document.getElementById('sl')
   sl.oninput = () => {
     const sec = Number(sl.value) + 3
     document.getElementById('dur').textContent = sec + ' Sec'
     document.getElementById('price').textContent = (sec * 3) + ' credits'
   }
   document.getElementById('start').onclick = () => {
     document.getElementById('overlay').innerHTML = '<button id="up">Upload media</button>'
     document.getElementById('up').onclick = () => {
       document.getElementById('overlay').innerHTML =
         '<div role="dialog">Rights to use this image<p>Make sure you have the necessary rights to any content or files that you upload. When using Flow, you must comply with Google’s Prohibited Use Policy.</p><button>Cancel</button><button id="agree">I agree</button></div>'
       document.getElementById('agree').onclick = () => { agreed++ }
     }
   }
  </script>`
  await page.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: englishOmni }))
  await page.goto(url)
  const base = {
    slot: 2, project: 'qa_studio_1255', model: 'omni-1.2-flash', kind: 'video', mode: 'i2v',
    seconds: 3, aspect: '16:9', cap: 9, marker: 'ocv51510len', deadline: Date.now() + 60000,
    inputs: [{ role: 'initial_frame', file: '/tmp/source-0.jpg', name: 'source-0.jpg' }],
  }
  const pre = await run(page, { ...base, step: 'prepare_begin' })
  assert.equal(pre.code, 'PREFLIGHT')
  assert.equal(await page.locator('#dur').innerText(), '3 Sec')
  assert.equal(await page.locator('#price').innerText(), '9 credits')
  const opened = await run(page, { ...base, step: 'prepare_open_picker', index: 0 })
  assert.equal(opened.code, 'CONSENT')
  assert.equal(await page.evaluate(() => agreed), 0)
})




test('nano3: change portrait/square using Flow radio menu and legacy menu; never submit or accept stale ratios', async t => {
  const browser = await chromium.launch({ executablePath: resolveBrowserExecutable() })
  t.after(() => browser.close())
  const page = await browser.newPage()
  let role = 'menuitemradio'
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    html.replace('<button>宽高比：16:9</button>', `
      <button id="ratio" aria-label="Aspect ratio, 16:9" aria-haspopup="menu">16:9</button>
      <div id="ratios" role="menu" hidden>
      <button role="${role}">21:9</button>
      <button role="${role}">9:16 Portrait</button>
      <button role="${role}">1:1</button></div>
      <script>
      const toggle = document.querySelector('#ratio'), ratiosEl = document.querySelector('#ratios')
      toggle.onclick = () => { ratiosEl.hidden = false }
      ratiosEl.onclick = e => {
        const value = e.target.innerText.split(' ')[0]
        toggle.innerText = value
        toggle.setAttribute('aria-label', 'Aspect ratio, ' + value)
        ratiosEl.hidden = true
      }
      </script>`) }))
  const job = { step: 'prepare', model: 'nano3', kind: 'image', cap: 0,
    marker: 'ratio', deadline: Date.now() + 60000, inputs: [] }
  for (role of ['menuitemradio', 'menuitem']) {
    await page.goto(url)
    for (const aspect of ['9:16', '1:1']) {
      const result = await run(page, { ...job, aspect })
      assert.equal(result.code, 'READY', JSON.stringify(result))
      assert.equal(await page.locator('#ratio').innerText(), aspect)
    }
    await page.locator('#ratio').evaluate(el => { el.innerText = '21:10' })
    const result = await run(page, { ...job, project:'qa_studio_1255', aspect:'1:1', step:'submit', prompt:'must not send', quote:0 })
    assert.equal(result.code, 'SETUP')
    assert.equal(result.stage, 'aspect')
    assert.equal(await page.evaluate(() => clicks), 0)
  }
})
