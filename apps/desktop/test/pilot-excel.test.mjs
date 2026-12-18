import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { parseExcel } from '../src/pilot/excel.mjs'
import { createWindowsDriver } from '../src/pilot/windows.mjs'

const step = { type: 'excel', column: '完成率' }

test('Excel handles the spoken example, literal threshold and a correction', () => {
  assert.deepEqual(parseExcel('按完成率从高到低排序'), { ...step, op: 'sort', descending: true })
  assert.deepEqual(parseExcel('请帮我按照完成率升序排列。'), { ...step, op: 'sort', descending: false })
  const yellow = parseExcel('低于 ８０％ 的标黄')
  assert.deepEqual(yellow, { ...step, op: 'highlight', threshold: 80 })
  assert.deepEqual(parseExcel('不对，改成90%', yellow), { ...yellow, threshold: 90 })
  assert.deepEqual(parseExcel('改为百分之九十', yellow), { ...yellow, threshold: 90 })
  const bars = parseExcel('再加一列进度条')
  assert.deepEqual(bars, { ...step, op: 'bars' })
  assert.deepEqual(parseExcel('撤销上一步', bars), { ...step, op: 'undo' })
})

test('Excel distinguishes oral percentages and does not swallow partial or unrelated instructions', () => {
  for (const [input, threshold] of [['百分之一百', 100], ['百分之十九', 19], ['百分之零', 0], ['80.25%', 80.25]]) {
    assert.deepEqual(parseExcel('把完成率低于' + input + '的单元格标成黄色'), { ...step, op: 'highlight', threshold })
  }
  for (const input of ['低于80%', '按完成率从高到低排序并保存', '把低于101%的标黄', '低于百分之百十的标黄',
    '不对，改成90%', '改成90%', '撤销上一步', '输入“低于80%的标黄”', '删除完成率进度', '按金额降序', null]) {
    assert.equal(parseExcel(input), null)
  }
  assert.equal(parseExcel('改成90%', { ...step, op: 'sort' }), null)
  assert.equal(parseExcel('撤销上一步', { type: 'click' }), null)
})

test('Excel only sends bounded operations to the local native helper and preserves the result message', async t => {
  const seen = []
  const driver = createWindowsDriver({ spawnProcess: () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill() { child.emit('exit') },
    })
    const lines = createInterface({ input: child.stdin })
    lines.on('line', line => {
      if (!line.startsWith('{')) return
      const data = JSON.parse(line)
      seen.push(data)
      child.stdout.write(JSON.stringify({ seq: data.seq, result: { ok: true, message: '已生成分析副本' } }) + '\n')
    })
    lines.once('close', () => child.kill())
    return child
  } })
  t.after(() => driver.dispose())
  const action = { ...parseExcel('低于80%的标黄'), windowId: '42:9' }
  const result = await driver.act({ ...action, expression: 'ignored', formula: 'ignored' })
  assert.equal(result.message, '已生成分析副本')
  assert.deepEqual(seen[0], { type: 'excel', windowId: '42:9', op: 'highlight', threshold: 80, seq: 1, excludePid: process.pid })
  for (const patch of [{ threshold: -1 }, { threshold: 101 }, { threshold: Infinity }, { column: '金额' },
    { op: 'run' }, { op: 'sort', descending: 'yes' }]) {
    await assert.rejects(driver.act({ ...action, ...patch }), /PILOT_EXCEL/)
  }
  assert.equal(seen.length, 1)
})

// On Windows, use the actual packaged compiler path and transform; replace the
// final read loop with in-memory data checks. This never touches a real workbook.
test('native Excel transform: one-based array, stable sort, literal cells, blanks, correction and data bars', {
  skip: process.platform !== 'win32',
}, async t => {
  const check = `
  $request = [Console]::ReadLine() | ConvertFrom-Json
  $data = [Array]::CreateInstance([object], [int[]]@(5,2), [int[]]@(1,1))
  $data[1,1] = '地区'; $data[1,2] = '完成率'
  $data[2,1] = '=literal'; $data[2,2] = [double]0.86
  $data[3,1] = 'A'; $data[3,2] = '115%'
  $data[4,1] = 'B'; $data[4,2] = '115%'
  $data[5,1] = 'C'
  $op = [PilotWindows+Request]::new()
  $op.op = 'sort'; $op.descending = $true
  $result = [PilotWindows]::Analyze($data,$true,0,80,$op)
  if ($result.Cells[1,0].TrimStart("'") -ne 'A' -or $result.Cells[2,0].TrimStart("'") -ne 'B') { throw 'unstable sort' }
  if ($result.Cells[3,0] -ne "'=literal" -or $null -ne $result.Cells[4,1]) { throw 'invalid literal or blank' }
  if ($result.Highlighted -ne 0) { throw 'old threshold' }
  $op.op = 'bars'
  $result = [PilotWindows]::Analyze($data,$true,0,90,$op)
  if ($result.Bars -ne 3 -or $result.Cells[1,2] -ne 0.86 -or $result.Highlighted -ne 1) { throw 'wrong preview' }
  if ($data[2,1] -ne '=literal') { throw 'source changed' }
  [Console]::WriteLine((@{seq=$request.seq; result=@{ok=$true}} | ConvertTo-Json -Compress))
  `
  const driver = createWindowsDriver({ spawnProcess: (file, args, options) => {
    args[args.length - 1] = args.at(-1).replace('[PilotWindows]::Run()', check)
    return spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'inherit'] })
  } })
  t.after(() => driver.dispose())
  assert.deepEqual(await driver.restore('test'), { ok: true })
})
