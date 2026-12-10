import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  collapseDiffContext,
  diffStats,
  extractImageGenerationPath,
  findPdfPath,
  grepPatternRegex,
  humanizeStatusOutput,
  isGlobPathListOutput,
  parseCodexFileChanges,
  parseFilePathLines,
  parseOcBashOutputStreams,
  parseTerminalOutputSegments,
  parseUnifiedDiffLines,
  splitGrepLineMatches,
  stripAddDiffPrefix,
} from '../tool/parsers'

describe('client-core tool/parsers zero-DOM extraction (P2-2A)', () => {
  it('parses oc_bash stdout, stderr, exitCode, and timeout note', () => {
    const parsed = parseOcBashOutputStreams(
      'status=timed_out job_id=j1 exit=124 timed out after 15000ms\nhello out\n--- stderr ---\nerr line\n',
    )
    assert.deepEqual(parsed, {
      stdout: 'hello out',
      stderr: 'err line',
      exitCode: 124,
      note: '命令执行超时（超过 15 秒）',
    })

    const segs = parseTerminalOutputSegments('exit=0\nclean stdout\n--- stderr ---\nwarn')
    assert.deepEqual(segs, [
      { text: 'clean stdout', tone: 'stdout' },
      { text: '\nwarn', tone: 'stderr' },
    ])
  })

  it('parses Codex apply_patch fileChange inputs and strips pure-addition diff prefixes', () => {
    const changes = parseCodexFileChanges({
      file_path: '/repo/fallback.ts',
      kind: 'update',
      changes: [
        { path: '/repo/a.ts', kind: { type: 'ADD' }, diff: '+line1\n+line2\n' },
        { diff: '@@ -1,1 +1,1 @@\n-old\n+new' },
      ],
    })
    assert.deepEqual(changes, [
      { path: '/repo/a.ts', kind: 'add', diff: '+line1\n+line2\n' },
      { path: '/repo/fallback.ts', kind: 'update', diff: '@@ -1,1 +1,1 @@\n-old\n+new' },
    ])
    assert.equal(stripAddDiffPrefix('+line1\n+line2\n'), 'line1\nline2')
    assert.equal(parseCodexFileChanges({ old_string: 'a', new_string: 'b' }), null)
  })

  it('parses unified diff lines, computes stats, and collapses long unchanged context gaps', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -10,3 +10,4 @@',
      ' keep',
      '-before',
      '+after1',
      '+after2',
    ].join('\n')
    const parsed = parseUnifiedDiffLines(diff)
    assert.equal(parsed.added, 2)
    assert.equal(parsed.removed, 1)
    assert.equal(parsed.lines[0]?.kind, 'file-header')
    assert.equal(parsed.lines[3]?.kind, 'hunk-header')
    assert.equal(parsed.lines[4]?.oldNo, 10)
    assert.equal(parsed.lines[5]?.oldNo, 11)
    assert.equal(parsed.lines[6]?.newNo, 11)

    const rows = [
      { sign: ' ' as const },
      { sign: ' ' as const },
      { sign: ' ' as const },
      { sign: ' ' as const },
      { sign: '+' as const },
    ]
    assert.deepEqual(diffStats(rows), { added: 1, removed: 0 })
    const collapsed = collapseDiffContext(rows, 1)
    assert.equal(collapsed[0]?.kind, 'gap')
  })

  it('parses grep line matches (including zero-width regex safety) and glob file lists', () => {
    const re = grepPatternRegex('foo[')
    assert.ok(re)
    assert.deepEqual(splitGrepLineMatches('prefix foo[ suffix', re), [
      { text: 'prefix ', matched: false },
      { text: 'foo[', matched: true },
      { text: ' suffix', matched: false },
    ])

    const zeroWidth = grepPatternRegex('a*')
    assert.ok(zeroWidth)
    const zwSegs = splitGrepLineMatches('aba', zeroWidth)
    assert.ok(zwSegs.length > 0)

    assert.deepEqual(parseFilePathLines('src/a.ts\n src/b.ts \nsrc/a.ts\n'), [
      'src/a.ts',
      'src/b.ts',
    ])
    assert.equal(isGlobPathListOutput('src/a.ts\nREADME.md'), true)
    assert.equal(isGlobPathListOutput('No files found'), false)
    assert.deepEqual(humanizeStatusOutput('The file /tmp/x.ts has been created successfully.'), {
      text: '文件已创建',
      known: true,
    })
    assert.equal(
      extractImageGenerationPath(null, 'imageGeneration → /workspace/out/hero.png'),
      '/workspace/out/hero.png',
    )
    assert.equal(findPdfPath({ nested: { pdf_path: '/workspace/papers/p1.pdf' } }), '/workspace/papers/p1.pdf')
  })
})
