/**
 * v3 master → user-container bridge API allowlist.
 *
 * These paths may bypass the container's random personal accessToken when all
 * bridge bindings are valid: source IP is the docker bridge gateway,
 * X-OpenClaude-Container-Id matches env.OC_CONTAINER_ID, and
 * X-OpenClaude-Bridge-Nonce matches env.OC_BRIDGE_NONCE.
 *
 * Keep this list deliberately small. It is shared by:
 *   - container gateway `checkBridgeBypass()`; and
 *   - commercial master `containerApiProxy` route matching.
 */

export interface BridgeApiAllowRule {
  label: string
  re: RegExp
  methods: ReadonlySet<string>
  /** True when the commercial master may proxy this route to a per-user container. */
  proxyFromCommercial: boolean
}

export const SKILL_LEARNING_BRIDGE_HEADER = 'x-openclaude-skill-learning'
export { CODEX_NATIVE_BRIDGE_HEADER } from './contracts/nativeBridge.js'
export {
  COLLAB_BRIDGE_SESSION_HEADER, COLLAB_BRIDGE_AGENT_HEADER, COLLAB_BRIDGE_MODEL_HEADER,
  COLLAB_BRIDGE_SESSION_ID_RE, COLLAB_BRIDGE_AGENT_ID_RE, COLLAB_BRIDGE_MODEL_ID_RE,
  parseTrustedCollabParentHeaders, type TrustedCollabParent,
} from './contracts/collabBridgeIdentity.js'

const M = (...methods: string[]) => new Set(methods)

export const BRIDGE_API_ALLOWLIST: readonly BridgeApiAllowRule[] = [
  // Existing v3 file/media proxy bypass. Handled by containerFileProxy on the master side.
  {
    label: '/api/file',
    re: /^\/api\/file$/,
    methods: M('GET', 'HEAD'),
    proxyFromCommercial: false,
  },
  {
    label: '/api/media/:file',
    re: /^\/api\/media\/.+$/,
    methods: M('GET', 'HEAD'),
    proxyFromCommercial: false,
  },

  {
    label: '/api/assistant/primary-session',
    re: /^\/api\/assistant\/primary-session$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/inbox/mark-read',
    re: /^\/api\/assistant\/inbox\/mark-read$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/inflight',
    re: /^\/api\/assistant\/inflight$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/dispatch',
    re: /^\/api\/assistant\/dispatch$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/confirmations/:id/resolve',
    re: /^\/api\/assistant\/confirmations\/(?!.*\.\.)(?:[a-zA-Z0-9_:@.-]|%3[aA]|%40)+\/resolve$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/workers/:jobId/cancel',
    re: /^\/api\/assistant\/workers\/[a-zA-Z0-9_-]+\/cancel$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/workers/:jobId/retry',
    re: /^\/api\/assistant\/workers\/[a-zA-Z0-9_-]+\/retry$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/workers/:jobId/steer',
    re: /^\/api\/assistant\/workers\/[a-zA-Z0-9_-]+\/steer$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/artifacts',
    re: /^\/api\/assistant\/artifacts$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/artifacts/preview',
    re: /^\/api\/assistant\/artifacts\/preview$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/office',
    re: /^\/api\/assistant\/office$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster',
    re: /^\/api\/assistant\/cluster$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/seed',
    re: /^\/api\/assistant\/cluster\/seed$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes',
    re: /^\/api\/assistant\/cluster\/nodes$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+$/,
    methods: M('PATCH', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/wake',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/wake$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/steer',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/steer$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/webhook',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/webhook$/,
    methods: M('POST', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/webhook/test',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/webhook\/test$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/runs',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/runs$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/nodes/:id/runs/:runId',
    re: /^\/api\/assistant\/cluster\/nodes\/[a-zA-Z0-9_-]+\/runs\/[a-zA-Z0-9_-]+$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/webhooks/:hookId',
    re: /^\/api\/assistant\/cluster\/webhooks\/[a-zA-Z0-9_-]+$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/edges',
    re: /^\/api\/assistant\/cluster\/edges$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/edges/:id',
    re: /^\/api\/assistant\/cluster\/edges\/[a-zA-Z0-9_-]+$/,
    methods: M('PATCH', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/edges/:id/test',
    re: /^\/api\/assistant\/cluster\/edges\/[a-zA-Z0-9_-]+\/test$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/relayout',
    re: /^\/api\/assistant\/cluster\/relayout$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/cluster/command',
    re: /^\/api\/assistant\/cluster\/command$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/preferences',
    re: /^\/api\/assistant\/preferences$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/preferences/reset-learning',
    re: /^\/api\/assistant\/preferences\/reset-learning$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/schedules',
    re: /^\/api\/assistant\/schedules$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/schedules/:id',
    re: /^\/api\/assistant\/schedules\/[a-zA-Z0-9_-]+$/,
    methods: M('PATCH', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/metrics',
    re: /^\/api\/assistant\/metrics$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/sessions',
    re: /^\/api\/assistant\/sessions$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/sessions/:id/peek',
    re: /^\/api\/assistant\/sessions\/[a-zA-Z0-9_-]+\/peek$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/assistant/sessions/:id/actions',
    re: /^\/api\/assistant\/sessions\/[a-zA-Z0-9_-]+\/(?:send-async|archive|orchestrator-mode)$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },

  // P0/P1 commercial-safe user-container management APIs. These are host-dangerous
  // only when served by the master singleton; proxied to a user's own container they
  // operate on that user's isolated volume/session state.
  {
    // 用户在自己隔离容器内列举与创建个人私用专家（POST 由 agentHandlers 严格白名单校验
    // 并强制打上 source:'private'，且剥离 cwd/permissionMode/mcpServers/toolsets 等高危字段；
    // 无 source 的已退役幽灵 seed 仍被 listCollaboratorAgents 排除）。
    label: '/api/agents',
    re: /^\/api\/agents$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    // Server-side feature flags for the web UI: three booleans read from the
    // container env (protocol/serverFeatures). The rest of /api/config stays host-only.
    label: '/api/features',
    re: /^\/api\/features$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/collaboration-config',
    re: /^\/api\/collaboration-config$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id',
    re: /^\/api\/agents\/[^/]+$/,
    methods: M('GET', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/persona',
    re: /^\/api\/agents\/[^/]+\/persona$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/browser/live',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/browser\/live$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/browser/action',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/browser\/action$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/memory/:target',
    re: /^\/api\/agents\/[^/]+\/memory\/(memory|user)$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    // Container-only media manager. The handler also requires the self-hosted runtime.
    label: '/api/agents/main/memory/media',
    re: /^\/api\/agents\/main\/memory\/media$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    // Privacy-minimized per-user usage dashboard. The container handler only
    // returns counters, latency percentiles and the caller's own session titles.
    label: '/api/agents/:id/memory/usage',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/memory\/usage$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    // OpenViking B1 context view: metadata of the user's own memory sources and live
    // turn policy (no content, session key or turnId). Read-only.
    label: '/api/agents/:id/memory/context',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/memory\/context$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/context-health',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/context-health$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/context-hygiene/run',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/context-hygiene\/run$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/context-hygiene/history',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/context-hygiene\/history$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/memory/archive',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/memory\/archive$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/memory/archive/restore',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/memory\/archive\/restore$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    // memdir 单条记忆文件 CRUD。:file 用 [^/]+(容器 handler 再过 basename+MEMORY_FILE_RE
    // 双保险,拒 `..`/非法名),桥门不比 handler 更松。操作用户自己容器卷内的记忆文件,故 proxy。
    label: '/api/agents/:id/memory/files/:file',
    re: /^\/api\/agents\/[^/]+\/memory\/files\/[^/]+$/,
    methods: M('GET', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    // Auto-Dream 用户侧只读报告。容器 handler 只返回严格白名单投影，不暴露模型、
    // prompt、原始会话/记忆正文或内部错误；商业宿主仍按登录 uid 只代理进自己的容器。
    label: '/api/agents/:id/auto-dream-report',
    re: /^\/api\/agents\/[^/]+\/auto-dream-report$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/auto-dream-optimizer',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/auto-dream-optimizer/cancel',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer\/cancel$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/auto-dream-optimizer/proposals/:proposalId/:action',
    re: /^\/api\/agents\/[A-Za-z0-9_-]+\/auto-dream-optimizer\/proposals\/[0-9a-f]{32}\/(apply|dismiss)$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/skills',
    re: /^\/api\/agents\/[^/]+\/skills$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/agents/:id/skills/:name',
    re: /^\/api\/agents\/[^/]+\/skills\/[^/]+$/,
    methods: M('GET', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    // Cursor MCP `ask_user` 在容器内运行,经 bridge 把提问卡推到 Web。
    // handler 仅 POST;sessionKey 必须命中本容器会话且 session.agentId === :id。
    label: '/api/agents/:id/ask-user',
    re: /^\/api\/agents\/[a-zA-Z0-9_-]+\/ask-user$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  // Management only: the master additionally enforces selfhost and an active owner.
  {
    label: '/api/codex-native',
    re: /^\/api\/codex-native$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  // User-level shared skill library (agentId-less). Proxied to the user's own
  // container, where it operates on that user's shared/legacy skill volume.
  {
    label: '/api/skills',
    re: /^\/api\/skills$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/lifecycle/settings',
    re: /^\/api\/skills\/lifecycle\/settings$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/archive',
    re: /^\/api\/skills\/archive$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/archive/restore',
    re: /^\/api\/skills\/archive\/restore$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/archive',
    re: /^\/api\/skills\/[a-z0-9-]+\/archive$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name',
    re: /^\/api\/skills\/[^/]+$/,
    methods: M('GET', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  // SkillOpt training (async; train → diff → confirm-merge). All operate on the user's
  // OWN container skill volume, so they must be proxied to the container (and the
  // container re-validates incoming bridge requests against this same allowlist).
  {
    label: '/api/skills/:name/files',
    re: /^\/api\/skills\/[a-z0-9-]+\/files$/,
    methods: M('PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/history',
    re: /^\/api\/skills\/[a-z0-9-]+\/history$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/restore',
    re: /^\/api\/skills\/[a-z0-9-]+\/restore$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/evals',
    re: /^\/api\/skills\/[a-z0-9-]+\/evals$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/eval-run',
    re: /^\/api\/skills\/[a-z0-9-]+\/eval-run$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-eval/:runId',
    re: /^\/api\/skill-eval\/[A-Za-z0-9_-]+$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    // P1 AI 生成评测用例:启动(skill 名段 [a-z0-9-]+ 与容器路由一致)+ 状态轮询。
    // 与 /api/skills/:name/eval-run + /api/skill-eval/:runId 完全对齐(生成不落库,
    // 只回草稿供编辑器审阅保存,写仍走 PUT /api/skills/:name/evals)。
    label: '/api/skills/:name/evals/generate',
    re: /^\/api\/skills\/[a-z0-9-]+\/evals\/generate$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-eval-gen/:runId',
    re: /^\/api\/skill-eval-gen\/[A-Za-z0-9_-]+$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skills/:name/train',
    // skill name segment matches the container route exactly ([a-z0-9-]+) so the
    // bridge gate is no looser than the handler (rejects %2F/%5C/uppercase/dots).
    re: /^\/api\/skills\/[a-z0-9-]+\/train$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    // 集合端点:训练 run 列表(找回入口)。精确匹配,不吞 :runId 形态。
    label: '/api/skill-training',
    re: /^\/api\/skill-training$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-training/:runId',
    re: /^\/api\/skill-training\/[A-Za-z0-9_-]+$/,
    methods: M('GET', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-training/:runId/drafts',
    re: /^\/api\/skill-training\/[A-Za-z0-9_-]+\/drafts$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-training/:runId/drafts/:name',
    // draft :name is a skill name → match the container's [a-z0-9-]+ exactly.
    re: /^\/api\/skill-training\/[A-Za-z0-9_-]+\/drafts\/[a-z0-9-]+$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-training/:runId/drafts/:name/comment',
    re: /^\/api\/skill-training\/[A-Za-z0-9_-]+\/drafts\/[a-z0-9-]+\/comment$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/skill-training/:runId/merge',
    re: /^\/api\/skill-training\/[A-Za-z0-9_-]+\/merge$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  // v5 轻量组队重构:旧「团队」重后端(team_run 服务端实体 + /api/agent-teams、
  // /api/team-runs* 路由)已整套删除(gateway 路由/handler、storage teamRunStore、
  // /ws/agent 入口皆已移除),组队 = main 队长 turn 级自主 delegate_task。
  // host 侧 commercial router 的 BLOCKED_FOR_USER_RULES 仍保留 team 条目作为 deny 兜底。

  { label: '/api/cron', re: /^\/api\/cron$/, methods: M('GET', 'POST'), proxyFromCommercial: true },
  {
    // 必须写在 /api/cron/:id 之前:first-match,否则 GET /api/cron/channels 会被当成 job id。
    label: '/api/cron/channels',
    re: /^\/api\/cron\/channels$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/cron/:id',
    re: /^\/api\/cron\/[^/]+$/,
    methods: M('GET', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/cron/:id/run',
    re: /^\/api\/cron\/[^/]+\/run$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/cron/:id/runs',
    re: /^\/api\/cron\/[^/]+\/runs$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },

  // Taskboard (`/api/board/*`). 每条子路径 + method 都要有条目,且必须
  // proxyFromCommercial:true,否则 commercial 不代理进容器,containerRouteProxyClosure 红。
  {
    label: '/api/board/projects',
    re: /^\/api\/board\/projects$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id',
    re: /^\/api\/board\/projects\/[^/]+$/,
    methods: M('GET', 'PATCH', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/board',
    re: /^\/api\/board\/projects\/[^/]+\/board$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/context',
    re: /^\/api\/board\/projects\/[^/]+\/context$/,
    methods: M('GET', 'PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/ensure',
    re: /^\/api\/board\/projects\/[^/]+\/ensure$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/workspace',
    re: /^\/api\/board\/projects\/[^/]+\/workspace$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/workspace/file',
    re: /^\/api\/board\/projects\/[^/]+\/workspace\/file$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/context/preview',
    re: /^\/api\/board\/projects\/[^/]+\/context\/preview$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/memories',
    re: /^\/api\/board\/projects\/[^/]+\/memories$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    // Item path is in server.ts dispatch even when the handler 404s today.
    // Family-closure (#201) requires an explicit claim next to collection/action.
    label: '/api/board/projects/:id/memories/:id',
    re: /^\/api\/board\/projects\/[^/]+\/memories\/[^/]+$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/projects/:id/memories/:id/:action',
    re: /^\/api\/board\/projects\/[^/]+\/memories\/[^/]+\/(promote|reject|deprecate|restore)$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/runs/:id/context',
    re: /^\/api\/board\/runs\/[^/]+\/context$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets',
    re: /^\/api\/board\/tickets$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id',
    re: /^\/api\/board\/tickets\/[^/]+$/,
    methods: M('GET', 'PATCH'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/:action',
    re: /^\/api\/board\/tickets\/[^/]+\/(ready|claim|advance|block|approve|reject|done|cancel|comment|patrol|stop|move)$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/runs',
    re: /^\/api\/board\/tickets\/[^/]+\/runs$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/relations',
    re: /^\/api\/board\/tickets\/[^/]+\/relations$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/comments',
    re: /^\/api\/board\/tickets\/[^/]+\/comments$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/activity',
    re: /^\/api\/board\/tickets\/[^/]+\/activity$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/tickets/:id/timeline',
    re: /^\/api\/board\/tickets\/[^/]+\/timeline$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/pipelines',
    re: /^\/api\/board\/pipelines$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/pipelines/:id',
    re: /^\/api\/board\/pipelines\/[^/]+$/,
    methods: M('GET', 'PATCH'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/pipelines/:id/reorder',
    re: /^\/api\/board\/pipelines\/[^/]+\/reorder$/,
    methods: M('PUT'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/pipelines/:id/stages',
    re: /^\/api\/board\/pipelines\/[^/]+\/stages$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/stages/:id',
    re: /^\/api\/board\/stages\/[^/]+$/,
    methods: M('GET', 'PATCH'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/runs/:id',
    re: /^\/api\/board\/runs\/[^/]+$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/relations/:id',
    re: /^\/api\/board\/relations\/[^/]+$/,
    methods: M('DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/agents',
    re: /^\/api\/board\/agents$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/settings',
    re: /^\/api\/board\/settings$/,
    methods: M('GET', 'PATCH'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/stats/cost',
    re: /^\/api\/board\/stats\/cost$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/templates',
    re: /^\/api\/board\/templates$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/templates/:id',
    re: /^\/api\/board\/templates\/[^/]+$/,
    methods: M('GET', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/templates/:id/apply',
    re: /^\/api\/board\/templates\/[^/]+\/apply$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/board/reports/weekly',
    re: /^\/api\/board\/reports\/weekly$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },

  {
    label: '/api/tasks',
    re: /^\/api\/tasks$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/tasks/:id',
    re: /^\/api\/tasks\/[A-Za-z0-9_-]+$/,
    methods: M('GET', 'POST', 'PUT', 'DELETE'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/tasks-executions',
    re: /^\/api\/tasks-executions$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  // Webhooks management + test trigger + bridge-authenticated inbound trigger.
  // External inbound hits commercial master's HMAC-signed `/api/webhooks/in/:uid/:id/:token`,
  // which verifies token + active account before forwarding here with bridge HMAC.
  {
    label: '/api/webhooks',
    re: /^\/api\/webhooks$/,
    methods: M('GET', 'POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/webhooks/:id/test',
    re: /^\/api\/webhooks\/[a-zA-Z0-9_-]+\/test$/,
    methods: M('POST'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/webhooks/:id/logs',
    re: /^\/api\/webhooks\/[a-zA-Z0-9_-]+\/logs$/,
    methods: M('GET'),
    proxyFromCommercial: true,
  },
  {
    label: '/api/webhooks/:id',
    re: /^\/api\/webhooks\/[a-zA-Z0-9_-]+$/,
    methods: M('POST', 'PUT', 'PATCH', 'DELETE'),
    proxyFromCommercial: true,
  },
]

export function matchBridgeApiAllowlist(path: string, method: string): BridgeApiAllowRule | null {
  const normalizedMethod = method.toUpperCase()
  for (const rule of BRIDGE_API_ALLOWLIST) {
    if (!rule.methods.has(normalizedMethod)) continue
    if (rule.re.test(path)) return rule
  }
  return null
}

export function matchCommercialContainerApiProxy(
  path: string,
  method: string,
): BridgeApiAllowRule | null {
  const rule = matchBridgeApiAllowlist(path, method)
  return rule?.proxyFromCommercial ? rule : null
}
