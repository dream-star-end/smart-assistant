// Private service bridge only. Fingerprint a complete grid, not the newest item.
// Runs in the Flow document; neither labels nor source URLs leave the browser.
async function flowProjectSeal(expected) {
  const tiles = [...document.querySelectorAll('flow-grid-tile-container')]
  if (
    tiles.length !== expected ||
    document.querySelector(
      '[role=dialog], flow-prompt-box :is(img,video):not(flow-agent-session-picker *, flow-agent-session-thumbnail *), [aria-busy=true], flow-collection-tile, flow-folder-tile',
    )
  )
    return null
  const input = document.querySelector('flow-prompt-box [role=textbox][contenteditable=true]')
  if (
    !input ||
    input.innerText.trim() ||
    document.querySelector('a[href*="/chat/"]:not([href$="/chat/new"])')
  )
    return null
  const keys = []
  for (const el of tiles) {
    const media = el.querySelector('[data-media-id]')
    // Never accept a label alone: two videos can have exactly the same name.
    const video = el.querySelector('video')
    const source = video?.poster || video?.currentSrc || el.querySelector('img')?.currentSrc
    const asset = source?.startsWith('https://') ? new URL(source).pathname : null
    const id = media?.getAttribute('data-media-id') ||
      (asset && /[a-z0-9_-]{20,}/i.test(asset) ? asset : null)
    const name =
      el.getAttribute('aria-label') ||
      el.querySelector('button[aria-label]:last-child')?.getAttribute('aria-label')
    const kind = el.querySelector('flow-video-tile')
      ? 'video'
      : el.querySelector('flow-image-tile')
        ? 'image'
        : null
    if (!kind || !id) return null
    keys.push(JSON.stringify([kind, id, name]))
  }
  if (new Set(keys).size !== expected) return null
  const data = JSON.stringify([location.pathname, document.title, keys.sort()])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data))
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('')
}
