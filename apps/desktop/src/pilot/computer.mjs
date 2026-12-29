// Single display, single outstanding transaction. Only the authenticated Host
// can complete a preparation after its native permission flow has resolved.
// No model, API client, raw OS handles or tool-selected executable in this API.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { launchApp, launchName, matchesApp } from './launch.mjs'
import { clean, frameId, snapshot } from './scene.mjs'
import {
  ComputerError, checkObservation, eligibleWindow, parseAction, prepareInput, requireSafe,
} from './computerActions.mjs'

const stale = '界面或目标已变化，请重新观察，未执行操作'
const unknown = '操作可能已生效，未能核实结果。请查看当前界面，不要重复执行'
const noTarget = '没有可读取的前台应用。请使用 Computer.list 或 Computer.open 自行找到目标，不要求用户事先切换窗口。'
const busy = '电脑上已有待确认或执行中的操作，请等待或先停止'
const sameWindow = (a, b) => a.id === b.id && a.app === b.app && a.title === b.title
const scopeFor = r => JSON.stringify([r.sessionId, r.turnKey])
const access = summary => ({ reason: 'computer-access', summary })
const validId = id => typeof id === 'string' && id.trim() && id.length <= 1024 && !/[\r\n\0]/.test(id)
const failed = message => ({ ok: false, message })

function failure(error) {
  if (error instanceof ComputerError) return failed(error.message)
  if (/NO_TARGET/.test(error?.message)) return failed(noTarget)
  if (/STALE|CHANGED|INVALID_WINDOW/.test(error?.message)) return failed(stale)
  if (/PERMISSION|ACCESSIBILITY|AX_DENIED/.test(error?.message)) return failed('请检查电脑的辅助功能或屏幕录制权限')
  if (/NOT_FOUND|UNKNOWN_APP/.test(error?.message)) return failed('找不到该应用，请确认已安装')
  return failed('未能安全执行本机操作，请检查目标应用或系统权限')
}

function result(data, image) {
  const content = [{ type: 'text', text: JSON.stringify(data) }]
  if (image) content.push({ type: 'image', data: image, mimeType: 'image/jpeg' })
  return { ok: true, result: { content, isError: false } }
}

function remember(set, key) {
  // Bound desktop-only state. Losing an old grant always requires a new one.
  if (set.size >= 2048) set.delete(set.values().next().value)
  set.add(key)
}

export function createComputerController({
  driver, platform = process.platform, launch = launchApp, capture, paint,
  now = Date.now, wait = (ms, signal) => delay(ms, undefined, { signal }),
}) {
  const grants = new Set()
  const used = new Set()
  const uncertain = new Set()
  let pending
  let latest
  let markedBy
  let disposed = false
  const grant = (r, kind, name = '') => JSON.stringify([r.sessionId, kind, name])
  const appGrant = (r, app) => grant(r, 'app', (launchName(app, platform) || app).toLowerCase())
  const check = t => {
    requireSafe(pending === t && !disposed && !t.signal.aborted, '操作已停止')
  }
  const clear = () => {
    if (markedBy) {
      markedBy = undefined
      paint?.([])
    }
  }
  const release = t => {
    if (pending === t) pending = undefined
  }
  function cancel(id) {
    if (!pending || pending.id !== id) return
    const t = pending
    if (t.sent) remember(uncertain, t.scope)
    t.controller.abort()
    if (t.stage === 'ready') release(t)
    else driver.stop()
    if (latest?.scope === t.scope) latest = undefined
    if (markedBy === t.sessionId) clear()
  }
  function stop() {
    if (pending) {
      if (pending.sent) remember(uncertain, pending.scope)
      pending.controller.abort()
      if (pending.stage === 'ready') release(pending)
    }
    latest = undefined
    grants.clear()
    clear()
    driver.stop()
  }

  async function read(t) {
    check(t)
    const obs = await driver.observe({ signal: t.signal })
    check(t)
    requireSafe(obs?.window, noTarget)
    checkObservation(obs)
    // Never retain the titles or objects of unrelated windows.
    return structuredClone({ ...obs, windows: [] })
  }
  async function list(t) {
    check(t)
    const windows = await driver.listWindows({ signal: t.signal })
    check(t)
    return structuredClone(windows.filter(eligibleWindow).slice(0, 80))
  }
  function frame(t, kind) {
    const f = latest
    requireSafe(f?.kind === kind && f.scope === t.scope && f.id === t.args.frame &&
      now() >= f.time && now() - f.time <= 30000, stale)
    return f
  }
  function publish(t, obs, status, view) {
    check(t)
    const shot = snapshot(obs, '', undefined, 0, { maxControls: 160, maxBytes: 12000 })
    // The model may see cleaned labels and the sanitized active window title,
    // never an OS id, other running apps, pixels from an earlier call or password values.
    const { controls, partial } = shot.scene
    const id = randomUUID()
    const screen = { kind: 'screen', scope: t.scope, id, time: now(), obs, shot }
    if (view) {
      const { source, windowId, bounds, digest } = view
      screen.view = { source, windowId, bounds, digest }
    }
    latest = screen
    const title = clean(obs.window.title)
    const window = title ? { app: obs.window.app, title } : { app: obs.window.app }
    return result({ status, frame: id, window, controls, partial }, view?.image)
  }

  async function target(t) {
    if (!t.args.app) {
      const win = frame(t, 'list').refs.get(t.args.ref)
      requireSafe(win, stale)
      return win
    }
    const matches = (await list(t)).filter(w => matchesApp(t.args.app, w.app, platform))
    requireSafe(matches.length, '没有匹配的已打开应用，请先打开应用')
    requireSafe(matches.length === 1, '有多个同名窗口，请先列出窗口，再按引用选择')
    return matches[0]
  }
  async function plan(t) {
    const { args } = t
    if (args.action === 'clear') return null
    if (args.action === 'list') {
      t.grant = grant(t, 'list')
      return grants.has(t.grant) ? null : access('允许本次对话查看已打开的应用名称')
    }
    if (['open', 'focus', 'observe'].includes(args.action)) {
      let app
      if (args.action === 'open') {
        app = launchName(args.app, platform)
        requireSafe(app, '仅支持按应用名称打开常用软件，不接受路径或命令')
        t.launch = app
      } else if (args.action === 'focus') {
        t.window = await target(t)
        app = t.window.app
      } else {
        // Identify the foreground locally. Do not forward a scene or grant
        // access to whichever app happens to appear while the user reads.
        t.window = (await read(t)).window
        app = t.window.app
        requireSafe(!args.app || matchesApp(args.app, app, platform), '指定应用不在前台。请使用 Computer.focus 或 Computer.open 找到目标。')
      }
      t.grant = appGrant(t, app)
      return grants.has(t.grant) ? null : access(`允许本次对话在「${app}」中查看界面和执行操作`)
    }
    const screen = t.screen = frame(t, 'screen')
    const win = screen.obs.window
    requireSafe(grants.has(appGrant(t, win.app)), '请在本次对话中重新授权应用')
    if (args.action === 'screenshot') {
      requireSafe(typeof capture === 'function', '本机暂不支持窗口截图')
      const appKey = (launchName(win.app, platform) || win.app).toLowerCase()
      const winKey = platform === 'darwin' ? String(win.id).split(':')[0] : win.id
      t.grant = grant(t, 'capture', [appKey, winKey])
      return grants.has(t.grant) ? null : {
        reason: 'computer-capture', summary: `允许本次对话读取「${win.app}」当前窗口的截图`,
      }
    }
    t.input = prepareInput(args, screen)
    return t.input.approval
  }

  async function prepare(request, signal) {
    if (pending?.stage === 'ready' && now() > pending.deadline) cancel(pending.id)
    if (pending) return failed(busy)
    if (disposed || signal?.aborted || !['win32', 'darwin'].includes(platform)) return failed('当前电脑不可用')
    const { id, sessionId, turnKey, toolUseId } = request ?? {}
    if (![id, sessionId, turnKey, toolUseId].every(validId) || request.type !== 'clarvy:computer' || request.phase !== 'prepare') {
      return failed('本机请求身份无效')
    }
    const scope = scopeFor(request)
    const key = JSON.stringify([scope, toolUseId])
    if (used.has(id) || used.has(key)) return failed('操作编号已使用，禁止重复执行')
    remember(used, id)
    remember(used, key)
    const controller = new AbortController()
    const t = { id, sessionId, turnKey, toolUseId, scope, controller, stage: 'preparing',
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal }
    pending = t
    try {
      t.args = parseAction(request.args)
      if (!['list', 'observe', 'screenshot', 'mark', 'clear'].includes(t.args.action)) {
        requireSafe(!uncertain.has(scope), unknown)
      }
      t.approval = await plan(t)
      check(t)
      t.stage = 'ready'
      t.deadline = now() + 185000
      return { ok: true, approval: t.approval }
    } catch (err) {
      release(t)
      return failure(err)
    }
  }

  async function restore(t, win) {
    if (!t.approval || !driver.restore) return false
    // Native drivers restore only when our own process took focus. Never
    // reactivate an app after the user has switched to a different program.
    const restored = await driver.restore(win.id, { signal: t.signal })
    check(t)
    return restored?.ok === true
  }
  async function fresh(t, expected, restored = false) {
    const obs = await read(t)
    requireSafe(sameWindow(obs.window, expected.window) && frameId(expected) === frameId(obs) &&
      (restored || obs.activity === expected.activity), stale)
    return obs
  }
  async function captureWindow(t, obs, previous) {
    const view = await capture(obs, t.signal, previous)
    check(t)
    requireSafe(view?.windowId === obs.window.id && view.source && view.digest &&
      (!previous || view.source === previous.source), stale)
    return view
  }
  async function after(t, before, receipt) {
    // Re-read after a write, never re-issue it. No model retry after a missing
    // receipt, mismatched foreground, user takeover or unobservable effect.
    let last
    const delays = t.launch ? [100, 250, 550, 1000, 1800] : [100, 250, 550]
    for (const [attempt, ms] of delays.entries()) {
      await wait(ms, t.signal)
      check(t)
      let obs
      try { obs = await read(t) } catch (err) {
        if (err?.message === noTarget || /NO_TARGET|WINDOW_CHANGED/.test(err?.message)) continue
        throw err
      }
      if (last && last.activity !== obs.activity) break
      last = obs
      if (t.launch) {
        if (!matchesApp(t.launch, obs.window.app, platform)) continue
      } else if (t.window) {
        if (obs.window.id !== t.window.id || obs.window.app !== t.window.app) continue
      } else {
        if (obs.window.app !== before.window.app) break
        if (t.args.action === 'type' && receipt?.inputVerified === true && obs.window.id === before.window.id) {
          return publish(t, obs, '已在本机核实输入框的文字变化')
        }
        if (t.args.action !== 'move' && frameId(before) === frameId(obs)) {
          if (t.args.x === undefined || attempt !== delays.length - 1) continue
          // Canvas-only apps can change pixels without changing the tree.
          // Recheck only the granted source; no second image leaves the PC.
          const view = await captureWindow(t, obs, t.screen.view)
          if (view.digest === t.screen.view.digest) continue
          const current = await fresh(t, obs)
          return publish(t, current, '窗口画面有变化，结果未核实。请重新截图检查，不要重复操作')
        }
      }
      return publish(t, obs, t.launch || t.window ? '目标窗口已在前台' :
        t.args.action === 'move' ? '已派发移动操作，已回读窗口' : '已回读界面变化，请核对目标状态')
    }
    throw new ComputerError(unknown)
  }
  async function perform(t) {
    const { signal, args } = t
    check(t)
    if (args.action === 'clear') {
      if (markedBy === t.sessionId) clear()
      return result({ status: '已清除本次对话的标注' })
    }
    latest = undefined
    clear()
    if (args.action === 'list') {
      const entries = await list(t)
      const refs = new Map()
      const windows = entries.map((w, index) => {
        const ref = `w${index + 1}`
        refs.set(ref, w)
        return { ref, app: w.app }
      })
      const id = randomUUID()
      latest = { kind: 'list', scope: t.scope, id, time: now(), refs }
      return result({ frame: id, windows })
    }
    if (args.action === 'observe') {
      await restore(t, t.window)
      const obs = await read(t)
      requireSafe(sameWindow(obs.window, t.window), stale)
      return publish(t, obs, '已读取前台窗口')
    }
    if (args.action === 'focus' || args.action === 'open') {
      if (t.window) {
        const matches = (await list(t)).filter(w => args.app ? matchesApp(args.app, w.app, platform) : w.id === t.window.id)
        requireSafe(matches.length === 1 && sameWindow(t.window, matches[0]), stale)
      }
      check(t)
      t.sent = true
      let response
      try {
        response = t.launch ? await launch(t.launch, { signal, platform }) :
          await driver.focusWindow(t.window.id, { signal })
      } catch (error) {
        if (t.launch && error?.message === 'PILOT_APP_NOT_FOUND') t.sent = false
        throw error
      }
      check(t)
      requireSafe(response?.ok === true, unknown)
      return after(t)
    }
    const screen = t.screen
    requireSafe(t.approval || now() - screen.time <= 30000, stale)
    const restored = await restore(t, screen.obs.window)
    let obs = await fresh(t, screen.obs, restored)
    if (args.action === 'screenshot') {
      const view = await captureWindow(t, obs)
      requireSafe(typeof view.image === 'string' && view.image.length > 0 && view.image.length <= 1500000,
        '无法获取当前窗口画面')
      obs = await fresh(t, obs)
      return publish(t, obs, '窗口截图，坐标范围为 0 到 1000', view)
    }
    if (args.x !== undefined) {
      const view = await captureWindow(t, obs, screen.view)
      requireSafe(view.digest === screen.view.digest, stale)
      obs = await fresh(t, obs)
    }
    check(t)
    if (t.input.mark) {
      requireSafe(typeof paint === 'function', '本机暂不支持标注')
      markedBy = t.sessionId
      paint([t.input.mark])
      return publish(t, obs, '已标注位置')
    }
    t.sent = true
    const response = await driver.act(t.input.native, { signal })
    check(t)
    requireSafe(response?.ok === true, unknown)
    return after(t, obs, response)
  }
  async function execute(request, signal) {
    const t = pending
    if (!t || t.stage !== 'ready' || t.id !== request?.id) return failed('操作已取消、过期或已使用')
    t.stage = 'executing'
    try {
      requireSafe(request.type === 'clarvy:computer' && request.phase === 'execute' && !Object.hasOwn(request, 'args') &&
        t.sessionId === request.sessionId && t.turnKey === request.turnKey && t.toolUseId === request.toolUseId,
      '请求身份或操作不匹配')
      requireSafe(now() <= t.deadline, '确认已过期，请重新观察')
      if (signal) t.signal = AbortSignal.any([signal, t.signal])
      const reply = await perform(t)
      check(t)
      if (t.grant) remember(grants, t.grant)
      return reply
    } catch (err) {
      if (t.sent) {
        remember(uncertain, t.scope)
        return failed(unknown)
      }
      return failure(err)
    } finally {
      release(t)
    }
  }

  return { prepare, execute, cancel, stop, dispose() {
    if (disposed) return
    disposed = true
    stop()
    driver.dispose()
  } }
}
