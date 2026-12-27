// One Windows PowerShell 5.1 helper per active session. Compile the packaged
// source once, including from inside app.asar. No instructions, labels or
// other desktop data are ever interpolated into a command or into C# source.
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { createWindowDiscovery } from './window-discovery.mjs'

const bootstrap = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::SetIn([IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8))
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
[Console]::SetOut($writer)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase,System.Web.Extensions
$refs = @('System.dll','System.Core.dll','Microsoft.CSharp.dll',
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.AutomationElementIdentifiers].Assembly.Location,
  [System.Windows.Rect].Assembly.Location,
  [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location)
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$loaded = $false
if ($env:LOCALAPPDATA) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $key = [Environment]::Version.ToString() + ':' + [IntPtr]::Size + ':' + $source
    $hash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($key)) | ForEach-Object { $_.ToString('x2') })
  } finally { $sha.Dispose() }
  $cacheDir = Join-Path $env:LOCALAPPDATA 'Clarvy\\pilot-cache'
  $dll = Join-Path $cacheDir ('pilot-win-' + $hash.Substring(0, 24) + '.dll')
  if (Test-Path -LiteralPath $dll) {
    try {
      Add-Type -Path $dll
      $loaded = $true
    } catch { <# Cached assembly unreadable; rebuild below. #> }
  }
  if (-not $loaded) {
    try {
      if (-not (Test-Path -LiteralPath $cacheDir)) { [void](New-Item -ItemType Directory -Path $cacheDir -Force) }
      $tmp = Join-Path $cacheDir ('pilot-win-' + $hash.Substring(0, 24) + '.' + $PID + '.tmp.dll')
      Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -OutputAssembly $tmp -OutputType Library
      try {
        Move-Item -LiteralPath $tmp -Destination $dll -Force
        Add-Type -Path $dll
        $loaded = $true
      } catch {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $dll) {
          try { Add-Type -Path $dll; $loaded = $true } catch { <# Fallback to in-memory compilation. #> }
        }
      }
    } catch { <# Cache directory unavailable; fall back to in-memory compilation. #> }
  }
}
if (-not $loaded) {
  Add-Type -TypeDefinition $source -ReferencedAssemblies $refs
}
[PilotWindows]::Run()
`

const keys = {
  backspace: 8, tab: 9, enter: 13, escape: 27, space: 32, pageup: 33, pagedown: 34, end: 35,
  home: 36, left: 37, up: 38, right: 39, down: 40, insert: 45, delete: 46, '-': 189, '=': 187,
}
const modifiers = { primary: 17, ctrl: 17, shift: 16, alt: 18 }

function chord(raw) {
  if (typeof raw !== 'string' || raw.length > 48) throw new Error('PILOT_INVALID_KEY')
  const parts = raw.toLowerCase().split('+').map(part => part.trim())
  const last = parts.pop()
  const vk = /^[a-z0-9]$/.test(last) ? last.toUpperCase().charCodeAt(0)
    : /^f([1-9]|1[0-2])$/.test(last) ? 111 + Number(last.slice(1)) : keys[last]
  const mods = parts.map(part => modifiers[part])
  if (!Number.isInteger(vk) || !mods.every(Number.isInteger) || new Set(mods).size !== mods.length) {
    throw new Error('PILOT_INVALID_KEY')
  }
  return [...mods, vk]
}

function encodeAction(action) {
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  if (!id(action?.windowId)) throw new Error('PILOT_WINDOW_CHANGED')
  const request = { type: action.type, windowId: action.windowId }
  const point = (x, y) => {
    if (![x, y].every(v => Number.isFinite(v) && Math.abs(v) < 1_000_000)) {
      throw new Error('PILOT_INVALID_POINT')
    }
    return [Math.round(x), Math.round(y)]
  }
  switch (action.type) {
    case 'excel': {
      const { op, threshold, descending } = action
      if (action.column != null && action.column !== '完成率') throw new Error('PILOT_EXCEL_COLUMN')
      if (op === 'highlight' && Number.isFinite(threshold) && threshold >= 0 && threshold <= 100) {
        return { ...request, op, threshold }
      }
      if (op === 'sort' && typeof descending === 'boolean') return { ...request, op, descending }
      if (op === 'bars' || op === 'undo') return { ...request, op }
      throw new Error('PILOT_EXCEL_COMMAND')
    }
    case 'focus':
      if (!id(action.id)) throw new Error('PILOT_INVALID_WINDOW')
      return { ...request, id: action.id }
    case 'key':
      return { ...request, keys: chord(action.key) }
    case 'type':
      if (typeof action.text !== 'string' || !action.text || action.text.length > 4096 || action.text.includes('\0')) {
        throw new Error('PILOT_INVALID_TEXT')
      }
      return { ...request, text: action.text, ...(action.verifyInput === true ? { verifyInput: true } : {}) }
    case 'scroll':
      if (!Number.isFinite(action.delta) || !action.delta || Math.abs(action.delta) > 120) {
        throw new Error('PILOT_INVALID_SCROLL')
      }
      request.ticks = -Math.sign(action.delta) * Math.max(1, Math.round(Math.abs(action.delta) / 3))
      break
    case 'drag':
      [request.toX, request.toY] = point(action.toX, action.toY)
      break
    case 'move':
    case 'click':
    case 'doubleClick':
      break
    default:
      throw new Error('PILOT_INVALID_ACTION')
  }
  if (action.targetId != null) {
    if (!id(action.targetId)) throw new Error('PILOT_INVALID_TARGET')
    request.targetId = action.targetId
  } else if (action.type !== 'scroll' || action.x != null || action.y != null) {
    [request.x, request.y] = point(action.x, action.y)
  }
  return request
}

// limit-registered: desktop.pilot.windows.cancel_timeout_ms
const CANCEL_TIMEOUT_MS = 1500
const cancelled = () => new DOMException('Windows desktop action cancelled', 'AbortError')

export function createWindowsDriver({ excludePid = process.pid, spawnProcess = spawn } = {}) {
  if (!Number.isSafeInteger(excludePid) || excludePid <= 0) throw new Error('PILOT_INVALID_PID')
  let worker
  let pending
  let draining
  let disposed = false
  let sequence = 0
  let source

  function clearDraining() {
    if (!draining) return
    clearTimeout(draining.timer)
    draining = undefined
  }

  function close(error = cancelled()) {
    const proc = worker
    worker = undefined
    clearDraining()
    pending?.finish(error)
    if (!proc) return
    // EOF cancels the worker even during long text/drag actions, so its finally
    // block releases held buttons. Bound the lifetime of stalled UIA providers.
    proc.stdin.end()
    const timer = setTimeout(() => proc.kill(), 500)
    timer.unref()
    proc.once('exit', () => clearTimeout(timer))
  }

  function softStop() {
    if (!pending) return
    const seq = pending.seq
    const proc = worker
    pending.finish(cancelled())
    if (!proc) return
    clearDraining()
    const timer = setTimeout(() => {
      if (worker === proc) close(new Error('PILOT_WINDOWS_TIMEOUT'))
    }, CANCEL_TIMEOUT_MS)
    timer.unref?.()
    draining = { seq, proc, timer }
    try {
      proc.stdin.write(JSON.stringify({ type: 'cancel', seq }) + '\n')
    } catch {
      if (worker === proc) close()
    }
  }

  function start(program) {
    const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    const exe = win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const proc = spawnProcess(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-Command', bootstrap], {
      windowsHide: true, shell: false, cwd: system, stdio: ['pipe', 'pipe', 'ignore'],
    })
    worker = proc
    const failed = () => {
      if (worker === proc) close(new Error('PILOT_WINDOWS_UNAVAILABLE'))
    }
    proc.once('error', failed)
    proc.once('close', failed)
    proc.stdin.on('error', failed)
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    lines.on('error', failed)
    lines.on('line', line => {
      if (worker !== proc) return
      let reply
      try { reply = JSON.parse(line) } catch { return failed() }
      if (draining && draining.proc === proc && reply?.seq === draining.seq) {
        clearDraining()
        return
      }
      if (!pending) return
      if (reply?.seq !== pending.seq) return failed()
      if (reply.error != null && (typeof reply.error !== 'string' || !/^PILOT_[A-Z_]+$/.test(reply.error))) return failed()
      if (!reply.error && (!reply.result || typeof reply.result !== 'object')) return failed()
      if (reply.error) {
        const error = new Error(reply.error)
        if (typeof reply.message === 'string' && reply.error.startsWith('PILOT_EXCEL_')) error.userMessage = reply.message
        pending.finish(error)
      } else pending.finish(null, reply.result)
    })
    proc.stdin.write(program + '\n')
  }

  function send(request, signal) {
    if (disposed) return Promise.reject(new Error('PILOT_DISPOSED'))
    if (signal?.aborted) return Promise.reject(cancelled())
    if (pending) return Promise.reject(new Error('PILOT_BUSY'))
    if (draining) close()
    const seq = ++sequence
    return new Promise((resolve, reject) => {
      const abort = () => close()
      const timeout = !worker || request.type === 'excel' ? 15000 : 6000
      const timer = setTimeout(() => close(new Error('PILOT_WINDOWS_TIMEOUT')), timeout)
      signal?.addEventListener('abort', abort, { once: true })
      pending = { seq, finish(error, value) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        pending = undefined
        if (error) reject(error)
        else resolve(value)
      } }
      const dispatch = async () => {
        if (!worker) {
          if (!source) {
            const files = await Promise.all(['windows.cs', 'windows-excel.cs'].map(
              file => readFile(new URL(file, import.meta.url), 'utf8'),
            ))
            source = Buffer.from(files.join('\n')).toString('base64')
          }
          if (pending?.seq !== seq) return
          start(source)
        }
        worker.stdin.write(JSON.stringify({ ...request, seq, excludePid }) + '\n')
      }
      void dispatch().catch(() => {
        if (pending?.seq === seq) close(new Error('PILOT_WINDOWS_UNAVAILABLE'))
      })
    })
  }

  const discovery = createWindowDiscovery(send, excludePid)
  return {
    listWindows: discovery.listWindows,
    focusWindow: discovery.focusWindow,
    async observe({ signal } = {}) {
      const snapshot = await send({ type: 'observe' }, signal)
      if (!snapshot.window?.id || !Array.isArray(snapshot.controls) || !Array.isArray(snapshot.windows)) {
        throw new Error('PILOT_NO_TARGET')
      }
      return snapshot
    },
    async restore(id, { signal } = {}) {
      if (typeof id !== 'string' || !id || id.length > 256) throw new Error('PILOT_INVALID_WINDOW')
      return send({ type: 'restore', id }, signal)
    },
    async act(action, { signal } = {}) { return send(encodeAction(action), signal) },
    stop() { discovery.reset(); softStop() },
    dispose() { disposed = true; discovery.reset(); close() },
  }
}
