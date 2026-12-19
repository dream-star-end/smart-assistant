import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { mockToolContext } from '../../../../../../tests/mocks/toolContext.js'
import {
  computeFileSnapshotHash,
  computeLineHash,
  computeSnapshotHash,
  formatAnchoredContent,
  getFileLockPath,
  matchesLineHash,
  planAnchoredEdits,
  shutdownFlockHelperForTesting,
  withFileWriteLock,
} from '../hashAnchor.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const hashAnchorModulePath = path.resolve(__dirname, '../hashAnchor.ts')

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function makeToolCtx(readFileState = new Map<string, any>()): any {
  const base = mockToolContext({ toolUseId: 'hash-anchor-test' }) as Record<
    string,
    unknown
  >
  return {
    ...base,
    readFileState,
    abortController: new AbortController(),
    updateFileHistoryState: () => {},
  }
}

describe('hashAnchor pure algorithm & protocol contract', () => {
  test('computeLineHash & computeSnapshotHash match shared UTF-8 SHA-256 contract', () => {
    const line = 'const x = 42 // 中文测试'
    expect(computeLineHash(line)).toBe(sha256Hex(line).slice(0, 4))
    expect(computeLineHash(`${line}\r`)).toBe(computeLineHash(line))

    // Case-insensitive 4-8 hex validation
    const fullHex = sha256Hex(line)
    expect(matchesLineHash(line, fullHex.slice(0, 4).toUpperCase())).toBe(true)
    expect(matchesLineHash(line, `  ${fullHex.slice(0, 8).toUpperCase()}  `)).toBe(
      true,
    )
    expect(matchesLineHash(line, fullHex.slice(0, 3))).toBe(false)
    expect(matchesLineHash(line, 'zzzz')).toBe(false)

    // Snapshot hash normalizes CRLF -> LF and takes first 8 lowercase hex
    const lf = 'alpha\nbeta\ngamma\n'
    const crlf = 'alpha\r\nbeta\r\ngamma\r\n'
    expect(computeSnapshotHash(lf)).toBe(sha256Hex(lf).slice(0, 8))
    expect(computeSnapshotHash(crlf)).toBe(computeSnapshotHash(lf))
  })

  test('single-line, multi-line, batch non-overlapping edits, delete, expand, and EOL preservation', () => {
    const lfFile = [
      'line-1',
      'line-2',
      'line-3',
      'line-4',
      'line-5',
      'line-6',
      '',
    ].join('\n')

    // Batch edits passed out of order: delete line 2, expand line 4->two lines, replace lines 5-6
    const plan = planAnchoredEdits(lfFile, [
      {
        start_line: 5,
        start_hash: computeLineHash('line-5'),
        end_line: 6,
        end_hash: computeLineHash('line-6'),
        new_string: 'line-5-6-merged',
      },
      {
        start_line: 2,
        start_hash: computeLineHash('line-2'),
        new_string: '',
      },
      {
        start_line: 4,
        start_hash: computeLineHash('line-4'),
        new_string: 'line-4a\nline-4b',
      },
    ])

    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.relocatedEdits).toEqual([])
    expect(plan.updatedContent).toBe(
      ['line-1', 'line-3', 'line-4a', 'line-4b', 'line-5-6-merged', ''].join(
        '\n',
      ),
    )

    // CRLF + no trailing newline preservation
    const crlfNoTrail = 'first\r\nsecond\r\nthird'
    const crlfPlan = planAnchoredEdits(crlfNoTrail, [
      {
        start_line: 2,
        start_hash: computeLineHash('second'),
        new_string: 'SECOND_A\nSECOND_B',
      },
    ])
    expect(crlfPlan.ok).toBe(true)
    if (!crlfPlan.ok) return
    expect(crlfPlan.updatedContent).toBe('first\r\nSECOND_A\r\nSECOND_B\r\nthird')

    // CRLF + trailing newline preservation
    const crlfTrail = 'first\r\nsecond\r\nthird\r\n'
    const crlfTrailPlan = planAnchoredEdits(crlfTrail, [
      {
        start_line: 3,
        start_hash: computeLineHash('third'),
        new_string: '',
      },
    ])
    expect(crlfTrailPlan.ok).toBe(true)
    if (!crlfTrailPlan.ok) return
    expect(crlfTrailPlan.updatedContent).toBe('first\r\nsecond\r\n')
  })

  test('rejects missing end_hash when end_line > start_line and rejects overlapping ranges', () => {
    const content = 'a\nb\nc\nd\n'
    const missingEndHash = planAnchoredEdits(content, [
      {
        start_line: 1,
        start_hash: computeLineHash('a'),
        end_line: 3,
        new_string: 'x',
      },
    ])
    expect(missingEndHash.ok).toBe(false)
    if (!missingEndHash.ok) {
      expect(missingEndHash.reason).toBe('invalid_input')
      expect(missingEndHash.errorMessage).toContain('end_hash is required')
    }

    const overlap = planAnchoredEdits(content, [
      {
        start_line: 1,
        start_hash: computeLineHash('a'),
        end_line: 3,
        end_hash: computeLineHash('c'),
        new_string: 'x',
      },
      {
        start_line: 3,
        start_hash: computeLineHash('c'),
        end_line: 4,
        end_hash: computeLineHash('d'),
        new_string: 'y',
      },
    ])
    expect(overlap.ok).toBe(false)
    if (!overlap.ok) {
      expect(overlap.reason).toBe('overlapping_edits')
      expect(overlap.errorMessage).toContain('Overlapping')
      expect(overlap.errorMessage).toContain(
        `[snapshot_hash: ${computeSnapshotHash(content)}]`,
      )
    }
  })

  test('auto-relocates uniquely when 20 lines are inserted at the top (positive drift) and on negative drift', () => {
    const originalLines = Array.from(
      { length: 15 },
      (_, i) => `export const item_${i + 1} = ${i + 1};`,
    )
    const targetSingle = originalLines[4]! // line 5
    const targetMultiStart = originalLines[10]! // line 11
    const targetMultiEnd = originalLines[12]! // line 13

    const insertedHeader = Array.from(
      { length: 20 },
      (_, i) => `// inserted header line ${i + 1}`,
    )
    const driftedContent = `${[...insertedHeader, ...originalLines].join('\n')}\n`

    const plan = planAnchoredEdits(driftedContent, [
      {
        start_line: 5,
        start_hash: computeLineHash(targetSingle),
        new_string: 'export const item_5 = 500;',
      },
      {
        start_line: 11,
        start_hash: computeLineHash(targetMultiStart),
        end_line: 13,
        end_hash: computeLineHash(targetMultiEnd),
        new_string: 'export const items_11_13 = [11, 12, 13];',
      },
    ])

    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.relocatedEdits).toEqual([
      {
        index: 0,
        originalStartLine: 5,
        originalEndLine: 5,
        resolvedStartLine: 25,
        resolvedEndLine: 25,
        lineDelta: 20,
      },
      {
        index: 1,
        originalStartLine: 11,
        originalEndLine: 13,
        resolvedStartLine: 31,
        resolvedEndLine: 33,
        lineDelta: 20,
      },
    ])
    expect(plan.updatedContent).toContain('// inserted header line 1\n')
    expect(plan.updatedContent).toContain('// inserted header line 20\n')
    expect(plan.updatedContent).toContain('export const item_5 = 500;\n')
    expect(plan.updatedContent).toContain(
      'export const items_11_13 = [11, 12, 13];\n',
    )

    // Negative drift: delete first 4 lines so original line 10 moves to line 6
    const shrunkContent = `${originalLines.slice(4).join('\n')}\n`
    const negPlan = planAnchoredEdits(shrunkContent, [
      {
        start_line: 10,
        start_hash: computeLineHash(originalLines[9]!),
        new_string: 'export const item_10 = 999;',
      },
    ])
    expect(negPlan.ok).toBe(true)
    if (!negPlan.ok) return
    expect(negPlan.relocatedEdits[0]?.lineDelta).toBe(-4)
    expect(negPlan.relocatedEdits[0]?.resolvedStartLine).toBe(6)
  })

  test('intercepts stale target line and ambiguous duplicate lines with latest snapshot_hash and ±5 LINE#HASH context', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `fn step_${i + 1}() {}`)
    // Stale case: line 10 was modified concurrently
    const staleHash = computeLineHash('fn step_10() {}')
    lines[9] = 'fn step_10_modified_by_other() {}'
    const modifiedContent = `${lines.join('\n')}\n`
    const latestSnap = computeSnapshotHash(modifiedContent)

    const stalePlan = planAnchoredEdits(modifiedContent, [
      {
        start_line: 10,
        start_hash: staleHash,
        new_string: 'fn step_10_mine() {}',
      },
    ])
    expect(stalePlan.ok).toBe(false)
    if (!stalePlan.ok) {
      expect(stalePlan.reason).toBe('stale_anchor')
      expect(stalePlan.errorMessage).toContain(`[snapshot_hash: ${latestSnap}]`)
      // ±5 context around line 10 -> lines 5..15
      expect(stalePlan.errorMessage).toContain(
        `5#${computeLineHash(lines[4]!)}\t${lines[4]}`,
      )
      expect(stalePlan.errorMessage).toContain(
        `10#${computeLineHash(lines[9]!)}\t${lines[9]}`,
      )
      expect(stalePlan.errorMessage).toContain(
        `15#${computeLineHash(lines[14]!)}\t${lines[14]}`,
      )
    }

    // Ambiguous case: line drifted and two identical candidate lines exist
    const dupLines = [
      'header_new',
      'header_new_2',
      'const dup = true;',
      'middle_a',
      'middle_b',
      'const dup = true;',
      'footer',
    ]
    const dupContent = `${dupLines.join('\n')}\n`
    const dupSnap = computeSnapshotHash(dupContent)
    const ambigPlan = planAnchoredEdits(dupContent, [
      {
        start_line: 1, // originally line 1 before header was inserted
        start_hash: computeLineHash('const dup = true;'),
        new_string: 'const dup = false;',
      },
    ])
    expect(ambigPlan.ok).toBe(false)
    if (!ambigPlan.ok) {
      expect(ambigPlan.reason).toBe('ambiguous_anchor')
      expect(ambigPlan.errorMessage).toContain('Ambiguous anchor')
      expect(ambigPlan.errorMessage).toContain(`[snapshot_hash: ${dupSnap}]`)
      expect(ambigPlan.errorMessage).toContain(
        `3#${computeLineHash('const dup = true;')}\tconst dup = true;`,
      )
      expect(ambigPlan.errorMessage).toContain(
        `6#${computeLineHash('const dup = true;')}\tconst dup = true;`,
      )
    }
  })

  test('formatAnchoredContent emits [snapshot_hash] header and LINE#HASH\\t<line>', () => {
    const content = 'alpha\nbeta\n'
    const formatted = formatAnchoredContent(content)
    const expected = [
      `[snapshot_hash: ${computeSnapshotHash(content)}]`,
      `1#${computeLineHash('alpha')}\talpha`,
      `2#${computeLineHash('beta')}\tbeta`,
    ].join('\n')
    expect(formatted).toBe(expected)
  })
})

describe('cross-process flock concurrency & lock hygiene', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-hash-flock-test-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  afterAll(() => {
    shutdownFlockHelperForTesting()
  })

  test('lock files live exclusively under os.tmpdir()/oc-hash-edit-locks and never in project dir', async () => {
    const targetFile = path.join(tmpDir, 'sample.ts')
    fs.writeFileSync(targetFile, 'const a = 1;\n', 'utf8')

    const lockPath = getFileLockPath(targetFile)
    expect(lockPath.startsWith(path.join(os.tmpdir(), 'oc-hash-edit-locks'))).toBe(
      true,
    )
    expect(lockPath.endsWith('.lock')).toBe(true)

    await withFileWriteLock(targetFile, () => {
      fs.writeFileSync(targetFile, 'const a = 2;\n', 'utf8')
    })

    const entries = fs.readdirSync(tmpDir)
    expect(entries).toEqual(['sample.ts'])
  })

  test('real multi-subprocess concurrent anchored edits under flock lose zero bytes and exit cleanly via unref()', async () => {
    const targetFile = path.join(tmpDir, 'shared.ts')
    const initialLines = [
      '// top-marker',
      'export const blockA = "origA";',
      'export const sep1 = 1;',
      'export const blockB = "origB";',
      'export const sep2 = 2;',
      'export const blockC = "origC";',
      'export const sep3 = 3;',
      'export const blockD = "origD";',
    ]
    fs.writeFileSync(targetFile, `${initialLines.join('\n')}\n`, 'utf8')

    // Worker script: acquires cross-process flock, holds it 40ms to amplify contention,
    // reads latest file, applies its anchored edit (with automatic drift relocation!),
    // writes back, and lets the process exit naturally (proving unref() works!).
    const workerScript = path.join(tmpDir, 'worker.ts')
    fs.writeFileSync(
      workerScript,
      `
import * as fs from 'node:fs'
import { planAnchoredEdits, withFileWriteLock } from ${JSON.stringify(hashAnchorModulePath)}

const [targetFile, editJson] = process.argv.slice(2)
const edit = JSON.parse(editJson)

await withFileWriteLock(targetFile, async () => {
  const current = fs.readFileSync(targetFile, 'utf8')
  await new Promise(r => setTimeout(r, 40))
  const plan = planAnchoredEdits(current, [edit])
  if (!plan.ok) {
    throw new Error(plan.errorMessage)
  }
  fs.writeFileSync(targetFile, plan.updatedContent, 'utf8')
})
`,
      'utf8',
    )

    // 4 concurrent child processes:
    // - Worker 0 expands line 1 by inserting 20 header lines (causing +20 drift for others!)
    // - Workers 1, 2, 3 edit blockB, blockC, blockD using pre-drift line numbers
    const edits = [
      {
        start_line: 1,
        start_hash: computeLineHash('// top-marker'),
        new_string: [
          ...Array.from({ length: 20 }, (_, i) => `// hdr-${i + 1}`),
          '// top-marker-updated',
        ].join('\n'),
      },
      {
        start_line: 4,
        start_hash: computeLineHash('export const blockB = "origB";'),
        new_string: 'export const blockB = "from-proc-1";',
      },
      {
        start_line: 6,
        start_hash: computeLineHash('export const blockC = "origC";'),
        new_string: 'export const blockC = "from-proc-2";',
      },
      {
        start_line: 8,
        start_hash: computeLineHash('export const blockD = "origD";'),
        new_string: 'export const blockD = "from-proc-3";',
      },
    ]

    const runChild = (edit: object) =>
      new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['run', workerScript, targetFile, JSON.stringify(edit)],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        )
        let stderr = ''
        child.stderr?.on('data', chunk => {
          stderr += String(chunk)
        })
        child.once('error', reject)
        child.once('exit', code => resolve({ code, stderr }))
      })

    const results = await Promise.all(edits.map(e => runChild(e)))
    for (const r of results) {
      expect(r.stderr).toBe('')
      expect(r.code).toBe(0)
    }

    const finalContent = fs.readFileSync(targetFile, 'utf8')
    expect(finalContent).toContain('// hdr-1\n')
    expect(finalContent).toContain('// hdr-20\n')
    expect(finalContent).toContain('// top-marker-updated\n')
    expect(finalContent).toContain('export const blockA = "origA";\n')
    expect(finalContent).toContain('export const blockB = "from-proc-1";\n')
    expect(finalContent).toContain('export const blockC = "from-proc-2";\n')
    expect(finalContent).toContain('export const blockD = "from-proc-3";\n')

    // Zero .lock files created in project dir
    const leftoverLocks = fs
      .readdirSync(tmpDir)
      .filter(f => f.endsWith('.lock') || f.endsWith('.lock.d'))
    expect(leftoverLocks).toEqual([])
  })

  test('fallback atomic directory lock serializes concurrent updates when forced', async () => {
    const targetFile = path.join(tmpDir, 'fallback.txt')
    fs.writeFileSync(targetFile, '0', 'utf8')

    await Promise.all(
      Array.from({ length: 6 }, () =>
        withFileWriteLock(
          targetFile,
          async () => {
            const val = Number(fs.readFileSync(targetFile, 'utf8'))
            await new Promise(r => setTimeout(r, 10))
            fs.writeFileSync(targetFile, String(val + 1), 'utf8')
          },
          { forceFallback: true },
        ),
      ),
    )

    expect(fs.readFileSync(targetFile, 'utf8')).toBe('6')
  })
})

describe('FileReadTool & FileEditTool end-to-end compatibility and hash-anchor integration', () => {
  let tmpDir: string
  let prevSimpleEnv: string | undefined
  let FileReadTool: (typeof import('../../FileReadTool/FileReadTool.js'))['FileReadTool']
  let FileEditTool: (typeof import('../FileEditTool.js'))['FileEditTool']
  let FILE_UNEXPECTEDLY_MODIFIED_ERROR: string

  beforeAll(async () => {
    prevSimpleEnv = process.env.CLAUDE_CODE_SIMPLE
    process.env.CLAUDE_CODE_SIMPLE = '1'
    const [readMod, editMod, constMod] = await Promise.all([
      import('../../FileReadTool/FileReadTool.js'),
      import('../FileEditTool.js'),
      import('../constants.js'),
    ])
    FileReadTool = readMod.FileReadTool
    FileEditTool = editMod.FileEditTool
    FILE_UNEXPECTEDLY_MODIFIED_ERROR = constMod.FILE_UNEXPECTEDLY_MODIFIED_ERROR
  }, 30_000)

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-tools-e2e-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  afterAll(() => {
    if (prevSimpleEnv === undefined) {
      Reflect.deleteProperty(process.env, 'CLAUDE_CODE_SIMPLE')
    } else {
      process.env.CLAUDE_CODE_SIMPLE = prevSimpleEnv
    }
    shutdownFlockHelperForTesting()
  })

  test('FileReadTool keeps default cat -n output unchanged and emits LINE#HASH on include_line_hashes: true', async () => {
    const filePath = path.join(tmpDir, 'demo.ts')
    const rawContent = 'const one = 1;\nconst two = 2;\nconst three = 3;\n'
    fs.writeFileSync(filePath, rawContent, 'utf8')
    const expectedSnap = await computeFileSnapshotHash(filePath)
    expect(expectedSnap).toBe(computeSnapshotHash(rawContent))

    const readFileState = new Map<string, any>()
    const ctx = makeToolCtx(readFileState)

    // 1. Default Read: standard cat -n output, no snapshot_hash header
    const defaultRes = await FileReadTool.call({ file_path: filePath }, ctx)
    expect(defaultRes.data.type).toBe('text')
    const defaultBlock = FileReadTool.mapToolResultToToolResultBlockParam(
      defaultRes.data,
      'tu-read-default',
    )
    const defaultText = String(defaultBlock.content)
    expect(defaultText).not.toContain('[snapshot_hash:')
    expect(defaultText).toContain('const one = 1;')
    expect(defaultText).toContain('const three = 3;')

    // 2. Read with include_line_hashes: true immediately after (must bypass dedup!)
    const anchoredRes = await FileReadTool.call(
      { file_path: filePath, include_line_hashes: true },
      ctx,
    )
    expect(anchoredRes.data.type).toBe('text')
    if (anchoredRes.data.type !== 'text') return
    expect(anchoredRes.data.file.snapshotHash).toBe(expectedSnap)
    const anchoredBlock = FileReadTool.mapToolResultToToolResultBlockParam(
      anchoredRes.data,
      'tu-read-anchored',
    )
    const anchoredText = String(anchoredBlock.content)
    expect(anchoredText).toBe(
      [
        `[snapshot_hash: ${expectedSnap}]`,
        `1#${computeLineHash('const one = 1;')}\tconst one = 1;`,
        `2#${computeLineHash('const two = 2;')}\tconst two = 2;`,
        `3#${computeLineHash('const three = 3;')}\tconst three = 3;`,
      ].join('\n'),
    )

    // 3. Sliced Read with offset & limit still reports whole-file snapshot_hash and 1-based line numbers
    const sliceRes = await FileReadTool.call(
      { file_path: filePath, offset: 2, limit: 1, include_line_hashes: true },
      ctx,
    )
    expect(sliceRes.data.type).toBe('text')
    const sliceBlock = FileReadTool.mapToolResultToToolResultBlockParam(
      sliceRes.data,
      'tu-read-slice',
    )
    expect(String(sliceBlock.content)).toBe(
      [
        `[snapshot_hash: ${expectedSnap}]`,
        `2#${computeLineHash('const two = 2;')}\tconst two = 2;`,
      ].join('\n'),
    )

    // 4. Parse anchors directly from Read output and feed into FileEditTool
    const lines = anchoredText.split('\n')
    const snapMatch = lines[0]?.match(/^\[snapshot_hash: ([0-9a-f]{8})\]$/)
    const line2Match = lines[2]?.match(/^(\d+)#([0-9a-f]{4})\t(.*)$/)
    expect(snapMatch).not.toBeNull()
    expect(line2Match).not.toBeNull()
    const parentMsg = { uuid: 'parent-roundtrip', message: { id: 'mrt' } } as any
    await FileEditTool.call(
      {
        file_path: filePath,
        expected_snapshot_hash: snapMatch![1],
        anchored_edits: [
          {
            start_line: Number(line2Match![1]),
            start_hash: line2Match![2]!,
            new_string: 'const two = 222;',
          },
        ],
      },
      ctx,
      undefined as any,
      parentMsg,
    )
    expect(fs.readFileSync(filePath, 'utf8')).toBe(
      'const one = 1;\nconst two = 222;\nconst three = 3;\n',
    )
  })

  test('FileEditTool preserves classic old_string/new_string + mtime + replace_all + expected_snapshot_hash + anchored_edits + CRLF', async () => {
    const filePath = path.join(tmpDir, 'service.ts')
    const initial = [
      'export const a = 1;',
      'export const b = 2;',
      'export const c = 3;',
      'export const dup = 0;',
      'export const dup = 0;',
      '',
    ].join('\n')
    fs.writeFileSync(filePath, initial, 'utf8')

    const readFileState = new Map<string, any>()
    const ctx = makeToolCtx(readFileState)
    const parentMsg = { uuid: 'parent-1', message: { id: 'm1' } } as any

    // 1. Classic path: Read then Edit(old_string, new_string)
    await FileReadTool.call({ file_path: filePath }, ctx)
    const vClassic = await FileEditTool.validateInput(
      {
        file_path: filePath,
        old_string: 'export const a = 1;',
        new_string: 'export const a = 10;',
      },
      ctx,
    )
    expect(vClassic.result).toBe(true)

    const classicRes = await FileEditTool.call(
      {
        file_path: filePath,
        old_string: 'export const a = 1;',
        new_string: 'export const a = 10;',
      },
      ctx,
      undefined as any,
      parentMsg,
    )
    expect(fs.readFileSync(filePath, 'utf8')).toContain('export const a = 10;')
    const classicBlock = FileEditTool.mapToolResultToToolResultBlockParam(
      classicRes.data,
      'tu-edit-1',
    )
    expect(classicBlock.content).toBe(
      `The file ${filePath} has been updated successfully.`,
    )

    // 2. Classic errorCode preservation (1: identical, 8: not found, 9: multi-match)
    const vSame = await FileEditTool.validateInput(
      { file_path: filePath, old_string: 'x', new_string: 'x' },
      ctx,
    )
    expect(vSame.result).toBe(false)
    if (!vSame.result) expect(vSame.errorCode).toBe(1)

    const vMissing = await FileEditTool.validateInput(
      { file_path: filePath, old_string: 'nonexistent', new_string: 'y' },
      ctx,
    )
    expect(vMissing.result).toBe(false)
    if (!vMissing.result) expect(vMissing.errorCode).toBe(8)

    const vMulti = await FileEditTool.validateInput(
      {
        file_path: filePath,
        old_string: 'export const dup = 0;',
        new_string: 'export const dup = 1;',
      },
      ctx,
    )
    expect(vMulti.result).toBe(false)
    if (!vMulti.result) expect(vMulti.errorCode).toBe(9)

    // Classic replace_all: true
    const replaceAllRes = await FileEditTool.call(
      {
        file_path: filePath,
        old_string: 'export const dup = 0;',
        new_string: 'export const dup = 1;',
        replace_all: true,
      },
      ctx,
      undefined as any,
      parentMsg,
    )
    expect(replaceAllRes.data.replaceAll).toBe(true)
    expect(
      fs
        .readFileSync(filePath, 'utf8')
        .split('export const dup = 1;').length - 1,
    ).toBe(2)

    // Classic mtime staleness check (when expected_snapshot_hash is NOT passed)
    const staleEntry = readFileState.get(filePath)
    readFileState.set(filePath, {
      ...staleEntry,
      timestamp: staleEntry.timestamp - 5000,
      content: 'stale content',
    })
    const vMtimeStale = await FileEditTool.validateInput(
      {
        file_path: filePath,
        old_string: 'export const b = 2;',
        new_string: 'export const b = 99;',
      },
      ctx,
    )
    expect(vMtimeStale.result).toBe(false)
    if (!vMtimeStale.result) expect(vMtimeStale.errorCode).toBe(7)
    await expect(
      FileEditTool.call(
        {
          file_path: filePath,
          old_string: 'export const b = 2;',
          new_string: 'export const b = 99;',
        },
        ctx,
        undefined as any,
        parentMsg,
      ),
    ).rejects.toThrow(FILE_UNEXPECTEDLY_MODIFIED_ERROR)

    // 3. Classic path with expected_snapshot_hash: mismatch rejected with latest snapshot + LINE#HASH
    const vBadSnap = await FileEditTool.validateInput(
      {
        file_path: filePath,
        old_string: 'export const b = 2;',
        new_string: 'export const b = 20;',
        expected_snapshot_hash: '00000000',
      },
      ctx,
    )
    expect(vBadSnap.result).toBe(false)
    const currentSnap = computeSnapshotHash(fs.readFileSync(filePath, 'utf8'))
    if (!vBadSnap.result) {
      expect(vBadSnap.errorCode).toBe(7)
      expect(vBadSnap.message).toContain(`[snapshot_hash: ${currentSnap}]`)
      expect(vBadSnap.message).toContain(
        `2#${computeLineHash('export const b = 2;')}\texport const b = 2;`,
      )
    }

    // Matching expected_snapshot_hash succeeds even in a brand-new context with empty readFileState!
    const freshCtx = makeToolCtx(new Map())
    const vGoodSnap = await FileEditTool.validateInput(
      {
        file_path: filePath,
        old_string: 'export const b = 2;',
        new_string: 'export const b = 20;',
        expected_snapshot_hash: currentSnap,
      },
      freshCtx,
    )
    expect(vGoodSnap.result).toBe(true)
    await FileEditTool.call(
      {
        file_path: filePath,
        old_string: 'export const b = 2;',
        new_string: 'export const b = 20;',
        expected_snapshot_hash: currentSnap,
      },
      freshCtx,
      undefined as any,
      parentMsg,
    )
    expect(fs.readFileSync(filePath, 'utf8')).toContain('export const b = 20;')

    // 4. anchored_edits path: works with empty readFileState + concurrent header insertion (auto-relocation!)
    const cHash = computeLineHash('export const c = 3;')
    const externalContent = `${Array.from({ length: 20 }, (_, i) => `// ext-${i + 1}`).join('\n')}\n${fs.readFileSync(filePath, 'utf8')}`
    fs.writeFileSync(filePath, externalContent, 'utf8')

    const anotherFreshCtx = makeToolCtx(new Map())
    const vAnchored = await FileEditTool.validateInput(
      {
        file_path: filePath,
        anchored_edits: [
          {
            start_line: 3, // drifted by +20 to line 23!
            start_hash: cHash,
            new_string: 'export const c = 300;',
          },
        ],
      },
      anotherFreshCtx,
    )
    expect(vAnchored.result).toBe(true)

    const anchoredEditRes = await FileEditTool.call(
      {
        file_path: filePath,
        anchored_edits: [
          {
            start_line: 3,
            start_hash: cHash,
            new_string: 'export const c = 300;',
          },
        ],
      },
      anotherFreshCtx,
      undefined as any,
      parentMsg,
    )
    expect(anchoredEditRes.data.relocatedEdits).toHaveLength(1)
    expect(anchoredEditRes.data.relocatedEdits?.[0]?.lineDelta).toBe(20)
    expect(anchoredEditRes.data.snapshotHash).toBe(
      computeSnapshotHash(fs.readFileSync(filePath, 'utf8')),
    )
    expect(fs.readFileSync(filePath, 'utf8')).toContain('export const c = 300;')
    // readFileState was updated for subsequent edits
    expect(anotherFreshCtx.readFileState.has(filePath)).toBe(true)

    const anchoredResultBlock = FileEditTool.mapToolResultToToolResultBlockParam(
      anchoredEditRes.data,
      'tu-edit-anchored',
    )
    expect(String(anchoredResultBlock.content)).toContain('Auto-relocated')
    expect(String(anchoredResultBlock.content)).toContain('[snapshot_hash:')

    // 5. Stale and ambiguous anchored edits via FileEditTool leave disk untouched & return latest snippet
    const beforeConflict = fs.readFileSync(filePath, 'utf8')
    const vStale = await FileEditTool.validateInput(
      {
        file_path: filePath,
        anchored_edits: [
          {
            start_line: 23,
            start_hash: cHash, // old hash before c = 300
            new_string: 'export const c = 999;',
          },
        ],
      },
      anotherFreshCtx,
    )
    expect(vStale.result).toBe(false)
    if (!vStale.result) {
      expect(vStale.errorCode).toBe(7)
      expect(vStale.message).toContain(
        `[snapshot_hash: ${computeSnapshotHash(beforeConflict)}]`,
      )
      expect(vStale.message).toContain(
        `23#${computeLineHash('export const c = 300;')}\texport const c = 300;`,
      )
    }

    const vAmbig = await FileEditTool.validateInput(
      {
        file_path: filePath,
        anchored_edits: [
          {
            start_line: 4, // drifted from duplicate lines 24 & 25
            start_hash: computeLineHash('export const dup = 1;'),
            new_string: 'export const dup = 2;',
          },
        ],
      },
      anotherFreshCtx,
    )
    expect(vAmbig.result).toBe(false)
    if (!vAmbig.result) {
      expect(vAmbig.errorCode).toBe(7)
      expect(vAmbig.message).toContain('Ambiguous anchor')
      expect(vAmbig.message).toContain(
        `[snapshot_hash: ${computeSnapshotHash(beforeConflict)}]`,
      )
    }
    expect(fs.readFileSync(filePath, 'utf8')).toBe(beforeConflict)

    // 6. End-to-end CRLF preservation on disk through FileEditTool
    const crlfPath = path.join(tmpDir, 'win.ts')
    fs.writeFileSync(crlfPath, 'lineA\r\nlineB\r\nlineC\r\n', 'utf8')
    await FileEditTool.call(
      {
        file_path: crlfPath,
        anchored_edits: [
          {
            start_line: 2,
            start_hash: computeLineHash('lineB'),
            new_string: 'lineB_1\nlineB_2',
          },
        ],
      },
      makeToolCtx(new Map()),
      undefined as any,
      parentMsg,
    )
    expect(fs.readFileSync(crlfPath, 'utf8')).toBe(
      'lineA\r\nlineB_1\r\nlineB_2\r\nlineC\r\n',
    )
  })
})
