/**
 * 公开配置广告 OC_DELEGATE_INFLIGHT_SURFACE，谓词与 gateway 一致。
 *
 * Run: npx tsx --test packages/commercial/src/__tests__/delegateInflightPublicFlag.test.ts
 */
import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { configRegistry } from '../configRegistry/index.js'
import { assistantModeEnabled, delegateInflightSurfaceAdvertised } from '../http/handlers.js'

const here = dirname(fileURLToPath(import.meta.url))
const handlers = readFileSync(join(here, '../http/handlers.ts'), 'utf8')

describe('delegateInflightSurfaceAdvertised', () => {
  it('只认 1|true|on，缺省关', () => {
    assert.equal(delegateInflightSurfaceAdvertised({}), false)
    assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: '' }), false)
    assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: '0' }), false)
    assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: 'off' }), false)
    assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: 'yes' }), false)
    for (const raw of ['1', 'true', 'on', ' TRUE ', 'On']) {
      assert.equal(delegateInflightSurfaceAdvertised({ OC_DELEGATE_INFLIGHT_SURFACE: raw }), true, raw)
    }
  })

  it('公开配置下发 feature_delegate_inflight', () => {
    assert.ok(handlers.includes('feature_delegate_inflight: delegateInflightSurfaceAdvertised()'))
  })
})

describe('assistantModeEnabled', () => {
  it('未设开关时个人版默认开、商业版默认关，显式 OC_ASSISTANT_MODE_ENABLED 覆盖', () => {
    assert.equal(assistantModeEnabled({ isSelfhost: false, env: {} }), false)
    assert.equal(assistantModeEnabled({ isSelfhost: true, env: {} }), true)
    assert.equal(
      assistantModeEnabled({ isSelfhost: true, env: { OC_ASSISTANT_MODE_ENABLED: '0' } }),
      false,
    )
    assert.equal(
      assistantModeEnabled({ isSelfhost: false, env: { OC_ASSISTANT_MODE_ENABLED: '1' } }),
      true,
    )
    assert.equal(
      assistantModeEnabled({ isSelfhost: false, env: { OC_ASSISTANT_MODE_ENABLED: 'true' } }),
      true,
    )
    assert.equal(
      assistantModeEnabled({ isSelfhost: true, env: { OC_ASSISTANT_MODE_ENABLED: 'false' } }),
      false,
    )
  })

  it('公开配置下发 feature_assistant_mode', () => {
    assert.ok(
      handlers.includes('feature_assistant_mode: assistantModeEnabled({ isSelfhost: deps.isSelfhostV5 })'),
    )
  })

  it('商业版全局关闭时按 OC_ASSISTANT_MODE_ALLOWLIST_UIDS 放行白名单 UID', () => {
    const env = { OC_ASSISTANT_MODE_ALLOWLIST_UIDS: ' 2506, 42 , invalid , 0 ' }
    assert.equal(assistantModeEnabled({ isSelfhost: false, env }), false)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: '2506' }), true)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: 42 }), true)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: 42n }), true)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: 'c:2506' }), true)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: '999' }), false)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: '0' }), false)
    assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: 'invalid' }), false)
  })

  it('显式关闭 OC_ASSISTANT_MODE_ENABLED=0/false 时覆盖白名单实现紧急熔断', () => {
    for (const offVal of ['0', 'false']) {
      const env = {
        OC_ASSISTANT_MODE_ENABLED: offVal,
        OC_ASSISTANT_MODE_ALLOWLIST_UIDS: '2506,42',
      }
      assert.equal(assistantModeEnabled({ isSelfhost: false, env, userId: '2506' }), false, offVal)
      assert.equal(assistantModeEnabled({ isSelfhost: true, env, userId: '2506' }), false, offVal)
    }
  })

  describe('ConfigRegistry assistant_mode_allowlist_uids 与 DB override', () => {
    const prevEnabled = process.env.OC_ASSISTANT_MODE_ENABLED
    const prevAllowlist = process.env.OC_ASSISTANT_MODE_ALLOWLIST_UIDS

    afterEach(() => {
      configRegistry.applyDbSnapshot(new Map(), 0n)
      if (prevEnabled === undefined) Reflect.deleteProperty(process.env, 'OC_ASSISTANT_MODE_ENABLED')
      else process.env.OC_ASSISTANT_MODE_ENABLED = prevEnabled
      if (prevAllowlist === undefined) {
        Reflect.deleteProperty(process.env, 'OC_ASSISTANT_MODE_ALLOWLIST_UIDS')
      } else {
        process.env.OC_ASSISTANT_MODE_ALLOWLIST_UIDS = prevAllowlist
      }
    })

    it('校验 UID 列表并支持 ConfigRegistry DB override 与熔断', () => {
      Reflect.deleteProperty(process.env, 'OC_ASSISTANT_MODE_ENABLED')
      Reflect.deleteProperty(process.env, 'OC_ASSISTANT_MODE_ALLOWLIST_UIDS')

      const spec = configRegistry.getSpec('assistant_mode_allowlist_uids')
      assert.ok(spec, 'expected assistant_mode_allowlist_uids in ConfigRegistry')
      assert.equal(spec.envKey, 'OC_ASSISTANT_MODE_ALLOWLIST_UIDS')
      assert.equal(spec.tier, 'L1')
      assert.deepEqual(spec.defaultValue, [])
      assert.deepEqual(spec.parseEnv?.('2506, bad, 7'), ['2506', '7'])
      assert.equal(spec.parseEnv?.('bad, 0'), undefined)
      assert.equal(spec.schema.safeParse(['2506', '42']).success, true)
      assert.equal(spec.schema.safeParse(['0']).success, false)
      assert.equal(spec.schema.safeParse(['abc']).success, false)

      configRegistry.applyDbSnapshot(
        new Map([
          [
            'assistant_mode_allowlist_uids',
            { value: ['2506'], updatedAt: '2026-12-13T00:00:00Z', updatedBy: 'admin' },
          ],
        ]),
        1n,
      )
      assert.equal(assistantModeEnabled({ isSelfhost: false, userId: '2506' }), true)
      assert.equal(assistantModeEnabled({ isSelfhost: false, userId: '999' }), false)

      configRegistry.applyDbSnapshot(
        new Map([
          [
            'assistant_mode_allowlist_uids',
            { value: ['2506'], updatedAt: '2026-12-13T00:00:00Z', updatedBy: 'admin' },
          ],
          [
            'assistant_mode_enabled',
            { value: false, updatedAt: '2026-12-13T00:00:01Z', updatedBy: 'admin' },
          ],
        ]),
        2n,
      )
      assert.equal(assistantModeEnabled({ isSelfhost: false, userId: '2506' }), false)
    })
  })
})
