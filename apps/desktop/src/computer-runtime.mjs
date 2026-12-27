import { attachComputerChannel } from './computer-channel.mjs'
import { createComputerController } from './pilot/computer.mjs'
import { createWindowCapture } from './pilot/observe-image.mjs'
import { createWindowsDriver } from './pilot/windows.mjs'
import { createMacDriver } from './pilot/mac.mjs'

const stopKey = 'CommandOrControl+Alt+.'

// One Gateway per signed-in account/device. No socket, shell renderer preload,
// global tool daemon or localhost endpoint. Shutdown revokes every approval.
export function createComputerRuntime({
  desktopCapturer, globalShortcut, powerMonitor, screen, paint, onStop, onActivity,
  platform = process.platform, driverFactory, controllerFactory = createComputerController,
}) {
  let current = null
  let locked = false
  let asleep = false
  let disposed = false
  let registered = false
  let active = false
  function activity(value) {
    if (active === value) return
    active = value
    if (value) {
      try { registered = globalShortcut.register(stopKey, stop) } catch { registered = false }
    } else if (registered) {
      globalShortcut.unregister(stopKey)
      registered = false
    }
    onActivity?.(value)
  }
  function stop() {
    current?.channel.stop()
    onStop?.()
  }
  const lock = () => { locked = true; stop() }
  const unlock = () => { locked = false }
  const suspend = () => { asleep = true; stop() }
  const resume = () => { asleep = false }
  const bindings = [
    [powerMonitor, 'lock-screen', lock], [powerMonitor, 'unlock-screen', unlock],
    [powerMonitor, 'suspend', suspend], [powerMonitor, 'resume', resume],
    [screen, 'display-removed', stop], [screen, 'display-added', stop],
    [screen, 'display-metrics-changed', (_e, _display, keys) => {
      if (!Array.isArray(keys) || keys.some(k => ['bounds', 'scaleFactor', 'rotation'].includes(k))) stop()
    }],
  ]
  for (const [bus, event, listener] of bindings) bus.on(event, listener)

  function attach(child, isCurrent) {
    if (disposed || !['win32', 'darwin'].includes(platform)) throw new Error('COMPUTER_UNAVAILABLE')
    current?.channel.dispose()
    const driver = driverFactory ? driverFactory() : platform === 'win32' ? createWindowsDriver() : createMacDriver()
    const owner = {}
    const enabled = () => !disposed && !locked && !asleep && current === owner && isCurrent()
    // Capture is reachable only from the executor, after a window-specific
    // computer-capture permission via the existing chat permission channel.
    const controller = controllerFactory({
      driver, platform, paint,
      capture: createWindowCapture({ desktopCapturer, platform, consent: async () => enabled() }),
    })
    const channel = attachComputerChannel({ child, controller, enabled, activity })
    current = Object.assign(owner, { channel })
    return () => {
      channel.dispose()
      if (current === owner) current = null
    }
  }
  function dispose() {
    if (disposed) return
    disposed = true
    for (const [bus, event, listener] of bindings) bus.removeListener(event, listener)
    current?.channel.dispose()
    current = null
    activity(false)
  }
  return { attach, stop, dispose, get active() { return active }, get hasShortcut() { return registered } }
}
