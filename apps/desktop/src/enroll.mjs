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
<title>从简 · 我的电脑</title>
<style>
:root {
  color-scheme: light;
  font-family: "Inter Variable", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  --accent: #0b66c3;
  --accent-fg: #ffffff;
  --accent-hover: #0853a1;
  --accent-soft: rgba(11, 102, 195, 0.08);
  --canvas: #f8f8f7;
  --surface: #ffffff;
  --surface-subtle: #f4f4f2;
  --surface-hover: #ecece9;
  --text: #1a1a1a;
  --text-muted: #3d3d3c;
  --text-faint: #595957;
  --border: rgba(0, 0, 0, 0.07);
  --border-strong: rgba(0, 0, 0, 0.125);
  --success: #146f43;
  --success-soft: rgba(20, 111, 67, 0.1);
  --warn: #8a520c;
  --warn-soft: rgba(138, 82, 12, 0.12);
  --danger: #c22933;
  --danger-soft: rgba(194, 41, 51, 0.1);
}
:root[data-theme="dark"] {
  color-scheme: dark;
  --accent: #66b0ff;
  --accent-fg: #111112;
  --accent-hover: #84c1ff;
  --accent-soft: rgba(102, 176, 255, 0.14);
  --canvas: #161618;
  --surface: #1e1e21;
  --surface-subtle: #242428;
  --surface-hover: #2c2c31;
  --text: #f5f5f4;
  --text-muted: #c6c6c4;
  --text-faint: #929290;
  --border: rgba(255, 255, 255, 0.085);
  --border-strong: rgba(255, 255, 255, 0.15);
  --success: #45c485;
  --success-soft: rgba(69, 196, 133, 0.14);
  --warn: #e5a742;
  --warn-soft: rgba(229, 167, 66, 0.16);
  --danger: #f4787f;
  --danger-soft: rgba(244, 120, 127, 0.14);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    color-scheme: dark;
    --accent: #66b0ff;
    --accent-fg: #111112;
    --accent-hover: #84c1ff;
    --accent-soft: rgba(102, 176, 255, 0.14);
    --canvas: #161618;
    --surface: #1e1e21;
    --surface-subtle: #242428;
    --surface-hover: #2c2c31;
    --text: #f5f5f4;
    --text-muted: #c6c6c4;
    --text-faint: #929290;
    --border: rgba(255, 255, 255, 0.085);
    --border-strong: rgba(255, 255, 255, 0.15);
    --success: #45c485;
    --success-soft: rgba(69, 196, 133, 0.14);
    --warn: #e5a742;
    --warn-soft: rgba(229, 167, 66, 0.16);
    --danger: #f4787f;
    --danger-soft: rgba(244, 120, 127, 0.14);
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
.approval-detail { margin: 6px 0 10px; padding: 10px 12px; border-radius: 9px; background: var(--surface); border: 1px solid var(--border); font-size: 12.5px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; }
.approval-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-muted); margin-bottom: 6px; }
.approval-queue-item { padding: 10px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
.approval-queue-detail { margin: 0; font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; }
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
    <span id="server-name">从简</span>
    <h1>我的电脑</h1>
    <p class="subtitle">让从简在已授权的文件夹内直接协助处理文件与本地任务。</p>
  </header>

  <section class="card" id="connection-card" aria-label="我的电脑状态">
    <div class="summary">
      <span class="symbol" aria-hidden="true">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M12 17v3m-4 0h8"/><path class="connected-mark" d="M9 10l2 2 4-4"/>
        </svg>
      </span>
      <div role="status" aria-live="polite">
        <h2 id="connection-title">正在连接</h2>
        <p id="mode-status" class="muted-line">正在同步这台电脑的连接状态…</p>
      </div>
    </div>
    <div class="actions">
      <button id="rebind-device" class="btn-primary" type="button" hidden>重新绑定这台电脑</button>
      <button id="start-enroll" class="btn-primary" type="button" disabled>开启我的电脑</button>
      <button id="fallback-cloud" type="button" hidden>暂停使用</button>
      <button id="repair-device" type="button" hidden>重新授权</button>
    </div>
    <p id="status" class="status-line" role="status"></p>
  </section>

  <section id="device-limit-card" class="card card-warn" hidden>
    <h2>已达到设备绑定上限</h2>
    <p id="device-limit-message" class="status-line">当前账号绑定的电脑数量已达上限。请在「设置 → 我的电脑」中移除不常用的本机电脑后再重试。</p>
  </section>

  <section id="approval" class="card card-warn" hidden>
    <div class="approval-meta">
      <h2 id="approval-heading" style="margin:0">需要你确认操作</h2>
      <span id="approval-countdown"></span>
    </div>
    <p id="approval-detail" class="approval-detail"></p>
    <div class="actions" style="margin-top:8px">
      <button id="approve-op" class="btn-primary" type="button">允许本次</button>
      <button id="approve-op-session" type="button" hidden>本会话在此目录自动放行常规操作</button>
      <button id="deny-op" class="btn-danger" type="button">拒绝</button>
    </div>
    <ul id="approval-queue" class="approval-queue" hidden></ul>
  </section>

  <section class="card" aria-label="已授权文件夹">
    <div class="folder-head">
      <h2>已授权文件夹</h2>
      <button id="choose-workspace" type="button">添加文件夹</button>
    </div>
    <p id="workspace-empty" class="empty-hint">添加一个项目文件夹，从简只会在你授权的目录内工作。</p>
    <p id="workspace-invalid-banner" class="workspace-error-hint" style="margin:8px 0 0" hidden></p>
    <ul id="workspace-list" class="workspace-list"></ul>
    <p class="muted-line">移除授权不会删除电脑上的文件。</p>
  </section>

  <section class="card" aria-label="跨设备访问">
    <div class="remote-row">
      <label for="remote-access-toggle">
        <strong>允许同账号跨设备访问</strong>
        <span id="remote-access-hint" class="muted-line">开启后，你在网页端或其他设备登录同一账号时也可以使用这台电脑。</span>
      </label>
      <input id="remote-access-toggle" type="checkbox">
    </div>
  </section>

  <details class="card">
    <summary>问题排查</summary>
    <div id="host-error-banner" hidden><p id="host-error-message" class="status-line"></p></div>
    <div class="actions">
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
const approveSessionButton = document.getElementById('approve-op-session')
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
const invoke = (payload) => window.clarvyLocalHost?.invoke(payload)

const pendingQueue = new Map()
let currentOpId = null
let countdownTimer = null

const TOOL_INTENT_LABELS = {
  write: '写入文件',
  write_file: '写入文件',
  'file-write': '写入文件',
  edit: '修改文件',
  edit_file: '修改文件',
  multiedit: '批量修改文件',
  'file-edit': '修改文件',
  delete: '删除文件',
  delete_file: '删除文件',
  'rm-rf': '删除文件或文件夹',
  bash: '执行本机命令',
  shell: '执行本机命令',
  run_command: '执行本机命令',
  'git-push': '推送代码到远程仓库',
  read: '读取文件',
  read_file: '读取文件',
}

const RISK_REASON_LABELS = {
  'workspace-escape': '目标位置在已授权文件夹之外',
  'sensitive-credential': '涉及账号凭证或密钥等敏感文件',
  'system-disk': '涉及系统目录或整块磁盘范围',
  'destructive-shell': '该命令可能删除或覆盖本机数据，操作后无法撤销',
  unknown: '该操作可能修改本机文件或系统状态',
}

function formatApprovalDetail(summary) {
  const s = summary && typeof summary === 'object' ? summary : {}
  const lines = []
  const explicit = String(s.summary || '').trim()
  const toolKey = String(s.tool || '').trim().toLowerCase()
  const kindKey = String(s.kind || '').trim().toLowerCase()
  const base = TOOL_INTENT_LABELS[toolKey] || TOOL_INTENT_LABELS[kindKey] || '执行本机操作'
  const targetPath = String(s.path || '').trim()
  const intent = explicit || (targetPath && (base.includes('文件') || base.includes('目录')) ? (base + '：' + targetPath) : base)
  lines.push('操作意图：' + intent)
  if (targetPath && !intent.includes(targetPath)) {
    lines.push('目标文件：' + targetPath)
  }
  const command = String(s.command || '').trim()
  if (command && !intent.includes(command)) {
    lines.push('执行命令：' + command)
  }
  const workspaceRoot = String(s.workspaceRoot || '').trim()
  if (workspaceRoot) {
    lines.push('工作文件夹：' + workspaceRoot)
  }
  const rawReason = String(s.riskReason || '').trim()
  const risk = rawReason
    ? (RISK_REASON_LABELS[rawReason.toLowerCase()] || rawReason)
    : kindKey === 'rm-rf'
      ? '删除操作无法撤销，请确认目标路径无误'
      : kindKey === 'git-push'
        ? '将把本地修改推送至远程仓库'
        : ''
  if (risk) {
    lines.push('风险原因：' + risk)
  }
  return lines.join('\\n')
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
      ? ('需要你确认操作（共 ' + items.length + ' 项）')
      : '需要你确认操作'
  }
  if (approvalDetail) approvalDetail.textContent = formatApprovalDetail(head.summary || {})
  if (approveSessionButton) {
    approveSessionButton.hidden = head.summary?.canTrustSession !== true
  }
  if (approvalCountdown) {
    const remainSec = head.deadlineAt > 0 ? Math.max(0, Math.ceil((head.deadlineAt - Date.now()) / 1000)) : 0
    approvalCountdown.textContent = remainSec > 0 ? (remainSec + ' 秒后自动拒绝') : ''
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

async function resolveApproval(opId, allow, scope) {
  if (!opId) return
  try {
    await invoke(
      allow && scope === 'session'
        ? { type: 'approve-op', id: opId, scope: 'session' }
        : { type: allow ? 'approve-op' : 'deny-op', id: opId },
    )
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
    'profile-not-found': '未找到当前服务器配置，请重新选择服务器后重试。',
    'unknown-profile': '未找到当前服务器配置，请重新选择服务器后重试。',
    'workspace-failed': '更新项目文件夹失败，请稍后重试。',
    'invalid-path': '路径无效，请选择电脑上的具体文件夹。',
    busy: '本机正在处理中，请稍候再试。',
    'not-implemented': '当前环境不支持此操作。',
    EACCES: '没有访问该文件夹的权限，请在系统设置中授权后重试。',
    EPERM: '没有访问该文件夹的权限，请在系统设置中授权后重试。',
    ENOENT: '所选文件夹不存在或已被移动，请重新选择。',
    ENOTDIR: '所选路径不是文件夹，请选择具体的项目文件夹。',
    timeout: '操作等待超时，请稍后重试。',
  }
  if (map[raw]) return map[raw]
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw
  return '操作未完成，请稍后重试；如问题持续请重新选择文件夹。'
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
        status.textContent = '移除本机目录失败，请稍后重试。'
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

let lastStatus = null
let lastNativeState = null
let busy = false
let generation = 0
const cloudButton = document.getElementById('fallback-cloud')
const repairButton = document.getElementById('repair-device')

function showConnection(st) {
  const paired = st.hasIdentity === true
  const online = paired && st.executionReady === true && !st.bootstrapDisabled
  const folder = Boolean(st.workspaces?.length)
  const waiting = st.phase === 'awaiting-callback' && !st.lastEnrollError
  const connecting = paired && !st.hostError && !st.gatewayState?.degraded && !st.gatewayState?.error &&
    (st.tunnelState === 'connecting' || (st.tunnelState === 'registered' && !st.gatewayState?.running))
  let title = '未开启'
  let detail = '开启后，从简可以在你授权的文件夹中直接处理任务。'
  let tone = ''
  const pinChanged = st.bootstrapPinChanged === true
  if (st.restoringIdentity) {
    title = '正在连接'
    detail = '正在恢复这台电脑的连接状态…'
  } else if (pinChanged) {
    title = '连接异常'
    detail = st.bootstrapMessage || '安全配置已更新，请重新绑定这台电脑后继续使用。'
    tone = 'warn'
  } else if (st.bootstrapDisabled) {
    title = '连接异常'
    detail = st.bootstrapMessage || '当前服务暂未开放「我的电脑」功能。'
    tone = 'warn'
  } else if (st.routingError) {
    title = '连接异常'
    detail = '切换连接时未收到响应，请重试。'
    tone = 'warn'
  } else if (waiting) {
    title = '正在连接'
    detail = '请在打开的浏览器页面中完成确认，授权后会自动连接。'
  } else if (st.lastEnrollError || st.hostError || st.gatewayState?.error || st.gatewayState?.degraded) {
    title = '连接异常'
    detail = st.hostError ? friendlyHostError(st.hostError)
      : st.lastEnrollError ? '设备授权尚未完成，请重新尝试连接。'
      : '连接遇到问题，请重试或在下方复制诊断信息。'
    tone = 'warn'
  } else if (online) {
    title = '已就绪'
    detail = folder ? '已连接这台电脑，可直接处理下方已授权的文件夹。' : '已连接这台电脑，请在下方添加允许访问的项目文件夹。'
    tone = 'ok'
  } else if (connecting) {
    title = '正在连接'
    detail = '正在启动并连接这台电脑…'
  } else if (paired) {
    title = '已暂停'
    detail = '已暂停使用我的电脑，随时可以恢复连接。'
  }
  if (st.nativeState) {
    const state = st.nativeState === 'ready' && !online ? 'starting' : st.nativeState
    if (pinChanged) {
      title = '连接异常'
      detail = st.bootstrapMessage || '安全配置已更新，请重新绑定这台电脑后继续使用。'
      tone = 'warn'
    } else {
      const hostCode = st.hostError?.code
      title = !st.signedIn ? '未开启'
        : (state === 'failed' && hostCode === 'PROJECT_MOVED') ? '连接异常'
        : ({
          starting: '正在连接', ready: '已就绪', folder: '待选择文件夹', paused: '已暂停',
          failed: '连接异常', limit: '连接异常', revoked: '连接异常', unavailable: '连接异常',
        })[state] || '连接异常'
      detail = !st.signedIn ? '请先在主窗口登录账号，登录后即可使用我的电脑。'
        : state === 'ready'
          ? (st.remoteEnabled ? '已就绪，并允许同账号跨设备访问这台电脑。' : '已就绪，仅限在这台电脑上访问已授权文件夹。')
        : state === 'folder' ? '请在下方添加项目文件夹，从简只会在授权目录内工作。'
        : state === 'starting' ? (st.executionStage === 'routing' ? '正在确认这台电脑的执行连接…'
          : st.gatewayState?.executionReady ? '本机自检通过，正在连接服务…' : '正在检查本机工作区和文件工具…')
        : state === 'paused' ? '已暂停使用我的电脑，重新开启即可恢复。'
        : state === 'limit' ? '当前账号绑定电脑已达上限，请在「设置 → 我的电脑」中移除不常用的本机电脑后重试。'
        : state === 'revoked' ? '这台电脑的授权已撤销，点击下方「重新授权」即可恢复。'
        : state === 'unavailable' ? (st.bootstrapMessage || '当前服务暂未开放「我的电脑」功能。')
        : st.routingError ? '未收到本机执行确认，请重试连接。'
        : st.hostError ? friendlyHostError(st.hostError)
        : st.gatewayState?.error ? friendlyHostError({ code: st.gatewayState.code, message: st.gatewayState.error })
        : '暂时无法连接，请重试。'
      tone = state === 'ready' ? 'ok' : (state === 'folder' || !st.signedIn || state === 'starting' || state === 'paused') ? '' : 'warn'
    }
  }
  const showProfileName = st.activeProfileId && st.activeProfileId !== 'prod' && st.activeProfileName
  document.getElementById('server-name').textContent = showProfileName ? ('从简 · ' + st.activeProfileName) : '从简'
  document.getElementById('connection-card').dataset.tone = tone
  document.getElementById('connection-title').textContent = title
  modeStatus.textContent = detail
  if (rebindDeviceButton) {
    rebindDeviceButton.hidden = !pinChanged
    rebindDeviceButton.disabled = busy
  }
  startEnrollButton.hidden = pinChanged || (online && !st.routingError) || st.bootstrapDisabled
  startEnrollButton.disabled = busy || connecting || Boolean(st.restoringIdentity)
  startEnrollButton.textContent = waiting ? '重新打开浏览器' : connecting ? '正在连接…' : paired ? '恢复连接' : '开启我的电脑'
  cloudButton.hidden = !paired || pinChanged
  cloudButton.disabled = busy
  repairButton.hidden = !paired || st.bootstrapDisabled || online
  repairButton.disabled = busy
  if (st.nativeState) {
    const state = st.nativeState
    startEnrollButton.hidden = pinChanged || st.bootstrapDisabled || ['ready', 'folder', 'revoked', 'limit'].includes(state)
    startEnrollButton.disabled = busy || (state === 'starting' && st.signedIn)
    startEnrollButton.textContent = !st.signedIn ? '重新检查' : state === 'paused' ? '开启我的电脑' : '重试连接'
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
  if (st.themeMode === 'dark' || st.themeMode === 'light') {
    document.documentElement.dataset.theme = st.themeMode
  }

  if (lastNativeState !== st.nativeState || lastStatus &&
      (lastStatus.tunnelState !== st.tunnelState || lastStatus.phase !== st.phase)) status.textContent = ''
  lastNativeState = st.nativeState
  lastStatus = st
  showConnection(st)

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
    document.getElementById('connection-title').textContent = '连接异常'
    modeStatus.textContent = '暂时无法读取状态，请重新打开「我的电脑」窗口。'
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
        : result?.error === 'routing-failed' ? '我的电脑已暂停，如对话未切换可在输入框旁确认。'
        : result?.message || '操作未完成，请稍后重试。'
    } else if (type === 'fallback-cloud' && (!lastStatus?.nativeState || lastStatus.nativeState === 'paused')) {
      status.textContent = '已暂停使用我的电脑，已授权文件夹保留。'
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
    status.textContent = '选择本机目录失败，请稍后重试。'
  }
  void refreshStatus()
})

document.getElementById('approve-op')?.addEventListener('click', async () => {
  if (!currentOpId) return
  await resolveApproval(currentOpId, true)
})

document.getElementById('approve-op-session')?.addEventListener('click', async () => {
  if (!currentOpId) return
  await resolveApproval(currentOpId, true, 'session')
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
