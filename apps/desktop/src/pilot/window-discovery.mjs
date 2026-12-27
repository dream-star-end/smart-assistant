// Listing windows is independent of observing the foreground application.
// An ID is a one-use reference, not a process selector supplied by the model.
// The helper also revalidates the original native target before activation.
export function createWindowDiscovery(send, excludePid) {
  let latest
  function reset() { latest = undefined }
  async function listWindows({ signal } = {}) {
    const listing = new Set()
    latest = listing
    const { windows } = await send({ type: 'listWindows' }, signal)
    if (latest !== listing || signal?.aborted) throw new DOMException('Window discovery cancelled', 'AbortError')
    if (!Array.isArray(windows) || windows.length > 80) throw new Error('PILOT_INVALID_WINDOW')
    for (const win of windows) {
      if (!win || typeof win.id !== 'string' || !/^[1-9]\d*:-?[a-z0-9]+$/.test(win.id) ||
          win.id.length > 64 || win.id.startsWith(`${excludePid}:`) || listing.has(win.id) ||
          typeof win.title !== 'string' || typeof win.app !== 'string' || !win.app.trim()) {
        reset()
        throw new Error('PILOT_INVALID_WINDOW')
      }
      listing.add(win.id)
    }
    return windows
  }
  async function focusWindow(id, { signal } = {}) {
    signal?.throwIfAborted()
    if (!latest?.has(id)) throw new Error('PILOT_INVALID_WINDOW')
    reset()
    const result = await send({ type: 'focusWindow', id }, signal)
    if (result.ok !== true) throw new Error('PILOT_FOCUS_FAILED')
    return { ok: true }
  }
  return { listWindows, focusWindow, reset }
}
