// Strict SVG sniffing & defense-in-depth validation for Google Flow layered SVG outputs (OCV5-1398).
//
// `flow_bridge.py` sanitizes SVG files before chunk upload; the master hub independently verifies
// that no unsafe elements, event handlers, external references, or DTD/XXE constructs are present
// before accepting a job result and storing it to disk.

const SVG_FORBIDDEN_TAG_RE =
  /<\s*\/?\s*(?:[a-z0-9_-]+:)?(script|iframe|foreignobject|object|embed|applet|frame|frameset|meta|link|base|form|input|button|textarea|select|handler|listener|set|animate|animatemotion|animatetransform|animatecolor|discard|mpath)\b/i

const SVG_DTD_OR_PI_RE = /<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)\b|<\?xml-stylesheet\b/i
const SVG_EVENT_ATTR_RE = /\s(?:[a-z0-9_-]+:)?on[a-z0-9_-]+\s*=/i
const SVG_FORBIDDEN_ATTR_RE =
  /\s(?:[a-z0-9_-]+:)?(srcdoc|formaction|action|ping|dynsrc|lowsrc)\s*=/i
const SVG_SCRIPT_SCHEME_RE = /(?:java|vb)script\s*:/i
const SVG_URL_ATTR_RE =
  /\s(?:[a-z0-9_-]+:)?(href|src|poster|background|data)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi
const SVG_CSS_UNSAFE_RE =
  /(?:@import\b|expression\s*\(|(?:java|vb)script\s*:|-moz-binding\s*:|behavior\s*:)/i
const SVG_CSS_URL_RE = /url\s*\(([^)]*)\)/gi

const SAFE_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i
const SAFE_COMPANION_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpe?g|webp)$/i

/** Sniff whether a buffer begins with an SVG document (after optional BOM/XML decl/comments). */
export function isSvgBuffer(buf: Buffer): boolean {
  if (buf.length < 4 || buf.includes(0)) return false
  let snippet = buf.subarray(0, Math.min(buf.length, 4096)).toString('utf8')
  if (snippet.startsWith('\ufeff')) snippet = snippet.slice(1)
  snippet = snippet.replace(
    /^\s*(?:<\?[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE\s+(?:[^[>]*(?:\[[\s\S]*?\])?[^>]*)>\s*)*/i,
    '',
  )
  return /^<svg(?:[\s>/]|$)/i.test(snippet)
}

/**
 * Defense-in-depth validation of an already-sanitized SVG buffer at the master boundary.
 * Rejects any DTD/XXE, active/embedded elements, event handlers, unsafe URLs, or unsafe CSS.
 */
export function validateSanitizedSvg(
  buf: Buffer,
): { ok: true } | { ok: false; reason: string } {
  if (buf.length === 0 || buf.includes(0)) {
    return { ok: false, reason: 'empty or binary SVG payload' }
  }
  const text = buf.toString('utf8')
  if (!isSvgBuffer(buf)) {
    return { ok: false, reason: 'missing root <svg> element' }
  }
  if (SVG_DTD_OR_PI_RE.test(text)) {
    return { ok: false, reason: 'forbidden DTD/ENTITY or xml-stylesheet directive' }
  }
  if (SVG_FORBIDDEN_TAG_RE.test(text)) {
    return { ok: false, reason: 'forbidden active or embedded element' }
  }
  if (SVG_EVENT_ATTR_RE.test(text)) {
    return { ok: false, reason: 'forbidden inline event handler attribute' }
  }
  if (SVG_FORBIDDEN_ATTR_RE.test(text)) {
    return { ok: false, reason: 'forbidden attribute' }
  }
  if (SVG_SCRIPT_SCHEME_RE.test(text.replace(/[\x00-\x20]+/g, ''))) {
    return { ok: false, reason: 'forbidden script URI scheme' }
  }
  if (SVG_CSS_UNSAFE_RE.test(text)) {
    return { ok: false, reason: 'forbidden CSS construct' }
  }

  SVG_URL_ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SVG_URL_ATTR_RE.exec(text)) !== null) {
    const rawVal = (match[2] ?? match[3] ?? '').replace(/[\x00-\x20]+/g, '')
    if (
      !rawVal ||
      (!SAFE_FRAGMENT_RE.test(rawVal) &&
        !SAFE_DATA_IMAGE_RE.test(rawVal) &&
        !SAFE_COMPANION_FILE_RE.test(rawVal))
    ) {
      return { ok: false, reason: 'disallowed URL in SVG attribute' }
    }
  }

  SVG_CSS_URL_RE.lastIndex = 0
  while ((match = SVG_CSS_URL_RE.exec(text)) !== null) {
    const inner = (match[1] ?? '').trim().replace(/^["']|["']$/g, '')
    if (!SAFE_FRAGMENT_RE.test(inner)) {
      return { ok: false, reason: 'disallowed external CSS url()' }
    }
  }

  return { ok: true }
}
