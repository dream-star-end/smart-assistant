/**
 * Apache-2.0 HyperFrames motion graphics composition builder & CLI wrapper (OCV5-1606).
 *
 * Strictly Apache-2.0 / MIT compliant (`heygen-com/hyperframes` HTML-to-MP4 engine +
 * deterministic paused GSAP timeline contract). Zero AGPL dependencies.
 */

import { execFile } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

export const HYPERFRAMES_ENGINE_META = {
  name: 'hyperframes',
  license: 'Apache-2.0',
  cliPackage: 'hyperframes',
} as const

export const MOTION_TEMPLATE_KINDS = [
  'title_card',
  'callout_card',
  'highlight_caption',
  'data_card',
] as const

export type MotionTemplateKind = (typeof MOTION_TEMPLATE_KINDS)[number]

export const MOTION_THEMES = ['dark', 'light', 'cinema'] as const
export type MotionTheme = (typeof MOTION_THEMES)[number]

export type MotionFps = 24 | 25 | 30

export interface MotionMetricItem {
  label: string
  value: string
}

export interface MotionOverlaySpec {
  template: MotionTemplateKind
  title: string
  subtitle?: string
  accentText?: string
  metrics?: Array<{ label: string; value: string }>
  durationSec: number
  width: number
  height: number
  fps: number
  theme?: 'dark' | 'light' | 'cinema'
  safeAreaPct?: number
}

export interface ValidatedMotionOverlaySpec extends MotionOverlaySpec {
  fps: MotionFps
  theme: MotionTheme
  safeAreaPct: number
  metrics: MotionMetricItem[]
}

export type HyperframesCliAction = 'init' | 'lint' | 'check' | 'render'
export type HyperframesRenderQuality = 'draft' | 'looks' | 'delivery'

export interface HyperframesCliOptions {
  projectDir?: string
  entryFile?: string
  output?: string
  quality?: HyperframesRenderQuality
  snapshots?: boolean
  fps?: MotionFps
  format?: 'mp4' | 'webm'
  strict?: boolean
  json?: boolean
  useNpx?: boolean
}

export interface HyperframesEnvironmentStatus {
  ready: boolean
  missing: string[]
  nodeVersion: string | null
  chromePath: string | null
  usesHeadlessShell?: boolean
  ffmpegPath: string | null
  guidance: string
}

export interface HyperframesEnvProbe {
  nodeVersion?: () => Promise<string | null>
  isExecutable?: (filePath: string) => Promise<boolean>
  whichCommand?: (binName: string) => Promise<string | null>
  workspaceRoot?: string
  playwrightBrowsersDir?: string
}

export class MotionSpecError extends Error {
  readonly code = 'STUDIO_MOTION_INVALID_SPEC'
  constructor(message: string) {
    super(message)
    this.name = 'MotionSpecError'
  }
}

const SPEC_BOUNDS = {
  minDurationSec: 0.5,
  maxDurationSec: 30,
  minSafeAreaPct: 2,
  maxSafeAreaPct: 20,
  defaultSafeAreaPct: 8,
  titleChars: 200,
  subtitleChars: 300,
  accentChars: 120,
  metricLabelChars: 80,
  metricValueChars: 80,
  metricItems: 8,
} as const

const ALLOWED_FPS = new Set<number>([24, 25, 30])
const ALLOWED_TEMPLATES = new Set<string>(MOTION_TEMPLATE_KINDS)
const ALLOWED_THEMES = new Set<string>(MOTION_THEMES)
const ALLOWED_ACTIONS = new Set<string>(['init', 'lint', 'check', 'render'])
const ALLOWED_QUALITIES = new Set<string>(['draft', 'looks', 'delivery'])

/** Common 16:9, 9:16, and 1:1 broadcast/social resolutions. */
const ALLOWED_RESOLUTIONS = new Set<string>([
  '1280x720',
  '1920x1080',
  '2560x1440',
  '3840x2160',
  '720x1280',
  '1080x1920',
  '1440x2560',
  '2160x3840',
  '720x720',
  '1080x1080',
  '1440x1440',
  '2160x2160',
])

const CHROME_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/local/bin/chromium',
] as const

const FFMPEG_CANDIDATES = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'] as const

const THEME_TOKENS: Record<
  MotionTheme,
  {
    bg: string
    surface: string
    border: string
    ink: string
    muted: string
    accent: string
    accentSoft: string
  }
> = {
  dark: {
    bg: 'radial-gradient(circle at 18% 18%, #1e293b 0%, #0f172a 55%, #090d16 100%)',
    surface: 'rgba(15, 23, 42, 0.82)',
    border: 'rgba(148, 163, 184, 0.22)',
    ink: '#f8fafc',
    muted: '#cbd5e1',
    accent: '#3b82f6',
    accentSoft: 'rgba(59, 130, 246, 0.16)',
  },
  light: {
    bg: 'linear-gradient(145deg, #f8fafc 0%, #eef2f6 58%, #e2e8f0 100%)',
    surface: 'rgba(255, 255, 255, 0.88)',
    border: 'rgba(15, 23, 42, 0.12)',
    ink: '#0f172a',
    muted: '#475569',
    accent: '#2563eb',
    accentSoft: 'rgba(37, 99, 235, 0.12)',
  },
  cinema: {
    bg: 'radial-gradient(circle at 50% 24%, #182232 0%, #0b0f17 64%, #05070b 100%)',
    surface: 'rgba(11, 15, 23, 0.86)',
    border: 'rgba(226, 232, 240, 0.2)',
    ink: '#f1f5f9',
    muted: '#94a3b8',
    accent: '#60a5fa',
    accentSoft: 'rgba(96, 165, 250, 0.15)',
  },
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;')
}

export function escapeJsString(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

function cleanText(raw: unknown, field: string, ceiling: number, required: boolean): string | undefined {
  if (raw === undefined || raw === null) {
    if (required) throw new MotionSpecError(`${field} is required`)
    return undefined
  }
  if (typeof raw !== 'string') throw new MotionSpecError(`${field} must be a string`)
  // Strip C0 control chars except standard horizontal whitespace (tab/LF/CR).
  let cleaned = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const isDisallowedControl =
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    if (!isDisallowedControl) cleaned += raw[i]
  }
  const trimmed = cleaned.trim()
  if (!trimmed) {
    if (required) throw new MotionSpecError(`${field} must not be empty`)
    return undefined
  }
  if (trimmed.length > ceiling) {
    throw new MotionSpecError(`${field} exceeds ${ceiling} characters`)
  }
  return trimmed
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

export function validateMotionOverlaySpec(raw: unknown): ValidatedMotionOverlaySpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MotionSpecError('motion overlay spec must be an object')
  }
  const input = raw as Record<string, unknown>

  const template = input.template
  if (typeof template !== 'string' || !ALLOWED_TEMPLATES.has(template)) {
    throw new MotionSpecError(
      `template must be one of ${MOTION_TEMPLATE_KINDS.join(', ')}`,
    )
  }

  const title = cleanText(input.title, 'title', SPEC_BOUNDS.titleChars, true)!
  const subtitle = cleanText(input.subtitle, 'subtitle', SPEC_BOUNDS.subtitleChars, false)
  const accentText = cleanText(input.accentText, 'accentText', SPEC_BOUNDS.accentChars, false)

  const durationRaw = input.durationSec
  if (
    typeof durationRaw !== 'number' ||
    !Number.isFinite(durationRaw) ||
    durationRaw < SPEC_BOUNDS.minDurationSec ||
    durationRaw > SPEC_BOUNDS.maxDurationSec
  ) {
    throw new MotionSpecError(
      `durationSec must be between ${SPEC_BOUNDS.minDurationSec} and ${SPEC_BOUNDS.maxDurationSec}`,
    )
  }
  const durationSec = round3(durationRaw)

  const fpsRaw = input.fps
  if (typeof fpsRaw !== 'number' || !Number.isInteger(fpsRaw) || !ALLOWED_FPS.has(fpsRaw)) {
    throw new MotionSpecError('fps must be 24, 25, or 30')
  }
  const fps = fpsRaw as MotionFps

  const widthRaw = input.width
  const heightRaw = input.height
  if (
    typeof widthRaw !== 'number' ||
    typeof heightRaw !== 'number' ||
    !Number.isInteger(widthRaw) ||
    !Number.isInteger(heightRaw) ||
    !ALLOWED_RESOLUTIONS.has(`${widthRaw}x${heightRaw}`)
  ) {
    throw new MotionSpecError(
      `resolution ${String(widthRaw)}x${String(heightRaw)} is not a supported 16:9, 9:16, or 1:1 canvas`,
    )
  }

  const themeRaw = input.theme ?? 'dark'
  if (typeof themeRaw !== 'string' || !ALLOWED_THEMES.has(themeRaw)) {
    throw new MotionSpecError(`theme must be one of ${MOTION_THEMES.join(', ')}`)
  }
  const theme = themeRaw as MotionTheme

  const safeRaw = input.safeAreaPct ?? SPEC_BOUNDS.defaultSafeAreaPct
  if (
    typeof safeRaw !== 'number' ||
    !Number.isFinite(safeRaw) ||
    safeRaw < SPEC_BOUNDS.minSafeAreaPct ||
    safeRaw > SPEC_BOUNDS.maxSafeAreaPct
  ) {
    throw new MotionSpecError(
      `safeAreaPct must be between ${SPEC_BOUNDS.minSafeAreaPct} and ${SPEC_BOUNDS.maxSafeAreaPct}`,
    )
  }
  const safeAreaPct = round3(safeRaw)

  const metrics: MotionMetricItem[] = []
  if (input.metrics !== undefined) {
    if (!Array.isArray(input.metrics)) {
      throw new MotionSpecError('metrics must be an array of { label, value }')
    }
    if (input.metrics.length > SPEC_BOUNDS.metricItems) {
      throw new MotionSpecError(`metrics cannot exceed ${SPEC_BOUNDS.metricItems} items`)
    }
    for (let i = 0; i < input.metrics.length; i++) {
      const item = input.metrics[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new MotionSpecError(`metrics[${i}] must be an object`)
      }
      const rec = item as Record<string, unknown>
      const label = cleanText(rec.label, `metrics[${i}].label`, SPEC_BOUNDS.metricLabelChars, true)!
      const value = cleanText(rec.value, `metrics[${i}].value`, SPEC_BOUNDS.metricValueChars, true)!
      metrics.push({ label, value })
    }
  }

  return {
    template: template as MotionTemplateKind,
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(accentText ? { accentText } : {}),
    metrics,
    durationSec,
    width: widthRaw,
    height: heightRaw,
    fps,
    theme,
    safeAreaPct,
  }
}

function renderTemplateMarkup(spec: ValidatedMotionOverlaySpec): string {
  const titleHtml = escapeHtml(spec.title)
  const subHtml = spec.subtitle ? escapeHtml(spec.subtitle) : ''
  const accentHtml = spec.accentText ? escapeHtml(spec.accentText) : ''

  switch (spec.template) {
    case 'title_card':
      return [
        '<div class="hf-hero hf-anim-group">',
        accentHtml ? `  <div class="hf-eyebrow hf-anim-item">${accentHtml}</div>` : '',
        `  <h1 class="hf-title hf-anim-item">${titleHtml}</h1>`,
        '  <div class="hf-rule hf-anim-item"></div>',
        subHtml ? `  <p class="hf-subtitle hf-anim-item">${subHtml}</p>` : '',
        '</div>',
      ]
        .filter(Boolean)
        .join('\n')

    case 'callout_card':
      return [
        '<div class="hf-callout-wrap">',
        '  <div class="hf-callout-card hf-anim-item">',
        accentHtml ? `    <span class="hf-pill hf-anim-item">${accentHtml}</span>` : '',
        `    <h2 class="hf-callout-title hf-anim-item">${titleHtml}</h2>`,
        subHtml ? `    <p class="hf-callout-sub hf-anim-item">${subHtml}</p>` : '',
        '  </div>',
        '</div>',
      ]
        .filter(Boolean)
        .join('\n')

    case 'highlight_caption':
      return [
        '<div class="hf-caption-dock">',
        '  <div class="hf-caption-bar hf-anim-item">',
        accentHtml ? `    <span class="hf-caption-tag hf-anim-item">${accentHtml}</span>` : '',
        '    <div class="hf-caption-copy">',
        `      <div class="hf-caption-title hf-anim-item">${titleHtml}</div>`,
        subHtml ? `      <div class="hf-caption-sub hf-anim-item">${subHtml}</div>` : '',
        '    </div>',
        '  </div>',
        '</div>',
      ]
        .filter(Boolean)
        .join('\n')

    case 'data_card': {
      const cards = spec.metrics.map(
        (m) =>
          `<div class="hf-metric-card hf-anim-item"><div class="hf-metric-val">${escapeHtml(m.value)}</div><div class="hf-metric-lbl">${escapeHtml(m.label)}</div></div>`,
      )
      return [
        '<div class="hf-data-panel">',
        '  <div class="hf-data-head">',
        accentHtml ? `    <div class="hf-eyebrow hf-anim-item">${accentHtml}</div>` : '',
        `    <h2 class="hf-data-title hf-anim-item">${titleHtml}</h2>`,
        subHtml ? `    <p class="hf-data-sub hf-anim-item">${subHtml}</p>` : '',
        '  </div>',
        cards.length > 0 ? `  <div class="hf-metrics-grid">\n    ${cards.join('\n    ')}\n  </div>` : '',
        '</div>',
      ]
        .filter(Boolean)
        .join('\n')
    }
  }
}

export function buildHyperframesComposition(spec: MotionOverlaySpec): {
  compositionId: string
  html: string
  manifestJson: string
} {
  const s = validateMotionOverlaySpec(spec)
  const compositionId = `hf-${s.template.replace(/_/g, '-')}`
  const tokens = THEME_TOKENS[s.theme]
  const enterDur = round3(Math.min(0.55, s.durationSec * 0.35))
  const exitDur = round3(Math.min(0.4, s.durationSec * 0.25))
  const exitStart = round3(Math.max(enterDur, s.durationSec - exitDur))
  const markup = renderTemplateMarkup(s)
  const safeIdJs = escapeJsString(compositionId)

  const html = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=${s.width}, height=${s.height}" />
    <title>${escapeHtml(s.title)}</title>
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js"></script>
    <style>
      :root { --hf-bg: ${tokens.bg}; --hf-surface: ${tokens.surface}; --hf-border: ${tokens.border}; --hf-ink: ${tokens.ink}; --hf-muted: ${tokens.muted}; --hf-accent: ${tokens.accent}; --hf-accent-soft: ${tokens.accentSoft}; --hf-font-sans: Noto Sans CJK SC, PingFang SC, sans-serif; }
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: ${s.width}px; height: ${s.height}px; overflow: hidden; background: #090d16; color: var(--hf-ink); font-family: var(--hf-font-sans); -webkit-font-smoothing: antialiased; }
      #stage { position: relative; width: ${s.width}px; height: ${s.height}px; overflow: hidden; background: var(--hf-bg); }
      .hf-safe { position: absolute; inset: 0; padding: ${s.safeAreaPct}%; display: flex; flex-direction: column; }
      .hf-hero { margin: auto 0; max-width: 84%; display: flex; flex-direction: column; gap: 1.8vmin; }
      .hf-eyebrow { display: inline-flex; align-self: flex-start; padding: 0.7vmin 1.8vmin; border-radius: 999px; background: var(--hf-accent-soft); border: 1px solid var(--hf-border); color: var(--hf-accent); font-size: 2.8vmin; font-weight: 600; letter-spacing: 0.08em; }
      .hf-title { margin: 0; font-size: 6.8vmin; line-height: 1.16; font-weight: 700; letter-spacing: -0.02em; }
      .hf-rule { width: 9vmin; height: 0.45vmin; border-radius: 999px; background: var(--hf-accent); }
      .hf-subtitle { margin: 0; font-size: 3vmin; line-height: 1.45; color: var(--hf-muted); }
      .hf-callout-wrap { margin-top: auto; display: flex; align-items: flex-end; }
      .hf-callout-card { max-width: 74%; padding: 3.2vmin 3.8vmin; border-radius: 2.2vmin; background: var(--hf-surface); border: 1px solid var(--hf-border); border-left: 0.6vmin solid var(--hf-accent); box-shadow: 0 20px 50px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; gap: 1.3vmin; }
      .hf-pill { align-self: flex-start; padding: 0.55vmin 1.5vmin; border-radius: 0.8vmin; background: var(--hf-accent-soft); color: var(--hf-accent); font-size: 2.7vmin; font-weight: 600; }
      .hf-callout-title { margin: 0; font-size: 4.4vmin; line-height: 1.24; font-weight: 700; }
      .hf-callout-sub { margin: 0; font-size: 2.9vmin; line-height: 1.45; color: var(--hf-muted); }
      .hf-caption-dock { margin-top: auto; display: flex; justify-content: center; }
      .hf-caption-bar { display: inline-flex; align-items: center; gap: 2vmin; max-width: 90%; padding: 1.8vmin 3vmin; border-radius: 1.6vmin; background: var(--hf-surface); border: 1px solid var(--hf-border); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.26); }
      .hf-caption-tag { padding: 0.65vmin 1.5vmin; border-radius: 0.9vmin; background: var(--hf-accent); color: #ffffff; font-size: 2.7vmin; font-weight: 700; white-space: nowrap; }
      .hf-caption-copy { display: flex; flex-direction: column; gap: 0.4vmin; }
      .hf-caption-title { font-size: 3.5vmin; font-weight: 700; line-height: 1.25; }
      .hf-caption-sub { font-size: 2.8vmin; color: var(--hf-muted); }
      .hf-data-panel { margin: auto 0; display: flex; flex-direction: column; gap: 3.2vmin; }
      .hf-data-head { display: flex; flex-direction: column; gap: 1.2vmin; }
      .hf-data-title { margin: 0; font-size: 5.2vmin; font-weight: 700; line-height: 1.2; }
      .hf-data-sub { margin: 0; font-size: 2.9vmin; color: var(--hf-muted); }
      .hf-metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(22vmin, 1fr)); gap: 2.2vmin; }
      .hf-metric-card { padding: 2.6vmin 2.8vmin; border-radius: 1.8vmin; background: var(--hf-surface); border: 1px solid var(--hf-border); display: flex; flex-direction: column; gap: 0.9vmin; }
      .hf-metric-val { font-size: 5vmin; font-weight: 700; color: var(--hf-accent); line-height: 1.1; }
      .hf-metric-lbl { font-size: 2.8vmin; color: var(--hf-muted); }
    </style>
  </head>
  <body>
    <div
      id="stage"
      data-composition-id="${escapeHtml(compositionId)}"
      data-start="0"
      data-width="${s.width}"
      data-height="${s.height}"
      data-duration="${s.durationSec}"
      data-fps="${s.fps}"
    >
      <section
        id="hf-scene-root"
        class="hf-safe clip"
        data-start="0"
        data-duration="${s.durationSec}"
        data-track-index="0"
      >
${markup}
      </section>
    </div>
    <script>
      (function () {
        var compId = "${safeIdJs}";
        var totalDur = ${s.durationSec};
        var enterDur = ${enterDur};
        var exitStart = ${exitStart};
        var exitDur = ${exitDur};
        var nodes = Array.prototype.slice.call(document.querySelectorAll(".hf-anim-item"));
        window.__timelines = window.__timelines || {};
        if (window.gsap && typeof window.gsap.timeline === "function") {
          var tl = window.gsap.timeline({ paused: true });
          if (nodes.length > 0) {
            tl.fromTo(
              nodes,
              { y: 12, opacity: 0.92 },
              { y: 0, opacity: 1, duration: enterDur, stagger: 0.05, ease: "power3.out" },
              0
            );
            if (exitDur > 0.05 && exitStart < totalDur) {
              tl.to(
                nodes,
                { y: -10, opacity: 0.85, duration: exitDur, ease: "power2.in" },
                exitStart
              );
            }
          }
          window.__timelines[compId] = tl;
        } else {
          var applyAt = function (t) {
            var clamped = Math.max(0, Math.min(totalDur, Number(t) || 0));
            var alpha = 1;
            var offset = 0;
            if (enterDur > 0 && clamped < enterDur) {
              alpha = clamped / enterDur;
              offset = (1 - alpha) * 24;
            } else if (exitDur > 0.05 && clamped > exitStart) {
              alpha = Math.max(0, 1 - (clamped - exitStart) / exitDur);
              offset = -(1 - alpha) * 12;
            }
            for (var i = 0; i < nodes.length; i++) {
              nodes[i].style.opacity = String(alpha);
              nodes[i].style.transform = "translateY(" + offset.toFixed(2) + "px)";
            }
          };
          applyAt(0);
          window.__timelines[compId] = {
            paused: true,
            duration: function () { return totalDur; },
            seek: function (t) { applyAt(t); return this; },
            progress: function (p) { applyAt((Number(p) || 0) * totalDur); return this; }
          };
        }
      })();
    </script>
  </body>
</html>
`

  const manifest = {
    $schema: 'https://hyperframes.heygen.com/schema/hyperframes.json',
    engine: HYPERFRAMES_ENGINE_META,
    entryFile: 'index.html',
    composition: {
      id: compositionId,
      template: s.template,
      width: s.width,
      height: s.height,
      fps: s.fps,
      durationSec: s.durationSec,
      theme: s.theme,
      safeAreaPct: s.safeAreaPct,
    },
    paths: {
      blocks: 'compositions',
      components: 'compositions/components',
      assets: 'assets',
    },
  }

  return {
    compositionId,
    html,
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
  }
}

function assertSafeCliPath(raw: string, field: string): string {
  if (typeof raw !== 'string') {
    throw new MotionSpecError(`${field} must be a string`)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new MotionSpecError(`${field} must not be empty`)
  }
  if (trimmed.includes('\0') || trimmed.includes('\r') || trimmed.includes('\n')) {
    throw new MotionSpecError(`${field} contains forbidden control characters`)
  }
  if (trimmed.startsWith('-')) {
    throw new MotionSpecError(`${field} must not start with "-"`)
  }
  const segments = trimmed.split(/[\\/]+/)
  if (segments.includes('..')) {
    throw new MotionSpecError(`${field} must not contain ".." path traversal`)
  }
  return trimmed
}

export function buildHyperframesCliArgs(
  action: HyperframesCliAction,
  opts: HyperframesCliOptions = {},
): string[] {
  if (typeof action !== 'string' || !ALLOWED_ACTIONS.has(action)) {
    throw new MotionSpecError(`unsupported hyperframes action: ${String(action)}`)
  }
  const argv: string[] = opts.useNpx
    ? ['npx', '--yes', HYPERFRAMES_ENGINE_META.cliPackage, action]
    : [HYPERFRAMES_ENGINE_META.cliPackage, action]

  if (opts.projectDir !== undefined) {
    argv.push(assertSafeCliPath(opts.projectDir, 'projectDir'))
  }
  if (opts.entryFile !== undefined) {
    argv.push('--composition', assertSafeCliPath(opts.entryFile, 'entryFile'))
  }
  if (opts.quality !== undefined) {
    if (!ALLOWED_QUALITIES.has(opts.quality)) {
      throw new MotionSpecError('quality must be draft, looks, or delivery')
    }
    argv.push('--quality', opts.quality)
  }
  if (opts.fps !== undefined) {
    if (!ALLOWED_FPS.has(opts.fps)) {
      throw new MotionSpecError('fps must be 24, 25, or 30')
    }
    argv.push('--fps', String(opts.fps))
  }
  if (opts.format !== undefined) {
    if (opts.format !== 'mp4' && opts.format !== 'webm') {
      throw new MotionSpecError('format must be mp4 or webm')
    }
    argv.push('--format', opts.format)
  }
  if (opts.snapshots) {
    argv.push('--snapshots')
  }
  if (opts.strict) {
    argv.push('--strict')
  }
  if (opts.json) {
    argv.push('--json')
  }
  if (opts.output !== undefined) {
    argv.push('--output', assertSafeCliPath(opts.output, 'output'))
  }
  return argv
}

function defaultIsExecutable(filePath: string): Promise<boolean> {
  return access(filePath, fsConstants.X_OK)
    .then(() => true)
    .catch(() => false)
}

function defaultWhichCommand(binName: string): Promise<string | null> {
  return new Promise((resolveDone) => {
    execFile('which', [binName], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolveDone(null)
        return
      }
      const line = String(stdout ?? '')
        .split('\n')[0]
        ?.trim()
      resolveDone(line || null)
    })
  })
}

function defaultNodeVersion(): Promise<string | null> {
  const current = process.versions?.node
  if (current) return Promise.resolve(`v${current}`)
  return new Promise((resolveDone) => {
    execFile('node', ['--version'], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolveDone(null)
        return
      }
      resolveDone(String(stdout ?? '').trim() || null)
    })
  })
}

async function resolveBinary(
  fixedCandidates: readonly string[],
  pathNames: readonly string[],
  isExec: (p: string) => Promise<boolean>,
  whichCmd: (b: string) => Promise<string | null>,
): Promise<string | null> {
  const fixedChecks = await Promise.all(
    fixedCandidates.map(async (candidate) => ((await isExec(candidate)) ? candidate : null)),
  )
  const fixedHit = fixedChecks.find((c): c is string => c !== null)
  if (fixedHit) return fixedHit

  const whichChecks = await Promise.all(pathNames.map((name) => whichCmd(name)))
  return whichChecks.find((c): c is string => c !== null) ?? null
}

async function findPlaywrightHeadlessShell(
  browsersDir: string,
  isExec: (p: string) => Promise<boolean>,
): Promise<string | null> {
  const entries = await readdir(browsersDir).catch(() => [] as string[])
  const shellDirs = entries
    .filter((name) => name.startsWith('chromium_headless_shell-'))
    .sort()
    .reverse()
  for (const dir of shellDirs) {
    for (const sub of ['chrome-headless-shell-linux64', 'chrome-headless-shell-linux-arm64']) {
      const candidate = resolve(browsersDir, dir, sub, 'chrome-headless-shell')
      if (await isExec(candidate)) return candidate
    }
  }
  return null
}

export async function checkHyperframesEnvironment(
  probe: HyperframesEnvProbe = {},
): Promise<HyperframesEnvironmentStatus> {
  try {
    const isExec = probe.isExecutable ?? defaultIsExecutable
    const whichCmd = probe.whichCommand ?? defaultWhichCommand
    const getNodeVer = probe.nodeVersion ?? defaultNodeVersion
    const localHfBin = resolve(probe.workspaceRoot ?? process.cwd(), 'node_modules/.bin/hyperframes')
    const pwDir = probe.playwrightBrowsersDir ?? '/usr/local/share/ms-playwright'

    const [nodeVersion, headlessShellPath, systemChromePath, ffmpegPath, hyperframesBin, npxBin] =
      await Promise.all([
        getNodeVer().catch(() => null),
        findPlaywrightHeadlessShell(pwDir, isExec).catch(() => null),
        resolveBinary(
          CHROME_CANDIDATES,
          ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'],
          isExec,
          whichCmd,
        ).catch(() => null),
        resolveBinary(FFMPEG_CANDIDATES, ['ffmpeg'], isExec, whichCmd).catch(() => null),
        resolveBinary(
          [localHfBin, '/usr/local/bin/hyperframes'],
          ['hyperframes'],
          isExec,
          whichCmd,
        ).catch(() => null),
        resolveBinary(['/usr/bin/npx', '/usr/local/bin/npx'], ['npx'], isExec, whichCmd).catch(
          () => null,
        ),
      ])

    const chromePath = headlessShellPath ?? systemChromePath
    const usesHeadlessShell = Boolean(headlessShellPath)

    const missing: string[] = []
    if (!nodeVersion) missing.push('node')
    if (!chromePath) missing.push('chrome')
    if (!ffmpegPath) missing.push('ffmpeg')
    if (!hyperframesBin && !npxBin) missing.push('hyperframes')

    const ready = missing.length === 0
    const guidance = ready
      ? usesHeadlessShell
        ? 'HyperFrames (Apache-2.0) rendering dependencies are ready (chrome-headless-shell beginFrame capture available).'
        : 'HyperFrames (Apache-2.0) rendering dependencies are ready.'
      : `Missing HyperFrames rendering dependencies (${missing.join(', ')}). Ensure Node.js, headless Chromium/Chrome, ffmpeg, and Apache-2.0 hyperframes CLI (local binary or npx) are installed.`

    return {
      ready,
      missing,
      nodeVersion,
      chromePath,
      usesHeadlessShell,
      ffmpegPath,
      guidance,
    }
  } catch {
    return {
      ready: false,
      missing: ['node', 'chrome', 'ffmpeg', 'hyperframes'],
      nodeVersion: null,
      chromePath: null,
      ffmpegPath: null,
      guidance:
        'HyperFrames preflight probe encountered an unexpected environment error; ensure node, chromium, ffmpeg, and Apache-2.0 hyperframes CLI are available.',
    }
  }
}
