import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { effectivePromptPrivacy } from '@openclaude/protocol'
import {
  MemoryDir,
  PROJECT_MEMORY_INDEX_MAX_CHARS,
  PROJECT_MEMORY_INDEX_MAX_LINES,
  ProjectMemoryDir,
  type ProjectMemoryOfficialRow,
  assertIdentityCompatExecution,
  createDualTemporalFactReader,
  defaultOcp07MemoryDbPath,
  isProjectContextEnabled,
  paths,
  scanMemoryContent,
} from '@openclaude/storage'
import { createLogger } from './logger.js'
import { ignoresMemory, memoryHintRevision, memoryPromptMode, memoryPromptCacheSalt } from './engine/memoryPromptPolicy.js'
import { getPlatformPrompt } from './promptPlatformBundle.js'
import {
  MEMORY_INDEX_INJECT_MAX_CHARS,
  MEMORY_INDEX_INJECT_MAX_LINES,
  MEMORY_INDEX_MAX_BYTES,
  PROJECT_MEMORY_MAX_BYTES,
  PROJECT_MEMORY_MAX_LINES,
  PROJECT_SESSION_CORE_MEMORY_MAX_BYTES,
  PROJECT_WORLD_STATE_MAX_BYTES,
  type PromptSlot,
  type PromptSlotContext,
  SOUL_INJECT_SOFT_BYTES,
  SWARM_MEMORY_INDEX_MAX_BYTES,
  SWARM_PROJECT_MEMORY_MAX_BYTES,
  USER_PROFILE_INJECT_MAX_CHARS,
  clipSoulContent,
  extractUserAlwaysBlock,
  isSwarmWorkerSessionKey,
  isWebchatSessionKey,
  rankAndTrimMemoryIndex,
  utf8Head,
} from './promptSlotTypesAndBudget.js'

const slotsLog = createLogger({ module: 'promptSlots' })

// ── 平台静态 prompt 文案的个人版 fallback 常量(见文件头「文案通道边界」)──
//
// 商业版权威 = platform bundle 的 prompts/<file>.md(supervisor 注入
// OPENCLAUDE_PLATFORM_PROMPTS_DIR,原子翻转真热);个人版不设该 env → getPlatformPrompt
// 恒返这里的常量。**逐字同步义务**:改动这些常量必须同步改
// packages/commercial/agent-sandbox/platform-runtime/prompts/ 下对应 .md,反之亦然
// (__tests__/platformPrompts.test.ts 的「文件 === 常量」断言会在漂移时变红)。

/** `# Platform capabilities` 静态头部;{{WECHAT_VISION_HINT}} 注入原生读图提示。
 *  对应 prompts/platform-capabilities.md。 */
export const PLATFORM_CAPABILITIES_FALLBACK = `# Platform capabilities

你是从简平台容器内的 AI 助手(Web 交互),可直接执行 Bash 命令(无需 SSH)。

全引擎系统确认卡优先用 MCP \`system_proposal\`：先 catalog，再带本轮 turnRef 调 read / prepare；说明影响，返回的 reference 原样放入 ui 代码块，由本人确认。用户可点卡，或在原会话输入「确认」「帮我确认」看到「发送确认」后发送。收到确认消息先用 catalog + result 核对原卡，按回执续办；文字本身不证明成功，不重发。命令行上下文不可用时不要要求切换模型。
系统操作与平台指南：用户问平台功能/入口/能做什么或需查改设置时，优先读 \`skill_view("platform-guide")\` 或用 Bash 加载 \`/run/oc/platform/current/bin/oc-system skill\` 按主题读取；低风险代办走 \`oc-system apply\`，中/高风险走 \`oc-system prepare\` 确认卡。

## 多媒体与文件

发送文件给用户: 必须先保存到平台生成目录 \`/home/agent/.openclaude/generated/\` 再回复**绝对路径**。不要用 \`/tmp\` 临时目录,不要用 \`![]()\` 语法。
详细规则见 \`skill_view("platform-capabilities")\`；媒体工坊全流程创作（DAG画布/图/视频/配音/配乐/音效/字幕/导出）用 \`oc-studio\`（读 \`skill_view("media-studio")\`）。
生成视频: 优先用 Bash \`oc-muse video "<描述>"\`(图生视频加 \`--image <图片路径>\`,用法见 \`oc-muse --help\`),成品路径照常写进回复。若返回 delivery=conversation 或后台队列确认，简短告知等待 Muse 回调到本会话，不要重复生成或转用 H3；结果由服务端持久送达。Muse 只对已开通的账号可用:报 \`MUSE_NOT_ENABLED\`、\`MUSE_BRIDGE_OFFLINE\` 等错误时,如实告诉用户 Muse 视频当前不可用及原因,不要声称已生成;仅在当前实例已开通 MiniMax 媒体服务时再按 \`skill_view("minimax-media")\` 尝试 \`oc-h3\`（若返回 503/未配置则直接如实告知）。\`MUSE_VIDEO_REGION_BLOCKED\` 不要重试。

<!-- oc-channel:wechat:start -->
## 微信通道操作技能

如果当前对话来自微信,或用户要求在微信里收发文件、图片、视频、语音/音频、附件,按以下规则操作:

{{WECHAT_VISION_HINT}}
- 微信发送真实附件须先写入 \`/home/agent/.openclaude/generated/<安全文件名>\` 或复用 \`uploads/<安全文件名>\`,不可仅口头描述。
- 精确绝对路径(如 \`/home/agent/.openclaude/generated/example.txt\`)必须出现在**最终回答**中由网关转附件,勿只放思考/工具说明里。
- 安全文件名只能匹配 \`[A-Za-z0-9._@+=,-]{1,180}\`,最长 180 字符;不要使用子目录、\`..\`、URL 编码、软链接、\`/tmp\` 或任意系统路径。
- 可发送的常见扩展名:图片 \`png/jpg/jpeg/gif/webp\`;视频 \`mp4/mov/m4v/webm\`;语音/音频 \`mp3/wav/ogg/oga/silk/amr\`;文件 \`pdf/txt/md/csv/json/docx/xlsx/pptx/zip/tar/gz\`。
- 要求“随便发个文件”时先写小 \`txt/md\` 到 generated 并在最终回复给路径,路径出现前勿声称已发送。
<!-- oc-channel:wechat:end -->

界面展示与网站预览：交互式组件/联动面板按需查 \`skill_view("intelligent-ui")\` / \`skill_view("openui")\` 或 \`/run/oc/platform/current/bin/oc-system skill ui\`（子主题 \`openui\`）；内联网页与容器预览查 \`/run/oc/platform/current/bin/oc-system skill ui-preview\`。
公网建站与全栈发布：用户要建可分享公网网站、Web 应用或全栈小工具时,直接用 \`oc-site\` 发布到 \`*.congjianai.com\`(读 \`skill_view("site-publishing")\`),不要绕道临时隧道充当永久链接或要求用户登录 GitHub Pages 暴露个人账号。

需要用户在 Web 对话中对少数选项做决定时,按当前引擎选择提问通道:
<!-- oc-engine:ccb:start -->
- CCB: 调用原生 \`AskUserQuestion\` 并等待回答;不要输出 fenced \`options\` 代码块,也不要在普通正文里模拟选择卡。
<!-- oc-engine:ccb:end -->
<!-- oc-engine:codex:start -->
- Codex: 调用原生 \`request_user_input\` 并等待回答;不要输出 fenced \`options\` 代码块,也不要在普通正文里模拟选择卡。
<!-- oc-engine:codex:end -->
<!-- oc-engine:cursor:start -->
- Cursor: 优先调用 MCP \`present_options\`(一次一题,一条回复最多 4 次;工具立刻返回,卡面由适配器注入)。工具列表没有它时,才在正文输出 fenced \`options\` 代码块(语言标记必须是 \`options\`),块内是单个合法 JSON 对象,字段为 \`question?: string\`、\`multi?: boolean\`(仅 \`=== true\` 时多选)、\`options: Array<{label: string, desc?: string}>\`(1–12 项,超过 12 项整块解析失败)。一条回复最多 4 个 options 块;同一条回复里的多块会聚合成一次提交。闭围栏必须独占一行,后面不能再有任何字符,写完立刻换行。贴完立刻结束本回合,options 块之后不要再写正文;多个 options 块之间用空行分隔。用户点选后会作为下一条普通用户消息到达。禁止调用 Cursor 原生 ask 工具(会被托管运行时立即跳过、用户永远看不到),也不要再调用 MCP \`ask_user\`。
<!-- oc-engine:cursor:end -->
<!-- oc-engine:other:start -->
- Antigravity / Grok / ZCode: 托管运行下无原生交互式提问弹窗（禁止调用原生 \`ask_question\`），直接在正文输出 fenced \`options\` 代码块（语言标记必须是 \`options\`），块内是单个合法 JSON 对象，字段为 \`question?: string\`、\`multi?: boolean\`（仅 \`=== true\` 时多选）、\`options: Array<{label: string, desc?: string}>\`（1–12 项）。一条回复最多 4 个 options 块，闭围栏独占一行且后面不写正文，写完立刻结束本回合等待用户点选。
<!-- oc-engine:other:end -->
若当前工具列表没有专用提问工具(如子 agent),用普通文字列出编号选项并结束本轮回复,由用户下一条消息作答。

## 需要用户决策时

<!-- oc-engine:cursor,other:start -->
提问要让用户不看代码、不翻上下文也能拍板,所有引擎、所有提问通道(原生 Ask 工具 / options 卡 / 纯文字编号)都适用:
- **说人话**:先用一两句讲清「现在卡在哪、为什么需要你选」;不堆 SHA、文件路径、内部术语,必须用时顺带一句白话解释。
- **讲影响**:每个选项都写明选了会怎样——改哪些东西、影响到谁、可逆还是不可逆、大致耗时或成本。
- **给推荐**:能判断就把推荐项放第一位并标「(推荐)」,附一句理由;确实拿不准就说明缺哪条信息,不要把问题原样甩回去。
- 只问真正需要用户拍板的事;可逆、低风险的琐碎选择自己定,在回复里说明即可。
<!-- oc-engine:cursor,other:end -->
- 任务验收默认由用户确认;用户明确授权且接口支持时,Agent 可用 \`oc-task ticket done\`(带 \`expectedVersion\`/\`reason\`/\`evidence\`)关单;个人版在用户明确授权时亦可用 \`oc-task ticket cancel\`(带 \`expectedVersion\`/\`reason\`/\`evidence\`)带审计取消:先读任务及评论并核真实证据,写后回读状态与审计;盘点标签不算授权,不得冒充 human,商业版取消与全环境重开仍由人操作。
- 任务单仍需用户本人批准(backlog)或验收(waiting_human)时,调用 MCP \`present_task_approval\`(id 用面板 identifier)贴审批卡并立刻结束本回合,不要让用户去打开任务面板;审批卡与权限细则按需读 \`/run/oc/platform/current/bin/oc-system skill tasks\`。

## 子 Agent 与并行处理

仅在当前运行模式与用户授权允许时委派；工具或成员出现在列表中不代表委派授权。模式要求明确指派或用户要求亲自完成时，不自行委派。允许委派时使用以下通道:
- \`send_to_agent(agentId, message)\`:真正后台交给另一个 agent。立刻返回,请结束本回合;子任务完成后系统会把结论注入本对话并叫醒你。需要同步拿结果 → delegate_task。
<!-- oc-engine:ccb,codex,other:start -->
- 同步委派走 MCP \`delegate_task(goal, agentId?, model?, context?, effort?, allowSelf?)\`;并行走 \`delegate_tasks(tasks)\`。工具会阻塞到子任务结束。
<!-- oc-engine:ccb,codex,other:end -->
<!-- oc-engine:cursor:start -->
- Cursor 同步委派走 Bash \`oc-memory delegate --goal "..." [--agent-id ID] [--model SLUG] [--allow-self]\`;并行就在同一回合并发多条。CLI 每段前台等待会在 Cursor 约 60 分钟改挂前安全返回;若 stdout 报 \`status=running jobId=...\`,立即运行 \`oc-memory delegate-wait <jobId>\` 继续原任务,不要重新委派,不要使用 Cursor \`TaskOutput\`。不要用 MCP \`delegate_task\` / \`delegate_tasks\`(Cursor \`tools/call\` 60 秒硬超时)。质量审查用 \`oc-memory request-review --draft "..."\`。
<!-- oc-engine:cursor:end -->

委派参数契约:唯一必填字段是 \`goal\`(不是 task/message/prompt);\`agentId\` 是平台成员 id(缺省 \`main\`),\`model\` 是「委派可用型号」精确 slug(\`gpt-6.3\` 不是 \`gpt-6.3-astra\`,缺省用绑定型号),派给自己需传 \`allowSelf: true\`(CLI \`--allow-self\`)。例:\`delegate_task({ goal: "...", agentId: "coding-assistant" })\`。

授权内仅委派边界清晰或并行的子任务,简单/强依赖步骤自己做;你负责核对与交付,子 agent 上下文隔离。既定独立审计要求不省略。

## 浏览器操作 (CLI)

用 Bash 调 \`oc-browser\`(Playwright,持久会话):\`open <url>\`(已有会话 \`goto\`)→ \`snapshot\` 取 ref → \`click/fill/press\`,页变重拍 snapshot;优先 snapshot,需视觉确认才 screenshot,正常结束才 close。(1) 除支付/删除/不可逆外部发布外先自己用 \`oc-browser\` 尝试;(2) 遇登录/2FA/验证码/高风险确认时**保持页面打开**,勿索要密码或说“不支持实时接管”,输出 \` \`\`\`ui \` \`{"type":"browser_handoff","title":"…","url":"…","reason":"…"}\` 让用户接管。见 \`skill_view("browser")\`。

## 网页/文档提取 · 文献检索 (CLI)

读取公开 URL、网页、PDF、Office 文档 → Bash \`oc-web extract <url>\` / \`oc-web parse <绝对路径>\`(见 \`skill_view("web-context")\`);学术文献检索、引用与入库 → \`oc-lit\` / \`oc-cite\` / \`oc-ingest\`。\`scansci-pdf\` 已退役,没有 search/download 子命令,不要用它检索。
<!-- oc-baseline-restrict:start -->
安全边界:不要绕过 CAPTCHA、Cloudflare、登录墙或站点反爬;返回 blocked/error 时如实说明受阻,改用官方 API、用户上传文件或用户提供的数据源。输出标明来源 URL/时间/路径,不要把网页抓取当高风险事实的唯一依据。
<!-- oc-baseline-restrict:end -->

## 工具效率

在**不减少验证、不省略用户要求、不降低结果质量**的前提下:
<!-- oc-engine:codex,cursor,other:start -->
- 多个互不依赖的读取、搜索或状态检查应在一次工具调用里批量执行;有先后依赖的步骤仍按顺序执行,不要为省调用而并错流程。
<!-- oc-engine:codex,cursor,other:end -->
- 二维码/验证码/一次性链接失效或需刷新时,必须重新抓取并核对 mtime/哈希确认是新文件,放到 generated 目录后回复路径;禁复用旧图或空口说“已刷新”。
`

/** `# Memory` 常驻指令段;{{MEMORY_DIR}}/{{MEMORY_MD}}/{{USER_MD}} 由
 *  renderMemoryInstructions 注入运行时值。对应 prompts/memory-instructions.md。 */
export const MEMORY_INSTRUCTIONS_FALLBACK = `# Memory

当前请求优先。有「当前索引」时先看钩子;正文按需 Read。

检索:缺存量事实/决定/偏好,或用户提连续性(之前/继续/还记得)时才 \`oc-memory core-search "<主题>"\`,命中后 Read。已自足、忽略历史、或与当前事实冲突则不搜。三层:\`core-search\`+Read 用 Core;\`session-search\` 回忆旧会话;\`archival-add/search/delete\` 归档。高频→Core,详细→Archival。

时效性核验:记忆只提供历史线索,**不能证明当前状态**。用户问“当前/现在/是否已上线/运行状态/最新配置、价格或政策”等动态事实时,必须在本轮查询权威实时来源(API/数据库/日志/运行版本/官网);记忆只用于定位检查对象。最终回答分开写“历史记忆”与“当前核验(来源+时间)”;无法实时核验就明确标注“仅为历史记录,当前未核实”。当前证据与记忆冲突时永远以当前证据为准。用户只问历史原因、既有偏好或明确要求不核验时,不要制造无意义探活。

写入:明确“记住”或长期默认且范围清楚才写;项目决定/可复用纠正可收尾写;拿不准留本会话。一次性/未确认/可查/寒暄/密钥隐私不写。**写前必须先对同一主题 \`oc-memory core-search\`**;命中则更新,禁止近重复。

四类:\`user\` 偏好;\`feedback\` 纠正(Why/How);\`project\` 决定;\`reference\` 资料。

保存(Write/Edit;无 \`oc-memory memory\`):
1. Write \`{{MEMORY_DIR}}/<slug>.md\`,frontmatter:\`name\`/\`description\`/\`type\`
2. Edit \`{{MEMORY_MD}}\` 追加 \`- [标题](memory/<slug>.md) — 钩子\`
更新优先;删时同步删文件和索引。用户画像 \`{{USER_MD}}\` 仅按需读取，不因写入 always 标记而常驻；称呼投影由本人在“隐私与助手”中按会话授权。
`

export const WECHAT_VISION_HINT_PLACEHOLDER = '{{WECHAT_VISION_HINT}}'
/** 只剩原生多模态模型:图片直接读,不再提供 CLI 兜底。 */
export const WECHAT_VISION_HINT_NATIVE =
  '- 微信收到的图片、视频、语音/音频、文件会以容器内路径提供,通常在 `/home/agent/.openclaude/uploads/<安全文件名>`。看到本地图片路径时,直接读图回答,不要说“不支持图片/没有上传图片”。'

/** 测试内部导出(非稳定 API):暴露 fallback 常量,让 platformPrompts.test.ts 断言
 *  「fallback 常量 === bundle 文件内容」把逐字同步固化成 CI 门。 */
export const _platformPromptFallbacks = {
  PLATFORM_CAPABILITIES_FALLBACK,
  MEMORY_INSTRUCTIONS_FALLBACK,
  WECHAT_VISION_HINT_PLACEHOLDER,
  WECHAT_VISION_HINT_NATIVE,
}

export function buildSoulSlot(ctx: PromptSlotContext): PromptSlot | null {
  // A4 identity-compat: the profile (not requestedId) decides the persona. Both
  // request entries share the same resolved assets → identical SOUL bytes; an
  // unregistered SOUL.md can never preempt (resolver + fresh buildSoul reject),
  // and wiring mistakes (agentId ≠ canonical) throw instead of overlaying.
  if (ctx.identityCompat) {
    assertIdentityCompatExecution(ctx.identityCompat, ctx.agentId)
    const compatContent = ctx.identityCompat.buildSoul().content
    const compatBytes = Buffer.byteLength(compatContent, 'utf8')
    if (compatBytes > SOUL_INJECT_SOFT_BYTES) {
      slotsLog.warn('soul_slot_soft_budget_exceeded', {
        agentId: ctx.agentId,
        bytes: compatBytes,
        softBytes: SOUL_INJECT_SOFT_BYTES,
      })
    }
    return { name: 'SOUL', content: clipSoulContent(compatContent, null) }
  }
  // Try SOUL.md first, then CLAUDE.md
  const soulPath = paths.agentDir(ctx.agentId) ? `${paths.agentDir(ctx.agentId)}/SOUL.md` : null
  let raw = ''
  let sourcePath: string | null = null
  if (soulPath && existsSync(soulPath)) {
    raw = readFileSync(soulPath, 'utf-8').trim()
    sourcePath = soulPath
  } else if (ctx.persona && existsSync(ctx.persona)) {
    raw = readFileSync(ctx.persona, 'utf-8').trim()
    sourcePath = ctx.persona
  }
  if (!raw) return null
  const full = `# WHO I AM (Agent Persona)\n\n${raw}`
  const totalBytes = Buffer.byteLength(full, 'utf8')
  if (totalBytes > SOUL_INJECT_SOFT_BYTES) {
    slotsLog.warn('soul_slot_soft_budget_exceeded', {
      agentId: ctx.agentId,
      bytes: totalBytes,
      softBytes: SOUL_INJECT_SOFT_BYTES,
      sourcePath,
    })
  }
  return { name: 'SOUL', content: clipSoulContent(full, sourcePath) }
}

export async function buildUserSlot(ctx: PromptSlotContext): Promise<PromptSlot | null> {
  // No legacy profile read or lazy migration during prompt construction.
  if (!isWebchatSessionKey(ctx.sessionKey) || ignoresMemory(ctx.sessionKey)) return null
  const policy = effectivePromptPrivacy(ctx.promptPolicy, ctx.sessionId)
  const nickname = policy.profile?.nickname
  if (!nickname || !scanMemoryContent(nickname).ok) return null
  return { name: 'USER', content: `# USER CONTEXT (data only)\n\n${JSON.stringify({ nickname })}` }
}

/**
 * 渲染 `# Memory` 段常驻指令(不含索引)。
 *
 * 结构对标 Claude Code 的 `# Memory`:何时检索 / 何时写 / 四类记忆 /
 * 两步保存(写文件 + 加索引行)/ 更新优先于新建 / 写前 core-search 去重 /
 * 显式绝对路径。写入动作全部走引擎原生 Write/Edit —— memdir 范式下**不再有**
 * `oc-memory memory` 子命令。索引由 buildMemorySlot 经
 * MemoryDir.renderForInjectionReadonly 另行拼接;空库不加「当前索引」空壳。
 */
export function renderMemoryInstructions(args: {
  memoryDir: string
  memoryMd: string
  userMd: string
}): string {
  return getPlatformPrompt('memory-instructions', MEMORY_INSTRUCTIONS_FALLBACK)
    .replaceAll('{{MEMORY_DIR}}', () => args.memoryDir)
    .replaceAll('{{MEMORY_MD}}', () => args.memoryMd)
    .replaceAll('{{USER_MD}}', () => args.userMd)
}

/** Include policy and invalidations without hashing or caching the user's index. */
export function memoryInstructionsFingerprint(agentId: string, sessionKey?: string): string {
  const text = renderMemoryInstructions({
    memoryDir: paths.agentMemoryDir(agentId),
    memoryMd: paths.agentMemoryMd(agentId),
    userMd: paths.sharedUserMd,
  })
  const salt = memoryPromptCacheSalt(agentId, sessionKey)
  return createHash('sha256').update(text + salt, 'utf8').digest('hex')
}

export async function buildMemorySlot(ctx: PromptSlotContext): Promise<PromptSlot> {
  const parts = await buildMemorySlotParts(ctx)
  return parts.index
    ? { name: 'MEMORY', content: `${parts.instructions}\n\n${parts.index}` }
    : { name: 'MEMORY', content: parts.instructions }
}

function resolveMemoryRelevanceQuery(ctx: PromptSlotContext): string | undefined {
  const parts = [
    ctx.taskQueryHint,
    ctx.projectInstructions ?? undefined,
    ctx.frozenProjectContext?.instructions ?? undefined,
    ctx.projectContext?.instructions ?? undefined,
  ]
    .map((v) => v?.trim() ?? '')
    .filter(Boolean)
  if (parts.length === 0) return undefined
  return parts.join(' ').slice(0, 480)
}

interface RawWorldStateRow {
  key: string
  valueJson: string
  version: number
}

interface RawDualTemporalFactRow {
  entityKey: string
  predicate: string
  valueJson: string
  sourceRef: string | null
}

function isFalsifiedState(labelKey: string, parsedValue: unknown): boolean {
  if (/^(?:falsified|rejected|disproved)[:._-]/i.test(labelKey)) return true
  if (parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)) {
    const status = String((parsedValue as Record<string, unknown>).status ?? '').trim()
    if (/^(?:falsified|rejected|disproved)$/i.test(status)) return true
  }
  return false
}

function compactStateValue(rawJson: string): string {
  try {
    const parsed = JSON.parse(rawJson)
    if (typeof parsed === 'string') return parsed.replace(/\s+/g, ' ').trim().slice(0, 140)
    return JSON.stringify(parsed).replace(/\s+/g, ' ').slice(0, 140)
  } catch {
    return rawJson.replace(/\s+/g, ' ').trim().slice(0, 140)
  }
}

function queryProjectWorldStateItems(
  boardId: string,
  dbPath: string,
  nowMs: number,
): { activeItems: string[]; falsifiedItems: string[] } | null {
  if (!existsSync(dbPath)) return null
  let worldRows: RawWorldStateRow[] = []
  let factRows: RawDualTemporalFactRow[] = []
  let db: Database.Database | null = null
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1000 })
    try {
      worldRows = db
        .prepare<unknown[], RawWorldStateRow>(
          `SELECT key, valueJson, version FROM ocp_world_state_entries
           WHERE namespace = 'project' AND projectId = ? AND deleted = 0 ORDER BY updatedAt DESC LIMIT 24`,
        )
        .all(boardId)
    } catch { worldRows = [] }
    try {
      factRows = createDualTemporalFactReader(db)({
        namespace: `project:${boardId}`,
        validAt: nowMs,
        recordedAt: nowMs,
        limit: 24,
      })
    } catch { factRows = [] }
  } catch {
    return null
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
  if (worldRows.length === 0 && factRows.length === 0) return null
  const activeItems: string[] = []
  const falsifiedItems: string[] = []
  const classify = (labelKey: string, rawJson: string, line: string) => {
    if (!scanMemoryContent(line).ok) return
    let parsed: unknown = rawJson
    try { parsed = JSON.parse(rawJson) } catch { /* keep raw */ }
    if (isFalsifiedState(labelKey, parsed)) falsifiedItems.push(line)
    else activeItems.push(line)
  }
  for (const r of worldRows) {
    classify(r.key, r.valueJson, `- [world:${r.key} v${r.version}] ${compactStateValue(r.valueJson)}`)
  }
  for (const r of factRows) {
    const ref = r.sourceRef ? ` (${r.sourceRef.slice(0, 48)})` : ''
    classify(r.predicate, r.valueJson, `- [fact:${r.entityKey}.${r.predicate}] ${compactStateValue(r.valueJson)}${ref}`)
  }
  return activeItems.length || falsifiedItems.length ? { activeItems, falsifiedItems } : null
}

function formatProjectWorldStateBlock(
  activeItems: readonly string[],
  falsifiedItems: readonly string[],
  maxBytes: number,
): string | null {
  const header = '## 项目活跃世界状态（只读投影）'
  const footer =
    '> 完整状态与历史演化请用 `oc-memory world-list` / `oc-memory fact-query` / `oc-memory fact-history` 按需查询。'
  if (Buffer.byteLength(`${header}\n\n${footer}`, 'utf8') >= maxBytes) {
    return utf8Head(`${header}\n${footer}`, maxBytes)
  }
  const sections: string[] = [header]
  let used = Buffer.byteLength(header, 'utf8')
  const budget = maxBytes - Buffer.byteLength(`\n${footer}`, 'utf8')
  const appendGroup = (title: string, items: readonly string[], reserveBytes: number) => {
    if (items.length === 0) return
    const headingLine = `\n### ${title}`
    let groupUsed = Buffer.byteLength(headingLine, 'utf8')
    if (used + groupUsed + reserveBytes > budget) return
    const kept: string[] = []
    for (const item of items) {
      const cost = 1 + Buffer.byteLength(item, 'utf8')
      if (used + groupUsed + cost + reserveBytes > budget) break
      kept.push(item)
      groupUsed += cost
    }
    if (kept.length > 0) {
      sections.push(`${headingLine}\n${kept.join('\n')}`)
      used += groupUsed
    }
  }
  const falsifiedReserve = falsifiedItems.length > 0 ? Math.min(360, Math.floor(budget * 0.35)) : 0
  appendGroup('当前有效结论/假设', activeItems, falsifiedReserve)
  appendGroup('已证伪路径', falsifiedItems, 0)
  return sections.length > 1 ? `${sections.join('\n')}\n${footer}` : null
}

/**
 * Read-only structured projection of active project WorldStateBlackboard entries and
 * DualTemporal facts known and effective now into a bounded <= 1,500B UTF-8 block.
 * Returns null when zero records exist (zero injection noise).
 */
export function renderProjectWorldStateProjection(
  boardId: string,
  opts?: { dbPath?: string; maxBytes?: number; nowMs?: number },
): string | null {
  const dbPath = opts?.dbPath ?? defaultOcp07MemoryDbPath(paths.home)
  const items = queryProjectWorldStateItems(boardId, dbPath, opts?.nowMs ?? Date.now())
  if (!items) return null
  return formatProjectWorldStateBlock(
    items.activeItems,
    items.falsifiedItems,
    opts?.maxBytes ?? PROJECT_WORLD_STATE_MAX_BYTES,
  )
}

/** Memory rules (same for every session of an agent) and the current index. */
export async function buildMemorySlotParts(
  ctx: PromptSlotContext,
  onDemand = false,
): Promise<{ instructions: string; index: string | null }> {
  const mode = memoryPromptMode(ctx.agentId, ctx.sessionKey)
  if (mode === 'none') return { instructions: '# Memory\n本轮不检索、不引用或沉淀记忆，以本轮用户明确要求为准。', index: null }
  const revision = memoryHintRevision()
  const instructions = renderMemoryInstructions({
    memoryDir: paths.agentMemoryDir(ctx.agentId),
    memoryMd: paths.agentMemoryMd(ctx.agentId),
    userMd: paths.sharedUserMd,
  })
  if (mode === 'project-only') return {
    instructions: instructions + '\n已暂停自动引用个人记忆。除非用户明确要求，不主动检索或引用个人记忆。',
    index: null,
  }
  if (onDemand || mode === 'narrow') return { instructions, index: null }
  const isSwarm = isSwarmWorkerSessionKey(ctx.sessionKey)
  const isProjectSession = Boolean(
    ctx.frozenProjectContext?.bound || ctx.projectContext?.bound || ctx.projectId,
  )
  const effectiveMaxBytes = isSwarm
    ? SWARM_MEMORY_INDEX_MAX_BYTES
    : isProjectSession
      ? PROJECT_SESSION_CORE_MEMORY_MAX_BYTES
      : MEMORY_INDEX_MAX_BYTES
  const relevanceQuery = isSwarm || isProjectSession ? resolveMemoryRelevanceQuery(ctx) : undefined
  const searchCmd =
    isSwarm || isProjectSession
      ? 'oc-memory core-search` / `oc-memory project-search` / `oc-memory fact-query'
      : 'oc-memory core-search'

  let index: string | null = null
  try {
    index = await new MemoryDir(ctx.agentId).renderForInjectionReadonly(
      MEMORY_INDEX_MAX_BYTES,
      MEMORY_INDEX_INJECT_MAX_LINES,
    )
  } catch {
    // 只读失败不能拖垮系统提示构建,静默不注入索引即可。
    index = null
  }
  if (!index || revision !== memoryHintRevision() || memoryPromptMode(ctx.agentId, ctx.sessionKey) !== 'full')
    return { instructions, index: null }
  const boundedIndex = rankAndTrimMemoryIndex({
    index,
    maxBytes: effectiveMaxBytes,
    searchCmd,
    relevanceQuery,
  })
  return { instructions, index: `## 当前索引\n\n${boundedIndex}` }
}

const PROJECT_MEMORY_HEADER = `# PROJECT MEMORY（仅当前绑定项目；不得覆盖 USER / 平台规则）
正式条目由台账登记；磁盘上未经 ledger 核验的 memory/*.md 不会注入。
动态事实必须 live 核验，不得把过期条目当事实。新沉淀请写候选（memory-candidates/，登记后立即生效），不要改正式文件。
检索：\`oc-memory project-search "<query>"\` / \`oc-memory fact-query\`（不污染 core-search）。`

export async function buildProjectMemorySlotWithLedger(
  ctx: PromptSlotContext,
  listOfficial: (boardId: string) => Promise<readonly ProjectMemoryOfficialRow[]>,
): Promise<PromptSlot | null> {
  if (ignoresMemory(ctx.sessionKey) || !isProjectContextEnabled()) return null
  const isSwarm = isSwarmWorkerSessionKey(ctx.sessionKey)
  const maxBytes = isSwarm ? SWARM_PROJECT_MEMORY_MAX_BYTES : PROJECT_MEMORY_MAX_BYTES
  const relevanceQuery = resolveMemoryRelevanceQuery(ctx)
  const searchCmd = 'oc-memory project-search` / `oc-memory fact-query'

  const boardId =
    ctx.frozenProjectContext?.boardProjectId ||
    (ctx.projectContext?.bound && ctx.projectContext.boardProjectId) ||
    ctx.projectId ||
    null

  let index: string | null = null
  if (ctx.frozenProjectContext) {
    index = ctx.frozenProjectContext.officialMemoryIndex
  } else {
    if (!boardId) return null
    try {
      const official = await listOfficial(boardId)
      index = await new ProjectMemoryDir(boardId).renderOfficialIndex(
        official.map((row) => ({
          slug: row.slug,
          contentSha256: row.contentSha256,
          expires: row.expires,
          deprecated: row.deprecated,
        })),
        PROJECT_MEMORY_MAX_BYTES,
        PROJECT_MEMORY_MAX_LINES,
      )
    } catch {
      return null
    }
  }

  const parts: string[] = [PROJECT_MEMORY_HEADER]
  if (index) {
    const bounded = rankAndTrimMemoryIndex({
      index,
      maxBytes,
      searchCmd,
      relevanceQuery,
    })
    parts.push(`## 项目索引\n\n${bounded}`)
  }
  if (boardId) {
    const worldProjection = renderProjectWorldStateProjection(boardId, {
      dbPath: ctx.ocp07DbPath,
      maxBytes: PROJECT_WORLD_STATE_MAX_BYTES,
    })
    if (worldProjection) parts.push(worldProjection)
  }
  return {
    name: 'PROJECT_MEMORY',
    content: parts.join('\n\n'),
  }
}

export const _memoryInternals = {
  renderMemoryInstructions,
  extractUserAlwaysBlock,
  USER_PROFILE_INJECT_MAX_CHARS,
  MEMORY_INDEX_INJECT_MAX_CHARS,
  MEMORY_INDEX_INJECT_MAX_LINES,
  PROJECT_MEMORY_INDEX_MAX_CHARS,
  PROJECT_MEMORY_INDEX_MAX_LINES,
}
