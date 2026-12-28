export interface LiveBrowserTabInfo {
  index: number
  title: string
  url: string
  active: boolean
}

const TAB_URL_SEP_RE = /\]\((?=(?:https?:|about:|chrome:|chrome-error:|file:|data:|blob:))/g

/**
 * Parse `playwright-cli tab-list` output lines: `- 0: (current) [Title](https://...)`.
 * Picks the rightmost `](<scheme>` separator whose RHS is a valid URL, handling BOTH
 * markdown links inside the page title AND `](` inside query parameters (`?q=a](b)`).
 */
export function parsePlaywrightTabList(text: string): LiveBrowserTabInfo[] {
  const tabs: LiveBrowserTabInfo[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    const prefix = line.match(/^-\s+(\d+):\s+(?:(\(current\))\s+)?\[/)
    if (!prefix || !line.endsWith(')')) continue
    const rest = line.slice(prefix[0].length, -1)
    let sep = -1
    TAB_URL_SEP_RE.lastIndex = 0
    for (let m = TAB_URL_SEP_RE.exec(rest); m !== null; m = TAB_URL_SEP_RE.exec(rest)) {
      const candidateUrl = rest.slice(m.index + 2)
      // Ensure candidateUrl starts with a real parseable URL (not a fragment like `b)`).
      if (URL.canParse(candidateUrl)) {
        sep = m.index
      }
    }
    if (sep < 0) sep = rest.lastIndexOf('](')
    if (sep < 0) continue
    const index = Number.parseInt(prefix[1], 10)
    if (!Number.isFinite(index)) continue
    tabs.push({
      index,
      active: Boolean(prefix[2]),
      title: rest.slice(0, sep).slice(0, 120),
      url: rest.slice(sep + 2).slice(0, 512),
    })
  }
  return tabs
}
