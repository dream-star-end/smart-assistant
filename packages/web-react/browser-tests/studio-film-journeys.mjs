// Real StudioApp routing, gestures and dirty-latch behavior. Only HTTP data
// is synthetic. Forbid external traffic and all writes, including generation.
import assert from 'node:assert/strict'

const nextID = '88888888-2222-4333-8444-555555555555'
const cutId = 'cccccccc-2222-4333-8444-555555555555'
const projectList = '/api/studio/projects'

function pendingFilm(view) {
  const film = view('board')
  film.project.status = 'awaiting_user'
  film.project.settings = { awaitingReason: 'approve_plan', estimateCredits: '456' }
  film.project.autonomy = 'confirm'
  const titles = ['晨雾', '松枝', '晚霞']
  film.shots = titles.map((title, i) => ({
    ...film.shots[0],
    id: `shot-${i}`,
    ordinal: i,
    spec: { title, durationSec: 5 },
  }))
  const common = {
    projectId: film.project.id,
    status: 'idle',
    stale: false,
    activeTakeId: null,
    outputData: null,
    lastError: null,
    progress: 0,
    progressLabel: '',
    groupId: null,
    createdAt: film.project.createdAt,
    updatedAt: film.project.updatedAt,
  }
  const videos = film.shots.map(({ spec, id }, i) => ({
    ...common,
    id: `aaaaaaaa-2222-4333-8444-55555555555${i}`,
    label: spec.title,
    kind: 'gen_video',
    config: { shotId: id, durationSec: 5 },
    position: { x: 30, y: 30 + 220 * i },
  }))
  const cut = {
    ...common,
    id: cutId,
    label: '成片',
    kind: 'compose_cut',
    config: { resolution: '1080p' },
    position: { x: 400, y: 20 },
  }
  film.workflow = {
    nodes: [...videos, cut],
    edges: videos.map(({ id }, i) => ({
      id: `eeeeeeee-2222-4333-8444-55555555555${i}`,
      projectId: common.projectId,
      sourceNodeId: id,
      sourcePort: 'video',
      targetNodeId: cut.id,
      targetPort: 'video',
    })),
    timeline: {
      composeNodeId: cut.id,
      clips: [],
      audioTracks: [],
      subtitles: 'burn',
      resolution: '1080p',
    },
    directorTurns: [],
  }
  film.workflowTemplates = { builtins: [], mine: [] }
  return film
}

const btn = (root, name) => root.getByRole('button', { name, exact: true })

export async function filmJourneys(t, { browser, server, providers, view, shot }) {
  for (const [label, width, height] of [
    ['desktop', 1440, 1000],
    ['mobile', 390, 844],
  ]) {
    await t.test(
      `T08/T13/T14/T19/T25: ${label} home → review → preview → timeline → rollback`,
      async () => {
        const mobile = label === 'mobile'
        const context = await browser.newContext({
          viewport: { width, height },
          hasTouch: mobile,
          isMobile: mobile,
          serviceWorkers: 'block',
        })
        const film = pendingFilm(view)
        const detail = `${projectList}/${film.project.id}`
        const older = {
          ...film.project,
          id: nextID,
          title: '松林返修版',
          status: 'running',
          settings: {},
          summary: {
            filmTakeId: 'older',
            version: 2,
            durationMs: 12250,
            stale: true,
            running: 1,
            failed: 0,
            shotCount: 3,
            readyCount: 2,
            coverSha: null,
          },
        }
        const page = await context.newPage()
        page.setDefaultTimeout(9000)
        const unexpected = []
        const reads = []
        let rollback = false
        let configured = false
        const click = (locator) => (mobile ? locator.tap() : locator.click())
        const open = btn(page, '打开项目 冬日来客')
        const home = `${server.url}?page=home`
        const origin = new URL(server.url).origin
        try {
          page.on('pageerror', (e) => unexpected.push(e.message))
          await context.route('**/*', async (route) => {
            const request = route.request()
            const url = new URL(request.url())
            if (url.origin !== origin || request.method() !== 'GET') {
              unexpected.push(`${request.method()} ${url.pathname}`)
              return route.abort('blockedbyclient')
            }
            if (!url.pathname.startsWith('/api/')) return route.continue()
            reads.push(url.pathname + url.search)
            if (url.pathname === '/api/studio/providers')
              return route.fulfill({
                json: {
                  ...providers,
                  kinds: configured
                    ? providers.kinds.map((row) =>
                        row.kind === 'image' || row.kind === 'video'
                          ? {
                              ...row,
                              state: 'ready',
                              providers: [
                                {
                                  id: `fixture-${row.kind}`,
                                  label: '验证用通道',
                                  state: 'ready',
                                  models: [
                                    {
                                      id: 'fixture',
                                      label: '验证模型',
                                      isDefault: true,
                                      ops: [
                                        row.kind === 'video'
                                          ? 'video.from_image'
                                          : 'image.generate',
                                      ],
                                    },
                                  ],
                                },
                              ],
                            }
                          : row,
                      )
                    : providers.kinds,
                  filmFeatures: {
                    works: !rollback,
                    preview: !rollback,
                    revisions: !rollback,
                    candidates: !rollback,
                    review: !rollback,
                  },
                },
              })
            if (url.pathname === projectList) {
              const projects =
                url.searchParams.get('before') === 'next' ? [older, film.project] : [older]
              return route.fulfill({
                json: { projects, next: projects.length === 1 ? 'next' : null },
              })
            }
            if (url.pathname === detail) return route.fulfill({ json: film })
            if (url.pathname === '/api/public/models')
              return route.fulfill({ json: { models: [] } })
            unexpected.push(url.pathname)
            return route.fulfill({ status: 404, json: { error: { code: 'NOT_FOUND' } } })
          })
          await page.goto(home)
          const previous = btn(page, '打开项目 松林返修版')
          await previous.waitFor()
          assert.equal(await page.evaluate(() => window.innerWidth), width)
          for (const text of ['可播 v2', '12.3 秒', '已完成 2/3 镜', '有修改未导出']) {
            assert.ok((await previous.innerText()).includes(text), text)
          }
          await click(btn(page, '加载更多'))
          await open.waitFor()
          assert.equal(await page.getByTestId('studio-project-card').count(), 2)
          assert.ok(reads.includes(`${projectList}?before=next`))
          assert.equal(
            reads.some((path) => path.startsWith(`${projectList}/`)),
            false,
            'no detail fan-out',
          )
          await click(open)
          await page.getByRole('region', { name: '作品预览' }).waitFor()
          assert.equal(new URL(page.url()).searchParams.get('view'), 'film')
          await page.getByText('预估 456 积分', { exact: true }).waitFor()
          await click(btn(page, '看分镜与预估'))
          const plan = page.getByRole('dialog', { name: '分镜与预估' })
          await plan.getByText(/暂不能开拍/).waitFor()
          assert.equal(await btn(plan, '确认方案，继续生成').count(), 0)
          configured = true
          await click(btn(plan, '重新检查服务'))
          const approve = btn(plan, '确认方案，继续生成')
          // Also check hit-testing when the approval is below the fold on mobile.
          // Playwright trial verifies actionability without approving the plan.
          if (mobile) await approve.tap({ trial: true })
          else await approve.click({ trial: true })
          await shot(page, `plan-${label}`)
          await click(btn(plan, '关闭弹窗'))
          await click(btn(page, '播放预演'))
          await page.waitForFunction(
            () => Number(document.querySelector('[aria-label="分镜预演进度"]')?.value) > 0,
          )
          await click(btn(page, '暂停预演'))
          await click(btn(page, '预演第 3 镜：晚霞'))
          await shot(page, `preview-${label}`)
          await click(btn(page, '在这里提意见'))
          const draft = page.getByLabel('导演指令')
          await draft.waitFor()
          const annotated = await draft.inputValue()
          assert.match(annotated, /局部修改.*第 3 镜/)
          assert.match(annotated, /暂不执行或重拍/)
          assert.doesNotMatch(annotated, /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)
          if (mobile) await click(btn(page, '收起导演面板'))
          const modes = page.getByRole('navigation', { name: '工作台视图模式' })
          await click(modes.getByRole('button', { name: /时间轴/ }))
          const editor = page.getByTestId('studio-timeline-editor')
          const small = btn(editor, '720p')
          await click(small)
          await click(btn(modes, '作品'))
          const leave = page.getByRole('dialog', { name: '放弃未保存的剪辑？' })
          await click(btn(leave, '取消'))
          assert.equal(await small.getAttribute('aria-pressed'), 'true')
          assert.ok(new URL(page.url()).pathname.endsWith('/timeline'))
          await click(btn(modes, '作品'))
          await click(btn(leave, '放弃并返回'))
          await page.getByRole('region', { name: '作品预览' }).waitFor()
          assert.deepEqual(unexpected, [], 'no generation, implicit confirmation, ticket or write')

          rollback = true
          film.project.status = 'running'
          film.project.settings = {}
          film.workflow.nodes[0].status = 'running'
          await page.goto(home)
          await click(btn(page, '加载更多'))
          await click(open)
          const workspace = page.getByTestId('studio-workspace')
          await workspace.waitFor()
          assert.equal(await workspace.getAttribute('data-mode'), 'workflow')
          assert.equal(await btn(page, '播放预演').count(), 0)
          assert.equal(await btn(page, '在这里提意见').count(), 0)
          assert.equal(await btn(modes, '作品').count(), 0)
          await shot(page, `rollback-${label}`)
          await click(modes.getByRole('button', { name: /时间轴/ }))
          await editor.getByText(/精剪暂时只读/).waitFor()
          assert.equal(await btn(editor, '保存剪辑').isDisabled(), true)
          assert.equal(await btn(editor, '合成导出成片').isDisabled(), true)
          assert.equal(await small.isDisabled(), true)

          // Reopening after recovery should not discard the unsent note or
          // silently start the already-running attempt a second time.
          rollback = false
          await page.goto(home)
          await click(btn(page, '加载更多'))
          await click(open)
          await page.getByRole('region', { name: '作品预览' }).waitFor()
          if (mobile) await click(btn(page, '展开导演副驾驶'))
          await draft.waitFor()
          assert.equal(await draft.inputValue(), annotated)
          assert.deepEqual(unexpected, [], 'reopening an in-flight work is read-only')
        } catch (error) {
          await shot(page, `failed-${label}`)
          throw new Error(
            `${error.message} | unexpected: ${JSON.stringify(unexpected)} | ${(await page.locator('body').innerText()).slice(0, 650)}`,
            { cause: error },
          )
        } finally {
          await context.close()
        }
      },
    )
  }
}
