import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { api, ApiError } from './api'
import { createMemoryAuthSession } from './authSession'
import { setDeveloperModeEnabled } from './developerMode'
import { ModelSwitchCostSummary, createModelSwitchCostAuthorizer } from './modelSwitchCostClient'
import { fixtureSwitchQuote } from '../../browser-tests/model-switch-cost-fixture.mjs'
afterEach(() => {
  cleanup()
  setDeveloperModeEnabled(false)
  vi.restoreAllMocks()
})
test('malformed successful API data cannot authorize a switch or masquerade as offline work', async () => {
  vi.spyOn(api, 'modelSwitchCost').mockResolvedValue({} as never)
  const confirmDialog = vi.fn()
  const authorize = createModelSwitchCostAuthorizer({
    authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
    confirmDialog,
    toast: vi.fn(),
  })
  expect(
    await authorize(
      {
        sessionId: 'own',
        requestId: 'm-invalid-quote',
        targetModel: 'gpt-6-astra',
        agentId: 'main',
      },
      { allowOfflineQueue: true },
    ),
  ).toBeNull()
  expect(confirmDialog).not.toHaveBeenCalled()
})
test('bounded short fixture estimate remains below the mandatory warning threshold', async () => {
  const input = {
    sessionId: 'own',
    requestId: 'm-short-quote',
    targetModel: 'gpt-6-astra',
    agentId: 'main',
  }
  vi.spyOn(api, 'modelSwitchCost').mockResolvedValue(fixtureSwitchQuote(input))
  const confirmDialog = vi.fn()
  const authorize = createModelSwitchCostAuthorizer({
    authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
    confirmDialog,
    toast: vi.fn(),
  })
  expect((await authorize(input))?.requestId).toBe(input.requestId)
  expect(confirmDialog).not.toHaveBeenCalled()
})

test('navigation preserves a submitted cheap task but never opens its fee prompt in another session', async () => {
  const input = {
    sessionId: 'A',
    requestId: 'm-frozen-task',
    targetModel: 'gpt-6-astra',
    agentId: 'main',
  }
  for (const requiresConfirmation of [false, true]) {
    let resolve!: (value: ReturnType<typeof fixtureSwitchQuote>) => void
    vi.spyOn(api, 'modelSwitchCost').mockImplementation(
      () =>
        new Promise((r) => {
          resolve = r
        }),
    )
    const confirmDialog = vi.fn()
    let selected = true
    const authorize = createModelSwitchCostAuthorizer({
      authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
      confirmDialog,
      toast: vi.fn(),
    })
    const pending = authorize(input, { isCurrent: () => true, canPrompt: () => selected })
    selected = false
    resolve({
      ...fixtureSwitchQuote(input),
      requiresConfirmation,
      ...(requiresConfirmation ? { quoteToken: 'fixture-quote' } : {}),
    })
    const result = await pending
    if (requiresConfirmation) expect(result).toBeNull()
    else expect(result?.requestId).toBe(input.requestId)
    expect(confirmDialog).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  }
})

test('P0-2: known insufficient balance opens recharge modal instead of dead-end or flashing toast, and dispatches clarvy:open-settings on confirm', async () => {
  const input = {
    sessionId: 'own',
    requestId: 'm-small-insufficient',
    targetModel: 'gpt-6-astra',
    agentId: 'main',
  }
  vi.spyOn(api, 'modelSwitchCost').mockResolvedValue({
    ...fixtureSwitchQuote(input),
    balanceCredits: '1',
    canConfirm: false,
  })
  const confirmDialog = vi.fn().mockResolvedValue(true)
  const toast = vi.fn()
  const onOpenSettings = vi.fn()
  window.addEventListener('clarvy:open-settings', onOpenSettings)
  try {
    const authorize = createModelSwitchCostAuthorizer({
      authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
      confirmDialog,
      toast,
    })
    expect(await authorize(input, { allowOfflineQueue: true })).toBeNull()
    expect(confirmDialog).toHaveBeenCalledTimes(1)
    expect(confirmDialog.mock.calls[0]?.[0]).toMatchObject({
      title: '余额不足，无法切换模型',
      confirmText: '去充值',
      cancelText: '取消切换',
      confirmDisabled: false,
    })
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    expect(toast).not.toHaveBeenCalled()
  } finally {
    window.removeEventListener('clarvy:open-settings', onOpenSettings)
  }
})

test.each([
  new TypeError('network'),
  new ApiError({ status: 503, code: 'MODEL_SWITCH_UNAVAILABLE', message: '暂不可用' }),
  new ApiError({ status: 409, code: 'MODEL_SWITCH_UNAVAILABLE', message: '暂不可用' }),
])(
  'unavailable remains retryable for queued sends and offline admission never mints consent: %s',
  async (error) => {
    vi.spyOn(api, 'modelSwitchCost').mockRejectedValue(error)
    const confirmDialog = vi.fn()
    const authorize = createModelSwitchCostAuthorizer({
      authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
      confirmDialog,
      toast: vi.fn(),
    })
    const input = {
      sessionId: 'own',
      requestId: 'm-retryable',
      targetModel: 'gpt-6-astra',
      agentId: 'main',
    }
    await expect(authorize(input, { interactive: false })).rejects.toBe(error)
    expect(await authorize(input, { allowOfflineQueue: true })).toEqual({
      requestId: input.requestId,
      choice: true,
    })
    expect(confirmDialog).not.toHaveBeenCalled()
  },
)

test.each([true, false])(
  'silent insufficient quote preserves its balance code (requiresConfirmation=%s)',
  async (requiresConfirmation) => {
    const input = {
      sessionId: 'own',
      requestId: 'm-balance',
      targetModel: 'gpt-6-astra',
      agentId: 'main',
    }
    vi.spyOn(api, 'modelSwitchCost').mockResolvedValue({
      ...fixtureSwitchQuote(input),
      canConfirm: false,
      requiresConfirmation,
      quoteToken: 'fixture-quote',
    })
    const confirmDialog = vi.fn()
    const authorize = createModelSwitchCostAuthorizer({
      authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
      confirmDialog,
      toast: vi.fn(),
    })
    await expect(authorize(input, { interactive: false })).rejects.toMatchObject({
      code: 'MODEL_SWITCH_INSUFFICIENT_BALANCE',
    })
    expect(confirmDialog).not.toHaveBeenCalled()
  },
)

test('silent API business refusals retain their code instead of becoming missing consent', async () => {
  const error = new ApiError({
    status: 409,
    code: 'MODEL_SWITCH_QUOTE_CHANGED',
    message: '报价已变更',
  })
  vi.spyOn(api, 'modelSwitchCost').mockRejectedValue(error)
  const authorize = createModelSwitchCostAuthorizer({
    authRef: { current: createMemoryAuthSession(() => {}, 'fixture') },
    confirmDialog: vi.fn(),
    toast: vi.fn(),
  })
  await expect(
    authorize(
      { sessionId: 'own', requestId: 'm-changed', targetModel: 'gpt-6-astra', agentId: 'main' },
      { interactive: false },
    ),
  ).rejects.toBe(error)
})

test('direct-switch alt confirms the paid quote and returns its consent', async () => {
  const input = { sessionId: 'own', requestId: 'm-paid-alt', targetModel: 'gpt-6-astra', agentId: 'main' }
  const quote = { ...fixtureSwitchQuote(input), requiresConfirmation: true, quoteToken: 'quote-alt' }
  const request = vi.spyOn(api, 'modelSwitchCost')
    .mockResolvedValueOnce(quote)
    .mockResolvedValueOnce({ ...quote, requiresConfirmation: false, consent: 'paid-alt-consent' })
  const confirmDialog = vi.fn().mockResolvedValue('alt')
  const authorize = createModelSwitchCostAuthorizer({
    authRef: { current: createMemoryAuthSession(() => {}, 'fixture') }, confirmDialog, toast: vi.fn(),
  })
  expect(await authorize(input, { notice: { title: '切换模型？', altText: '直接切换' } }))
    .toEqual({ requestId: input.requestId, choice: 'alt', consent: 'paid-alt-consent' })
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1][2]).toEqual({ quoteToken: 'quote-alt' })
})

test("non-interactive dispatch reuses and consumes the online-verified requestId once without a duplicate estimate call", async () => {
  const input = { sessionId: "own", requestId: "m-dedup", targetModel: "glm-5.2", agentId: "main" }
  const request = vi.spyOn(api, "modelSwitchCost")
  request.mockClear()
  request.mockResolvedValue({
    ...fixtureSwitchQuote(input),
    requiresConfirmation: false,
    consent: "verified-consent",
  })
  const authorize = createModelSwitchCostAuthorizer({
    authRef: { current: createMemoryAuthSession(() => {}, "fixture") },
    confirmDialog: vi.fn(),
    toast: vi.fn(),
  })
  expect(await authorize(input, { allowOfflineQueue: true })).toEqual({
    requestId: input.requestId,
    choice: true,
    consent: "verified-consent",
  })
  expect(request).toHaveBeenCalledTimes(1)

  expect(await authorize(input, { interactive: false, consent: "verified-consent" })).toEqual({
    requestId: input.requestId,
    choice: true,
    consent: "verified-consent",
  })
  expect(request).toHaveBeenCalledTimes(1)

  expect(await authorize(input, { interactive: false, consent: "verified-consent" })).toEqual({
    requestId: input.requestId,
    choice: true,
    consent: "verified-consent",
  })
  expect(request).toHaveBeenCalledTimes(2)
})

test("hung model-switch-estimate HTTP call aborts within bounded timeout so send falls back to offline queue instead of hanging forever (OCV5-788)", async () => {
  vi.useFakeTimers()
  vi.restoreAllMocks()
  let observedSignal: AbortSignal | null | undefined
  const originalFetch = globalThis.fetch
  globalThis.fetch = vi.fn((_url, init) => {
    observedSignal = init?.signal
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("The operation was aborted.", "AbortError"))
      })
    })
  }) as typeof fetch
  try {
    const toast = vi.fn()
    const authorize = createModelSwitchCostAuthorizer({
      authRef: { current: createMemoryAuthSession(() => {}, "fixture-token") },
      confirmDialog: vi.fn(),
      toast,
    })
    const sendInput = {
      sessionId: "s-hung",
      requestId: "m-hung-send",
      targetModel: "antigravity-gemini-4-pro",
      agentId: "main",
    }
    const pendingSend = authorize(sendInput, { allowOfflineQueue: true })
    await vi.dynamicImportSettled()
    await vi.advanceTimersByTimeAsync(5_100)
    expect(observedSignal?.aborted).toBe(true)
    expect(await pendingSend).toEqual({ requestId: "m-hung-send", choice: true })
    expect(toast).not.toHaveBeenCalled()

    const pickerInput = {
      sessionId: "s-hung",
      requestId: "m-hung-picker",
      targetModel: "gpt-6-astra",
      agentId: "main",
    }
    const pendingPicker = authorize(pickerInput)
    await vi.advanceTimersByTimeAsync(5_100)
    expect(await pendingPicker).toBeNull()
    expect(toast).toHaveBeenCalledWith("费用确认暂不可用，请重试", "error")

    // Headers arrive (HTTP 200), but response body stream stalls after partial chunk "{":
    globalThis.fetch = vi.fn((_url, init) => {
      observedSignal = init?.signal
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"))
        },
      })
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
      )
    }) as typeof fetch
    const stalledBodyInput = {
      sessionId: "s-hung-body",
      requestId: "m-hung-body",
      targetModel: "antigravity-gemini-4-pro",
      agentId: "main",
    }
    const pendingStalledBody = authorize(stalledBodyInput, { allowOfflineQueue: true })
    await vi.advanceTimersByTimeAsync(5_100)
    expect(observedSignal?.aborted).toBe(true)
    expect(await pendingStalledBody).toEqual({ requestId: "m-hung-body", choice: true })
  } finally {
    globalThis.fetch = originalFetch
    vi.useRealTimers()
  }
})

test('ModelSwitchCostSummary uses defined text-fg token instead of undefined text-foreground (UX-5)', () => {
  const estimateQuote = fixtureSwitchQuote({
    sessionId: 's-token-est',
    requestId: 'm-token-est',
    targetModel: 'gpt-6-astra',
    agentId: 'main',
  })
  const { container: estContainer } = render(<ModelSwitchCostSummary quote={estimateQuote} />)
  expect(estContainer.querySelector('.text-foreground')).toBeNull()
  expect(estContainer.querySelector('.text-fg')?.textContent).toContain('直接切换首轮约')
  expect(estContainer.textContent).toMatch(/当前上下文约 [\d,]+ tokens/)
  expect(estContainer.textContent).not.toContain('万字')

  const riskQuote = {
    ...estimateQuote,
    mode: 'risk' as const,
    contextTokens: null,
    targetCost: null,
    currentCost: null,
    targetUnitPrice: {
      input: '10',
      output: '30',
      cacheRead: '1',
      cacheWrite: '12.5',
    },
  }
  const { container: riskContainer } = render(<ModelSwitchCostSummary quote={riskQuote} />)
  expect(riskContainer.querySelector('.text-foreground')).toBeNull()
  expect(riskContainer.querySelector('.text-fg')?.textContent).toBe('无法预估本轮费用')
  expect(riskContainer.textContent).not.toContain('缓存读')
  expect(riskContainer.textContent).not.toContain('tokens')

  cleanup()
  setDeveloperModeEnabled(true)
  const { container: devRiskContainer } = render(<ModelSwitchCostSummary quote={riskQuote} />)
  expect(devRiskContainer.textContent).toContain('缓存读')
  expect(devRiskContainer.textContent).toContain('tokens')
})
