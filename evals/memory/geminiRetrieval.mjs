// Offline by default. Do not pass arbitrary files, urls, credentials or user data.
// Only after approval for these 18 fixed inputs: node --import tsx
// evals/memory/geminiRetrieval.mjs --approved-gemini (managed selfhost only).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'

const model = 'gemini-embedding-2'
const dimensions = 1536
const reviewed = '97c8bf3c3850256e47e7a33e15a5336bdc2dbc5a32bcb4e0cf91ba8a91deda57'

function int32(n) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return b
}

// Indexed 128x128 PNG: no captions, filenames, external decoder or metadata.
function png(rgb, inside) {
  function chunk(name, bytes) {
    const payload = Buffer.concat([Buffer.from(name), bytes])
    return Buffer.concat([int32(bytes.length), payload, int32(crc32(payload))])
  }
  const pixels = Buffer.alloc(128 * 129)
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      if (inside(x - 64, y - 64)) pixels[y * 129 + 1 + x] = 1
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([int32(128), int32(128), Buffer.from([8, 3, 0, 0, 0])])),
    chunk('PLTE', Buffer.from([255, 255, 255, ...rgb])),
    chunk('IDAT', deflateSync(pixels, { level: 0 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// All fixtures are printable ASCII; string offsets equal PDF byte offsets.
function pdf(text) {
  const stream = `BT /F1 16 Tf 48 600 Td (${text}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ]
  let file = '%PDF-1.4\n'
  let xref = 'xref\n0 6\n0000000000 65535 f \n'
  for (const [i, content] of objects.entries()) {
    xref += `${String(file.length).padStart(10, '0')} 00000 n \n`
    file += `${i + 1} 0 obj\n${content}\nendobj\n`
  }
  return Buffer.from(`${file}${xref}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${file.length}\n%%EOF\n`)
}

export function fixture() {
  const documents = [
    '每周给团队的进展邮件先列三项风险，再说处理进度。',
    '自制面包要在室温下彻底冷却再切片保存。',
    '家中的龟背竹放在北窗边，避免正午直射日光。',
  ]
  const images = [
    png([200, 30, 20], (x, y) => x * x + y * y < 48 ** 2),
    png([20, 60, 220], (x, y) => Math.abs(x) < 47 && Math.abs(y) < 47),
    png([20, 150, 40], (x, y) => Math.abs(x) * 2 < y + 53 && y < 46),
  ]
  const pages = [
    'Airport shuttle departs from terminal three.',
    'Science museum admission is free on Sunday.',
    'Bicycle rentals require a helmet.',
  ].map(pdf)
  function media(mimeType, bytes) {
    return { parts: [{ inlineData: { mimeType, data: bytes.toString('base64') } }] }
  }
  const files = [...images.map(b => media('image/png', b)), ...pages.map(b => media('application/pdf', b))]
  // Query order is intentionally unrelated to document order.
  const questions = [
    [4, '找那张白底、蓝色正方形的示意图。'], [0, '例行汇报开头应该先讲几个隐患？'],
    [8, '哪份资料解释租用两轮车时需要佩戴的防护装备？'], [5, '哪个图标是绿色三角形？'],
    [7, '想周末不花钱看科学展览，应该查哪份说明？'], [1, '烤好的吐司能不能趁热分装？'],
    [3, '给我看红色圆形的图案。'], [2, '那盆室内绿植应当摆在哪里晒太阳？'],
    [6, '去哪座航站楼等接驳巴士？'],
  ]
  const digest = createHash('sha256').update(JSON.stringify([documents, files, questions])).digest('hex')
  assert.equal(digest, reviewed)
  return { documents, files, questions, digest }
}

function normalize(batch, n) {
  assert.ok(Array.isArray(batch) && batch.length === n)
  return Array.from(batch, row => {
    assert.ok(row instanceof Float32Array && row.length === dimensions)
    const norm = Math.hypot(...row)
    assert.ok(norm > 0 && Number.isFinite(norm))
    return Float64Array.from(row, x => x / norm)
  })
}

function score(questions, queries, corpus) {
  const groups = ['text', 'png', 'pdf'].map(target => ({ target, n: 0, top1: 0, top3: 0, ties: 0 }))
  for (const [i, [gold]] of questions.entries()) {
    const scores = corpus.map(row => row.reduce((sum, x, j) => sum + x * queries[i][j], 0))
    const group = groups[Math.floor(gold / 3)]
    // Worst tied rank: constant vectors must not appear to retrieve anything.
    const rank = scores.filter(value => value >= scores[gold]).length
    group.n++
    if (rank === 1) group.top1++
    if (rank <= 3) group.top3++
    if (scores.filter(value => value === scores[gold]).length > 1) group.ties++
  }
  return groups
}

export async function diagnose(args, load = () => import('@openclaude/storage')) {
  const { documents, files, questions, digest } = fixture()
  if (!args.length) return { mode: 'offline', digest, cloudTested: false, texts: documents.length, files: files.length, queries: questions.length }
  assert.deepEqual(args, ['--approved-gemini'])
  // Projected selfhost provider only. Never use the generic environment
  // resolver (personal fallback keys and non-Gemini defaults are ineligible).
  const storage = await load()
  const provider = storage.memoryGeminiProvider()
  assert.ok(provider)
  function check() {
    assert.equal(provider.providerId, 'gemini')
    assert.equal(provider.modelId, model)
    assert.equal(provider.dimensions, dimensions)
    assert.equal(provider.backendId, 'generativelanguage.googleapis.com')
    assert.ok(storage.isMultimodalEmbeddingProvider(provider))
  }
  check()
  const text = normalize(await provider.embed(documents, 'document'), documents.length)
  check()
  const media = normalize(await provider.embedMultimodal(files, 'document'), files.length)
  check()
  const queries = normalize(await provider.embed(questions.map(([, q]) => q), 'query'), questions.length)
  check()
  return { mode: 'managed', model, dimensions, digest, groups: score(questions, queries, [...text, ...media]) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await diagnose(process.argv.slice(2))))
  } catch {
    console.error('Gemini retrieval diagnostic aborted. No score, fallback or automatic retry.')
    process.exitCode = 1
  }
}
