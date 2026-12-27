// Self-contained JXA, shipped in app.asar. No System Events / Apple Events,
// clipboard replacement, Keychain reads or helper installation. AX and Quartz
// both use global top-left points (not Retina backing pixels).
export const macProgram = String.raw`
ObjC.import('Cocoa')
ObjC.import('CoreGraphics')
function bind(name, result, args) { ObjC.bindFunction(name, [result, args]) }
bind('AXIsProcessTrusted', 'bool', [])
bind('AXUIElementCreateApplication', 'id', ['int'])
bind('AXUIElementCreateSystemWide', 'id', [])
bind('AXUIElementSetMessagingTimeout', 'int', ['id', 'float'])
bind('AXUIElementCopyAttributeValue', 'int', ['id', 'id', 'id*'])
bind('AXUIElementCopyAttributeValues', 'int', ['id', 'id', 'long', 'long', 'id*'])
bind('AXUIElementCopyElementAtPosition', 'int', ['id', 'float', 'float', 'id*'])
bind('AXUIElementPerformAction', 'int', ['id', 'id'])
bind('AXUIElementSetAttributeValue', 'int', ['id', 'id', 'id'])
bind('AXValueGetValue', 'bool', ['id', 'unsigned int', 'void*'])

const stdin = $.NSFileHandle.fileHandleWithStandardInput
const stdout = $.NSFileHandle.fileHandleWithStandardOutput
const desktop = $.AXUIElementCreateSystemWide()
$.AXUIElementSetMessagingTimeout(desktop, 0.2)
function read(length) {
  const bytes = $.NSMutableData.dataWithCapacity(length)
  while (bytes.length < length) {
    const chunk = stdin.readDataOfLength(length - bytes.length)
    if (!chunk.length) return null
    bytes.appendData(chunk)
  }
  return $.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding).js
}
function send(data) {
  stdout.writeData($(JSON.stringify(data) + '\n').dataUsingEncoding($.NSUTF8StringEncoding))
}
function fail(code) { throw new Error(code) }
function checkpoint(seq) {
  send({ seq: seq, ready: true })
  if (read(1) !== '1') fail('PILOT_CANCELLED')
}
function frontPid() {
  // NSWorkspace updates the frontmost application on its run loop.
  $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.001))
  return $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
}
function attr(el, name) {
  const out = Ref()
  return el && $.AXUIElementCopyAttributeValue(el, name, out) === 0 ? out[0] : null
}
function list(el, name, max) {
  const out = Ref()
  if (!el || $.AXUIElementCopyAttributeValues(el, name, 0, max, out) !== 0) return []
  return out[0].js
}
function text(el, name) {
  const value = attr(el, name)
  return value && typeof value.js === 'string' ? value.js.trim() : ''
}
function active(el, name) {
  const value = attr(el, name)
  return !!(value && value.js)
}
function secret(el) {
  return text(el, 'AXSubrole') === 'AXSecureTextField' || active(el, 'AXProtectedContent')
}
function isSecretElement(el) {
  return !!(el && (text(el, 'AXRole') === 'AXSecureTextField' || secret(el)))
}
function geometry(el) {
  const position = attr(el, 'AXPosition'), size = attr(el, 'AXSize')
  // CGPoint and CGSize are both pairs of 64-bit CGFloats on Intel and ARM.
  const data = $.NSMutableData.dataWithLength(16)
  if (!position || !size || !$.AXValueGetValue(position, 1, data.mutableBytes)) return null
  const point = $.NSValue.valueWithBytesObjCType(data.bytes, '{CGPoint=dd}').pointValue
  if (!$.AXValueGetValue(size, 2, data.mutableBytes)) return null
  const dims = $.NSValue.valueWithBytesObjCType(data.bytes, '{CGSize=dd}').sizeValue
  const box = [point.x, point.y, dims.width, dims.height].map(Math.round)
  return box.every(Number.isFinite) && box[2] > 0 && box[3] > 0 ? box : null
}
// Opaque correlation only, never used to grant permissions.
function hash(fields) {
  const s = JSON.stringify(fields)
  let h = 2166136261
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}
function application(pid) {
  const root = $.AXUIElementCreateApplication(pid)
  $.AXUIElementSetMessagingTimeout(root, 0.3)
  return { root: root, pid: pid, name: text(root, 'AXTitle').slice(0, 96) }
}
function windowInfo(app, win) {
  const title = text(win, 'AXTitle')
  const box = geometry(win)
  const identity = hash([text(win, 'AXIdentifier'), title, box])
  return { id: app.pid + ':' + identity, title: title.slice(0, 160), app: app.name,
    bounds: box ? { x: box[0], y: box[1], width: box[2], height: box[3] } : null }
}
function current(req) {
  const pid = frontPid()
  if (!pid || pid === req.excludePid) fail('PILOT_NO_TARGET')
  const app = application(pid)
  const win = attr(app.root, 'AXFocusedWindow') || attr(app.root, 'AXMainWindow')
  if (!win) fail('PILOT_NO_TARGET')
  const info = windowInfo(app, win)
  if (req.windowId && req.windowId !== info.id) fail('PILOT_WINDOW_CHANGED')
  return { app: app, win: win, info: info }
}
function checkWindow(ctx) {
  const win = attr(ctx.app.root, 'AXFocusedWindow') || attr(ctx.app.root, 'AXMainWindow')
  if (!win || !$.CFEqual(win, ctx.win) || frontPid() !== ctx.app.pid) fail('PILOT_WINDOW_CHANGED')
}

const roles = {
  AXButton: 'button', AXCheckBox: 'checkbox', AXRadioButton: 'radiobutton', AXLink: 'link',
  AXMenuBarItem: 'menuitem', AXMenuItem: 'menuitem', AXTextField: 'edit', AXTextArea: 'edit',
  AXComboBox: 'combobox', AXPopUpButton: 'combobox', AXMenuButton: 'button',
  AXTab: 'tabitem', AXDisclosureTriangle: 'button', AXSwitch: 'checkbox', AXSlider: 'slider',
}
function describe(el, path, role) {
  const enabled = attr(el, 'AXEnabled')
  if ((enabled && !enabled.js) || secret(el)) return null
  const name = text(el, 'AXTitle') || text(el, 'AXDescription') || text(el, 'AXPlaceholderValue')
  if (!name) return null
  const rect = geometry(el)
  if (!rect) return null
  const key = hash([role, text(el, 'AXIdentifier'), name, rect])
  const toggle = (role === 'AXCheckBox' || role === 'AXRadioButton' || role === 'AXSwitch') ? attr(el, 'AXValue') : null
  const selected = attr(el, 'AXSelected')
  const focused = attr(el, 'AXFocused')
  return { enabled: enabled ? !!enabled.js : undefined,
    checked: toggle && (toggle.js === 1 || toggle.js === 0 || typeof toggle.js === 'boolean') ? !!toggle.js : undefined,
    focused: focused ? !!focused.js : undefined, selected: selected ? !!selected.js : undefined,
    id: path + ':' + key, name: name.slice(0, 128), role: roles[role],
    x: rect[0], y: rect[1], width: rect[2], height: rect[3] }
}
function tree(ctx) {
  const queue = [[ctx.win, 'w']]
  const box = geometry(ctx.win)
  const menu = attr(ctx.app.root, 'AXMenuBar')
  if (menu) queue.push([menu, 'm'])
  const controls = []
  let protectedInput = isSecretElement(attr(ctx.app.root, 'AXFocusedUIElement')) || isSecretElement(ctx.win)
  let visited = 0, truncated = false
  const overflow = []
  const until = Date.now() + 1200
  let i = 0
  for (; i < queue.length && controls.length < 120 && Date.now() < until; i++) {
    visited++
    const el = queue[i][0], path = queue[i][1]
    const role = text(el, 'AXRole')
    if (!role || active(el, 'AXHidden')) continue
    if (role === 'AXSecureTextField' || secret(el)) { protectedInput = true; continue }
    if (roles[role]) {
      const item = describe(el, path, role)
      if (item && (path[0] === 'm' || !box || (item.x < box[0] + box[2] && item.x + item.width > box[0] &&
          item.y < box[1] + box[3] && item.y + item.height > box[1]))) controls.push(item)
      if ((role !== 'AXMenuBarItem' && role !== 'AXMenuItem') || !active(el, 'AXSelected')) continue
    }
    if (role === 'AXStaticText' || role === 'AXImage' || role === 'AXSecureTextField') continue
    if (queue.length >= 480) {
      truncated = true
      if (path[0] !== 'm') overflow.push(el)
      continue
    }
    const children = list(el, 'AXChildren', Math.min(96, 480 - queue.length))
    if (children.length === 480 - queue.length && queue.length + children.length >= 480) {
      truncated = true
      if (path[0] !== 'm') overflow.push(el)
    }
    for (let j = 0; j < children.length; j++) queue.push([children[j], path + '.' + j])
  }
  const partial = truncated || visited < queue.length || queue.length >= 480 || controls.length >= 120
  // Decouple secure-input detection from the 120-control / 480-node cap so password
  // inputs in large forms or sheets are still detected when the control list is partial.
  if (!protectedInput) {
    const probe = []
    for (const sheet of list(ctx.win, 'AXSheets', 8)) probe.push(sheet)
    for (let k = i; k < queue.length; k++) {
      if (queue[k][1][0] !== 'm') probe.push(queue[k][0])
    }
    for (const el of overflow) {
      for (const child of list(el, 'AXChildren', 96)) probe.push(child)
    }
    const probeUntil = Date.now() + 350
    for (let p = 0; p < probe.length && p < 600 && Date.now() < probeUntil; p++) {
      const el = probe[p]
      const role = text(el, 'AXRole')
      if (!role || active(el, 'AXHidden')) continue
      if (role === 'AXSecureTextField' || secret(el)) { protectedInput = true; break }
      if (role === 'AXStaticText' || role === 'AXImage' || role === 'AXMenuBar') continue
      if (probe.length < 600) {
        const children = list(el, 'AXChildren', Math.min(64, 600 - probe.length))
        for (let j = 0; j < children.length; j++) probe.push(children[j])
      }
    }
  }
  return { controls: controls, protectedInput: protectedInput, partial: partial }
}
// Keep the original AX object, not just the hash of a window name and bounds.
// Two tabs or a reopened document can have identical identifiers and geometry.
let discovered = new Map()
function enumerate(req, currentInfo) {
  const windows = currentInfo ? [currentInfo] : []
  if (!currentInfo) discovered = new Map()
  const until = Date.now() + 550
  for (const item of $.NSWorkspace.sharedWorkspace.runningApplications.js) {
    if (windows.length >= 64 || Date.now() >= until) break
    if (item.activationPolicy !== 0 || !item.processIdentifier || item.processIdentifier === req.excludePid) continue
    const app = application(item.processIdentifier)
    if (!currentInfo && (!app.name || active(app.root, 'AXHidden'))) continue
    for (const win of list(app.root, 'AXWindows', 16)) {
      if (windows.length >= 64) break
      const info = windowInfo(app, win)
      if (currentInfo) {
        if (info.id !== currentInfo.id) windows.push(info)
      } else {
        if (!info.bounds || active(win, 'AXHidden') || isSecretElement(win)) continue
        if (discovered.has(info.id)) {
          discovered.set(info.id, null)
          continue
        }
        discovered.set(info.id, win)
        windows.push(info)
      }
    }
  }
  return currentInfo ? windows : windows.filter(info => discovered.get(info.id))
}
function observe(req) {
  const ctx = current(req)
  const scan = tree(ctx), controls = scan.controls
  const windows = enumerate(req, ctx.info)
  checkWindow(ctx)
  let activity
  try {
    activity = [1, 3, 6, 10, 22].map(t => Number($.CGEventSourceCounterForEventType(0, t))).join(':')
  } catch (_) {}
  return { window: ctx.info, controls: controls, windows: windows, protectedInput: scan.protectedInput, partial: scan.partial || controls.length >= 120, activity: activity }
}
function findTarget(ctx, id) {
  const path = id.split(':')[0], nodes = path.split('.')
  let el = nodes.shift() === 'm' ? attr(ctx.app.root, 'AXMenuBar') : ctx.win
  for (const node of nodes) {
    const out = Ref()
    if (!el || $.AXUIElementCopyAttributeValues(el, 'AXChildren', Number(node), 1, out) !== 0) {
      fail('PILOT_TARGET_CHANGED')
    }
    el = out[0].js[0]
  }
  if (!el || active(el, 'AXHidden')) fail('PILOT_TARGET_CHANGED')
  const item = describe(el, path, text(el, 'AXRole'))
  if (!item || item.id !== id) fail('PILOT_TARGET_CHANGED')
  return { el: el, x: item.x + item.width / 2, y: item.y + item.height / 2 }
}
function focus(req) {
  const restoring = req.type === 'restore'
  const listing = req.type === 'focusWindow'
  const original = listing && discovered.get(req.id)
  if (listing) {
    discovered.clear()
    if (!original) fail('PILOT_INVALID_WINDOW')
  }
  if (restoring && frontPid() !== req.excludePid) return { ok: false }
  const ctx = restoring || listing ? null : current(req)
  const pid = Number(req.id.split(':')[0])
  if (!pid || pid === req.excludePid) fail('PILOT_INVALID_WINDOW')
  const app = application(pid)
  const matches = list(app.root, 'AXWindows', 32).filter(win => windowInfo(app, win).id === req.id)
  if (matches.length !== 1) fail('PILOT_WINDOW_CHANGED')
  const win = matches[0]
  const target = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)
  if (listing && (!target || !$.CFEqual(original, win) || active(app.root, 'AXHidden') ||
      active(win, 'AXHidden') || isSecretElement(win))) fail('PILOT_INVALID_WINDOW')
  if (ctx) checkWindow(ctx)
  else if (restoring && frontPid() !== req.excludePid) return { ok: false }
  checkpoint(req.seq)
  if (active(win, 'AXMinimized')) $.AXUIElementSetAttributeValue(win, 'AXMinimized', $(false))
  if (!target.activateWithOptions(2)) fail('PILOT_WINDOW_CHANGED')
  $.AXUIElementPerformAction(win, 'AXRaise')
  for (let i = 0; i < 12; i++) {
    const focused = attr(app.root, 'AXFocusedWindow')
    if (frontPid() === pid && focused && $.CFEqual(focused, win)) return { ok: true }
    $.NSThread.sleepForTimeInterval(0.02)
  }
  fail(listing ? 'PILOT_FOCUS_FAILED' : 'PILOT_WINDOW_CHANGED')
}

function keyPair(code, flags, text) {
  const data = text && $(text).dataUsingEncoding($.NSUTF16LittleEndianStringEncoding)
  const pair = [true, false].map(down => {
    const event = $.CGEventCreateKeyboardEvent(null, code, down)
    $.CGEventSetFlags(event, flags)
    if (data) $.CGEventKeyboardSetUnicodeString(event, text.length, data.bytes)
    return event
  })
  $.CGEventPost(0, pair[0])
  $.CGEventPost(0, pair[1])
}
// Compare only ordinary, focused editor contents locally. No editable value
// or derivative of it is serialized to the desktop client or to the model.
function inputValue(el) {
  const role = text(el, 'AXRole')
  if ((role !== 'AXTextField' && role !== 'AXTextArea') || isSecretElement(el)) return null
  const size = attr(el, 'AXNumberOfCharacters')
  if (size && Number(size.js) > 16384) return null
  const raw = attr(el, 'AXValue')
  const value = raw && raw.js
  return typeof value === 'string' && value.length <= 16384 ? value : null
}
function inserted(before, after, value) {
  if (after === null || before === after || after.length < value.length) return false
  const rest = after.length - value.length
  if (rest > before.length) return false
  let left = 0, right = 0
  while (left < rest && before[left] === after[left]) left++
  while (right < rest && before[before.length - 1 - right] === after[after.length - 1 - right]) right++
  if (left + right < rest) return false
  const at = after.indexOf(value, rest - right)
  return at >= 0 && at <= left
}
function keyboard(req, ctx) {
  const initial = attr(ctx.app.root, 'AXFocusedUIElement')
  if (!initial || isSecretElement(initial)) fail('PILOT_NO_TARGET')
  function beforePair() {
    const focused = attr(ctx.app.root, 'AXFocusedUIElement')
    if (!focused || !$.CFEqual(focused, initial) || isSecretElement(focused)) fail('PILOT_TARGET_CHANGED')
    checkWindow(ctx)
    checkpoint(req.seq)
  }
  if (req.type === 'key') {
    beforePair()
    keyPair(req.code, req.flags, null)
    return
  }
  // Unicode payload uses UTF-16 code units, not UTF-8 bytes; never split a
  // surrogate pair. Small events work in editors that cap injected strings.
  const before = req.verifyInput === true ? inputValue(initial) : null
  let chunk = ''
  for (const c of req.text) {
    if (chunk.length + c.length > 16) {
      beforePair()
      keyPair(0, 0, chunk)
      chunk = ''
    }
    chunk += c
  }
  if (chunk) { beforePair(); keyPair(0, 0, chunk) }
  if (before !== null) {
    for (let i = 0; i < 3; i++) {
      $.NSThread.sleepForTimeInterval(0.03)
      checkWindow(ctx)
      const focused = attr(ctx.app.root, 'AXFocusedUIElement')
      if (!focused || !$.CFEqual(focused, initial)) break
      const after = inputValue(focused)
      if (after === null) break
      if (inserted(before, after, req.text)) {
        checkWindow(ctx)
        return true
      }
    }
  }
}
function mouse(kind, x, y, count) {
  const event = $.CGEventCreateMouseEvent(null, kind, $.CGPointMake(x, y), 0)
  if (count) $.CGEventSetIntegerValueField(event, 1, count)
  $.CGEventPost(0, event)
}
function checkPoint(ctx, x, y, expected) {
  const hit = Ref()
  if ($.AXUIElementCopyElementAtPosition(desktop, x, y, hit) !== 0 || isSecretElement(hit[0])) fail('PILOT_NO_TARGET')
  const win = attr(hit[0], 'AXWindow') || hit[0]
  if (!$.CFEqual(win, ctx.win)) fail('PILOT_WINDOW_CHANGED')
  if (!expected) return
  let el = hit[0]
  for (let i = 0; el && i < 8; i++) {
    if ($.CFEqual(el, expected)) return
    el = attr(el, 'AXParent')
  }
  fail('PILOT_TARGET_CHANGED')
}
function pointer(req, ctx) {
  const target = req.targetId ? findTarget(ctx, req.targetId) : null
  if (req.type === 'click' && target) {
    checkWindow(ctx)
    checkpoint(req.seq)
    const result = $.AXUIElementPerformAction(target.el, 'AXPress')
    if (result === 0) return
    // An unacknowledged press may have run. Retry only if the action is unsupported.
    if (result !== -25206) fail('PILOT_TARGET_CHANGED')
  }
  let point = target || req
  if (point.x == null) {
    // Spoken scroll need not have a mouse target. Never scroll the floating
    // Pilot panel (possibly under the pointer) in place of the focused app.
    const box = geometry(ctx.win)
    if (!box) fail('PILOT_NO_TARGET')
    point = { x: box[0] + box[2] / 2, y: box[1] + box[3] / 2 }
  }
  const x = point.x, y = point.y
  checkPoint(ctx, x, y, target && target.el)
  if (req.type === 'drag') checkPoint(ctx, req.toX, req.toY, null)
  checkWindow(ctx)
  checkpoint(req.seq)
  mouse(5, x, y)
  if (req.type === 'move') return
  if (req.type === 'scroll') {
    const event = $.CGEventCreateScrollWheelEvent2(null, 1, 1, req.lines, 0, 0)
    $.CGEventPost(0, event)
    return
  }
  if (req.type === 'drag') {
    let px = x, py = y
    mouse(1, x, y, 1)
    try {
      for (let i = 1; i <= 10; i++) {
        checkpoint(req.seq)
        px = x + (req.toX - x) * i / 10
        py = y + (req.toY - y) * i / 10
        mouse(6, px, py)
        $.NSThread.sleepForTimeInterval(0.008)
      }
    } finally { mouse(2, px, py, 1) }
    return
  }
  mouse(1, x, y, 1)
  mouse(2, x, y, 1)
  if (req.type === 'doubleClick') {
    checkWindow(ctx)
    checkpoint(req.seq)
    mouse(1, x, y, 2)
    mouse(2, x, y, 2)
  }
}
function dispatch(req) {
  if (!$.AXIsProcessTrusted()) fail('PILOT_MAC_ACCESSIBILITY')
  if (req.type === 'listWindows') return { windows: enumerate(req, null) }
  if (req.type === 'observe') return observe(req)
  if (req.type === 'focusWindow' || req.type === 'focus' || req.type === 'restore') return focus(req)
  const ctx = current(req)
  if (req.type === 'type' || req.type === 'key') {
    if (keyboard(req, ctx)) return { ok: true, inputVerified: true }
  }
  else pointer(req, ctx)
  return { ok: true }
}
function run() {
  while (true) {
    const length = Number(read(8))
    if (!(length > 0 && length <= 65536)) return
    const body = read(length)
    if (!body) return
    let req
    try { req = JSON.parse(body) } catch (_) { return /* Corrupt frame terminates helper cleanly. */ }
    try { send({ seq: req.seq, result: dispatch(req) }) }
    catch (e) {
      const error = /^PILOT_[A-Z_]+$/.test(e.message) ? e.message : 'PILOT_MAC_UNAVAILABLE'
      send({ seq: req.seq, error: error })
    }
  }
}
`
