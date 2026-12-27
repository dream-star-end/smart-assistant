// In local-only mode permission_request never leaves the Host. Render the
// decision in a Chromium isolated world, not via a page callback, URL or IPC.
// Only this world has the private DOM and the Promise that can resolve it.
function mountPrivateApprovals(origin, tickets) {
  globalThis.disposeLocalApprovals?.()
  if (location.origin !== origin || !tickets.length) return null
  return new Promise(resolve => {
    let card
    let active
    let timeout
    let deadline
    let count
    const observer = new MutationObserver(render)
    function finish(result) {
      observer.disconnect()
      clearTimeout(timeout)
      card?.remove()
      globalThis.disposeLocalApprovals = undefined
      resolve(result)
    }
    globalThis.disposeLocalApprovals = () => finish(null)
    // Previous web releases already had the composer slot but no owner
    // attribute. Never guess from a title or use a different session's slot.
    const sessionOf = slot => slot?.dataset.sessionId ?? /^\/s\/([A-Za-z0-9_-]{1,64})\/?$/.exec(location.pathname)?.[1]
    function render() {
      const slot = document.getElementById('pending-approval-bar-slot')
      const sessionId = sessionOf(slot)
      const now = Date.now()
      const live = tickets.filter(ticket => ticket.deadlineAt > now)
      if (!live.length) return finish(null)
      const queue = live.filter(ticket => ticket.sessionId === sessionId)
      const ticket = queue[0]
      const next = Math.min(...live.map(item => item.deadlineAt))
      if (next !== deadline) {
        clearTimeout(timeout)
        deadline = next
        timeout = setTimeout(() => { deadline = null; render() }, next - now)
      }
      if (active === ticket && count === queue.length && (!ticket || card?.parentNode === slot)) return
      count = queue.length
      card?.remove()
      card = null
      active = ticket
      if (!slot || !ticket) return
      const host = document.createElement('div')
      card = host
      const root = host.attachShadow({ mode: 'closed' })
      function add(parent, tag, text, props) {
        const el = document.createElement(tag)
        if (text) el.textContent = text
        Object.assign(el.style, props)
        parent.append(el)
        return el
      }
      const panel = add(root, 'section', '', {
        background: 'var(--surface, Canvas)', color: 'var(--fg, CanvasText)', borderRadius: '16px',
        border: '1px solid color-mix(in srgb, var(--accent, Highlight) 40%, transparent)',
        padding: '12px 14px', font: '14px/1.5 system-ui, sans-serif',
      })
      panel.setAttribute('aria-label', '电脑操作确认')
      panel.setAttribute('role', 'region')
      const remaining = queue.length > 1 ? `（共 ${queue.length} 项）` : ''
      add(panel, 'strong', `允许在这台电脑上执行操作？${remaining}`, {})
      add(panel, 'div', ticket.detailText, {
        maxHeight: 'min(24vh, 12rem)', marginTop: '8px', whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere', overflow: 'auto', overscrollBehavior: 'contain', color: 'var(--muted, CanvasText)',
      })
      const actions = add(panel, 'div', '', { marginTop: '10px', display: 'flex', justifyContent: 'end', gap: '8px' })
      for (const allow of [false, true]) {
        const button = add(actions, 'button', allow ? '允许本次' : '拒绝', {
          font: 'inherit', fontWeight: '500', padding: '5px 14px', minHeight: '32px', cursor: 'pointer',
          background: allow ? 'var(--accent, Highlight)' : 'var(--bg, Canvas)',
          color: allow ? 'var(--accent-fg, HighlightText)' : 'var(--fg, CanvasText)',
          border: '1px solid var(--border, ButtonBorder)', borderRadius: '999px',
        })
        button.type = 'button'
        button.addEventListener('click', event => {
          if (!event.isTrusted || !document.hasFocus() || document.hidden || host !== card ||
              !host.isConnected || host.parentNode !== slot || sessionOf(slot) !== sessionId ||
              !button.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
              Date.now() >= ticket.deadlineAt) return
          finish({ opId: ticket.opId, allow })
        })
      }
      slot.append(host)
    }
    observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-session-id'] })
    render()
  })
}

export async function showPrivateApprovals(page, origin, items) {
  const tickets = items.filter(item => !item.remote && item.sessionId && item.deadlineAt > Date.now())
    .map(({ opId, sessionId, deadlineAt, detailText }) => ({ opId, sessionId, deadlineAt, detailText }))
  const code = `(${mountPrivateApprovals.toString()})(${JSON.stringify(origin)},${JSON.stringify(tickets)})`
  const result = await page.executeJavaScriptInIsolatedWorld(1676, [{ code }])
  if (typeof result?.allow !== 'boolean') return null
  const ticket = tickets.find(item => item.opId === result.opId)
  if (!ticket || Date.now() >= ticket.deadlineAt) return null
  return { opId: ticket.opId, allow: result.allow }
}
