import { normalizeAssistantCanonicalUid } from '@openclaude/protocol'
import { upsertClientSession, verifyClientSessionOwnership } from '@openclaude/storage'
import {
  createAssistantChatBridge,
  type AssistantChatBridge,
  type AssistantContainerReply,
} from '../chatApps/assistantBridge.js'
import { ChatHub, type ChatRequest } from '../chatApps/hub.js'
import { createMediaStore } from '../chatApps/mediaStore.js'
import { isActiveAdminUser, platformPresetAgentSlugs } from '../marketplace/platformPresets.js'
import { PLATFORM_ADMIN_AGENT_SLUGS } from '../marketplace/seedPlatformAgents.js'
import { listRuntimeReadyAgentSets } from '../marketplace/marketplaceDb.js'
import { chatPublicOrigin, createChatDeliveryLink } from './chatDeliveryLink.js'
import { createCasAwareRemoteMediaPuller } from './casMediaRuntimeBootstrap.js'
import { chatDeliverySnapshot, patchPreferences, PreferencesError } from '../user/preferences.js'
import { parseChatPreferences, type ChatPreferenceAccess } from '../chatApps/notifications.js'
import { createChatTasks } from './chatTasks.js'
import { createTaskBookmarks } from './chatBookmarks.js'
import { ChatStore } from '../chatApps/store.js'
import { getPool } from '../db/index.js'
import {
  ContainerInternalRequestError,
  requestUserContainerInternal,
  type ContainerInternalResponse,
} from '../http/containerInternalClient.js'
import { assistantModeEnabled } from '../http/routes/shared.js'
import type { PairedTurn } from '../ws/bridge/pairedTurn.js'
import type { CommercialBootstrapContext } from './modules/context.js'

export interface PersonalChatSessionStorage {
  upsertClientSession: typeof upsertClientSession
  verifyClientSessionOwnership: typeof verifyClientSessionOwnership
}

export function createPersonalChatDispatch(deps: {
  assistantBridge: Pick<AssistantChatBridge, 'handleInbound' | 'invalidate'>
  storage: PersonalChatSessionStorage
  getBridge: () => { pairedTurn?: (turn: PairedTurn) => Promise<string> } | undefined
  assistantModeEnabled?: (uid: string) => boolean
}): (input: ChatRequest) => Promise<string> {
  return async (input) => {
    if (!(await input.current())) return '助手暂时无法连接，请稍后重试。'
    let routed = input
    if (!deps.assistantModeEnabled || deps.assistantModeEnabled(input.uid)) {
      const outcome = await deps.assistantBridge.handleInbound(input)
      if (outcome.kind === 'reply') return outcome.text
      routed = outcome.request
    }
    const bridge = deps.getBridge()
    if (!bridge?.pairedTurn || !(await routed.current())) {
      return '助手暂时无法连接，请稍后重试。'
    }
    const canonicalUid = normalizeAssistantCanonicalUid(routed.uid)
    const userId = `c:${canonicalUid}`
    const ownership = await deps.storage.verifyClientSessionOwnership(routed.peer, userId)
    if (ownership === 'forbidden') {
      deps.assistantBridge.invalidate(canonicalUid)
      throw new Error('invalid session owner')
    }
    if (ownership === 'not_found') {
      const now = Date.now()
      await deps.storage.upsertClientSession(
        {
          id: routed.peer,
          userId,
          agentId: routed.agent,
          title: routed.title,
          pinned: false,
          messages: [],
          createdAt: now,
          updatedAt: now,
          lastAt: now,
        },
        0,
      )
      if ((await deps.storage.verifyClientSessionOwnership(routed.peer, userId)) !== 'owner') {
        deps.assistantBridge.invalidate(canonicalUid)
        return '无法打开会话，请重新连接应用。'
      }
    }
    routed.onPeer?.(routed.peer)
    return bridge.pairedTurn({
      uid: BigInt(canonicalUid),
      peer: routed.peer,
      agent: routed.agent,
      model: routed.model,
      message: routed.message,
      text: routed.text,
      ...(routed.media?.length ? { media: routed.media } : {}),
      ...(routed.onFiles ? { onFiles: routed.onFiles } : {}),
      signal: routed.signal,
      current: routed.current,
      source: routed.source,
      onPreview: routed.onPreview,
      ...(routed.onSubmitted ? { onSubmitted: routed.onSubmitted } : {}),
      ...(routed.onPending ? { onPending: routed.onPending } : {}),
      ...(routed.stopSignal ? { stopSignal: routed.stopSignal } : {}),
    })
  }
}

export async function requestUserAssistantContainer(
  ctx: Pick<CommercialBootstrapContext, 'v3Deps' | 'mailerBridgeAuthority' | 'dockerEnsureRunning'>,
  input: {
    uid: string
    method: 'GET' | 'POST'
    pathAndQuery: string
    body?: unknown
  },
  requestInternal = requestUserContainerInternal,
  passive = false,
): Promise<AssistantContainerReply> {
  const v3 = ctx.v3Deps
  const bridgeSecret = ctx.mailerBridgeAuthority?.bridgeSecret
  const canonicalUid = normalizeAssistantCanonicalUid(input.uid)
  if (!v3 || !bridgeSecret || !/^\d+$/.test(canonicalUid)) {
    throw new Error('assistant container client unavailable')
  }
  const uidBig = BigInt(canonicalUid)
  const reqInput = {
    uid: uidBig,
    method: input.method,
    pathAndQuery: input.pathAndQuery,
    ...(input.body !== undefined
      ? {
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(input.body),
        }
      : {}),
    connectTimeoutMs: 2_000,
    idleTimeoutMs: passive ? 1200 : 30_000,
  }
  const clientDeps = {
    v3,
    bridgeSecret,
    selfHostId: v3.selfHostId,
  }
  let resp: ContainerInternalResponse
  try {
    resp = await requestInternal(clientDeps, reqInput)
  } catch (err) {
    if (
      !passive &&
      err instanceof ContainerInternalRequestError &&
      (err.code === 'CONTAINER_NOT_RUNNING' || err.code === 'BAD_GATEWAY') &&
      ctx.dockerEnsureRunning
    ) {
      const endpoint = await ctx.dockerEnsureRunning(uidBig)
      try {
        endpoint.tunnel?.nodeAgent.psk?.fill(0)
      } catch {
        /* best-effort secret cleanup */
      }
      resp = await requestInternal(clientDeps, reqInput)
    } else {
      throw err
    }
  }
  let data: unknown = null
  if (resp.body.length > 0) {
    try {
      data = JSON.parse(resp.body.toString('utf8'))
    } catch {
      data = null
    }
  }
  return { status: resp.status, data }
}

export function chatPreferences(
  read = chatDeliverySnapshot,
  patch = patchPreferences,
): ChatPreferenceAccess {
  async function snapshot(uid: string) {
    const { routing, version } = await read(uid)
    const prefs = parseChatPreferences(routing)
    if (!prefs) throw new Error('channel preferences unavailable')
    return { prefs, version }
  }
  return {
    load: async (uid) => (await snapshot(uid)).prefs,
    save: async (uid, preferences, expected) => {
      const { prefs, version } = await snapshot(uid)
      if (JSON.stringify(prefs) !== JSON.stringify(expected)) return false
      try {
        await patch(uid, { chat_delivery: preferences }, version)
        return true
      } catch (error) {
        if (error instanceof PreferencesError && error.code === 'CONFLICT') return false
        throw error
      }
    },
  }
}

export function personalChatApps(ctx: CommercialBootstrapContext) {
  if (ctx.runtimeChannel !== 'v5' || ctx.flavorIdentity.status !== 'ok') return
  const isSelfhost = ctx.flavorIdentity.flavor === 'selfhost'
  const assistantBridge = createAssistantChatBridge({
    requestContainer: (input) => requestUserAssistantContainer(ctx, input),
    passiveRequest: (input) => requestUserAssistantContainer(ctx, input, undefined, true),
  })
  const helpers = ctx.containerHelpers
  const resolver = helpers?.userMediaResolver
  const media =
    resolver && helpers
      ? {
          ...createMediaStore({
            resolve: resolver,
            ready: helpers.ensureContainerEndpointReady,
            push: helpers.pushRemoteHostUpload,
            usage: ctx.chunkHooks?.sumRemoteUploadUsage,
            pull: createCasAwareRemoteMediaPuller(),
          }),
          link: createChatDeliveryLink(ctx),
          transcribe: async (uid: bigint, data: Buffer, mime: string, signal: AbortSignal) =>
            ctx.voiceTranscribeHandler?.transcribeClip?.(uid, data, mime, signal),
        }
      : undefined
  const hub = new ChatHub(
    new ChatStore(getPool()),
    createPersonalChatDispatch({
      assistantBridge,
      storage: { upsertClientSession, verifyClientSessionOwnership },
      getBridge: () => ctx.userChatBridge,
      assistantModeEnabled: (uid) => assistantModeEnabled({ isSelfhost, userId: uid }),
    }),
    undefined,
    undefined,
    undefined,
    media,
    {
      tasks: createChatTasks(ctx),
      bookmarks: ctx.redis ? createTaskBookmarks(ctx.redis) : undefined,
      preferences: chatPreferences(),
      publicOrigin: chatPublicOrigin(ctx.env),
      sync: (uid) => {
        if (!assistantModeEnabled({ isSelfhost, userId: uid })) return false
        const entry = assistantBridge.peekCache(uid)
        return entry && entry.exp > Date.now() ? entry.sync : undefined
      },
      readSync: assistantBridge.readSync,
      available: async (uid, agent) => {
        const includeAdmin = await isActiveAdminUser(BigInt(uid))
        if (!includeAdmin && PLATFORM_ADMIN_AGENT_SLUGS.includes(agent)) return false
        const sets = await listRuntimeReadyAgentSets(
          Number(uid),
          await platformPresetAgentSlugs({ includeAdmin }),
        )
        return (
          !sets.denied.has(agent) &&
          [...sets.presets, ...sets.installed].some((a) => a.slug === agent)
        )
      },
    },
  )
  const assistantHooks = {
    syncPrefs: (uid: string, enabled: boolean) => assistantBridge.setSyncEnabled(uid, enabled),
    sendPush: (
      uid: string,
      outboundId: string,
      text: string,
      kind?: import('../chatApps/notifications.js').ChatPushKind,
    ) => hub.sendAssistantPushReceipt(uid, outboundId, text, kind),
  }
  if (ctx.chatAppsAssistantRef) {
    ctx.chatAppsAssistantRef.current = assistantHooks
  }
  ctx.leaderBundle!.add({
    name: 'personalChatApps',
    domain: 'v5-owned',
    required: false,
    start: async () => {
      const handle = await hub.start()
      if (ctx.chatAppsAssistantRef) {
        ctx.chatAppsAssistantRef.current = assistantHooks
      }
      return {
        stop: () => {
          if (ctx.chatAppsAssistantRef) ctx.chatAppsAssistantRef.current = null
          handle.stop()
        },
      }
    },
  })
  return hub
}
