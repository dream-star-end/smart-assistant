import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'

import { formatApprovalDetail } from './approvalWindow.mjs'
import { parseOpenClaudeDeepLink } from './desktop-protocol.mjs'
import { redactSecrets } from './identity.mjs'
import { LOCAL_HOST_ORIGIN } from './ipc-contract.mjs'

export { LOCAL_HOST_ORIGIN, formatApprovalDetail }
export const DESKTOP_APP_ID = 'chat.claudeai.clarvy'
export const LOCAL_HOST_PARTITION = 'persist:clarvy-local'
export const LOCAL_HOST_URL = `${LOCAL_HOST_ORIGIN}/index.html`
export const ENROLL_TTL_MS = 10 * 60 * 1000

export function enrollPlatformName(nodePlatform = process.platform) {
  if (nodePlatform === 'darwin') return 'macos'
  if (nodePlatform === 'linux') return 'linux'
  return 'windows'
}

const LOCAL_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>从简 · 本地模式</title>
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
main { max-width: 560px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 14px; }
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
.workspace-path { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.empty-hint { margin: 6px 0 0; font-size: 12px; color: var(--text-faint); }
.approval-detail { margin: 6px 0 10px; padding: 10px; border-radius: 9px; background: var(--surface); border: 1px solid var(--border); font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11.5px; white-space: pre-wrap; word-break: break-all; }
.approval-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-muted); margin-bottom: 6px; }
.approval-queue-item { padding: 10px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
.approval-queue-detail { margin: 0; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-all; }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main>
  <header>
    <p class="eyebrow">从简 · 桌面本机执行环境</p>
    <h1>本地模式与工作区</h1>
    <p class="subtitle">本机作为执行环境（代码/文件工具在本地工作区运行）· 模型由云端远程服务池驱动（本机零模型凭证、无需下载引擎 CLI）；切回云端容器可使用全部模型。</p>
  </header>

  <section class="card" aria-label="运行状态">
    <div class="badges">
      <span id="badge-profile" class="badge badge-accent">实例：prod</span>
      <span id="badge-bootstrap" class="badge">引导：检查中</span>
      <span id="badge-pairing" class="badge">设备：未配对</span>
      <span id="badge-tunnel" class="badge">隧道：离线</span>
      <span id="badge-gateway" class="badge">本地网关：未启动</span>
    </div>
    <p id="status" class="status-line">本地通道就绪</p>
    <p id="mode-status" class="muted-line"></p>
    <p class="muted-line">设备配对后，工具调用仅在已授权工作区目录内运行并受本地安全审批保护；随时可回落云端容器以使用全部模型。</p>
    <div class="actions">
      <button id="start-enroll" class="btn-primary" type="button">启用本地模式</button>
      <button id="choose-workspace" type="button">添加工作区目录</button>
      <button id="fallback-cloud" type="button">切回云端容器</button>
    </div>
  </section>

  <section id="host-error-banner" class="card card-danger" hidden>
    <h2>本地宿主告警</h2>
    <p id="host-error-message" class="status-line"></p>
  </section>

  <section id="device-limit-card" class="card card-warn" hidden>
    <h2>已达到设备绑定上限</h2>
    <p id="device-limit-message" class="status-line">当前账号已绑定设备数达到上限。请先在网页端「设置 → 本地模式设备」解绑旧设备，然后重新点击「启用本地模式」。</p>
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
    <h2>已授权工作区目录</h2>
    <p id="workspace-empty" class="empty-hint">尚未授权本地目录，点击上方「添加工作区目录」选择允许访问的项目目录。</p>
    <ul id="workspace-list" class="workspace-list"></ul>
  </section>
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
const workspaceListEl = document.getElementById('workspace-list')
const workspaceEmptyEl = document.getElementById('workspace-empty')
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

function renderWorkspaces(roots) {
  if (!workspaceListEl || !workspaceEmptyEl) return
  const list = Array.isArray(roots) ? roots : []
  workspaceListEl.replaceChildren()
  workspaceEmptyEl.hidden = list.length > 0
  for (const rootPath of list) {
    const li = document.createElement('li')
    li.className = 'workspace-item'
    const span = document.createElement('span')
    span.className = 'workspace-path'
    span.title = String(rootPath)
    span.textContent = String(rootPath)
    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'btn-small'
    removeBtn.textContent = '移除'
    removeBtn.addEventListener('click', async () => {
      removeBtn.disabled = true
      try {
        const res = await invoke({ type: 'remove-workspace', path: String(rootPath) })
        if (res?.ok) {
          status.textContent = '已移除工作区：' + String(rootPath)
          renderWorkspaces(res.roots)
        } else {
          status.textContent = res?.error || '移除工作区失败'
        }
      } catch {
        status.textContent = '移除工作区失败'
      } finally {
        removeBtn.disabled = false
        void refreshStatus()
      }
    })
    li.append(span, removeBtn)
    workspaceListEl.append(li)
  }
}

function tunnelBadgeText(tunnel) {
  if (tunnel === 'registered') return ['隧道：已连接', 'ok']
  if (tunnel === 'connecting') return ['隧道：连接中', 'warn']
  if (tunnel === 'degraded') return ['隧道：降级', 'warn']
  return ['隧道：离线', '']
}

function modeText(mode) {
  if (mode === 'local') return '本地模式运行中'
  if (mode === 'fallback') return '已回落云端（冷却保护）'
  return '云端模式'
}

function applyStatus(st) {
  if (!st || typeof st !== 'object') return

  const profileLabel = st.activeProfileName || st.activeProfileId || 'prod'
  const profileOrigin = st.activeOrigin ? (' · ' + st.activeOrigin) : ''
  setBadge(badgeProfile, '实例：' + profileLabel + profileOrigin, 'accent')

  const bootstrapDisabled = st.bootstrapDisabled === true
  if (bootstrapDisabled) {
    setBadge(badgeBootstrap, '引导：未开放', 'danger')
    modeStatus.textContent = st.bootstrapMessage || '服务端未开放本地模式'
    if (startEnrollButton) startEnrollButton.disabled = true
  } else if (st.bootstrapReady === true) {
    setBadge(badgeBootstrap, '引导：已就绪', 'ok')
    if (startEnrollButton) startEnrollButton.disabled = false
  } else {
    setBadge(badgeBootstrap, '引导：待配置', 'warn')
    if (startEnrollButton) startEnrollButton.disabled = false
  }

  if (st.hasIdentity === true) {
    const suffix = st.deviceId ? (' (' + String(st.deviceId).slice(0, 8) + ')') : ''
    setBadge(badgePairing, '设备：已配对' + suffix, 'ok')
    if (startEnrollButton) startEnrollButton.textContent = '重新配对设备'
  } else if (st.phase === 'awaiting-callback') {
    setBadge(badgePairing, '设备：等待浏览器确认', 'warn')
    if (startEnrollButton) startEnrollButton.textContent = '启用本地模式'
  } else {
    setBadge(badgePairing, '设备：未配对', '')
    if (startEnrollButton) startEnrollButton.textContent = '启用本地模式'
  }

  const [tText, tVariant] = tunnelBadgeText(st.tunnelState)
  setBadge(badgeTunnel, tText, tVariant)

  const gw = st.gatewayState
  if (gw && gw.running) {
    const portSuffix = gw.port ? (':' + gw.port) : ''
    setBadge(badgeGateway, '本地网关：运行中' + portSuffix, gw.degraded ? 'warn' : 'ok')
  } else if (gw && gw.error) {
    setBadge(badgeGateway, '本地网关：异常', 'danger')
  } else {
    setBadge(badgeGateway, '本地网关：未启动', '')
  }

  if (!bootstrapDisabled) {
    const pendingList = Array.isArray(st.pendingApprovalsList) ? st.pendingApprovalsList : []
    const pendingCount = Number(st.pendingApprovals) || pendingList.length
    const pendingLabel = pendingCount > 0 ? (' · 待审批 ' + pendingCount + ' 项') : ''
    modeStatus.textContent = '状态：' + modeText(st.localMode || st.phase || 'cloud') + pendingLabel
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

  if (Array.isArray(st.workspaces)) {
    renderWorkspaces(st.workspaces)
  }

  const hostErr = st.hostError
  if (hostErrorBanner && hostErrorMessage) {
    if (hostErr && (hostErr.message || hostErr.code)) {
      hostErrorBanner.hidden = false
      hostErrorMessage.textContent = (hostErr.code ? ('[' + hostErr.code + '] ') : '') + (hostErr.message || '')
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
  try {
    const result = await invoke({ type: 'get-status' })
    if (result?.ok && result.status) {
      applyStatus(result.status)
    }
  } catch {
    /* */
  }
}

document.getElementById('start-enroll')?.addEventListener('click', async (event) => {
  event.target.disabled = true
  try {
    const result = await invoke({ type: 'start-enroll' })
    if (result?.ok) {
      if (deviceLimitCard) deviceLimitCard.hidden = true
      status.textContent = '已打开浏览器，请在网页确认这台电脑'
    } else if (result?.error === 'DEVICE_LIMIT') {
      if (deviceLimitCard) deviceLimitCard.hidden = false
      status.textContent = '设备绑定数已达上限，请先解绑旧设备'
    } else {
      status.textContent = result?.message || result?.error || '启动配对失败'
    }
  } catch {
    status.textContent = '启动配对失败'
  } finally {
    event.target.disabled = false
    void refreshStatus()
  }
})

document.getElementById('choose-workspace')?.addEventListener('click', async () => {
  try {
    const result = await invoke({ type: 'choose-workspace' })
    if (result?.ok) {
      status.textContent = '已授权工作区：' + (result.path || '')
      if (Array.isArray(result.roots)) renderWorkspaces(result.roots)
    } else if (result?.error === 'cancelled') {
      status.textContent = '已取消选择工作区'
    } else {
      status.textContent = result?.error || '选择工作区失败'
    }
  } catch {
    status.textContent = '选择工作区失败'
  }
  void refreshStatus()
})

document.getElementById('fallback-cloud')?.addEventListener('click', async () => {
  try {
    const result = await invoke({ type: 'fallback-cloud' })
    status.textContent = result?.ok ? '已回落云端模式并停止本地隧道' : (result?.error || '回落失败')
  } catch {
    status.textContent = '回落失败'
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
window.clarvyLocalHost?.onStatusChange?.(applyStatus)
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
