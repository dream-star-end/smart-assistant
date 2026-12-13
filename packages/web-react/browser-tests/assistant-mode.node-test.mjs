import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build as viteBuild } from 'vite'
import { resolveBrowserExecutable } from '../../../scripts/lib/resolve-browser.mjs'

const require = createRequire(import.meta.url)
const { build } = require('esbuild')
const { chromium } = require('playwright-core')

const here = dirname(fileURLToPath(import.meta.url))

const HARNESS_SOURCE = `
import React, { useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isAssistantPrimarySessionId } from '@openclaude/protocol/browser'
import { AssistantEmptyState } from '../src/components/chat/AssistantEmptyState'
import { AssistantHeader } from '../src/components/chat/AssistantStatusCapsule'
import { useAppRoute } from '../src/hooks/useAppRoute'
import { useAssistantSession } from '../src/hooks/useAssistantSession'
import { createMemoryAuthSession } from '../src/lib/authSession'
import { readAssistantMode, writeAssistantMode } from '../src/lib/assistantMode'

function Harness() {
  const auth = useMemo(() => createMemoryAuthSession(() => {}, 'browser-test-token'), [])
  const [assistantEnabled, setAssistantEnabledState] = useState(() => readAssistantMode())
  const [sessions] = useState([
    { id: 'web-eng-1', title: '工程会话 1', ownerUserId: 'u3', updatedAt: '2026-12-13T00:00:00Z', messageCount: 3 },
    { id: 'web-eng-2', title: '工程会话 2', ownerUserId: 'u3', updatedAt: '2026-12-12T00:00:00Z', messageCount: 2 },
    { id: 'web-need-1', title: '日程邮件确认', ownerUserId: 'u3', updatedAt: '2026-12-12T12:00:00Z', messageCount: 1 },
  ])
  const [activeId, setActiveId] = useState<string | undefined>(() => {
    const m = /^\\/s\\/([A-Za-z0-9_-]{1,64})$/.exec(location.pathname)
    return m ? m[1] : 'web-eng-1'
  })
  const [sentLog, setSentLog] = useState<Array<{ sessionId: string; text: string }>>([])
  const [theme, setTheme] = useState<'light' | 'dark'>('light')

  const setEnabled = (next: boolean) => {
    setAssistantEnabledState(next)
    writeAssistantMode(next)
  }

  const selectSession = (id: string) => {
    if (isAssistantPrimarySessionId(id)) {
      if (!assistantEnabled) setEnabled(true)
    } else if (assistantEnabled) {
      setEnabled(false)
    }
    setActiveId(id)
  }

  const newSession = () => {
    setActiveId(undefined)
  }

  const assistant = useAssistantSession({
    enabled: assistantEnabled,
    preferred: assistantEnabled,
    setEnabled,
    auth,
    userId: 'u3',
    activeId,
    sessions,
    serverListSettled: true,
    selectSession,
    newSession,
  })

  useAppRoute({
    enabled: true,
    inWorkspace: true,
    activeId,
    sessions,
    serverListSettled: true,
    pendingSessionId: null,
    clearPendingSession: () => {},
    selectSession,
    onPopToRoot: () => setActiveId(undefined),
    workspace: 'chat',
  })

  ;(window as unknown as Record<string, unknown>).__assistantHarness = {
    setTheme: (next: 'light' | 'dark') => {
      setTheme(next)
      document.documentElement.classList.toggle('dark', next === 'dark')
      document.documentElement.dataset.theme = next
    },
    getState: () => ({
      assistantEnabled,
      activeId,
      primarySessionId: assistant.primarySessionId,
      ready: assistant.ready,
      canSendPrimary: assistant.canSend('web-assistant-u3'),
      canSendEng: assistant.canSend('web-eng-1'),
      sidebarIds: sessions.map((s) => s.id),
      pathname: location.pathname,
      historyLength: history.length,
      sentLog,
    }),
  }

  return (
    <div data-theme={theme} className="flex h-dvh w-full flex-col bg-bg text-fg">
      {assistant.enabled ? (
        <>
          <AssistantHeader session={assistant} auth={auth} />
          <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <AssistantEmptyState
              disabled={!assistant.ready}
              onSend={(text) => {
                if (activeId && assistant.canSend(activeId)) {
                  setSentLog((prev) => [...prev, { sessionId: activeId, text }])
                }
              }}
            />
          </main>
        </>
      ) : (
        <header className="flex h-14 items-center justify-between border-b border-border px-4">
          <span data-testid="workbench-active-session" className="text-meta text-fg">
            当前会话：{activeId ?? '新对话'}
          </span>
          <button
            type="button"
            data-product-control
            data-testid="assistant-mode-toggle"
            onClick={assistant.enter}
            className="inline-flex min-h-11 items-center rounded-full px-3 text-meta font-medium text-accent hover:bg-hover"
          >
            个人助理
          </button>
        </header>
      )}
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<Harness />)
`

test('OCV5-1233 Personal Assistant Mode Phase 2A: real Chromium acceptance', { timeout: 180_000 }, async (t) => {
  const cssOutDir = mkdtempSync(join(tmpdir(), 'oc-assistant-mode-css-'))
  const bundle = await build({
    stdin: {
      contents: HARNESS_SOURCE,
      resolveDir: here,
      loader: 'tsx',
      sourcefile: 'assistant-mode-harness.tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    alias: { 'node:crypto': join(here, 'stubs/node-crypto.js') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.MODE': '"production"' },
    logLevel: 'silent',
  })
  await viteBuild({
    root: join(here, '..'),
    configFile: false,
    logLevel: 'silent',
    plugins: [tailwindcss()],
    build: {
      outDir: cssOutDir,
      emptyOutDir: true,
      cssCodeSplit: false,
      rollupOptions: {
        input: join(here, 'preview-styles.ts'),
        output: { assetFileNames: 'styles[extname]' },
      },
    },
  })
  const css = readFileSync(join(cssOutDir, readdirSync(cssOutDir).find((n) => n.endsWith('.css'))), 'utf8')
  const js = bundle.outputFiles[0].text

  const apiLog = []
  let inflightState = {
    ok: true,
    health: 'ok',
    runningCount: 1,
    needsUserCount: 1,
    unreadCompletedCount: 2,
    items: [
      {
        id: 'job-run-1',
        kind: 'worker',
        jobId: 'job-run-1',
        parentSessionId: 'web-assistant-u3',
        sessionId: 'web-worker-run-1',
        agentId: 'research-assistant',
        title: '调研日本秋季七日自由行攻略与机票比价',
        state: 'running',
        phase: '正在核对直飞航班与酒店价格',
        liveHint: '正在检索信息',
        routeSummary: '由研究助理跟进',
        startedAt: Date.now() - 12_000,
        updatedAt: Date.now() - 1_000,
      },
      {
        id: 'job-primary-done',
        kind: 'worker',
        jobId: 'job-primary-done',
        parentSessionId: 'web-assistant-u3',
        agentId: 'main',
        title: '整理今日日程重点',
        state: 'completed',
        liveHint: '已完成',
        resultSummary: '上午 10 点产品评审\n下午 3 点客户对齐会议',
        unread: true,
        startedAt: Date.now() - 70_000,
        completedAt: Date.now() - 15_000,
        updatedAt: Date.now() - 15_000,
      },
      {
        id: 'job-done-1',
        kind: 'worker',
        jobId: 'job-done-1',
        parentSessionId: 'web-assistant-u3',
        sessionId: 'web-worker-out-1',
        agentId: 'office-assistant',
        title: '整理季度复盘提纲',
        state: 'completed',
        liveHint: '已完成',
        resultSummary: '已整理 3 个重点章节与行动清单',
        unread: true,
        startedAt: Date.now() - 90_000,
        completedAt: Date.now() - 25_000,
        updatedAt: Date.now() - 25_000,
      },
      {
        id: 'job-need-1',
        kind: 'managed_session',
        jobId: 'job-need-1',
        sessionId: 'web-need-1',
        agentId: 'main',
        title: '确认日程邮件发送',
        state: 'needs_user',
        liveHint: '等待确认',
        needsUserReason: '需要你确认是否发送给 4 位参会人',
        riskAlert: true,
        unread: true,
        startedAt: Date.now() - 40_000,
        updatedAt: Date.now() - 5_000,
      },
    ],
    updatedAt: Date.now(),
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      if (url.pathname.startsWith('/api/assistant/')) {
        apiLog.push({ method: req.method, path: url.pathname, body: rawBody })
      }
      if (url.pathname === '/api/assistant/primary-session') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            sessionId: 'web-assistant-u3',
            agentId: 'main',
            title: '个人助理',
            mode: 'assistant_orchestrator',
            created: false,
          }),
        )
        return
      }
      if (url.pathname === '/api/assistant/inflight') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(inflightState))
        return
      }
      if (url.pathname === '/api/assistant/inbox/mark-read' && req.method === 'POST') {
        const parsed = rawBody ? JSON.parse(rawBody) : {}
        if (parsed.all) {
          inflightState = {
            ...inflightState,
            unreadCompletedCount: 0,
            items: inflightState.items.map((i) => ({ ...i, unread: false })),
          }
        } else if (parsed.jobId) {
          inflightState = {
            ...inflightState,
            unreadCompletedCount: Math.max(0, inflightState.unreadCompletedCount - 1),
            items: inflightState.items.map((i) =>
              i.jobId === parsed.jobId || i.id === parsed.jobId ? { ...i, unread: false } : i,
            ),
          }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, markedCount: 1 }))
        return
      }
      if (url.pathname.startsWith('/api/assistant/workers/') && url.pathname.endsWith('/cancel')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, jobId: 'job-run-1' }))
        return
      }
      if (url.pathname === '/app.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
        res.end(js)
        return
      }
      if (url.pathname === '/styles.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
        res.end(css)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
      )
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`
  const browser = await chromium.launch({
    executablePath: resolveBrowserExecutable(),
    headless: true,
    args: ['--no-sandbox'],
  })

  try {
    await t.test('主会话进出无污染 + 未读抽屉一键已读 + 下钻', async () => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(5000)
        const errors = []
        page.on('pageerror', (e) => errors.push(e.message))

        await page.goto(`${baseUrl}/s/web-eng-1`)
        await page.getByTestId('workbench-active-session').waitFor()
        const beforeState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(beforeState.activeId, 'web-eng-1')
        assert.equal(beforeState.pathname, '/s/web-eng-1')
        const initialHistoryLen = beforeState.historyLength

        // 进入助理模式
        await page.getByTestId('assistant-mode-toggle').click()
        await page.getByTestId('assistant-empty-state').waitFor()
        await page.waitForFunction(() => window.__assistantHarness.getState().ready === true)

        const enteredState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(enteredState.activeId, 'web-assistant-u3')
        assert.equal(enteredState.pathname, '/', '助理模式 URL 应保持干净根路径')
        assert.equal(enteredState.historyLength, initialHistoryLen, '进入助理模式不应污染浏览器后退栈')
        assert.equal(enteredState.canSendPrimary, true)
        assert.equal(enteredState.canSendEng, false)
        assert.ok(!enteredState.sidebarIds.includes('web-assistant-u3'))

        // 4 枚一键示例胶囊点击即发
        const starterButtons = page.locator('[data-testid="assistant-empty-state"] button')
        assert.equal(await starterButtons.count(), 4)
        await starterButtons.first().click()
        const afterSend = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterSend.sentLog.length, 1)
        assert.equal(afterSend.sentLog[0].sessionId, 'web-assistant-u3')

        // 微状态胶囊展开抽屉：待确认置顶 + 未读完成项「知道了」+「全部已读」+「去处理」下钻
        const capsule = page.getByTestId('assistant-status-capsule')
        await capsule.waitFor()
        assert.match(await capsule.textContent(), /待你确认（1）/)
        await capsule.click()
        const dialog = page.getByRole('dialog', { name: '后台任务' })
        await dialog.waitFor()

        const firstRowTestId = await dialog.locator('li').first().getAttribute('data-testid')
        assert.equal(firstRowTestId, 'assistant-task-row-job-need-1', '待确认任务必须置顶')
        assert.match(await dialog.getByTestId('assistant-task-elapsed-job-done-1').textContent(), /1m 05s/)

        // 主会话内完成条目无独立子会话：点「展开摘要」在抽屉内展开并标已读，绝不踢出助理模式
        const primaryDoneRow = dialog.getByTestId('assistant-task-row-job-primary-done')
        assert.equal(await primaryDoneRow.getByRole('button', { name: '查看产出' }).count(), 0)
        await primaryDoneRow.getByRole('button', { name: '展开摘要' }).click()
        const primaryDetail = primaryDoneRow.getByTestId('assistant-task-detail-job-primary-done')
        await primaryDetail.waitFor()
        assert.match(await primaryDetail.textContent(), /下午 3 点客户对齐会议/)
        const afterPrimaryExpand = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterPrimaryExpand.assistantEnabled, true, '主会话条目展开摘要不得踢出助理模式')
        assert.equal(afterPrimaryExpand.activeId, 'web-assistant-u3')
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/inbox/mark-read' && c.body === '{"jobId":"job-primary-done"}'),
          '展开主会话未读摘要应调用单条 mark-read',
        )

        // 点击独立子会话已完成未读项的「知道了」
        const doneRow = dialog.getByTestId('assistant-task-row-job-done-1')
        assert.equal(await doneRow.getByRole('button', { name: '查看产出' }).count(), 1)
        await doneRow.getByRole('button', { name: '知道了' }).click()
        await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-task-row-job-done-1"] button')?.textContent?.includes('知道了'))
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/inbox/mark-read' && c.body === '{"jobId":"job-done-1"}'),
          '点击知道了应调用单条 mark-read',
        )

        // 点击「全部已读」
        const markAllBtn = dialog.getByTestId('assistant-mark-all-read')
        if (await markAllBtn.isVisible()) {
          await markAllBtn.click()
          assert.ok(
            apiLog.some((c) => c.path === '/api/assistant/inbox/mark-read' && c.body === '{"all":true}'),
            '点击全部已读应调用 all:true',
          )
        }

        // 点击待确认任务「去处理」下钻到目标会话
        await dialog.getByTestId('assistant-task-row-job-need-1').getByRole('button', { name: '去处理' }).click()
        await page.getByTestId('workbench-active-session').waitFor()
        const drillState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(drillState.assistantEnabled, false)
        assert.equal(drillState.activeId, 'web-need-1')

        // 再次进入并正常退出回 web-need-1
        await page.getByTestId('assistant-mode-toggle').click()
        await page.getByTestId('assistant-exit-workbench').waitFor()
        await page.getByTestId('assistant-exit-workbench').click()
        await page.getByTestId('workbench-active-session').waitFor()
        const restored = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(restored.activeId, 'web-need-1')

        // 全程绝不能调用旧版 orchestrator-mode 污染工程会话
        assert.equal(
          apiLog.filter((c) => c.path.includes('/orchestrator-mode')).length,
          0,
          'Phase 2A 不得再对工程会话调用 orchestrator-mode',
        )
        assert.deepEqual(errors, [])
      } finally {
        await context.close()
      }
    })

    for (const width of [320, 375, 390, 1280]) {
      for (const theme of ['light', 'dark']) {
        await t.test(`响应式与主题 ${width}px (${theme}): 胶囊不挤爆完整工作台且无溢出`, async () => {
          // 切到纯进行中态验证实时耗时与长副标题截断
          inflightState = {
            ...inflightState,
            runningCount: 1,
            needsUserCount: 0,
            unreadCompletedCount: 0,
            items: [inflightState.items[0]],
          }
          const isMobile = width < 640
          const context = await browser.newContext({
            viewport: { width, height: 844 },
            isMobile,
            hasTouch: isMobile,
          })
          try {
            const page = await context.newPage()
            page.setDefaultTimeout(5000)
            const errors = []
            page.on('pageerror', (e) => errors.push(e.message))

            await page.addInitScript(() => {
              localStorage.setItem('oc_v5_assistant_mode', '1')
            })
            await page.goto(`${baseUrl}/`)
            await page.getByTestId('assistant-status-capsule').waitFor()
            await page.evaluate((nextTheme) => window.__assistantHarness.setTheme(nextTheme), theme)

            const metrics = await page.evaluate(() => {
              const capsule = document.querySelector('[data-testid="assistant-status-capsule"]')
              const pill = document.querySelector('[data-testid="assistant-capsule-pill"]')
              const exitBtn = document.querySelector('[data-testid="assistant-exit-workbench"]')
              const elapsed = document.querySelector('[data-testid="assistant-capsule-elapsed"]')
              const subtitle = document.querySelector('[data-testid="assistant-capsule-subtitle"]')
              const cRect = capsule?.getBoundingClientRect()
              const eRect = exitBtn?.getBoundingClientRect()
              return {
                scrollWidth: document.documentElement.scrollWidth,
                clientWidth: document.documentElement.clientWidth,
                capsule: cRect ? { x: cRect.x, right: cRect.right, width: cRect.width, height: cRect.height } : null,
                pillOverflow: pill ? pill.scrollWidth - pill.clientWidth : 0,
                exitBtn: eRect ? { x: eRect.x, right: eRect.right, width: eRect.width, height: eRect.height } : null,
                exitBtnOverflow: exitBtn ? exitBtn.scrollWidth - exitBtn.clientWidth : 0,
                elapsedWidth: elapsed ? elapsed.getBoundingClientRect().width : 0,
                subtitleWidth: subtitle ? subtitle.getBoundingClientRect().width : 0,
              }
            })

            assert.ok(
              metrics.scrollWidth <= width + 1,
              `horizontal overflow at ${width}px (${theme}): scrollWidth=${metrics.scrollWidth}`,
            )
            assert.ok(metrics.capsule && metrics.exitBtn, 'capsule and exit button must render')
            assert.ok(metrics.pillOverflow <= 1, `capsule pill overflow at ${width}px (${theme}): ${metrics.pillOverflow}`)
            assert.ok(metrics.exitBtnOverflow <= 1, `exitBtn overflow at ${width}px (${theme}): ${metrics.exitBtnOverflow}`)
            assert.ok(metrics.capsule.x >= -1 && metrics.capsule.right <= width + 1, `capsule out of bounds: ${JSON.stringify(metrics.capsule)}`)
            assert.ok(metrics.exitBtn.x >= -1 && metrics.exitBtn.right <= width + 1, `exitBtn out of bounds: ${JSON.stringify(metrics.exitBtn)}`)
            assert.ok(
              metrics.capsule.right <= metrics.exitBtn.x + 1,
              `capsule overlaps exitBtn at ${width}px: ${JSON.stringify(metrics)}`,
            )
            const minHeight = isMobile ? 43.5 : 31.5
            assert.ok(metrics.capsule.height >= minHeight, `capsule target height too small: ${metrics.capsule.height}`)
            assert.ok(metrics.exitBtn.height >= minHeight, `exitBtn target height too small: ${metrics.exitBtn.height}`)
            if (width < 360) {
              assert.equal(metrics.elapsedWidth, 0, `elapsed must hide below 360px (width=${width})`)
            } else {
              assert.ok(metrics.elapsedWidth > 0, `elapsed should be visible at ${width}px`)
            }
            if (width < 390) {
              assert.equal(metrics.subtitleWidth, 0, `subtitle must collapse below 390px (width=${width})`)
            } else {
              assert.ok(metrics.subtitleWidth > 0, `subtitle should be visible at ${width}px`)
            }
            assert.deepEqual(errors, [])
          } finally {
            await context.close()
          }
        })
      }
    }
  } finally {
    await browser.close()
    server.close()
    rmSync(cssOutDir, { recursive: true, force: true })
  }
})
