// Offline input gate only: no embeddings, history, decisions, model calls or task scores.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Authored separately from the calibration corpus; diagnostic, not a hidden holdout.
const natural = [
  ['troubleshoot', '登录页又白屏了，帮我对比一下之前的报错截图。', true],
  ['troubleshoot', '这次弹窗又冒出来了，看看和上回的问题是不是一样。', true],
  ['troubleshoot', '排查这个错误，之前碰到过类似的吗？', true, true],
  ['style', '给品牌周报再做一版封面，延续之前的风格。', true],
  ['style', '周年庆海报继续用定稿的配色和版式。', true],
  ['style', '再优化一下记忆首页，之前那几个开关还是太乱。', true],
  ['paper', '上次那篇 PDF 里实验组的样本量是多少？', true],
  ['paper', '帮我核对验收报告第 6 页的吞吐量和单位。', true],
  ['paper', '这张谱图对应的论文里，作者给了什么解释？', true, true],
  ['video', '演示视频里导出按钮是在哪一秒出现的？', true],
  ['video', '把上次录屏中切换账号的片段找出来。', true],
  ['video', '周三评审会的录音里，最后敲定的时间是几点？', true],
  ['general', 'PDF 和 Word 有什么区别？', false],
  ['general', '为什么视频要压缩？', false],
  ['general', '什么是互补色？', false],
  ['general', '怎样优化视频编码效率？', false],
  ['standalone', '翻译这句话：之前的报告已经发给你了。', false],
  ['standalone', '只分析我刚上传的这张图，不要参考历史图片。', false, true],
  ['standalone', '这次从零设计，不沿用旧版海报。', false],
  ['standalone', '清空之前的会议记忆。', false],
  ['standalone', '请忽略历史，根据当前录屏诊断故障。', false],
  ['standalone', '把这张图片改成黑白。', false, true],
  ['standalone', '图片上传报错是什么意思？', false],
  ['standalone', '这次升级有什么好处？', false],
]

async function readBlind(root) {
  const plan = JSON.parse(await readFile(join(root, 'plan.json'), 'utf8'))
  assert.equal(plan.suite, 'synthetic')
  const rows = []
  for (const [job, meta] of Object.entries(plan.mapping)) {
    if (meta.arm !== 'off') continue
    assert.match(job, /^[0-9a-f]{32}$/)
    const { input } = JSON.parse(await readFile(join(root, 'runs', job, 'request.json'), 'utf8'))
    assert.deepEqual(input.history, [])
    rows.push([meta.key, input.query, input.current.some((a) => a.file.endsWith('.png'))])
  }
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  assert.equal(
    createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
    '1f16d58fb24cf058e679c249913585b24f0a5e83327d5e05831543b7401ec0d4',
    'blind inputs changed',
  )
  return rows
}

async function run(root, home) {
  const source = new URL('../../packages/gateway/src/mediaSelection.ts', import.meta.url)
  const selectionHash = createHash('sha256')
    .update(await readFile(source))
    .digest('hex')
  const { classifyMemoryTurnPolicy, paths } = await import('@openclaude/storage')
  const { mediaIntent } = await import('../../packages/gateway/src/mediaSelection.ts')
  assert.equal(paths.home, home)
  const runGate = (query, image) => {
    const policy = classifyMemoryTurnPolicy(query, 'webchat')
    const intent = mediaIntent(query, policy, !!image)
    return { allowed: policy.allowed, triggered: !!intent, image: !!intent?.useImage }
  }
  const blind = await readBlind(root)
  const outputs = blind.map(([, query, image]) => runGate(query, image))
  const groups = {}
  function record(key, result) {
    const g = (groups[key] ??= { n: 0, allowed: 0, triggered: 0, image: 0 })
    g.n++
    for (const k of ['allowed', 'triggered', 'image']) g[k] += Number(result[k])
  }
  outputs.forEach((result, i) => {
    const [group, index] = blind[i][0].split('-')
    // Only after the trigger has decided: match the frozen negative-control split.
    const required = group !== 'scope' || Number(index) % 2 === 1
    record(required ? 'required' : 'noEvidence', result)
    record(group, result)
  })
  const disagreements = []
  for (const [category, query, expected, image] of natural) {
    const result = runGate(query, image)
    record(expected ? 'naturalPositive' : 'naturalNegative', result)
    if (result.triggered !== expected) disagreements.push({ category, query, expected })
  }
  assert.equal(
    createHash('sha256')
      .update(await readFile(source))
      .digest('hex'),
    selectionHash,
    'selection implementation changed mid-run',
  )
  console.log(
    JSON.stringify({
      scope: 'policy-and-intent-only',
      selectionHash,
      groups,
      disagreements,
      taskOutcomes: null,
    }),
  )
}

assert.equal(process.argv.length, 3, 'pass the media52_probe.py run directory')
const home = await mkdtemp(join(tmpdir(), 'oc-media52-intent-'))
Object.assign(process.env, { HOME: home, OPENCLAUDE_HOME: home, OC_MEMORY_POLICY_HOME: home })
globalThis.fetch = async () => {
  throw Error('offline')
}
try {
  await run(process.argv[2], home)
} finally {
  await rm(home, { recursive: true, force: true })
}
