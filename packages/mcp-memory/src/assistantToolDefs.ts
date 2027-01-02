// 个人助理总管模式（OCV5-1228）受限瞬时编排工具定义（纯数据模块，无副作用）。
// 顺序必须与 toolNames.ts 的 MEMORY_MCP_ASSISTANT_TOOL_NAMES /
// @openclaude/protocol 的 ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES 100% 一致。

const CLUSTER_MUTATE_SINGLE_ACTIONS = [
  'create_node',
  'update_node',
  'delete_node',
  'configure_webhook',
  'delete_webhook',
  'create_edge',
  'update_edge',
  'delete_edge',
  'relayout',
  'pause_all',
  'resume_all',
] as const

const CLUSTER_MUTATE_FIELDS = {
  nodeId: { type: 'string' },
  name: { type: 'string' },
  role: { type: 'string' },
  icon: { type: 'string', enum: ['hub', 'radar', 'brain', 'pen', 'code', 'shield', 'spark'] },
  targetAgentId: { type: 'string' },
  reportMode: { type: 'string', enum: ['direct','copy','handoff','escalate'],
    description: 'direct=站内直报用户，copy=仅留工作台账供查阅，handoff=沿连线交给下游执行，escalate=异常直报、仅明确请求协作才唤醒已连接的个人助理。已有普通专业岗位间的任务连线独立生效。体验审核策略下，内部跟进不直报用户。' },
  modelTier: { type: 'string', enum: ['fast', 'balanced', 'heavy'] },
  model: {
    type: 'string',
    description: '可选：指定具体模型 slug；传空字符串则清除并恢复按 modelTier 自动映射。',
  },
  duty: { type: 'string' },
  memory: { type: 'string' },
  paused: { type: 'boolean' },
  scheduleMode: { type: 'string', enum: ['manual', 'interval'] },
  intervalHours: { type: 'number', enum: [1, 6, 12, 24] },
  maxWakesPerDay: { type: 'number' },
  webhookEnabled: { type: 'boolean' },
  requireSignature: { type: 'boolean' },
  promptTemplate: { type: 'string' },
  cooldownSeconds: { type: 'number' },
  rotateSecret: { type: 'boolean' },
  connectToNodeId: { type: 'string' },
  connectFromNodeId: { type: 'string' },
  edgeLabel: { type: 'string' },
  templateKey: { type: 'string' },
  ref: { type: 'string' },
  edgeId: { type: 'string' },
  fromNodeId: { type: 'string' },
  toNodeId: { type: 'string' },
  label: { type: 'string' },
  trigger: { type: 'string', enum: ['non_silent', 'always'] },
  cooldownMinutes: { type: 'number' },
  maxHops: { type: 'number' },
} as const

export const ASSISTANT_MCP_TOOLS = [
  {
    name: 'assistant_dispatch_async',
    description:
      '立即后台异步派活并在 <2s 返回，不阻塞用户对话；严禁替 Worker 写长篇技术方案，只需传达清晰目标与必要上下文锚点，留空 targetAgentId/model 时由网关无感智能路由。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: '清晰的任务目标与交付标准（仅传目标与关键约束，不写长篇实现方案）。',
        },
        context: {
          type: 'string',
          description: '可选：补充背景锚点（文件路径、已有上下文或用户偏好）。',
        },
        targetAgentId: {
          type: 'string',
          description: '可选：指定专家 Agent ID；留空时由网关自动路由到最合适的专家。',
        },
        model: {
          type: 'string',
          description: '可选：指定模型；留空时由网关按路由决策自动选择。',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh'],
          description: '可选：推理强度。',
        },
        execMode: {
          type: 'string',
          enum: ['single_worker', 'swarm_parallel', 'roundtable_debate'],
          description: '可选：后台执行拓扑模式。',
        },
        notifyPolicy: {
          type: 'string',
          enum: ['immediate', 'quiet_pill', 'digest'],
          description: '可选：完成通知策略。',
        },
        operationId: {
          type: 'string',
          description: '可选：幂等操作键（如 op-...）；同键重试不重复派活。',
        },
      },
      required: ['goal'],
    },
  },
  {
    name: 'assistant_worker_status',
    description: '查询后台在飞任务与未读进展（调 GET /api/assistant/inflight），瞬间返回不阻塞。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '可选：按指定 jobId 过滤状态。' },
        includeCompleted: { type: 'boolean', description: '可选：是否包含近期已完成项。' },
      },
    },
  },
  {
    name: 'assistant_worker_cancel',
    description: '精确停止指定后台任务（调 POST /api/assistant/workers/:jobId/cancel）。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '要停止的后台任务 jobId。' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'assistant_worker_steer',
    description:
      '向正在执行中的后台任务实时追加要求或纠偏（调 POST /api/assistant/workers/:jobId/steer），活跃蜂群/圆桌原生传达，单专家无缝取消重派并保留原进度，瞬间返回不阻塞。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '正在执行中的后台任务 jobId。' },
        message: { type: 'string', description: '用户的最新补充要求、纠偏指令或范围调整（1-16000 字）。' },
      },
      required: ['jobId', 'message'],
    },
  },
  {
    name: 'assistant_confirmation_resolve',
    description:
      '在用户于当前对话中明确口头同意、批准或取消后，直接落实待确认项（派发风险确认卡或平台工具/连接器确认），免去用户再去点击按钮；防注入拦截或浏览器登录接管仍由用户在页面处理。',
    inputSchema: {
      type: 'object',
      properties: {
        confirmationId: {
          type: 'string',
          description: '待确认项 ID（如 cfm-...、turn_permission:... 或 connector_write:...）。',
        },
        action: {
          type: 'string',
          enum: ['confirm', 'cancel'],
          description: 'confirm=确认继续执行，cancel=取消该待确认项。',
        },
        userApprovalQuote: {
          type: 'string',
          description: '用户在当前对话中明确口头确认/取消的原话或要点摘要（1-300 字，写入审计日志）。',
        },
      },
      required: ['confirmationId', 'action', 'userApprovalQuote'],
    },
  },
  {
    name: 'assistant_session_list',
    description: '列出用户后台工作会话摘要（调 GET /api/assistant/sessions）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: '可选：是否包含已归档会话（默认 false）。' },
        limit: { type: 'number', description: '可选：返回会话数量上限（1-50）。' },
      },
    },
  },
  {
    name: 'assistant_session_peek',
    description:
      '读取指定工作会话最近几条进展摘要（限量不倾倒全历史，调 GET /api/assistant/sessions/:id/peek）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标工作会话 ID。' },
        limit: { type: 'number', description: '可选：最多读取最近几条消息摘要（默认 5，上限 10）。' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'assistant_session_create',
    description: '新建后台持久化工作会话并可选异步发送首条指令（调 POST /api/assistant/sessions）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '新工作会话标题。' },
        agentId: { type: 'string', description: '可选：绑定的专家 Agent ID。' },
        initialPrompt: { type: 'string', description: '可选：创建后立即异步发送的首条指令。' },
        notifyPolicy: {
          type: 'string',
          enum: ['immediate', 'quiet_pill', 'digest'],
          description: '可选：完成通知策略。',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'assistant_session_send_async',
    description:
      '向已有工作会话异步发送下一轮指令或补充纠偏（单跳防环，立即返回，调 POST /api/assistant/sessions/:id/send-async）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标工作会话 ID。' },
        message: { type: 'string', description: '要异步发送的指令或纠偏说明。' },
        notifyPolicy: {
          type: 'string',
          enum: ['immediate', 'quiet_pill', 'digest'],
          description: '可选：完成通知策略。',
        },
        operationId: { type: 'string', description: '可选：幂等操作键（如 op-...）。' },
      },
      required: ['sessionId', 'message'],
    },
  },
  {
    name: 'assistant_session_archive',
    description:
      '将会话收起归档（可恢复，不物理删除；调 POST /api/assistant/sessions/:id/archive）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标工作会话 ID。' },
        archived: {
          type: 'boolean',
          description: '可选：true 归档收起（默认），false 恢复取消归档。绝不物理删除。',
        },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'assistant_cluster_get',
    description:
      '只读查看常驻集群成果、拓扑与待拍板项。体验审核策略下，例行摘要只列界面变化、影响使用的指标退步或未达标，技术事项由岗位跟进。',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '可选：聚焦查看单个节点的完整详情、记忆与日志。' },
        includeInternal: { type: 'boolean', description: '仅用户主动查询内部进度、复验或技术台账时设为 true，不用于例行简报。' },
        outcomesOnly: { type: 'boolean', description: '晨报、晚报优先设为 true。最多 10 项摘要，不含日志、记忆或报告原文。累计统计不是个人待审数。' },
      },
    },
  },
  {
    name: 'assistant_cluster_mutate',
    description:
      '个人助理负责配置与协调，不默认代处理结果。平台告警值守优先用 templateKey=alert-watch 和 reportMode=escalate；普通独立交付用 direct。模板默认按需，按用户要求另设频率和额度。编排常驻 Agent 集群结构与配置：建/改/删节点、建/改/删连线、一键整理排版、全员暂停/恢复，或用 batch 一次完成多节点建队+连线+排版（支持节点 ref 别名互连）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...CLUSTER_MUTATE_SINGLE_ACTIONS, 'batch'],
          description: '编排动作类型；多步建队优先用 batch。',
        },
        ...CLUSTER_MUTATE_FIELDS,
        operations: {
          type: 'array',
          maxItems: 20,
          description: 'batch 顺序操作列表（最多 20 步）；create_node 可设 ref 供后续步骤引用。',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: [...CLUSTER_MUTATE_SINGLE_ACTIONS] },
              ...CLUSTER_MUTATE_FIELDS,
            },
            required: ['action'],
          },
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'assistant_cluster_operate',
    description:
      '执行常驻集群运行动作：唤醒节点（高风险自动触发待拍板确认卡）、原地插话纠偏（Steer）、测试连线交接或发送测试 Webhook 事件。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['wake_node', 'steer_node', 'test_edge', 'test_webhook'],
          description:
            'wake_node=唤醒节点，steer_node=原地插话纠偏，test_edge=测试连线交接，test_webhook=发送测试 Webhook 事件。',
        },
        nodeId: { type: 'string', description: '目标节点 ID（wake_node/steer_node/test_webhook 必填）。' },
        conversation: { type: 'boolean', description: 'wake_node：用户要求直接问岗位时与 prompt 一起使用，仅在岗位对话中回答，不触发下游。' },
        prompt: { type: 'string', description: '可选（wake_node）：本次唤醒补充指令。' },
        reason: { type: 'string', description: '可选（wake_node）：本次唤醒原因。' },
        message: { type: 'string', description: '纠偏指令内容（steer_node 必填）。' },
        edgeId: { type: 'string', description: '目标连线 ID（test_edge 必填）。' },
        payload: { type: 'object', description: '可选（test_webhook）：自定义测试事件载荷。' },
      },
      required: ['action'],
    },
  },
]

/**
 * 个人助理总管模式（OCV5-1252 P2）专属严格只读长期记忆检索工具。
 * 独立于 `ASSISTANT_MCP_TOOLS`（后者与 `ASSISTANT_ORCHESTRATOR_MCP_TOOL_NAMES` 锁步），
 * 仅在 `OPENCLAUDE_ASSISTANT_ORCHESTRATOR=1` 下注册暴露，绝不提供任何写/删接口。
 */
export const ASSISTANT_READONLY_MEMORY_TOOLS = [
  {
    name: 'memory_core_search',
    description: '只读检索长期核心记忆（用户偏好、既有约定与重要项目决定），不修改任何记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或自然语言问题。' },
        limit: { type: 'number', description: '可选：最多返回条数（1-20，默认 5）。' },
        offset: { type: 'number', description: '可选：分页偏移（>=0，默认 0）。' },
        deep: { type: 'boolean', description: '可选：初次检索未完成时，允许更长的语义检索时间。不扩大记忆范围。' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_session_search',
    description: '只读检索过往历史会话摘要与讨论结论，用于回顾上下文，不修改会话。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或问题。' },
        limit: { type: 'number', description: '可选：最多返回条数（1-20，默认 5）。' },
        agentId: { type: 'string', description: '可选：限定按某个专家 Agent ID 过滤历史会话。' },
        summarize: { type: 'boolean', description: '可选：是否附带命中会话的精简摘要。' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_archival_search',
    description: '只读检索归档长期资料库（Archival Memory），仅查询不写入不删除。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或主题。' },
        limit: { type: 'number', description: '可选：最多返回条数（1-20，默认 5）。' },
      },
      required: ['query'],
    },
  },
] as const

