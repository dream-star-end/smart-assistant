/**
 * OCV5-1050 P1-3 regression tests: linear-time text trimming in Gateway hot paths.
 *
 * Ensures none of the audited trailing-quantifier trim helpers exhibit O(n^2) V8 RegExp
 * backtracking on wide space-padded or punctuation-heavy inputs that could synchronously
 * stall the container Gateway event loop and hang `/healthz`.
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/gatewayRegexLinearTime.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BASELINE_RESTRICT_END,
  BASELINE_RESTRICT_START,
  stripBaselineRestrictions,
} from '../promptSlots.js'
import { evaluateEntryCondition, parseEntryCondition } from '../taskboard/entryCondition.js'
import { extractGeneratedOutputPaths } from '../projectAssetCollector.js'
import { buildMidSessionAnchorsSection } from '../sessionCheckpointAnchors.js'
import { extractGenericBgTaskStartId } from '../engine/antigravitySwarmBgTasks.js'

describe('Gateway linear-time trim helpers (OCV5-1050 P1-3)', () => {
  it('stripBaselineRestrictions preserves exact trimming semantics and runs linearly on 40k space-padded lines', () => {
    const basic =
      `Header   \n${BASELINE_RESTRICT_START}\nsecret rule\n${BASELINE_RESTRICT_END}\n\n\nFooter \t \n`
    assert.equal(stripBaselineRestrictions(basic), 'Header\n\nFooter\n')

    // Legacy `/[^\S\n]+$/gm` took >20s on 40k leading spaces followed by a non-space char.
    const wide =
      `${' '.repeat(40_000)}X   \n${BASELINE_RESTRICT_START}drop${BASELINE_RESTRICT_END}\n${' '.repeat(40_000)}Y\t \n`
    const started = performance.now()
    const out = stripBaselineRestrictions(wide)
    const elapsedMs = performance.now() - started
    assert.equal(out, `${' '.repeat(40_000)}X\n\n${' '.repeat(40_000)}Y\n`)
    assert.ok(elapsedMs < 500, `expected linear execution (<500ms), got ${elapsedMs.toFixed(1)}ms`)
  })

  it('evaluateEntryCondition(has_body_section) trims trailing hashes linearly on wide headings', () => {
    const parsed = parseEntryCondition('has_body_section("Acceptance")')
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return

    const makeCtx = (body: string) => ({
      body,
      labels: [] as const,
      hasOpenBlockers: false,
      commentAuthorKinds: [] as const,
      priority: 'P1' as const,
      lastRunSucceeded: true,
    })

    assert.equal(
      evaluateEntryCondition(parsed.ast, makeCtx('## Acceptance ###\nbody text\n## C#\n')),
      true,
    )
    const csharp = parseEntryCondition('has_body_section("C# guide")')
    assert.equal(csharp.ok, true)
    if (!csharp.ok) return
    assert.equal(
      evaluateEntryCondition(csharp.ast, makeCtx('## C# guide ###\nbody\n')),
      true,
    )

    // Legacy `HEADING_RE` + `m[2].replace(/\s+#*$/, '')` backtracked quadratically on 40k spaces.
    const wideBody = `# X${' '.repeat(40_000)}Y\n## Acceptance ##\n`
    const started = performance.now()
    const matched = evaluateEntryCondition(parsed.ast, makeCtx(wideBody))
    const elapsedMs = performance.now() - started
    assert.equal(matched, true)
    assert.ok(elapsedMs < 500, `expected linear execution (<500ms), got ${elapsedMs.toFixed(1)}ms`)
  })

  it('extractGeneratedOutputPaths strips trailing punctuation linearly on long dot runs', () => {
    assert.deepEqual(
      extractGeneratedOutputPaths('Report ready: /home/agent/.openclaude/generated/report.pdf。'),
      ['/home/agent/.openclaude/generated/report.pdf'],
    )

    // Legacy `/[.,;:!?。，、)\]}>]+$/u` backtracked O(n^2) on long dot runs ending in non-punct.
    const widePath = `/home/agent/.openclaude/generated/${'.'.repeat(40_000)}report.txt).`
    const started = performance.now()
    const extracted = extractGeneratedOutputPaths(widePath)
    const elapsedMs = performance.now() - started
    assert.ok(Array.isArray(extracted))
    assert.ok(elapsedMs < 500, `expected linear execution (<500ms), got ${elapsedMs.toFixed(1)}ms`)
  })

  it('buildMidSessionAnchorsSection strips trailing anchor punctuation linearly on long punctuation runs', () => {
    const wideAbsPath = `/home/agent/${'.'.repeat(40_000)}report.ts...`
    const started = performance.now()
    const section = buildMidSessionAnchorsSection({
      midRows: [{ role: 'user', text: `请只改 ${wideAbsPath} 不要删其他文件。` }],
      truncatedTails: [],
      alreadyVisibleText: '',
      maxChars: 2000,
    })
    const elapsedMs = performance.now() - started
    assert.ok(typeof section === 'string')
    assert.ok(elapsedMs < 500, `expected linear execution (<500ms), got ${elapsedMs.toFixed(1)}ms`)
  })

  it('extractGenericBgTaskStartId trims trailing punctuation cleanly without quadratic regex', () => {
    const id = extractGenericBgTaskStartId({
      type: 'GENERIC',
      status: 'RUNNING',
      content: 'Tool is running as a background task with task id: conv-123/task-42...',
    })
    assert.equal(id, 'conv-123/task-42')
  })
})
