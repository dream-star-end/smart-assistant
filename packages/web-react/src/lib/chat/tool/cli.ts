import {
  AppWindow,
  Archive,
  BarChart3,
  Brain,
  FileText,
  Globe,
  Image as ImageIcon,
  ListChecks,
  type LucideIcon,
  NotebookPen,
  Plug,
  Search,
  Sparkles,
  TrendingUp,
} from "lucide-react";
export type ToolTone = "accent" | "success" | "info" | "warning" | "neutral";
export type ToolMeta = { icon: LucideIcon; label: string; tone?: ToolTone };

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

/** 解析 `mcp__<server>__<op>` → { server, op }；非 MCP 名返回 null。 */
export function parseMcpName(name: string): { server: string; op: string } | null {
  if (typeof name !== "string" || !name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const idx = rest.indexOf("__");
  if (idx < 0) return { server: rest, op: "" };
  return { server: rest.slice(0, idx), op: rest.slice(idx + 2) };
}
