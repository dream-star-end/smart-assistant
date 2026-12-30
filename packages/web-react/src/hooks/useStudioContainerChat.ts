import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Agent, agentFromApiRow, DEFAULT_AGENT } from '../lib/agents'
import { ApiError, api } from '../lib/api'
import type { MediaRef } from '../lib/chat/frames'
import type { ChatMessage } from '../lib/chat/model'
import { isAntigravityModelForUi } from '../lib/chat/swarmDetect'
import { studioApi } from '../lib/studio/api'
import {
  buildStudioCanvasContextPrefix,
  mintStudioDirectorSessionId,
  pickStudioContainerAgent,
  pickStudioContainerModel,
  resolveStudioDirectorSessionId,
} from '../lib/studio/containerContext'
import type { StudioProject } from '../lib/studio/types'
import type { WorkflowNode } from '../lib/studio/workflowTypes'
import type { AuthSession, PublicModel, User } from '../lib/types'
import { useAgentGate } from './useAgentGate'
import { useChatSocket } from './useChatSocket'
import { useComposerMediaUpload } from './useComposerMediaUpload'

const STUDIO_AGENT_KEY = 'oc.studio.container.agent'
const STUDIO_MODEL_KEY = 'oc.studio.container.model'

function readLocal(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function writeLocal(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    /* ignore storage unavailable */
  }
}

export interface UseStudioContainerChatArgs {
  auth: AuthSession
  user: User | null
  laneReady?: boolean
  enabled: boolean
  project: StudioProject
  onProject?: (project: StudioProject) => void
  onRefreshBalance?: () => void
}

export interface SendStudioContainerMessageInput {
  text: string
  nodes: readonly WorkflowNode[]
  selectedNodes: readonly WorkflowNode[]
  timelineClipCount?: number
  media?: MediaRef[]
}

export function useStudioContainerChat(args: UseStudioContainerChatArgs) {
  const { auth, user, laneReady, enabled, project, onProject, onRefreshBalance } = args
  const authRef = useRef(auth)
  authRef.current = auth
  const userRef = useRef(user)
  userRef.current = user
  const projectRef = useRef(project)
  projectRef.current = project
  const onProjectRef = useRef(onProject)
  onProjectRef.current = onProject

  const [sessionOverride, setSessionOverride] = useState<{
    projectId: string
    sessionId: string
  } | null>(null)
  const resolvedProjectSessionId = useMemo(() => resolveStudioDirectorSessionId(project), [project])
  const sessionId =
    sessionOverride?.projectId === project.id ? sessionOverride.sessionId : resolvedProjectSessionId

  const [models, setModels] = useState<PublicModel[]>([])
  const [agents, setAgents] = useState<Agent[]>(() => [DEFAULT_AGENT])
  const [agentModelsById, setAgentModelsById] = useState<Record<string, string>>({})
  const [savedAgentId, setSavedAgentId] = useState<string | null>(() => readLocal(STUDIO_AGENT_KEY))
  const [savedModelId, setSavedModelId] = useState<string | null>(() => readLocal(STUDIO_MODEL_KEY))
  const [sessionAgentId, setSessionAgentId] = useState<string | null>(null)
  const [sessionModelId, setSessionModelId] = useState<string | null>(null)
  const [swarmMode, setSwarmMode] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)

  const prevSessionRef = useRef(sessionId)
  useEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      prevSessionRef.current = sessionId
      setSessionAgentId(null)
      setSessionModelId(null)
    }
  }, [sessionId])

  const gate = useAgentGate(auth, enabled)
  const activeAgent = useMemo(
    () => pickStudioContainerAgent(agents, sessionAgentId ?? savedAgentId),
    [agents, sessionAgentId, savedAgentId],
  )
  const activeAgentIdRef = useRef(activeAgent.id)
  activeAgentIdRef.current = activeAgent.id

  const activeModelId = useMemo(
    () =>
      pickStudioContainerModel(
        models,
        sessionModelId ?? savedModelId,
        agentModelsById[activeAgent.id] ?? null,
      ),
    [models, sessionModelId, savedModelId, agentModelsById, activeAgent.id],
  )
  const swarmSupported = useMemo(
    () => isAntigravityModelForUi(activeModelId, models),
    [activeModelId, models],
  )

  const chat = useChatSocket({
    draftSessionId: sessionId,
    activeSessionId: sessionId,
    auth,
    ready: gate.ready,
    laneReady: laneReady ?? true,
    enabled: enabled && gate.access,
    defaultAgentId: activeAgent.id,
    refreshBalance: onRefreshBalance,
    userId: user?.id ?? null,
  })
  const chatRef = useRef(chat)
  chatRef.current = chat

  const uploadFile = useComposerMediaUpload(authRef, userRef, user?.id ?? null)

  useEffect(() => {
    if (enabled && gate.access) chatRef.current.setActiveSession(sessionId)
  }, [enabled, gate.access, sessionId])

  const userId = user?.id ?? null
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const owner = userId
    void api
      .getPublicModels(auth)
      .then((res) => {
        if (!cancelled && (userRef.current?.id ?? null) === owner) {
          setModels(Array.isArray(res.models) ? res.models : [])
        }
      })
      .catch(() => {})
    void api
      .listMyAgents(auth)
      .then((rows) => {
        if (cancelled || (userRef.current?.id ?? null) !== owner) return
        const mapped: Agent[] = []
        const seen = new Set<string>()
        const modelMap: Record<string, string> = {}
        for (const row of rows) {
          if (!row?.id || seen.has(row.id)) continue
          seen.add(row.id)
          mapped.push(agentFromApiRow(row))
          if (typeof row.model === 'string' && row.model.trim()) modelMap[row.id] = row.model.trim()
        }
        if (!seen.has(DEFAULT_AGENT.id)) mapped.push(DEFAULT_AGENT)
        setAgents(mapped)
        setAgentModelsById(modelMap)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [enabled, auth, userId])

  useEffect(() => {
    if (!enabled) {
      setHistoryLoading(false)
      return
    }
    let cancelled = false
    const ac = new AbortController()
    setHistoryLoading(true)
    const sinceSeq = chatRef.current.storedMaxSeq(sessionId)
    const sinceRev = chatRef.current.storedHistoryRevision(sessionId)
    void api
      .getSession(auth, sessionId, sinceSeq, sinceRev, undefined, { signal: ac.signal })
      .then((detail) => {
        if (cancelled) return
        const msgs = Array.isArray(detail.messages) ? (detail.messages as ChatMessage[]) : []
        chatRef.current.mergeServerHistory({
          sessId: sessionId,
          agentId: detail.agentId || activeAgentIdRef.current,
          messages: msgs,
          full: !detail.isPartial,
          maxSeq: detail.maxSeq,
          archivedThroughSeq: detail.archivedThroughSeq,
          archivedCount: detail.archivedCount,
          serverUpdatedAt: detail.updatedAt,
          modelId: detail.modelId,
          historyRevision: detail.historyRevision,
          timelineGeneration: detail.timelineGeneration,
          timelineCursor: detail.timelineCursor,
          timelineHasMore: detail.timelineHasMore,
          timelineSnapshotMaxSeq: detail.timelineSnapshotMaxSeq,
          invalidateHistoryCache: detail._historyRevisionUnsupported === true,
          openDispatch: detail.openDispatch,
          automaticRecoveries: detail.automaticRecoveries,
          permissionPrompts: detail.permissionPrompts,
        })
        if (detail.agentId) setSessionAgentId(detail.agentId)
        if (detail.modelId) setSessionModelId(detail.modelId)
      })
      .catch((err) => {
        if (cancelled || (err instanceof ApiError && err.status === 404)) return
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false)
      })
    return () => {
      cancelled = true
      ac.abort()
    }
  }, [enabled, auth, sessionId])

  const sendMessage = useCallback(
    async (input: SendStudioContainerMessageInput): Promise<boolean> => {
      const media = input.media?.length ? input.media : undefined
      const trimmed =
        input.text.trim() ||
        (media ? '请先查看我上传的附件，并结合当前画布上下文给出创作或修改建议。' : '')
      if (!trimmed) return false
      const curProject = projectRef.current
      const title = curProject.title ? `工坊 · ${curProject.title}` : '媒体工坊'
      const contextPrefix = buildStudioCanvasContextPrefix({
        project: curProject,
        nodes: input.nodes,
        selectedNodes: input.selectedNodes,
        timelineClipCount: input.timelineClipCount,
      })
      const fullText = `${contextPrefix}\n\n${trimmed}`
      const sock = chatRef.current
      sock.ensureSession(sessionId, activeAgent.id, title)
      if (activeModelId) sock.setSessionModel(sessionId, activeModelId)
      const res = await sock.send({
        sessId: sessionId,
        agentId: activeAgent.id,
        text: fullText,
        displayText: trimmed,
        ...(media ? { media } : {}),
        ...(activeModelId ? { model: activeModelId } : {}),
        ...(swarmMode && swarmSupported ? { swarmMode: true, collabMode: 'swarm' as const } : {}),
      })
      return res !== false
    },
    [sessionId, activeAgent.id, activeModelId, swarmMode, swarmSupported],
  )

  const stop = useCallback(() => chatRef.current.stop(sessionId), [sessionId])

  const retryMessage = useCallback(
    (msgId: string) =>
      chatRef.current.retryMessage({ sessId: sessionId, msgId, agentId: activeAgent.id }),
    [sessionId, activeAgent.id],
  )

  const respondPermission = useCallback(
    (p: {
      requestId: string
      behavior: 'allow' | 'deny'
      message?: string
      updatedInput?: Record<string, unknown>
    }) => chatRef.current.respondPermission({ sessId: sessionId, ...p }),
    [sessionId],
  )

  const selectAgent = useCallback(
    (agentId: string) => {
      const next = agentId.trim()
      if (!next) return
      setSessionAgentId(next)
      setSavedAgentId(next)
      writeLocal(STUDIO_AGENT_KEY, next)
      chatRef.current.switchAgent(sessionId, next)
    },
    [sessionId],
  )

  const selectModel = useCallback(
    (modelId: string) => {
      const next = modelId.trim()
      if (!next) return
      setSessionModelId(next)
      setSavedModelId(next)
      writeLocal(STUDIO_MODEL_KEY, next)
      chatRef.current.setSessionModel(sessionId, next)
      void api.patchSessionModel(authRef.current, sessionId, next).catch(() => {})
    },
    [sessionId],
  )

  const toggleSwarm = useCallback(() => setSwarmMode((v) => !v), [])

  const startNewSession = useCallback(() => {
    const curProject = projectRef.current
    const nextId = mintStudioDirectorSessionId()
    setSessionOverride({ projectId: curProject.id, sessionId: nextId })
    setSessionAgentId(null)
    setSessionModelId(null)
    void studioApi
      .updateProject(authRef.current, curProject.id, curProject.rev, { directorSessionId: nextId })
      .then((updated) => {
        if (projectRef.current.id === updated.id) {
          setSessionOverride(null)
          onProjectRef.current?.(updated)
        }
      })
      .catch(() => {})
    return nextId
  }, [])

  return {
    sessionId,
    gate,
    chat,
    sending: chat.isSending(sessionId),
    status: chat.status,
    provisioning: chat.provisioning,
    historyLoading,
    agents,
    activeAgent,
    models,
    activeModelId,
    swarmMode,
    swarmSupported,
    sendMessage,
    stop,
    retryMessage,
    respondPermission,
    selectAgent,
    selectModel,
    toggleSwarm,
    startNewSession,
    uploadFile,
  }
}

export type StudioContainerChatHandle = ReturnType<typeof useStudioContainerChat>
