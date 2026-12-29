import {
  CLUSTER_DEFAULT_TEMPLATES,
  CLUSTER_HUB_NODE_ID,
  type AssistantClusterMutateResponse,
  type AssistantClusterSnapshot,
  type ClusterCommandRequest,
  type ClusterNode,
} from '@openclaude/protocol'
import { AssistantError } from '../contracts/assistantErrors.js'
import type { AssistantClusterStore } from './clusterStore.js'

export interface ClusterCommandDeps {
  readonly store: AssistantClusterStore
  readonly getSnapshot: (userId: string) => AssistantClusterSnapshot
  readonly wakeNode: (
    userId: string,
    nodeId: string,
    input?: { reason?: string },
  ) => Promise<{ jobId: string; snapshot: AssistantClusterSnapshot }>
  readonly emitPush?: (userId: string, jobId?: string) => void
}

const SEED_RE = /初始化|推荐模板|导入推荐|一键部署|默认集群|\bseed\b|\bstarter\b/i
const PAUSE_ALL_RE = /(?:全员|全部|所有).{0,4}(?:休眠|暂停|停机|停止)|暂停(?:全员|全部|所有)/
const RESUME_ALL_RE = /(?:恢复|启用|解除暂停).{0,4}(?:全员|全部|所有)|(?:全员|全部|所有).{0,4}(?:恢复|启用)/
const WAKE_RE = /^(?:请|帮我)?(?:立即)?(?:唤醒|启动|触发|跑一下|运行)\s*[「"『']?([^「」"'『』，,。]+?)[」"』']?$/
const CREATE_CONNECT_RE =
  /(?:招(?:一个|一位|个|入)?|新建|添加|创建)\s*[「"『']?([^「」"'『』，,。]+?)[」"』']?\s*(?:连给|连接到|连向|交给|对接|汇交给|→|->)\s*[「"『']?([^「」"'『』，,。]+?)[」"』']?$/
const CREATE_ONLY_RE =
  /^(?:请|帮我)?(?:招(?:一个|一位|个|入)?|新建|添加|创建)\s*[「"『']?([^「」"'『』，,。]+?)[」"』']?$/

export function findNodeByNameOrId(nodes: readonly ClusterNode[], query: string): ClusterNode | undefined {
  const cleaned = query.trim().toLowerCase()
  if (!cleaned) return undefined
  if (cleaned === '总控' || cleaned === '个人助理' || cleaned === '助理' || cleaned === 'hub') {
    return nodes.find((n) => n.isHub)
  }
  return (
    nodes.find((n) => n.id.toLowerCase() === cleaned || n.name.toLowerCase() === cleaned) ??
    nodes.find((n) => n.name.toLowerCase().includes(cleaned) || cleaned.includes(n.name.toLowerCase()))
  )
}

function finalizeReply(
  deps: ClusterCommandDeps,
  userId: string,
  reply: string,
  extra?: Partial<AssistantClusterMutateResponse>,
): AssistantClusterMutateResponse {
  deps.store.updateNodeLiveBubble(userId, CLUSTER_HUB_NODE_ID, reply.slice(0, 60))
  deps.emitPush?.(userId, extra?.jobId)
  return { ok: true, reply, ...extra, snapshot: deps.getSnapshot(userId) }
}

function handleSeedCommand(deps: ClusterCommandDeps, userId: string): AssistantClusterMutateResponse {
  const { createdCount } = deps.store.seedStarterCluster(userId)
  const reply =
    createdCount > 0
      ? `已为你导入 ${createdCount} 个常驻岗位与 6 条协作连线，全员默认休眠（0 token），随时可按需唤醒。`
      : '画布已有常驻岗位，无需重复初始化。'
  return finalizeReply(deps, userId, reply)
}

function handlePauseAllCommand(deps: ClusterCommandDeps, userId: string): AssistantClusterMutateResponse {
  const nodes = deps.store.listNodes(userId).filter((n) => !n.isHub && n.status !== 'paused')
  for (const node of nodes) {
    deps.store.patchNode(userId, node.id, { paused: true })
  }
  const reply =
    nodes.length > 0
      ? `已暂停 ${nodes.length} 个常驻岗位，当前零自动唤醒消耗。`
      : '所有常驻岗位当前均已处于暂停状态。'
  return finalizeReply(deps, userId, reply)
}

function handleResumeAllCommand(deps: ClusterCommandDeps, userId: string): AssistantClusterMutateResponse {
  const nodes = deps.store.listNodes(userId).filter((n) => !n.isHub && n.status === 'paused')
  for (const node of nodes) {
    deps.store.patchNode(userId, node.id, { paused: false })
  }
  const reply =
    nodes.length > 0 ? `已恢复 ${nodes.length} 个常驻岗位待命。` : '当前没有处于暂停状态的岗位。'
  return finalizeReply(deps, userId, reply)
}

async function handleWakeCommand(
  deps: ClusterCommandDeps,
  userId: string,
  query: string,
): Promise<AssistantClusterMutateResponse> {
  const matched = findNodeByNameOrId(deps.store.listNodes(userId), query)
  if (!matched) {
    return finalizeReply(deps, userId, `未找到名为「${query}」的节点，请检查名称后再试。`)
  }
  const res = await deps.wakeNode(userId, matched.id, { reason: '自然语言指令唤醒' })
  return finalizeReply(deps, userId, `已唤醒「${matched.name}」开始执行巡检。`, { jobId: res.jobId })
}

function handleCreateCommand(
  deps: ClusterCommandDeps,
  userId: string,
  rawName: string,
  rawTarget?: string,
): AssistantClusterMutateResponse {
  const matchedTemplate = CLUSTER_DEFAULT_TEMPLATES.find(
    (t) => t.name === rawName || t.key === rawName || rawName.includes(t.name),
  )
  const targetNode = rawTarget ? findNodeByNameOrId(deps.store.listNodes(userId), rawTarget) : undefined
  const created = deps.store.createNode(userId, {
    name: rawName,
    ...(matchedTemplate ? { templateKey: matchedTemplate.key } : {}),
    ...(targetNode ? { connectToNodeId: targetNode.id } : {}),
  })
  const parts = [`已新建常驻岗位「${created.node.name}」`]
  if (targetNode && created.createdEdge) {
    parts.push(`并连向「${targetNode.name}」`)
  } else if (rawTarget && !targetNode) {
    parts.push(`（未找到目标节点「${rawTarget}」，已先独立入驻）`)
  }
  if (created.cycleDetected) {
    parts.push(`，检测到回路已自动启用 ${created.clampedMaxHops} 跳防死循环熔断`)
  }
  return finalizeReply(deps, userId, `${parts.join('')}。`, {
    createdNodeId: created.node.id,
    ...(created.createdEdge ? { createdEdgeId: created.createdEdge.id } : {}),
    ...(created.cycleDetected !== undefined ? { cycleDetected: created.cycleDetected } : {}),
    ...(created.clampedMaxHops !== undefined ? { clampedMaxHops: created.clampedMaxHops } : {}),
  })
}

export async function executeClusterCommand(
  deps: ClusterCommandDeps,
  userId: string,
  input: ClusterCommandRequest,
): Promise<AssistantClusterMutateResponse> {
  const text = input.text?.trim()
  if (!text || text.length > 1000 || text.includes('\0')) {
    throw new AssistantError(400, 'INVALID_COMMAND_TEXT')
  }
  deps.store.ensureHub(userId)
  if (SEED_RE.test(text)) return handleSeedCommand(deps, userId)
  if (PAUSE_ALL_RE.test(text)) return handlePauseAllCommand(deps, userId)
  if (RESUME_ALL_RE.test(text)) return handleResumeAllCommand(deps, userId)

  const wakeMatch = text.match(WAKE_RE)
  if (wakeMatch) return handleWakeCommand(deps, userId, wakeMatch[1]!.trim())

  const createConnect = text.match(CREATE_CONNECT_RE)
  if (createConnect) {
    return handleCreateCommand(deps, userId, createConnect[1]!.trim(), createConnect[2]!.trim())
  }
  const createOnly = text.match(CREATE_ONLY_RE)
  if (createOnly) {
    return handleCreateCommand(deps, userId, createOnly[1]!.trim())
  }

  return finalizeReply(
    deps,
    userId,
    '已收到指令。支持快捷操作：初始化推荐模板、招一个「论文雷达」连给「深度研判员」、唤醒 <节点名>、全员暂停、恢复全部。',
  )
}
