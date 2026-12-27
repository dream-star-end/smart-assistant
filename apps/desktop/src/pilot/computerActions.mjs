// The main process compiles a single action from the local, session-bound scene.
// Neither a remote payload nor a label from an untrusted window is a native command.
import { hasProtectedContent } from './observe-image.mjs'
import { compile, isHighRiskStep } from './proposal.mjs'
import { describeGoal } from './scene.mjs'

export class ComputerError extends Error {}
export const requireSafe = (condition, message = '操作参数无效，未执行') => {
  if (!condition) throw new ComputerError(message)
}

const blocked = /^(?:cmd|conhost|powershell(?:_ise)?|pwsh|windowsterminal|windows terminal|wt|terminal|iterm2?|bash|zsh|osascript|wscript|cscript|regedit|loginwindow|securityagent|credentialuibroker|consent|clarvy(?:desktop)?|openclaude(?:desktop)?|从简(?:桌面助手)?|终端)(?:\.exe)?$/i
const protectedTitle = /(?:^|\s)(?:DevTools|Windows PowerShell|Command Prompt|Windows Terminal|Administrator:)|命令提示符|凭据管理器|用户帐户控制|^运行$|^Run$/i
const namePattern = /^[\p{L}\p{N}][\p{L}\p{N} ._()+&-]{0,71}$/u
export function eligibleWindow(window) {
  if (!window?.id || typeof window.app !== 'string' || !namePattern.test(window.app)) return false
  return !blocked.test(window.app.trim()) && !protectedTitle.test(window.title || '') && !hasProtectedContent({ window }) &&
    !/(?:\d{7}|密码|密钥|口令|验证码|password|token|secret|^sk-)/i.test(window.app)
}

export function checkObservation(obs) {
  requireSafe(obs?.window && Array.isArray(obs.controls), '没有可读取的前台应用，可先列出、打开或切换应用')
  requireSafe(eligibleWindow(obs.window) && !hasProtectedContent(obs), '该窗口受保护，请由你在电脑上操作')
}

// Validate the exact allowed shape, including fields that a compromised caller
// might add to a legitimate action. All retained values must be primitive.
export function parseAction(raw) {
  requireSafe(raw && typeof raw === 'object' && !Array.isArray(raw) && Object.getPrototypeOf(raw) === Object.prototype)
  const a = Object.freeze({ ...raw })
  const only = (...keys) => requireSafe(Object.keys(a).every(k => k === 'action' || keys.includes(k)))
  const app = () => requireSafe(typeof a.app === 'string' && namePattern.test(a.app) && a.app === a.app.trim() && !blocked.test(a.app))
  const frame = () => requireSafe(typeof a.frame === 'string' && a.frame.length === 36, '请先获取最新画面')
  const coord = v => Number.isInteger(v) && v >= 0 && v <= 1000
  const control = ref => typeof ref === 'string' && /^c[1-9]\d?$/.test(ref)
  switch (a.action) {
    case 'list':
    case 'clear':
      only()
      break
    case 'observe':
    case 'open':
      only('app')
      if (a.action === 'open' || Object.hasOwn(a, 'app')) app()
      break
    case 'focus':
      if (Object.hasOwn(a, 'app')) { only('app'); app() }
      else {
        only('frame', 'ref')
        frame()
        requireSafe(typeof a.ref === 'string' && /^w[1-9]\d?$/.test(a.ref))
      }
      break
    case 'screenshot':
      only('frame')
      frame()
      break
    case 'type':
      only('frame', 'text')
      frame()
      requireSafe(typeof a.text === 'string' && a.text.trim().length && a.text.length <= 2000 && !/[\r\n\u2028\u2029]/u.test(a.text))
      try {
        // Reuse the local text/privacy rules; do not silently drop a suffix.
        if (describeGoal(`输入「${a.text}」`).literal !== a.text) throw new Error()
      } catch { throw new ComputerError('敏感字段或多行内容请手动填写') }
      break
    case 'key':
      only('frame', 'key')
      frame()
      requireSafe(typeof a.key === 'string')
      break
    case 'scroll':
      only('frame', 'delta')
      frame()
      requireSafe(Number.isInteger(a.delta) && a.delta !== 0 && Math.abs(a.delta) <= 10)
      break
    case 'click':
    case 'doubleClick':
    case 'move':
    case 'mark':
    case 'drag': {
      frame()
      const drag = a.action === 'drag'
      if (Object.hasOwn(a, 'ref')) {
        only('frame', 'ref', ...(drag ? ['to'] : []))
        requireSafe(control(a.ref) && (!drag || control(a.to)))
      } else {
        only('frame', 'x', 'y', ...(drag ? ['toX', 'toY'] : []))
        requireSafe(coord(a.x) && coord(a.y) && (!drag || (coord(a.toX) && coord(a.toY))))
      }
      break
    }
    default: throw new ComputerError('不支持此操作')
  }
  return a
}

const verbs = {
  click: '点击控件', doubleClick: '双击控件', drag: '拖动项目', move: '移动鼠标',
  type: '输入文字', key: '使用键盘操作', scroll: '滚动页面',
}

function hit(c, x, y) {
  return x >= c.x && x < c.x + c.width && y >= c.y && y < c.y + c.height
}

// Only static categories may enter an approval. Never echo the control's
// name, recipient, account number, button text, window title, or the payload.
const effects = [
  [/支付|付款|转账|转帐|汇款|交易|购买|下单|结算|訂購|購買|轉帳|轉賬|匯款|下單|\b(?:pay|payment|transfer|purchase|buy|order|checkout)\b/iu, '支付款项或下单'],
  [/删除|移除|清空|清除数据|卸载|注销|解绑|格式化|回收站|废纸篓|永久|刪除|清除資料|移至垃圾桶|\b(?:delete|remove|empty|uninstall|trash|erase)\b/iu, '删除或清除数据'],
  [/发送|發送|傳送|寄出|转发|分享|\b(?:send|share|forward)\b/iu, '发送或分享内容'],
  [/发布|發佈|發布|发帖|發文|\b(?:publish|post)\b/iu, '发布内容'],
  [/提交|送出|确认订单|\bsubmit\b/iu, '提交内容'],
  [/授权|授權|允许|允許|同意|批准|许可|安装|安裝|\b(?:approve|authorize|allow|grant|install)\b/iu, '授权或安装'],
  [/覆盖|覆蓋|重置|\b(?:overwrite|reset)\b/iu, '覆盖或重置数据'],
  [/确认|確定|確認|确定|\bconfirm\b/iu, '确认当前操作'],
]

function consequence(controls) {
  const labels = controls.map(c => [c.name, c.scope].join(' ').normalize('NFKC').replace(/[\p{Cf}\p{Cc}]/gu, '')).join(' ')
  const compact = labels.replace(/\s+/gu, '')
  for (const [pattern, effect] of effects) {
    if (pattern.test(labels) || pattern.test(compact)) return effect
  }
  return controls.some(item => isHighRiskStep({ op: 'click', item })) ? '更改重要设置或数据' : null
}

function critical(a, step, obs) {
  if (a.action === 'key') {
    if (a.key === 'primary+s') return '覆盖现有文件'
    if (a.key === 'enter') return consequence(obs.controls.filter(c => c.focused)) || '提交内容'
  }
  if (!['click', 'doubleClick', 'drag'].includes(a.action)) return null
  const { x, y, toX, toY } = step.action
  // Raw points cannot downgrade a control's risk: match both drag endpoints
  // against the full native tree, not just the filtered model-visible refs.
  return consequence(obs.controls.filter(c =>
    c === step.item || c === step.dest || hit(c, x, y) || hit(c, toX, toY)))
}

function summary(args, app, effect) {
  const verb = args.key === 'primary+v' ? '粘贴剪贴板内容' : args.key === 'enter' ? '按下回车键'
    : args.key === 'primary+s' ? '保存文件' : verbs[args.action]
  let message = `在「${app}」中${verb}`
  if (args.x !== undefined) {
    message += `（窗口位置 ${args.x}, ${args.y}`
    if (args.toX !== undefined) message += ` → ${args.toX}, ${args.toY}`
    message += '，范围 0–1000）'
  }
  return effect ? `${message}，可能${effect}` : message
}

export function prepareInput(args, screen) {
  const { action, frame: _frame, text, ...rest } = args
  const coords = args.x !== undefined
  const op = coords ? action === 'drag' ? 'dragPoint' : 'point' : action
  const raw = { op, ...rest }
  if (op === 'point') raw.mark = action === 'mark'
  if (coords) requireSafe(screen.view, '请先获取当前窗口的截图，再按图中位置操作')
  let step
  try {
    ;[step] = compile({ message: '本机操作', steps: [raw] }, screen.shot, screen.obs.window,
      { mode: 'act', literal: text }, screen.view)
  } catch { throw new ComputerError('按键、位置或控件无效，请重新观察') }
  if (action === 'type') step.action.verifyInput = true
  if (coords && op === 'point' && !step.mark) step.action.type = action
  if (step.mark) {
    const { x, y, width, height } = step.mark
    return { mark: { x, y, width, height, kind: 'circle', label: args.ref || '1' }, approval: null }
  }
  const force = critical(args, step, screen.obs)
  const risk = force || coords || action === 'key' || isHighRiskStep(step)
  const approval = risk ? {
    reason: force ? 'computer-critical' : 'computer-risk',
    summary: summary(args, screen.obs.window.app, force),
  } : null
  return { native: step.action, approval }
}
