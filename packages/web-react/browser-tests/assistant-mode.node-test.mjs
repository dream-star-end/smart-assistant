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
import React, { useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isAssistantPrimarySessionId } from '@openclaude/protocol/browser'
import { AssistantArtifactModal, type AssistantArtifactTarget } from '../src/components/chat/AssistantArtifactModal'
import { AssistantBrowserTakeoverModal, type AssistantBrowserTakeoverTarget } from '../src/components/chat/AssistantBrowserTakeoverModal'
import { AssistantConfirmationBanner } from '../src/components/chat/AssistantConfirmationBanner'
import { AssistantEmptyState } from '../src/components/chat/AssistantEmptyState'
import { AssistantHeader } from '../src/components/chat/AssistantStatusCapsule'
import { useAppRoute } from '../src/hooks/useAppRoute'
import { useAssistantInflight } from '../src/hooks/useAssistantInflight'
import { useAssistantPendingDecisions } from '../src/hooks/useAssistantPendingDecisions'
import { useAssistantSession } from '../src/hooks/useAssistantSession'
import { useWorkbenchBridge } from '../src/hooks/useWorkbenchBridge'
import { createMemoryAuthSession } from '../src/lib/authSession'
import { readAssistantMode, writeAssistantMode } from '../src/lib/assistantMode'
import { emitAssistantInflightPush } from '../src/lib/assistantPush'
import { notifyLiveBrowserHandback } from '../src/lib/chat/inspectorState'
import { dispatchOpenInWorkbench } from '../src/lib/workbenchOpen'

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
  const [artifact, setArtifact] = useState<AssistantArtifactTarget | null>(null)
  const [browserTakeover, setBrowserTakeover] = useState<AssistantBrowserTakeoverTarget | null>(null)
  const [wsConnected, setWsConnected] = useState(true)
  const [workbenchOpenCount, setWorkbenchOpenCount] = useState(0)
  const activeIdRef = useRef<string | null>(activeId ?? null)
  activeIdRef.current = activeId ?? null
  const isWideRef = useRef(true)

  const setEnabled = (next: boolean) => {
    setAssistantEnabledState(next)
    writeAssistantMode(next)
    if (!next) {
      setArtifact(null)
      setBrowserTakeover(null)
    }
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

  const inflight = useAssistantInflight({ enabled: assistant.enabled, auth, wsConnected })
  const pendingDecisions = useAssistantPendingDecisions({
    enabled: assistant.enabled,
    auth,
    wsConnected,
    onResolved: inflight.refresh,
  })

  useWorkbenchBridge({
    demo: false,
    activeId,
    activeIdRef,
    isWideRef,
    assistantMode: assistant.enabled,
    onOpenAssistantArtifact: (req) => {
      if (req.path || req.previewUrl) {
        setArtifact({ path: req.path ?? '', name: req.title, previewUrl: req.previewUrl })
      }
    },
    setPaneRequest: () => {},
    setPaneOpen: () => setWorkbenchOpenCount((n) => n + 1),
    setPaneSheetOpen: () => setWorkbenchOpenCount((n) => n + 1),
    serviceTier: null,
    setServiceTier: () => {},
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
    refreshInflight: () => {
      inflight.refresh()
      pendingDecisions.refresh()
    },
    setWsConnected: (next: boolean) => setWsConnected(next),
    emitInflightPush: (reason?: string) => {
      emitAssistantInflightPush(
        reason ? { type: 'sys.assistant_inflight', reason, updatedAt: Date.now() } : null,
      )
    },
    triggerBrowserHandback: (handoffId: string) => {
      notifyLiveBrowserHandback({ sessionId: null, handoffId, agentId: 'main', autoSent: true })
    },
    dispatchWorkbenchFile: (path: string, title: string) => {
      dispatchOpenInWorkbench({ tab: 'outputs', path, title })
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
      workbenchOpenCount,
      artifactOpen: Boolean(artifact),
      browserTakeoverOpen: Boolean(browserTakeover),
    }),
  }

  return (
    <div data-theme={theme} className="flex h-dvh w-full flex-col bg-bg text-fg">
      {assistant.enabled ? (
        <>
          <AssistantHeader
            session={assistant}
            auth={auth}
            inflight={inflight}
            onPreviewArtifact={(a) => setArtifact({ path: a.path, name: a.name, kind: a.kind })}
          />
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
          <div className="shrink-0 pb-3">
            <AssistantConfirmationBanner
              items={inflight.items}
              resolveConfirmation={inflight.resolveConfirmation}
              decisionQueueAvailable
              pendingDecisions={pendingDecisions.items}
              resolvePendingDecision={pendingDecisions.resolvePendingDecision}
              onOpenBrowserTakeover={setBrowserTakeover}
            />
          </div>
          <AssistantArtifactModal
            artifact={artifact}
            auth={auth}
            onClose={() => setArtifact(null)}
          />
          <AssistantBrowserTakeoverModal
            target={browserTakeover}
            auth={auth}
            defaultAgentId="main"
            onClose={() => setBrowserTakeover(null)}
            onHandbackComplete={(completed) => {
              if (completed.decisionId) {
                void pendingDecisions.resolvePendingDecision(completed.decisionId, 'approve')
              } else {
                pendingDecisions.refresh()
              }
              inflight.refresh()
            }}
            onDismiss={() => {
              inflight.refresh()
              pendingDecisions.refresh()
            }}
          />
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

test('OCV5-1252 Personal Assistant Mode Phase 2A+2B: real Chromium acceptance', { timeout: 180_000 }, async (t) => {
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
  let prefsState = {
    autonomy: { mode:'high', version:1, paused:false, startsAt:Date.now(), expiresAt:Date.now()+86400000,
      projects:[{id:'p',name:'测试项目'}],projectId:'p',research:true,changes:true,verify:true,history:[],daily:3,days:7,used:0 },
    defaultNotifyPolicy: 'immediate',
    quietHoursEnabled: false,
    quietHoursStart: '23:00',
    quietHoursEnd: '08:00',
    timezoneOffsetMinutes: 480,
    budgetNoticeEnabled: true,
    updatedAt: Date.now(),
  }

  const baseRunningItem = {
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
  }

  let inflightState = {
    ok: true,
    health: 'ok',
    runningCount: 1,
    needsUserCount: 1,
    unreadCompletedCount: 2,
    items: [
      baseRunningItem,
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

  const buildPhase2BState = () => ({
    ok: true,
    health: 'ok',
    runningCount: 0,
    needsUserCount: 2,
    unreadCompletedCount: 2,
    items: [
      {
        id: 'conf-row-1',
        kind: 'worker',
        jobId: 'job-conf-1',
        confirmationId: 'conf-1',
        parentSessionId: 'web-assistant-u3',
        agentId: 'office-assistant',
        title: '向外部客户发送项目周报',
        state: 'needs_user',
        liveHint: '待你确认',
        needsUserReason: '即将向 6 位外部联系人发送正式邮件，请确认后继续',
        riskAlert: true,
        startedAt: Date.now() - 30_000,
        updatedAt: Date.now() - 2_000,
      },
      {
        id: 'conf-row-2',
        kind: 'worker',
        jobId: 'job-conf-2',
        confirmationId: 'conf-2',
        parentSessionId: 'web-assistant-u3',
        agentId: 'platform-admin-ops',
        title: '清理过期演示数据',
        state: 'needs_user',
        liveHint: '待你确认',
        needsUserReason: '将清理 30 天前的临时演示记录',
        riskAlert: true,
        startedAt: Date.now() - 35_000,
        updatedAt: Date.now() - 3_000,
      },
      {
        id: 'art-row-1',
        kind: 'worker',
        jobId: 'job-art-1',
        parentSessionId: 'web-assistant-u3',
        sessionId: 'web-worker-art-1',
        agentId: 'research-assistant',
        title: 'Q4 竞品价格对比报告',
        state: 'completed',
        liveHint: '已完成',
        resultSummary: '已输出完整对比报告与结论清单',
        unread: true,
        artifacts: [
          {
            path: '/home/agent/.openclaude/generated/q4-report.md',
            name: 'Q4竞品分析.md',
            kind: 'markdown',
          },
        ],
        startedAt: Date.now() - 80_000,
        completedAt: Date.now() - 10_000,
        updatedAt: Date.now() - 10_000,
      },
      {
        id: 'fail-row-1',
        kind: 'worker',
        jobId: 'job-fail-1',
        parentSessionId: 'web-assistant-u3',
        agentId: 'coding-assistant',
        title: '汇总销售异常波动数据',
        state: 'failed',
        liveHint: '执行超时',
        resultSummary: '数据源响应超时，可重试或换强模重试',
        unread: true,
        canRetry: true,
        startedAt: Date.now() - 100_000,
        completedAt: Date.now() - 20_000,
        updatedAt: Date.now() - 20_000,
      },
    ],
    updatedAt: Date.now(),
  })

  const buildPhase3AState = () => ({
    ok: true,
    health: 'ok',
    runningCount: 1,
    needsUserCount: 1,
    unreadCompletedCount: 0,
    items: [
      { ...baseRunningItem },
      {
        id: 'budget-row-1',
        kind: 'worker',
        jobId: 'job-budget-1',
        confirmationId: 'conf-budget-1',
        confirmationKind: 'budget',
        parentSessionId: 'web-assistant-u3',
        agentId: 'research-assistant',
        title: '全网深度行业对比与定价测算',
        state: 'needs_user',
        liveHint: '预计消耗较高',
        needsUserReason: '预计耗时约 6 分钟且消耗较高，可改用轻量快速执行或确认继续',
        riskAlert: false,
        startedAt: Date.now() - 15_000,
        updatedAt: Date.now() - 2_000,
      },
    ],
    updatedAt: Date.now(),
  })

  let pendingDecisionsState = []

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      if (url.pathname.startsWith('/api/assistant/') || url.pathname.startsWith('/api/me/pending-decisions')) {
        apiLog.push({ method: req.method, path: url.pathname, search: url.search, body: rawBody })
      }
      if (url.pathname === '/api/me/pending-decisions' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            items: pendingDecisionsState,
            counts: { total: pendingDecisionsState.length, bySource: {} },
            generatedAt: new Date().toISOString(),
          }),
        )
        return
      }
      const pdResolveMatch = /^\/api\/me\/pending-decisions\/([^/]+)\/resolve$/.exec(url.pathname)
      if (pdResolveMatch && req.method === 'POST') {
        const decisionId = decodeURIComponent(pdResolveMatch[1])
        const parsed = rawBody ? JSON.parse(rawBody) : {}
        const found = pendingDecisionsState.find((d) => d.id === decisionId)
        pendingDecisionsState = pendingDecisionsState.filter((d) => d.id !== decisionId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: decisionId,
            source: found?.source ?? 'connector_write',
            sourceId: found?.sourceId ?? decisionId,
            decision: parsed.decision ?? 'approve',
            status: parsed.decision === 'deny' ? 'denied' : 'approved',
            idempotentReplay: false,
            resolvedAt: new Date().toISOString(),
          }),
        )
        return
      }
      if (url.pathname.startsWith('/api/live-browser/')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, active: false, running: false, url: '', title: '' }))
        return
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
      const confirmMatch = /^\/api\/assistant\/confirmations\/([^/]+)\/resolve$/.exec(url.pathname)
      if (confirmMatch && req.method === 'POST') {
        const confId = decodeURIComponent(confirmMatch[1])
        const parsed = rawBody ? JSON.parse(rawBody) : {}
        const remaining = inflightState.items.filter((i) => i.confirmationId !== confId)
        const isDispatch = parsed.action === 'confirm' || parsed.action === 'confirm_light'
        inflightState = {
          ...inflightState,
          needsUserCount: remaining.filter((i) => i.state === 'needs_user').length,
          runningCount:
            remaining.filter((i) => i.state === 'running').length + (isDispatch ? 1 : 0),
          items: isDispatch
            ? [
                {
                  ...baseRunningItem,
                  id:
                    parsed.action === 'confirm_light'
                      ? `run-light-${confId}`
                      : `run-from-${confId}`,
                  jobId:
                    parsed.action === 'confirm_light'
                      ? `run-light-${confId}`
                      : `run-from-${confId}`,
                  title:
                    parsed.action === 'confirm_light'
                      ? '轻量快速执行已启动'
                      : '已确认并启动后台执行',
                  phase:
                    parsed.action === 'confirm_light'
                      ? '正在快速整理核心结论'
                      : '正在核对直飞航班与酒店价格',
                },
                ...remaining,
              ]
            : remaining,
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, confirmationId: confId, action: parsed.action }))
        return
      }
      const steerMatch = /^\/api\/assistant\/workers\/([^/]+)\/steer$/.exec(url.pathname)
      if (steerMatch && req.method === 'POST') {
        const jobId = decodeURIComponent(steerMatch[1])
        const parsed = rawBody ? JSON.parse(rawBody) : {}
        inflightState = {
          ...inflightState,
          items: inflightState.items.map((i) =>
            i.jobId === jobId
              ? { ...i, phase: `已补充要求：${parsed.message || ''}`, updatedAt: Date.now() }
              : i,
          ),
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            mode: 'native_steer',
            jobId,
            agentId: 'research-assistant',
            status: 'running',
            message: 'steered',
          }),
        )
        return
      }
      const retryMatch = /^\/api\/assistant\/workers\/([^/]+)\/retry$/.exec(url.pathname)
      if (retryMatch && req.method === 'POST') {
        const jobId = decodeURIComponent(retryMatch[1])
        inflightState = {
          ...inflightState,
          runningCount: inflightState.runningCount + 1,
          items: inflightState.items.map((i) =>
            i.jobId === jobId ? { ...i, state: 'running', phase: '已切换强模型重新分析中', unread: false } : i,
          ),
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            operationId: `retry-${jobId}`,
            reused: false,
            jobId: `retried-${jobId}`,
            agentId: 'coding-assistant',
            status: 'running',
            message: 'retried',
          }),
        )
        return
      }
      if (url.pathname === '/api/assistant/artifacts/preview' && req.method === 'GET') {
        const path = url.searchParams.get('path') || ''
        const isJson = path.endsWith('.json')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            path,
            name: path.split('/').pop() || 'preview.md',
            kind: isJson ? 'data' : 'markdown',
            contentType: isJson ? 'application/json' : 'text/markdown; charset=utf-8',
            content: isJson
              ? '{\n  "status": "ok",\n  "summary": "价格对比通过"\n}'
              : '# Q4 竞品分析结论\n\n- 方案 A 性价比最高\n- 建议优先上线个人版体验包',
            truncated: !isJson,
            byteLength: isJson ? 52 : 196_608,
          }),
        )
        return
      }
      if (url.pathname === '/api/assistant/office') {
        const payload = rawBody ? JSON.parse(rawBody) : {}
        const paused = payload.action === 'pauseAll'
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true, scheduler: 'available', board: 'available', watching: !paused, checkedAt: Date.now(),
          continuity: { lastSweep: Date.now(), recoveredAt: null, gapMs: 0, stale: 1, overdue: 0, waiting: 0,
            unresolved: 1, delivered: 2, receipts: [{ key: 'receipt', label: '历史操作', issue: true, at: Date.now(), detail: '缺少可核实回执，不自动重发' }],
            routineModel: 'antigravity-gemini-4-neon', routing: [] },
          nextCheckAt: Date.now() + 300000, projects: [], counts: { ready: 2, running: 1, waiting_human: 3, blocked: 1 },
          follows: payload.action === 'follow'
            ? [{ identifier: 'AA-42', title: '交付复核', status: 'active', next: '核对阻塞' }] : [],
          idea: !payload.action ? { id: 'sample', goal: '核查本周交付', count: 4 } : undefined,
          focus: [{ identifier: 'AA-42', reason: 'dependency', title: '交付复核', next: '核对剩余阻塞后再恢复',
            plan: { group: 'prepare', signal: '核对前置条件', score: 5, unlocks: 2, stale: true, nextReview: Date.now()+3600000 } }],
          duties: payload.action && payload.action !== 'follow' ? [{ id: 'duty-test', goal: '核查本周交付', enabled: !paused, nextAt: new Date().toISOString() }] : [],
        }))
        return
      }
      if (url.pathname === '/api/assistant/preferences') {
        if (req.method === 'PUT') {
          const patch = rawBody ? JSON.parse(rawBody) : {}
          if (patch.autonomyChange) {
            const { action,version,grant }=patch.autonomyChange
            assert.equal(version,prefsState.autonomy.version)
            prefsState.autonomy={...prefsState.autonomy,...grant,version:version+1,paused:action==='pause'}
          } else prefsState = { ...prefsState, ...patch, updatedAt: Date.now() }
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, preferences: prefsState }))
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
    await t.test('Phase 2A: 主会话进出无污染 + 未读抽屉一键已读 + 下钻', async () => {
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

        const starterButtons = page.locator('[data-testid="assistant-empty-state"] button')
        assert.equal(await starterButtons.count(), 4)
        await starterButtons.first().click()
        const afterSend = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterSend.sentLog.length, 1)
        assert.equal(afterSend.sentLog[0].sessionId, 'web-assistant-u3')

        const capsule = page.getByTestId('assistant-status-capsule')
        await capsule.waitFor()
        assert.match(await capsule.textContent(), /待你确认（1）/)
        await capsule.click()
        const dialog = page.getByRole('dialog', { name: '后台任务' })
        await dialog.waitFor()

        await dialog.getByTestId('assistant-drawer-tab-schedules').click()
        await dialog.getByTestId('assistant-schedules-toggle').waitFor()
        await dialog.getByTestId('assistant-drawer-tab-tasks').click()
        const firstRowTestId = await dialog.locator('li').first().getAttribute('data-testid')
        assert.equal(firstRowTestId, 'assistant-task-row-job-need-1', '待确认任务必须置顶')
        assert.match(await dialog.getByTestId('assistant-task-elapsed-job-done-1').textContent(), /1m 05s/)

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

        const doneRow = dialog.getByTestId('assistant-task-row-job-done-1')
        assert.equal(await doneRow.getByRole('button', { name: '查看产出' }).count(), 1)
        await doneRow.getByRole('button', { name: '知道了' }).click()
        await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-task-row-job-done-1"] button')?.textContent?.includes('知道了'))
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/inbox/mark-read' && c.body === '{"jobId":"job-done-1"}'),
          '点击知道了应调用单条 mark-read',
        )

        const markAllBtn = dialog.getByTestId('assistant-mark-all-read')
        if (await markAllBtn.isVisible()) {
          await markAllBtn.click()
          assert.ok(
            apiLog.some((c) => c.path === '/api/assistant/inbox/mark-read' && c.body === '{"all":true}'),
            '点击全部已读应调用 all:true',
          )
        }

        await dialog.getByTestId('assistant-task-row-job-need-1').getByRole('button', { name: '去处理' }).click()
        await page.getByTestId('workbench-active-session').waitFor()
        const drillState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(drillState.assistantEnabled, false)
        assert.equal(drillState.activeId, 'web-need-1')

        await page.getByTestId('assistant-mode-toggle').click()
        await page.getByTestId('assistant-exit-workbench').waitFor()
        await page.getByTestId('assistant-exit-workbench').click()
        await page.getByTestId('workbench-active-session').waitFor()
        const restored = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(restored.activeId, 'web-need-1')

        assert.equal(
          apiLog.filter((c) => c.path.includes('/orchestrator-mode')).length,
          0,
          '不得再对工程会话调用 orchestrator-mode',
        )
        assert.deepEqual(errors, [])
      } finally {
        await context.close()
      }
    })

    await t.test('Phase 2B: 确认横幅 + 交付物内联预览 + 工作台事件拦截 + 换强模重试 + 免打扰设置', async () => {
      inflightState = buildPhase2BState()
      prefsState = { ...prefsState, quietHoursEnabled: false }
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(5000)
        const errors = []
        page.on('pageerror', (e) => errors.push(e.message))

        await page.addInitScript(() => {
          localStorage.setItem('oc_v5_assistant_mode', '1')
        })
        await page.goto(`${baseUrl}/`)

        // 1. 聊天内确认横幅：展示 2 条计数 + 一键确认继续
        const banner = page.getByTestId('assistant-confirmation-banner')
        await banner.waitFor()
        assert.match(await page.getByTestId('assistant-confirm-banner-count').textContent(), /共 2 项待确认/)
        await page.getByTestId('assistant-confirm-banner-confirm').click()
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="assistant-confirmation-banner"]')
          return Boolean(el?.textContent?.includes('清理过期演示数据'))
        })
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/confirmations/conf-1/resolve' && c.body === '{"action":"confirm"}'),
          '确认横幅点击确认继续应调用 confirm 端点',
        )

        // 2. 展开胶囊抽屉：测试抽屉内取消第二条确认、失败换强模重试、免打扰设置与交付物预览
        await page.getByTestId('assistant-status-capsule').click()
        const dialog = page.getByRole('dialog', { name: '后台任务' })
        await dialog.waitFor()

        await dialog.getByTestId('assistant-confirm-cancel-conf-row-2').click()
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/confirmations/conf-2/resolve' && c.body === '{"action":"cancel"}'),
          '抽屉内点击取消应调用 cancel 端点',
        )

        // 失败任务换强模重试
        await dialog.getByTestId('assistant-retry-escalate-fail-row-1').click()
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/workers/job-fail-1/retry' && c.body === '{"escalateModel":true}'),
          '点击换强模重试应传递 escalateModel:true',
        )

        // 展开免打扰设置并切换夜间免打扰
        await dialog.getByTestId('assistant-prefs-toggle').click()
        const panel=dialog.getByTestId('assistant-autonomy')
        await panel.getByRole('button',{name:'暂停授权'}).click()
        await panel.getByRole('button',{name:'恢复授权'}).waitFor()
        assert.equal(prefsState.autonomy.paused,true)
        await panel.getByRole('button',{name:'恢复授权'}).click()
        await panel.getByRole('button',{name:'暂停授权'}).waitFor()
        assert.equal(prefsState.autonomy.paused,false)
        await dialog.getByTestId('assistant-pref-quiet-switch').waitFor()
        await dialog.getByTestId('assistant-pref-quiet-switch').click()
        await dialog.getByTestId('assistant-pref-quiet-start').waitFor()
        assert.ok(
          apiLog.some((c) => c.path === '/api/assistant/preferences' && c.method === 'PUT'),
          '切换免打扰开关应自动 PUT 保存偏好',
        )

        // 点击交付物药丸打开内联预览 Modal，绝不踢出助理态
        await dialog.getByTestId('assistant-artifact-pill-art-row-1').click()
        await page.getByTestId('assistant-artifact-markdown').waitFor()
        assert.match(await page.getByTestId('assistant-artifact-markdown').textContent(), /Q4 竞品分析结论/)
        assert.ok(await page.getByTestId('assistant-artifact-truncated').isVisible())
        const afterArtState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterArtState.assistantEnabled, true, '预览交付物不得踢出助理模式')
        assert.equal(afterArtState.workbenchOpenCount, 0)

        // 关闭 Modal，再测试 oc:open-workbench 事件在助理态下被拦截打开 Modal（不切工作台）
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-artifact-modal-body"]'))
        await page.evaluate(() => window.__assistantHarness.dispatchWorkbenchFile('/home/agent/.openclaude/generated/data.json', '对比数据.json'))
        await page.getByTestId('assistant-artifact-code').waitFor()
        assert.match(await page.getByTestId('assistant-artifact-code').textContent(), /价格对比通过/)
        const afterBridgeState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterBridgeState.workbenchOpenCount, 0, '助理模式下 oc:open-workbench 不得打开右侧工作台')
        assert.equal(afterBridgeState.assistantEnabled, true)

        assert.deepEqual(errors, [])
      } finally {
        await context.close()
      }
    })

    await t.test('Phase 3A: WS 推帧即刷 + 执行中插话 + 统一待确认与浏览器内联接管不退助理模式 + 预算预警 confirm_light', async () => {
      inflightState = {
        ok: true,
        health: 'ok',
        runningCount: 1,
        needsUserCount: 0,
        unreadCompletedCount: 0,
        items: [{ ...baseRunningItem }],
        updatedAt: Date.now(),
      }
      pendingDecisionsState = []
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(8000)
        const errors = []
        page.on('pageerror', (e) => errors.push(e.message))

        await page.addInitScript(() => {
          localStorage.setItem('oc_v5_assistant_mode', '1')
        })
        await page.goto(`${baseUrl}/`)
        await page.getByTestId('assistant-status-capsule').waitFor()

        // 1. P0-1 WS 推帧立即刷新，拉出预算预警与平台待确认
        inflightState = buildPhase3AState()
        pendingDecisionsState = [
          {
            id: 'turn_permission:ask-skip',
            source: 'turn_permission',
            sourceId: 'ask-skip',
            sessionId: 'web-assistant-u3',
            title: '需要结构化回答',
            summary: 'ask_user 不应在横幅展示',
            riskLevel: 'low',
            status: 'pending',
            metadata: { requiresInteractiveAnswer: true },
            createdAt: new Date().toISOString(),
            expiresAt: null,
            allowedActions: ['deny'],
          },
          {
            id: 'connector_write:cw-3a',
            source: 'connector_write',
            sourceId: 'cw-3a',
            sessionId: 'web-assistant-u3',
            title: '写入飞书文档周报',
            summary: '确认发布到团队空间',
            riskLevel: 'medium',
            status: 'pending',
            metadata: {},
            createdAt: new Date().toISOString(),
            expiresAt: null,
            allowedActions: ['approve', 'deny'],
          },
          {
            id: 'browser_handoff:bh-3a',
            source: 'browser_handoff',
            sourceId: 'bh-3a',
            sessionId: 'web-assistant-u3',
            title: '登录航司官网完成验证',
            summary: '需要你输入短信验证码',
            riskLevel: 'high',
            status: 'pending',
            metadata: { url: 'https://airline.example/login', continuePrompt: '已登录，继续比价' },
            createdAt: new Date().toISOString(),
            expiresAt: null,
            allowedActions: ['approve', 'deny'],
          },
        ]
        await page.evaluate(() => window.__assistantHarness.emitInflightPush('confirmation'))

        // 2. P0-4 预算预警三按钮 + confirm_light
        const banner = page.getByTestId('assistant-confirmation-banner')
        await banner.waitFor()
        assert.equal(await banner.getAttribute('data-confirmation-kind'), 'budget')
        assert.match(await page.getByTestId('assistant-confirm-banner-count').textContent(), /共 3 项待确认/)
        await page.getByTestId('assistant-confirm-banner-light').click()
        assert.ok(
          apiLog.some(
            (c) =>
              c.path === '/api/assistant/confirmations/conf-budget-1/resolve' &&
              c.body === '{"action":"confirm_light"}',
          ),
          '点击轻量快速执行应发送 confirm_light',
        )

        // 3. P0-3 统一待确认横幅：先批准 connector_write，再点击 browser_handoff「接管浏览器」内联弹窗不退出助理模式
        await page.getByTestId('assistant-decision-banner-approve').waitFor()
        await page.getByTestId('assistant-decision-banner-approve').click()
        assert.ok(
          apiLog.some(
            (c) =>
              c.path === '/api/me/pending-decisions/connector_write%3Acw-3a/resolve' &&
              c.body.includes('"decision":"approve"'),
          ),
          '点击批准应调用 pending-decisions resolve',
        )

        await page.getByTestId('assistant-decision-banner-takeover').waitFor()
        assert.equal(await page.getByTestId('assistant-decision-banner-approve').count(), 0, 'browser_handoff 绝不得展示批准按钮')
        await page.getByTestId('assistant-decision-banner-takeover').click()
        await page.getByTestId('assistant-browser-takeover-modal').waitFor()
        const modalOpenState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(modalOpenState.assistantEnabled, true, '浏览器接管弹窗不得退出助理模式')
        assert.equal(modalOpenState.activeId, 'web-assistant-u3')
        assert.equal(modalOpenState.workbenchOpenCount, 0, '浏览器接管弹窗不得打开右侧工作台')
        assert.equal(modalOpenState.browserTakeoverOpen, true)

        // 模拟交还控制权完成：自动关闭弹窗、resolve 决策并刷新 inflight
        await page.evaluate(() => window.__assistantHarness.triggerBrowserHandback('bh-3a'))
        await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-browser-takeover-modal"]'))
        assert.ok(
          apiLog.some(
            (c) =>
              c.path === '/api/me/pending-decisions/browser_handoff%3Abh-3a/resolve' &&
              c.body.includes('"decision":"approve"'),
          ),
          '交还浏览器后应自动结算 browser_handoff 决策',
        )
        const afterTakeoverState = await page.evaluate(() => window.__assistantHarness.getState())
        assert.equal(afterTakeoverState.assistantEnabled, true)

        // 4. P0-2 抽屉内对运行中 worker 执行中插话（补充要求）
        await page.getByTestId('assistant-status-capsule').click()
        const dialog = page.getByRole('dialog', { name: '后台任务' })
        await dialog.waitFor()
        await dialog.getByTestId('assistant-steer-toggle-job-run-1').click()
        await dialog.getByTestId('assistant-steer-input-job-run-1').fill('优先筛选直飞航班')
        await dialog.getByTestId('assistant-steer-submit-job-run-1').click()
        await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-steer-box-job-run-1"]'))
        assert.ok(
          apiLog.some(
            (c) =>
              c.path === '/api/assistant/workers/job-run-1/steer' &&
              c.body.includes('优先筛选直飞航班'),
          ),
          '提交补充要求应调用 steer 端点',
        )
        assert.match(await dialog.getByTestId('assistant-task-row-job-run-1').textContent(), /优先筛选直飞航班/)
        assert.deepEqual(errors, [])
      } finally {
        await context.close()
      }
    })

    for (const width of [320, 375, 390, 1280]) {
      for (const theme of ['light', 'dark']) {
        await t.test(`响应式与主题 ${width}px (${theme}): 胶囊/确认横幅/预算三按钮/插话框/抽屉偏好/预览弹窗零溢出`, async () => {
          pendingDecisionsState = []
          // 1) 纯进行中态验证顶栏胶囊、耗时与副标题截断
          inflightState = {
            ...inflightState,
            runningCount: 1,
            needsUserCount: 0,
            unreadCompletedCount: 0,
            items: [baseRunningItem],
          }
          const isMobile = width < 640
          const context = await browser.newContext({
            viewport: { width, height: 844 },
            isMobile,
            hasTouch: isMobile,
          })
          try {
            const page = await context.newPage()
            page.setDefaultTimeout(15000)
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

            assert.ok(metrics.scrollWidth <= width + 1, `horizontal overflow at ${width}px (${theme}): ${metrics.scrollWidth}`)
            assert.ok(metrics.capsule && metrics.exitBtn, 'capsule and exit button must render')
            assert.ok(metrics.pillOverflow <= 1, `capsule pill overflow at ${width}px (${theme}): ${metrics.pillOverflow}`)
            assert.ok(metrics.exitBtnOverflow <= 1, `exitBtn overflow at ${width}px (${theme}): ${metrics.exitBtnOverflow}`)
            assert.ok(metrics.capsule.x >= -1 && metrics.capsule.right <= width + 1)
            assert.ok(metrics.exitBtn.x >= -1 && metrics.exitBtn.right <= width + 1)
            assert.ok(metrics.capsule.right <= metrics.exitBtn.x + 1)
            const minHeight = isMobile ? 43.5 : 31.5
            assert.ok(metrics.capsule.height >= minHeight)
            assert.ok(metrics.exitBtn.height >= minHeight)
            if (width < 360) assert.equal(metrics.elapsedWidth, 0)
            else assert.ok(metrics.elapsedWidth > 0)
            if (width < 390) assert.equal(metrics.subtitleWidth, 0)
            else assert.ok(metrics.subtitleWidth > 0)

            // 2) 切到 Phase 2B 完整态（确认横幅 + 重试 + 交付物 + 免打扰折叠区 + 预览 Modal）核零溢出
            inflightState = buildPhase2BState()
            prefsState = { ...prefsState, quietHoursEnabled: true }
            await page.evaluate(() => window.__assistantHarness.refreshInflight())
            await page.getByTestId('assistant-confirmation-banner').waitFor()

            const bannerMetrics = await page.evaluate(() => {
              const banner = document.querySelector('[data-testid="assistant-confirmation-banner"]')
              const confirmBtn = document.querySelector('[data-testid="assistant-confirm-banner-confirm"]')
              const cancelBtn = document.querySelector('[data-testid="assistant-confirm-banner-cancel"]')
              return {
                scrollWidth: document.documentElement.scrollWidth,
                bannerRight: banner?.getBoundingClientRect().right ?? 0,
                confirmH: confirmBtn?.getBoundingClientRect().height ?? 0,
                cancelH: cancelBtn?.getBoundingClientRect().height ?? 0,
              }
            })
            assert.ok(bannerMetrics.scrollWidth <= width + 1, `banner overflow at ${width}px (${theme})`)
            assert.ok(bannerMetrics.bannerRight <= width + 1)
            assert.ok(bannerMetrics.confirmH >= minHeight, `confirm btn too short at ${width}px: ${bannerMetrics.confirmH}`)
            assert.ok(bannerMetrics.cancelH >= minHeight, `cancel btn too short at ${width}px: ${bannerMetrics.cancelH}`)

            // 打开抽屉并展开免打扰设置面板，检查重试按钮与时间输入零溢出
            await page.getByTestId('assistant-status-capsule').click()
            const dialog = page.getByRole('dialog', { name: '后台任务' })
            await dialog.waitFor()
            const office = dialog.getByTestId('assistant-office')
            await office.getByRole('button', { name: /全天候托管/ }).click()
            await office.getByText('缺少可核实回执，不自动重发').waitFor()
            await office.getByText('拟定复查职责').click()
            assert.match(await office.getByLabel('长期职责').inputValue(), /AA-42/)
            const duration = office.getByRole('combobox', { name: '授权期限' })
            assert.equal(await duration.getAttribute('data-value'), '7')
            assert.match(await duration.innerText(), /7 天/)
            await office.getByText('取消', { exact: true }).click()
            await office.getByText('预览职责').click()
            assert.equal(await office.getByLabel('长期职责').inputValue(), '核查本周交付')
            await office.getByText('取消', { exact: true }).click()
            await office.getByRole('button', { name: '跟进到结果 AA-42' }).click()
            await office.getByRole('button', { name: '取消跟进 AA-42' }).waitFor()
            await office.getByText('新增职责').click()
            await office.getByLabel('托管方式').waitFor()
            const goal = office.getByLabel('长期职责')
            await goal.fill('核查本周交付')
            const overflow = await dialog.evaluate(el => el.scrollWidth - el.clientWidth)
            assert.ok(overflow <= 1, `duty editor overflow: ${overflow}`)
            const request = page.waitForRequest(req => req.url().endsWith('/api/assistant/office') && req.method() === 'PUT')
            await office.getByText('确认开启').click()
            assert.deepEqual((await request).postDataJSON(), {
              action: 'createLimited', goal: '核查本周交付', hours: 24, mode: 'normal', days: 7, daily: 1,
            })
            await office.getByText('暂停职责').waitFor()
            await office.getByText('暂停全部托管').click()
            await office.getByText('恢复职责').waitFor()
            await office.getByRole('button', { name: /全天候托管/ }).click()
            await dialog.getByTestId('assistant-prefs-toggle').click()
            await dialog.getByTestId('assistant-pref-quiet-start').waitFor()
            const drawerMetrics = await page.evaluate(() => {
              const popover = document.querySelector('[role="dialog"][aria-label="后台任务"]')
              const rect = popover?.getBoundingClientRect()
              return {
                scrollWidth: document.documentElement.scrollWidth,
                popoverOverflow: popover ? popover.scrollWidth - popover.clientWidth : 0,
                popoverRight: rect?.right ?? 0,
              }
            })
            assert.ok(drawerMetrics.scrollWidth <= width + 1, `drawer overflow at ${width}px (${theme})`)
            assert.ok(drawerMetrics.popoverOverflow <= 1, `popover inner overflow at ${width}px (${theme}): ${drawerMetrics.popoverOverflow}`)
            assert.ok(drawerMetrics.popoverRight <= width + 1)

            // 打开交付物预览 Modal 检查零溢出
            await dialog.getByTestId('assistant-artifact-pill-art-row-1').click()
            await page.getByTestId('assistant-artifact-markdown').waitFor()
            const modalMetrics = await page.evaluate(() => {
              const body = document.querySelector('[data-testid="assistant-artifact-modal-body"]')
              const rect = body?.getBoundingClientRect()
              return {
                scrollWidth: document.documentElement.scrollWidth,
                bodyRight: rect?.right ?? 0,
              }
            })
            assert.ok(modalMetrics.scrollWidth <= width + 1, `artifact modal overflow at ${width}px (${theme})`)
            assert.ok(modalMetrics.bodyRight <= width + 1)
            await page.keyboard.press('Escape')
            await page.waitForFunction(() => !document.querySelector('[data-testid="assistant-artifact-modal-body"]'))

            // 3) Phase 3A 预算三按钮横幅 + 执行中插话框在 320/375/390/1280px light/dark 零溢出
            inflightState = buildPhase3AState()
            await page.evaluate(() => window.__assistantHarness.emitInflightPush('confirmation'))
            await page.getByTestId('assistant-confirm-banner-light').waitFor()
            const budgetMetrics = await page.evaluate(() => {
              const banner = document.querySelector('[data-testid="assistant-confirmation-banner"]')
              const cancelBtn = document.querySelector('[data-testid="assistant-confirm-banner-cancel"]')
              const lightBtn = document.querySelector('[data-testid="assistant-confirm-banner-light"]')
              const confirmBtn = document.querySelector('[data-testid="assistant-confirm-banner-confirm"]')
              return {
                scrollWidth: document.documentElement.scrollWidth,
                bannerRight: banner?.getBoundingClientRect().right ?? 0,
                cancelH: cancelBtn?.getBoundingClientRect().height ?? 0,
                lightH: lightBtn?.getBoundingClientRect().height ?? 0,
                confirmH: confirmBtn?.getBoundingClientRect().height ?? 0,
              }
            })
            assert.ok(budgetMetrics.scrollWidth <= width + 1, `budget banner overflow at ${width}px (${theme})`)
            assert.ok(budgetMetrics.bannerRight <= width + 1)
            assert.ok(budgetMetrics.cancelH >= minHeight)
            assert.ok(budgetMetrics.lightH >= minHeight)
            assert.ok(budgetMetrics.confirmH >= minHeight)

            // 抽屉内展开插话框（补充要求），核查 264px 净宽零溢出
            if (!(await dialog.isVisible())) {
              await page.getByTestId('assistant-status-capsule').click()
              await dialog.waitFor()
            }
            await dialog.getByTestId('assistant-steer-toggle-job-run-1').click()
            await dialog.getByTestId('assistant-steer-input-job-run-1').waitFor()
            const steerMetrics = await page.evaluate(() => {
              const popover = document.querySelector('[role="dialog"][aria-label="后台任务"]')
              const box = document.querySelector('[data-testid="assistant-steer-box-job-run-1"]')
              const rect = box?.getBoundingClientRect()
              return {
                scrollWidth: document.documentElement.scrollWidth,
                popoverOverflow: popover ? popover.scrollWidth - popover.clientWidth : 0,
                boxRight: rect?.right ?? 0,
              }
            })
            assert.ok(steerMetrics.scrollWidth <= width + 1, `steer box page overflow at ${width}px (${theme})`)
            assert.ok(steerMetrics.popoverOverflow <= 1, `steer box popover overflow at ${width}px (${theme}): ${steerMetrics.popoverOverflow}`)
            assert.ok(steerMetrics.boxRight <= width + 1)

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
