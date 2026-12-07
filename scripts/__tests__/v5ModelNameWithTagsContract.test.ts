import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// tsx uses root tsconfig classic JSX transform when executing scripts/__tests__;
// expose React on globalThis before loading packages/web-react automatic-JSX TSX modules.
;(globalThis as { React?: typeof React }).React = React

// ModelSelectorExtras imports UI primitives (e.g. SteppedLevelSlider -> ./steppedLevelSlider.css)
// that rely on Vite CSS asset handling. Stub .css side-effect imports under Node/tsx so this
// contract test remains decoupled from CSS bundling.
register(
  `data:text/javascript,${encodeURIComponent(
    `export async function load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {}' };
      }
      return nextLoad(url, context);
    }`,
  )}`,
)

const { ModelNameWithTags, parseModelDisplayMeta } = await import(
  '../../packages/web-react/src/components/ModelSelectorExtras.tsx'
)

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const PANEL_PATH = join(ROOT, 'packages/web-react/src/components/ModelSelectorPanel.tsx')
const JOURNEY_BROWSER_PATH = join(ROOT, 'scripts/lib/journey-browser.mjs')

function extractJourneyLabelsFromHtml(html: string): {
  titleLabel: string
  srLabel: string
  visibleLabel: string
  resolvedLabel: string
} {
  const titleMatch = /\btitle="([^"]+)"/.exec(html)
  const srMatch = /<span[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>([^<]+)<\/span>/.exec(html)
  const truncateMatch = /<span[^>]*class="[^"]*\btruncate\b[^"]*"[^>]*>([^<]+)<\/span>/.exec(html)
  const titleLabel = (titleMatch?.[1] ?? '').trim()
  const srLabel = (srMatch?.[1] ?? '').trim()
  const visibleLabel = (truncateMatch?.[1] ?? '').trim()
  return {
    titleLabel,
    srLabel,
    visibleLabel,
    resolvedLabel: titleLabel || srLabel || visibleLabel,
  }
}

test('ModelNameWithTags renders real DOM output for suffixed (1M), Antigravity, and plain labels aligned with journey-browser (OCV5-962 W3)', () => {
  // 1. Suffixed catalog label: "(1M)" split into aria-hidden badge, full raw label preserved in title + .sr-only
  const meta1m = parseModelDisplayMeta('Claude Sonnet 4.6 (1M)', 'claude-sonnet-4-6-1m')
  assert.equal(meta1m.raw, 'Claude Sonnet 4.6 (1M)')
  assert.equal(meta1m.cleanName, 'Claude Sonnet 4.6')
  assert.deepEqual(meta1m.tags, [{ label: '1M', tone: 'neutral' }])

  const html1m = renderToStaticMarkup(
    React.createElement(ModelNameWithTags, {
      rawLabel: 'Claude Sonnet 4.6 (1M)',
      modelId: 'claude-sonnet-4-6-1m',
    }),
  )
  const extracted1m = extractJourneyLabelsFromHtml(html1m)
  assert.equal(extracted1m.titleLabel, 'Claude Sonnet 4.6 (1M)')
  assert.equal(extracted1m.srLabel, 'Claude Sonnet 4.6 (1M)')
  assert.equal(extracted1m.visibleLabel, 'Claude Sonnet 4.6')
  assert.equal(extracted1m.resolvedLabel, 'Claude Sonnet 4.6 (1M)')
  assert.match(html1m, /aria-hidden="true"[^>]*class="truncate"[^>]*>Claude Sonnet 4\.6<\/span>/)
  assert.match(html1m, /aria-hidden="true"[^>]*data-model-tag="1M"[^>]*>1M<\/span>/)

  // 2. Plain catalog label (no suffix): no duplicate .sr-only, title and .truncate both equal raw label
  const htmlPlain = renderToStaticMarkup(
    React.createElement(ModelNameWithTags, {
      rawLabel: 'DeepSeek V4 Flash',
      modelId: 'deepseek-v4-flash',
    }),
  )
  const extractedPlain = extractJourneyLabelsFromHtml(htmlPlain)
  assert.equal(extractedPlain.titleLabel, 'DeepSeek V4 Flash')
  assert.equal(extractedPlain.srLabel, '')
  assert.equal(extractedPlain.visibleLabel, 'DeepSeek V4 Flash')
  assert.equal(extractedPlain.resolvedLabel, 'DeepSeek V4 Flash')
  assert.doesNotMatch(htmlPlain, /\bsr-only\b/)
  assert.doesNotMatch(htmlPlain, /data-model-tag=/)

  // 3. Antigravity suffix stripped visually without badge, raw label still preserved in title + .sr-only
  const htmlAg = renderToStaticMarkup(
    React.createElement(ModelNameWithTags, {
      rawLabel: 'Gemini 3 Pro (Antigravity)',
      modelId: 'gemini-3-pro-ag',
    }),
  )
  const extractedAg = extractJourneyLabelsFromHtml(htmlAg)
  assert.equal(extractedAg.titleLabel, 'Gemini 3 Pro (Antigravity)')
  assert.equal(extractedAg.srLabel, 'Gemini 3 Pro (Antigravity)')
  assert.equal(extractedAg.visibleLabel, 'Gemini 3 Pro')
  assert.equal(extractedAg.resolvedLabel, 'Gemini 3 Pro (Antigravity)')
  assert.doesNotMatch(htmlAg, /data-model-tag="Antigravity"/)
})

test('ModelSelectorPanel model items pair data-model-id with matching raw label in both title and ModelNameWithTags', () => {
  const panel = readFileSync(PANEL_PATH, 'utf8')
  const itemMatches = [...panel.matchAll(/<PickerItem\b[\s\S]*?<\/PickerItem>/g)]
  const modelItems = itemMatches.map((m) => m[0]).filter((block) => block.includes('data-model-id='))
  assert.ok(modelItems.length >= 4, `expected >= 4 data-model-id PickerItems, found ${modelItems.length}`)

  for (const [idx, block] of modelItems.entries()) {
    const titleExpr = /\btitle=\{([^}]+)\}/.exec(block)?.[1]?.trim()
    const rawLabelExpr = /<ModelNameWithTags\b[\s\S]*?\brawLabel=\{([^}]+)\}/.exec(block)?.[1]?.trim()
    assert.ok(titleExpr, `PickerItem #${idx + 1} with data-model-id must set title={...}`)
    assert.ok(rawLabelExpr, `PickerItem #${idx + 1} with data-model-id must render ModelNameWithTags rawLabel={...}`)
    assert.equal(
      titleExpr,
      rawLabelExpr,
      `PickerItem #${idx + 1} title={${titleExpr}} must pass the same expression as ModelNameWithTags rawLabel={${rawLabelExpr}}`,
    )
  }
})

test('scripts/lib/journey-browser.mjs reads .truncate, title, and .sr-only aligned with ModelNameWithTags', () => {
  const journey = readFileSync(JOURNEY_BROWSER_PATH, 'utf8')
  const fnStart = journey.indexOf('export async function selectJourneyModel(')
  assert.ok(fnStart >= 0, 'selectJourneyModel must exist in scripts/lib/journey-browser.mjs')
  const fnEnd = journey.indexOf('\nexport async function waitJourneyUserRow(', fnStart)
  assert.ok(fnEnd > fnStart, 'failed to bound selectJourneyModel body')
  const body = journey.slice(fnStart, fnEnd)

  assert.match(body, /page\.locator\(`\[data-model-id="\$\{id\}"\]`\)/)
  assert.match(body, /item\.locator\("\.truncate"\)\.textContent\(\)/)
  assert.match(body, /item\.getAttribute\("title"\)/)
  assert.match(body, /item\.locator\("\.sr-only"\)/)
  assert.match(body, /const label = titleLabel \|\| srLabel \|\| visibleLabel/)
})
