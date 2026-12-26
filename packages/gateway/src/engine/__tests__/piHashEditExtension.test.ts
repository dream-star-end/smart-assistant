/**
 * OCV5-1402 — Pi hash-anchored read/edit core, projection, real Pi/jiti loader,
 * drift relocation, stale/ambiguous rejection, and multi-process flock tests.
 *
 * Run: ./node_modules/.bin/tsx --test packages/gateway/src/engine/__tests__/piHashEditExtension.test.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  HASH_EDIT_LOCK_DIR_NAME,
  applyAnchoredEdits,
  computeLineHash,
  computeSnapshotHash,
  formatAnchoredContent,
  hashEditFile,
  readAnchoredFile,
  renderPiHashEditExtensionSource,
  resolveLockFilePath,
} from '../piHashEditExtension.js'
import { projectPiPlatform } from '../../session/piPlatform.js'

const PI_SYSTEM_LOADER_PATH =
  '/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js'

interface LoadedTool {
  name: string
  label: string
  description: string
  promptSnippet?: string
  parameters: Record<string, unknown>
  prepareArguments?: (raw: unknown) => unknown
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: { cwd: string },
  ) => Promise<{
    content: Array<{ type: string; text: string }>
    details?: Record<string, unknown>
    isError?: boolean
  }>
}

async function loadProjectedTools(
  launchAgentDir: string,
  cwd: string,
): Promise<{ loaderKind: 'pi-real' | 'jiti-fallback'; tools: Map<string, LoadedTool> }> {
  if (existsSync(PI_SYSTEM_LOADER_PATH)) {
    const loaderMod = (await import(pathToFileURL(PI_SYSTEM_LOADER_PATH).href)) as {
      discoverAndLoadExtensions: (
        configuredPaths: string[],
        cwd: string,
        agentDir: string,
      ) => Promise<{
        extensions: Array<{
          path: string
          tools: Map<string, { definition: LoadedTool }>
        }>
        errors: Array<{ path: string; error: string }>
      }>
    }
    const loaded = await loaderMod.discoverAndLoadExtensions([], cwd, launchAgentDir)
    assert.deepEqual(
      loaded.errors,
      [],
      `Pi discoverAndLoadExtensions failed: ${JSON.stringify(loaded.errors)}`,
    )
    const tools = new Map<string, LoadedTool>()
    for (const ext of loaded.extensions) {
      for (const [name, reg] of ext.tools) {
        tools.set(name, reg.definition)
      }
    }
    return { loaderKind: 'pi-real', tools }
  }

  const require = createRequire(import.meta.url)
  const jitiMod = require('jiti') as {
    createJiti: (
      id: string,
      opts: { moduleCache?: boolean; alias?: Record<string, string> },
    ) => { import: (specifier: string, opts?: { default?: boolean }) => Promise<unknown> }
  }
  const typeboxPath = require.resolve('@sinclair/typebox')
  const jiti = jitiMod.createJiti(import.meta.url, {
    moduleCache: false,
    alias: { typebox: typeboxPath },
  })
  const extFile = path.join(launchAgentDir, 'extensions', 'hash-edit.ts')
  const factory = (await jiti.import(extFile, { default: true })) as (api: {
    registerTool: (def: LoadedTool) => void
  }) => void | Promise<void>
  assert.equal(typeof factory, 'function', 'hash-edit.ts must default-export a Pi extension factory')
  const tools = new Map<string, LoadedTool>()
  await factory({
    registerTool(def: LoadedTool) {
      tools.set(def.name, def)
    },
  })
  return { loaderKind: 'jiti-fallback', tools }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeSampleLines(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `const line_${i + 1} = ${i + 1} // unique-${i + 1}`)
}

describe('OCV5-1402 Pi hash-anchored core algorithms', () => {
  it('matches exact CCB/Pi SHA-256 contract for line and snapshot hashes', () => {
    const sample = 'const x = 1 // 中文'
    const expectedLine = createHash('sha256').update(sample, 'utf8').digest('hex').slice(0, 4)
    assert.equal(computeLineHash(sample), expectedLine)
    assert.equal(computeLineHash(`${sample}\r`), expectedLine)
    assert.equal(computeLineHash(''), 'e3b0')

    const lf = 'alpha\nbeta\ngamma\n'
    const crlf = 'alpha\r\nbeta\r\ngamma\r\n'
    const expectedSnap = createHash('sha256').update(lf, 'utf8').digest('hex').slice(0, 8)
    assert.equal(computeSnapshotHash(lf), expectedSnap)
    assert.equal(computeSnapshotHash(crlf), expectedSnap)

    const formatted = formatAnchoredContent(lf)
    assert.equal(formatted.snapshotHash, expectedSnap)
    assert.equal(formatted.totalLines, 3)
    const outLines = formatted.text.split('\n')
    assert.equal(outLines[0], `[snapshot_hash: ${expectedSnap}]`)
    assert.equal(outLines[1], `1#${computeLineHash('alpha')}\talpha`)
    assert.equal(outLines[2], `2#${computeLineHash('beta')}\tbeta`)
    assert.equal(outLines[3], `3#${computeLineHash('gamma')}\tgamma`)
  })

  it('applies single/multi-range edits, preserves CRLF & trailing newline, and rejects invalid/overlap/snapshot mismatch', () => {
    const lines = makeSampleLines(10)
    const crlfDoc = `${lines.join('\r\n')}\r\n`
    const snap = computeSnapshotHash(crlfDoc)

    // Case-insensitive 4-8 hex hashes + out-of-order batch edits
    const h2Full = createHash('sha256').update(lines[1]!, 'utf8').digest('hex').slice(0, 6).toUpperCase()
    const h7 = computeLineHash(lines[6]!).toUpperCase()
    const h8 = computeLineHash(lines[7]!)

    const res = applyAnchoredEdits(
      crlfDoc,
      [
        {
          start_line: 7,
          start_hash: h7,
          end_line: 8,
          end_hash: h8,
          new_string: 'const merged_7_8 = 78\n',
        },
        {
          start_line: 2,
          start_hash: `  ${h2Full} `,
          new_string: 'const line_2a = 201\nconst line_2b = 202',
        },
      ],
      { expectedSnapshotHash: snap.toUpperCase() },
    )
    assert.equal(res.ok, true)
    assert.equal(res.relocatedCount, 0)
    assert.equal(res.nextContent.includes('\r\n'), true)
    assert.equal(res.nextContent.endsWith('\r\n'), true)
    assert.equal(res.nextContent.replace(/\r\n/g, '').includes('\n'), false, 'must keep pure CRLF')
    assert.equal(res.nextContent.includes('const line_2a = 201\r\nconst line_2b = 202\r\n'), true)
    assert.equal(res.nextContent.includes('const merged_7_8 = 78\r\n'), true)

    // Missing end_hash for multi-line range
    const missingEndHash = applyAnchoredEdits(crlfDoc, [
      { start_line: 2, start_hash: computeLineHash(lines[1]!), end_line: 4, new_string: 'x' },
    ])
    assert.equal(missingEndHash.ok, false)
    assert.equal(missingEndHash.reason, 'invalid')

    // Overlapping batch ranges
    const overlap = applyAnchoredEdits(crlfDoc, [
      {
        start_line: 2,
        start_hash: computeLineHash(lines[1]!),
        end_line: 4,
        end_hash: computeLineHash(lines[3]!),
        new_string: 'a',
      },
      {
        start_line: 4,
        start_hash: computeLineHash(lines[3]!),
        end_line: 5,
        end_hash: computeLineHash(lines[4]!),
        new_string: 'b',
      },
    ])
    assert.equal(overlap.ok, false)
    assert.equal(overlap.reason, 'overlap')
    assert.equal(overlap.snapshotHash, snap)

    // Snapshot mismatch returns latest snapshot + anchored context
    const mismatch = applyAnchoredEdits(
      crlfDoc,
      [{ start_line: 2, start_hash: computeLineHash(lines[1]!), new_string: 'nope' }],
      { expectedSnapshotHash: 'deadbeef' },
    )
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.reason, 'snapshot_mismatch')
    assert.equal(mismatch.snapshotHash, snap)
    assert.match(mismatch.contextSnippet, new RegExp(`2#${computeLineHash(lines[1]!)}\\t`))
  })

  it('places lock files strictly under os.tmpdir()/oc-hash-edit-locks and supports atomic dir fallback', async () => {
    const dir = makeTempDir('oc-pi-hash-lock-')
    try {
      const target = path.join(dir, 'sample.txt')
      writeFileSync(target, 'one\ntwo\nthree\n', 'utf8')
      const lockPath = resolveLockFilePath(target)
      assert.equal(path.dirname(lockPath), path.join(os.tmpdir(), HASH_EDIT_LOCK_DIR_NAME))
      assert.equal(lockPath.endsWith('.lock'), true)

      const r1 = await hashEditFile(
        target,
        [{ start_line: 2, start_hash: computeLineHash('two'), new_string: 'TWO' }],
        { disablePythonFlock: true },
      )
      assert.equal(r1.ok, true)
      assert.equal(readFileSync(target, 'utf8'), 'one\nTWO\nthree\n')
      assert.deepEqual(readdirSync(dir), ['sample.txt'], 'must never create .lock files in project dir')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('OCV5-1402 Pi platform projection & real loader execution', () => {
  it('projects extensions/hash-edit.ts in normal mode and omits it for assistantOrchestrator', () => {
    const sandbox = makeTempDir('oc-pi-proj-hash-')
    try {
      const normalProj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:hash-edit-normal',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: 'test-token',
        delegationDepth: 0,
        openClaudeHome: sandbox,
      })
      const normalExtPath = path.join(normalProj.launchAgentDir, 'extensions', 'hash-edit.ts')
      assert.equal(existsSync(normalExtPath), true, 'normal Pi session must project extensions/hash-edit.ts')
      const emitted = readFileSync(normalExtPath, 'utf8')
      assert.equal(emitted, renderPiHashEditExtensionSource())
      assert.doesNotMatch(emitted, /@openclaude\//, 'emitted extension must have zero repo package imports')
      assert.doesNotMatch(emitted, /from\s+['"]\.\./, 'emitted extension must have zero relative parent imports')
      assert.match(readFileSync(normalProj.systemPromptPath, 'utf8'), /read_anchored/)
      assert.match(readFileSync(normalProj.systemPromptPath, 'utf8'), /hash_edit/)

      const orchProj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:hash-edit-orch',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: 'test-token',
        delegationDepth: 0,
        openClaudeHome: sandbox,
        assistantOrchestrator: true,
      })
      const orchExtDir = path.join(orchProj.launchAgentDir, 'extensions')
      assert.equal(
        existsSync(path.join(orchExtDir, 'hash-edit.ts')),
        false,
        'assistantOrchestrator must NOT project extensions/hash-edit.ts',
      )
      assert.equal(existsSync(orchExtDir), false)

      normalProj.cleanup()
      orchProj.cleanup()
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('loads projected hash-edit.ts via real Pi/jiti loader and passes read/edit, +20 drift relocation, stale & ambiguous rejection', async () => {
    const sandbox = makeTempDir('oc-pi-loader-e2e-')
    const workdir = path.join(sandbox, 'repo')
    mkdirSync(workdir, { recursive: true })
    try {
      const proj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:hash-edit-loader',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: 'test-token',
        delegationDepth: 0,
        openClaudeHome: sandbox,
      })
      const { tools } = await loadProjectedTools(proj.launchAgentDir, workdir)
      const readAnchored = tools.get('read_anchored')
      const hashEdit = tools.get('hash_edit')
      assert.ok(readAnchored, 'read_anchored tool must be registered')
      assert.ok(hashEdit, 'hash_edit tool must be registered')
      assert.equal(readAnchored.parameters.type, 'object')
      assert.equal(hashEdit.parameters.type, 'object')

      // (a) read_anchored + single-range & multi-range hash_edit
      const filePath = path.join(workdir, 'app.ts')
      const baseLines = makeSampleLines(12)
      writeFileSync(filePath, `${baseLines.join('\n')}\n`, 'utf8')

      const readRes = await readAnchored.execute('call-1', { path: 'app.ts' }, undefined, undefined, {
        cwd: workdir,
      })
      assert.equal(readRes.isError, undefined)
      const readText = readRes.content[0]?.text ?? ''
      const expectedSnap = computeSnapshotHash(`${baseLines.join('\n')}\n`)
      assert.equal(readText.startsWith(`[snapshot_hash: ${expectedSnap}]\n`), true)
      assert.equal(readText.includes(`1#${computeLineHash(baseLines[0]!)}\t${baseLines[0]!}`), true)
      assert.equal(readText.includes(`12#${computeLineHash(baseLines[11]!)}\t${baseLines[11]!}`), true)

      const editRes = await hashEdit.execute(
        'call-2',
        {
          path: 'app.ts',
          expected_snapshot_hash: expectedSnap,
          anchored_edits: [
            {
              start_line: 3,
              start_hash: computeLineHash(baseLines[2]!),
              new_string: 'const line_3 = 300 // edited-single',
            },
            {
              start_line: 9,
              start_hash: computeLineHash(baseLines[8]!),
              end_line: 10,
              end_hash: computeLineHash(baseLines[9]!),
              new_string: 'const line_9_10 = 910 // edited-multi',
            },
          ],
        },
        undefined,
        undefined,
        { cwd: workdir },
      )
      assert.equal(editRes.isError, undefined)
      const afterMulti = readFileSync(filePath, 'utf8')
      assert.equal(afterMulti.includes('const line_3 = 300 // edited-single\n'), true)
      assert.equal(afterMulti.includes('const line_9_10 = 910 // edited-multi\n'), true)
      assert.equal(afterMulti.includes('const line_10 = 10'), false)

      // (b) Insert 20 lines at the head -> drift auto-relocation
      const beforeDriftLines = readFileSync(filePath, 'utf8').trimEnd().split('\n')
      const targetOldLineNum = 6
      const targetOldText = beforeDriftLines[targetOldLineNum - 1]!
      const targetOldHash = computeLineHash(targetOldText)
      const prepended = Array.from({ length: 20 }, (_, i) => `// header drift line ${i + 1}`)
      writeFileSync(filePath, `${[...prepended, ...beforeDriftLines].join('\n')}\n`, 'utf8')

      const driftRes = await hashEdit.execute(
        'call-3',
        {
          path: 'app.ts',
          anchored_edits: [
            {
              start_line: targetOldLineNum,
              start_hash: targetOldHash,
              new_string: 'const line_6 = 600 // relocated-after-20-drift',
            },
          ],
        },
        undefined,
        undefined,
        { cwd: workdir },
      )
      assert.equal(driftRes.isError, undefined)
      assert.equal(driftRes.details?.relocated_count, 1)
      assert.match(driftRes.content[0]?.text ?? '', /Auto-relocated 1 edit\(s\).*offset \+20/)
      const afterDriftLines = readFileSync(filePath, 'utf8').trimEnd().split('\n')
      assert.equal(afterDriftLines[targetOldLineNum + 20 - 1], 'const line_6 = 600 // relocated-after-20-drift')

      // (c1) Stale conflict: target line modified on disk -> rejected with latest snapshot + LINE#HASH snippet
      const staleSnapBefore = readFileSync(filePath, 'utf8')
      const staleTargetLine = 25
      const staleRes = await hashEdit.execute(
        'call-4',
        {
          path: 'app.ts',
          anchored_edits: [
            {
              start_line: staleTargetLine,
              start_hash: '0000',
              new_string: 'should not be written',
            },
          ],
        },
        undefined,
        undefined,
        { cwd: workdir },
      )
      assert.equal(staleRes.isError, true)
      assert.equal(readFileSync(filePath, 'utf8'), staleSnapBefore, 'stale conflict must not mutate file')
      const staleErrText = staleRes.content[0]?.text ?? ''
      const latestSnap = computeSnapshotHash(staleSnapBefore)
      assert.match(staleErrText, /stale anchor/)
      assert.equal(staleErrText.includes(`[snapshot_hash: ${latestSnap}]`), true)
      const actualLine25 = staleSnapBefore.trimEnd().split('\n')[staleTargetLine - 1]!
      assert.equal(
        staleErrText.includes(`${staleTargetLine}#${computeLineHash(actualLine25)}\t${actualLine25}`),
        true,
        'stale error must include latest LINE#HASH context snippet',
      )

      // (c2) Ambiguous conflict: repeated identical lines after drift -> rejected with candidate lines + context
      const dupFile = path.join(workdir, 'dup.ts')
      const dupLines = [
        'const header = 0',
        'const repeated = true',
        'const middle = 1',
        'const repeated = true',
        'const footer = 2',
      ]
      const dupHash = computeLineHash('const repeated = true')
      // Insert 3 lines at top so old line 2 drifts and matches BOTH lines 5 and 7
      const driftedDupContent = `${['// pad 1', '// pad 2', '// pad 3', ...dupLines].join('\n')}\n`
      writeFileSync(dupFile, driftedDupContent, 'utf8')

      const ambigRes = await hashEdit.execute(
        'call-5',
        {
          path: 'dup.ts',
          anchored_edits: [
            {
              start_line: 2,
              start_hash: dupHash,
              new_string: 'const repeated = false',
            },
          ],
        },
        undefined,
        undefined,
        { cwd: workdir },
      )
      assert.equal(ambigRes.isError, true)
      assert.equal(readFileSync(dupFile, 'utf8'), driftedDupContent, 'ambiguous conflict must not mutate file')
      const ambigText = ambigRes.content[0]?.text ?? ''
      assert.match(ambigText, /ambiguous anchor/)
      assert.match(ambigText, /\[5, 7\]/)
      assert.equal(ambigText.includes(`[snapshot_hash: ${computeSnapshotHash(driftedDupContent)}]`), true)
      assert.equal(ambigText.includes(`5#${dupHash}\tconst repeated = true`), true)
      assert.equal(ambigText.includes(`7#${dupHash}\tconst repeated = true`), true)

      // Zero .lock files inside workdir
      assert.equal(
        readdirSync(workdir).some((name) => name.endsWith('.lock')),
        false,
        'project workdir must remain completely free of .lock files',
      )

      proj.cleanup()
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('serializes concurrent multi-process writes via flock with zero lost bytes and cross-process drift relocation', async () => {
    const sandbox = makeTempDir('oc-pi-flock-mp-')
    const workdir = path.join(sandbox, 'repo')
    mkdirSync(workdir, { recursive: true })
    try {
      const proj = projectPiPlatform({
        sessionKey: 'agent:main:webchat:dm:hash-edit-flock',
        agentId: 'main',
        gatewayPort: 18789,
        gatewayToken: 'test-token',
        delegationDepth: 0,
        openClaudeHome: sandbox,
      })

      const targetFile = path.join(workdir, 'concurrent.ts')
      const initialLines = makeSampleLines(40)
      writeFileSync(targetFile, `${initialLines.join('\n')}\n`, 'utf8')

      // Snapshot initial anchors before launching 4 simultaneous child processes
      const snapshot = readAnchoredFile(targetFile)
      assert.equal(snapshot.totalLines, 40)

      const workerScript = path.join(sandbox, 'worker.mjs')
      const useRealPiLoader = existsSync(PI_SYSTEM_LOADER_PATH)
      const require = createRequire(import.meta.url)
      const jitiEntry = useRealPiLoader ? '' : require.resolve('jiti')
      const typeboxEntry = useRealPiLoader ? '' : require.resolve('@sinclair/typebox')

      writeFileSync(
        workerScript,
        `import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const payload = JSON.parse(process.argv[2])
let hashEdit
if (payload.useRealPiLoader) {
  const loader = await import(pathToFileURL(payload.piLoaderPath).href)
  const loaded = await loader.discoverAndLoadExtensions([], payload.cwd, payload.launchAgentDir)
  for (const ext of loaded.extensions) {
    const tool = ext.tools.get('hash_edit')
    if (tool) hashEdit = tool.definition
  }
} else {
  const req = createRequire(import.meta.url)
  const { createJiti } = req(payload.jitiEntry)
  const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { typebox: payload.typeboxEntry } })
  const factory = await jiti.import(payload.extFile, { default: true })
  await factory({ registerTool(def) { if (def.name === 'hash_edit') hashEdit = def } })
}
const res = await hashEdit.execute('mp-' + payload.workerId, {
  path: payload.targetFile,
  anchored_edits: payload.edits,
}, undefined, undefined, { cwd: payload.cwd })
if (res.isError) {
  console.error(res.content?.[0]?.text || 'unknown error')
  process.exit(2)
}
`,
        'utf8',
      )

      // Worker 1 expands line 2 into 6 lines (causing +5 line drift for all workers below!).
      // Workers 2, 3, 4 concurrently edit disjoint lines 12, 24, 36 using initial line numbers.
      const jobs = [
        {
          workerId: 1,
          edits: [
            {
              start_line: 2,
              start_hash: computeLineHash(initialLines[1]!),
              new_string: [
                'const worker_1_a = "w1a"',
                'const worker_1_b = "w1b"',
                'const worker_1_c = "w1c"',
                'const worker_1_d = "w1d"',
                'const worker_1_e = "w1e"',
                'const worker_1_f = "w1f"',
              ].join('\n'),
            },
          ],
        },
        {
          workerId: 2,
          edits: [
            {
              start_line: 12,
              start_hash: computeLineHash(initialLines[11]!),
              new_string: 'const worker_2_done = "w2-ok"',
            },
          ],
        },
        {
          workerId: 3,
          edits: [
            {
              start_line: 24,
              start_hash: computeLineHash(initialLines[23]!),
              new_string: 'const worker_3_done = "w3-ok"',
            },
          ],
        },
        {
          workerId: 4,
          edits: [
            {
              start_line: 36,
              start_hash: computeLineHash(initialLines[35]!),
              new_string: 'const worker_4_done = "w4-ok"',
            },
          ],
        },
      ]

      const extFile = path.join(proj.launchAgentDir, 'extensions', 'hash-edit.ts')
      const exits = await Promise.all(
        jobs.map(
          (job) =>
            new Promise<{ workerId: number; code: number | null; stderr: string }>((resolve) => {
              const arg = JSON.stringify({
                useRealPiLoader,
                piLoaderPath: PI_SYSTEM_LOADER_PATH,
                jitiEntry,
                typeboxEntry,
                extFile,
                launchAgentDir: proj.launchAgentDir,
                cwd: workdir,
                targetFile,
                workerId: job.workerId,
                edits: job.edits,
              })
              const child = spawn(process.execPath, [workerScript, arg], {
                stdio: ['ignore', 'pipe', 'pipe'],
              })
              let stderr = ''
              child.stderr.on('data', (c: Buffer) => {
                stderr += c.toString('utf8')
              })
              child.on('close', (code) => resolve({ workerId: job.workerId, code, stderr }))
            }),
        ),
      )

      for (const exit of exits) {
        assert.equal(exit.code, 0, `worker ${exit.workerId} failed: ${exit.stderr}`)
      }

      const finalContent = readFileSync(targetFile, 'utf8')
      const finalLines = finalContent.trimEnd().split('\n')
      assert.equal(finalLines.length, 45, '40 lines + 5 expanded lines from worker 1 = 45 lines')
      assert.equal(finalContent.includes('const worker_1_a = "w1a"\n'), true)
      assert.equal(finalContent.includes('const worker_1_f = "w1f"\n'), true)
      assert.equal(finalContent.includes('const worker_2_done = "w2-ok"\n'), true)
      assert.equal(finalContent.includes('const worker_3_done = "w3-ok"\n'), true)
      assert.equal(finalContent.includes('const worker_4_done = "w4-ok"\n'), true)
      assert.equal(finalContent.includes('const line_1 = 1 // unique-1\n'), true)
      assert.equal(finalContent.includes('const line_40 = 40 // unique-40\n'), true)
      assert.deepEqual(readdirSync(workdir), ['concurrent.ts'], 'no .lock files inside project dir')

      proj.cleanup()
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
