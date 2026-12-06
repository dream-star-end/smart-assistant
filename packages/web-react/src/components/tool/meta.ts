/**
 * 工具图标 / 标签 / 摘要的解析层（Aurora 视觉，功能基线对齐现网
 * `_TOOL_ICONS` / `_TOOL_LABELS` / `_MCP_SERVER_META` / `_MCP_OP_META` / `_toolSummary`）。
 *
 * 兼容 v3/Codex 历史工具名：Codex wrapper 会先在 format 层归一化；
 * 少量非 wrapper Codex item 在这里给出友好标签/摘要。
 * 图标统一走 lucide-react（Aurora 设计系统的图标权威源），不再内联 SVG 字符串。
 */
import {
  AppWindow,
  Archive,
  BarChart3,
  Boxes,
  Brain,
  Camera,
  Clock,
  Eye,
  FilePlus,
  FileText,
  FolderOpen,
  FormInput,
  Globe,
  Image as ImageIcon,
  Keyboard,
  Layers,
  ListChecks,
  Mic,
  MousePointer2,
  Music,
  NotebookPen,
  Pencil,
  Plug,
  Search,
  Send,
  Server,
  Sparkles,
  TrendingUp,
  Users,
  Video,
  Wrench,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { createElement } from "react";
import { agentDisplayName } from "../chat/agentNames";
import { searchExtraToolsQuery } from "../../lib/chat/extraTool";
import { mappedLiveActivityLabel } from "../../lib/chat/liveActivityLabel";
import { AtelierIcon } from "../ui/AtelierIcons";
import { asArr, asStr, detectShellFileWrites, parseCodexTypeName, safeSubtaskDescription, shortPath, stripShellWrapperForDisplay } from "./format";
import { describeOcBashJobAction, extractCleanShellCommandLine, extractShellStepIntent, looksLikeRawShellNoise } from "./shellSummary";

function makeAtelierToolIcon(name: "agent" | "terminal" | "shield"): LucideIcon {
  const Icon = ({ size = 16, className }: { size?: number | string; className?: string }) =>
    createElement(AtelierIcon, {
      name,
      size: typeof size === "number" ? size : Number(size) || 16,
      className,
    });
  Icon.displayName = `AtelierToolIcon(${name})`;
  return Icon as unknown as LucideIcon;
}

export const AtelierAgentIcon = makeAtelierToolIcon("agent");
export const AtelierTerminalIcon = makeAtelierToolIcon("terminal");
export const AtelierShieldIcon = makeAtelierToolIcon("shield");

/** 工具卡图标底色语义(对齐设计稿 aurora-conversation-cards 的 .tic.tn-* 分色)。 */
export type ToolTone = "accent" | "success" | "info" | "warning" | "neutral";
export type ToolMeta = { icon: LucideIcon; label: string; tone?: ToolTone };

// ── builtin claude-code 工具(tone 对齐设计稿:终端紫/编辑写入绿/读取搜索灰/网页蓝)──
const TOOL_META: Record<string, ToolMeta> = {
  Bash: { icon: AtelierTerminalIcon, label: "终端", tone: "accent" },
  Read: { icon: FileText, label: "读取文件", tone: "neutral" },
  Edit: { icon: Pencil, label: "编辑文件", tone: "success" },
  Write: { icon: FilePlus, label: "写入文件", tone: "success" },
  Grep: { icon: Search, label: "搜索内容", tone: "neutral" },
  Glob: { icon: FolderOpen, label: "搜索文件", tone: "neutral" },
  WebFetch: { icon: Globe, label: "网页抓取", tone: "info" },
  WebSearch: { icon: Globe, label: "网页搜索", tone: "info" },
  McpSearch: { icon: Search, label: "查找工具", tone: "info" },
  search_tool: { icon: Search, label: "查找工具", tone: "info" },
  use_tool: { icon: Plug, label: "调用工具", tone: "info" },
  // CCB 延迟工具包装:SearchExtraTools 找工具;ExecuteExtraTool 正常由展示层拆成内层工具,
  // 只有 tool_name 还没流到时才会以包装名落到这里。
  SearchExtraTools: { icon: Search, label: "查找工具", tone: "info" },
  ExecuteExtraTool: { icon: Plug, label: "调用工具", tone: "info" },
  TodoWrite: { icon: ListChecks, label: "任务列表", tone: "accent" },
  NotebookEdit: { icon: NotebookPen, label: "笔记本", tone: "neutral" },
  Task: { icon: AtelierAgentIcon, label: "子任务", tone: "accent" },
  Agent: { icon: AtelierAgentIcon, label: "子任务", tone: "accent" },
  // cursor 引擎经网关归一化后的产品名;CCB 的 AskUserQuestion 走 PermissionCard 专用答题卡,
  // 此条只兜 cursor 工具消息与历史降级渲染。
  AskUserQuestion: { icon: FormInput, label: "向用户提问", tone: "accent" },
  // CCB Kairos cron 工具(已在商业容器禁用,agent 侧改走 openclaude-memory 的
  // reminder 工具族);保留 meta 让历史会话的卡片仍有语义标签。
  CronList: { icon: Clock, label: "定时任务列表", tone: "accent" },
  CronCreate: { icon: Clock, label: "创建定时任务", tone: "accent" },
  CronDelete: { icon: Clock, label: "删除定时任务", tone: "accent" },
  // v3/Codex 历史会话里可能出现的非标准 toolName，补语义标签避免裸英文。
  Skill: { icon: Sparkles, label: "启用技能", tone: "accent" },
  TaskOutput: { icon: AtelierAgentIcon, label: "子任务结果", tone: "accent" },
  EnterPlanMode: { icon: ListChecks, label: "进入计划模式", tone: "accent" },
  ExitPlanMode: { icon: ListChecks, label: "退出计划模式", tone: "accent" },
  TaskStop: { icon: AtelierAgentIcon, label: "停止子任务", tone: "warning" },
  delegate_task: { icon: AtelierAgentIcon, label: "委托子任务", tone: "accent" },
  delegate_tasks: { icon: Users, label: "并行委派", tone: "accent" },
  delegate_wait: { icon: Clock, label: "等待委派", tone: "accent" },
  // Antigravity 1.5.8 native swarm tools (OCV5-809).
  SwarmBoard: { icon: Users, label: "蜂群协作看板", tone: "accent" },
  SwarmManage: { icon: Users, label: "蜂群调度", tone: "accent" },
  SwarmPost: { icon: Send, label: "蜂群广播", tone: "info" },
  SwarmReadBoard: { icon: Eye, label: "读取讨论板", tone: "neutral" },
  SwarmWait: { icon: Clock, label: "等待蜂群回复", tone: "neutral" },
  swarm: { icon: Users, label: "蜂群调度", tone: "accent" },
  post_message: { icon: Send, label: "蜂群广播", tone: "info" },
  read_board: { icon: Eye, label: "读取讨论板", tone: "neutral" },
  swarm_wait: { icon: Clock, label: "等待蜂群回复", tone: "neutral" },
};

const CODEX_TYPE_META: Record<string, ToolMeta> = {
  imageView: { icon: Eye, label: "查看图片", tone: "warning" },
  imageGeneration: { icon: ImageIcon, label: "生成图片", tone: "accent" },
  contextCompaction: { icon: Archive, label: "压缩上下文", tone: "neutral" },
  enteredReviewMode: { icon: AtelierAgentIcon, label: "进入审阅模式", tone: "accent" },
  exitedReviewMode: { icon: AtelierAgentIcon, label: "退出审阅模式", tone: "neutral" },
  dynamicToolCall: { icon: Wrench, label: "工具调用", tone: "neutral" },
  mcpToolCall: { icon: Wrench, label: "MCP 工具", tone: "neutral" },
  userMessage: { icon: AtelierAgentIcon, label: "Codex 消息", tone: "neutral" },
  // 子代理生命周期事件(started/completed);存量孤儿消息(toolName 'unknown' + item 在
  // output)也会经 format 层兜底归一化到这里。注:webSearch 恒被归一化为内置 WebSearch
  // (normalizeCodexTool 无失败分支),不需要 codex 级 meta 条目。
  subAgentActivity: { icon: AtelierAgentIcon, label: "子代理活动", tone: "accent" },
};

// ── 容器内 oc-* CLI(经 Bash 调用)→ 语义卡:单一权威表 ──
//
// oc-web/oc-lit/… 是通过 `Bash` 执行的命令行(`oc-web extract <url>`),工具名恒为
// "Bash";若不特判就全渲染成通用"终端"卡并把原始命令外露。OC_TOOLS 是所有 oc-* CLI 的
// **唯一权威定义源**:header 图标/标签/底色(resolveToolMeta)与 body 专属卡分派
// (researchCards.OC_BODY_CARDS,以 OcCli 为键做编译期约束)都从这里派生 —— 加新 oc-*
// 工具只需在此登记一处,header 立即生效、body 至少落通用 GenericOcCard(不会再出现
// "加了 header 忘了 body"导致泄漏原始命令的半更新,即历史提交 a1707d54 的那类漂移)。
export const OC_TOOLS = {
  "oc-web": { icon: Globe, label: "网页/文档提取", tone: "info" },
  "oc-web-context": { icon: FileText, label: "网页/文档解析", tone: "info" },
  "oc-browser": { icon: AppWindow, label: "浏览器", tone: "info" },
  "oc-lit": { icon: Search, label: "文献检索", tone: "info" },
  "oc-cite": { icon: FileText, label: "引用铸造", tone: "info" },
  "oc-ingest": { icon: Archive, label: "资料入库", tone: "accent" },
  "oc-litrag": { icon: Brain, label: "文献问答", tone: "accent" },
  "oc-report": { icon: NotebookPen, label: "研究报告", tone: "accent" },
  "oc-rank": { icon: BarChart3, label: "排序打分", tone: "info" },
  "oc-market": { icon: Sparkles, label: "AI 市场", tone: "accent" },
  // 对话内发起技能训练优化/生成评测用例(P2,回环 relay 到容器 gateway 自身 train/gen API)。
  "oc-skill": { icon: Sparkles, label: "技能训练", tone: "accent" },
  // 任务面板 CLI(Bash 调 /api/board)。漏登记会把 oc-task 渲成通用「终端」并外露原始命令。
  "oc-task": { icon: ListChecks, label: "任务面板", tone: "accent" },
  "oc-xlsx": { icon: BarChart3, label: "表格生成", tone: "success" },
  "oc-pdf": { icon: FileText, label: "PDF 生成", tone: "success" },
  "oc-docx": { icon: FileText, label: "Word 生成", tone: "success" },
  "oc-slides": { icon: AppWindow, label: "幻灯片生成", tone: "success" },
  "oc-poster": { icon: ImageIcon, label: "海报生成", tone: "success" },
  // memory/archival/session_search 从 MCP 工具迁到 CLI(2026-07-07)后经 Bash 调用,
  // 专属卡沿用旧语义("记忆")。oc-vision 已下线(OCV5-547)。
  "oc-memory": { icon: Brain, label: "记忆", tone: "accent" },
  "oc-minimax": { icon: Sparkles, label: "媒体生成", tone: "accent" },
  // mmx = oc-minimax 的软链(Dockerfile `ln -sf oc-minimax mmx`);同图标/标签/卡。
  mmx: { icon: Sparkles, label: "媒体生成", tone: "accent" },
  // 应用连接器(webdav/imap/notion/github/feishu):body 专属卡含写操作确认卡
  // (connectorCards.tsx,human-in-the-loop 安全关键)。
  "oc-connect": { icon: Plug, label: "插件", tone: "accent" },
  // 市场 Plugin(知识星球/微博等)沿用同一服务端确认账本与确认卡；CLI stdout 只提供
  // 不透明 confirmation id，卡片内容仍由后端权威详情铸造。
  "oc-plugin": { icon: Plug, label: "插件", tone: "accent" },
  // 同花顺行情插件（OCV5-383，本机插件，命令名不带 oc- 前缀，同 mmx）：`ths quote 600519 --ui` 等。
  ths: { icon: TrendingUp, label: "同花顺行情", tone: "info" },
} satisfies Record<string, ToolMeta>;

/** oc-* CLI 名的联合类型(= OC_TOOLS 的键)。body 卡注册表以它为键,保证不会给未登记的
 *  CLI 注册卡片 —— 单一权威的编译期约束。 */
export type OcCli = keyof typeof OC_TOOLS;

// oc-* 程序名只在【命令位置】才算调用:行首(可有前导空白)、shell 分隔符
// (`\n ; & | (`,涵盖 && / ||)之后,允许前导环境变量赋值(`FOO=1 oc-lit`)与绝对/相对
// 路径前缀(`/usr/local/bin/oc-lit`)。这样 `echo oc-web`、`cat oc-web.sh` 这类把 oc-web
// 当参数/文本的命令不会误判成 CLI 调用;lookahead 保证 `oc-lit` 不吞 `oc-litrag`。
// 这是 oc-* 检测的**唯一权威**(旧 researchCards.matchOcTool 已退役,消除双检测漂移:
// 原 matchOcTool 认 env 前缀/路径但漏 `cd && oc-cite`,detectOcCli 认分隔符但漏 env/路径 ——
// 合并两者的覆盖到一处)。
const OC_CLI_RE = new RegExp(
  `(?:^\\s*|[\\n;&|(]\\s*)(?:\\w+=\\S*\\s+)*(?:\\S*/)?(${Object.keys(OC_TOOLS).join("|")})(?=\\s|$)`,
);

/** 从一条 Bash 命令里识别命令位置调用的 oc-* CLI 名(无则 null)。 */
export function detectOcCli(command: string | undefined | null): string | null {
  if (!command) return null;
  const m = OC_CLI_RE.exec(command);
  return m ? (m[1] ?? null) : null;
}

// ── 记忆写入重标(单一权威)──
//
// memdir 范式下,CCB/codex 引擎用原生 Write/Edit 直接写记忆文件(容器内 CLAUDE_CODE_DISABLE_AUTO_MEMORY),
// 不再走已退役的 oc-memory memory 子命令。凡写入命中「记忆目录 / MEMORY.md 索引 / 共享 user.md 画像」
// → header 重标「记忆更新」(Brain 图标 + 语义标签),正文沿用 Write/Edit 的 diff 展示(body 分派仍按
// 原 toolName)。此常量是该重标的**唯一 meta 权威**(定位同 OC_TOOLS 之于 oc-* CLI):不散落各处。
export const MEMORY_UPDATE_META: ToolMeta = { icon: Brain, label: "记忆更新", tone: "accent" };

/** 路径是否命中 agent 记忆(memdir 记忆文件 / MEMORY.md 索引 / 共享 user.md 画像)。记忆写入重标的唯一判定。 */
export function isMemoryFilePath(filePath: string | undefined | null): boolean {
  if (!filePath) return false;
  const p = String(filePath);
  return (
    /(^|\/)\.openclaude\/agents\/[^/]+\/memory\//.test(p) || // memdir 记忆文件
    /(^|\/)\.openclaude\/agents\/[^/]+\/MEMORY\.md$/.test(p) || // MEMORY.md 索引
    /(^|\/)\.openclaude\/user\.md$/i.test(p) // 共享用户画像
  );
}

// ── MCP server 前缀 → 友好 meta（图标 + 基础标签 + tone）──
// 工具名形如 `mcp__<server>__<op>`，先按 server 分类，再按 op 细化。
const MCP_SERVER_META: Record<string, ToolMeta> = {
  browser: { icon: AppWindow, label: "浏览器", tone: "info" },
  "minimax-media": { icon: Sparkles, label: "媒体生成", tone: "accent" },
  "minimax-vision": { icon: Eye, label: "视觉理解", tone: "warning" },
  "openclaude-vision": { icon: Eye, label: "视觉理解", tone: "warning" },
  "openclaude-memory": { icon: Brain, label: "记忆", tone: "accent" },
  "scansci-pdf": { icon: FileText, label: "论文检索", tone: "info" },
  "web-context": { icon: Globe, label: "网页/文档提取", tone: "info" },
  "quant-system": { icon: BarChart3, label: "量化", tone: "info" },
  // codex 引擎内建 MCP 桥(list_mcp_resources 等运维类 op)——归「系统」域,避免裸英文兜底。
  codex: { icon: Server, label: "系统", tone: "neutral" },
};

// ── per-op 覆盖（server 作用域），给更贴切的图标 + 标签 ──
const MCP_OP_META: Record<string, ToolMeta> = {
  // browser
  "browser:browser_navigate": { icon: Globe, label: "打开网页" },
  "browser:browser_navigate_back": { icon: Globe, label: "后退" },
  "browser:browser_take_screenshot": { icon: Camera, label: "截图" },
  "browser:browser_snapshot": { icon: AppWindow, label: "页面快照" },
  "browser:browser_click": { icon: MousePointer2, label: "点击" },
  "browser:browser_type": { icon: Keyboard, label: "输入文本" },
  "browser:browser_fill_form": { icon: FormInput, label: "填写表单" },
  "browser:browser_press_key": { icon: Keyboard, label: "按键" },
  "browser:browser_select_option": { icon: FormInput, label: "选择选项" },
  "browser:browser_evaluate": { icon: AtelierTerminalIcon, label: "执行脚本" },
  "browser:browser_run_code": { icon: AtelierTerminalIcon, label: "执行代码" },
  "browser:browser_wait_for": { icon: Clock, label: "等待" },
  "browser:browser_close": { icon: AppWindow, label: "关闭浏览器" },
  "browser:browser_tabs": { icon: AppWindow, label: "标签页" },
  "browser:browser_console_messages": { icon: AtelierTerminalIcon, label: "控制台" },
  "browser:browser_network_requests": { icon: Globe, label: "网络请求" },
  "browser:browser_pdf_save": { icon: FileText, label: "保存 PDF" },
  "browser:browser_resize": { icon: AppWindow, label: "调整窗口" },
  "browser:browser_hover": { icon: MousePointer2, label: "悬停" },
  "browser:browser_drag": { icon: MousePointer2, label: "拖拽" },
  "browser:browser_file_upload": { icon: FilePlus, label: "上传文件" },
  "browser:browser_handle_dialog": { icon: AppWindow, label: "处理弹窗" },
  // minimax-media
  "minimax-media:text_to_image": { icon: ImageIcon, label: "生成图片" },
  "minimax-media:generate_video": { icon: Video, label: "生成视频" },
  "minimax-media:query_video_generation": { icon: Video, label: "查询视频" },
  "minimax-media:music_generation": { icon: Music, label: "生成音乐" },
  "minimax-media:text_to_audio": { icon: Mic, label: "语音合成" },
  "minimax-media:voice_clone": { icon: Mic, label: "克隆音色" },
  "minimax-media:voice_design": { icon: Mic, label: "设计音色" },
  "minimax-media:list_voices": { icon: Mic, label: "音色列表" },
  "minimax-media:play_audio": { icon: Music, label: "播放音频" },
  // vision
  "minimax-vision:understand_image": { icon: Eye, label: "图片理解" },
  "minimax-vision:web_search": { icon: Globe, label: "联网搜索" },
  "openclaude-vision:understand_image": { icon: Eye, label: "图片理解" },
  // memory
  "openclaude-memory:memory": { icon: Brain, label: "核心记忆" },
  "openclaude-memory:archival_add": { icon: Archive, label: "归档写入" },
  "openclaude-memory:archival_search": { icon: Archive, label: "归档检索" },
  "openclaude-memory:archival_delete": { icon: Archive, label: "归档删除" },
  "openclaude-memory:session_search": { icon: Search, label: "历史检索" },
  "openclaude-memory:create_reminder": { icon: Clock, label: "创建提醒" },
  "openclaude-memory:list_reminders": { icon: Clock, label: "定时任务列表" },
  "openclaude-memory:update_reminder": { icon: Clock, label: "修改定时任务" },
  "openclaude-memory:delete_reminder": { icon: Clock, label: "删除定时任务" },
  "openclaude-memory:delegate_task": { icon: AtelierAgentIcon, label: "委托子任务" },
  "openclaude-memory:delegate_tasks": { icon: Users, label: "并行委派" },
  "openclaude-memory:delegate_wait": { icon: Clock, label: "等待委派" },
  "openclaude-memory:send_to_agent": { icon: Send, label: "发送给子 Agent" },
  "openclaude-memory:skill_list": { icon: Sparkles, label: "技能列表" },
  "openclaude-memory:skill_search": { icon: Sparkles, label: "技能检索" },
  "openclaude-memory:skill_view": { icon: Sparkles, label: "查看技能" },
  "openclaude-memory:skill_save": { icon: Sparkles, label: "保存技能" },
  "openclaude-memory:skill_delete": { icon: Sparkles, label: "删除技能" },
  "openclaude-memory:skill_propose": { icon: Sparkles, label: "提议技能" },
  "openclaude-memory:request_review": { icon: AtelierShieldIcon, label: "申请质量审查" },
  "openclaude-memory:consult_advisor": { icon: AtelierShieldIcon, label: "咨询顾问" },
  "openclaude-memory:ask_user": { icon: ListChecks, label: "向用户提问" },
  "openclaude-memory:present_options": { icon: ListChecks, label: "投递选项卡" },
  "openclaude-memory:ask_gpt55_codex": { icon: AtelierAgentIcon, label: "Codex 审查" },
  "openclaude-memory:task_create": { icon: FilePlus, label: "创建任务单" },
  "openclaude-memory:task_update": { icon: Pencil, label: "更新任务单" },
  "openclaude-memory:task_comment": { icon: NotebookPen, label: "任务单评论" },
  "openclaude-memory:task_list": { icon: ListChecks, label: "任务单列表" },
  "openclaude-memory:task_get": { icon: FileText, label: "查看任务单" },
  "openclaude-memory:task_approve": { icon: ListChecks, label: "批准任务单" },
  "openclaude-memory:present_task_approval": { icon: AtelierShieldIcon, label: "任务审批卡" },
  "openclaude-memory:project_search": { icon: Search, label: "搜索项目文件" },
  "openclaude-memory:oc_bash": { icon: AtelierTerminalIcon, label: "执行命令" },
  "openclaude-memory:oc_grep": { icon: Search, label: "搜索内容" },
  "openclaude-memory:oc_glob": { icon: FolderOpen, label: "查找文件" },
  "openclaude-memory:swarm": { icon: Users, label: "蜂群调度" },
  "openclaude-memory:post_message": { icon: Send, label: "讨论板发言" },
  "openclaude-memory:read_board": { icon: NotebookPen, label: "查看讨论板" },
  "openclaude-memory:swarm_wait": { icon: Clock, label: "等待蜂群消息" },
  // codex 内建 MCP 资源清单(op 无摘要,空态即全部信息)。
  "codex:list_mcp_resources": { icon: Boxes, label: "MCP 资源列表" },
  "codex:list_mcp_resource_templates": { icon: Layers, label: "MCP 资源模板" },
  // web-context
  "web-context:web_context_extract_url": { icon: Globe, label: "网页提取" },
  "web-context:web_context_parse_file": { icon: FileText, label: "文档解析" },
  // scansci-pdf
  "scansci-pdf:scansci_pdf_download": { icon: FileText, label: "下载论文 PDF" },
  "scansci-pdf:scansci_pdf_batch_download": { icon: FilePlus, label: "批量下载论文" },
  "scansci-pdf:scansci_pdf_search": { icon: Search, label: "搜索论文" },
  "scansci-pdf:scansci_pdf_citation": { icon: FileText, label: "生成引用" },
  "scansci-pdf:scansci_pdf_health_check": { icon: ListChecks, label: "论文源健康检查" },
  "scansci-pdf:scansci_pdf_network_diagnose": { icon: Globe, label: "论文网络诊断" },
  "scansci-pdf:scansci_pdf_source_scores": { icon: BarChart3, label: "论文源评分" },
  "scansci-pdf:scansci_pdf_vpnsci_status": { icon: AppWindow, label: "机构登录状态" },
  "scansci-pdf:scansci_pdf_vpnsci_login": { icon: AppWindow, label: "机构登录" },
  "scansci-pdf:scansci_pdf_vpnsci_test": { icon: AppWindow, label: "测试机构访问" },
  "scansci-pdf:scansci_pdf_parse_list": { icon: FileText, label: "解析论文列表" },
  "scansci-pdf:scansci_pdf_resolve_and_download": { icon: FilePlus, label: "解析并下载" },
};

/** 解析 `mcp__<server>__<op>` → { server, op }；非 MCP 名返回 null。 */
export function parseMcpName(name: string): { server: string; op: string } | null {
  if (typeof name !== "string" || !name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const idx = rest.indexOf("__");
  if (idx < 0) return { server: rest, op: "" };
  return { server: rest.slice(0, idx), op: rest.slice(idx + 2) };
}

/** snake_case op → 友好标签（`browser_navigate` → `browser navigate`）。 */
export function humanizeOp(op: string): string {
  return (op || "").replace(/_/g, " ").trim();
}

/** Bash 及 Cursor/Grok 归一前的 shell 工具名。 */
const SHELL_TOOL_NAMES = new Set(["Bash", "Shell", "run_terminal_command", "run_terminal_cmd"]);

function isOcBashToolName(name: string): boolean {
  return name === "oc_bash" || name === "mcp__openclaude-memory__oc_bash" || name === "mcp_openclaude-memory_oc_bash";
}

function isShellToolName(name: string): boolean {
  return SHELL_TOOL_NAMES.has(name) || isOcBashToolName(name);
}

function commandOp(command: string, cli: string): string {
  // 与 detectOcCli 同一前缀：env 赋值、绝对/相对路径、`cd &&` / 管道 / 换行。
  // 旧锚点只认行首或 `;|&`，会把 `HOME=/x oc-memory delegate` 的 op 解析失败并落回「记忆」。
  const cliRe = cli.replace(/-/g, "\\-");
  const match = new RegExp(
    `(?:^\\s*|[\\n;&|(]\\s*)(?:\\w+=\\S*\\s+)*(?:\\S*/)?${cliRe}\\s+([\\w-]+)`,
    "i",
  ).exec(command);
  return (match?.[1] ?? "").toLowerCase();
}

function commandFlag(command: string, flag: string): string {
  const match = new RegExp(`(?:^|\\s)--${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`).exec(command);
  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  // `--goal --agent-id` 这类缺值：捕获到的是下一个 flag，视为没取到。
  if (value.startsWith("--")) return "";
  return value;
}

/** 卡片副标题：绝不用 CLI flag（`--help` / `-h`）或空 token 充数。 */
function humanSummaryToken(value: string | undefined | null): string {
  const text = (value ?? "").replace(/^["']|["']$/g, "").trim();
  if (!text || text.startsWith("-")) return "";
  return text.slice(0, 60);
}

function browserCommandArgs(command: string, op: string): string[] {
  if (!op) return [];
  const match = new RegExp(`oc-browser\\s+${op.replace("-", "\\-")}\\b([^\\n;&|]*)`, "i").exec(command);
  if (!match) return [];
  return [...(match[1] ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(
    (token) => token[1] ?? token[2] ?? token[3] ?? "",
  );
}

function displayDomain(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return value.slice(0, 60);
  }
}

function ocCommandMeta(cli: OcCli, command: string): ToolMeta {
  const base = OC_TOOLS[cli];
  const op = commandOp(command, cli);
  if (cli === "oc-browser") {
    const map: Record<string, ToolMeta> = {
      open: { icon: Globe, label: "打开网页", tone: "info" },
      goto: { icon: Globe, label: "打开网页", tone: "info" },
      snapshot: { icon: AppWindow, label: "读取页面", tone: "info" },
      find: { icon: Search, label: "查找页面", tone: "info" },
      click: { icon: MousePointer2, label: "点击页面", tone: "info" },
      dblclick: { icon: MousePointer2, label: "双击页面", tone: "info" },
      fill: { icon: Keyboard, label: "输入文本", tone: "info" },
      type: { icon: Keyboard, label: "输入文本", tone: "info" },
      press: { icon: Keyboard, label: "按键", tone: "info" },
      screenshot: { icon: Camera, label: "网页截图", tone: "info" },
      "go-back": { icon: Globe, label: "返回上一页", tone: "info" },
      reload: { icon: Globe, label: "刷新网页", tone: "info" },
      close: { icon: XCircle, label: "关闭浏览器", tone: "info" },
    };
    return map[op] ?? base;
  }
  if (cli === "oc-market") {
    const labels: Record<string, string> = {
      search: "搜索 AI 市场",
      installed: "已安装能力",
      detail: "查看市场详情",
      install: "安装市场能力",
      uninstall: "卸载市场能力",
      "publish-skill": "发布技能",
      "publish-agent": "发布智能体",
    };
    return labels[op] ? { ...base, label: labels[op] } : base;
  }
  if (cli === "oc-task") {
    const labels: Record<string, string> = {
      project: "任务项目",
      ticket: "任务单据",
      relation: "任务关系",
      run: "任务执行",
    };
    return labels[op] ? { ...base, label: labels[op] } : base;
  }
  if (cli === "oc-plugin") {
    const labels: Record<string, string> = {
      list: "可用插件",
      catalog: "搜索插件",
      call: "调用插件",
    };
    return labels[op] ? { ...base, label: labels[op] } : base;
  }
  if (cli === "oc-connect") {
    const labels: Record<string, string> = {
      list: "已连接插件",
      catalog: "可连接的插件",
      call: "调用插件",
    };
    return labels[op] ? { ...base, label: labels[op] } : base;
  }
  if (cli === "ths") {
    const labels: Record<string, string> = {
      quote: "查行情",
      kline: "看 K 线",
      intraday: "看分时",
      indicators: "看技术指标",
      events: "看公司大事",
      doctor: "检查通道",
      commands: "看能力清单",
      search: "找股票",
      screen: "选股",
      rank: "看排行",
      lhb: "看龙虎榜",
      sector: "看板块",
      news: "看资讯",
      f10: "看公司资料",
      watchlist: "自选股",
      login: "登录同花顺",
    };
    return labels[op] ? { ...base, label: `同花顺 · ${labels[op]}` } : base;
  }
  if (cli === "oc-web") return { ...base, label: "提取网页内容" };
  if (cli === "oc-minimax" || cli === "mmx") {
    const map: Record<string, ToolMeta> = {
      image: { icon: ImageIcon, label: "生成图片", tone: "accent" },
      video: { icon: Video, label: "生成视频", tone: "accent" },
      music: { icon: Music, label: "生成音乐", tone: "accent" },
      speech: { icon: Mic, label: "语音合成", tone: "accent" },
      lyrics: { icon: FileText, label: "生成歌词", tone: "accent" },
      lyric: { icon: FileText, label: "生成歌词", tone: "accent" },
    };
    return map[op] ?? base;
  }
  if (cli === "oc-memory") {
    const labels: Record<string, ToolMeta> = {
      delegate: { icon: AtelierAgentIcon, label: "委派子任务", tone: "accent" },
      "request-review": { icon: AtelierShieldIcon, label: "质量审查", tone: "accent" },
      "delegate-wait": { icon: Clock, label: "等待委派", tone: "accent" },
      "core-search": { icon: Brain, label: "记忆检索", tone: "accent" },
      "session-search": { icon: Search, label: "历史检索", tone: "accent" },
      "archival-search": { icon: Archive, label: "归档检索", tone: "accent" },
      "archival-add": { icon: Archive, label: "归档写入", tone: "accent" },
      "archival-delete": { icon: Archive, label: "归档删除", tone: "accent" },
    };
    return labels[op] ?? base;
  }
  return base;
}

function ocCommandSummary(cli: OcCli, command: string): string {
  const op = commandOp(command, cli);
  if (cli === "oc-browser") {
    const args = browserCommandArgs(command, op).filter((token) => token && !token.startsWith("-"));
    if (op === "open" || op === "goto" || op === "tab-new") {
      return args[0] ? displayDomain(args[0]) : "";
    }
    if (op === "fill") return humanSummaryToken(args[1] ?? args[0]);
    if (op === "type" || op === "press" || op === "find") return humanSummaryToken(args[0]);
    if (op === "click" || op === "dblclick") return args[0] ? `元素 ${args[0]}` : "";
    return humanSummaryToken(commandFlag(command, "filename"));
  }
  if (cli === "oc-web") {
    const url = commandFlag(command, "url") || command.match(/https?:\/\/[^\s'";|]+/)?.[0] || "";
    return url && !url.startsWith("-") ? displayDomain(url) : "";
  }
  const invocation = new RegExp(`${cli.replace("-", "\\-")}\\s+${op}\\s+([^\\s;&|]+)(?:\\s+([^\\s;&|]+))?`, "i").exec(command);
  if (cli === "oc-plugin" || cli === "oc-connect") {
    if (op === "call") {
      const head = humanSummaryToken(invocation?.[1]);
      const next = humanSummaryToken(invocation?.[2]).replaceAll("_", " ");
      return [head, next].filter(Boolean).join(" · ");
    }
    if (op === "catalog") return humanSummaryToken(invocation?.[1]);
    return "";
  }
  if (cli === "oc-market" || cli === "ths") {
    return humanSummaryToken(invocation?.[1]);
  }
  if (cli === "oc-memory") {
    if (op === "delegate" || op === "request-review" || op === "delegate-wait") {
      // 取不到 goal/draft 就留空，绝不回退到 op 或 `--help` 这类 flag 名。
      return humanSummaryToken(commandFlag(command, "goal") || commandFlag(command, "draft") || invocation?.[1]);
    }
    // session-search / archival-search 的查询词(位置参数或 --query)。
    return humanSummaryToken(commandFlag(command, "query") || firstQuotedArg(command) || invocation?.[1]);
  }
  // 研究链路 CLI(T-28):折叠态靠查询词/文件名区分多张同类卡。
  if (cli === "oc-lit" || cli === "oc-litrag" || cli === "oc-cite" || cli === "oc-ingest") {
    return humanSummaryToken(
      commandFlag(command, "query") || commandFlag(command, "q") || firstQuotedArg(command) || invocation?.[1],
    );
  }
  if (cli === "oc-report" || cli === "oc-slides" || cli === "oc-poster" || cli === "oc-docx" || cli === "oc-pdf" || cli === "oc-xlsx") {
    const out = commandFlag(command, "output") || commandShortFlag(command, "o");
    return out ? shortPath(stripQuotes(out)) : "";
  }
  if (cli === "oc-minimax" || cli === "mmx") {
    const explicitPrompt =
      commandFlag(command, "prompt") ||
      commandShortFlag(command, "p") ||
      commandFlag(command, "text") ||
      commandFlag(command, "lyrics");
    const rawOut = commandFlag(command, "output") || commandFlag(command, "out") || commandShortFlag(command, "o");
    const outPath = rawOut ? stripQuotes(rawOut) : "";
    const quoted = explicitPrompt ? "" : firstQuotedArg(command);
    const prompt = humanSummaryToken(
      (explicitPrompt || (quoted && quoted !== outPath ? quoted : "")).replace(/\s+/g, " ").trim(),
    );
    const outBase = outPath ? (outPath.split("/").pop() ?? "") : "";
    if (outBase && prompt) return clipOneLine(`${outBase} · ${prompt}`, 60);
    if (prompt) return clipOneLine(prompt, 60);
    return outPath ? shortPath(outPath) : "";
  }
  return "";
}

/** 短横单字母 flag(`-o path` / `-o=path`)的值;缺值或下一个 token 又是 flag → ""。 */
function commandShortFlag(command: string, flag: string): string {
  const match = new RegExp(`(?:^|\\s)-${flag}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`).exec(command);
  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  return value.startsWith("-") ? "" : value;
}

/** 命令里首个带引号的参数(≥2 字符):oc-lit search "词" 这类位置型查询词。 */
function firstQuotedArg(command: string): string {
  const m = /["']([^"']{2,})["']/.exec(command);
  return m ? m[1] : "";
}

function stripQuotes(value: string): string {
  return value.replace(/^["']|["']$/g, "");
}

/** TaskOutput 在等已有后台命令（task_ids / task_id）时标「等待输出」，spawn 结果才叫「子任务结果」。 */
export function isAwaitingBackgroundOutput(input?: Record<string, unknown> | null): boolean {
  if (!input) return false;
  if (typeof input.task_id === "string" && input.task_id.trim()) return true;
  if (typeof input.task_id === "number" && Number.isFinite(input.task_id)) return true;
  const ids = input.task_ids;
  return Array.isArray(ids) && ids.some((id) => id != null && String(id).trim() !== "");
}

/**
 * 为工具名解析图标 + 标签（处理 MCP 名）。
 * 优先级：builtin > MCP per-op > MCP server 兜底 > 通用扳手。
 */
export function resolveToolMeta(
  name: string,
  input?: Record<string, unknown> | null,
): ToolMeta {
  if ((name === "TaskOutput" || name === "get_command_or_subagent_output" || name === "get_task_output") &&
    isAwaitingBackgroundOutput(input)) {
    return { icon: Clock, label: "等待输出", tone: "accent" };
  }
  // oc_bash 后台续管（仅传 job_id、无 command）：给清晰中文动作标签。
  if (isOcBashToolName(name) && input) {
    const jobAction = describeOcBashJobAction(input);
    if (jobAction) {
      return {
        icon: jobAction.tone === "warning" ? AtelierTerminalIcon : Clock,
        label: jobAction.label,
        tone: jobAction.tone,
      };
    }
  }
  // Bash / oc_bash 命令若调用 oc-* CLI,给专属语义卡而非通用"终端"卡。
  if (isShellToolName(name) && input) {
    // 展示层剥壳兜底(历史消息带 /bin/bash -lc 包装),否则 oc-*/写文件检测在包装内失配。
    const command = stripShellWrapperForDisplay(asStr(input.command));
    const fileWrite = detectShellFileWrites(command);
    if (fileWrite) {
      // 写入记忆文件(heredoc 写 MEMORY.md/记忆目录等)→ 记忆更新;否则普通写入文件。
      return fileWrite.paths.some(isMemoryFilePath) ? MEMORY_UPDATE_META : TOOL_META.Write;
    }
    const cli = detectOcCli(command);
    if (cli) {
      const ocMeta = OC_TOOLS[cli as OcCli];
      if (ocMeta) return ocCommandMeta(cli as OcCli, command);
    }
  }
  // 原生 Write/Edit 写入记忆文件 → 重标「记忆更新」(body 仍按 Write/Edit 走 diff 展示)。
  if ((name === "Write" || name === "Edit") && isMemoryFilePath(asStr(input?.file_path))) {
    return MEMORY_UPDATE_META;
  }
  if (TOOL_META[name]) return TOOL_META[name];
  const codexType = parseCodexTypeName(name);
  if (codexType && CODEX_TYPE_META[codexType]) return CODEX_TYPE_META[codexType];
  const mcp = parseMcpName(name);
  if (mcp) {
    const srvMeta = MCP_SERVER_META[mcp.server];
    const opMeta = MCP_OP_META[`${mcp.server}:${mcp.op}`];
    // op 级 meta 没单独配 tone 时继承 server tone(再退 accent)。
    if (opMeta) return { ...opMeta, tone: opMeta.tone ?? srvMeta?.tone ?? "accent" };
    const opLabel = humanizeOp(mcp.op) || mcp.server;
    if (srvMeta) return { icon: srvMeta.icon, label: `${srvMeta.label}: ${opLabel}`, tone: srvMeta.tone };
    return { icon: Wrench, label: opLabel, tone: "neutral" };
  }
  const mapped = mappedLiveActivityLabel(name);
  if (mapped) return { icon: Wrench, label: mapped, tone: "neutral" };
  return { icon: Wrench, label: name, tone: "neutral" };
}

/** delegate_tasks(并行 fan-out)摘要:`N 个并行子任务`,尽量带首个 goal 截断(防御非数组)。 */
function delegateTasksSummary(input: Record<string, unknown>): string {
  const tasks = asArr(input.tasks);
  const head = `${tasks.length} 个并行子任务`;
  const firstGoal =
    tasks[0] && typeof tasks[0] === "object"
      ? asStr((tasks[0] as Record<string, unknown>).goal)
      : "";
  return firstGoal ? `${head}: ${firstGoal.slice(0, 40)}` : head;
}

/** 折叠表头单行截断：超出 max 字加省略号。 */
function clipOneLine(text: string, max = 40): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 工具卡 header 行的紧凑摘要（文件路径 / 命令 / 查询等）。 */
export function toolSummary(name: string, input: Record<string, unknown> | null): string {
  if (!input) return "";
  switch (name) {
    case "Bash":
    case "Shell":
    case "run_terminal_command":
    case "run_terminal_cmd": {
      const cmd = stripShellWrapperForDisplay(asStr(input.command));
      const fileWrite = detectShellFileWrites(cmd);
      if (fileWrite) {
        const first = shortPath(fileWrite.paths[0]);
        return fileWrite.paths.length > 1 ? `${first} +${fileWrite.paths.length - 1}` : first;
      }
      // oc-* CLI 只展示解析后的动作/对象，不回显原始 shell 命令及 params。
      const cli = detectOcCli(cmd);
      if (cli) return ocCommandSummary(cli as OcCli, cmd);
      const desc = asStr(input.description);
      if (desc && !looksLikeRawShellNoise(desc)) return clipOneLine(desc);
      if (looksLikeRawShellNoise(cmd)) {
        const intent = extractShellStepIntent(cmd);
        if (intent) return clipOneLine(intent);
        const cleaned = extractCleanShellCommandLine(cmd, 40);
        if (cleaned) return clipOneLine(cleaned);
      }
      return clipOneLine(cmd.split("\n")[0]);
    }
    // 摘要只放对象(路径 / 模式 / 查询词),动词已由表头标签承担(T-26:「读取文件 · 读取 …」重复)。
    case "Edit":
      return shortPath(input.file_path);
    case "Read":
      return shortPath(input.file_path);
    case "Write":
      return shortPath(input.file_path);
    case "Grep": {
      const q = asStr(input.pattern);
      return q ? `"${clipOneLine(q, 60)}"` : "";
    }
    case "Glob":
      return clipOneLine(asStr(input.pattern), 60);
    // 硬切 slice 会把 …/pulls/1284 显示成 …/pulls/128(T-06),必须带省略号。
    case "WebFetch":
      return clipOneLine(asStr(input.url), 60);
    case "WebSearch":
    case "McpSearch":
    case "search_tool": {
      const q = asStr(input.query);
      return q ? `"${clipOneLine(q, 60)}"` : "";
    }
    case "SearchExtraTools":
      return searchExtraToolsQuery(input).slice(0, 60);
    case "ExecuteExtraTool":
      return asStr(input.tool_name).slice(0, 60);
    case "TodoWrite": {
      const todos = asArr(input.todos);
      const done = todos.filter(
        (t) => t && typeof t === "object" && (t as Record<string, unknown>).status === "completed",
      ).length;
      return todos.length ? `${done}/${todos.length}` : "";
    }
    case "NotebookEdit":
      return shortPath(input.notebook_path);
    case "Task":
    case "Agent":
      return safeSubtaskDescription(input);
    case "Skill":
      return asStr(input.skill) || asStr(input.name);
    case "delegate_task": {
      // 委派目标经系统 agent 映射转显示名(hidden-reviewer 等管理 API 隐藏的 agent 无 displayName)。
      const target = input.agentId ? `→ ${agentDisplayName(asStr(input.agentId))} ` : "";
      const title = safeSubtaskDescription({
        description: asStr(input.goal) || asStr(input.message),
      });
      return `${target}${title}`.trim();
    }
    case "AskUserQuestion": {
      const qs = asArr(input.questions);
      const first = qs[0] && typeof qs[0] === "object"
        ? asStr((qs[0] as Record<string, unknown>).question)
        : "";
      return first ? `${qs.length} 个问题: ${first.slice(0, 40)}` : `${qs.length} 个问题`;
    }
    case "delegate_tasks":
      return delegateTasksSummary(input);
    case "delegate_wait":
      return asStr(input.jobId);
    case "SwarmBoard":
      return asStr(input.title) || "蜂群协作";
    case "SwarmManage":
    case "swarm": {
      const action = asStr(input.action);
      const memberName = asStr(input.name);
      const title = asStr(input.title);
      if (action === "title" && title) return `命名「${title}」`;
      if (action === "add" && memberName) return `招募 @${memberName}`;
      if (action === "kill" && memberName) return `回收 @${memberName}`;
      if (action === "model" && memberName) return `切换 @${memberName} 模型`;
      if (action === "status") return "查看蜂群成员状态";
      if (action === "models") return "查询可用模型";
      if (action === "channel") return `频道 ${asStr(input.channel) || asStr(input.op)}`;
      return title || memberName || action;
    }
    case "SwarmPost":
    case "post_message": {
      const ch = asStr(input.channel);
      const text = asStr(input.text).replace(/\s+/g, " ").trim().slice(0, 60);
      return ch && ch !== "main" ? `#${ch} ${text}` : text;
    }
    case "SwarmReadBoard":
    case "read_board": {
      const ch = asStr(input.channel);
      return ch ? `频道 #${ch}` : "同步最新讨论";
    }
    case "SwarmWait":
    case "swarm_wait":
      return "等待成员汇报";
  }
  const codexType = parseCodexTypeName(name);
  if (codexType) return codexSummary(codexType, input).slice(0, 80);
  const mcp = parseMcpName(name);
  if (!mcp) return "";
  return mcpSummary(mcp.server, mcp.op, input).slice(0, 80);
}

const FILE_STEP_VERB: Record<string, string> = { 读取文件: "读取", 写入文件: "写入", 编辑文件: "修改", 笔记本: "编辑" };
/** 摘要是正则、命令或代码的标签:标题只留动词。 */
const NO_OBJECT_LABELS = new Set(["搜索内容", "搜索文件", "执行命令", "执行脚本", "执行代码", "等待输出"]);

/**
 * UI-3 过程时间轴里一步的人话标题「动词 + 对象」。命令、目录、技能 / 任务 ID、内部操作名都不进标题,
 * 只在这一步的「技术详情」(原工具卡)里。对象不是人话就只留动词,绝不回落到原始命令。
 */
export function humanStepTitle(name: string, input: Record<string, unknown> | null): string {
  const label = resolveToolMeta(name, input).label;
  if (label === "终端") return "运行命令";
  if (label === "等待委派") return "等待子任务完成";
  if (!/[\u0080-\uffff]/.test(label)) return "调用工具";
  let object = NO_OBJECT_LABELS.has(label) ? "" : toolSummary(name, input).trim();
  const verb = FILE_STEP_VERB[label];
  if (verb) return object ? `${verb} ${object.replace(/^.*\//, "")}` : label;
  if (/^https?:\/\//.test(object)) object = displayDomain(object);
  // 纯 ASCII、无空格、也不像文件名或域名的(技能 ID、任务 ID、蛇形操作名、`--help`)不是人话。
  if (!/[\u0080-\uffff]|\s|\.[a-z]{2,5}$/i.test(object)) object = "";
  return object ? `${label} ${object}` : label;
}

/** MCP per-server 摘要（端口自 `_mcpSummary`，去 codex）。 */
function mcpSummary(server: string, op: string, input: Record<string, unknown>): string {
  if (!input) return "";
  if (server === "browser") {
    if (op === "browser_navigate" || op === "browser_navigate_back") return asStr(input.url);
    if (op === "browser_click" || op === "browser_hover") return asStr(input.element) || asStr(input.ref);
    if (op === "browser_type" || op === "browser_press_key") return asStr(input.text) || asStr(input.key);
    if (op === "browser_take_screenshot") return asStr(input.filename);
    if (op === "browser_evaluate" || op === "browser_run_code")
      return (asStr(input.code) || asStr(input.function)).replace(/\s+/g, " ").slice(0, 60);
    if (op === "browser_wait_for") return asStr(input.text) || `${(input.time as number) || 0}s`;
    // 未登记 op:标签已由 resolveToolMeta 人话化,摘要不再重复一遍原始 op(T-28)。
    return "";
  }
  if (server === "minimax-media") {
    if (op === "text_to_image" || op === "generate_video" || op === "music_generation" || op === "text_to_audio") {
      return (asStr(input.prompt) || asStr(input.text) || asStr(input.lyrics)).slice(0, 60);
    }
    if (op === "query_video_generation") return asStr(input.task_id);
    return "";
  }
  if (server === "minimax-vision" || server === "openclaude-vision") {
    if (op === "understand_image") return (asStr(input.prompt) || asStr(input.question)).slice(0, 60);
    if (op === "web_search") return asStr(input.query);
    return "";
  }
  if (server === "openclaude-memory") {
    if (op === "memory") {
      const rawAct = (asStr(input.action) || asStr(input.op) || "read").toLowerCase();
      const act =
        rawAct === "write" || rawAct === "set"
          ? "写入"
          : rawAct === "append" || rawAct === "add"
            ? "追加"
            : rawAct === "replace" || rawAct === "update"
              ? "更新"
              : rawAct === "delete" || rawAct === "remove"
                ? "删除"
                : rawAct === "list"
                  ? "查看"
                  : "读取";
      return `${act} ${asStr(input.target) || asStr(input.section)}`.trim();
    }
    if (op === "archival_add" || op === "archival_search" || op === "archival_delete") {
      return asStr(input.query) || asStr(input.id) || asStr(input.text).slice(0, 50);
    }
    if (op === "session_search") return asStr(input.query);
    if (op === "create_reminder") return asStr(input.message) || asStr(input.label) || asStr(input.schedule);
    if (op === "list_reminders") return "";
    if (op === "update_reminder" || op === "delete_reminder") {
      return (asStr(input.message) || asStr(input.label) || asStr(input.id)).slice(0, 50);
    }
    if (op === "delegate_tasks") return delegateTasksSummary(input);
    if (op === "delegate_wait") return asStr(input.jobId);
    if (op === "delegate_task" || op === "send_to_agent") {
      // 同 toolSummary 的 delegate_task:系统 agent(如 hidden-reviewer)显示映射名而非裸 id。
      const tgt = input.agentId ? `→ ${agentDisplayName(asStr(input.agentId))} ` : "";
      const title = safeSubtaskDescription({
        description: asStr(input.goal) || asStr(input.message),
      });
      return `${tgt}${title}`.trim();
    }
    if (op === "skill_view" || op === "skill_delete" || op === "skill_save") return asStr(input.name);
    if (op === "skill_search" || op === "project_search") return asStr(input.query);
    if (op === "ask_gpt55_codex") return (asStr(input.goal) || asStr(input.context)).slice(0, 60);
    if (op === "task_create") return asStr(input.title);
    if (op === "task_update" || op === "task_comment" || op === "task_get" || op === "task_approve" || op === "present_task_approval") {
      return (asStr(input.id) || asStr(input.identifier) || asStr(input.title)).slice(0, 50);
    }
    if (op === "task_list") return asStr(input.q) || asStr(input.status) || asStr(input.projectId);
    // 合并取舍(发布预演 t-1279):consult_advisor 取 canonical OCV5-220 的写法(question → concern,压成一行
    // 截 40 字),再补上审计侧的 prompt / goal 兜底;request_review / ask_user 保留审计分支。
    if (op === "consult_advisor") {
      const q = (asStr(input.question) || asStr(input.concern) || asStr(input.prompt) || asStr(input.goal))
        .replace(/\s+/g, " ")
        .trim();
      return q ? clipOneLine(q, 40) : "";
    }
    if (op === "request_review" || op === "ask_user") {
      return (asStr(input.question) || asStr(input.prompt) || asStr(input.goal)).slice(0, 60);
    }
    if (op === "oc_bash") {
      if (describeOcBashJobAction(input)) return "";
      const cmd = stripShellWrapperForDisplay(asStr(input.command));
      if (!cmd) return "";
      const fileWrite = detectShellFileWrites(cmd);
      if (fileWrite) {
        const first = shortPath(fileWrite.paths[0]);
        return fileWrite.paths.length > 1 ? `${first} +${fileWrite.paths.length - 1}` : first;
      }
      const cli = detectOcCli(cmd);
      if (cli) return ocCommandSummary(cli as OcCli, cmd);
      if (looksLikeRawShellNoise(cmd) || cmd.includes("\n")) {
        const intent = extractShellStepIntent(cmd);
        if (intent) return clipOneLine(intent, 60);
        const cleaned = extractCleanShellCommandLine(cmd, 60);
        if (cleaned) return cleaned;
      }
      return clipOneLine(cmd.replace(/\s+/g, " ").trim(), 60);
    }
    if (op === "oc_grep") return asStr(input.pattern) || asStr(input.path);
    if (op === "oc_glob") return asStr(input.pattern);
    // 未登记 op 不直显内部标识符(T-28):标签已由 resolveToolMeta 人话化,摘要留空。canonical 这里
    // `return op` 会把蛇形名漏到折叠态摘要,与 meta.test「不直显内部标识符」冲突,取审计侧。
    return "";
  }
  if (server === "web-context") {
    if (op === "web_context_extract_url") return asStr(input.url).slice(0, 80);
    if (op === "web_context_parse_file") return shortPath(input.file_path);
    return "";
  }
  if (server === "scansci-pdf") {
    if (op === "scansci_pdf_search") return asStr(input.query).slice(0, 60);
    if (op === "scansci_pdf_batch_download") {
      const ids = asArr(input.identifiers);
      return ids.length ? `${ids.length} 篇` : "";
    }
    if (op === "scansci_pdf_download" || op === "scansci_pdf_citation" || op === "scansci_pdf_resolve_and_download") {
      return (asStr(input.identifier) || asStr(input.file_path)).slice(0, 70);
    }
    if (op === "scansci_pdf_parse_list") return shortPath(input.file_path);
    if (op.includes("health") || op.includes("diagnose") || op.includes("source")) return "";
    if (op.includes("vpnsci")) return asStr(input.school) || asStr(input.query) || asStr(input.doi);
    return "";
  }
  return "";
}

function codexSummary(codexType: string, input: Record<string, unknown>): string {
  if (codexType === "imageView") return shortPath(input.path || input.url);
  if (codexType === "imageGeneration") {
    return (asStr(input.prompt) || asStr(input.revisedPrompt) || shortPath(input.savedPath)).slice(0, 60);
  }
  if (codexType === "contextCompaction") return "";
  if (codexType === "enteredReviewMode" || codexType === "exitedReviewMode") return asStr(input.note);
  if (codexType === "dynamicToolCall" || codexType === "mcpToolCall") {
    return asStr(input.tool) || asStr(input.toolName) || asStr(input.name);
  }
  // agentThreadId 是内部 id 无用户价值,摘要只给路径尾段。
  if (codexType === "subAgentActivity") return shortPath(input.agentPath);
  return "";
}
