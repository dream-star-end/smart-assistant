import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { test } from 'node:test'
import * as legacy from '../codexCommissioning.js'
import * as control from '../transport/codexLaneControl.js'
import { readJsonLines } from '../remotePool/sshTransport.js'
import { readJsonLines as decode, commissioningLines } from '../transport/remoteControllerFrames.js'

test('legacy control entries expose the same classes and strict frame readers', () => {
  assert.equal(control.CodexSshHost, legacy.CodexSshHost)
  assert.equal(control.CodexRemoteRelay, legacy.CodexRemoteRelay)
  assert.equal(control.commissioningLines, commissioningLines)
  assert.equal(readJsonLines, decode)
})

test('controller frames survive UTF-8 chunk boundaries and reject a partial final row', () => {
  const stdout = new PassThrough()
  const proc = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough() })
  const delivered: unknown[] = []
  const failures: string[] = []
  decode(proc as unknown as ChildProcessWithoutNullStreams, v => delivered.push(v), e => failures.push(e.message))
  const bytes = Buffer.from('{"k":"雪"}\n{"k":2}\n{"k":')
  stdout.write(bytes.subarray(0, 7))
  stdout.write(bytes.subarray(7))
  proc.emit('close', 0)
  assert.deepEqual(delivered, [{ k: '雪' }, { k: 2 }])
  assert.deepEqual(failures, ['REMOTE_HOST_FRAME_TRUNCATED'])
})

test('commissioning stops after first parse failure, even on trailing valid lines and EOF', async () => {
  const wire = new PassThrough()
  const delivered: unknown[] = []
  const failures: Error[] = []
  commissioningLines(wire, v => delivered.push(v), e => failures.push(e))
  wire.write('{}\ninvalid\n')
  wire.end('{"kind":"done"}\n')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(delivered, [{}])
  assert.equal(failures.length, 1)
  assert.ok(failures[0] instanceof SyntaxError)
})
