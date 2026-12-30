import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import {
  checkSystemCapabilityParity,
  extractReferencedOperationIds,
  parseOcSystemTopics,
  parsePreferenceLabelsKeys,
} from '../check-system-capability-parity.js'
import {
  MATRIX_BEGIN_MARKER,
  MATRIX_END_MARKER,
  applyGeneratedMatrixBlock,
  collectLiveSystemOperations,
  renderOperationsMatrixBlock,
} from '../sync-system-capabilities.js'

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name)
    const d = path.join(dest, entry.name)
    if (entry.isDirectory()) copyDirRecursive(s, d)
    else fs.copyFileSync(s, d)
  }
}

describe('check-system-capability-parity mechanical gate', () => {
  test('live workspace passes with 0 violations', () => {
    const violations = checkSystemCapabilityParity()
    assert.deepStrictEqual(
      violations,
      [],
      `expected 0 parity violations, got:\n${violations.map((v) => `  [${v.code}] ${v.file}: ${v.detail}`).join('\n')}`,
    )
  })

  test('detects drift in AUTO-GENERATED operations-matrix block', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cap-parity-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const matrixPath = path.join(tmp, 'operations-matrix.md')
    const validBlock = renderOperationsMatrixBlock(collectLiveSystemOperations())
    const drifted = applyGeneratedMatrixBlock(null, validBlock).replace(
      'account.profile.get',
      'account.profile.tampered',
    )
    fs.writeFileSync(matrixPath, drifted, 'utf8')

    const violations = checkSystemCapabilityParity({ operationsMatrixPath: matrixPath })
    assert.ok(
      violations.some((v) => v.code === 'OPERATIONS_MATRIX_DRIFT'),
      `expected OPERATIONS_MATRIX_DRIFT, got ${JSON.stringify(violations)}`,
    )
  })

  test('detects ghost operationId and preferences.update {"patch":...} drift in docs', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cap-docs-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const guideDir = path.join(tmp, 'platform-guide')
    fs.mkdirSync(guideDir, { recursive: true })
    fs.writeFileSync(
      path.join(guideDir, 'SKILL.md'),
      [
        '# Test Guide',
        'Run `oc-system read notification.read-all --args "{}"`',
        'Run `oc-system prepare preferences.update --args \'{"patch":{"theme":"dark"}}\' --request-id 1`',
      ].join('\n'),
      'utf8',
    )

    const violations = checkSystemCapabilityParity({ platformGuideDir: guideDir })
    assert.ok(
      violations.some((v) => v.code === 'GHOST_OPERATION_ID' && v.detail.includes('notification.read-all')),
      `expected GHOST_OPERATION_ID for notification.read-all, got ${JSON.stringify(violations)}`,
    )
    assert.ok(
      violations.some((v) => v.code === 'PREFERENCES_PATCH_WRAPPER_DRIFT'),
      `expected PREFERENCES_PATCH_WRAPPER_DRIFT, got ${JSON.stringify(violations)}`,
    )
  })

  test('detects oc-system.py TOPICS <-> references/*.md mismatch', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cap-topics-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const sysDir = path.join(tmp, 'system-assistant')
    const refsDir = path.join(sysDir, 'references')
    fs.mkdirSync(refsDir, { recursive: true })
    fs.writeFileSync(path.join(refsDir, 'orphan-topic.md'), '# Orphan\n', 'utf8')
    const pyPath = path.join(tmp, 'oc-system.py')
    fs.writeFileSync(pyPath, "TOPICS = ('index', 'missing-topic')\n", 'utf8')

    const violations = checkSystemCapabilityParity({
      systemAssistantDir: sysDir,
      ocSystemPyPath: pyPath,
    })
    assert.ok(
      violations.some((v) => v.code === 'TOPICS_MISSING_FILE' && v.detail.includes('missing-topic')),
      `expected TOPICS_MISSING_FILE, got ${JSON.stringify(violations)}`,
    )
    assert.ok(
      violations.some((v) => v.code === 'TOPICS_ORPHAN_FILE' && v.detail.includes('orphan-topic')),
      `expected TOPICS_ORPHAN_FILE, got ${JSON.stringify(violations)}`,
    )
  })

  test('detects PreferencesPatchSchema <-> LABELS drift', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-cap-labels-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const prefOpsPath = path.join(tmp, 'preferenceOperations.ts')
    fs.writeFileSync(
      prefOpsPath,
      `const LABELS: Readonly<Record<string, string>> = Object.freeze({\n  theme: '主题',\n})\n`,
      'utf8',
    )

    const violations = checkSystemCapabilityParity({ preferenceOperationsPath: prefOpsPath })
    assert.ok(
      violations.some((v) => v.code === 'PREFERENCES_LABELS_DRIFT'),
      `expected PREFERENCES_LABELS_DRIFT, got ${JSON.stringify(violations)}`,
    )
  })

  test('helper parsers extract topics, labels, and operationIds deterministically', () => {
    assert.deepStrictEqual(parseOcSystemTopics("TOPICS = ('index', 'models', 'admin-ops')"), [
      'index',
      'models',
      'admin-ops',
    ])
    assert.deepStrictEqual(
      parsePreferenceLabelsKeys("const LABELS = Object.freeze({\n  theme: 'a',\n  hotkeys: 'b',\n})"),
      ['hotkeys', 'theme'],
    )
    const ids = extractReferencedOperationIds(
      'Call `oc-system read preferences.read` and `admin.ops.overview`, ignore `README.md`.',
      new Set(['preferences', 'admin']),
    )
    assert.deepStrictEqual(ids, ['admin.ops.overview', 'preferences.read'])
    const block = `${MATRIX_BEGIN_MARKER}\nhello\n${MATRIX_END_MARKER}`
    assert.ok(applyGeneratedMatrixBlock(`head\n${block}\ntail`, `${MATRIX_BEGIN_MARKER}\nnext\n${MATRIX_END_MARKER}`).includes('next'))
  })
})
