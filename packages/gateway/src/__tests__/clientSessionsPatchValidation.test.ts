/**
 * PATCH /api/sessions/:id 字段校验(validatePatchSessionFields),重点锁 OCV5-1484
 * executionDeviceId:设备 id(小写 UUID)/ null(云端)放行,其余 400;单独携带也算有效 PATCH。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/clientSessionsPatchValidation.test.ts
 */
import * as assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import { describe, it } from 'node:test'
import type { ClientSessionsHttpIo } from '../routes/clientSessionsCrud.js'
import { validatePatchSessionFields } from '../routes/clientSessionsCrud.js'

const DEVICE = '0b3f6a52-9d1e-4c7a-8f21-5e6d7c8b9a01'

function harness() {
  const sent: Array<{ status: number; body: unknown }> = []
  const io = {
    sendJson: (_res: ServerResponse, status: number, body: unknown) => {
      sent.push({ status, body })
    },
  } as unknown as ClientSessionsHttpIo
  return { io, res: {} as ServerResponse, sent }
}

describe('validatePatchSessionFields executionDeviceId', () => {
  it('设备 id 与 null 均放行,且可单独构成 PATCH', () => {
    const a = harness()
    assert.deepEqual(validatePatchSessionFields({ executionDeviceId: DEVICE }, a.io, a.res), {
      executionDeviceId: DEVICE,
    })
    const b = harness()
    assert.deepEqual(validatePatchSessionFields({ executionDeviceId: null }, b.io, b.res), {
      executionDeviceId: null,
    })
    assert.equal(a.sent.length + b.sent.length, 0)
  })

  it('与其它字段同时携带时一并返回', () => {
    const h = harness()
    assert.deepEqual(
      validatePatchSessionFields({ title: ' 新标题 ', executionDeviceId: DEVICE, pinned: true }, h.io, h.res),
      { title: '新标题', executionDeviceId: DEVICE, pinned: true },
    )
  })

  it('非法格式 → 400,不返回 patch', () => {
    for (const bad of [DEVICE.toUpperCase(), 'desktop-1', '', 42, false, { id: DEVICE }, ` ${DEVICE}`]) {
      const h = harness()
      assert.equal(validatePatchSessionFields({ executionDeviceId: bad }, h.io, h.res), null)
      assert.deepEqual(h.sent, [
        { status: 400, body: { error: 'executionDeviceId must be a device id or null' } },
      ])
    }
  })

  it('空 PATCH 的错误文案列出 executionDeviceId', () => {
    const h = harness()
    assert.equal(validatePatchSessionFields({}, h.io, h.res), null)
    assert.deepEqual(h.sent, [
      { status: 400, body: { error: 'title, modelId, projectId, pinned, archived or executionDeviceId required' } },
    ])
  })
})
