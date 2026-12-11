/**
 * Anti-bot / challenge interstitial detector for `oc-web extract` (ODF-08).
 *
 * Extracted from `webContextSafety.ts` to keep `webContextSafety.ts` cleanly within
 * its file-size ratchet while tightening HTTP 2xx detection so public pages mentioning
 * Cloudflare CDNs, reCAPTCHA scripts, or "Access Denied" troubleshooting docs are
 * never falsely blocked.
 */

const NON_2XX_BLOCKED_PHRASES = [
  'captcha',
  'cloudflare',
  'checking your browser',
  'access denied',
  'bot detection',
  'are you a human',
  'will be right back',
  'temporarily unavailable',
] as const

const CHALLENGE_EXACT_MARKERS: ReadonlyArray<{ readonly reason: string; readonly re: RegExp }> = [
  { reason: 'challenge_title:just_a_moment', re: /<title[^>]*>\s*just a moment\.\.\.\s*<\/title>/i },
  { reason: 'challenge_marker:challenge_running', re: /\bid\s*=\s*["']challenge-running["']/i },
  { reason: 'challenge_marker:cf_chl_bypass', re: /\bcf-chl-bypass\b/i },
  { reason: 'challenge_marker:_cf_chl_opt', re: /(?:\/_cf_chl_opt\b|\bwindow\._cf_chl_opt\b)/i },
]

const SHORT_INTERSTITIAL_TITLE_RE =
  /<title[^>]*>[^<]*(?:attention required!\s*\|\s*cloudflare|access denied|just a moment\.\.\.)[^<]*<\/title>/i

const SHORT_INTERSTITIAL_PHRASES = [
  'checking your browser',
  'verify you are human',
  'are you a human',
] as const

const SHORT_INTERSTITIAL_MAX_VISIBLE_CHARS = 200

function stripHtmlToVisibleText(htmlSample: string): string {
  return htmlSample
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function detectBlockedContent(status: number, body: Buffer): string | null {
  if (status === 403) return 'http_403'
  if (status === 429) return 'http_429'
  if (status === 503) return 'http_503'

  const rawSample = body.subarray(0, Math.min(body.length, 16 * 1024)).toString('utf8')
  const lowerSample = rawSample.toLowerCase()

  if (status >= 200 && status < 300) {
    for (const marker of CHALLENGE_EXACT_MARKERS) {
      if (marker.re.test(rawSample)) return marker.reason
    }
    const visibleText = stripHtmlToVisibleText(rawSample)
    if (visibleText.length < SHORT_INTERSTITIAL_MAX_VISIBLE_CHARS) {
      if (SHORT_INTERSTITIAL_TITLE_RE.test(rawSample)) {
        return 'challenge_short_title'
      }
      const lowerVisible = visibleText.toLowerCase()
      for (const phrase of SHORT_INTERSTITIAL_PHRASES) {
        if (lowerVisible.includes(phrase)) return `blocked_phrase:${phrase}`
      }
    }
    return null
  }

  for (const phrase of NON_2XX_BLOCKED_PHRASES) {
    if (lowerSample.includes(phrase)) return `blocked_phrase:${phrase}`
  }
  return null
}
