import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'

import { formatApprovalDetail } from './approvalWindow.mjs'
import { parseOpenClaudeDeepLink } from './desktop-protocol.mjs'
import { redactSecrets } from './identity.mjs'
import { LOCAL_HOST_ORIGIN } from './ipc-contract.mjs'
import { isSafeExternalUrl } from './security-policy.mjs'

export { LOCAL_HOST_ORIGIN, formatApprovalDetail }
export const DESKTOP_APP_ID = 'chat.claudeai.clarvy'
export const LOCAL_HOST_PARTITION = 'persist:clarvy-local'
export const LOCAL_HOST_URL = `${LOCAL_HOST_ORIGIN}/index.html`
export const ENROLL_TTL_MS = 10 * 60 * 1000

export function enrollPlatformName(nodePlatform = process.platform) {
  if (nodePlatform === 'darwin') return 'macos'
  if (nodePlatform === 'linux') return 'sim'
  return 'windows'
}

const LOCAL_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>从简 · 本机工作区</title>
<style>
:root {
  color-scheme: light dark;
  font-family: "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
  --accent: #a5421c;
  --accent-fg: #ffffff;
  --accent-hover: #8d3716;
  --accent-soft: #f6ebe6;
  --canvas: #faf9f6;
  --surface: #ffffff;
  --surface-subtle: #f3f2ed;
  --surface-hover: #eceae4;
  --text: #18181b;
  --text-muted: #5c5a54;
  --text-faint: #6a6760;
  --border: rgba(28, 25, 23, 0.09);
  --border-strong: rgba(28, 25, 23, 0.16);
  --success: #156e42;
  --success-soft: rgba(21, 110, 66, 0.1);
  --warn: #9a5b13;
  --warn-soft: rgba(154, 91, 19, 0.12);
  --danger: #b4232c;
  --danger-soft: rgba(180, 35, 44, 0.1);
}
@media (prefers-color-scheme: dark) {
  :root {
    --accent: #df7e59;
    --accent-fg: #141416;
    --accent-hover: #ea9473;
    --accent-soft: rgba(223, 126, 89, 0.16);
    --canvas: #141416;
    --surface: #1b1b1f;
    --surface-subtle: #222227;
    --surface-hover: #29292f;
    --text: #f2f0ec;
    --text-muted: #9e9b95;
    --text-faint: #8e8b85;
    --border: rgba(242, 240, 236, 0.09);
    --border-strong: rgba(242, 240, 236, 0.16);
    --success: #42c282;
    --success-soft: rgba(66, 194, 130, 0.14);
    --warn: #e0a040;
    --warn-soft: rgba(224, 160, 64, 0.16);
    --danger: #f06e75;
    --danger-soft: rgba(240, 110, 117, 0.15);
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--canvas); color: var(--text); font-size: 13px; line-height: 1.5; }
main { max-width: 640px; margin: 0 auto; padding: 24px; display: flex; flex-direction: column; gap: 14px; }
header { display: flex; flex-direction: column; gap: 4px; }
.eyebrow { margin: 0; font-size: 10px; font-weight: 650; letter-spacing: 0.08em; text-transform: uppercase; color: var(--text-muted); }
h1 { margin: 0; font-size: 19px; font-weight: 650; letter-spacing: -0.015em; }
h2 { margin: 0 0 8px; font-size: 13px; font-weight: 650; }
.subtitle { margin: 0; color: var(--text-muted); font-size: 12px; }
.card { background: var(--surface); border: 1px solid var(--border-strong); border-radius: 14px; padding: 14px 16px; }
.card-danger { border-color: color-mix(in srgb, var(--danger) 40%, transparent); background: var(--danger-soft); }
.card-warn { border-color: color-mix(in srgb, var(--warn) 40%, transparent); background: var(--warn-soft); }
.badges { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
.badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; font-size: 11px; font-weight: 550; background: var(--surface-subtle); color: var(--text-muted); border: 1px solid var(--border); }
.badge-ok { background: var(--success-soft); color: var(--success); border-color: transparent; }
.badge-warn { background: var(--warn-soft); color: var(--warn); border-color: transparent; }
.badge-danger { background: var(--danger-soft); color: var(--danger); border-color: transparent; }
.badge-accent { background: var(--accent-soft); color: var(--accent); border-color: transparent; }
.status-line { margin: 4px 0 0; font-size: 12px; color: var(--text); }
.muted-line { margin: 2px 0 0; font-size: 12px; color: var(--text-muted); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
button { font: inherit; font-size: 12px; font-weight: 550; min-height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--border-strong); background: var(--surface-subtle); color: var(--text); cursor: pointer; transition: background 120ms ease; }
button:hover:not(:disabled) { background: var(--surface-hover); }
button:disabled { opacity: 0.52; cursor: not-allowed; }
.btn-primary { background: var(--accent); color: var(--accent-fg); border-color: transparent; }
.btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
.btn-danger { background: var(--danger-soft); color: var(--danger); border-color: color-mix(in srgb, var(--danger) 30%, transparent); }
.btn-small { min-height: 26px; padding: 0 8px; font-size: 11px; }
.workspace-list, .approval-queue { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.workspace-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: 9px; background: var(--surface-subtle); border: 1px solid var(--border); }
.workspace-item-invalid { background: var(--danger-soft); border-color: color-mix(in srgb, var(--danger) 42%, transparent); flex-wrap: wrap; }
.workspace-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.workspace-path { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.workspace-item-invalid .workspace-path { color: var(--danger); }
.workspace-error-hint { font-size: 11px; color: var(--danger); }
.workspace-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.remote-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.remote-row label { display: flex; flex-direction: column; gap: 2px; cursor: pointer; flex: 1; }
.remote-row strong { font-size: 13px; font-weight: 600; }
.remote-row input[type="checkbox"] { width: 18px; height: 18px; accent-color: var(--accent); cursor: pointer; flex-shrink: 0; }
.empty-hint { margin: 6px 0 0; font-size: 12px; color: var(--text-faint); }
.approval-detail { margin: 6px 0 10px; padding: 10px; border-radius: 9px; background: var(--surface); border: 1px solid var(--border); font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; white-space: pre-wrap; word-break: break-all; }
.approval-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-muted); margin-bottom: 6px; }
.approval-queue-item { padding: 10px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
.approval-queue-detail { margin: 0; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
button:focus-visible, summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
button { min-height: 36px; font-size: 13px; }
.card { border-color: var(--border); padding: 18px; }
header { gap: 5px; }
h1 { font-size: 23px; }
h2 { font-size: 14px; }
.summary { display: flex; align-items: center; gap: 14px; min-width: 0; }
.summary > div { min-width: 0; }
.summary h2 { margin: 0 0 3px; font-size: 16px; }
.symbol { display: grid; place-items: center; width: 44px; height: 44px; flex-shrink: 0; border-radius: 13px; background: var(--accent-soft); color: var(--accent); }
#connection-card:not([data-tone="ok"]) .connected-mark { display: none; }
[data-tone="ok"] .symbol { color: var(--success); background: var(--success-soft); }
[data-tone="warn"] .symbol { color: var(--warn); background: var(--warn-soft); }
#mode-status, #status, #host-error-message, #badge-profile { overflow-wrap: anywhere; }
#status:empty { display: none; }
#status { margin: 12px 0 0; color: var(--warn); }
#server-name { color: var(--text-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.steps { display: flex; gap: 8px; padding: 14px 0 0; margin: 16px 0 0; border-top: 1px solid var(--border); list-style: none; }
.steps li { flex: 1; font-size: 12px; color: var(--text-muted); display: flex; gap: 6px; align-items: center; }
.steps li::before { content: attr(data-index); font-size: 11px; display: grid; place-items: center; width: 19px; height: 19px; background: var(--surface-subtle); border-radius: 50%; }
.steps li[data-done="true"]::before { content: "✓"; color: var(--success); background: var(--success-soft); }
.folder-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.folder-head h2 { margin: 0; }
summary { cursor: pointer; font-weight: 550; color: var(--text-muted); }
details .badges { margin-top: 12px; }
details.card { background: transparent; border: 0; padding: 4px; }
@media (max-width: 480px) { main { padding: 16px; } .card { padding: 14px; } .steps { gap: 4px; } }
@media (prefers-reduced-motion: reduce) { button { transition: none; } }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <header>
    <span id="server-name">从简桌面版</span>
    <h1>本机工作区</h1>
    <p class="subtitle">让从简在这台电脑上处理文件和运行工具。网页端仍使用云端。</p>
  </header>

  <section class="card" id="connection-card" aria-label="设备连接">
    <div class="summary">
      <span class="symbol" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M12 17v3m-4 0h8"/><path class="connected-mark" d="M9 10l2 2 4-4"/>
        </svg>
      </span>
      <div role="status" aria-live="polite">
        <h2 id="connection-title">正在检查这台电脑…</h2>
        <p id="mode-status" class="muted-line"></p>
      </div>
    </div>
    <ol class="steps" aria-label="状态" hidden style="display:none">
      <li id="step-pair" data-index="1">确认设备</li>
      <li id="step-connect" data-index="2">连接本机</li>
      <li id="step-folder" data-index="3">授权目录</li>
    </ol>
    <div class="actions">
      <button id="rebind-device" class="btn-primary" type="button" hidden>重新绑定这台电脑</button>
      <button id="start-enroll" class="btn-primary" type="button" disabled>重试</button>
      <button id="fallback-cloud" type="button" hidden>暂停本机</button>
      <button id="refresh-local" type="button">刷新状态</button>
    </div>
    <p id="status" class="status-line" role="status"></p>
  </section>

  <section id="device-limit-card" class="card card-warn" hidden>
    <h2>已达到设备绑定上限</h2>
    <p id="device-limit-message" class="status-line">当前账号已绑定设备数达到上限。请在网页端「设置 → 设备管理」中选择不再使用的电脑解绑，再连接这台电脑。</p>
  </section>

  <section id="approval" class="card card-warn" hidden>
    <div class="approval-meta">
      <h2 id="approval-heading" style="margin:0">待审批操作</h2>
      <span id="approval-countdown"></span>
    </div>
    <p id="approval-detail" class="approval-detail"></p>
    <div class="actions" style="margin-top:8px">
      <button id="approve-op" class="btn-primary" type="button">允许</button>
      <button id="deny-op" class="btn-danger" type="button">拒绝</button>
    </div>
    <ul id="approval-queue" class="approval-queue" hidden></ul>
  </section>

  <section class="card" aria-label="已授权工作区">
    <div class="folder-head">
      <h2>项目文件夹</h2>
      <button id="choose-workspace" type="button">打开项目文件夹</button>
    </div>
    <p id="workspace-empty" class="empty-hint">选择一个项目文件夹。只授权需要处理的目录，不要选择整块磁盘。</p>
    <p id="workspace-invalid-banner" class="workspace-error-hint" style="margin:8px 0 0" hidden></p>
    <ul id="workspace-list" class="workspace-list"></ul>
    <p class="muted-line">移除授权不会删除电脑上的文件。</p>
  </section>

  <section class="card" aria-label="跨设备访问">
    <div class="remote-row">
      <label for="remote-access-toggle">
        <strong>允许同账号跨设备访问</strong>
        <span id="remote-access-hint" class="muted-line">关闭时仅限本机桌面端使用；开启后，你在网页端或其他设备登录同一账号时也可使用这台电脑。</span>
      </label>
      <input id="remote-access-toggle" type="checkbox">
    </div>
  </section>

  <details class="card">
    <summary>连接详情与排查</summary>
    <div class="badges">
      <span id="badge-profile" class="badge badge-accent"></span>
      <span id="badge-bootstrap" class="badge"></span>
      <span id="badge-pairing" class="badge"></span>
      <span id="badge-tunnel" class="badge"></span>
      <span id="badge-gateway" class="badge"></span>
    </div>
    <div id="host-error-banner" hidden><p id="host-error-message" class="status-line"></p></div>
    <p class="muted-line">本机作为执行环境，工具在这台电脑上运行，部分模型仅在云端可用。切回云端可使用全部模型。</p>
    <p class="muted-line">本机无需单独保存模型密钥，也无需手动安装引擎命令行工具。</p>
    <div class="actions">
      <button id="repair-device" type="button" hidden>重新授权</button>
      <button id="copy-diagnostics" type="button">复制诊断信息</button>
    </div>
  </details>
</main>
<script src="./local.mjs"></script>
</body>
</html>
`

const LOCAL_SCRIPT = `const status = document.getElementById('status')
const modeStatus = document.getElementById('mode-status')
const approvalSection = document.getElementById('approval')
const approvalHeading = document.getElementById('approval-heading')
const approvalCountdown = document.getElementById('approval-countdown')
const approvalDetail = document.getElementById('approval-detail')
const approvalQueueEl = document.getElementById('approval-queue')
const startEnrollButton = document.getElementById('start-enroll')
const rebindDeviceButton = document.getElementById('rebind-device')
const remoteAccessToggle = document.getElementById('remote-access-toggle')
const copyDiagnosticsButton = document.getElementById('copy-diagnostics')
const workspaceListEl = document.getElementById('workspace-list')
const workspaceEmptyEl = document.getElementById('workspace-empty')
const workspaceInvalidBanner = document.getElementById('workspace-invalid-banner')
const hostErrorBanner = document.getElementById('host-error-banner')
const hostErrorMessage = document.getElementById('host-error-message')
const deviceLimitCard = document.getElementById('device-limit-card')
const badgeProfile = document.getElementById('badge-profile')
const badgeBootstrap = document.getElementById('badge-bootstrap')
const badgePairing = document.getElementById('badge-pairing')
const badgeTunnel = document.getElementById('badge-tunnel')
const badgeGateway = document.getElementById('badge-gateway')
const invoke = (payload) => window.clarvyLocalHost?.invoke(payload)

const pendingQueue = new Map()
let currentOpId = null
let countdownTimer = null

function formatApprovalDetail(summary) {
  const tool = String((summary && summary.tool) || '')
  const command = String((summary && summary.command) || '')
  const workspaceRoot = String((summary && summary.workspaceRoot) || '')
  return '工具：' + tool + '\\n命令：' + command + '\\n工作区：' + workspaceRoot
}

function setBadge(el, text, variant) {
  if (!el) return
  el.textContent = text
  el.className = 'badge' + (variant ? ' badge-' + variant : '')
}

function pruneExpiredApprovals() {
  const now = Date.now()
  for (const [opId, item] of pendingQueue.entries()) {
    if (item.deadlineAt > 0 && now >= item.deadlineAt) {
      pendingQueue.delete(opId)
    }
  }
}

function renderApprovals() {
  pruneExpiredApprovals()
  const items = Array.from(pendingQueue.values())
  if (items.length === 0) {
    currentOpId = null
    if (approvalSection) approvalSection.hidden = true
    if (approvalDetail) approvalDetail.textContent = ''
    if (approvalCountdown) approvalCountdown.textContent = ''
    if (approvalQueueEl) {
      approvalQueueEl.hidden = true
      approvalQueueEl.replaceChildren()
    }
    if (countdownTimer) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
    return
  }

  const head = items[0]
  currentOpId = head.opId
  if (approvalHeading) {
    approvalHeading.textContent = items.length > 1
      ? ('待审批操作（共 ' + items.length + ' 项）')
      : '待审批操作'
  }
  if (approvalDetail) approvalDetail.textContent = formatApprovalDetail(head.summary || {})
  if (approvalCountdown) {
    const remainSec = head.deadlineAt > 0 ? Math.max(0, Math.ceil((head.deadlineAt - Date.now()) / 1000)) : 0
    approvalCountdown.textContent = remainSec > 0 ? ('剩余 ' + remainSec + 's') : ''
  }
  if (approvalSection) approvalSection.hidden = false

  if (approvalQueueEl) {
    approvalQueueEl.replaceChildren()
    const tail = items.slice(1)
    approvalQueueEl.hidden = tail.length === 0
    for (const entry of tail) {
      const li = document.createElement('li')
      li.className = 'approval-queue-item'
      const detail = document.createElement('p')
      detail.className = 'approval-queue-detail'
      detail.textContent = formatApprovalDetail(entry.summary || {})
      const row = document.createElement('div')
      row.className = 'actions'
      row.style.marginTop = '0'
      const allowBtn = document.createElement('button')
      allowBtn.type = 'button'
      allowBtn.className = 'btn-primary btn-small'
      allowBtn.textContent = '允许'
      allowBtn.addEventListener('click', () => {
        void resolveApproval(entry.opId, true)
      })
      const denyBtn = document.createElement('button')
      denyBtn.type = 'button'
      denyBtn.className = 'btn-danger btn-small'
      denyBtn.textContent = '拒绝'
      denyBtn.addEventListener('click', () => {
        void resolveApproval(entry.opId, false)
      })
      row.append(allowBtn, denyBtn)
      li.append(detail, row)
      approvalQueueEl.append(li)
    }
  }

  if (!countdownTimer) {
    countdownTimer = setInterval(renderApprovals, 1000)
  }
}

function enqueueApproval(payload) {
  if (!payload || typeof payload.opId !== 'string' || payload.opId.length === 0) return
  pendingQueue.set(payload.opId, {
    opId: payload.opId,
    summary: payload.summary || {},
    deadlineAt: Number(payload.deadlineAt) || (Date.now() + 120000),
  })
  renderApprovals()
}

async function resolveApproval(opId, allow) {
  if (!opId) return
  try {
    await invoke({ type: allow ? 'approve-op' : 'deny-op', id: opId })
  } catch {
    /* */
  }
  pendingQueue.delete(opId)
  renderApprovals()
  void refreshStatus()
}

function friendlyWorkspaceError(codeOrMessage) {
  const raw = String(codeOrMessage || '').trim()
  if (!raw) return '操作未完成，请稍后重试。'
  const map = {
    'login-required': '请先完成登录和本机初始化，再选择项目文件夹。',
    'profile-changed': '服务器已切换，请重新操作。',
    'workspace-failed': '更新项目文件夹失败，请稍后重试。',
    'invalid-path': '路径无效，请选择电脑上的具体文件夹。',
    busy: '本机正在处理中，请稍候再试。',
    'not-implemented': '当前环境不支持此操作。',
  }
  return map[raw] || raw
}

function friendlyHostError(hostErr) {
  if (!hostErr) return ''
  const code = String(hostErr.code || '').toUpperCase()
  const msg = String(hostErr.message || '').trim()
  if (code === 'PROJECT_MOVED') {
    return msg || '已授权的项目文件夹已移动或无法访问，请在下方重新选择位置或移除。'
  }
  if (code === 'HOST_RESTART_LIMIT') {
    return '本机服务多次异常退出，请重试连接；如仍失败请复制诊断信息联系支持。'
  }
  if (code === 'HOST_START_FAILED') {
    return '本机服务启动失败，请检查网络连接或重试连接。'
  }
  if (code === 'LOCAL_SETUP' && msg) return msg
  if (/[\u4e00-\u9fa5]/.test(msg)) return msg
  return '本机服务连接遇到问题，请稍后重试；如需排查可复制诊断信息。'
}

function renderWorkspaces(roots, workspaceItems) {
  if (!workspaceListEl || !workspaceEmptyEl) return
  const items = Array.isArray(workspaceItems) && workspaceItems.length > 0
    ? workspaceItems
    : (Array.isArray(roots) ? roots.map((p) => ({ path: String(p), valid: true, message: '' })) : [])
  workspaceListEl.replaceChildren()
  workspaceEmptyEl.hidden = items.length > 0
  const invalidCount = items.filter((item) => item && item.valid === false).length
  if (workspaceInvalidBanner) {
    if (invalidCount > 0) {
      workspaceInvalidBanner.hidden = false
      workspaceInvalidBanner.textContent = items.length > invalidCount
        ? ('有 ' + invalidCount + ' 个文件夹暂时无法访问（已跳过，其余文件夹正常可用）。可重新选择位置或移除。')
        : '所有已授权文件夹均无法访问，请重新选择位置或移除后添加新文件夹。'
    } else {
      workspaceInvalidBanner.hidden = true
      workspaceInvalidBanner.textContent = ''
    }
  }
  for (const item of items) {
    const rootPath = String(item?.path || '')
    if (!rootPath) continue
    const invalid = item?.valid === false
    const li = document.createElement('li')
    li.className = 'workspace-item' + (invalid ? ' workspace-item-invalid' : '')
    const mainCol = document.createElement('div')
    mainCol.className = 'workspace-main'
    const span = document.createElement('span')
    span.className = 'workspace-path'
    span.title = rootPath
    span.textContent = rootPath
    mainCol.append(span)
    if (invalid) {
      const hint = document.createElement('span')
      hint.className = 'workspace-error-hint'
      hint.textContent = item.message || '文件夹不存在或无法访问'
      mainCol.append(hint)
    }
    const actionsRow = document.createElement('div')
    actionsRow.className = 'workspace-actions'
    if (invalid) {
      const relocateBtn = document.createElement('button')
      relocateBtn.type = 'button'
      relocateBtn.className = 'btn-small btn-primary'
      relocateBtn.textContent = '重新选择位置'
      relocateBtn.setAttribute('aria-label', '重新选择位置：' + rootPath)
      relocateBtn.addEventListener('click', async () => {
        relocateBtn.disabled = true
        try {
          const res = await invoke({ type: 'relocate-workspace', path: rootPath })
          if (res?.ok) {
            status.textContent = '已更新项目文件夹位置。'
          } else if (res?.error !== 'cancelled') {
            status.textContent = friendlyWorkspaceError(res?.message || res?.error)
          }
        } catch {
          status.textContent = '重新选择位置失败，请稍后重试。'
        } finally {
          relocateBtn.disabled = false
          void refreshStatus()
        }
      })
      actionsRow.append(relocateBtn)
    }
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'btn-small' + (invalid ? ' btn-danger' : '')
    removeBtn.textContent = '移除'
    removeBtn.setAttribute('aria-label', '移除授权：' + rootPath)
    removeBtn.addEventListener('click', async () => {
      removeBtn.disabled = true
      try {
        const res = await invoke({ type: 'remove-workspace', path: rootPath })
        if (res?.ok) {
          status.textContent = ''
          renderWorkspaces(res.roots, res.workspaceItems)
        } else {
          status.textContent = friendlyWorkspaceError(res?.message || res?.error)
        }
      } catch {
        status.textContent = '移除工作区失败，请稍后重试。'
      } finally {
        removeBtn.disabled = false
        void refreshStatus()
      }
    })
    actionsRow.append(removeBtn)
    li.append(mainCol, actionsRow)
    workspaceListEl.append(li)
  }
}

function tunnelBadgeText(tunnel) {
  if (tunnel === 'registered') return ['本机连接：已连接', 'ok']
  if (tunnel === 'connecting') return ['本机连接：连接中', 'warn']
  if (tunnel === 'degraded') return ['本机连接：连接不稳定', 'warn']
  return ['本机连接：未连接', '']
}

let lastStatus = null
let lastNativeState = null
let busy = false
let generation = 0
const cloudButton = document.getElementById('fallback-cloud')
const repairButton = document.getElementById('repair-device')

function showConnection(st) {
  const paired = st.hasIdentity === true
  const online = paired && st.tunnelState === 'registered' && st.gatewayState?.running === true &&
    !st.gatewayState.degraded && !st.gatewayState.error && !st.hostError && !st.bootstrapDisabled
  const folder = Boolean(st.workspaces?.length)
  const waiting = st.phase === 'awaiting-callback' && !st.lastEnrollError
  const connecting = paired && !st.hostError && !st.gatewayState?.degraded && !st.gatewayState?.error &&
    (st.tunnelState === 'connecting' || (st.tunnelState === 'registered' && !st.gatewayState?.running))
  let title = '首次设置'
  let detail = '先在浏览器确认设备，再选择允许访问的文件夹。'
  let tone = ''
  const pinChanged = st.bootstrapPinChanged === true
  if (st.restoringIdentity) {
    title = '正在检查配对状态…'
    detail = '正在验证这台电脑之前的配对记录。'
  } else if (pinChanged) {
    title = '需要重新绑定这台电脑'
    detail = st.bootstrapMessage || '服务器安全设置已更新，需要重新绑定这台电脑才能继续使用本机工作区。'
    tone = 'warn'
  } else if (st.bootstrapDisabled) {
    title = '本机工作区暂不可用'
    detail = st.bootstrapMessage || '当前服务器暂未开放本机工作区，你可以继续使用云端。'
    tone = 'warn'
  } else if (st.routingError) {
    title = '执行环境未切换'
    detail = '未收到服务器确认。请在聊天输入框旁检查执行环境，或重试切换。'
    tone = 'warn'
  } else if (waiting) {
    title = '请在浏览器中确认设备'
    detail = '授权后会自动连接。未打开浏览器？请重新发起配对。'
  } else if (st.lastEnrollError || st.hostError || st.gatewayState?.error || st.gatewayState?.degraded) {
    title = st.hostError?.code === 'PROJECT_MOVED' ? '项目文件夹无法访问'
      : st.lastEnrollError ? '设备配对未完成' : '本机连接中断'
    detail = st.hostError ? friendlyHostError(st.hostError) : '连接遇到问题，请重试或在下方复制诊断信息。'
    tone = 'warn'
  } else if (online) {
    title = folder ? '本机已连接' : '已连接，下一步授权目录'
    detail = folder ? '在聊天输入框旁选择本机，即可在授权目录中工作。' : '添加项目文件夹，让从简知道可以在哪里工作。'
    tone = 'ok'
  } else if (connecting) {
    title = '正在连接本机…'
    detail = '正在启动本机服务并连接服务器。'
  } else if (paired) {
    title = '设备已配对，尚未连接'
    detail = '可以直接重新连接，无需再次授权设备。'
  }
  if (st.nativeState) {
    const state = st.nativeState
    if (pinChanged) {
      title = '需要重新绑定这台电脑'
      detail = st.bootstrapMessage || '服务器安全设置已更新，需要重新绑定这台电脑才能继续使用本机工作区。'
      tone = 'warn'
    } else {
      const hostCode = st.hostError?.code
      title = !st.signedIn ? '登录后即可使用本机'
        : (state === 'failed' && hostCode === 'PROJECT_MOVED') ? '项目文件夹无法访问'
        : ({
          starting: '正在准备本机…', ready: '本机就绪', folder: '打开项目开始工作', paused: '本机已暂停',
          failed: '本机暂未连接', limit: '设备已达上限', revoked: '设备授权已撤销', unavailable: '本机暂不可用',
        })[state] || '暂时无法连接'
      detail = !st.signedIn ? '请先登录桌面端，已登录可点重试。'
        : state === 'ready'
          ? (st.remoteEnabled ? '已允许同账号跨设备访问这台电脑。' : '仅限这台电脑访问已授权的项目文件夹。')
        : state === 'folder' ? '选择项目文件夹，即表示允许从简在该目录内工作。'
        : state === 'starting' ? '本机正在启动，不会将消息切到云端。'
        : state === 'paused' ? '重新启用后可继续在这台电脑工作。'
        : state === 'limit' ? '当前账号绑定设备已达上限，请在设备管理中移除不常用设备后重试。'
        : state === 'revoked' ? '这台电脑的授权已撤销，点击下方「重新授权」即可恢复。'
        : state === 'unavailable' ? (st.bootstrapMessage || '当前服务器暂未开放本机工作区，你可以继续使用云端。')
        : st.hostError ? friendlyHostError(st.hostError)
        : '本机服务暂时未能连上，请稍后重试。'
      tone = state === 'ready' ? 'ok' : ['folder','starting','paused'].includes(state) ? '' : 'warn'
    }
  }
  document.getElementById('server-name').textContent = '从简桌面版' + (st.activeProfileName ? ' · ' + st.activeProfileName : '')
  document.getElementById('connection-card').dataset.tone = tone
  document.getElementById('connection-title').textContent = title
  modeStatus.textContent = detail
  for (const [id, done] of [['pair', paired], ['connect', online], ['folder', folder]]) {
    const step = document.getElementById('step-' + id)
    step.dataset.done = String(done)
    step.setAttribute('aria-label', step.textContent + (done ? '，已完成' : '，未完成'))
  }
  if (rebindDeviceButton) {
    rebindDeviceButton.hidden = !pinChanged
    rebindDeviceButton.disabled = busy
  }
  startEnrollButton.hidden = pinChanged || (online && !st.routingError) || st.bootstrapDisabled
  startEnrollButton.disabled = busy || connecting || Boolean(st.restoringIdentity)
  startEnrollButton.textContent = waiting ? '重新打开浏览器' : connecting ? '连接中…' : paired ? '重新连接' : '连接这台电脑'
  cloudButton.hidden = !paired || pinChanged
  cloudButton.disabled = busy
  repairButton.hidden = !paired || st.bootstrapDisabled || online
  repairButton.disabled = busy
  if (st.nativeState) {
    const state = st.nativeState
    startEnrollButton.hidden = pinChanged || st.bootstrapDisabled || ['ready', 'folder', 'revoked', 'limit'].includes(state)
    startEnrollButton.disabled = busy || (state === 'starting' && st.signedIn)
    startEnrollButton.textContent = state === 'paused' ? '启用本机' : '重试'
    cloudButton.hidden = !paired || pinChanged || state === 'paused' || state === 'folder'
    repairButton.hidden = pinChanged || state !== 'revoked'
    document.getElementById('choose-workspace').disabled = !paired || pinChanged || state === 'starting'
  }
  if (remoteAccessToggle) {
    remoteAccessToggle.checked = st.remoteEnabled === true
    remoteAccessToggle.disabled = busy || !paired || pinChanged || st.bootstrapDisabled
  }
  document.getElementById('choose-workspace').classList.toggle('btn-primary', !pinChanged && (st.nativeState === 'folder' || (online && !folder)))
}

function applyStatus(st) {
  if (!st || typeof st !== 'object') return

  const profileLabel = st.activeProfileName || st.activeProfileId || 'prod'
  const profileOrigin = st.activeOrigin ? (' · ' + st.activeOrigin) : ''
  setBadge(badgeProfile, '实例：' + profileLabel + profileOrigin, 'accent')

  if (lastNativeState !== st.nativeState || lastStatus &&
      (lastStatus.tunnelState !== st.tunnelState || lastStatus.phase !== st.phase)) status.textContent = ''
  lastNativeState = st.nativeState
  lastStatus = st
  setBadge(badgeBootstrap, st.bootstrapDisabled ? '服务：未开放' : st.bootstrapReady ? '服务：可用' : '服务：待确认', st.bootstrapReady ? 'ok' : 'warn')
  setBadge(badgePairing, st.hasIdentity ? '设备：已配对' : '设备：未配对', st.hasIdentity ? 'ok' : '')
  showConnection(st)

  const [tText, tVariant] = tunnelBadgeText(st.tunnelState)
  setBadge(badgeTunnel, tText, tVariant)

  const gw = st.gatewayState
  if (gw && gw.running) {
    setBadge(badgeGateway, '本机服务：运行中', gw.degraded ? 'warn' : 'ok')
  } else if (gw && gw.error) {
    setBadge(badgeGateway, '本机服务：异常', 'danger')
  } else {
    setBadge(badgeGateway, '本机服务：未启动', '')
  }

  if (Array.isArray(st.pendingApprovalsList)) {
    pendingQueue.clear()
    for (const item of st.pendingApprovalsList) {
      if (item && typeof item.opId === 'string') {
        pendingQueue.set(item.opId, {
          opId: item.opId,
          summary: item.summary || {},
          deadlineAt: Number(item.deadlineAt) || (Date.now() + 120000),
        })
      }
    }
    renderApprovals()
  }

  if (Array.isArray(st.workspaces) || Array.isArray(st.workspaceItems)) {
    renderWorkspaces(st.workspaces, st.workspaceItems)
  }

  const hostErr = st.hostError
  if (hostErrorBanner && hostErrorMessage) {
    if (hostErr && (hostErr.message || hostErr.code)) {
      hostErrorBanner.hidden = false
      hostErrorMessage.textContent = friendlyHostError(hostErr)
    } else {
      hostErrorBanner.hidden = true
      hostErrorMessage.textContent = ''
    }
  }

  if (deviceLimitCard) {
    deviceLimitCard.hidden = st.lastEnrollError !== 'DEVICE_LIMIT'
  }
}

async function refreshStatus() {
  const request = ++generation
  try {
    const result = await invoke({ type: 'get-status' })
    if (request !== generation) return
    if (!result?.ok || !result.status) throw new Error()
    applyStatus(result.status)
  } catch {
    if (request !== generation) return
    document.getElementById('connection-title').textContent = '无法读取设备状态'
    modeStatus.textContent = '请刷新状态，或重新打开本机工作区。'
  }
}

async function deviceAction(type) {
  if (busy) return
  busy = true
  status.textContent = ''
  if (lastStatus) showConnection(lastStatus)
  try {
    const result = await invoke({ type })
    if (!result?.ok) {
      if (result?.error === 'DEVICE_LIMIT') deviceLimitCard.hidden = false
      status.textContent = result?.reason === 'cooldown' ? '请稍等 ' + Math.ceil(result.retryAfterMs / 1000) + ' 秒再连接。'
        : result?.error === 'routing-failed' ? '本机服务已停止，请在聊天页确认是否切回云端。'
        : result?.message || '操作未完成，请稍后重试。'
    } else if (type === 'fallback-cloud' && (!lastStatus?.nativeState || lastStatus.nativeState === 'paused')) {
      status.textContent = '已暂停本机服务，目录授权保留。请在对话中选择云端。'
    }
  } catch {
    status.textContent = '操作未完成，请重试。'
  } finally {
    busy = false
    if (lastStatus) showConnection(lastStatus)
    void refreshStatus()
  }
}

startEnrollButton.addEventListener('click', () => deviceAction(lastStatus?.hasIdentity && lastStatus.phase !== 'awaiting-callback' ? 'connect-local' : 'start-enroll'))
rebindDeviceButton?.addEventListener('click', () => deviceAction('rebind-device'))
repairButton.addEventListener('click', () => deviceAction('start-enroll'))
cloudButton.addEventListener('click', () => deviceAction('fallback-cloud'))
remoteAccessToggle?.addEventListener('change', async () => {
  if (busy) return
  const enabled = remoteAccessToggle.checked === true
  busy = true
  remoteAccessToggle.disabled = true
  status.textContent = ''
  try {
    const result = await invoke({ type: 'set-remote-access', enabled })
    if (!result?.ok) {
      remoteAccessToggle.checked = !enabled
      status.textContent = result?.message || '切换跨设备访问失败，请稍后重试。'
    } else {
      status.textContent = enabled ? '已开启跨设备访问。' : '已关闭跨设备访问，仅限本机使用。'
    }
  } catch {
    remoteAccessToggle.checked = !enabled
    status.textContent = '切换跨设备访问失败，请稍后重试。'
  } finally {
    busy = false
    void refreshStatus()
  }
})
copyDiagnosticsButton?.addEventListener('click', async () => {
  copyDiagnosticsButton.disabled = true
  try {
    const res = await invoke({ type: 'copy-diagnostics' })
    status.textContent = res?.ok ? '已复制诊断信息到剪贴板。' : '复制诊断信息失败，请重试。'
  } catch {
    status.textContent = '复制诊断信息失败，请重试。'
  } finally {
    copyDiagnosticsButton.disabled = false
  }
})
document.getElementById('refresh-local').addEventListener('click', () => {
  status.textContent = ''
  void refreshStatus()
})

document.getElementById('choose-workspace')?.addEventListener('click', async () => {
  try {
    const result = await invoke({ type: 'choose-workspace' })
    if (result?.ok) {
      status.textContent = ''
      if (Array.isArray(result.roots) || Array.isArray(result.workspaceItems)) {
        renderWorkspaces(result.roots, result.workspaceItems)
      }
    } else if (result?.error === 'cancelled') {
      status.textContent = ''
    } else {
      status.textContent = friendlyWorkspaceError(result?.message || result?.error)
    }
  } catch {
    status.textContent = '选择工作区失败，请稍后重试。'
  }
  void refreshStatus()
})

document.getElementById('approve-op')?.addEventListener('click', async () => {
  if (!currentOpId) return
  await resolveApproval(currentOpId, true)
})

document.getElementById('deny-op')?.addEventListener('click', async () => {
  if (!currentOpId) return
  await resolveApproval(currentOpId, false)
})

window.clarvyLocalHost?.onApprovalPending?.(enqueueApproval)
window.clarvyLocalHost?.onStatusChange?.(st => { generation++; applyStatus(st) })
document.addEventListener('dragover', (event) => {
  event.preventDefault()
})
document.addEventListener('drop', async (event) => {
  event.preventDefault()
  const files = event.dataTransfer?.files
  if (!files || files.length === 0) return
  const first = files[0]
  const droppedPath = window.clarvyLocalHost?.getPathForFile?.(first) || ''
  if (!droppedPath) return
  try {
    const result = await invoke({ type: 'set-workspace', path: droppedPath })
    if (result?.ok) {
      status.textContent = result.restartDeferred
        ? '已授权该文件夹，将在当前任务空闲时自动应用。'
        : '已添加项目文件夹授权。'
      if (Array.isArray(result.roots) || Array.isArray(result.workspaceItems)) {
        renderWorkspaces(result.roots, result.workspaceItems)
      }
    } else {
      status.textContent = friendlyWorkspaceError(result?.message || result?.error)
    }
  } catch {
    status.textContent = '添加项目文件夹失败，请稍后重试。'
  }
  void refreshStatus()
})
void refreshStatus()
`

const LOCAL_ASSETS = new Map([
  ['/', Object.freeze({ mime: 'text/html; charset=utf-8', body: LOCAL_INDEX_HTML })],
  ['/index.html', Object.freeze({ mime: 'text/html; charset=utf-8', body: LOCAL_INDEX_HTML })],
  ['/local.mjs', Object.freeze({ mime: 'text/javascript; charset=utf-8', body: LOCAL_SCRIPT })],
])

const LOCAL_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
})

function plainResponse(status, body, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      ...LOCAL_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      ...extraHeaders,
    },
  })
}

export function generatePkceVerifier() {
  return randomBytes(48).toString('base64url')
}

export function pkceChallengeS256(verifier) {
  if (typeof verifier !== 'string' || verifier.length < 43 || verifier.length > 128) {
    throw new TypeError('invalid pkce verifier')
  }
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

export function resolveLocalHostAsset(requestUrl) {
  if (typeof requestUrl !== 'string' || requestUrl.length === 0 || requestUrl !== requestUrl.trim()) {
    return null
  }
  let parsed
  try {
    parsed = new URL(requestUrl)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'app:' ||
    parsed.hostname !== 'clarvy-local' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null
  }
  const pathname = parsed.pathname || '/'
  if (pathname.includes('//') || pathname.includes('\\') || pathname.includes('%')) return null
  if (pathname.split('/').some((segment) => segment === '.' || segment === '..')) return null
  return LOCAL_ASSETS.get(pathname) ?? null
}

export function createLocalHostResponse(request) {
  if (!request || request.method !== 'GET') {
    return plainResponse(405, 'Method Not Allowed', { Allow: 'GET' })
  }
  const asset = resolveLocalHostAsset(request.url)
  if (!asset) return plainResponse(404, 'Not Found')
  return new Response(asset.body, {
    status: 200,
    headers: {
      ...LOCAL_HEADERS,
      'Content-Type': asset.mime,
    },
  })
}

export function registerLocalHostProtocol(protocolModule) {
  if (!protocolModule || typeof protocolModule.handle !== 'function') {
    throw new TypeError('Electron protocol.handle is required')
  }
  const handler = (request) => createLocalHostResponse(request)
  protocolModule.handle('app', handler)
  return handler
}

async function readJsonResponse(response) {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    return { error: { code: 'INVALID_JSON', message: 'non-json response' } }
  }
}

export function createEnrollmentController({
  origin = 'https://claudeai.chat',
  getOrigin,
  appId = DESKTOP_APP_ID,
  platform = enrollPlatformName(),
  publicName,
  fetchImpl = globalThis.fetch,
  identityStore,
  openExternal = () => {},
  now = () => Date.now(),
  audit = () => {},
} = {}) {
  if (!identityStore || typeof identityStore.save !== 'function') {
    throw new TypeError('identityStore.save is required')
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('fetchImpl is required')
  }

  let currentOrigin = String(origin || 'https://claudeai.chat').replace(/\/$/, '')
  let inFlight = null
  let phase = 'idle'
  let hasIdentity = false
  let enrolledDeviceId = null
  let lastErrorCode = null

  function resolveOrigin() {
    const resolved = typeof getOrigin === 'function' ? getOrigin() : currentOrigin
    return String(resolved || currentOrigin).replace(/\/$/, '')
  }

  function emit(event, fields = {}) {
    try {
      audit(event, redactSecrets(fields))
    } catch {
      audit(event)
    }
  }

  async function postJson(pathname, body) {
    const targetOrigin = resolveOrigin()
    const response = await fetchImpl(`${targetOrigin}${pathname}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    const json = await readJsonResponse(response)
    if (!response.ok) {
      const error = new Error(json?.error?.message || `http ${response.status}`)
      error.status = response.status
      error.code = json?.error?.code || 'HTTP_ERROR'
      throw error
    }
    return json
  }

  return {
    setOrigin(nextOrigin) {
      if (typeof nextOrigin === 'string' && nextOrigin.trim().length > 0) {
        currentOrigin = nextOrigin.trim().replace(/\/$/, '')
        inFlight = null
      }
    },

    getOrigin() {
      return resolveOrigin()
    },

    markExistingIdentity(record) {
      if (record && typeof record === 'object') {
        hasIdentity = true
        enrolledDeviceId = typeof record.deviceId === 'string' ? record.deviceId : enrolledDeviceId
        if (phase === 'idle') phase = 'enrolled'
      } else {
        hasIdentity = false
        enrolledDeviceId = null
      }
    },

    getStatus() {
      return {
        phase,
        hasIdentity,
        deviceId: enrolledDeviceId,
        enrollmentId: inFlight?.enrollmentId ?? null,
        lastEnrollError: lastErrorCode,
        origin: resolveOrigin(),
      }
    },

    async start() {
      const verifier = generatePkceVerifier()
      const pkce_challenge = pkceChallengeS256(verifier)
      const name = String(publicName ?? os.hostname() ?? 'Clarvy').slice(0, 128)
      lastErrorCode = null
      try {
        const json = await postJson('/api/desktop/enroll/start', {
          pkce_challenge,
          app_id: appId,
          public_name: name,
          platform,
        })
        const enrollmentId = typeof json.enrollment_id === 'string' ? json.enrollment_id : ''
        const authUrl = typeof json.auth_url === 'string' ? json.auth_url : ''
        if (!enrollmentId || !authUrl) {
          throw new Error('invalid enroll start response')
        }
        if (!isSafeExternalUrl(authUrl, { allowMailto: false })) {
          const error = new Error('invalid enroll auth_url')
          error.code = 'INVALID_AUTH_URL'
          throw error
        }
        const expiresAt = Date.parse(json.expires_at) || now() + ENROLL_TTL_MS
        inFlight = { enrollmentId, verifier, expiresAt }
        phase = 'awaiting-callback'
        emit('enroll_start', { enrollmentId })
        openExternal(authUrl)
        return { enrollmentId, authUrl, expiresAt }
      } catch (error) {
        lastErrorCode = error?.code || 'HTTP_ERROR'
        throw error
      }
    },

    async handleCallback(parsed) {
      if (!parsed || parsed.action !== 'enroll-callback') {
        emit('enroll_callback_ignored', { reason: parsed?.reason || 'not-enroll' })
        return { ok: false, reason: parsed?.reason || 'not-enroll' }
      }
      if (!inFlight) {
        emit('enroll_callback_ignored', { reason: 'no-inflight' })
        return { ok: false, reason: 'no-inflight' }
      }
      if (parsed.enrollmentId !== inFlight.enrollmentId) {
        emit('enroll_callback_ignored', { reason: 'id-mismatch' })
        return { ok: false, reason: 'id-mismatch' }
      }
      if (now() > inFlight.expiresAt) {
        emit('enroll_callback_ignored', { reason: 'expired' })
        inFlight = null
        phase = 'error'
        return { ok: false, reason: 'expired' }
      }

      const { enrollmentId, verifier } = inFlight
      try {
        const json = await postJson('/api/desktop/enroll/finish', {
          enrollment_id: enrollmentId,
          code: parsed.code,
          pkce_verifier: verifier,
        })
        await identityStore.save({
          deviceId: json.deviceId,
          containerId: json.containerId,
          device_cert: json.device_cert,
          device_key: json.device_key,
          device_credential: json.device_credential,
        })
        inFlight = null
        phase = 'enrolled'
        hasIdentity = true
        enrolledDeviceId = json.deviceId
        lastErrorCode = null
        emit('enroll_finish', { deviceId: json.deviceId, containerId: json.containerId })
        return { ok: true, deviceId: json.deviceId, containerId: json.containerId }
      } catch (error) {
        lastErrorCode = error.code || 'http'
        emit('enroll_finish_failed', { reason: error.code || 'http' })
        if (error.status === 409) {
          inFlight = null
          phase = 'error'
        }
        return { ok: false, reason: error.code || 'http' }
      }
    },

    async handleDeepLink(raw) {
      return this.handleCallback(parseOpenClaudeDeepLink(raw))
    },
  }
}
