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
import { MAX_FANOUT_TASKS } from './delegateFanout.js'
import { TASKBOARD_TICKET_PRIORITIES, TASKBOARD_TICKET_SEVERITIES, TASKBOARD_TICKET_STATUSES, TASKBOARD_TICKET_TYPES } from './taskboardEnums.js'
import { skillLearnFields } from './skillLearnArgs.js'
import { EXPERIENCE_DEFAULTS } from '@openclaude/protocol'

export const TOOLS = [
  {
    name: 'skill_list',
    description:
      'Skill metadata for inventory or catalog audit. Use skill_search for tasks, skill_view for known names.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'skill_search',
    description:
      'Search name, description, tags and related_skills before skill_save. Full text: skill_view.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        limit: { type: 'number', default: 5, description: 'Max results (1..25)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'skill_view',
    description: 'Read full skill or its relative subfile.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        subfile: { type: 'string', description: 'Relative path inside skill dir, e.g. references/api.md' },
      },
      required: ['name'],
    },
  },
  {
    name: 'skill_save',
    description: [
      '仅本人网页单独指令：新建「把这套流程保存为个人技能」（代拟名）或「保存个人技能 <name>」；更新「更新个人技能 <name>」。勿自动重试。name: a-z 0-9 - (≤64); description: usage ≤1024; body: Markdown; version: semver (1.0.0/auto patch).',
      'Keeps attachments. force:true skips semantic dedup only, not authorization.',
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
    name: 'skill_learn',
    description: '仅本轮平台已开启自动维护时，查重后提议各类可复用流程。body 只写脱敏方法，verification 写实际核验结果。勿含凭据或原始数据；提议不等于保存或执行授权。',
    inputSchema: {
      type: 'object',
      properties: skillLearnFields,
      required: Object.keys(skillLearnFields),
      additionalProperties: false,
    },
  },
  {
    name: 'skill_delete',
    description: '仅本人网页单独指令「删除个人技能 <name>」可删除。低频不是授权。',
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
      '定时任务。schedule: 分 时 日 月 周(用户时区)。',
      'oneshot默认一次,false重复。kind默认播报,task执行指令。',
      '`resume`: isolated=隔离会话(默认),origin-session=回到当前对话续跑(配 kind="task")。禁传 sessionId/originSessionKey。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        schedule: { type: 'string' },
        message: { type: 'string', description: '提醒内容或任务指令' },
        label: { type: 'string', description: '可选短标题(不填自动生成)' },
        model: { type: 'string', description: '仅独立后台模型ID' },
        oneshot: { type: 'boolean', default: true },
        kind: { type: 'string', enum: ['reminder', 'task'] },
        deliver: { type: 'string', enum: ['webchat', 'local'], description: 'webchat(默认) | local(静默记录)' },
        resume: {
          type: 'string',
          enum: ['isolated', 'origin-session'],
        },
      },
      required: ['schedule', 'message'],
    },
  },
  {
    name: 'list_reminders',
    description: '列出当前所有定时提醒/任务。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_reminder',
    description: '修改定时任务(id 见 list_reminders)，仅传改动。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        schedule: { type: 'string', description: '新 5 字段 crontab' },
        model: { type: 'string', description: '仅独立后台模型ID' },
        message: { type: 'string', description: '新内容/指令(整体替换)' },
        label: { type: 'string', description: '新标题;空串清空' },
        enabled: { type: 'boolean' },
        oneshot: { type: 'boolean' },
        deliver: { type: 'string', enum: ['webchat', 'local'] },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_reminder',
    description: '删除定时提醒/任务(id 来自 list_reminders)。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
    },
  },
  // ── Inter-agent communication ──
  {
    name: 'send_to_agent',
    description:
      '后台异步派发任务给另一 agent 并立刻返回(完成后回调唤醒本对话)。派发后请结束本回合;需同步拿结果改用 delegate_task。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        message: { type: 'string' },
        model: { type: 'string', description: '可选模型覆盖,须为系统提示「委派可用型号」精确 slug' },
      },
      required: ['agentId', 'message'],
    },
  },
  // ── Async job-backed task delegation ──
  {
    name: 'delegate_task',
    description: [
      '委派单个子任务给成员并短时等待;未完返回 jobId 时立刻执行 `oc-memory delegate-wait <jobId>` 阻塞取回(Antigravity `oc_bash` 传 `timeout_ms: 600000`)。多个独立子任务改用 `delegate_tasks`。',
      '产物纪律:大产物落 `/home/agent/.openclaude/generated/<文件名>`,回传路径+≤1500字摘要,按需 Read。',
      '限制:递归≤3层,并发≤5。默认新会话;续跑同成员传 `resumeSessionKey`,进行中勿重复调用或 resume。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标成员 id(非型号;缺省 main,自委派需 allowSelf:true)' },
        model: { type: 'string', description: '可选 catalog 精确 slug(见「委派可用型号」,勿截短)' },
        goal: { type: 'string', description: '任务目标(唯一必填,字段名固定 goal)' },
        context: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
        toolsets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选额外工具集(如 browser;oc-web/oc-lit 常驻无需传)',
        },
        resumeSessionKey: { type: 'string', description: '可选,续跑上次返回的 sessionKey' },
        allowSelf: { type: 'boolean', description: '可选,允许自委派(默认拒;仅换 model 跑同成员时传 true)' },
        memberName: { type: 'string', description: '可选蜂群成员名(自动命名续聊并投影到 SwarmBoard)' },
        workspace: {
          type: 'string',
          enum: ['inherit', 'share', 'branch'],
          description: '可选隔离工作区(share/branch 自动建独立 git worktree)',
        },
      },
      required: ['goal'],
    },
  },
  // ── 并行 fan-out 委派 ──
  {
    name: 'delegate_tasks',
    description: [
      `并行委派 1-${MAX_FANOUT_TASKS} 个互相独立的子任务并短等(单项独立标 ✅/❌);有先后依赖改串行 \`delegate_task\`。`,
      '在途任务返回 jobId 列表,用 `oc-memory delegate-wait ...` 取回(Antigravity `oc_bash` 传 `timeout_ms: 600000`)。产物纪律同 `delegate_task`。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_FANOUT_TASKS,
          description: `1-${MAX_FANOUT_TASKS} 个独立子任务(字段同 delegate_task)`,
          items: {
            type: 'object',
            properties: {
              agentId: { type: 'string' },
              model: { type: 'string', description: '精确型号 slug' },
              goal: { type: 'string' },
              context: { type: 'string' },
              effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'] },
              toolsets: { type: 'array', items: { type: 'string' } },
              resumeSessionKey: { type: 'string' },
              allowSelf: { type: 'boolean' },
              memberName: { type: 'string', description: '可选蜂群成员名(自动命名续聊并投影到 SwarmBoard)' },
              workspace: {
                type: 'string',
                enum: ['inherit', 'share', 'branch'],
                description: '可选隔离工作区(share/branch 自动建独立 git worktree)',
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
    description:
      '纯等待已有委派 job(不开工,单轮≤55s)。终态返回摘要/路径;未完返回 status=running jobId=... 时再调或改走 `oc-memory delegate-wait`;不存在返回 status=not_found。开工用 `oc-memory delegate`。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string' },
        waitMs: { type: 'number', description: '最长等待 ms(默认/上限 55000)' },
      },
      required: ['jobId'],
    },
  },
  // ── 团队质量审查(队长自主送审,2026-07-07) ──
  {
    name: 'request_review',
    description: [
      '【仅团队模式】提交完整答复草稿给独立审查员(自动附成员证据),返回 `VERDICT: PASS` / `VERDICT: NEEDS_FIX`。',
      'mode: `execution`(默认,核对成员证据)/ `deliberation`(多模型 panel 共识/矛盾/盲点对比)。',
      '非简单任务终稿前送审,草稿只放参数勿先发正文;NEEDS_FIX 修订后可再审(误报用 revisionNote 反驳),PASS 或达上限则输出终稿。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        draft: { type: 'string', description: '完整答复草稿(全文)' },
        mode: { type: 'string', enum: ['execution', 'deliberation'] },
        revisionNote: { type: 'string', description: '二次送审的修订/反驳说明' },
        resumeSessionKey: { type: 'string', description: '续跑上次返回的 sessionKey' },
      },
      required: ['draft'],
    },
  },
  {
    name: 'consult_advisor',
    description: [
      '【仅顾问模式】向无工具顾问提问(仅传 question 和可选 concern,勿传 session/model/权限)。建议须用自身工具验证,失败可继续主任务。',
      '用户禁止改文件或要求只读、只给建议时，验证只能用只读工具，交付只写回复；不得 Write、Edit 或通过命令、MCP、委派改文件。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '疑问或关注点' },
        concern: { type: 'string', description: '可选风险/补充' },
      },
      required: ['question'],
    },
  },
  // ── 任务面板(与网页 /board、oc-task CLI 同一份 /api/board)──
  // identifier 服务端生成,工具参数禁止收 identifier/userId/originSessionKey。
  // originSessionKey 由 handler 从 OPENCLAUDE_SESSION_KEY 注入,卡片才能点回原对话。
  {
    name: 'task_create',
    description:
      '在任务面板建单(默认 backlog,勿传 identifier/userId,自动关联当前对话)。开工用 task_approve 逐单批准。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 uuid 或 key(如 OCV5)' },
        type: {
          type: 'string',
          enum: [...TASKBOARD_TICKET_TYPES],
          description: `${TASKBOARD_TICKET_TYPES.join(' | ')}(别名 task→chore)`,
        },
        title: { type: 'string' },
        body: { type: 'string' },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES], description: '默认 P2' },
        severity: { type: 'string', enum: [...TASKBOARD_TICKET_SEVERITIES], description: '仅 bug' },
        labels: { type: 'array', items: { type: 'string' } },
        assignee: { type: 'string', description: 'user:<id> | agent:<id>' },
      },
      required: ['projectId', 'type', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_update',
    description:
      '更新任务单字段(不走状态机)。id 用面板返回值,expectedVersion 必填(409 时 task_get 重读后仅重试一次)。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '参数名固定为 id(填 identifier 或 uuid)' },
        expectedVersion: { type: 'number', description: '乐观锁版本' },
        title: { type: 'string' },
        body: { type: 'string' },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES] },
        severity: { type: 'string', enum: [...TASKBOARD_TICKET_SEVERITIES] },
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
    description: '给任务单写评论(改动/验证/风险;不升 version)。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'identifier 或 uuid' },
        body: { type: 'string', description: 'Markdown 评论' },
        runId: { type: 'string' },
      },
      required: ['id', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_list',
    description: '列出任务单,返回 identifier+status+version(后续操作须用返回值)。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 uuid 或 key' },
        status: { type: 'string', description: `逗号分隔: ${TASKBOARD_TICKET_STATUSES.join(', ')}` },
        type: { type: 'string', description: `逗号分隔: ${TASKBOARD_TICKET_TYPES.join(', ')}` },
        priority: { type: 'string', enum: [...TASKBOARD_TICKET_PRIORITIES] },
        assignee: { type: 'string' },
        q: { type: 'string', description: '搜索 title/identifier/body' },
        limit: { type: 'number' },
        offset: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_get',
    description: '读取任务单及评论(动手前先查)。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'identifier 或 uuid' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_approve',
    description: '批准 backlog 或口头审批 waiting_human。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        expectedVersion: { type: 'number' },
        close: { type: 'boolean', description: 'true=关单' },
        reason: { type: 'string' },
        evidence: { type: 'string' },
      },
      required: ['id', 'expectedVersion'],
      additionalProperties: false,
    },
  },
  {
    name: 'present_task_approval',
    description: [
      '向当前对话投递人工审批卡(仅 backlog/waiting_human,立刻返回并结束本回合,每回复≤4次;子 agent 返回 skipped)。本工具只投卡,不代点。',
      '用户明确授权且当前环境正式接口已支持时,Agent 关单走 oc-task ticket done(附 reason、evidence 写入审计),个人版授权取消走 oc-task ticket cancel(附 reason、evidence 写入审计);商业版取消与全环境重开仍由人操作。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'identifier 或 uuid' },
        prompt: { type: 'string', description: '可选卡片说明' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'system_proposal',
    description: '系统操作与确认卡。先 catalog（可按 topic/effect/query 过滤），后带本轮 turnRef 调 read/apply/prepare/result。低风险写用 apply 直通，中高风险用 prepare 生成确认卡并说明影响、将 reference 原样放入 ui 块。断流重试沿用原 idempotencyKey 或 lookup-by-key 核对。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['catalog', 'read', 'prepare', 'apply', 'result', 'lookup-by-key'] },
        turnRef: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        cursor: { type: 'string' },
        after: { type: 'string' },
        topic: { type: 'string', description: 'catalog 过滤：按主题' },
        effect: { type: 'string', enum: ['read', 'write'], description: 'catalog 过滤：read 或 write' },
        query: { type: 'string', description: 'catalog 过滤：关键词' },
        operationId: { type: 'string' },
        args: { type: 'object', additionalProperties: true },
        idempotencyKey: { type: 'string' },
        proposalId: { type: 'string' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  // (v5 ccb-only:ask_gpt55_codex direct bridge 已移除 —— 无 codex agent。)
  // ── 引擎交互提问桥(cursor 等无原生交互工具的引擎,2026-08-17) ──
  {
    name: 'ask_user',
    description:
      '向网页用户发选择题(1-4题,每题2-4项),立刻返回并结束本回合,勿轮询。子 agent 返回 skipped。',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              header: { type: 'string', description: '≤12字符' },
              multiSelect: { type: 'boolean' },
              options: {
                type: 'array',
                minItems: 2,
                maxItems: 4,
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string' },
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
    description:
      '向网页用户投递单道选择题卡(1-12项,每回复≤4次,仅 Cursor 主会话)。立刻返回并结束本回合,勿手写 ```options 围栏或调原生 ask;子 agent 返回 skipped。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '题面' },
        multi: { type: 'boolean', description: 'true=多选' },
        options: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              desc: { type: 'string' },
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
    description: '按关键词搜索当前项目上传文件与产出物,返回名称、来源、路径(用 Read 读全文)与片段。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '关键词(1-200字)' },
        source: { type: 'string', enum: ['upload', 'output'], description: 'upload | output(默认全部)' },
        limit: { type: 'number', minimum: 1, maximum: 20, description: '默认 8' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'media_index',
    description: '索引媒体向量',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        mimeType: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'media_search',
    description: '搜媒体向量',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        topK: { type: 'number' },
        mimePrefix: { type: 'string' },
      },
      required: ['query'],
    },
  },
  {
    name: 'oc_bash',
    description: [
      '执行 shell 命令(默认等 60000ms,范围 1000–600000ms),返回 stdout/stderr/exit。Antigravity 需同步跑完时用本工具(原生 run_command 10s 转后台)。',
      '超时默认(kill_on_timeout=false)保活返回 `status=running job_id=<id>`,用 `job_id`+`action="wait"`(`timeout_ms: 600000`)/`status`/`kill` 续管。',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'bash -lc 命令(与 job_id 二选一)' },
        cwd: { type: 'string', description: '工作目录' },
        timeout_ms: { type: 'number', minimum: 1000, maximum: 600000, description: '等待 ms(默认 60000,上限 600000)' },
        job_id: { type: 'string', description: '在途任务 ID(与 command 二选一)' },
        action: { type: 'string', enum: ['wait', 'status', 'kill'], description: 'wait(默认) | status | kill' },
        kill_on_timeout: { type: 'boolean', description: '默认 false 保活;true 超时强杀' },
        lifecycle_class: {
          type: 'string',
          enum: ['ephemeral_turn', 'managed_job', 'daemon_service'],
          description: 'ephemeral_turn(默认) | managed_job(换脑保活) | daemon_service(长驻)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'oc_grep',
    description: `用 rg 按内容搜索(默认 ${EXPERIENCE_DEFAULTS.grepDefault.value} 条,上限 ${EXPERIENCE_DEFAULTS.grepMax.value};无命中返回 no matches)。`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'rg 正则' },
        path: { type: 'string', description: '目标路径(容器仓库为 /opt/openclaude)' },
        glob: { type: 'string', description: '如 *.ts' },
        max_matches: { type: 'number', minimum: 1, maximum: EXPERIENCE_DEFAULTS.grepMax.value },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'oc_glob',
    description: `用 rg --files 按文件名查找(跳过 .git;默认 ${EXPERIENCE_DEFAULTS.globDefault.value},上限 ${EXPERIENCE_DEFAULTS.globMax.value})。`,
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 如 **/*.ts' },
        path: { type: 'string', description: '目录(容器仓库为 /opt/openclaude)' },
        max_results: { type: 'number', minimum: 1, maximum: EXPERIENCE_DEFAULTS.globMax.value },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
]

/**
 * 子 agent(DELEGATION_DEPTH > 0)默认隐藏的平台工具:
 * 审查/顾问/定时任务写操作与积压单批准均属主会话职责,静态按启动 env 过滤(零缓存抖动)。
 * 注: system_proposal 对子 agent 保留暴露以支持只读查询(catalog/read/result/lookup-by-key),
 * 写 kind(prepare/apply)在 handleSystemProposal 与 SystemHelpRelay 双层严格拒绝。
 */
export const SUBAGENT_HIDDEN_MCP_TOOLS: ReadonlySet<string> = new Set([
  'skill_learn',
  'request_review',
  'consult_advisor',
  'create_reminder',
  'update_reminder',
  'delete_reminder',
  'task_approve',
])

/** 商业版或显式设置 OC_TASKBOARD_ENABLED=0 时整体隐藏的任务看板工具族（静态按启动 env 过滤）。 */
export const TASKBOARD_MCP_TOOLS: ReadonlySet<string> = new Set([
  'task_create',
  'task_update',
  'task_comment',
  'task_list',
  'task_get',
  'task_approve',
  'present_task_approval',
])

/** 解析逗号分隔的 OPENCLAUDE_MCP_MEMORY_DISABLE 黑名单(trim + 去空,未知工具名自动忽略)。 */
export function parseDisabledMemoryMcpTools(raw: string | undefined): Set<string> {
  if (!raw) return new Set()
  const out = new Set<string>()
  for (const part of raw.split(',')) {
    const name = part.trim()
    if (name) out.add(name)
  }
  return out
}

export interface FilterMemoryMcpToolsOptions {
  disableRaw?: string
  disabledNames?: ReadonlySet<string>
  delegationDepth?: number
  advisorReadOnly?: boolean
  skillEvalMode?: boolean
  taskboardDisabled?: boolean
}

/**
 * 按进程启动期静态条件收敛 ListTools 暴露面(禁止引入会话内动态状态,避免破坏 Prompt Caching)。
 */
export function filterMemoryMcpTools<T extends { name: string }>(
  tools: readonly T[],
  opts: FilterMemoryMcpToolsOptions = {},
): T[] {
  const disabled = opts.disabledNames ?? parseDisabledMemoryMcpTools(opts.disableRaw)
  const hideSubagentTools =
    (opts.delegationDepth ?? 0) > 0 && !opts.advisorReadOnly && !opts.skillEvalMode
  const hideTaskboardTools = opts.taskboardDisabled === true
  if (disabled.size === 0 && !hideSubagentTools && !hideTaskboardTools) return [...tools]
  return tools.filter((tool) => {
    if (disabled.has(tool.name) || (tool.name === 'skill_learn' && disabled.has('skill_save'))) return false
    if (hideTaskboardTools && TASKBOARD_MCP_TOOLS.has(tool.name)) return false
    if (hideSubagentTools && SUBAGENT_HIDDEN_MCP_TOOLS.has(tool.name)) return false
    return true
  })
}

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

export { ASSISTANT_MCP_TOOLS } from './assistantToolDefs.js'
