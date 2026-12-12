import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { resolveBrowserExecutable } from '../../../scripts/lib/resolve-browser.mjs'
import { buildHarnessPage, serveHarnessPage } from './harness-page.mjs'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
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
  return page.locator('.st-steps a[data-step="now"]').filter({ hasText: label })
}

test('#1260: real StudioApp preserves form drafts while progress remains live', { timeout: 180000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oc-studio-step-follow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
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
  for (const sheet of ['studio','StudioWorkspace','StudioDirector','StudioCut','StudioCanvas']) {
    appendFileSync(join(dir, 'styles.css'), `\n${readFileSync(
      new URL(`../src/components/studio/${sheet}.css`, import.meta.url), 'utf8',
    )}`)
  }
  const server = await serveHarnessPage(dir)
  t.after(() => server.close())
  const browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(), headless: true, args: ['--no-sandbox'],
  })
  t.after(() => browser.close())
  const origin = new URL(server.url).origin

  async function scenario(stage, firstPage, run) {
    let aggregate = view(stage)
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
        if (url.pathname === '/api/studio/providers') body = PROVIDERS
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
      await currentStep(page, stage === 'voice' ? '配音' : '需求').waitFor()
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

  await t.test('budget: unsaved input survives planning completion', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      await page.getByLabel('调整上限').fill('4300')
      await advance('board')
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}/brief`)
      assert.equal(await page.getByLabel('调整上限').inputValue(), '4300')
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
      await page.getByRole('link', { name: /镜头/ }).click()
      await advance('board')
      const frame = page.getByRole('button', { name: /^镜头 01 · 晨雾/ })
      await frame.click()
      const draft = page.getByLabel('导演指令')
      await page.getByRole('button', { name: '移除镜头 01引用' }).waitFor()
      await draft.fill('镜头拉远，人物不变')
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
      await page.getByRole('link', { name: /需求/ }).click()
      await page.getByLabel('调整上限').waitFor()
      await page.getByRole('button', { name: '画布', exact: true }).click()
      await undo.click()
      assert.equal(await undo.isEnabled(), false)
      assert.equal(await page.getByRole('button', { name: '重做' }).isEnabled(), true)
      await page.getByRole('button', { name: '分镜', exact: true }).click()
      await page.getByRole('region', { name: '分镜脚本' }).waitFor()
      await page.getByRole('button', { name: '剪辑', exact: true }).click()
      await page.getByText('分镜预览 · 非成片').waitFor()
      await page.getByRole('button', { name: '画布', exact: true }).click()
      await advance('voice')
      assert.equal(await frame.getAttribute('aria-pressed'), 'true')
      assert.equal(await draft.inputValue(), '镜头拉远，人物不变')
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}`)
      for (const width of [390,320]) {
        await page.setViewportSize({ width, height: 800 })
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
      await page.getByRole('link', { name: /镜头/ }).click()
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
      await page.getByRole('button', { name: /时间轴 #1 晨雾 · 6 秒/ }).waitFor()
      await page.getByRole('button', { name: /时间轴 #2 日出/ }).click()
      await page.getByRole('button', { name: '移除镜头 02引用' }).waitFor()
      await page.getByRole('region', { name: '导演消息' })
        .getByRole('button', { name: '定位到镜头 01', exact: true }).click()
      await page.getByRole('button', { name: '移除镜头 01引用' }).waitFor()
    })
  })

  await t.test('no edit: completed planning still follows to the shot board', async () => {
    await scenario('brief', 'brief', async (page, advance) => {
      await page.getByLabel('调整上限').waitFor()
      await advance('board')
      await page.getByRole('heading', { name: '镜头', exact: true }).waitFor()
      assert.equal(new URL(page.url()).pathname, `/studio/p/${ID}`)
    })
  })
})
