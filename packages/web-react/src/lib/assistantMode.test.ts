import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from './authSession'
import {
  ASSISTANT_MODE_STORAGE_KEY, cancelAssistantWorker, fetchAssistantInflight, readAssistantMode,
  setAssistantOrchestratorMode, subscribeAssistantMode, writeAssistantMode,
} from './assistantMode'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.removeItem(ASSISTANT_MODE_STORAGE_KEY)
})

describe('个人助理偏好与网关契约', () => {
  it('默认关闭，跨标签同步，移除监听后不再改动', () => {
    expect(ASSISTANT_MODE_STORAGE_KEY).toBe('oc_v5_assistant_mode')
    expect(readAssistantMode()).toBe(false)
    writeAssistantMode(true)
    expect(readAssistantMode()).toBe(true)
    const update = vi.fn()
    const off = subscribeAssistantMode(update)
    const storage = (key: string, newValue: string | null) =>
      window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
    storage('unrelated', '1')
    storage(ASSISTANT_MODE_STORAGE_KEY, '1')
    storage(ASSISTANT_MODE_STORAGE_KEY, null)
    off()
    storage(ASSISTANT_MODE_STORAGE_KEY, '1')
    expect(update.mock.calls).toEqual([[true], [false]])
    writeAssistantMode(false)
    expect(readAssistantMode()).toBe(false)
  })

  it('存储拒绝时不抛错', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => writeAssistantMode(true)).not.toThrow()
  })

  it('使用统一鉴权、原样返回任务快照，停止和模式请求仅发协议字段', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const data = { ok: true, health: 'degraded', runningCount: 0, needsUserCount: 0, unreadCompletedCount: 0, items: [], updatedAt: 12 }
    const fetcher = vi.fn(async (_path: string, _options: RequestInit) => Response.json(data))
    vi.stubGlobal('fetch', fetcher)
    expect(await fetchAssistantInflight(auth)).toEqual(data)
    await cancelAssistantWorker(auth, 'job-1', 'web-1')
    await cancelAssistantWorker(auth, 'job-2')
    await setAssistantOrchestratorMode(auth, 'web-1', true)
    await setAssistantOrchestratorMode(auth, 'web-1', false)
    expect(fetcher.mock.calls.map(([path, init]) => [init.method ?? 'GET', path, init.body])).toEqual([
      ['GET', '/api/assistant/inflight', undefined],
      ['POST', '/api/assistant/workers/job-1/cancel', '{"parentSessionId":"web-1"}'],
      ['POST', '/api/assistant/workers/job-2/cancel', '{}'],
      ['POST', '/api/assistant/sessions/web-1/orchestrator-mode', '{"enabled":true}'],
      ['POST', '/api/assistant/sessions/web-1/orchestrator-mode', '{"enabled":false}'],
    ])
    for (const [, init] of fetcher.mock.calls) {
      expect(init.credentials).toBe('include')
      expect(init.headers).toMatchObject({ Authorization: 'Bearer test-token' })
      if (init.body) expect(init.headers).toMatchObject({ 'content-type': 'application/json' })
    }
  })
})
