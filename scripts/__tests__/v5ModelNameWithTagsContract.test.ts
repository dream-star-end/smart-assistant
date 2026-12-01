import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const EXTRAS_PATH = join(ROOT, 'packages/web-react/src/components/ModelSelectorExtras.tsx')
const PANEL_PATH = join(ROOT, 'packages/web-react/src/components/ModelSelectorPanel.tsx')
const JOURNEY_BROWSER_PATH = join(ROOT, 'scripts/lib/journey-browser.mjs')

test('ModelNameWithTags preserves raw catalog display_name in title and .sr-only while splitting tags (OCV5-962)', () => {
  const extras = readFileSync(EXTRAS_PATH, 'utf8')
  const fnStart = extras.indexOf('export function ModelNameWithTags(')
  assert.ok(fnStart >= 0, 'ModelNameWithTags component must exist in ModelSelectorExtras.tsx')
  const fnEnd = extras.indexOf('\nexport function CostMark(', fnStart)
  assert.ok(fnEnd > fnStart, 'failed to bound ModelNameWithTags body')
  const body = extras.slice(fnStart, fnEnd)

  assert.match(body, /title=\{rawLabel\}/, 'ModelNameWithTags must expose rawLabel via title={rawLabel}')
  assert.match(
    body,
    /<span className="sr-only">\{rawLabel\}<\/span>/,
    'ModelNameWithTags must render rawLabel inside .sr-only when suffixes are split into tags',
  )
  assert.match(
    body,
    /<span aria-hidden="true" className="truncate">\s*\{cleanName\}\s*<\/span>/,
    'ModelNameWithTags must keep visible cleanName inside .truncate with aria-hidden when sr-only is present',
  )
  assert.match(
    body,
    /<span className="truncate">\{cleanName\}<\/span>/,
    'ModelNameWithTags must render .truncate when rawLabel has no stripped suffixes',
  )
  assert.match(
    body,
    /aria-hidden="true"[\s\S]*?data-model-tag=\{tag\.label\}/,
    'ModelNameWithTags suffix badges must be aria-hidden and carry data-model-tag',
  )
})

test('ModelSelectorPanel model items pair data-model-id with title and ModelNameWithTags', () => {
  const panel = readFileSync(PANEL_PATH, 'utf8')
  const itemMatches = [...panel.matchAll(/<PickerItem\b[\s\S]*?<\/PickerItem>/g)]
  const modelItems = itemMatches.map((m) => m[0]).filter((block) => block.includes('data-model-id='))
  assert.ok(modelItems.length >= 4, `expected >= 4 data-model-id PickerItems, found ${modelItems.length}`)

  for (const [idx, block] of modelItems.entries()) {
    assert.match(
      block,
      /\btitle=\{/,
      `PickerItem #${idx + 1} with data-model-id must preserve full catalog label via title={...}`,
    )
    assert.match(
      block,
      /<ModelNameWithTags\b/,
      `PickerItem #${idx + 1} with data-model-id must render ModelNameWithTags`,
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
