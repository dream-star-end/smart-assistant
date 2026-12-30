import { useState } from 'react'
import type { ServiceTier } from '@openclaude/protocol/browser'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { api, ApiError } from '../lib/api'
import { createMemoryAuthSession } from '../lib/authSession'
import { readSessionServiceTier, writeSessionServiceTier } from '../lib/sessionServiceTier'
import {
  hasPendingSwarmDefaultFallback,
  readDefaultSwarmMode,
  readSessionSwarmMode,
  writeSessionSwarmMode,
} from '../lib/sessionSwarmMode'
import { useSessionEngineOptions } from './useSessionEngineOptions'
import { EMPTY_COLLAB_UI, type CollaborationConfigDoc, type CollabMode, type CollabUiState } from '../lib/collaborationConfig'
import type { ExpertTeamPreset } from '../lib/expertCatalog'
import type { AuthorizeSwitch } from '../lib/modelSwitchCostTypes'
import type { PublicModel, Session } from '../lib/types'
import type { UseChatSocket } from './useChatSocket'
import { useComposerSend, type ComposerSendInput } from './useComposerSend'
import { useSessionList, type UseSessionListOptions } from './useSessionList'
import {
  useSessionModelAndCollab,
  type SessionModelAndCollabInput,
} from './useSessionModelAndCollab'
import { isModelSwitchQuoting } from './sessionModelSwitchHelpers'

const doc = (mode: CollabMode, rev: number): CollaborationConfigDoc => ({
  rev,
  defaultMode: 'solo',
  defaultAdvisorModel: null,
  session: { mode, advisorModel: null, configVersion: `v${rev}:${mode}`, source: 'session' },
})
function setup() {
  const input = {
    activeId: 'own',
    modelId: undefined,
    auth: createMemoryAuthSession(() => {}, 'fixture'),
    agent: { id: 'main', name: 'Main', description: '' },
    demo: false,
    models: [],
    modelPrefs: {},
    modelSwitchPreparing: false,
    sessions: [],
    confirmDialog: vi.fn(),
    handleNew: vi.fn(),
    queueModelPatch: vi.fn(),
    resetSessionList: vi.fn(),
    sessionsResetRef: { current: vi.fn() },
    setModelId: vi.fn(),
    setModelSwitchPreparing: vi.fn(),
    setSessions: vi.fn(),
    sockRef: { current: null },
    toast: vi.fn(),
  } as SessionModelAndCollabInput
  const hook = renderHook((props) => useSessionModelAndCollab(props), { initialProps: input })
  return { ...hook, input }
}
afterEach(() => vi.restoreAllMocks())

test.each(['solo', 'team'] as const)(
  '409 retries the clicked %s once against the fresh revision',
  async (mode) => {
    vi.spyOn(api, 'getCollaborationConfig')
      .mockResolvedValueOnce(doc('team', 1))
      .mockResolvedValueOnce(doc(mode === 'solo' ? 'team' : 'solo', 2))
    const put = vi
      .spyOn(api, 'putCollaborationConfig')
      .mockRejectedValueOnce(new ApiError({ status: 409, message: 'conflict' }))
      .mockResolvedValueOnce(doc(mode, 3))
    const f = setup()
    await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
    await act(() => f.result.current.persistCollab(mode, { asDefault: true }))
    expect(put).toHaveBeenCalledTimes(2)
    expect(put.mock.calls.map((call) => call[1])).toEqual([
      { sessionId: 'own', mode, advisorModel: null, expectedRev: 1, asDefault: true },
      { sessionId: 'own', mode, advisorModel: null, expectedRev: 2, asDefault: true },
    ])
    expect(f.result.current.collabUi.configVersion).toBe(`v3:${mode}`)
    expect(f.result.current.collabSaveError).toBeNull()
    expect(f.input.toast).not.toHaveBeenCalled()
  },
)

test('a second conflict is bounded and keeps the clicked solo choice', async () => {
  vi.spyOn(api, 'getCollaborationConfig')
    .mockResolvedValueOnce(doc('team', 1))
    .mockResolvedValueOnce(doc('team', 2))
  const put = vi
    .spyOn(api, 'putCollaborationConfig')
    .mockRejectedValue(new ApiError({ status: 409, message: '配置冲突' }))
  const f = setup()
  await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
  await act(() => f.result.current.persistCollab('solo'))
  expect(put).toHaveBeenCalledTimes(2)
  expect(f.result.current.collabMode).toBe('solo')
  expect(f.result.current.collabSaveError).toBeTruthy()
})

test('a newer click fences the old conflict reread before it can retry', async () => {
  let resolve!: (value: CollaborationConfigDoc) => void
  const get = vi
    .spyOn(api, 'getCollaborationConfig')
    .mockResolvedValueOnce(doc('team', 1))
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done
        }),
    )
  const put = vi
    .spyOn(api, 'putCollaborationConfig')
    .mockRejectedValueOnce(new ApiError({ status: 409, message: 'conflict' }))
    .mockResolvedValueOnce(doc('team', 3))
  const f = setup()
  await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
  let pending!: Promise<void>
  act(() => {
    pending = f.result.current.persistCollab('solo')
  })
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2))
  await act(() => f.result.current.persistCollab('team'))
  await act(async () => {
    resolve(doc('solo', 2))
    await pending
  })
  expect(put).toHaveBeenCalledTimes(2)
  expect(f.result.current.collabUi.configVersion).toBe('v3:team')
})


test('leaving team skips model-switch consent so「关闭团队模式」cannot abort to Astra (OCV5-623)', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('team', 1))
  const put = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue(doc('solo', 2))
  const authorizeSwitch = vi.fn(async (_input: Parameters<AuthorizeSwitch>[0], _opts?: Parameters<AuthorizeSwitch>[1]) => null)
  const f = setup()
  f.rerender({
    ...f.input,
    modelId: 'gpt-6.1-sol',
    authorizeSwitch,
    sessions: [{ id: 'own', title: 't', ownerUserId: 'u', updatedAt: '', messageCount: 1 }],
  } as SessionModelAndCollabInput)
  await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
  expect(f.result.current.collabMode).toBe('team')
  await act(() => f.result.current.setTeamMode(false))
  expect(authorizeSwitch).not.toHaveBeenCalled()
  expect(put).toHaveBeenCalledTimes(1)
  expect(put.mock.calls[0][1]).toMatchObject({ sessionId: 'own', mode: 'solo' })
  expect(f.result.current.collabMode).toBe('solo')
  expect(f.result.current.teamMode).toBe(false)
})

test('entering team still asks model-switch consent (OCV5-623)', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const put = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue(doc('team', 2))
  const authorizeSwitch = vi.fn(async (_input: Parameters<AuthorizeSwitch>[0], _opts?: Parameters<AuthorizeSwitch>[1]) => null)
  const f = setup()
  f.rerender({
    ...f.input,
    modelId: 'gpt-6.1-sol',
    authorizeSwitch,
    sessions: [{ id: 'own', title: 't', ownerUserId: 'u', updatedAt: '', messageCount: 1 }],
  } as SessionModelAndCollabInput)
  await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
  await act(() => f.result.current.setTeamMode(true))
  expect(authorizeSwitch).toHaveBeenCalledTimes(1)
  expect(authorizeSwitch.mock.calls[0][0]).toMatchObject({ teamMode: true, targetModel: 'gpt-6.1-sol' })
  expect(put).not.toHaveBeenCalled()
  expect(f.result.current.collabMode).toBe('solo')
})

test('roundtable handoff only applies the swarm draft after the actual model and mode are authorized', async () => {
  const source = 'MiniMax-M4'
  const target = 'antigravity-gemini-4-neon'
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('team', 1))
  const put = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue(doc('swarm', 2))
  const authorizeSwitch = vi.fn<AuthorizeSwitch>()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ requestId: 'accepted', choice: true })
  const f = setup()
  f.rerender({
    ...f.input,
    modelId: source,
    models: [
      { id: source, display_name: source, engine: 'ccb' },
      { id: target, display_name: target, engine: 'antigravity' },
    ],
    authorizeSwitch,
    getSwitchOptions: () => ({ teamMode: true, collabMode: 'team' }),
  })
  await waitFor(() => expect(f.result.current.collabMode).toBe('team'))
  const onApplied = vi.fn()
  const handoff = () => f.result.current.persistCollab('swarm', { swarmModelId: target, onApplied })

  await act(handoff)
  expect(authorizeSwitch.mock.calls[0]?.[0]).toMatchObject({ targetModel: target, teamMode: false, collabMode: 'swarm' })
  expect(put).not.toHaveBeenCalled()
  expect(f.input.queueModelPatch).not.toHaveBeenCalled()
  expect(onApplied).not.toHaveBeenCalled()
  expect(f.result.current.collabMode).toBe('team')

  await act(handoff)
  expect(authorizeSwitch).toHaveBeenCalledTimes(2)
  expect(f.input.queueModelPatch).toHaveBeenCalledWith('own', target)
  expect(put.mock.calls[0]?.[1]).toMatchObject({ sessionId: 'own', mode: 'swarm' })
  expect(onApplied).toHaveBeenCalledTimes(1)
  expect(f.result.current.collabMode).toBe('swarm')
})

test('new session (activeId=undefined) defaults to the last actually used session model (U3)', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const setModelId = vi.fn()
  const models = [
    { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' },
    { id: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol' },
    { id: 'MiniMax-M3', display_name: 'MiniMax M3' },
  ]
  const sessions = [
    { id: 's-used', title: 'Used', ownerUserId: 'u', updatedAt: '2026-10-30T01:00:00Z', lastAt: 2_000, messageCount: 3, modelId: 'gpt-5.6-sol' },
    { id: 's-old', title: 'Old', ownerUserId: 'u', updatedAt: '2026-10-29T01:00:00Z', lastAt: 1_000, messageCount: 2, modelId: 'deepseek-v4-flash' },
  ]
  const f = setup()
  f.rerender({
    ...f.input,
    activeId: 's-used',
    models,
    sessions,
    setModelId,
  } as SessionModelAndCollabInput)
  expect(setModelId).toHaveBeenLastCalledWith('gpt-5.6-sol')

  setModelId.mockClear()
  f.rerender({
    ...f.input,
    activeId: undefined,
    models,
    sessions,
    setModelId,
  } as SessionModelAndCollabInput)
  expect(setModelId).toHaveBeenLastCalledWith('gpt-5.6-sol')
})

test('explicit draft model pick is preserved across late session list refreshes until new draft or explicit default_model change (U3)', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const setModelId = vi.fn()
  const models = [
    { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' },
    { id: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol' },
    { id: 'MiniMax-M3', display_name: 'MiniMax M3' },
  ]
  const f = setup()
  f.rerender({
    ...f.input,
    activeId: undefined,
    models,
    sessions: [],
    setModelId,
  } as SessionModelAndCollabInput)
  expect(setModelId).toHaveBeenLastCalledWith('deepseek-v4-flash')

  await act(() => f.result.current.selectModel('MiniMax-M3'))
  expect(setModelId).toHaveBeenLastCalledWith('MiniMax-M3')

  setModelId.mockClear()
  // 迟到的 listSessions 带回上次会话模型时,不覆盖用户在当前空白草稿的显式选择
  f.rerender({
    ...f.input,
    activeId: undefined,
    models,
    modelId: 'MiniMax-M3',
    sessions: [
      { id: 's-used', title: 'Used', ownerUserId: 'u', updatedAt: '2026-10-30T01:00:00Z', lastAt: 2_000, messageCount: 2, modelId: 'gpt-5.6-sol' },
    ],
    setModelId,
  } as SessionModelAndCollabInput)
  expect(setModelId).not.toHaveBeenCalled()

  // 用户在设置里显式修改默认模型(带 default_model_updated_at)则更新当前草稿
  f.rerender({
    ...f.input,
    activeId: undefined,
    models,
    modelId: 'MiniMax-M3',
    modelPrefs: { default_model: 'deepseek-v4-flash', default_model_updated_at: 5_000 },
    sessions: [
      { id: 's-used', title: 'Used', ownerUserId: 'u', updatedAt: '2026-10-30T01:00:00Z', lastAt: 2_000, messageCount: 2, modelId: 'gpt-5.6-sol' },
    ],
    setModelId,
  } as SessionModelAndCollabInput)
  expect(setModelId).toHaveBeenLastCalledWith('deepseek-v4-flash')
})

test('send model A shares queueModelPatch single-flight queue and cannot overwrite subsequent explicit model B selection (#1278)', async () => {
  const SID = 'webu3race001'
  const A = 'deepseek-v4-flash'
  const B = 'glm-5.2'
  const C = 'MiniMax-M3'
  const models = [A, B, C].map((id) => ({ id, display_name: id }))
  const agent = { id: 'main', name: 'Main', description: '' }
  const noop = () => {}
  const auth = createMemoryAuthSession(noop, 'fixture')
  const authRef = { current: auth }

  let serverModel: string | undefined = A
  let serverVersion = 1000
  const patches: Array<{ modelId: string; finish: () => void }> = []
  vi.spyOn(api, 'patchSessionModel').mockImplementation((_auth, _id, modelId) =>
    new Promise((resolve) =>
      patches.push({
        modelId,
        finish() {
          serverModel = modelId
          resolve({ ok: true, updatedAt: ++serverVersion })
        },
      }),
    ),
  )
  vi.spyOn(api, 'patchSessionTitle').mockResolvedValue({ ok: true, updatedAt: 1000 })
  const socket = {
    getMessages: () => [],
    getSession: () => ({ id: SID }),
    ensureSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionModel: vi.fn(),
    send: vi.fn(async () => true),
  }
  const sockRef = { current: socket } as unknown as ComposerSendInput['sockRef']
  const f = renderHook(() => {
    const list = useSessionList({
      demo: false,
      auth: null,
      authSession: auth,
      user: null,
      agentId: 'main',
      sockRef,
      confirmDialog: async () => false,
      promptText: async () => null,
      clearChatError: noop,
      onNewSessionReset: noop,
      onActiveSessionDeleted: noop,
    } as UseSessionListOptions)
    const [modelId, setModelId] = useState<string | undefined>(A)
    const collab = useSessionModelAndCollab({
      activeId: SID,
      modelId,
      setModelId,
      auth: null,
      agent,
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: list.sessions,
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: list.queueModelPatch,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelSwitchPreparing: noop,
      setSessions: list.setSessions,
      sockRef,
      toast: noop,
    } as SessionModelAndCollabInput)
    const composer = useComposerSend({
      activeId: SID,
      agent,
      auth,
      authRef,
      demo: false,
      boardOpen: false,
      collabAsDefault: false,
      collabEpochRef: { current: 0 },
      collabUi: { ...EMPTY_COLLAB_UI },
      contextTier: '300k',
      draftProjectId: null,
      draftProjectRef: { current: null },
      draftSessionId: SID,
      modelId,
      models,
      newSessionInProject: noop,
      preferenceEffort: undefined,
      projectHome: null,
      promoteDraftCollab: noop,
      publicCfg: null,
      queueModelPatch: list.queueModelPatch,
      selectedSessionIdRef: { current: SID },
      sendImplicitRatingRef: { current: null },
      serviceTier: null,
      sessionEffort: undefined,
      sessions: list.sessions,
      setActiveId: noop,
      setBoardOpen: noop,
      setBusy: noop,
      setChatError: noop,
      applyCollabDoc: noop,
      setCollabSaveError: noop,
      setCollabUi: noop,
      setDraftProject: noop,
      setImageAnnotationSource: noop,
      setMessages: noop,
      setSessions: list.setSessions,
      setStreamText: noop,
      sockRef,
      stopPreparing: noop,
      stopRef: { current: false },
      toast: noop,
      user: { id: 'u', displayName: 'U', roles: ['user'] },
    } as ComposerSendInput)
    return { list, collab, composer, modelId }
  })

  act(() =>
    f.result.current.list.setSessions([
      {
        id: SID,
        title: 'Materialized Goal draft',
        ownerUserId: 'u',
        // A row with no saved choice still needs its first model initialization.
        updatedAt: new Date(1000).toISOString(),
        messageCount: 0,
      },
    ]),
  )
  await act(async () => {
    expect(await f.result.current.composer.send('hello')).toBe(true)
  })
  expect(patches.map((p) => p.modelId)).toEqual([A])

  await act(async () => {
    await f.result.current.collab.selectModel(B)
  })
  expect(f.result.current.modelId).toBe(B)
  // Single-flight queue holds B in pending while A is still in-flight, preventing out-of-order DB commits.
  expect(patches.map((p) => p.modelId)).toEqual([A])

  await act(async () => {
    patches[0]!.finish()
  })
  await waitFor(() => expect(patches.map((p) => p.modelId)).toEqual([A, B]))

  await act(async () => {
    patches[1]!.finish()
  })
  expect(f.result.current.list.sessions.find((s) => s.id === SID)?.modelId).toBe(B)
  expect(serverModel).toBe(B)
  // Another device has just changed an empty row. Sending with local B must not republish it.
  serverModel = C
  await act(async () => { expect(await f.result.current.composer.send('again')).toBe(true) })
  expect(patches.map((p) => p.modelId)).toEqual([A, B])
  expect(serverModel).toBe(C)
})

test('explicit default preference change resets draft pick even when resolved default ID stays equal (#1278)', async () => {
  const SID = 'webu3race001'
  const A = 'deepseek-v4-flash'
  const B = 'glm-5.2'
  const C = 'MiniMax-M3'
  const models = [A, B, C].map((id) => ({ id, display_name: id }))
  const agent = { id: 'main', name: 'Main', description: '' }
  const noop = () => {}

  const modelPrefsBefore = { default_model: B, default_model_updated_at: 100 }
  const history = [
    {
      id: SID,
      title: 'Previous use',
      ownerUserId: 'u',
      updatedAt: new Date(200).toISOString(),
      lastAt: 200,
      messageCount: 2,
      modelId: B,
    },
  ]
  const setModelId = vi.fn()
  const input = {
    activeId: undefined,
    modelId: B,
    auth: null,
    agent,
    demo: false,
    models,
    modelPrefs: modelPrefsBefore,
    sessions: history,
    modelSwitchPreparing: false,
    confirmDialog: async () => true,
    handleNew: noop,
    queueModelPatch: noop,
    resetSessionList: noop,
    sessionsResetRef: { current: noop },
    setModelId,
    setModelSwitchPreparing: noop,
    setSessions: noop,
    sockRef: { current: null },
    toast: noop,
  } as SessionModelAndCollabInput
  const f = renderHook((props) => useSessionModelAndCollab(props), { initialProps: input })
  expect(setModelId).toHaveBeenLastCalledWith(B)

  await act(async () => {
    await f.result.current.selectModel(C)
  })
  expect(setModelId).toHaveBeenLastCalledWith(C)
  setModelId.mockClear()

  // Explicitly reselecting default model B keeps resolved newSessionDefaultModel === B,
  // but must still re-run the empty-draft effect and reset the draft selection C -> B.
  f.rerender({
    ...input,
    modelId: C,
    modelPrefs: { default_model: B, default_model_updated_at: 300 },
  })
  await waitFor(() => expect(setModelId).toHaveBeenLastCalledWith(B))
})

test("new solo draft send dispatches immediately before ensureServerSession and putCollaborationConfig finish (OCV5-737)", async () => {
  const DRAFT = "webdraft737"
  const MODEL = "glm-5.2"
  const models: PublicModel[] = [{ id: MODEL, display_name: MODEL, engine: "ccb" }]
  const agent = { id: "main", name: "Main", description: "" }
  const noop = () => {}
  const auth = createMemoryAuthSession(() => {}, "test-token")
  let finishEnsure!: (ok: boolean) => void
  const ensureServerSession = vi.fn(
    () => new Promise<boolean>((resolve) => { finishEnsure = resolve }),
  )
  const send = vi.fn(async () => true)
  const putCollab = vi.spyOn(api, "putCollaborationConfig").mockResolvedValue({
    rev: 7,
    defaultMode: "solo",
    defaultAdvisorModel: "gpt-6-astra",
    session: { mode: "solo", advisorModel: null, configVersion: "v1:solo:", source: "session" },
    advisorModels: [],
    advisorConsultParents: ["ccb"],
    advisorConsultAllowed: true,
    parentEngine: "ccb",
  })
  const selectedSessionIdRef: { current: string | undefined } = { current: undefined }
  const setActiveId = vi.fn((next: React.SetStateAction<string | undefined>) => {
    selectedSessionIdRef.current = typeof next === "function" ? next(selectedSessionIdRef.current) : next
  })
  const sockRef = {
    current: {
      ensureSession: noop,
      ensureServerSession,
      getMessages: () => [],
      getSession: () => ({ id: DRAFT }),
      renameSession: noop,
      send,
      setSessionModel: noop,
    },
  } as unknown as React.RefObject<UseChatSocket | null>

  const f = renderHook(() => {
    const [activeId, setActiveState] = useState<string | undefined>(undefined)
    const [modelId, setModelId] = useState<string | undefined>(MODEL)
    const [sessions, setSessions] = useState<Session[]>([])
    const collab = useSessionModelAndCollab({
      activeId,
      agent,
      auth,
      confirmDialog: async () => true,
      demo: false,
      handleNew: noop,
      modelId,
      modelPrefs: {},
      modelSwitchPreparing: false,
      models,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessions,
      sessionsResetRef: { current: noop },
      setModelId,
      setModelSwitchPreparing: noop,
      setSessions,
      sockRef,
      toast: noop,
    })
    const composer = useComposerSend({
      activeId,
      agent,
      applyCollabDoc: collab.applyCollabDoc,
      auth,
      authRef: { current: auth },
      boardOpen: false,
      collabAsDefault: collab.collabAsDefault,
      collabEpochRef: collab.collabEpochRef,
      collabUi: collab.collabUi,
      contextTier: "300k",
      demo: false,
      draftProjectId: null,
      draftProjectRef: { current: null },
      draftSessionId: DRAFT,
      modelId,
      models,
      newSessionInProject: noop,
      preferenceEffort: undefined,
      projectHome: null,
      promoteDraftCollab: collab.promoteDraftCollab,
      publicCfg: null,
      queueModelPatch: noop,
      selectedSessionIdRef,
      sendImplicitRatingRef: { current: null },
      serviceTier: null,
      sessionEffort: undefined,
      sessions,
      setActiveId: (next) => {
        setActiveId(next)
        setActiveState(next)
      },
      setBoardOpen: noop,
      setBusy: noop,
      setChatError: noop,
      setCollabSaveError: collab.setCollabSaveError,
      setCollabUi: collab.setCollabUi,
      setDraftProject: noop,
      setImageAnnotationSource: noop,
      setMessages: noop,
      setSessions,
      setStreamText: noop,
      sockRef,
      stopPreparing: noop,
      stopRef: { current: false },
      toast: noop,
      user: { id: "u", displayName: "U", roles: ["user"] },
    })
    return { collab, composer }
  })

  await act(async () => {
    expect(await f.result.current.composer.send("instant first turn")).toBe(true)
  })
  expect(send).toHaveBeenCalledTimes(1)
  expect(setActiveId).toHaveBeenCalledWith(DRAFT)
  expect(ensureServerSession).toHaveBeenCalledTimes(1)
  expect(putCollab).not.toHaveBeenCalled()

  await act(async () => {
    finishEnsure(true)
  })
  await waitFor(() => expect(putCollab).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(f.result.current.collab.collabUi.rev).toBe(7))
})

test('OCV5-798: Sol ultrafast -> Astra -> Sol clears stored serviceTier on commit (and keeps on cancel)', async () => {
  localStorage.clear()
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  let confirmReply = false
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const agent = { id: 'main', name: 'Main', description: '' }
  const models: PublicModel[] = [
    { id: 'gpt-6.2-sol', display_name: 'Sol', engine: 'codex' },
    { id: 'gpt-6.2-astra', display_name: 'Astra', engine: 'codex' },
  ]
  const modelPrefs = {}
  const noop = () => {}
  const sessionsResetRef = { current: noop }
  const sockRef = { current: { setSessionModel: vi.fn(), getMessages: () => [] } as unknown as UseChatSocket }
  const authorizeSwitch: AuthorizeSwitch = async (req) =>
    confirmReply ? { requestId: req.requestId, choice: true } : null
  const confirmDialog = vi.fn(async () => confirmReply)
  const f = renderHook(() => {
    const [modelId, setModelId] = useState<string | undefined>('gpt-6.2-sol')
    const [sessions, setSessions] = useState<Session[]>([
      { id: 'own', title: 'S', ownerUserId: 'u', updatedAt: '2026-11-18T00:00:00Z', messageCount: 1, modelId: 'gpt-6.2-sol' },
    ])
    const { serviceTier, setServiceTier } = useSessionEngineOptions('own')
    const collab = useSessionModelAndCollab({
      activeId: 'own',
      authorizeSwitch,
      modelId,
      auth,
      agent,
      demo: false,
      models,
      modelPrefs,
      modelSwitchPreparing: false,
      sessions,
      confirmDialog,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef,
      serviceTier,
      setServiceTier,
      setModelId,
      setModelSwitchPreparing: noop,
      setSessions,
      sockRef,
      toast: noop,
    })
    return { modelId, serviceTier, setServiceTier, collab }
  })
  // Select Ultrafast AFTER mount (verifies selectModel does not capture stale Standard state).
  expect(f.result.current.serviceTier).toBeNull()
  act(() => {
    f.result.current.setServiceTier('ultrafast')
  })
  expect(f.result.current.serviceTier).toBe('ultrafast')
  expect(readSessionServiceTier('own')).toBe('ultrafast')
  // Cancelled switch must keep ultrafast.
  confirmReply = false
  await act(async () => {
    await f.result.current.collab.selectModel('gpt-6.2-astra')
  })
  expect(f.result.current.modelId).toBe('gpt-6.2-sol')
  expect(f.result.current.serviceTier).toBe('ultrafast')
  expect(readSessionServiceTier('own')).toBe('ultrafast')

  // Confirmed switch Sol -> Astra drops ultrafast in both state and storage; switching back stays Standard.
  confirmReply = true
  await act(async () => {
    await f.result.current.collab.selectModel('gpt-6.2-astra')
  })
  expect(f.result.current.modelId).toBe('gpt-6.2-astra')
  expect(f.result.current.serviceTier).toBeNull()
  expect(readSessionServiceTier('own')).toBeNull()

  await act(async () => {
    await f.result.current.collab.selectModel('gpt-6.2-sol')
  })
  expect(f.result.current.modelId).toBe('gpt-6.2-sol')
  expect(f.result.current.serviceTier).toBeNull()
  expect(readSessionServiceTier('own')).toBeNull()
  localStorage.clear()
})

test('OCV5-798: draft Astra session with stale ultrafast normalizes persisted tier to null and clamps advisor no-write on send', async () => {
  localStorage.clear()
  const DRAFT = '11111111-1111-4111-8111-111111111112'
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue({
    rev: 1,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'advisor', advisorModel: 'gpt-6.2-astra', configVersion: 'v1:advisor', source: 'session' },
  })
  const send = vi.fn().mockResolvedValue(true)
  const ensureServerSession = vi.fn().mockResolvedValue(true)
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const authRef = { current: auth }
  const agent = { id: 'main', name: 'Main', description: '' }
  const models: PublicModel[] = [{ id: 'gpt-6.2-astra', display_name: 'Astra', engine: 'codex' }]
  const modelPrefs = {}
  const noop = () => {}
  const sessionsResetRef = { current: noop }
  const draftProjectRef = { current: null }
  const selectedSessionIdRef = { current: undefined }
  const sendImplicitRatingRef = { current: null }
  const sendScrollRef = { current: null }
  const stopRef = { current: false }
  const publicCfg = { auth: true } as never
  const user = { id: 'u', displayName: 'U', roles: ['user'] }
  const advisorCollabUi: CollabUiState = {
    ...EMPTY_COLLAB_UI,
    mode: 'advisor',
    advisorModel: 'gpt-6.2-astra',
    configVersion: 'v1',
    rev: 1,
    source: 'session',
  }
  const sockRef = {
    current: {
      send,
      ensureSession: noop,
      setSessionModel: noop,
      ensureServerSession,
      getMessages: () => [],
    } as unknown as UseChatSocket,
  }
  const confirmDialog = async () => true
  const runDraftSend = async (tier: ServiceTier | null, prompt: string) => {
    localStorage.clear()
    send.mockClear()
    const f = renderHook(() => {
      const [activeId, setActiveId] = useState<string | undefined>(undefined)
      const [sessions, setSessions] = useState<Session[]>([])
      const collab = useSessionModelAndCollab({
        activeId,
        modelId: 'gpt-6.2-astra',
        auth,
        agent,
        demo: false,
        models,
        modelPrefs,
        modelSwitchPreparing: false,
        sessions,
        confirmDialog,
        handleNew: noop,
        queueModelPatch: noop,
        resetSessionList: noop,
        sessionsResetRef,
        setModelId: noop,
        setModelSwitchPreparing: noop,
        setSessions,
        sockRef,
        toast: noop,
      })
      const composer = useComposerSend({
        activeId,
        agent,
        applyCollabDoc: collab.applyCollabDoc,
        auth,
        authRef,
        boardOpen: false,
        collabAsDefault: collab.collabAsDefault,
        collabEpochRef: collab.collabEpochRef,
        collabUi: advisorCollabUi,
        promoteDraftCollab: collab.promoteDraftCollab,
        contextTier: '300k',
        demo: false,
        draftProjectId: null,
        draftProjectRef,
        draftSessionId: DRAFT,
        modelId: 'gpt-6.2-astra',
        models,
        newSessionInProject: noop,
        preferenceEffort: undefined,
        projectHome: null,
        publicCfg,
        queueModelPatch: noop,
        selectedSessionIdRef,
        sendImplicitRatingRef,
        sendScrollRef,
        serviceTier: tier,
        sessionEffort: undefined,
        sessions,
        setActiveId,
        setBoardOpen: noop,
        setBusy: noop,
        setChatError: noop,
        setCollabSaveError: collab.setCollabSaveError,
        setCollabUi: collab.setCollabUi,
        setDraftProject: noop,
        setImageAnnotationSource: noop,
        setMessages: noop,
        setSessions,
        setStreamText: noop,
        sockRef,
        stopPreparing: noop,
        stopRef,
        toast: noop,
        user,
      })
      return { composer }
    })
    await act(async () => {
      expect(await f.result.current.composer.send(prompt)).toBe(true)
    })
    expect(send).toHaveBeenCalledTimes(1)
    return send.mock.calls[0]?.[0]
  }
  const staleCall = await runDraftSend('ultrafast', '不要修改任何文件')
  expect(readSessionServiceTier(DRAFT)).toBeNull()
  expect(staleCall?.serviceTier).toBeUndefined()

  const clampedFastCall = await runDraftSend('fast', '不要修改任何文件')
  expect(clampedFastCall?.serviceTier).toBeUndefined()

  const editFastCall = await runDraftSend('fast', '帮我直接修改 README.md')
  expect(editFastCall?.serviceTier).toBe('fast')
  localStorage.clear()
})

test('OCV5-843: switching from Antigravity to non-Antigravity auto-disables swarm with merged toast (and keeps on cancel or AG->AG)', async () => {
  localStorage.clear()
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const agent = { id: 'main', name: 'Main', description: '' }
  const models: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
    { id: 'antigravity-claude-opus-5.5', display_name: 'Claude Opus 5.5', engine: 'antigravity' },
    { id: 'gpt-6.2-astra', display_name: 'Astra', engine: 'codex' },
  ]
  const toast = vi.fn()
  const onAutoDisableSwarm = vi.fn()
  const noop = () => {}
  const sockRef = { current: { setSessionModel: vi.fn(), getMessages: () => [] } as unknown as UseChatSocket }
  let confirmReply = false
  const authorizeSwitch: AuthorizeSwitch = async (req) =>
    confirmReply ? { requestId: req.requestId, choice: true } : null

  const f = renderHook(
    ({ modelId, swarmMode, swarmRunning }: { modelId: string; swarmMode: boolean; swarmRunning: boolean }) =>
      useSessionModelAndCollab({
        activeId: 'own',
        authorizeSwitch,
        modelId,
        auth,
        agent,
        demo: false,
        models,
        modelPrefs: {},
        modelSwitchPreparing: false,
        sessions: [{ id: 'own', title: 'S', ownerUserId: 'u', updatedAt: '', messageCount: 1, modelId }],
        confirmDialog: vi.fn(async () => confirmReply),
        handleNew: noop,
        queueModelPatch: noop,
        resetSessionList: noop,
        sessionsResetRef: { current: noop },
        swarmMode,
        swarmRunning,
        onAutoDisableSwarm,
        setModelId: noop,
        setModelSwitchPreparing: noop,
        setSessions: noop,
        sockRef,
        toast,
      }),
    { initialProps: { modelId: 'antigravity-gemini-4-neon', swarmMode: true, swarmRunning: false } },
  )

  // Cancelled switch must NOT disable swarm
  confirmReply = false
  await act(async () => {
    await f.result.current.selectModel('gpt-6.2-astra')
  })
  expect(onAutoDisableSwarm).not.toHaveBeenCalled()
  expect(toast).not.toHaveBeenCalled()

  // Antigravity -> Antigravity keeps swarm enabled
  confirmReply = true
  await act(async () => {
    await f.result.current.selectModel('antigravity-claude-opus-5.5')
  })
  expect(onAutoDisableSwarm).not.toHaveBeenCalled()
  expect(toast).toHaveBeenLastCalledWith('已切换到 Claude Opus 5.5', 'success')

  // Antigravity -> non-Antigravity auto-disables swarm with merged toast
  await act(async () => {
    await f.result.current.selectModel('gpt-6.2-astra')
  })
  expect(onAutoDisableSwarm).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenLastCalledWith('已切换到 Astra（已自动关闭蜂群模式）', 'success')

  // When a swarm is actively running, toast notes background continuation
  onAutoDisableSwarm.mockClear()
  f.rerender({ modelId: 'antigravity-gemini-4-neon', swarmMode: true, swarmRunning: true })
  await act(async () => {
    await f.result.current.selectModel('gpt-6.2-astra')
  })
  expect(onAutoDisableSwarm).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenLastCalledWith(
    '已切换到 Astra（当前蜂群仍在后台运行，新消息将以单人模式发送）',
    'success',
  )

  // Fallback without onAutoDisableSwarm writes false directly to sessionSwarmMode
  writeSessionSwarmMode('own', true)
  const fallback = renderHook(() =>
    useSessionModelAndCollab({
      activeId: 'own',
      modelId: 'antigravity-gemini-4-neon',
      auth,
      agent,
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [{ id: 'own', title: 'S', ownerUserId: 'u', updatedAt: '', messageCount: 0, modelId: 'antigravity-gemini-4-neon' }],
      confirmDialog: vi.fn(async () => true),
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      swarmMode: true,
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef,
      toast: noop,
    }),
  )
  await act(async () => {
    await fallback.result.current.selectModel('gpt-6.2-astra')
  })
  expect(readSessionSwarmMode('own')).toBe(false)
  localStorage.clear()
})

test('OCV5-1053: non-main expert persists and sends team/swarm collabMode and falls back cleanly on non-Antigravity model', async () => {
  localStorage.clear()
  const DRAFT = '11111111-1111-4111-8111-111111111199'
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockImplementation(async (_auth, body) => ({
    rev: 2,
    defaultMode: body.asDefault ? body.mode : 'solo',
    defaultAdvisorModel: null,
    session: { mode: body.mode, advisorModel: null, configVersion: `v1:${body.mode}:`, source: 'session' },
  }))
  const send = vi.fn().mockResolvedValue(true)
  const ensureServerSession = vi.fn().mockResolvedValue(true)
  const toast = vi.fn()
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const authRef = { current: auth }
  const researchAgent = { id: 'research-assistant', name: '科研助手', description: '文献调研' }
  const models: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
    { id: 'glm-5.2', display_name: 'GLM-5.2', engine: 'ccb' },
  ]
  const noop = () => {}
  const sockRef = {
    current: {
      send,
      ensureSession: noop,
      setSessionModel: noop,
      ensureServerSession,
      getMessages: () => [],
    } as unknown as UseChatSocket,
  }

  const f = renderHook(
    ({ modelId, collabUi }: { modelId: string; collabUi: CollabUiState }) => {
      const [activeId, setActiveId] = useState<string | undefined>(undefined)
      const [sessions, setSessions] = useState<Session[]>([])
      const collab = useSessionModelAndCollab({
        activeId,
        modelId,
        auth,
        agent: researchAgent,
        demo: false,
        models,
        modelPrefs: {},
        modelSwitchPreparing: false,
        sessions,
        confirmDialog: async () => true,
        handleNew: noop,
        queueModelPatch: noop,
        resetSessionList: noop,
        sessionsResetRef: { current: noop },
        setModelId: noop,
        setModelSwitchPreparing: noop,
        setSessions,
        sockRef,
        toast,
      })
      const composer = useComposerSend({
        activeId,
        agent: researchAgent,
        applyCollabDoc: collab.applyCollabDoc,
        auth,
        authRef,
        boardOpen: false,
        collabAsDefault: collab.collabAsDefault,
        collabEpochRef: collab.collabEpochRef,
        collabUi,
        promoteDraftCollab: collab.promoteDraftCollab,
        contextTier: '300k',
        demo: false,
        draftProjectId: null,
        draftProjectRef: { current: null },
        draftSessionId: DRAFT,
        modelId,
        models,
        newSessionInProject: noop,
        preferenceEffort: undefined,
        projectHome: null,
        publicCfg: { auth: true } as never,
        queueModelPatch: noop,
        selectedSessionIdRef: { current: activeId },
        sendImplicitRatingRef: { current: null },
        sendScrollRef: { current: null },
        serviceTier: null,
        sessionEffort: undefined,
        sessions,
        setActiveId,
        setBoardOpen: noop,
        setBusy: noop,
        setChatError: noop,
        setCollabSaveError: collab.setCollabSaveError,
        setCollabUi: collab.setCollabUi,
        setDraftProject: noop,
        setImageAnnotationSource: noop,
        setMessages: noop,
        setSessions,
        setStreamText: noop,
        sockRef,
        stopPreparing: noop,
        stopRef: { current: false },
        toast,
        user: { id: 'u1', displayName: 'U', roles: ['user'] },
      })
      return { composer }
    },
    {
      initialProps: {
        modelId: 'antigravity-gemini-4-neon',
        collabUi: { ...EMPTY_COLLAB_UI, mode: 'swarm' as CollabMode, rev: 1, source: 'session' as const },
      },
    },
  )

  await act(async () => {
    expect(await f.result.current.composer.send('调研最新论文')).toBe(true)
  })
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      agentId: 'research-assistant',
      collabMode: 'swarm',
      swarmMode: true,
      teamMode: false,
    }),
  )
  await waitFor(() => expect(putCollab).toHaveBeenCalled())
  expect(putCollab.mock.calls[0]?.[1]).toMatchObject({ mode: 'swarm' })

  // Switch to non-Antigravity model while collabUi is still swarm -> gentle fallback to solo without blocking send
  send.mockClear()
  toast.mockClear()
  f.rerender({
    modelId: 'glm-5.2',
    collabUi: { ...EMPTY_COLLAB_UI, mode: 'swarm', rev: 2, source: 'session' },
  })
  await act(async () => {
    expect(await f.result.current.composer.send('继续分析')).toBe(true)
  })
  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      agentId: 'research-assistant',
      collabMode: 'solo',
      teamMode: false,
    }),
  )
  expect(send.mock.calls[0]?.[0]?.swarmMode).toBeUndefined()
  expect(toast).toHaveBeenCalledWith('当前模型暂不支持蜂群模式，本次已按单人模式发送', 'info')
  localStorage.clear()
})

test('OCV5-1053: legacy sessionSwarmMode=1 migrates once into /api/collaboration-config when server is default solo', async () => {
  localStorage.clear()
  writeSessionSwarmMode('legacy-s1', true)
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue({
    rev: 0,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'solo', advisorModel: null, configVersion: 'v1:solo:', source: 'default' },
  })
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue({
    rev: 1,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'swarm', advisorModel: null, configVersion: 'v1:swarm:', source: 'session' },
  })
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const f = renderHook(() =>
    useSessionModelAndCollab({
      activeId: 'legacy-s1',
      modelId: 'antigravity-gemini-4-neon',
      auth,
      agent: { id: 'main', name: 'Main', description: '' },
      demo: false,
      models: [{ id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' }],
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [{ id: 'legacy-s1', title: 'S', ownerUserId: 'u', updatedAt: '', messageCount: 1 }],
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef: { current: null },
      toast: noop,
    }),
  )
  await waitFor(() => expect(f.result.current.collabMode).toBe('swarm'))
  expect(putCollab).toHaveBeenCalledWith(
    auth,
    expect.objectContaining({ sessionId: 'legacy-s1', mode: 'swarm', expectedRev: 0 }),
  )
  expect(readSessionSwarmMode('legacy-s1')).toBeUndefined()
  localStorage.clear()
})

test('useComposerSend carries expertTeam and enables team/swarm collaboration without polluting collaboration config', async () => {
  const putCollabSpy = vi.spyOn(api, 'putCollaborationConfig')
  const sendSpy = vi.fn().mockResolvedValue(true)
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const models: PublicModel[] = [
    { id: 'glm-5.3-zai', display_name: 'GLM 5.3', engine: 'ccb' },
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
  ]
  const officeTeam = {
    id: 'team-office',
    name: '商业研报办公团',
    nickname: '商策精锐组',
    avatarUrl: '/assets/experts/team-office.webp',
    category: 'data-business' as const,
    description: '办公专家牵头协作',
    capabilities: ['行业洞察', '团队协作'],
    memberSlugs: ['office-assistant', 'research-assistant', 'general-assistant'],
    collabMode: 'team' as const,
    executionMode: 'team_crew' as const,
    samplePrompts: ['写一份研报'],
    systemHint: '启用「商业研报办公团」：办公专家统筹最终文档，按需委派科研专家核查数据。',
  }
  const sockRef = {
    current: {
      ensureSession: noop,
      ensureServerSession: vi.fn().mockResolvedValue(true),
      setSessionModel: noop,
      renameSession: noop,
      getMessages: () => [],
      getSession: () => undefined,
      send: sendSpy,
    } as unknown as UseChatSocket,
  }

  const { result, rerender } = renderHook(
    ({
      team,
      modelId,
      agentId,
    }: {
      team: ExpertTeamPreset
      modelId: string
      agentId: string
    }) =>
      useComposerSend({
        activeExpertTeam: team,
        activeId: undefined,
        agent: { id: agentId, name: agentId, description: '' },
        applyCollabDoc: noop,
        auth,
        authRef: { current: auth },
        boardOpen: false,
        collabAsDefault: true,
        collabEpochRef: { current: 0 },
        collabUi: { ...EMPTY_COLLAB_UI, mode: 'solo' },
        contextTier: '300k',
        demo: false,
        draftProjectId: null,
        draftProjectRef: { current: null },
        draftSessionId: 'draft-expert-team-1',
        modelId,
        models,
        newSessionInProject: noop,
        preferenceEffort: undefined,
        projectHome: null,
        promoteDraftCollab: noop,
        publicCfg: null,
        queueModelPatch: noop,
        selectedSessionIdRef: { current: undefined },
        sendImplicitRatingRef: { current: null },
        serviceTier: null,
        sessionEffort: undefined,
        sessions: [],
        setActiveId: noop,
        setBoardOpen: noop,
        setBusy: noop,
        setChatError: noop,
        setCollabSaveError: noop,
        setCollabUi: noop,
        setDraftProject: noop,
        setImageAnnotationSource: noop,
        setMessages: noop,
        setSessions: noop,
        setStreamText: noop,
        sockRef,
        stopPreparing: noop,
        stopRef: { current: false },
        toast: noop,
        user: { id: 'u1', displayName: 'U', roles: ['user'] },
      } as ComposerSendInput),
    {
      initialProps: {
        team: officeTeam as ExpertTeamPreset,
        modelId: 'glm-5.3-zai',
        agentId: 'office-assistant',
      },
    },
  )

  await act(async () => {
    await result.current.send('请产出 Q3 AI 办公工具行业研报')
  })

  expect(sendSpy).toHaveBeenCalledTimes(1)
  const sent = sendSpy.mock.calls[0][0]
  expect(sent.agentId).toBe('office-assistant')
  expect(sent.teamMode).toBe(true)
  expect(sent.collabMode).toBe('team')
  expect(sent.swarmMode).toBeUndefined()
  expect(sent.expertTeam).toEqual({
    id: 'team-office',
    name: '商业研报办公团',
    leadAgentId: 'office-assistant',
    memberSlugs: ['office-assistant', 'research-assistant', 'general-assistant'],
    collabMode: 'team',
    executionMode: 'team_crew',
    systemHint: officeTeam.systemHint,
  })
  // Never pollutes global or session collaboration preferences
  expect(putCollabSpy).not.toHaveBeenCalled()

  // Swarm-preferred expert team on Antigravity sends unified collabMode: 'swarm' + swarmMode: true + expertTeam with playbookId & executionMode
  sendSpy.mockClear()
  const engTeam = {
    id: 'team-engineering',
    name: '并行开发与验收团',
    nickname: '工程突击队',
    avatarUrl: '/assets/experts/team-engineering.webp',
    category: 'coding-dev' as const,
    description: '编程专家领衔',
    capabilities: ['并行研发'],
    memberSlugs: ['coding-assistant', 'general-assistant', 'main'],
    collabMode: 'swarm' as const,
    executionMode: 'swarm_playbook' as const,
    playbookId: 'parallel-impl-verify' as const,
    samplePrompts: ['端到端交付'],
    systemHint: '启用「并行开发与验收团」：编程专家领衔推进实现与验证。',
  }
  rerender({ team: engTeam, modelId: 'antigravity-gemini-4-neon', agentId: 'coding-assistant' })
  await act(async () => {
    await result.current.send('端到端交付新特性')
  })
  expect(sendSpy).toHaveBeenLastCalledWith(
    expect.objectContaining({
      agentId: 'coding-assistant',
      collabMode: 'swarm',
      swarmMode: true,
      teamMode: false,
      expertTeam: expect.objectContaining({
        id: 'team-engineering',
        leadAgentId: 'coding-assistant',
        playbookId: 'parallel-impl-verify',
        executionMode: 'swarm_playbook',
        systemHint: engTeam.systemHint,
      }),
    }),
  )
  expect(putCollabSpy).not.toHaveBeenCalled()
})

test('useSessionModelAndCollab ignores persistCollab on hidden system roles while allowing top-level experts', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const putCollabSpy = vi.spyOn(api, 'putCollaborationConfig')
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const { result } = renderHook(() =>
    useSessionModelAndCollab({
      activeId: 'sess-hidden',
      modelId: 'glm-5.3-zai',
      auth,
      agent: { id: 'hidden-reviewer', name: 'Hidden', description: '' },
      demo: false,
      models: [],
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [],
      confirmDialog: vi.fn(),
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef: { current: null },
      toast: noop,
    }),
  )
  await waitFor(() => expect(result.current.collabUi.rev).toBe(1))
  await act(async () => {
    await result.current.persistCollab('team', { asDefault: true })
  })
  expect(putCollabSpy).not.toHaveBeenCalled()
  expect(result.current.collabMode).toBe('solo')
})

test('OCV5-1068: selecting swarm against pre-OCV5-1053 container falls back locally without save error, survives reload, and migrates after upgrade', async () => {
  localStorage.clear()
  const legacySwarmErr = new ApiError({
    status: 400,
    requestId: '669b9cb3000da0f481f3180d4a1e03ba',
    message: 'mode must be solo|advisor|team（追踪号 669b9cb3000da0f481f3180d4a1e03ba）',
    body: { error: 'mode must be solo|advisor|team' },
  })
  const getCollab = vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue({
    rev: 3,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'team', advisorModel: null, configVersion: 'v3:team:', source: 'session' },
  })
  let containerUpgraded = false
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockImplementation(async (_auth, body) => {
    if (body.mode === 'swarm' && !containerUpgraded) throw legacySwarmErr
    return {
      rev: 4,
      defaultMode: body.asDefault ? body.mode : 'solo',
      defaultAdvisorModel: null,
      session: { mode: body.mode, advisorModel: null, configVersion: `v4:${body.mode}:`, source: 'session' },
    }
  })
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const models: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
  ]
  const makeProps = (activeId: string | undefined) => ({
    activeId,
    modelId: 'antigravity-gemini-4-neon',
    auth,
    userId: 'u3',
    agent: { id: 'main', name: 'Main', description: '' },
    demo: false,
    models,
    modelPrefs: {},
    modelSwitchPreparing: false,
    sessions: activeId ? [{ id: activeId, title: 'S', ownerUserId: 'u3', updatedAt: '', messageCount: 1 }] : [],
    confirmDialog: async () => true,
    handleNew: noop,
    queueModelPatch: noop,
    resetSessionList: noop,
    sessionsResetRef: { current: noop },
    setModelId: noop,
    setModelSwitchPreparing: noop,
    setSessions: noop,
    sockRef: { current: null },
    toast: noop,
  })

  // 1) Switch team -> swarm with asDefault against pre-OCV5-1053 container: no error, local fallback saved, server downgraded to solo.
  const first = renderHook(() => useSessionModelAndCollab(makeProps('skew-s1')))
  await waitFor(() => expect(first.result.current.collabMode).toBe('team'))
  await act(async () => {
    await first.result.current.persistCollab('swarm', { asDefault: true })
  })
  await waitFor(() => expect(putCollab).toHaveBeenCalledTimes(2))
  expect(putCollab.mock.calls[0]?.[1]).toMatchObject({ sessionId: 'skew-s1', mode: 'swarm', asDefault: true })
  expect(putCollab.mock.calls[1]?.[1]).toMatchObject({ sessionId: 'skew-s1', mode: 'solo', asDefault: true })
  expect(first.result.current.collabMode).toBe('swarm')
  expect(first.result.current.collabSaveError).toBeNull()
  expect(readSessionSwarmMode('skew-s1')).toBe(true)
  expect(readDefaultSwarmMode('u3')).toBe(true)
  expect(hasPendingSwarmDefaultFallback('u3')).toBe(true)
  first.unmount()

  // 2) Reload while container is STILL pre-OCV5-1053: restores swarm and preserves local fallback across reloads.
  getCollab.mockResolvedValue({
    rev: 4,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'solo', advisorModel: null, configVersion: 'v4:solo:', source: 'session' },
  })
  const reloadedStillOld = renderHook(() => useSessionModelAndCollab(makeProps('skew-s1')))
  await waitFor(() => expect(reloadedStillOld.result.current.collabMode).toBe('swarm'))
  await waitFor(() => expect(readSessionSwarmMode('skew-s1')).toBe(true))
  expect(reloadedStillOld.result.current.collabSaveError).toBeNull()
  reloadedStillOld.unmount()

  // 3) New draft session while still old: default swarm fallback restores swarm even when doc.rev > 0.
  getCollab.mockResolvedValue({
    rev: 4,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'solo', advisorModel: null, configVersion: 'v4:solo:', source: 'default' },
  })
  const draftStillOld = renderHook(() => useSessionModelAndCollab(makeProps(undefined)))
  await waitFor(() => expect(draftStillOld.result.current.collabMode).toBe('swarm'))
  await waitFor(() => expect(hasPendingSwarmDefaultFallback('u3')).toBe(true))
  draftStillOld.unmount()

  // 4) After container recycles to OCV5-1053+, reload migrates seamlessly and clears local fallback.
  containerUpgraded = true
  getCollab.mockResolvedValue({
    rev: 4,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'solo', advisorModel: null, configVersion: 'v4:solo:', source: 'session' },
  })
  const afterUpgrade = renderHook(() => useSessionModelAndCollab(makeProps('skew-s1')))
  await waitFor(() => expect(afterUpgrade.result.current.collabMode).toBe('swarm'))
  await waitFor(() => expect(afterUpgrade.result.current.collabUi.configVersion).toBe('v4:swarm:'))
  expect(readSessionSwarmMode('skew-s1')).toBeUndefined()
  expect(afterUpgrade.result.current.collabSaveError).toBeNull()
  localStorage.clear()
})

test('OCV5-1068: non-main expert session handles pre-OCV5-1053 main-only 400 on GET/PUT and first send without save error', async () => {
  localStorage.clear()
  const mainOnlyErr = new ApiError({
    status: 400,
    requestId: 'req-main-only',
    message: 'collaboration config is main-only（追踪号 req-main-only）',
    body: { error: 'collaboration config is main-only' },
  })
  const getCollab = vi.spyOn(api, 'getCollaborationConfig').mockImplementation(async (_auth, sid) => {
    if (sid) throw mainOnlyErr
    return {
      rev: 2,
      defaultMode: 'solo',
      defaultAdvisorModel: null,
      session: { mode: 'solo', advisorModel: null, configVersion: 'v2:solo:', source: 'default' },
    }
  })
  vi.spyOn(api, 'putCollaborationConfig').mockRejectedValue(mainOnlyErr)
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const toast = vi.fn()
  const models: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
  ]
  const expertAgent = { id: 'coding-assistant', name: '编程助手', description: '' }

  const hook = renderHook(() =>
    useSessionModelAndCollab({
      activeId: 'exp-s1',
      modelId: 'antigravity-gemini-4-neon',
      auth,
      userId: 'u3',
      agent: expertAgent,
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [{ id: 'exp-s1', title: 'S', ownerUserId: 'u3', updatedAt: '', messageCount: 1 }],
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef: { current: null },
      toast,
    }),
  )
  await waitFor(() => expect(getCollab).toHaveBeenCalledWith(auth, undefined))
  expect(hook.result.current.collabSaveError).toBeNull()

  await act(async () => {
    await hook.result.current.persistCollab('swarm')
  })
  expect(hook.result.current.collabMode).toBe('swarm')
  expect(hook.result.current.collabSaveError).toBeNull()
  expect(readSessionSwarmMode('exp-s1')).toBe(true)

  // First send on draft with swarm against pre-OCV5-1053 container: sends swarmMode=true, zero error toast.
  const send = vi.fn().mockResolvedValue(true)
  const ensureServerSession = vi.fn().mockResolvedValue(true)
  const DRAFT = '11111111-1111-4111-8111-111111111198'
  const sendHook = renderHook(() => {
    const [activeId, setActiveId] = useState<string | undefined>(undefined)
    const [sessions, setSessions] = useState<Session[]>([])
    const [collabSaveError, setCollabSaveError] = useState<string | null>(null)
    const composer = useComposerSend({
      activeId,
      agent: expertAgent,
      applyCollabDoc: noop,
      auth,
      authRef: { current: auth },
      boardOpen: false,
      collabAsDefault: false,
      collabEpochRef: { current: 1 },
      collabUi: { ...EMPTY_COLLAB_UI, mode: 'swarm', rev: 2, source: 'session' },
      promoteDraftCollab: noop,
      contextTier: '300k',
      demo: false,
      draftProjectId: null,
      draftProjectRef: { current: null },
      draftSessionId: DRAFT,
      modelId: 'antigravity-gemini-4-neon',
      models,
      newSessionInProject: noop,
      preferenceEffort: undefined,
      projectHome: null,
      publicCfg: { auth: true } as never,
      queueModelPatch: noop,
      selectedSessionIdRef: { current: activeId },
      sendImplicitRatingRef: { current: null },
      sendScrollRef: { current: null },
      serviceTier: null,
      sessionEffort: undefined,
      sessions,
      setActiveId,
      setBoardOpen: noop,
      setBusy: noop,
      setChatError: noop,
      setCollabSaveError,
      setCollabUi: noop,
      setDraftProject: noop,
      setImageAnnotationSource: noop,
      setMessages: noop,
      setSessions,
      setStreamText: noop,
      sockRef: {
        current: {
          send,
          ensureSession: noop,
          setSessionModel: noop,
          ensureServerSession,
          getMessages: () => [],
        } as unknown as UseChatSocket,
      },
      stopPreparing: noop,
      stopRef: { current: false },
      toast,
      user: { id: 'u3', displayName: 'U3', roles: ['user'] },
    })
    return { composer, collabSaveError }
  })
  await act(async () => {
    expect(await sendHook.result.current.composer.send('帮我并行排查')).toBe(true)
  })
  await waitFor(() => expect(readSessionSwarmMode(DRAFT)).toBe(true))
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ swarmMode: true, collabMode: 'swarm' }))
  expect(sendHook.result.current.collabSaveError).toBeNull()
  expect(toast).not.toHaveBeenCalled()
  localStorage.clear()
})

test('ODF-03 & UX-3: short conversation switches to Opus/200k without fresh-session or compaction block, heavy watermark triggers guard, and quoting exposes loading state', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const noop = () => {}
  const models: PublicModel[] = [
    { id: 'gpt-6.2-sol-1m', display_name: 'Sol 1M', context_window: 1_000_000, supports_vision: false },
    { id: 'gpt-6.2-sol', display_name: 'Sol', context_window: 200_000, supports_vision: false },
    { id: 'cursor-opus-5-high', display_name: 'Opus 5 High', context_window: 200_000, supports_vision: true },
  ]
  let usedTokens = 48
  const prepareModelSwitch = vi.fn().mockResolvedValue('sw-1')
  const setSessionModel = vi.fn()
  const handleNew = vi.fn()
  const confirmDialog = vi.fn(async () => true)
  let resolveQuote!: (v: Awaited<ReturnType<AuthorizeSwitch>>) => void
  const authorizeSwitch = vi.fn<AuthorizeSwitch>(
    () =>
      new Promise((resolve) => {
        resolveQuote = resolve
      }),
  )
  const sockRef = {
    current: {
      setSessionModel,
      prepareModelSwitch,
      getSession: () => ({
        id: 's-watermark',
        _contextPressure: {
          engine: 'codex',
          scope: 'native_context',
          dimension: 'tokens',
          level: 'warning',
          usedRatio: usedTokens / 200_000,
          usedTokens,
          windowTokens: 200_000,
          updatedAt: Date.now(),
        },
      }),
      getMessages: () => [{ id: 'u1', role: 'user', text: '你好', ts: 1 }],
    } as unknown as UseChatSocket,
  }

  const hook = renderHook(
    ({ modelId }: { modelId: string }) =>
      useSessionModelAndCollab({
        activeId: 's-watermark',
        authorizeSwitch,
        modelId,
        auth,
        agent: { id: 'main', name: 'Main', description: '' },
        demo: false,
        models,
        modelPrefs: {},
        modelSwitchPreparing: false,
        sessions: [{ id: 's-watermark', title: 'Short', ownerUserId: 'u', updatedAt: '', messageCount: 1, modelId }],
        confirmDialog,
        handleNew,
        queueModelPatch: noop,
        resetSessionList: noop,
        sessionsResetRef: { current: noop },
        setModelId: noop,
        setModelSwitchPreparing: noop,
        setSessions: noop,
        sockRef,
        toast: noop,
      }),
    { initialProps: { modelId: 'gpt-6.2-sol-1m' } },
  )

  // 1) Short 48-token chat: 1M -> 200k skips compaction notice AND exposes modelSwitchQuoting while authorizeSwitch is in flight
  let switchPromise!: Promise<void>
  act(() => {
    switchPromise = hook.result.current.selectModel('gpt-6.2-sol')
  })
  expect(hook.result.current.modelSwitchQuoting).toBe(true)
  expect(isModelSwitchQuoting('s-watermark')).toBe(true)
  expect(authorizeSwitch.mock.calls[0]?.[1]?.notice).toBeUndefined()

  await act(async () => {
    resolveQuote({ requestId: 'req-1', choice: true })
    await switchPromise
  })
  expect(hook.result.current.modelSwitchQuoting).toBe(false)
  expect(isModelSwitchQuoting('s-watermark')).toBe(false)
  expect(prepareModelSwitch).not.toHaveBeenCalled()
  expect(setSessionModel).toHaveBeenCalledWith('s-watermark', 'gpt-6.2-sol', undefined)

  // 2) Short 48-token chat: non-Opus -> Opus 5 High is NOT blocked by freshSessionRequiredForSwitch
  authorizeSwitch.mockClear()
  setSessionModel.mockClear()
  act(() => {
    switchPromise = hook.result.current.selectModel('cursor-opus-5-high')
  })
  expect(confirmDialog).not.toHaveBeenCalled()
  expect(handleNew).not.toHaveBeenCalled()
  await act(async () => {
    resolveQuote({ requestId: 'req-2', choice: true })
    await switchPromise
  })
  expect(setSessionModel).toHaveBeenCalledWith('s-watermark', 'cursor-opus-5-high', undefined)

  // 3) Heavy 170k-token chat (> 200k * 0.75 = 150k): non-Opus -> Opus 5 High triggers fresh-session dialog
  usedTokens = 170_000
  await act(async () => {
    await hook.result.current.selectModel('cursor-opus-5-high')
  })
  expect(confirmDialog).toHaveBeenCalledTimes(1)
  expect(handleNew).toHaveBeenCalledTimes(1)
})

test('executionEnv 切为 desktop 时自动同族回落至 remote_pool 模型并提示 toast，已有远程模型不重复提示', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const auth = createMemoryAuthSession(() => {}, 'fixture-desktop-env')
  const queueModelPatch = vi.fn()
  const setSessionModel = vi.fn()
  const toast = vi.fn()
  const models: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity', placement: 'local' },
    {
      id: 'antigravity-gemini-4-neon-remote',
      display_name: 'Gemini 4 Neon 远程池',
      engine: 'antigravity',
      placement: 'remote_pool',
    },
    { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', engine: 'codex', placement: 'local' },
    {
      id: 'gpt-6.2-sol-remote',
      display_name: 'GPT-6.2 Sol 远程池',
      engine: 'codex',
      placement: 'remote_pool',
    },
  ]

  const hook = renderHook(
    ({ executionEnv, activeId = 's-exec-1' }: { executionEnv: 'cloud' | 'desktop'; activeId?: string }) => {
      const [modelId, setModelId] = useState<string | undefined>('antigravity-gemini-4-neon')
      const [sessions, setSessions] = useState<Session[]>([
        {
          id: 's-exec-1',
          title: '桌面测试',
          ownerUserId: 'u1',
          updatedAt: '',
          messageCount: 1,
          modelId: 'antigravity-gemini-4-neon',
        },
        {
          id: 's-exec-2', title: '已有远程模型', ownerUserId: 'u1',
          updatedAt: '', messageCount: 1, modelId: 'gpt-6.2-sol-remote',
        },
      ])
      const collab = useSessionModelAndCollab({
        activeId,
        auth,
        agent: { id: 'main', name: 'Main', description: '' },
        demo: false,
        executionEnv,
        modelId,
        models,
        modelPrefs: {},
        modelSwitchPreparing: false,
        sessions,
        confirmDialog: vi.fn(),
        handleNew: vi.fn(),
        queueModelPatch,
        resetSessionList: vi.fn(),
        sessionsResetRef: { current: vi.fn() },
        setModelId,
        setModelSwitchPreparing: vi.fn(),
        setSessions,
        sockRef: {
          current: {
            setSessionModel,
            getMessages: () => [],
            getSession: () => undefined,
          } as unknown as UseChatSocket,
        },
        toast,
      })
      return { modelId, sessions, collab }
    },
    { initialProps: { executionEnv: 'cloud' as 'cloud' | 'desktop', activeId: 's-exec-1' } },
  )

  expect(hook.result.current.modelId).toBe('antigravity-gemini-4-neon')
  expect(toast).not.toHaveBeenCalled()

  hook.rerender({ executionEnv: 'desktop', activeId: 's-exec-1' })

  await waitFor(() =>
    expect(hook.result.current.modelId).toBe('antigravity-gemini-4-neon-remote'),
  )
  expect(hook.result.current.sessions[0]?.modelId).toBe('antigravity-gemini-4-neon')
  expect(setSessionModel).not.toHaveBeenCalled()
  expect(queueModelPatch).not.toHaveBeenCalled()
  hook.rerender({ executionEnv: 'desktop', activeId: 's-exec-2' })
  expect(hook.result.current.modelId).toBe('gpt-6.2-sol-remote')
  hook.rerender({ executionEnv: 'desktop', activeId: 's-exec-1' })
  expect(hook.result.current.modelId).toBe('antigravity-gemini-4-neon-remote')
  hook.rerender({ executionEnv: 'cloud', activeId: 's-exec-1' })
  await waitFor(() => expect(hook.result.current.modelId).toBe('antigravity-gemini-4-neon'))
  expect(toast).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenCalledWith(
    '在本机运行，已换用同系列的「Gemini 4 Neon 远程池」',
    'info',
  )
})

test('checking default commits the selected mode without another selection; saving does not publish the displayed model', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('team', 2))
  const put = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue(doc('team', 3))
  const setSessionModel = vi.fn()
  const f = setup()
  f.rerender({ ...f.input, modelId: 'projected-remote', sockRef: {
    current: { ensureServerSession: async () => true, setSessionModel } as unknown as UseChatSocket,
  } })
  await waitFor(() => expect(f.result.current.collabMode).toBe('team'))
  await act(async () => f.result.current.setCollabAsDefault(true))
  expect(put).toHaveBeenCalledWith(f.input.auth, {
    mode: 'team', sessionId: 'own', advisorModel: null, expectedRev: 2, asDefault: true,
  })
  expect(setSessionModel).not.toHaveBeenCalled()
  f.unmount()
})

test('focus takes a newer cross-device choice, but not over an unsaved local click', async () => {
  const get = vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue(doc('solo', 1))
  const f = setup()
  await waitFor(() => expect(f.result.current.collabUi.rev).toBe(1))
  get.mockResolvedValue(doc('team', 2))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(f.result.current.collabMode).toBe('team')
  vi.spyOn(api, 'putCollaborationConfig').mockRejectedValue(new Error('offline'))
  await act(async () => f.result.current.persistCollab('solo'))
  get.mockResolvedValue(doc('team', 3))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(f.result.current.collabMode).toBe('solo')
  expect(f.result.current.collabSaveError).toBeTruthy()
  f.unmount()
})

test('OCV5-1656 / OCV5-1729: draft first-send swarm fallback only downgrades that turn and never overwrites global default or session mode', async () => {
  localStorage.clear()
  const DRAFT = '11111111-1111-4111-8111-111111111656'
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue({
    rev: 7,
    defaultMode: 'swarm',
    defaultAdvisorModel: null,
    session: { mode: 'swarm', advisorModel: null, configVersion: 'v1:swarm:', source: 'default' },
  })
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockImplementation(async (_auth, body) => ({
    rev: (body.expectedRev ?? 7) + 1,
    defaultMode: body.asDefault ? body.mode : 'swarm',
    defaultAdvisorModel: null,
    session: { mode: body.mode, advisorModel: null, configVersion: `v1:${body.mode}:`, source: 'session' },
  }))
  const send = vi.fn().mockResolvedValue(true)
  const ensureServerSession = vi.fn().mockResolvedValue(true)
  const toast = vi.fn()
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const authRef = { current: auth }
  const agent = { id: 'main', name: '全能助手', description: '' }
  const models: PublicModel[] = [
    { id: 'gpt-6.3-astra-400k', display_name: 'GPT-6.3-Astra 400K', engine: 'codex' },
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
  ]
  const noop = () => {}
  const sockRef = {
    current: {
      send,
      ensureSession: noop,
      setSessionModel: noop,
      ensureServerSession,
      getMessages: () => [],
      getSession: () => undefined,
    } as unknown as UseChatSocket,
  }

  const f = renderHook(({ modelId }: { modelId: string }) => {
    const [activeId, setActiveId] = useState<string | undefined>(undefined)
    const [sessions, setSessions] = useState<Session[]>([])
    const collab = useSessionModelAndCollab({
      activeId,
      modelId,
      auth,
      agent,
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions,
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions,
      sockRef,
      toast,
    })
    const composer = useComposerSend({
      activeId,
      agent,
      applyCollabDoc: collab.applyCollabDoc,
      auth,
      authRef,
      boardOpen: false,
      // Even if "also set as default" was toggled on draft, a temporary fallback MUST NOT send asDefault:true
      collabAsDefault: true,
      collabEpochRef: collab.collabEpochRef,
      collabUi: collab.collabUi,
      promoteDraftCollab: collab.promoteDraftCollab,
      contextTier: '300k',
      demo: false,
      draftProjectId: null,
      draftProjectRef: { current: null },
      draftSessionId: DRAFT,
      modelId,
      models,
      newSessionInProject: noop,
      preferenceEffort: undefined,
      projectHome: null,
      publicCfg: { auth: true } as never,
      queueModelPatch: noop,
      selectedSessionIdRef: { current: activeId },
      sendImplicitRatingRef: { current: null },
      sendScrollRef: { current: null },
      serviceTier: null,
      sessionEffort: undefined,
      sessions,
      setActiveId,
      setBoardOpen: noop,
      setBusy: noop,
      setChatError: noop,
      setCollabSaveError: collab.setCollabSaveError,
      setCollabUi: collab.setCollabUi,
      setDraftProject: noop,
      setImageAnnotationSource: noop,
      setMessages: noop,
      setSessions,
      setStreamText: noop,
      sockRef,
      stopPreparing: noop,
      stopRef: { current: false },
      toast,
      user: { id: 'u3', displayName: 'U', roles: ['user'] },
    })
    return { activeId, collab, composer }
  }, { initialProps: { modelId: 'gpt-6.3-astra-400k' } })

  await waitFor(() => expect(f.result.current.collab.collabMode).toBe('swarm'))
  await act(async () => {
    expect(await f.result.current.composer.send('微重构我看运行失败了')).toBe(true)
  })
  expect(toast).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenCalledWith('当前模型暂不支持蜂群模式，本次已按单人模式发送', 'info')
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collabMode: 'solo' }))
  expect(send.mock.calls[0]?.[0]?.swarmMode).toBeUndefined()
  // Never persists solo or overwrites global default on temporary fallback
  expect(putCollab).not.toHaveBeenCalled()
  expect(f.result.current.collab.collabMode).toBe('swarm')

  // Switching back to Antigravity restores swarm mode automatically without user re-enabling it
  toast.mockClear()
  send.mockClear()
  f.rerender({ modelId: 'antigravity-gemini-4-neon' })
  await act(async () => {
    expect(await f.result.current.composer.send('切回 Antigravity 继续')).toBe(true)
  })
  expect(toast).not.toHaveBeenCalled()
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collabMode: 'swarm', swarmMode: true }))
  f.unmount()
  localStorage.clear()
})

test('OCV5-1656 / OCV5-1729: existing swarm session temporarily sending on non-Antigravity model downgrades only that turn and restores swarm when switching back', async () => {
  localStorage.clear()
  const SID = 'web-legacy-gpt-swarm'
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue({
    rev: 12,
    defaultMode: 'swarm',
    defaultAdvisorModel: null,
    session: { mode: 'swarm', advisorModel: null, configVersion: 'v1:swarm:', source: 'session' },
  })
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockImplementation(async (_auth, body) => ({
    rev: 13,
    defaultMode: 'swarm',
    defaultAdvisorModel: null,
    session: { mode: body.mode, advisorModel: null, configVersion: `v1:${body.mode}:`, source: 'session' },
  }))
  const send = vi.fn().mockResolvedValue(true)
  const toast = vi.fn()
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const authRef = { current: auth }
  const agent = { id: 'main', name: '全能助手', description: '' }
  const models: PublicModel[] = [
    { id: 'gpt-6.3-astra-400k', display_name: 'GPT-6.3-Astra 400K', engine: 'codex' },
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', engine: 'antigravity' },
  ]
  const noop = () => {}
  const sockRef = {
    current: {
      send,
      ensureSession: noop,
      setSessionModel: noop,
      ensureServerSession: vi.fn().mockResolvedValue(true),
      getMessages: () => [],
      getSession: () => undefined,
    } as unknown as UseChatSocket,
  }

  const f = renderHook(({ modelId }: { modelId: string }) => {
    const [sessions, setSessions] = useState<Session[]>([
      { id: SID, title: '旧会话', ownerUserId: 'u3', updatedAt: '', messageCount: 1, modelId },
    ])
    const collab = useSessionModelAndCollab({
      activeId: SID,
      modelId,
      auth,
      agent,
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions,
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions,
      sockRef,
      toast,
    })
    const composer = useComposerSend({
      activeId: SID,
      agent,
      applyCollabDoc: collab.applyCollabDoc,
      auth,
      authRef,
      boardOpen: false,
      collabAsDefault: collab.collabAsDefault,
      collabEpochRef: collab.collabEpochRef,
      collabUi: collab.collabUi,
      promoteDraftCollab: collab.promoteDraftCollab,
      contextTier: '300k',
      demo: false,
      draftProjectId: null,
      draftProjectRef: { current: null },
      draftSessionId: SID,
      modelId,
      models,
      newSessionInProject: noop,
      preferenceEffort: undefined,
      projectHome: null,
      publicCfg: { auth: true } as never,
      queueModelPatch: noop,
      selectedSessionIdRef: { current: SID },
      sendImplicitRatingRef: { current: null },
      sendScrollRef: { current: null },
      serviceTier: null,
      sessionEffort: undefined,
      sessions,
      setActiveId: noop,
      setBoardOpen: noop,
      setBusy: noop,
      setChatError: noop,
      setCollabSaveError: collab.setCollabSaveError,
      setCollabUi: collab.setCollabUi,
      setDraftProject: noop,
      setImageAnnotationSource: noop,
      setMessages: noop,
      setSessions,
      setStreamText: noop,
      sockRef,
      stopPreparing: noop,
      stopRef: { current: false },
      toast,
      user: { id: 'u3', displayName: 'U', roles: ['user'] },
    })
    return { collab, composer }
  }, { initialProps: { modelId: 'gpt-6.3-astra-400k' } })

  await waitFor(() => expect(f.result.current.collab.collabMode).toBe('swarm'))
  await act(async () => {
    expect(await f.result.current.composer.send('继续查一下')).toBe(true)
  })
  expect(toast).toHaveBeenCalledWith('当前模型暂不支持蜂群模式，本次已按单人模式发送', 'info')
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collabMode: 'solo' }))
  expect(putCollab).not.toHaveBeenCalled()
  expect(f.result.current.collab.collabMode).toBe('swarm')

  // Switching back to Antigravity keeps saved swarm mode intact
  toast.mockClear()
  send.mockClear()
  f.rerender({ modelId: 'antigravity-gemini-4-neon' })
  await act(async () => {
    expect(await f.result.current.composer.send('恢复蜂群继续')).toBe(true)
  })
  expect(toast).not.toHaveBeenCalled()
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ collabMode: 'swarm', swarmMode: true }))
  f.unmount()
  localStorage.clear()
})

test('OCV5-1656: checking default during swarm fallback saves solo as default; switching between non-Antigravity models clears residual swarm silently', async () => {
  vi.spyOn(api, 'getCollaborationConfig').mockResolvedValue({
    rev: 5,
    defaultMode: 'swarm',
    defaultAdvisorModel: null,
    session: { mode: 'swarm', advisorModel: null, configVersion: 'v1:swarm:', source: 'default' },
  })
  const putCollab = vi.spyOn(api, 'putCollaborationConfig').mockResolvedValue({
    rev: 6,
    defaultMode: 'solo',
    defaultAdvisorModel: null,
    session: { mode: 'solo', advisorModel: null, configVersion: 'v1:solo:', source: 'session' },
  })
  const toast = vi.fn()
  const disableSwarm = vi.fn()
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const models: PublicModel[] = [
    { id: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', engine: 'codex' },
    { id: 'gpt-6.3-astra-400k', display_name: 'GPT-6.3-Astra 400K', engine: 'codex' },
  ]
  const noop = () => {}
  const sockRef = {
    current: {
      ensureServerSession: async () => true,
      setSessionModel: noop,
      getMessages: () => [],
      getSession: () => undefined,
    } as unknown as UseChatSocket,
  }

  // 1) Switching between two non-Antigravity models clears residual swarm without a misleading "auto-disabled swarm" suffix
  const switchHook = renderHook(() =>
    useSessionModelAndCollab({
      activeId: undefined,
      modelId: 'gpt-6.3-astra',
      auth,
      agent: { id: 'main', name: 'Main', description: '' },
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [],
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      getSwarmState: () => ({ swarmMode: false, swarmRunning: false, disableSwarm }),
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef,
      toast,
    }),
  )
  await waitFor(() => expect(switchHook.result.current.collabMode).toBe('swarm'))
  await act(async () => {
    await switchHook.result.current.selectModel('gpt-6.3-astra-400k')
  })
  expect(disableSwarm).toHaveBeenCalledTimes(1)
  expect(toast).toHaveBeenLastCalledWith('已切换到 GPT-6.3-Astra 400K', 'success')
  switchHook.unmount()

  // 2) Ticking "also use as default" during swarm fallback saves solo as default immediately
  const defaultHook = renderHook(() =>
    useSessionModelAndCollab({
      activeId: undefined,
      modelId: 'gpt-6.3-astra-400k',
      auth,
      agent: { id: 'main', name: 'Main', description: '' },
      demo: false,
      models,
      modelPrefs: {},
      modelSwitchPreparing: false,
      sessions: [],
      confirmDialog: async () => true,
      handleNew: noop,
      queueModelPatch: noop,
      resetSessionList: noop,
      sessionsResetRef: { current: noop },
      setModelId: noop,
      setModelSwitchPreparing: noop,
      setSessions: noop,
      sockRef,
      toast,
    }),
  )
  await waitFor(() => expect(defaultHook.result.current.collabMode).toBe('swarm'))
  await act(async () => {
    defaultHook.result.current.setCollabAsDefault(true)
  })
  await waitFor(() => expect(putCollab).toHaveBeenCalled())
  expect(putCollab).toHaveBeenCalledWith(auth, {
    mode: 'solo',
    advisorModel: null,
    expectedRev: 5,
    asDefault: true,
  })
  await waitFor(() => expect(defaultHook.result.current.collabMode).toBe('solo'))
  defaultHook.unmount()
})
