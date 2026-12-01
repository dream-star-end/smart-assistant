// openclaude-memory MCP server 对模型暴露的工具「完整定义」纯数据模块。
//
// 为什么单独成文件:index.ts 是带顶层 await + stdio server.connect 的入口模块,单测直接
// import 会真的去连 stdio transport(见 delegateFanout.ts 同款理由)。把 TOOLS /
// SKILL_PROPOSE_TOOL 抽成零副作用纯数据后,`__tests__/toolNames.test.ts` 能直接 import
// 断言「TOOLS 的 name 序列 === toolNames.ts 的 MEMORY_MCP_TOOL_NAMES」,把两处名单锁步——
// 新增工具漏登记任一侧都会红(前端漏登记会把工具卡渲染成「记忆: <英文>」兜底标签)。
//
// NOTE: recall/archival 工具(session_search / archival_*)有意不在此表——它们已迁到
// 一次性 `oc-memory` CLI(持久 stdio 传输脆弱,崩溃会挂死 codex);Core `memory` 工具
// 已彻底退役(memdir — Core 记忆改为直接文件编辑)。切勿在此回加。
import { TASKBOARD_TICKET_PRIORITIES, TASKBOARD_TICKET_SEVERITIES, TASKBOARD_TICKET_STATUSES, TASKBOARD_TICKET_TYPES } from './taskboardEnums.js'

export const TOOLS = [
  {
    name: 'skill_list',
    description: [
      'List all available skill names and descriptions for an inventory or catalog audit.',
      'For a specific task, use `skill_search` to find relevant skills, or `skill_view` when the name is known.',
      'Do not list the full catalog at the start of every task. Metadata only; use `skill_view` for instructions.',
    ].join('\n'),
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'skill_search',
    description: [
      'Search available skills by name, description, tags, and related_skills.',
      'Use this before `skill_view` when you need a relevant skill but do not know its exact name.',
      'Also use this before `skill_save` to avoid creating duplicate skills.',
      'Returns metadata only; call `skill_view(name)` for full instructions.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query, e.g. "deploy", "定时任务", "skill search"',
        },
        limit: {
          type: 'number',
          default: 5,
          description: 'Max results to return (clamped to 1..25)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'skill_view',
    description: [
      'Load the full instructions of a named skill (tier-2 progressive disclosure).',
      'Optionally pass `subfile` to load a referenced file inside the skill directory.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        subfile: {
          type: 'string',
          description: 'Optional path inside the skill dir, e.g. references/api.md',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'skill_save',
    description: [
      'Distill a successful task resolution into a reusable skill for future use.',
      'Call this AFTER completing a complex multi-step task that could reasonably come up again.',
      '',
      'Provide:',
      '  name        — lowercase, hyphenated, unique (a-z 0-9 -, max 64 chars)',
      '  description — 1-2 sentence summary of when to use it (max 1024 chars)',
      '  body        — full markdown instructions: overview, prerequisites, steps, examples',
      '  version     — optional semver (N.N.N); omitted defaults to 1.0.0 for new skills or auto-bumps patch on update',
      '  tags        — optional array of topical tags',
      '  force       — optional; set true to skip the near-duplicate check',
      '',
      'Updating an existing skill preserves sibling files (scripts/, references/, etc.) in the skill directory.',
      '',
      'Before creating a NEW skill, this checks whether a semantically similar',
      'skill already exists. If one does, the save is declined with a pointer to',
      'it — prefer updating that skill (skill_save with its name) over adding a',
      'near-duplicate. Pass force:true to create anyway.',
      '',
      'The skill is stored under your agent home and will appear in `skill_list` next session.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        body: { type: 'string' },
        version: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        related_skills: { type: 'array', items: { type: 'string' } },
        force: { type: 'boolean' },
      },
      required: ['name', 'description', 'body'],
    },
  },
  {
    name: 'skill_delete',
    description:
      'Delete a skill by name. Use sparingly — only when the skill is clearly wrong or obsolete.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  // ── Reminder / scheduled task ──
  // 定时任务的唯一权威 = gateway cron(与网页「管理中心 → 定时任务」同一数据),
  // 本工具族(create/list/update/delete)全部经 gateway /api/cron* 读写。
  {
    name: 'create_reminder',
    description: [
      '创建一个定时提醒或定时任务。用户说"5分钟后提醒我吃饭"或"每天9点晨练"时使用此工具。',
      '',
      'schedule 格式为 5 字段 crontab: 分 时 日 月 周 (用户本地时区)。',
      '- 相对时间:"5分钟后" → 计算出具体的分和时,构造一次性 cron',
      '- 绝对时间:"15:30" → "30 15 <今日> <本月> *"',
      '- 重复:"每天9点" → "0 9 * * *"',
      '',
      'oneshot=true 表示只执行一次,false 表示重复执行。',
      '',
      'kind="reminder"(默认): message 作为提醒内容原样播报给用户。',
      'kind="task": message 作为到点要执行的任务指令(如"汇总本周进展并推送"),届时会真的执行。',
      '',
      'resume="origin-session": 到点在【当前这条对话】开一轮新 turn 继续(带着原历史)。',
      '用户说「过一会儿再在这条对话里继续」时用它,并配 kind="task"。',
      '默认 isolated: 另开隔离会话执行,不读本对话历史。',
      '禁止传 sessionId / originSessionKey —— 网关从当前对话盖章。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        schedule: { type: 'string', description: '5字段 crontab 表达式 (用户本地时区)' },
        message: { type: 'string', description: '提醒内容或任务指令' },
        oneshot: { type: 'boolean', description: '是否一次性 (默认 true)', default: true },
        kind: {
          type: 'string',
          enum: ['reminder', 'task'],
          description: 'reminder=到点播报内容(默认); task=到点执行 message 里的任务指令',
        },
        deliver: {
          type: 'string',
          enum: ['webchat', 'local'],
          description: '结果送达方式: webchat=推送到网页对话(默认); local=仅记录不打扰',
        },
        resume: {
          type: 'string',
          enum: ['isolated', 'origin-session'],
          description:
            'isolated=另开隔离会话(默认); origin-session=到点回到当前对话开新一轮。不要传 sessionId。',
        },
      },
      required: ['schedule', 'message'],
    },
  },
  {
    name: 'list_reminders',
    description:
      '列出当前所有定时提醒/定时任务(与网页管理中心「定时任务」同一份数据)。用户问"我有哪些定时任务/提醒"时使用。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_reminder',
    description: [
      '修改一个已存在的定时提醒/任务(id 来自 list_reminders)。只传要改的字段:',
      'schedule(5字段 crontab)/ message(内容或指令,按原任务语义)/ label(标题,空串=清空)/',
      'enabled(启停)/ oneshot(一次性↔重复)/ deliver(webchat|local)。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 ID (来自 list_reminders)' },
        schedule: { type: 'string', description: '新的 5 字段 crontab' },
        message: { type: 'string', description: '新的提醒内容/任务指令(整体替换)' },
        label: { type: 'string', description: '新标题;空串=清空' },
        enabled: { type: 'boolean', description: '启用/停用' },
        oneshot: { type: 'boolean', description: '一次性(true)或重复(false)' },
        deliver: { type: 'string', enum: ['webchat', 'local'], description: '送达方式' },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_reminder',
    description: '删除一个定时提醒/任务(id 来自 list_reminders)。用户说"取消/删掉那个提醒"时使用。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '任务 ID (来自 list_reminders)' },
      },
      required: ['id'],
    },
  },
  // ── Inter-agent communication ──
  {
    name: 'send_to_agent',
    description: [
      '向另一个 agent 后台发送任务。本工具立刻返回,你不会等到它的结论。',
      '用于需要专业成员独立干活、你先结束本回合的场景。',
      '',
      '示例: send_to_agent(agentId="research-assistant", message="核一遍 2010 年萧山机场事件")',
      '',
      '注意: 这是真正的后台操作。请结束本回合,不要让用户「等它那条回复」。',
      '子任务完成后,系统会把结论注入本对话并叫醒你继续。需要同步拿结果再往下做时改用 delegate_task。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标 agent ID (必须已存在)' },
        message: { type: 'string', description: '发送给目标 agent 的消息/任务' },
        model: {
          type: 'string',
          description:
            '可选模型覆盖;必须填上方系统提示「委派可用型号」表里的完整型号名(如 deepseek-v4-flash、gpt-6-astra),留空则用目标成员默认模型。禁止自造简称。',
        },
      },
      required: ['agentId', 'message'],
    },
  },
  // ── Async job-backed task delegation ──
  {
    name: 'delegate_task',
    description: [
      '将单个任务委派给另一个 agent，并先短时等待结果。与 send_to_agent 不同，作业结果仍回到当前队长。',
      '若短等窗口内未完成，本工具会返回 jobId；必须立刻用 Bash 执行 `oc-memory delegate-wait <jobId>` 阻塞取回结果（Antigravity 下调用 `oc_bash` 时请传 `timeout_ms: 600000`）。',
      '',
      '适用场景:',
      '- 需要专业 agent 处理后你还要继续用结果的场景',
      '- 需要隔离上下文的子任务',
      '(多个互相独立的子任务请改用 `delegate_tasks` 一次并行派发,不要连续多次单独调用本工具。)',
      '',
      '产物纪律(重要):你和子 agent 在同一台容器、共享文件系统。子 agent 的大产物',
      '(完整代码/长文档/数据文件/报告)应写入 `/home/agent/.openclaude/generated/<描述性文件名>`,',
      '回传只给「文件路径 + ≤1500 字的蒸馏摘要」;小结果(结论/短答案)直接回传即可。',
      '因此本工具的返回是「摘要/路径」,不是完整产物 —— 需要完整内容时用 Read 读回传路径。',
      '',
      '限制: 最大递归深度 3 层,最大并发 5 个,单个队长每 turn 委派次数有上限(超限会返回可读错误,请先整合已有结果再决定是否继续)。',
      '',
      '默认每次新开会话。工具结果会回传 sessionKey;下一轮要对同一成员续跑时传入 resumeSessionKey。',
      '进行中不要重复 resume，也不要重复调用本工具；只用返回的 jobId 等待。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        agentId: {
          type: 'string',
          description:
            '目标平台成员 id(可选,不填则派给 main —— 若你自己就是 main,这等于自委派,会被拒,除非同时传 allowSelf:true)。只能是 coding-assistant / explorer 这类成员,不要填型号。',
        },
        model: {
          type: 'string',
          description:
            '可选:本次子任务使用的 catalog 型号,必须是系统提示「委派可用型号」里列出的精确 slug(如 cursor-grok-4.6-high-fast、gpt-6-astra),不要猜、不要截短(gpt-6 不是合法值)。覆盖该成员默认模型;不填则用成员绑定。',
        },
        goal: {
          type: 'string',
          description: '委派任务的目标描述(唯一必填字段;字段名就是 goal,不是 task/message/prompt)',
        },
        context: { type: 'string', description: '传递给子 agent 的上下文信息 (可选)' },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high'],
          description:
            '可选:子 agent 本次任务的思考量级 —— 机械/简单子任务用 "low",常规用 "medium",攻坚/高难度用 "high";不填则用该成员的默认档位。',
        },
        toolsets: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选:为子 agent 额外授予的平台工具集名(目前仅 "browser";网页提取/论文下载已是常驻 CLI——oc-web / oc-lit,无需工具集)。通常无需手动指定 —— 系统会按任务目标自动挂载;只能授予平台已配置的工具集,无法越权,填错或填不存在的名字会被忽略而非报错。',
        },
        resumeSessionKey: {
          type: 'string',
          description:
            '可选:续跑上一轮同成员委派。值必须是该工具上次返回的 sessionKey;缺省仍新开会话。',
        },
        allowSelf: {
          type: 'boolean',
          description:
            '可选:允许 agentId 与你自己相同(默认拒绝自委派)。仅在「同一成员换 model 跑一份」这类确有必要的场景传 true;通常应改派其他成员。',
        },
      },
      required: ['goal'],
    },
  },
  // ── 并行 fan-out 委派 ──
  {
    name: 'delegate_tasks',
    description: [
      '一次把多个**互相独立**的子任务并行委派给成员并短时等待(fan-out)。',
      '各子任务并发执行、互不依赖,单个失败不影响其余(每项独立标注 ✅/❌)。',
      '仍在运行的任务会返回 jobId 列表；按返回指令用一条 `oc-memory delegate-wait ...` 阻塞取回全部结果（Antigravity 下调用 `oc_bash` 时请传 `timeout_ms: 600000`）。',
      '',
      '仅用于「彼此独立、可同时进行」的子任务;有先后依赖(B 需要 A 的产出)时,',
      '请分步用 `delegate_task` 串行委派,不要塞进本工具。单次最多 4 个并行子任务。',
      '',
      '产物纪律同 `delegate_task`:大产物落 `/home/agent/.openclaude/generated/<文件名>`,',
      '回传给路径 + ≤1500 字摘要;拿到聚合结果后由你综合成给用户的最终答案。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          description: '并行委派的子任务列表(1-4 项,彼此独立)。',
          items: {
            type: 'object',
            properties: {
              agentId: {
                type: 'string',
                description:
                  '目标平台成员 id(可选,不填则派给 main;你自己是 main 时需配 allowSelf:true)。不要填型号。',
              },
              model: {
                type: 'string',
                description:
                  '可选:该子任务的 catalog 型号,必须是「委派可用型号」里的精确 slug,覆盖成员默认模型(同 delegate_task)。',
              },
              goal: { type: 'string', description: '该子任务的目标描述(每项唯一必填字段)' },
              context: { type: 'string', description: '传递给子 agent 的上下文信息 (可选)' },
              effort: {
                type: 'string',
                enum: ['low', 'medium', 'high'],
                description: '可选:该子任务的思考量级 low/medium/high,不填则用成员默认档位。',
              },
              toolsets: {
                type: 'array',
                items: { type: 'string' },
                description: '可选:为该子 agent 额外授予的平台工具集名(同 delegate_task)。',
              },
              resumeSessionKey: {
                type: 'string',
                description: '可选:续跑该子任务上一轮 sessionKey(同 delegate_task)。',
              },
              allowSelf: {
                type: 'boolean',
                description: '可选:允许该子任务 agentId 与你自己相同(同 delegate_task,默认拒绝)。',
              },
            },
            required: ['goal'],
          },
        },
      },
      required: ['tasks'],
    },
  },
  // ── Cursor 档 A′ 纯等待（flag OC_DELEGATE_CURSOR_MCP_WAIT，默认关）──
  {
    name: 'delegate_wait',
    description: [
      '纯等待一个已有的 durable 委派 job（不开工、无副作用、不占委派并发容量）。',
      '单轮最长 55s（低于 Cursor tools/call 60s 硬超时）。',
      '- 终态：返回结果摘要/路径。',
      '- 到点未完成：status=running jobId=...（不是失败）。请立刻再调本工具，或结束回合改走 `oc-memory delegate-wait`。',
      '- jobId 不存在：status=not_found，不会挂死。',
      '不要用本工具开工；开工请用 `oc-memory delegate`。长任务禁止空转 55s。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        jobId: {
          type: 'string',
          description: '要等待的委派作业 id（oc-memory delegate / 快路径返回的 jobId）。',
        },
        waitMs: {
          type: 'number',
          description: '本轮最长等待毫秒。默认 55000，上限 55000。',
        },
      },
      required: ['jobId'],
    },
  },
  // ── 团队质量审查(队长自主送审,2026-07-07) ──
  {
    name: 'request_review',
    description: [
      '【仅团队模式】把你准备提交给用户的**完整答复草稿**送独立质量审查员审查,',
      '返回审查意见与结构化裁决(`VERDICT: PASS` / `VERDICT: NEEDS_FIX`)。',
      '审查员会自动拿到本轮每位成员的任务/状态/回传/产物路径作为证据,你不必复述。',
      '',
      'mode 按你本轮采用的策略填:`execution`(领域拆分执行,审查员逐条核对草稿声称的',
      '「已完成/已验证」是否有成员证据)/ `deliberation`(多模型 panel 审议,审查员当 analyst',
      '按共识/矛盾/部分覆盖/独有洞见/盲点对比 panel 回答并核对草稿)。不填 = execution。',
      '',
      '使用纪律:除非任务明显简单(单一事实问答/寒暄/无实质交付物),组队完成的任务',
      '在写最终答复**之前**都应送审;草稿只放本工具参数,不要先写进给用户的正文。',
      'NEEDS_FIX → 修订草稿后可再送审一次(对误报可在 revisionNote 据理反驳);',
      'PASS → 直接输出最终答复。审查有每轮次数上限,达到上限就输出当前最优终稿。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        draft: {
          type: 'string',
          description: '准备提交给用户的完整答复草稿(全文,不是摘要)。',
        },
        mode: {
          type: 'string',
          enum: ['execution', 'deliberation'],
          description: '审查模式:execution(默认,执行验收)/ deliberation(多模型审议对比)。',
        },
        revisionNote: {
          type: 'string',
          description: '可选:二次送审时说明你针对上轮审查意见做了什么修订/反驳了哪些误报。',
        },
        resumeSessionKey: {
          type: 'string',
          description:
            '可选:续跑上一轮 hidden-reviewer。值必须是上次 request_review 返回的 sessionKey。',
        },
      },
      required: ['draft'],
    },
  },
  {
    name: 'consult_advisor',
    description: [
      '【仅顾问模式】向无工具顾问提出一个疑问或关注点。顾问不能执行工具、写文件或再委派。',
      '只传 question（必填）和可选 concern。不要传 session/model/turn/权限。',
      '顾问建议可能有错，必须用你自己的工具验证后再交付。失败时可继续主任务。',
      '用户禁止改文件或要求只读、只给建议时，验证只能用只读工具，交付只写回复；不得 Write、Edit 或通过命令、MCP、委派改文件，不要把顾问建议落实到文件。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要咨询的疑问或关注点。',
        },
        concern: {
          type: 'string',
          description: '可选：补充关注点或风险。',
        },
      },
      required: ['question'],
    },
  },
  // ── 任务面板(与网页 /board、oc-task CLI 同一份 /api/board)──
  // identifier 服务端生成,工具参数禁止收 identifier/userId/originSessionKey。
  // originSessionKey 由 handler 从 OPENCLAUDE_SESSION_KEY 注入,卡片才能点回原对话。
  {
    name: 'task_create',
    description: [
      '在任务面板建一张单据。用户说「把这个记成单 / 开一张问题单 / 记到任务面板」时使用。',
      '',
      '不要传 identifier(服务端生成,返回后再用)。不要传 userId。',
      '当前对话会自动挂到单据上,卡片可点回本会话。',
      '新建单默认 backlog(未批准),AI 不许认领。要开工时用 task_approve 显式批准,不要批量自动批准。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: '项目 uuid 或 key(如 OCV5)。先 task_list / oc-task project list 确认',
        },
        type: {
          type: 'string',
          enum: [...TASKBOARD_TICKET_TYPES],
          description: `必填，合法值: ${TASKBOARD_TICKET_TYPES.join(' | ')}（bug=问题单 / feature=需求单 / spike=调研 / chore=杂务；别名 task 自动归一为 chore）`,
        },
        title: { type: 'string', description: '标题' },
        body: { type: 'string', description: 'Markdown 正文(复现步骤/需求说明)' },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES], description: `优先级(${TASKBOARD_TICKET_PRIORITIES.join('/')})，默认 P2` },
        severity: { type: 'string', enum: [...TASKBOARD_TICKET_SEVERITIES], description: `严重度(${TASKBOARD_TICKET_SEVERITIES.join('/')})，仅 bug 有意义` },
        labels: { type: 'array', items: { type: 'string' }, description: '标签' },
        assignee: { type: 'string', description: 'user:<id> 或 agent:<agentId>' },
      },
      required: ['projectId', 'type', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_update',
    description: [
      '更新任务单字段(标题/正文/优先级等),不走路状态机。',
      'id 必须是面板返回的 identifier 或 uuid,禁止自己拼 OCV5-<n>。',
      'expectedVersion 必填;409 时 task_get 重读后只重试一次,禁止抢别人的 lease。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '参数名固定为 id，填面板返回的 identifier(如 OCV5-42)或 uuid，勿传 identifier 字段' },
        expectedVersion: { type: 'number', description: '乐观锁,来自最近一次 get/create' },
        title: { type: 'string' },
        body: { type: 'string' },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES], description: `可选，合法值: ${TASKBOARD_TICKET_PRIORITIES.join(', ')}` },
        severity: { type: 'string', enum: [...TASKBOARD_TICKET_SEVERITIES], description: `可选，合法值: ${TASKBOARD_TICKET_SEVERITIES.join(', ')}` },
        labels: { type: 'array', items: { type: 'string' } },
        assignee: { type: 'string' },
        blockedReason: { type: 'string' },
      },
      required: ['id', 'expectedVersion'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_comment',
    description: [
      '给任务单写一条评论。做完必须写:改了什么 / 怎么验的 / 有什么风险,再 advance。',
      'id 只用面板返回值。评论不升 version。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '面板返回的 identifier 或 uuid' },
        body: { type: 'string', description: 'Markdown 评论' },
        runId: { type: 'string', description: '可选,关联某次 run' },
      },
      required: ['id', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_list',
    description: [
      '列出任务单。对话里要找「待确认 / 某项目的卡」时用。',
      '返回 identifier+status+version,后续操作只用返回值,不要自己推导编号。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 uuid 或 key' },
        status: { type: 'string', description: `单个或逗号分隔，合法值: ${TASKBOARD_TICKET_STATUSES.join(', ')}（别名 in_progress/in-progress/wip 自动归一为 running，cancelled 归一为 canceled）` },
        type: { type: 'string', description: `单个或逗号分隔，合法值: ${TASKBOARD_TICKET_TYPES.join(', ')}（别名 task 自动归一为 chore）` },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES], description: `可选，合法值: ${TASKBOARD_TICKET_PRIORITIES.join(', ')}` },
        assignee: { type: 'string' },
        q: { type: 'string', description: '模糊搜 title / identifier / body' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_get',
    description: [
      '读取一张任务单及其评论。动手前必须先 get + 看评论(可能有返工要求)。',
      'id 只用面板返回的 identifier 或 uuid。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '面板返回的 identifier 或 uuid' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_approve',
    description: [
      '把积压(backlog)单据显式批准为可认领(ready)。任何 agent 都可批准,但必须留痕。',
      '只批准当前要做的那一张,禁止批量/自动批准积压队列。',
      'id 只用面板返回的 identifier 或 uuid。expectedVersion 必填;409 时 task_get 重读后只重试一次。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '面板返回的 identifier 或 uuid' },
        expectedVersion: { type: 'number', description: '乐观锁,来自最近一次 get/create' },
      },
      required: ['id', 'expectedVersion'],
      additionalProperties: false,
    },
  },
  {
    name: 'present_task_approval',
    description: [
      '向当前对话投递一张任务单人工审批卡。调用后立刻返回(不阻塞、不等待、不轮询)。',
      '用户在对话里点「通过/批准」或「打回」会以用户本人身份改单据;本工具只投卡,不代点。',
      '用户明确授权且当前环境正式接口已支持时,Agent 验收关单另走 oc-task ticket done,必须附 reason(关单理由)、evidence(证据链接)并写入审计。取消与重开仍由人操作。',
      '只用于 backlog(立项批准)或 waiting_human(验收通过)。id 只用面板返回的 identifier 或 uuid。',
      '返回后必须立刻结束本回合;不要让用户去打开任务面板,不要用选择题卡代替。',
      '一次一张单;一条回复最多 4 次。子 agent 环境会 skipped。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '面板返回的 identifier 或 uuid' },
        prompt: { type: 'string', description: '可选,展示在卡片上的一句话说明' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  // (v5 ccb-only:ask_gpt55_codex direct bridge 已移除 —— 无 codex agent。)
  // ── 引擎交互提问桥(cursor 等无原生交互工具的引擎,2026-08-17) ──
  {
    name: 'ask_user',
    description: [
      '向当前会话的网页用户提出选择题。调用后立即返回(不阻塞、不等待)。',
      '返回后必须立刻结束本回合;用户的选择会作为下一条普通用户消息到达。',
      '不要轮询,也不要对同一问题再次调用 ask_user。一次最多 4 个问题,每个 2-4 个选项。',
      '必须在当前会话有活跃 turn 时调用;子 agent 环境会直接返回 skipped,',
      '此时自行决策或在最终答复里列编号选项让用户文字作答。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          description: '问题列表;question 为题面,options 为可点选的选项。',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '题面(必填)' },
              header: { type: 'string', description: '可选短标签(≤12 字符)' },
              multiSelect: { type: 'boolean', description: '可选,是否允许多选' },
              options: {
                type: 'array',
                minItems: 2,
                maxItems: 4,
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '选项文案(必填)' },
                    description: { type: 'string', description: '选项补充说明' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  },
  {
    name: 'present_options',
    description: [
      '向当前网页用户投递一道选择题卡片。调用后立刻返回（不阻塞、不等待、不轮询）。',
      '返回后必须立刻结束本回合；用户点选会作为下一条普通用户消息到达。',
      '一次调用一道题；一条回复最多 4 次。options 1-12 项。',
      '不要自己再写 ```options 围栏（适配器会注入）。不要调用原生 ask 工具。',
      '必须在当前会话有活跃 turn 时调用；子 agent 环境会直接返回 skipped,',
      '此时自行决策或在最终答复里列编号选项让用户文字作答。仅 Cursor 主会话可用。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '题面（可选）' },
        multi: { type: 'boolean', description: '仅 true 时多选' },
        options: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          description: '选项；label 必填，desc 可选。',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', description: '选项文案（必填）' },
              desc: { type: 'string', description: '选项补充说明' },
            },
            required: ['label'],
          },
        },
      },
      required: ['options'],
      additionalProperties: false,
    },
  },
  // P5a: listed only when OC_P5_PROJECT_SEARCH (with OC_PROJECT_CONTEXT) is on.
  {
    name: 'project_search',
    description: [
      '按关键词搜索**当前项目**里的文件(用户上传)与产出物,只搜本项目,不跨项目。',
      '系统提示里的常用文件清单之外还有文件时用它找;匹配文件名与已存档的内容摘录。',
      '返回每条命中的名称、来源、可用 Read 读取的路径和匹配处片段;要完整内容就 Read 该路径。',
      '当前对话不在项目里时会报错。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词(文件名或内容里的词,1-200 字)' },
        source: {
          type: 'string',
          enum: ['upload', 'output'],
          description: '可选:upload=用户上传的文件,output=对话产出物;不填两者都搜',
        },
        limit: { type: 'number', minimum: 1, maximum: 20, description: '返回条数,1-20,默认 8' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'oc_bash',
    description: [
      '在 MCP 进程里执行一条 shell 命令,返回 stdout、stderr 和 exit。',
      '默认等待 60000ms,最短 1000ms,单段最长 600000ms。非零退出码写在文本里,不是协议错误。',
      '到达 timeout_ms 仍未结束时,默认(kill_on_timeout=false)保留进程不强杀,返回 `status=running job_id=<id>`(非错误);随后用 `job_id` 配合 `action="wait"`(`timeout_ms: 600000`)继续等待,或 `action="status"` 看增量输出 / `action="kill"` 终止。仅探测类短命令确需超时强杀时传 `kill_on_timeout: true`。',
      'Antigravity 原生 run_command 前台最多等 10000ms 就会转后台。需要跑完再继续时用本工具,不要用 run_command 的 WaitMsBeforeAsync。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '交给 bash -lc 的新命令(与 job_id 二选一)' },
        cwd: { type: 'string', description: '启动新命令时的工作目录;不填则用 MCP 进程当前目录' },
        timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: '本次等待毫秒数,默认 60000,范围 1000–600000' },
        job_id: { type: 'string', description: '续等、查询或终止本回合在途 oc_bash 任务 ID(如 ocb_1,与 command 二选一)' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: '配合 job_id 使用:wait(默认,阻塞续等)、status(立即看增量输出)、kill(SIGTERM→SIGKILL 终止进程组)' },
        kill_on_timeout: { type: 'boolean', description: '默认 false(到期保留进程并返回 job_id 供续等);传 true 时到期立即强杀进程组并报错' },
        lifecycle_class: { type: 'string', enum: ['ephemeral_turn', 'managed_job', 'daemon_service'], description: '可选生命周期分级(仅启动新 command 时有效):ephemeral_turn(默认,回合结束或换脑回收)、managed_job(换脑保活,受最大运行上限约束)、daemon_service(长驻服务,换脑保活且无最大运行上限)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'oc_grep',
    description: [
      '用 rg 按内容搜索文件。pattern 作为独立参数,不会拼进 shell。',
      '默认最多 80 条命中,上限 200。没有命中时返回 no matches。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '搜索模式(rg 正则)' },
        path: { type: 'string', description: '文件或目录;不填则用当前目录(容器内仓库路径为 /opt/openclaude，非宿主机 /opt/openclaude/openclaude-v5-selfhost)' },
        glob: { type: 'string', description: '可选 glob,例如 *.ts' },
        max_matches: {
          type: 'number',
          minimum: 1,
          maximum: 200,
          description: '最多返回多少条,默认 80,上限 200',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'oc_glob',
    description: [
      '用 rg --files 按文件名查找。跳过 .git。',
      '默认最多 200 条,上限 500。没有命中时返回 no matches。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '文件名 glob,例如 **/*.ts' },
        path: { type: 'string', description: '搜索目录;不填则用当前目录(容器内仓库路径为 /opt/openclaude，非宿主机 /opt/openclaude/openclaude-v5-selfhost)' },
        max_results: {
          type: 'number',
          minimum: 1,
          maximum: 500,
          description: '最多返回多少个路径,默认 200,上限 500',
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
]

/**
 * ask_user 的 questions 收敛器:宽松接受模型输入,严格产出产品
 * AskUserQuestion 形态(question/header≤12/multiSelect 仅 true/options 白名单)。
 * 返回 null = 输入结构不可用(调用方报工具错误,不发起网关请求)。
 * 与网关侧 sanitizeEngineAskUserQuestions 语义对齐 —— 两份实现分属不同
 * 包与不同信任域,不共享依赖,修改时必须同步。
 */
export function normalizeAskUserQuestions(raw: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 4) return null
  const questions: Array<Record<string, unknown>> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const question = (item as { question?: unknown }).question
    if (typeof question !== 'string' || question.trim().length === 0 || question.length > 2000) {
      return null
    }
    const optionsRaw = (item as { options?: unknown }).options
    if (!Array.isArray(optionsRaw) || optionsRaw.length < 2 || optionsRaw.length > 4) return null
    const options: Array<Record<string, unknown>> = []
    for (const opt of optionsRaw) {
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return null
      const label = (opt as { label?: unknown }).label
      if (typeof label !== 'string' || label.trim().length === 0 || label.length > 300) {
        return null
      }
      const description = (opt as { description?: unknown }).description
      options.push({
        label,
        ...(typeof description === 'string' && description.length > 0 && description.length <= 1000
          ? { description }
          : {}),
      })
    }
    const header = (item as { header?: unknown }).header
    const multiSelect = (item as { multiSelect?: unknown }).multiSelect
    questions.push({
      question,
      ...(typeof header === 'string' && header.length > 0 ? { header: header.slice(0, 12) } : {}),
      ...(multiSelect === true ? { multiSelect: true } : {}),
      options,
    })
  }
  return questions
}

// Draft-only skill proposal tool. Exposed ONLY inside a skill-training session
// (OPENCLAUDE_SKILL_TRAIN_RUN_ID set). Stages a candidate change into the run's draft
// area; it never touches the authoritative library. The user reviews each draft as a
// diff and confirms the merge afterward.
export const SKILL_PROPOSE_TOOL = {
  name: 'skill_propose',
  description: [
    'Stage a candidate skill change for the current training run (draft only — NOT applied).',
    'The user reviews your proposals as a diff and confirms the merge afterward.',
    '',
    'Provide:',
    '  name        — target skill name (lowercase a-z 0-9 -, max 64 chars)',
    '  op          — "create" (new skill), "update" (revise existing), or "delete" (propose removal)',
    '  description — when-to-use summary (required for create/update, max 1024 chars)',
    '  body        — full SKILL.md instructions (required for create/update)',
    '  tags        — optional topical tags',
    '  rationale   — one paragraph citing the evidence sessions for this change',
    '  evals       — optional eval cases ({version:1, cases:[{id,prompt,assertions[]}]}).',
    '                REQUIRED when the target skill has no evals yet (2-3 realistic cases,',
    '                3-5 decidable assertions each) — they become its acceptance baseline.',
    '',
    'Only USER-AUTHORED skills can be proposed against; platform baseline/agent-seed skills are rejected.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      op: { type: 'string', enum: ['create', 'update', 'delete'] },
      description: { type: 'string' },
      body: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      rationale: { type: 'string' },
      evals: { type: 'object' },
    },
    required: ['name', 'op', 'rationale'],
  },
}

// Remote Antigravity Swarm orchestration tools (OCV5-835).
// Exposed ONLY when OPENCLAUDE_REMOTE_SWARM_ENABLED=1 (remote Antigravity coordinator
// and its spawned remote swarm workers); absent in local AGY and all non-AGY sessions.
export const REMOTE_SWARM_TOOLS = [
  {
    name: 'swarm',
    description: [
      'Manage the Swarm of parallel remote Antigravity workers collaborating on the shared message board.',
      'Actions:',
      '  - title: name the swarm (`title` required; coordinator only).',
      '  - add: spawn a worker (`name`, `brief`; optional `workspace`: "inherit" | "share" | "branch", `channels` to subscribe on creation, `n` for homogeneous copies, `tasks` for sharded copies, `model`). Leave `model` unset to inherit the session model.',
      '  - status: list all swarm members, their states (`waiting` / `working` / `stopped` / `killed`), channels, and workspaces.',
      '  - channel: manage named discussion channels (`op`: "list" | "create" | "join" | "leave" | "archive", `channel`, optional `topic`, `name`).',
      '  - model: update a waiting worker model (`name`, `model`).',
      '  - kill: permanently terminate a worker (`name`) and clean up its isolated worktree after landing its changes.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['title', 'add', 'status', 'channel', 'model', 'kill', 'models'],
          description: 'Swarm action to perform.',
        },
        name: { type: 'string', description: 'Worker roster name (lowercase a-z0-9_-).' },
        brief: { type: 'string', description: 'Public assignment posted on the board for `add`.' },
        title: { type: 'string', description: 'Short swarm title for `title`.' },
        workspace: {
          type: 'string',
          enum: ['inherit', 'share', 'branch'],
          description: 'Workspace isolation mode for `add` (`share` / `branch` creates a git worktree).',
        },
        read_only: {
          type: 'boolean',
          description: 'Spawn worker in strict read-only mode (forces `workspace: "inherit"` and blocks write/shell tools at the execution boundary).',
        },
        readOnly: {
          type: 'boolean',
          description: 'Alias for `read_only`.',
        },
        model: { type: 'string', description: 'Optional model override (leave unset to inherit).' },
        n: { type: 'number', description: 'Optional homogeneous worker count (1-8) for `add`.' },
        tasks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional per-worker shard targets for `add`.',
        },
        channels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional channel names to subscribe spawned worker(s) to on `add` (first channel becomes primary brief channel).',
        },
        channel: { type: 'string', description: 'Channel name for `channel` action.' },
        op: {
          type: 'string',
          enum: ['list', 'create', 'join', 'leave', 'archive'],
          description: 'Sub-operation for `channel` action (default `list`).',
        },
        topic: { type: 'string', description: 'Optional channel topic for `channel` action.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'post_message',
    description:
      'Post a message to the shared Swarm message board. Use `@<name>` to wake a specific worker, `@all` to wake all active workers, or `@#<channel>` for channel broadcasts.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message content to post.' },
        channel: { type: 'string', description: 'Optional existing channel name (defaults to `main`, or the worker\'s primary subscribed channel).' },
      },
      required: ['text'],
    },
  },
  {
    name: 'read_board',
    description:
      'Read messages from the shared Swarm message board by `since` cursor or exact `seqs` post IDs (up to 50, bounded to 32KB without advancing `last_read_seq`).',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Only return posts with id > since.' },
        seqs: { type: 'array', items: { type: 'number' }, maxItems: 50, description: 'Optional specific positive post seq IDs (up to 50) to fetch directly without advancing last_read_seq.' },
        channel: { type: 'string', description: 'Optional channel name filter (`*` for all channels).' },
        limit: { type: 'number', description: 'Maximum number of recent posts to return (default 50, max 200).' },
        max_bytes: { type: 'number', description: 'Maximum UTF-8 byte budget for returned posts (default 32768, max 131072).' },
      },
    },
  },
  {
    name: 'swarm_wait',
    description:
      'Block until new messages appear on the Swarm board after `since` (or until all working workers finish / timeout). Use this after spawning workers instead of polling in a loop.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'number', description: 'Last seen board post id (default 0).' },
        mentions_only: { type: 'boolean', description: 'Wake only on messages mentioning you (`@name`/`@all`/`@#channel`, default true). Pass false to wake on any post in subscribed channels.' },
        channel: { type: 'string', description: 'Optional channel name filter.' },
        timeout_seconds: { type: 'number', description: 'Maximum seconds to wait (default 240, max 300).' },
      },
    },
  },
]
