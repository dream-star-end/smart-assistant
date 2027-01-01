import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { resolveBrowserExecutable } from '../../../scripts/lib/resolve-browser.mjs'
import { filmJourneys } from './studio-film-journeys.mjs'
import { buildHarnessPage, serveHarnessPage } from './harness-page.mjs'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const shot = async (page, name) => {
  if (process.env.OC_STUDIO_SCREENSHOTS) {
    await page.screenshot({ path: join(process.env.OC_STUDIO_SCREENSHOTS, name+'.png') })
  }
}
const redRef = process.env.OC_STUDIO_STEP_RED_REF || ''
const ID = '11111111-2222-4333-8444-555555555555'
const PROJECT_PATH = `/api/studio/projects/${ID}`
const PROVIDERS = {
  kinds: [
    { kind: 'image', state: 'unconfigured', providers: [] },
    { kind: 'video', state: 'unconfigured', providers: [] },
    {
      kind: 'voice', state: 'ready', providers: [{
        id: 'minimax-speech', label: 'MiniMax 语音', state: 'ready',
        models: [{
          id: 'minimax-voice-design', label: 'MiniMax 音色设计',
          ops: ['voice.design', 'voice.clone'], isDefault: true,
        }],
      }],
    },
    { kind: 'music', state: 'unconfigured', providers: [] },
  ],
}

function view(stage) {
  return {
    project: {
      id: ID, title: '冬日来客', brief: '拍一条 30 秒的冬日红狐短片',
      status: stage === 'brief' ? 'planning' : stage === 'final' ? 'composing' : 'running',
      autonomy: 'max', aspect: '16:9', fps: 24, targetSec: 30,
      budgetCredits: '2000', spentCredits: '0', reservedCredits: '0', settings: {}, rev: 1,
      createdAt: '2026-10-23T00:00:00Z', updatedAt: '2026-10-23T00:00:00Z',
    },
    shots: stage === 'brief' ? [] : [{
      id: 's0', ordinal: 0, spec: { title: '晨雾', durationSec: 5 },
      status: stage === 'board' ? 'planned' : 'ready', activeTakeId: null,
    }],
    lines: stage === 'voice' || stage === 'final' ? [{
      id: 'l0', shotId: 's0', ordinal: 0, speakerAssetId: null,
      text: '清晨的森林醒来了', emotion: null, speed: null,
      status: stage === 'voice' ? 'generating' : 'ready',
      activeTakeId: stage === 'voice' ? null : 't-line',
    }] : [],
    assets: [], takes: [], events: [],
  }
}

function currentStep(page, label) {
  const stages = {镜头:'board', 配音:'voice', 需求:'brief', 成片:'final'}
  return page.locator(`[data-testid="studio-workspace"][data-stage="${stages[label]}"]`)
}

// Compile once. The two independent journeys share the loopback server and
// browser binary, but never a storage or auth context, or a timeout budget.
let browser
let server
let dir
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oc-studio-step-follow-'))
  let swapped = 0
  const plugins = redRef ? [{
    name: 'studio-step-follow-from-ref',
    setup(build) {
      build.onLoad({ filter: /[\\/]studio[\\/]ProjectShell\.tsx$/ }, ({ path }) => {
        const rel = 'packages/web-react/src/components/studio/ProjectShell.tsx'
        assert.equal(resolve(path), resolve(repoRoot, rel))
        swapped += 1
        return {
          contents: execFileSync('git', ['show', `${redRef}:${rel}`], {
            cwd: repoRoot, encoding: 'utf8',
          }),
          loader: 'tsx', resolveDir: dirname(path),
        }
      })
    },
  }] : []
  await buildHarnessPage({ harness: 'studio-step-follow-harness.tsx', assetDir: dir, plugins })
  assert.equal(swapped, redRef ? 1 : 0, 'the negative control replaces exactly the original shell')
  for (const sheet of ['studio','StudioWorkspace','StudioDirector','StudioCut','StudioCanvas','StudioFlow','StudioFlowComposer','StudioFlowLibrary','StudioFlowSources','StudioCreative']) {
    appendFileSync(join(dir, 'styles.css'), `\n${readFileSync(
      new URL(`../src/components/studio/${sheet}.css`, import.meta.url), 'utf8',
    )}`)
  }
  for (const sheet of ['components/studio/workflow/WorkflowCanvas', 'components/iui/iui', 'styles/prose']) {
    appendFileSync(join(dir, 'styles.css'), '\n' + readFileSync(new URL(`../src/${sheet}.css`, import.meta.url), 'utf8'))
  }
  server = await serveHarnessPage(dir)
  browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(), headless: true, args: ['--no-sandbox'],
  })
}, { timeout: 90000 })

after(() => browser?.close())
after(() => server?.close())
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

test('Studio film journeys: client-only review, annotation and rollback', { timeout: 90000 }, async (t) => {
  await filmJourneys(t, { browser, server, providers: PROVIDERS, view, shot })
})

test('#1260: real StudioApp preserves form drafts while progress remains live', { timeout: 180000 }, async (t) => {
  const origin = new URL(server.url).origin

  async function scenario(stage, firstPage, run, providers = PROVIDERS) {
    let aggregate = view(stage)
    if (stage === 'recovery') {
      aggregate.project.status = 'awaiting_user'
      aggregate.project.settings = { awaitingReason: 'provider_failure' }
      aggregate.project.brief = '将这首音乐拍成一部短片'
      aggregate.events = [
        {id:'e1', type:'take.queued',ts:'2026-11-11T08:04:00Z',payload:{}},
        {id:'e2', type:'project.awaiting_user',ts:'2026-11-11T08:05:00Z',
          payload:{code:'FLOW_POOL_PREFLIGHT',message:'Flow 未能核对模型、画幅或点数，本次未提交。'}},
      ]
      aggregate.shots = ['海风车站','白色纸鹤','堤坝漫步','星海回望'].map((title,ordinal)=>({
        ...aggregate.shots[0],status:'planned',id:'s'+ordinal,ordinal,
        spec:{title,framing:'中景',action:'风吹起蓝色的窗帘，镜头越过站台，远处是海。',durationSec:6},
      }))
    }
    if (stage === 'blank') {
      aggregate.project.status = 'draft'
      aggregate.project.brief = ''
      aggregate.shots = []
    }
    if (stage === 'workflow') {
      const at = '2026-12-20T00:00:00Z'
      const node = {
        id: 'aaaaaaaa-0001-4000-8000-000000000001', projectId: ID, kind: 'source_prompt', label: '世界观',
        status: 'idle', position: {x: 40, y: 40}, config: {text:'晨雾'}, createdAt: at, updatedAt: at,
        stale: false, activeTakeId: null, groupId: null, outputData: null, lastError: null, progress: 0, progressLabel: '',
      }
      const card = {type:'studio_storyboard_pro', title:'晨雾', shots:[
        {no:1, title:'日出', line:'清晨的森林醒来了', prompt:'薄雾升起，清晨的第一缕光穿过树林。', duration:5},
      ]}
      const base = {projectId:ID, references:[], status:'done', model:'director', costCredits:'0', createdAt:at, updatedAt:at}
      aggregate.shots = []
      aggregate.project.status = 'draft'
      aggregate.workflow = {
        nodes:[node], edges:[], timeline:{clips:[], audioTracks:[], subtitles:'burn', resolution:'1080p'},
        directorTurns:[
          {...base, id:'user', role:'user', text:'把当前工作流改成晨雾', steps:[]},
          {...base, id:'reply', role:'assistant', costCredits:'7', steps:[
            {id:'step', kind:'tool', tool:'update_node_params', title:'调整世界观', status:'done',
              targetNodeIds:[node.id], durationMs:50, startedAt:Date.parse(at), finishedAt:Date.parse(at)+50},
          ], text:['**已经改好**','', '```ui', JSON.stringify(card), '```'].join('\n')},
        ],
      }
      aggregate.workflowTemplates = {builtins:[], mine:[]}
    }
    const writes = []
    const unexpectedApi = []
    const errors = []
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block',
    })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(10000)
      page.on('pageerror', (e) => errors.push(e.message))
      await context.route('**/*', async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        // A fixture must never escape to a real service or perform a paid write.
        if (url.origin !== origin) return route.abort('blockedbyclient')
        if (request.method() !== 'GET') {
          writes.push(`${request.method()} ${url.pathname}`)
          return route.abort('blockedbyclient')
        }
        let body
        if (url.pathname === '/api/studio/providers') body = providers
        else if (url.pathname === PROJECT_PATH) body = aggregate
        else if (url.pathname === '/api/public/models') body = {
          models: [{ id: 'grok-build', display_name: 'grok-build', engine: 'grok', degraded: false }],
        }
        if (body) return route.fulfill({
          status: 200, contentType: 'application/json', body: JSON.stringify(body),
        })
        if (url.pathname.startsWith('/api/')) {
          unexpectedApi.push(url.pathname)
          return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":{"code":"NOT_FOUND"}}' })
        }
        return route.continue()
      })
      await page.goto(`${server.url}?page=${firstPage}`)
      if (firstPage === 'board') await page.getByTestId('studio-workspace').waitFor()
      else await currentStep(page, stage === 'voice' ? '配音' : '需求').waitFor()
      const advance = async (next) => {
        aggregate = view(next)
        await page.evaluate(() => window.studioStepFollow.push())
        await currentStep(page, next === 'board' ? '镜头' : next === 'voice' ? '配音' : '成片').waitFor()
        // Observe after painting the aggregate so ProjectShell's passive navigation effect
        // has run; a stale pre-effect URL must not make a broken build look green.
        await page.evaluate(() => new Promise((done) => {
          requestAnimationFrame(() => requestAnimationFrame(done))
        }))
      }
      await run(page, advance)
      assert.deepEqual(writes, [], 'no autosave, generation or paid API write')
      assert.deepEqual(unexpectedApi, [], 'all product API traffic is fixture-scoped')
      assert.deepEqual(errors, [], 'no Chromium pageerror')
    } finally {
      await context.close()
    }
  }

  await t.test('OCV5-1572: the normal chat timeline links already-applied work without recreating it', async () => {
    await scenario('workflow', 'board', async page => {
      const panel = page.getByTestId('studio-director-live')
      await panel.getByTestId('user-row').waitFor()
      await panel.getByTestId('process-disclosure').waitFor()
      await panel.getByText('导演已更新画布', {exact:true}).waitFor()
      assert.match(await panel.getByTestId('process-round-credits').innerText(), /7 积分/)
      await panel.getByTestId('process-toggle').click()
      await panel.getByText('调整世界观', {exact:true}).waitFor()
      // In a short window the timeline has its own scrollbar. Absolutely
      // positioned screen-reader hints must not expand the canvas scroller.
      await page.setViewportSize({width:1440,height:390})
      await panel.getByTestId('process-toggle').evaluate(el => el.scrollIntoView({block:'start'}))
      const workspace = page.getByTestId('studio-workspace')
      assert.equal(await workspace.evaluate(el => el.getBoundingClientRect().top), 0, 'tool navigation must not scroll the canvas header away')
      await page.setViewportSize({width:1440,height:1000})
      await panel.getByTestId('process-toggle').click()
      await panel.getByRole('button', {name:'定位节点'}).click()
      assert.equal(await page.locator('[data-node-id][data-selected=true]').count(), 1)
      const input = panel.getByLabel('导演指令')
      await input.fill('下一镜慢慢推近')
      await page.setViewportSize({width:390,height:844})
      await page.getByRole('button', {name:'展开导演副驾驶'}).click()
      assert.equal(await input.inputValue(), '下一镜慢慢推近')
      const card = panel.locator('[data-iui="studio_storyboard_pro"]')
      await card.waitFor()
      assert.equal(await card.getByRole('button', {name:/加入|展开|另建/}).count(), 0)
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await shot(page,'director-workflow')
      await page.goto(server.url + '?page=board')
      await page.getByRole('button', {name:'展开导演副驾驶'}).click()
      await panel.getByText(/已恢复文字草稿/).waitFor()
      assert.equal(await input.inputValue(), '下一镜慢慢推近')
      assert.equal(await panel.getByRole('button', {name:/移除节点引用/}).count(), 0)
    })
  })

  await t.test('studio director: recovery is truthful, mobile preserves draft and original music link', async () => {
    await scenario('recovery', 'board', async page => {
      await page.getByText(/Flow 未能核对模型/).first().waitFor()
      assert.equal(await page.getByText('已加入生成队列').count(), 0)
      await page.getByRole('button', {name:/使用指定原曲/}).waitFor()
      const input = page.getByLabel('导演指令')
      await input.fill('请把第二个镜头改成远景')
      await shot(page,'director-recovery')
      await page.setViewportSize({width:390,height:844})
      await page.getByRole('button',{name:'展开导演会话'}).click()
      await input.waitFor()
      assert.equal(await input.inputValue(),'请把第二个镜头改成远景')
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true)
      await shot(page,'director-mobile')
      await page.getByRole('button',{name:'收起导演会话'}).click()
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        await page.getByRole('button', {name: /^适应画布/}).click()
        await page.locator('.sc-scene-copy b').first().waitFor()
        const overlaps = await page.locator('.sc-frame:has(.sc-scene-copy)').evaluateAll(frames =>
          frames.map(frame => {
            const text = frame.querySelector('.sc-scene-copy').getBoundingClientRect()
            return [...frame.querySelectorAll('.sc-chip,.sc-time')].some(el => {
              const badge = el.getBoundingClientRect()
              return text.top < badge.bottom && text.bottom > badge.top
            }) || text.bottom > frame.getBoundingClientRect().bottom + 1
          }))
        assert.deepEqual(overlaps, [false, false, false, false], 'no badges cover the storyboard at ' + width)
        await shot(page,'storyboard-'+width)
      }
      await page.setViewportSize({width:1440,height:1000})
      await page.goto(server.url + '?page=board')
      await input.waitFor()
      assert.equal(await input.inputValue(), '请把第二个镜头改成远景')
      await page.getByText(/已恢复文字草稿/).waitFor()
    })
  })

  await t.test('Flow offline: readable in both themes, refresh preserves draft and never starts a job', async () => {
    const flow = { id: 'flow-image', label: 'Google Flow', state: 'offline', models: [] }
    const other = { id: 'gpt-image', label: 'GPT Image', state: 'ready', models: [
      { id: 'gpt-image-2', label: 'GPT Image 2', ops: ['image.generate'], isDefault: true },
    ] }
    await scenario('blank', 'board', async page => {
      await page.locator('.sc-quick').getByText('生成图片').click()
      const dialog = page.locator('.sf-drawer[open]')
      const banner = dialog.locator('.sfc-banner')
      const prompt = dialog.getByLabel('Flow 提示词')
      await banner.waitFor()
      await prompt.click() // A visible offline banner can precede the form leaving its inert state.
      await prompt.fill('雨后的一道彩虹')
      await prompt.press('Control+Enter')
      assert.equal(await prompt.inputValue(), '雨后的一道彩虹', 'offline draft before refresh')
      assert.ok(await dialog.getByRole('button', {name:'生成图片'}).isDisabled())
      for (const dark of [false, true]) {
        await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark)
        const contrast = await banner.evaluate(el => {
          const rgba = color => color.match(/[\d.]+/g).map(Number)
          const luminance = rgb => rgb.slice(0, 3).reduce((sum, value, i) => {
            const v = value / 255
            return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          }, 0)
          const surface = rgba(getComputedStyle(el.closest('dialog')).backgroundColor)
          const tint = rgba(getComputedStyle(el).backgroundColor)
          const alpha = tint[3] ?? 1
          const bg = luminance(surface.map((v, i) => v * (1 - alpha) + tint[i] * alpha))
          const fg = luminance(rgba(getComputedStyle(el.querySelector('span')).color))
          return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)
        })
        t.diagnostic(`Flow warning contrast: ${contrast.toFixed(2)}:1 (dark=${dark})`)
        assert.ok(contrast >= 4.5, `Flow warning contrast ${contrast} (dark=${dark})`)
        await shot(page, dark ? 'flow-offline-dark' : 'flow-offline-light')
      }
      assert.match(await banner.innerText(), /GPT Image/)
      flow.state = 'ready'
      flow.models = [{ id:'imagen4', label:'Imagen 4', ops:['image.generate'], isDefault:true,
        pricing: {mode:'fixed', credits:10} }]
      await dialog.getByRole('button', {name:'刷新模型与任务'}).click()
      await banner.waitFor({ state:'hidden' })
      assert.equal(await prompt.inputValue(), '雨后的一道彩虹')
      assert.ok(await dialog.getByRole('button', {name:'生成图片'}).isEnabled())
    }, { kinds:[{kind:'image', state:'ready', providers:[flow, other]}] })
  })

  await t.test('canvas shortcuts open explicit audio tools without creating jobs', async () => {
    await scenario('blank','board',async page => {
      await page.getByText('从一张空白画布开始').waitFor()
      await shot(page,'director-empty')
      await page.locator('.sc-quick').getByText('生成配音').click()
      await page.getByRole('combobox',{name:'配音服务'}).selectOption('openai')
      await page.getByRole('button',{name:'关闭画布创作'}).click()
      await page.locator('.sc-quick').getByText('原创音乐').click()
      await page.getByText(/不会自动改用 API/).waitFor()
      assert.equal(await page.getByRole('button',{name:/确认生成.*原创音乐/}).isDisabled(),true)
      await shot(page,'director-music')
    },{...PROVIDERS,creative:{pooled:true,sharedAudio:true,audioReady:true,openaiReady:true,
        subscriptionMusic:false,audioOnly:true}, directorModels:[{id:'gpt-6.3-astra',label:'GPT-6.3 Astra · xhigh'}]})
  })

  await t.test('brief: unsaved input survives planning completion', async () => {
    await scenario('blank', 'brief', async (page, advance) => {
      await page.getByRole('button', { name: '还没有写需求' }).click()
      await page.getByLabel('影片需求').fill('冬日红狐穿行雪松林的 30 秒短片')
      await advance('board')
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}/brief`)
      assert.equal(await page.getByLabel('影片需求').inputValue(), '冬日红狐穿行雪松林的 30 秒短片')
    })
  })

  await t.test('voice: native design dialog and draft survive narration completion', async () => {
    await scenario('voice', 'voice', async (page, advance) => {
      await page.getByRole('button', { name: '一句话设计', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '一句话设计音色' })
      await dialog.waitFor()
      assert.equal(await dialog.evaluate((el) => el.matches(':modal')), true,
        'this exercises real Chromium showModal, not the jsdom open fallback')
      await dialog.getByLabel('声音描述').fill('沉稳温暖的纪录片旁白')
      await advance('final')
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}/voice`)
      assert.equal(await dialog.isVisible(), true)
      assert.equal(await dialog.getByLabel('声音描述').inputValue(), '沉稳温暖的纪录片旁白')
    })
  })

  await t.test('the shot, draft and live progress stay linked in one desktop/mobile workspace', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      await page.getByRole('button', { name: '关闭检查器' }).click()
      await advance('board')
      const frame = page.getByRole('button', { name: /^镜头 01 · 晨雾/ })
      await frame.click()
      const draft = page.getByLabel('导演指令')
      await page.getByRole('button', { name: '移除镜头 01引用' }).waitFor()
      await draft.fill('镜头拉远，人物不变')
      await shot(page,'selected')
      const frameRect = await frame.boundingBox()
      assert.ok(frameRect)
      const x = frameRect.x + frameRect.width / 2
      const y = frameRect.y + frameRect.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 60, y + 15, { steps: 6 })
      await page.mouse.up()
      const undo = page.getByRole('button', { name: '撤销', exact: true })
      assert.equal(await undo.isEnabled(), true)
      await page.getByRole('button', { name: '项目设置' }).click()
      await page.getByText('积分用量').waitFor()
      await page.getByRole('button', { name: '关闭检查器', exact: true }).click()
      await undo.click()
      assert.equal(await undo.isEnabled(), false)
      assert.equal(await page.getByRole('button', { name: '重做' }).isEnabled(), true)
      assert.equal(await page.locator('.sw-modes,.sw-strip,.sc-palette,.studio-cut').count(),0)
      const canvas = page.getByTestId('studio-canvas')
      await canvas.dblclick({position:{x:130,y:95}})
      await shot(page,'add')
      await page.getByRole('button',{name:'文字便签'}).click()
      await page.getByLabel('便签内容').fill('红狐 · 美术参考')
      await page.getByRole('button',{name:'保存到画布'}).click()
      await page.getByRole('button',{name:'移除素材引用 红狐 · 美术参考'}).waitFor()
      await page.getByRole('button',{name:'适应画布'}).click()
      await frame.click()
      await page.getByRole('button',{name:'精剪时间轴'}).click()
      await page.getByText('分镜预览 · 非成片').waitFor()
      await canvas.waitFor()
      await page.getByRole('button',{name:'返回画布'}).click()
      assert.equal(await page.locator('.studio-cut').count(),0)
      await advance('voice')
      assert.equal(await frame.getAttribute('aria-pressed'), 'true')
      assert.equal(await draft.inputValue(), '镜头拉远，人物不变')
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}`)
      for (const width of [390,320]) {
        await page.setViewportSize({ width, height: 800 })
        await shot(page,'mobile-'+width)
        await page.getByRole('button', { name: '展开导演会话' }).click()
        assert.equal(await draft.inputValue(), '镜头拉远，人物不变')
        await page.getByRole('button', { name: '收起导演会话' }).click()
        await frame.waitFor()
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      }
    })
  })

  await t.test('director: explicitly apply a selected-shot instruction and repaint both views', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      // Intercept just these three requests locally. The context still rejects all other writes.
      const state = view('board')
      const shotId = '33333333-3333-4333-8333-333333333333'
      const noteId = '44444444-4444-4444-8444-444444444444'
      const text = '把这一镜改为六秒'
      state.project.autonomy = 'confirm'
      state.shots[0].id = shotId
      state.shots.push({ ...state.shots[0], id: ID, ordinal: 1, spec: { title: '日出', durationSec: 4 } })
      const calls = []
      const originPath = `${origin}${PROJECT_PATH}`
      await page.route(originPath, route => route.request().method() === 'GET'
        ? route.fulfill({ json: state }) : route.fallback())
      await page.route(`${originPath}/director-messages`, route => {
        const req = route.request()
        calls.push([req.method(), 'send', req.postDataJSON()])
        state.annotations = [{
          id: noteId, text, targetKind: 'shot', targetId: shotId, kind: 'text',
          status: 'sent', takeId: null, createdAt: state.project.createdAt,
          interpretation: { op: 'retime_shot', state: null, explanation: '延长到六秒', confidence: 0.9 },
        }]
        return route.fulfill({ json: { annotationId: noteId, eventId: 'event', taskId: 'task' } })
      })
      await page.route(`${origin}/api/studio/annotations/${noteId}/apply`, route => {
        calls.push([route.request().method(), 'apply'])
        state.annotations[0].status = 'applied'
        state.shots[0].spec.durationSec = 6
        return route.fulfill({ json: { ok: true } })
      })
      await page.getByRole('button', { name: '关闭检查器' }).click()
      await advance('board')
      await page.getByRole('button', { name: /^镜头 01 · 晨雾/ }).click()
      await page.getByLabel('导演指令').fill(text)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      const confirm = page.getByRole('button', { name: '确认执行' })
      await confirm.waitFor()
      assert.deepEqual(calls, [['POST', 'send', { text, targetShotId: shotId }]])
      const times = page.getByTestId('studio-canvas').locator('.sc-time')
      assert.deepEqual(await times.allTextContents(), ['0:05', '0:04'])
      await confirm.click()
      await page.getByText('已执行', { exact: true }).waitFor()
      assert.deepEqual(calls, [['POST', 'send', { text, targetShotId: shotId }], ['POST', 'apply']])
      assert.deepEqual(await times.allTextContents(), ['0:06', '0:04'])
      await page.getByRole('button',{name:'精剪时间轴'}).click()
      await page.getByRole('button', { name: /时间轴 #1 晨雾 · 6 秒/ }).waitFor()
      await page.getByRole('button', { name: /时间轴 #2 日出/ }).click()
      await page.getByRole('button', { name: '移除镜头 02引用' }).waitFor()
      await page.getByRole('region', { name: '导演消息' })
        .getByRole('button', { name: '定位到镜头 01', exact: true }).click()
      await page.getByRole('button', { name: '移除镜头 01引用' }).waitFor()
      // A director jump leaves an explicit camera. DOM visibility alone misses
      // a selected shot that is entirely outside the clipped canvas after resize.
      const target = page.getByRole('button', { name: /^镜头 01 · 晨雾/ })
      for (const width of [390, 320, 1440]) {
        await page.setViewportSize({ width, height: 800 })
        await page.waitForFunction(() => {
          const canvas = document.querySelector('[data-testid="studio-canvas"]')
          const hit = canvas?.querySelector('.sc-hit[aria-pressed="true"]')
          if (!canvas || !hit) return false
          const c = canvas.getBoundingClientRect()
          const r = hit.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && r.left >= c.left && r.right <= c.right
            && r.top >= c.top && r.bottom <= c.bottom
        }, null, { timeout: 3000 })
        assert.equal(await target.getAttribute('aria-pressed'), 'true')
        await shot(page, 'director-resize-' + width)
      }
    })
  })

  await t.test('Flow: a director draft becomes an isolated asset before an explicit pick', async () => {
    const providers = { kinds: [
      ...PROVIDERS.kinds.filter(k => k.kind !== 'image' && k.kind !== 'video'),
      { kind: 'image', state: 'ready', providers: [{ id: 'flow-image', state: 'ready', label: 'Google Flow',
        models: ['nano3', 'nano-pro', 'nano2', 'imagen4'].map(id => ({
          id, label: id, ops: ['image.generate', 'image.edit'], pricing: { mode: 'fixed', credits: 10 },
        })) }] },
      { kind: 'video', state: 'ready', providers: [{ id: 'flow-video', state: 'ready', label: 'Google Flow',
        models: [
          { id: 'omni-1.2-flash', label: 'Gemini Omni 1.2 Flash', ops: ['video.from_text','video.from_image'],
            pricing: { mode: 'per_second', creditsPerSec: 30, minSec: 3, maxSec: 15 } },
          { id: 'veo-lite', label: 'Veo 3.1 Lite', ops: ['video.from_text','video.from_image'],
            pricing: { mode: 'quote', maxCredits: 100 } },
        ] }] },
    ] }
    await scenario('brief', 'brief', async (page, advance) => {
      const project = view('board')
      const shotId = '55555555-3333-4333-8333-333333333333'
      project.shots[0].id = shotId
      project.shots.push({ ...project.shots[0], id: ID, ordinal: 1, spec: { title: '日出', durationSec: 4 } })
      const path = `${origin}${PROJECT_PATH}`
      const calls = []
      const assetId = '22222222-2222-4222-8222-222222222222'
      await page.route(path, r => r.request().method() === 'GET'
        ? r.fulfill({ json: project }) : r.fallback())
      await page.route(`${path}/flow`, r => {
        const body = r.request().postDataJSON()
        calls.push([r.request().method(), body])
        project.assets.push({ id: assetId, name: body.prompt, kind: 'reference',
          meta: { source: 'google_flow', flow: body, mime: 'image/png' },
          blobSha: 'generated', createdAt: project.project.createdAt })
        project.takes.push({ id: 't1', ownerId: assetId, ownerKind: 'bible', version: 1,
          status: 'succeeded', blobSha: 'generated', costCredits: '10', provider: 'flow-image',
          model: body.model, op: 'image.generate', createdAt: project.project.createdAt })
        return r.fulfill({ json: { assetId }, status: 202 })
      })
      await page.route(`${origin}/api/studio/blobs/generated/ticket`, r => r.fulfill({ json: {
        url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3MYAAAAASUVORK5CYII=',
        expiresInSeconds: 900,
      } }))
      await page.route(`${path}/flow-apply`, r => {
        calls.push([r.request().method(), r.request().postDataJSON()])
        project.takes.push({ ...project.takes[0], id: 't2', ownerKind: 'shot_frame', ownerId: shotId })
        project.shots[0].status = 'generating'
        return r.fulfill({ json: { takeId: 't2' } })
      })
      await page.getByRole('button', { name: '关闭检查器' }).click()
      await advance('board')
      await page.getByRole('button', { name: /^镜头 01 · 晨雾/ }).click()
      const prompt = '清晨，一只红狐在雾中回首'
      await page.getByLabel('导演指令').fill(prompt)
      await page.getByLabel('将草稿带到画布').click()
      await page.getByRole('button', { name: '用草稿生成画面' }).click()
      const dialog = page.getByRole('dialog', { name: '画布创作' })
      await dialog.getByRole('textbox', { name: 'Flow 提示词' }).waitFor()
      assert.equal(await dialog.getByLabel('Flow 提示词').inputValue(), prompt)
      const canvas = page.getByTestId('studio-canvas')
      await shot(page,'generation')
      await canvas.getByRole('button', { name: /^镜头 02 · 日出/ }).click()
      await dialog.getByRole('button', { name: '镜头 02', pressed: true }).waitFor()
      await canvas.getByRole('button', { name: /^镜头 01 · 晨雾/ }).click()
      await dialog.getByRole('button', { name: '镜头 01', pressed: true }).waitFor()
      assert.equal(await dialog.getByLabel('Flow 提示词').inputValue(), prompt)
      assert.equal(await page.getByLabel('导演指令').inputValue(),prompt)
      await dialog.getByText(/^生成方式 ·/).click()
      await dialog.getByText(/^模型与比例 ·/).click()
      await dialog.getByRole('button', { name: /^图生图/ }).click()
      await dialog.getByRole('button', { name: /imagen4/ }).click()
      await dialog.getByText('已选 0 / 3 张（至少 1 张）', { exact: true }).waitFor()
      assert.equal(await dialog.getByRole('button', { name: /生成图片/ }).isDisabled(), true)
      await dialog.getByRole('button', { name: /文生视频/ }).click()
      await dialog.getByRole('button', { name: /Veo 3.1 Lite/ }).click()
      assert.equal(await dialog.getByRole('slider').getAttribute('step'), '2')
      await dialog.getByRole('button', { name: /^文生图/ }).click()
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForFunction(() => document.querySelector('.sf-drawer')?.matches(':modal'))
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      assert.ok(await dialog.getByRole('button', { name: /生成图片/ }).evaluate(el => {
        const rect = el.getBoundingClientRect()
        return rect.bottom <= innerHeight && rect.top >= 0
      }), 'price and action stay on-screen in a narrow editor')
      assert.equal(calls.length, 0)
      await dialog.getByRole('button', { name: /生成图片/ }).click()
      await dialog.waitFor({state:'hidden'})
      const generated=canvas.getByRole('button',{name:'图片 · '+prompt})
      await generated.click()
      await page.getByRole('button',{name:'查看与采用'}).click()
      const pick = dialog.getByRole('button', { name: '采用到镜头' })
      await pick.click()
      const confirm = dialog.getByRole('button', { name: '确认采用并重拍' })
      await confirm.waitFor()
      assert.equal(calls.length, 1)
      assert.equal(calls[0][0], 'POST')
      const { requestId, ...body } = calls[0][1]
      assert.match(requestId, /^[0-9a-f-]{36}$/)
      assert.deepEqual(body, { mode: 't2i', model: 'nano3', sources: [], prompt, targetShotId: shotId,
        maxCredits: 10, aspect: '16:9' })
      assert.equal(project.shots[0].status, 'planned')
      await confirm.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(calls[1], ['POST', { assetId, shotId }])
      await page.getByTestId('studio-canvas').getByText('生成中').waitFor()
      await page.setViewportSize({ width: 1320, height: 900 })
      assert.equal(await page.getByLabel('导演指令').inputValue(), prompt)
      assert.equal(calls.length, 2)
    }, providers)
  })

  await t.test('creative: selected shot → director draft → local sound → explicit timeline placement', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      const project = view('board')
      const shotId = '55555555-3333-4333-8333-333333333333'
      const assetId = '22222222-2222-4222-8222-222222222222'
      const path = `${origin}${PROJECT_PATH}`
      project.shots[0].id = shotId
      const calls = []
      await page.route(path, r => r.request().method() === 'GET'
        ? r.fulfill({ json: project }) : r.fallback())
      await page.route(`${path}/creative`, r => {
        const body = r.request().postDataJSON()
        calls.push(body)
        project.assets.push({ id: assetId, name: '雨声 · 5 秒', kind: 'reference',
          meta: { source: 'director_tools', job: body.job, mime: 'audio/wav', durationMs: 5000 },
          blobSha: 'generated', createdAt: project.project.createdAt })
        project.takes.push({ id: 'rain', ownerId: assetId, ownerKind: 'bible', version: 1,
          status: 'succeeded', blobSha: 'generated', costCredits: '0', provider: 'studio-creative',
          model: '本地音效', op: 'creative.ambient', createdAt: project.project.createdAt })
        return r.fulfill({ json: { assetId }, status: 202 })
      })
      await page.route(`${origin}/api/studio/blobs/generated/ticket`, r => r.fulfill({ json: {
        url: 'data:audio/wav;base64,UklGRg==', expiresInSeconds: 900,
      } }))
      await page.route(`${path}/creative-place`, r => {
        const body = r.request().postDataJSON()
        calls.push(body)
        project.project.settings.creativeLayers = [{ ...body, kind: 'ambient' }]
        return r.fulfill({ json: { assetId } })
      })
      await page.getByRole('button', { name: '关闭检查器' }).click()
      await advance('board')
      await page.getByRole('button', { name: /^镜头 01 · 晨雾/ }).click()
      await page.getByLabel('导演指令').fill('清晨，林子里下起小雨。')
      await page.getByLabel('将草稿带到画布').click()
      await page.getByRole('button', { name: '声音、字幕与超分' }).click()
      const tools = page.locator('.sf-drawer .smx')
      assert.equal(await tools.getByLabel('朗读文本').inputValue(), '清晨，林子里下起小雨。')
      assert.equal(await tools.getByLabel('关联镜头').inputValue(), shotId)
      const mode = (name) => tools.getByRole('button', { name, exact: true }).click()
      await mode('双人对白')
      assert.ok(await tools.getByRole('button', { name: /确认生成/ }).isDisabled())
      await tools.getByLabel(/对白脚本/).fill('A: 雨声？\nB: 是的。')
      assert.ok(await tools.getByRole('button', { name: /确认生成/ }).isEnabled())
      await mode('Edge 朗读')
      await mode('原创音乐')
      await tools.getByLabel('形式').selectOption('song')
      await tools.getByLabel('歌词（可选）').fill('雨落在窗前')
      await mode('转写字幕')
      assert.ok(await tools.getByRole('button', { name: /确认转写/ }).isDisabled())
      await mode('视频超分')
      assert.ok(await tools.getByRole('button', { name: /确认超分/ }).isDisabled())
      await mode('AI 音效')
      await tools.getByText(/未配置 ElevenLabs/).waitFor()
      assert.ok(await tools.getByRole('button', { name: /确认生成/ }).isDisabled())
      assert.equal(calls.length, 0)
      await mode('环境音')
      await page.setViewportSize({ width: 390, height: 844 })
      await page.waitForFunction(() => document.querySelector('.sf-drawer')?.matches(':modal'))
      assert.ok(await tools.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      await tools.getByRole('button', { name: /确认生成/ }).click()
      await tools.waitFor({state:'hidden'})
      await page.getByTestId('studio-canvas').getByRole('button',{name:'音频 · 雨声 · 5 秒'}).click()
      await page.getByRole('button',{name:'查看与采用'}).click()
      await tools.getByRole('button', { name: '添加到时间轴' }).waitFor()
      assert.equal(calls.length, 1)
      assert.equal(calls[0].confirmed, true)
      assert.deepEqual(calls[0].job, { kind: 'ambient', shotId, sound: 'rain', seconds: 5 })
      await page.setViewportSize({ width: 1440, height: 1000 })
      await tools.getByRole('button', { name: '添加到时间轴' }).click()
      await page.getByTestId('studio-canvas').getByText('已采用').waitFor()
      await page.getByRole('button',{name:'适应画布'}).click()
      await shot(page,'audio')
      await page.getByRole('button',{name:'精剪时间轴'}).click()
      await page.locator('.sw-cut-voice button[title="雨声 · 5 秒"]').waitFor()
      assert.equal(calls[1].assetId, assetId)
      assert.equal(calls[1].shotId, shotId)
    }, { ...PROVIDERS, creative: { sfx: false, engine: true, edge: true, upscale: true } })
  })

  await t.test('upload → actual media tile → director reference; no paid generation', async () => {
    await scenario('brief','brief',async (page,advance)=>{
      const state = view('board')
      const path = `${origin}${PROJECT_PATH}`
      const ref = '33333333-2222-4222-8222-222222222222'
      const bytes = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3MYAAAAASUVORK5CYII='
      const posts = []
      await page.route(path, r => r.request().method()==='GET'?r.fulfill({json:state}):r.fallback())
      await page.route(`${path}/uploads`, r=>{
        posts.push(r.request().headers()['content-type'])
        const asset = {id:ref,kind:'upload',name:'light.png',meta:{mime:'image/png'},blobSha:'uploaded'}
        state.assets.push(asset)
        return r.fulfill({json:{asset}})
      })
      await page.route(`${origin}/api/studio/blobs/uploaded/ticket`,r=>r.fulfill({json:{
        url:'data:image/png;base64,'+bytes,expiresInSeconds:900,
      }}))
      await page.route(`${path}/director-messages`,r=>{
        posts.push(r.request().postDataJSON())
        return r.fulfill({json:{annotationId:'a',eventId:'e',taskId:'t'}})
      })
      await page.getByRole('button',{name:'关闭检查器'}).click()
      await advance('board')
      await page.getByRole('button',{name:'添加素材'}).click()
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),page.getByRole('button',{name:'上传素材'}).click(),
      ])
      await chooser.setFiles({name:'light.png',mimeType:'image/png',buffer:Buffer.from(bytes,'base64')})
      const canvas=page.getByTestId('studio-canvas')
      await canvas.getByRole('button',{name:'图片 · light.png',pressed:true}).waitFor()
      await page.getByRole('button',{name:'移除素材引用 light.png'}).waitFor()
      await page.getByRole('button',{name:'交给导演'}).click()
      await page.getByLabel('导演指令').fill('用这张图片作为参考')
      assert.deepEqual(posts,['image/png'])
      await page.getByRole('button',{name:'发送',exact:true}).click()
      await page.waitForFunction(()=>document.querySelector('[aria-label="导演指令"]').value==='')
      assert.equal(posts.length,2)
      assert.equal(posts[1].targetShotId,undefined)
      assert.ok(posts[1].text.includes(ref))
      assert.ok(!posts[1].text.includes('uploaded'))
      await shot(page,'upload')
    })
  })

  await t.test('no edit: completed planning still follows to the shot board', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      await page.getByText('积分用量').waitFor()
      await advance('board')
      await page.getByRole('button',{name:'关闭检查器'}).waitFor({state:'hidden'})
      await page.getByRole('heading', { name: '镜头', exact: true }).waitFor()
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}`)
    })
  })
})
