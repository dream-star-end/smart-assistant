#!/usr/bin/env tsx
/**
 * Fast mechanical anti-drift parity gate for system capabilities (target <2s).
 *
 * Enforces 4 zero-false-positive invariants:
 *   1. `operations-matrix.md` AUTO-GENERATED block matches live `SystemOperationRegistry` with 0 diff.
 *   2. Every `operationId` referenced in `prompts/system-assistant/**` and `skills/platform-guide/**`
 *      exists in the live `SystemOperationRegistry` (no ghost IDs, no legacy `preferences.update` `{patch:...}` drift).
 *   3. `oc-system.py` `TOPICS` tuple and `prompts/system-assistant/references/*.md` form a 1:1 closed bijection.
 *   4. Every registered write operation declares valid `uiRefresh` categories (when present / required) and
 *      `preferenceOperations.ts` `LABELS` keys match `PreferencesPatchSchema` 1:1.
 *
 * Usage:
 *   npm run check:system-capability-parity
 *
 * Exit: 0 ok, 1 violation(s) found.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SYSTEM_ACTION_REFRESH_CATEGORIES } from '../packages/protocol/src/systemActions.js'
import { PreferencesPatchSchema } from '../packages/commercial/src/user/preferences.js'
import {
  MATRIX_BEGIN_MARKER,
  MATRIX_END_MARKER,
  OPERATIONS_MATRIX_MD,
  REPO_ROOT,
  collectLiveSystemOperations,
  renderOperationsMatrixBlock,
} from './sync-system-capabilities.js'

const __filename = fileURLToPath(import.meta.url)

export const SYSTEM_ASSISTANT_PROMPTS_DIR = path.resolve(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/platform-runtime/prompts/system-assistant',
)
export const PLATFORM_GUIDE_DIR = path.resolve(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/ccb-baseline/skills/platform-guide',
)
export const OC_SYSTEM_PY = path.resolve(
  REPO_ROOT,
  'packages/commercial/agent-sandbox/platform-runtime/bin/oc-system.py',
)
export const PREFERENCE_OPERATIONS_TS = path.resolve(
  REPO_ROOT,
  'packages/commercial/src/system-assistant/preferenceOperations.ts',
)

const VALID_REFRESH_CATEGORIES: ReadonlySet<string> = new Set(SYSTEM_ACTION_REFRESH_CATEGORIES)

export type CapabilityParityViolationCode =
  | 'OPERATIONS_MATRIX_MISSING_MARKERS'
  | 'OPERATIONS_MATRIX_DRIFT'
  | 'GHOST_OPERATION_ID'
  | 'PREFERENCES_PATCH_WRAPPER_DRIFT'
  | 'TOPICS_PARSE_ERROR'
  | 'TOPICS_MISSING_FILE'
  | 'TOPICS_ORPHAN_FILE'
  | 'INVALID_UI_REFRESH'
  | 'PREFERENCES_LABELS_DRIFT'

export interface CapabilityParityViolation {
  readonly code: CapabilityParityViolationCode
  readonly file: string
  readonly detail: string
}

function collectMarkdownFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()!
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        out.push(full)
      }
    }
  }
  return out.sort()
}

export function extractMatrixBlock(markdown: string): string | null {
  const beginIdx = markdown.indexOf(MATRIX_BEGIN_MARKER)
  const endIdx = markdown.indexOf(MATRIX_END_MARKER)
  if (beginIdx < 0 || endIdx <= beginIdx) return null
  return markdown.slice(beginIdx, endIdx + MATRIX_END_MARKER.length)
}

/** Extract `oc-system (read|prepare|apply) <opId>` command references from markdown text. */
export function extractReferencedOperationIds(
  markdown: string,
  knownDomainPrefixes: ReadonlySet<string>,
): string[] {
  const found = new Set<string>()
  const cmdRe = /\boc-system\s+(?:read|prepare|apply)\s+([a-z][a-z0-9.-]{2,99})\b/g
  for (const m of markdown.matchAll(cmdRe)) {
    const id = m[1]
    if (id && !id.startsWith('<')) found.add(id)
  }

  // Also scan inline code tokens like `foo.bar.baz` or `foo.bar` whose first segment is a known system-op domain
  const codeRe = /`([a-z][a-z0-9-]*(?:\.[a-z0-9-]+){1,3})`/g
  const ignoredSuffixes = /\.(md|ts|tsx|js|mjs|cjs|py|json|yml|yaml|sql|css|html|sh|com|org|io|net)$/
  for (const m of markdown.matchAll(codeRe)) {
    const token = m[1]!
    if (ignoredSuffixes.test(token)) continue
    const prefix = token.split('.')[0]!
    if (knownDomainPrefixes.has(prefix)) {
      found.add(token)
    }
  }
  return [...found].sort()
}

export function parseOcSystemTopics(pySource: string): string[] | null {
  const match = pySource.match(/\bTOPICS\s*=\s*\(([\s\S]*?)\)/)
  if (!match) return null
  const items: string[] = []
  for (const m of match[1]!.matchAll(/['"]([a-z0-9-]+)['"]/g)) {
    items.push(m[1]!)
  }
  return items
}

export function parsePreferenceLabelsKeys(tsSource: string): string[] | null {
  const match = tsSource.match(/const\s+LABELS\b[\s\S]*?Object\.freeze\(\{([\s\S]*?)\}\)/)
  if (!match) return null
  const keys: string[] = []
  for (const m of match[1]!.matchAll(/^\s*([a-z0-9_]+)\s*:/gm)) {
    keys.push(m[1]!)
  }
  return keys.sort()
}

export interface CheckSystemCapabilityParityOptions {
  readonly operationsMatrixPath?: string
  readonly systemAssistantDir?: string
  readonly platformGuideDir?: string
  readonly ocSystemPyPath?: string
  readonly preferenceOperationsPath?: string
  readonly requireAllWritesUiRefresh?: boolean
}

export function checkSystemCapabilityParity(
  opts: CheckSystemCapabilityParityOptions = {},
): CapabilityParityViolation[] {
  const violations: CapabilityParityViolation[] = []
  const liveOps = collectLiveSystemOperations()
  const registeredOpIds = new Set(liveOps.map((op) => op.id))
  const knownDomainPrefixes = new Set(liveOps.map((op) => op.id.split('.')[0]!))
  // Also include historical phantom prefixes so typos like `notification.read-all` / `plugin.toggle` / `session.model` are caught
  knownDomainPrefixes.add('notification')
  knownDomainPrefixes.add('plugin')
  knownDomainPrefixes.add('session')

  const matrixPath = opts.operationsMatrixPath ?? OPERATIONS_MATRIX_MD
  const sysDir = opts.systemAssistantDir ?? SYSTEM_ASSISTANT_PROMPTS_DIR
  const guideDir = opts.platformGuideDir ?? PLATFORM_GUIDE_DIR
  const pyPath = opts.ocSystemPyPath ?? OC_SYSTEM_PY
  const prefOpsPath = opts.preferenceOperationsPath ?? PREFERENCE_OPERATIONS_TS

  // ── 1. Generated operations-matrix.md 0-diff check ──
  const expectedBlock = renderOperationsMatrixBlock(liveOps)
  const matrixRel = path.relative(REPO_ROOT, matrixPath)
  if (!fs.existsSync(matrixPath)) {
    violations.push({
      code: 'OPERATIONS_MATRIX_MISSING_MARKERS',
      file: matrixRel,
      detail: 'operations-matrix.md does not exist; run `npm run sync:system-capabilities`',
    })
  } else {
    const actualDoc = fs.readFileSync(matrixPath, 'utf8')
    const actualBlock = extractMatrixBlock(actualDoc)
    if (actualBlock === null) {
      violations.push({
        code: 'OPERATIONS_MATRIX_MISSING_MARKERS',
        file: matrixRel,
        detail: `missing ${MATRIX_BEGIN_MARKER} / ${MATRIX_END_MARKER}; run \`npm run sync:system-capabilities\``,
      })
    } else if (actualBlock !== expectedBlock) {
      violations.push({
        code: 'OPERATIONS_MATRIX_DRIFT',
        file: matrixRel,
        detail:
          'AUTO-GENERATED operations-matrix block drifted from live SystemOperationRegistry; run `npm run sync:system-capabilities`',
      })
    }
  }

  // ── 2. Docs operationId references exist + no stale preferences.update {"patch":...} drift ──
  const docFiles = [...collectMarkdownFiles(sysDir), ...collectMarkdownFiles(guideDir)]
  const stalePrefPatchRe = /preferences\.update[^\n]*["']patch["']\s*:/
  for (const file of docFiles) {
    const rel = path.relative(REPO_ROOT, file)
    const content = fs.readFileSync(file, 'utf8')
    for (const opId of extractReferencedOperationIds(content, knownDomainPrefixes)) {
      if (!registeredOpIds.has(opId)) {
        violations.push({
          code: 'GHOST_OPERATION_ID',
          file: rel,
          detail: `referenced operationId "${opId}" does not exist in live SystemOperationRegistry`,
        })
      }
    }
    if (stalePrefPatchRe.test(content)) {
      violations.push({
        code: 'PREFERENCES_PATCH_WRAPPER_DRIFT',
        file: rel,
        detail:
          'preferences.update takes flat PreferencesPatchSchema fields directly, NOT a {"patch":{...}} wrapper',
      })
    }
  }

  // ── 3. oc-system.py TOPICS <-> prompts/system-assistant/references/*.md bijection ──
  const pyRel = path.relative(REPO_ROOT, pyPath)
  if (!fs.existsSync(pyPath)) {
    violations.push({
      code: 'TOPICS_PARSE_ERROR',
      file: pyRel,
      detail: 'oc-system.py not found',
    })
  } else {
    const topics = parseOcSystemTopics(fs.readFileSync(pyPath, 'utf8'))
    if (!topics || topics.length === 0) {
      violations.push({
        code: 'TOPICS_PARSE_ERROR',
        file: pyRel,
        detail: 'failed to parse TOPICS tuple from oc-system.py',
      })
    } else {
      const refsDir = path.join(sysDir, 'references')
      const refFiles = fs.existsSync(refsDir)
        ? fs
            .readdirSync(refsDir)
            .filter((f) => f.endsWith('.md'))
            .map((f) => f.slice(0, -3))
            .sort()
        : []
      const refSet = new Set(refFiles)
      const topicSet = new Set(topics.filter((t) => t !== 'index'))

      for (const topic of topicSet) {
        if (!refSet.has(topic)) {
          violations.push({
            code: 'TOPICS_MISSING_FILE',
            file: pyRel,
            detail: `oc-system.py TOPICS lists "${topic}" but references/${topic}.md does not exist`,
          })
        }
      }
      for (const ref of refFiles) {
        if (!topicSet.has(ref)) {
          violations.push({
            code: 'TOPICS_ORPHAN_FILE',
            file: path.relative(REPO_ROOT, path.join(refsDir, `${ref}.md`)),
            detail: `references/${ref}.md exists but "${ref}" is missing from oc-system.py TOPICS`,
          })
        }
      }
    }
  }

  // ── 4. Write operation uiRefresh validity & PreferencesPatchSchema <-> LABELS 1:1 sync ──
  for (const op of liveOps) {
    if (op.effect !== 'write') continue
    const uiRefresh = (op as unknown as { uiRefresh?: readonly string[] }).uiRefresh
    if (uiRefresh !== undefined) {
      if (!Array.isArray(uiRefresh)) {
        violations.push({
          code: 'INVALID_UI_REFRESH',
          file: `operation:${op.id}`,
          detail: `write operation "${op.id}" declares non-array uiRefresh`,
        })
      } else {
        for (const cat of uiRefresh) {
          if (!VALID_REFRESH_CATEGORIES.has(cat)) {
            violations.push({
              code: 'INVALID_UI_REFRESH',
              file: `operation:${op.id}`,
              detail: `write operation "${op.id}" declares unknown uiRefresh category "${cat}"`,
            })
          }
        }
      }
    } else if (opts.requireAllWritesUiRefresh !== false) {
      violations.push({
        code: 'INVALID_UI_REFRESH',
        file: `operation:${op.id}`,
        detail: `write operation "${op.id}" is missing required uiRefresh declaration`,
      })
    }
  }

  const schemaKeys = Object.keys(PreferencesPatchSchema.shape).sort()
  const prefRel = path.relative(REPO_ROOT, prefOpsPath)
  const labelKeys = fs.existsSync(prefOpsPath)
    ? parsePreferenceLabelsKeys(fs.readFileSync(prefOpsPath, 'utf8'))
    : null
  if (!labelKeys) {
    violations.push({
      code: 'PREFERENCES_LABELS_DRIFT',
      file: prefRel,
      detail: 'failed to parse LABELS map from preferenceOperations.ts',
    })
  } else {
    const labelSet = new Set(labelKeys)
    const schemaSet = new Set(schemaKeys)
    const missingInLabels = schemaKeys.filter((k) => !labelSet.has(k))
    const extraInLabels = labelKeys.filter((k) => !schemaSet.has(k))
    if (missingInLabels.length > 0 || extraInLabels.length > 0) {
      violations.push({
        code: 'PREFERENCES_LABELS_DRIFT',
        file: prefRel,
        detail: `PreferencesPatchSchema <-> LABELS mismatch (missingInLabels=[${missingInLabels.join(',')}], extraInLabels=[${extraInLabels.join(',')}])`,
      })
    }
  }

  return violations
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false
  const entry = fs.existsSync(process.argv[1])
    ? fs.realpathSync(process.argv[1])
    : path.resolve(process.argv[1])
  return import.meta.url === pathToFileURL(entry).href
}

if (isDirectEntry()) {
  const t0 = Date.now()
  const requireAllUiRefresh = process.argv.includes('--require-ui-refresh')
  const violations = checkSystemCapabilityParity({
    requireAllWritesUiRefresh: requireAllUiRefresh,
  })
  const ms = Date.now() - t0
  if (violations.length > 0) {
    console.error(
      `[check-system-capability-parity] FAILED with ${violations.length} violation(s) (${ms}ms):`,
    )
    for (const v of violations) {
      console.error(`  [${v.code}] ${v.file}: ${v.detail}`)
    }
    process.exit(1)
  }
  console.log(`[check-system-capability-parity] OK (0 violations, ${ms}ms)`)
}
