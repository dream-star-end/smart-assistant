import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { readMediaEvidence, type MediaSearchHit } from '@openclaude/storage'
import { mediaPreview, previewPoint } from '../mediaPreview.js'

const run = promisify(execFile)
const env = { PATH: process.env.PATH, LANG: 'C.UTF-8' }

function available(name: string, args: string[]) {
  return spawnSync(name, args, { env, timeout: 10_000, stdio: 'ignore' }).status === 0
}

async function pathFor(t: TestContext, name: string) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-preview-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, name)
}

async function fixture(filePath: string, mimeType: string): Promise<MediaSearchHit> {
  const data = await readFile(filePath)
  return {
    id: 'sample', filePath, mimeType, sha256: createHash('sha256').update(data).digest('hex'),
    pageStart: null, pageEnd: null, sizeBytes: data.length, mtimeMs: 0, score: 1,
  }
}

test('source positions resolve inside the matched PDF range and video interval only', () => {
  const data = Buffer.alloc(0)
  const doc = { mimeType: 'application/pdf', data, pageStart: 7, pageEnd: 12 }
  assert.deepEqual(previewPoint(doc, '比较第11页', '第7页：数据'), { page: 11, local: 5 })
  assert.deepEqual(previewPoint(doc, '结果呢', '第2页：旧值；第9页：数据'), { page: 9, local: 3 })
  assert.equal(previewPoint(doc, 'page 13'), undefined)
  const clip = { mimeType: 'video/mp4', data, pageStart: null, pageEnd: null, startSec: 60, endSec: 72 }
  assert.deepEqual(previewPoint(clip, '看开头'), { at: 60, local: 0 })
  assert.deepEqual(previewPoint(clip, '1分2秒的片段'), { at: 62, local: 2 })
  assert.deepEqual(previewPoint(clip, '看 01:08'), { at: 68, local: 8 })
  assert.deepEqual(previewPoint(clip, '画面', '00:01:04：表格'), { at: 64, local: 4 })
  assert.equal(previewPoint(clip, '00:01:12'), undefined)
  assert.equal(previewPoint(clip, '00:00:45'), undefined)
  const end = previewPoint(clip, '片尾')
  assert.ok(end && end.local < 12 && end.local > 11)
})

test('verified second PDF slice renders the selected original page, rejects drift and cancellation', async t => {
  if (!available('pdftoppm', ['-v']) || !available('python3', ['-c', 'import pypdf'])) return t.skip('requires Poppler + pypdf')
  const path = await pathFor(t, 'deck.pdf')
  await run('python3', ['-c', [
    'import sys, pypdf', 'w=pypdf.PdfWriter()',
    'for i in range(8): w.add_blank_page(width=256 if i==7 else 128, height=128)',
    'w.write(sys.argv[1])',
  ].join('\n'), path], { env })
  const hit = { ...await fixture(path, 'application/pdf'), pageStart: 7, pageEnd: 8 }
  const signal = new AbortController().signal
  const verified = await readMediaEvidence(hit, signal)
  assert.ok(verified)
  const result = await mediaPreview(hit, '第8页', undefined, signal, verified)
  assert.ok(result)
  assert.match(result.caption, /第 8 页/)
  assert.equal(result!.mime, 'image/png')
  assert.equal(result!.data.readUInt32BE(16), 2 * result!.data.readUInt32BE(20))
  assert.equal(await mediaPreview({ ...hit, sha256: '0'.repeat(64) }, '', '', signal), undefined)
  assert.equal(await mediaPreview(hit, '', '', AbortSignal.abort()), undefined)
  const data = await readFile(path)
  const wrong = { data, mimeType: 'application/pdf', pageStart: 1, pageEnd: 6 }
  assert.equal(await mediaPreview(hit, '第8页', '', signal, wrong), undefined)
})

for (const app of [
  {
    bin: 'lowriter', lib: 'sw', py: 'docx', ext: 'docx', mime: 'wordprocessingml.document',
    create: 'doc=docx.Document(); doc.add_heading("Sample",1); doc.save(sys.argv[1])',
  },
  {
    bin: 'loimpress', lib: 'sd', py: 'pptx', ext: 'pptx', mime: 'presentationml.presentation',
    create: 'doc=pptx.Presentation(); s=doc.slides.add_slide(doc.slide_layouts[0]); s.shapes.title.text="Sample"; doc.save(sys.argv[1])',
  },
  {
    bin: 'localc', lib: 'sc', py: 'openpyxl', ext: 'xlsx', mime: 'spreadsheetml.sheet',
    create: 'doc=openpyxl.Workbook(); doc.active["A1"]="Sample"; doc.save(sys.argv[1])',
  },
]) {
  test(`verified Office conversion renders a ${app.ext} page`, async t => {
    const imports = `import sys,collections.abc,pypdf,${app.py}`
    const installed = existsSync(`/usr/lib/libreoffice/program/lib${app.lib}lo.so`) || available(app.bin, ['--version'])
    if (!installed || !available('libreoffice', ['--version']) || !available('pdftoppm', ['-v']) ||
        !available('python3', ['-c', imports])) return t.skip(`requires ${app.bin}, Poppler, pypdf and python-${app.py}`)
    const path = await pathFor(t, `page.${app.ext}`)
    await run('python3', ['-c', `${imports}; ${app.create}`, path], { env })
    const hit = await fixture(path, `application/vnd.openxmlformats-officedocument.${app.mime}`)
    const result = await mediaPreview({ ...hit, pageStart: 1, pageEnd: 1 }, '报告', undefined, new AbortController().signal)
    assert.ok(result)
    assert.match(result.caption, /文档转 PDF 后第 1 页/)
    assert.ok(result.data.length > 1000)
  })
}

test('source timestamps are rebased before extracting one frame from the last two-second clip', async t => {
  const codecs = spawnSync('ffmpeg', ['-v', 'error', '-encoders'], { env, timeout: 10_000, encoding: 'utf8' })
  if (!codecs.stdout?.includes('libx264') || !codecs.stdout.includes(' png ')) return t.skip('requires ffmpeg with libx264 and PNG')
  const path = await pathFor(t, 'final.mp4')
  await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=80x60:rate=3:duration=62',
    '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', path,
  ], { env })
  const hit = { ...await fixture(path, 'video/mp4'), startSec: 60, endSec: 62 }
  const result = await mediaPreview(hit, '01:01', undefined, new AbortController().signal)
  assert.ok(result)
  assert.match(result.caption, /61 秒处的单帧/)
  assert.equal(result!.data.readUInt32BE(16), 80)
  assert.equal(result!.data.readUInt32BE(20), 60)
})
