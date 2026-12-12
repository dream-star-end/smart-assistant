import type { JSX } from "react";
import { cn } from "../../lib/utils";
import {
  detectOcCli,
  parseCodexTypeName,
  stripShellWrapperForDisplay,
  type ToolInput,
} from "./processPresentation";

/**
 * 展开态响应过程步骤条专用极简细线矢量图标（Claude / Linear / Codex 质感）。
 * 仅由懒加载的 processStageList.tsx 引入，零首屏包增量；
 * 颜色由 ./phaseTimeline.css 中的 `.oc-step-solar-icon` / `.oc-step-solar-warning` 统一控制（组件内零硬编码色值）。
 */
export type ProcessSolarIconName =
  | "tool"
  | "thinking"
  | "swarm"
  | "command"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "plan"
  | "goal"
  | "subtask"
  | "question"
  | "permission"
  | "warning"
  | "media"
  | "memory"
  | "plugin"
  | "skill";

function renderStepGlyph(name: ProcessSolarIconName): JSX.Element {
  switch (name) {
    case "command":
      return (
        <>
          <path d="M4 17l6-5-6-5" />
          <path d="M12 19h8" />
        </>
      );
    case "read":
      return (
        <>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
          <path d="M14 2v4a2 2 0 0 0 2 2h4" />
          <path d="M8.5 13h7" />
          <path d="M8.5 17h4.5" />
        </>
      );
    case "edit":
      return (
        <>
          <path d="M12 20h9" />
          <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
        </>
      );
    case "search":
      return (
        <>
          <circle cx="11" cy="11" r="8" />
          <path d="m21 21-4.34-4.34" />
        </>
      );
    case "web":
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
          <path d="M2 12h20" />
        </>
      );
    case "thinking":
      return (
        <>
          <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
          <path d="M20 3v4" />
          <path d="M22 5h-4" />
        </>
      );
    case "swarm":
      return (
        <>
          <circle cx="12" cy="12" r="2.3" />
          <circle cx="12" cy="4.4" r="1.6" />
          <circle cx="18.6" cy="15.8" r="1.6" />
          <circle cx="5.4" cy="15.8" r="1.6" />
          <path d="M12 9.7V6" />
          <path d="M14 13.15l3.2 1.85" />
          <path d="M10 13.15l-3.2 1.85" />
        </>
      );
    case "plan":
      return (
        <>
          <path d="m3 7 2 2 4-4" />
          <path d="m3 17 2 2 4-4" />
          <path d="M13 6h8" />
          <path d="M13 12h8" />
          <path d="M13 18h8" />
        </>
      );
    case "goal":
      return (
        <>
          <circle cx="12" cy="12" r="9.5" />
          <circle cx="12" cy="12" r="5.5" />
          <circle cx="12" cy="12" r="1.2" />
        </>
      );
    case "subtask":
      return (
        <>
          <path d="M6 3v12" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </>
      );
    case "question":
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
          <path d="M12 17h.01" />
        </>
      );
    case "permission":
      return (
        <>
          <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
          <path d="m9 12 2 2 4-4" />
        </>
      );
    case "warning":
      return (
        <>
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </>
      );
    case "media":
      return (
        <>
          <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
          <circle cx="9" cy="9" r="2" />
          <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
        </>
      );
    case "memory":
      return (
        <>
          <ellipse cx="12" cy="5" rx="9" ry="3" />
          <path d="M3 5v14a9 3 0 0 0 18 0V5" />
          <path d="M3 12a9 3 0 0 0 18 0" />
        </>
      );
    case "plugin":
      return (
        <>
          <rect width="7" height="7" x="14" y="3" rx="1" />
          <path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3" />
        </>
      );
    case "skill":
      return (
        <>
          <path d="m21.64 3.64-1.28-1.28a1.21 1.21 0 0 0-1.72 0L2.36 18.64a1.21 1.21 0 0 0 0 1.72l1.28 1.28a1.2 1.2 0 0 0 1.72 0L21.64 5.36a1.2 1.2 0 0 0 0-1.72" />
          <path d="m14 7 3 3" />
          <path d="M5 6v4" />
          <path d="M7 8H3" />
          <path d="M19 14v4" />
          <path d="M21 16h-4" />
        </>
      );
    case "tool":
      return (
        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
      );
  }
}

export function ProcessSolarIcon({
  name,
  size = 15,
  className,
}: {
  name: ProcessSolarIconName;
  size?: number;
  className?: string;
}): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.55}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-solar-step={name}
      className={cn("oc-step-solar-icon shrink-0", `oc-step-solar-${name}`, className)}
    >
      {renderStepGlyph(name)}
    </svg>
  );
}

const SWARM_TOKENS = new Set([
  "swarm",
  "swarmboard",
  "swarm_board",
  "swarmmanage",
  "swarm_manage",
  "swarmpost",
  "swarm_post",
  "swarmreadboard",
  "swarm_read_board",
  "swarmwait",
  "swarm_wait",
  "post_message",
  "read_board",
]);

const SUBTASK_TOKENS = new Set([
  "task",
  "agent",
  "taskoutput",
  "task_output",
  "taskstop",
  "task_stop",
  "delegate_task",
  "delegate_tasks",
  "delegate_wait",
  "send_to_agent",
  "invoke_subagent",
  "define_subagent",
  "ask_gpt55_codex",
  "subagentactivity",
]);

const QUESTION_TOKENS = new Set([
  "askuserquestion",
  "ask_user_question",
  "ask_user",
  "request_user_input",
  "present_options",
]);

const PERMISSION_TOKENS = new Set([
  "present_task_approval",
  "request_review",
  "consult_advisor",
  "permission",
]);

const PLAN_TOKENS = new Set([
  "todowrite",
  "todo_write",
  "enterplanmode",
  "enter_plan_mode",
  "exitplanmode",
  "exit_plan_mode",
  "plan",
  "update_steps",
  "cronlist",
  "croncreate",
  "crondelete",
  "create_reminder",
  "list_reminders",
  "update_reminder",
  "delete_reminder",
  "task_create",
  "task_update",
  "task_comment",
  "task_list",
  "task_get",
  "task_approve",
]);

const WEB_TOKENS = new Set([
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "search_web",
]);

const SEARCH_TOKENS = new Set([
  "grep",
  "glob",
  "search",
  "mcpsearch",
  "mcp_search",
  "search_tool",
  "searchextratools",
  "search_extra_tools",
  "oc_grep",
  "oc_glob",
  "project_search",
  "semantic_search",
  "semanticsearch",
  "glob_file_search",
  "globfilesearch",
  "list_dir",
  "find_by_name",
  "grep_search",
  "scansci_pdf_search",
]);

const READ_TOKENS = new Set([
  "read",
  "view",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "web_context_parse_file",
]);

const EDIT_TOKENS = new Set([
  "edit",
  "write",
  "multiedit",
  "multi_edit",
  "notebookedit",
  "notebook_edit",
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "patch",
  "apply_patch",
]);

const COMMAND_TOKENS = new Set([
  "bash",
  "shell",
  "exec",
  "sh",
  "oc_bash",
  "run_terminal_command",
  "run_terminal_cmd",
  "run_command",
  "command_status",
]);

const PLUGIN_TOKENS = new Set([
  "use_tool",
  "executeextratool",
  "execute_extra_tool",
  "call_mcp_tool",
  "list_resources",
  "read_resource",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "mcptoolcall",
]);

const MEMORY_TOKENS = new Set([
  "memory",
  "archival_add",
  "archival_search",
  "archival_delete",
  "session_search",
]);

const CAT_WRITE_RE = /(?:^|[^0-9&<>])>>?\s*[^\s&|>]/;

function parseMcpParts(name: string): { server: string; op: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const idx = rest.indexOf("__");
  if (idx < 0) return { server: rest.toLowerCase(), op: "" };
  return { server: rest.slice(0, idx).toLowerCase(), op: rest.slice(idx + 2).toLowerCase() };
}

function commandOfInput(input?: ToolInput): string {
  if (!input) return "";
  if (typeof input.command === "string") return input.command;
  if (typeof input.CommandLine === "string") return input.CommandLine;
  if (typeof input.cmd === "string") return input.cmd;
  return "";
}

function filePathOfInput(input?: ToolInput): string {
  if (!input) return "";
  if (typeof input.file_path === "string") return input.file_path;
  if (typeof input.path === "string") return input.path;
  if (typeof input.Path === "string") return input.Path;
  return "";
}

function isMemoryPath(path: string): boolean {
  if (!path) return false;
  return (
    /(^|\/)\.openclaude\/agents\/[^/]+\/memory\//.test(path) ||
    /(^|\/)\.openclaude\/agents\/[^/]+\/MEMORY\.md$/.test(path) ||
    /(^|\/)\.openclaude\/user\.md$/i.test(path)
  );
}

function shellHeadBin(cmd: string): string {
  const token = cmd.trim().split(/\s+/)[0] ?? "";
  const base = token.split("/").pop() ?? token;
  return base.replace(/^['"]|['"]$/g, "").toLowerCase();
}

function ocCliSolarKind(cli: string, cmd: string): ProcessSolarIconName {
  if (cli === "oc-web" || cli === "oc-web-context" || cli === "oc-browser") return "web";
  if (cli === "oc-minimax" || cli === "mmx" || cli === "oc-poster" || cli === "oc-slides") return "media";
  if (cli === "oc-memory") {
    if (/\boc-memory\s+delegate(?:-wait|-tasks)?\b/i.test(cmd)) return "subtask";
    return "memory";
  }
  if (cli === "oc-ingest") return "memory";
  if (cli === "oc-task") return "plan";
  if (cli === "oc-skill" || cli === "oc-market") return "skill";
  if (cli === "oc-connect" || cli === "oc-plugin" || cli === "ths") return "plugin";
  if (cli === "oc-lit" || cli === "oc-rank") return "search";
  if (cli === "oc-report" || cli === "oc-xlsx" || cli === "oc-pdf" || cli === "oc-docx") return "edit";
  if (cli === "oc-cite" || cli === "oc-litrag") return "read";
  return "command";
}

/**
 * 将工具名 / 参数 / 中文语义标签精准映射为 18 枚 Solar 柔彩双色步骤图标之一。
 */
export function resolveToolSolarKind(
  toolName: string,
  input?: ToolInput,
  label?: string,
): ProcessSolarIconName {
  const rawName = (toolName ?? "").trim();
  const lowerName = rawName.toLowerCase();
  const labelStr = (label ?? "").trim();
  const mcp = parseMcpParts(rawName);
  const codexType = parseCodexTypeName(rawName);
  const token = (mcp?.op || codexType || rawName).replace(/-/g, "_").toLowerCase();
  const inputType = typeof input?.type === "string" ? input.type : "";
  const rawCmd = commandOfInput(input);
  const cmd = rawCmd ? stripShellWrapperForDisplay(rawCmd).trim() : "";
  const cli = cmd ? detectOcCli(cmd) : null;
  const filePath = filePathOfInput(input);

  // 1. 蜂群协作优先
  if (SWARM_TOKENS.has(token) || lowerName.startsWith("swarm") || labelStr.includes("蜂群") || labelStr.includes("讨论板")) {
    return "swarm";
  }

  // 2. 记忆写入与记忆工具
  if (
    MEMORY_TOKENS.has(token) ||
    isMemoryPath(filePath) ||
    labelStr.includes("记忆") ||
    labelStr.includes("归档") ||
    labelStr.includes("资料入库")
  ) {
    return "memory";
  }

  // 3. 技能工具
  if (token === "skill" || token.startsWith("skill_") || labelStr.includes("技能")) {
    return "skill";
  }

  // 4. 网页与浏览器工具（先于 media 判断，确保 oc-browser / browser_* 统一归 web）
  if (
    WEB_TOKENS.has(token) ||
    mcp?.server === "browser" ||
    mcp?.server === "web-context" ||
    token.startsWith("browser_") ||
    token.startsWith("web_context_")
  ) {
    return "web";
  }

  // 5. 媒体生成与视觉理解
  if (
    codexType === "imageGeneration" ||
    codexType === "imageView" ||
    inputType === "imageGeneration" ||
    mcp?.server === "minimax-media" ||
    mcp?.server === "minimax-vision" ||
    mcp?.server === "openclaude-vision" ||
    /(?:^|_)(?:image|video|audio|music|voice|speech|poster|imagegen)(?:$|_)/.test(token) ||
    /图片|视频|音频|音乐|语音|音色|海报|媒体/.test(labelStr)
  ) {
    return "media";
  }

  // 6. Shell 包装中的 oc-* CLI 优先按领域映射
  if (cli) {
    return ocCliSolarKind(cli, cmd);
  }

  // 7. 目标 / 提问 / 审批授权 / 计划 / 子任务
  if (token === "goal" || lowerName.includes("goal") || labelStr.includes("目标")) {
    return "goal";
  }
  if (QUESTION_TOKENS.has(token) || /提问|问答|选项卡/.test(labelStr)) {
    return "question";
  }
  if (PERMISSION_TOKENS.has(token) || lowerName.includes("permission") || /审批|授权|质量审查|顾问/.test(labelStr)) {
    return "permission";
  }
  if (PLAN_TOKENS.has(token) || token.startsWith("task_") || /计划|任务列表|任务单|任务面板|定时任务|提醒/.test(labelStr)) {
    return "plan";
  }
  if (SUBTASK_TOKENS.has(token) || token.startsWith("delegate_") || /子任务|委派|委托|子代理|子 Agent/.test(labelStr)) {
    return "subtask";
  }

  // 8. 检索 / 编辑 / 读取 / 命令
  if (SEARCH_TOKENS.has(token)) {
    return "search";
  }
  if (EDIT_TOKENS.has(token)) {
    return "edit";
  }
  if (READ_TOKENS.has(token) || mcp?.server === "scansci-pdf") {
    return "read";
  }
  if (COMMAND_TOKENS.has(token)) {
    if (cmd) {
      const bin = shellHeadBin(cmd);
      if (bin === "cat" && CAT_WRITE_RE.test(cmd)) return "edit";
      if (bin === "rg" || bin === "grep" || bin === "find") return "search";
    }
    return "command";
  }

  // 9. 插件与通用 MCP 工具
  if (PLUGIN_TOKENS.has(token) || mcp !== null || /插件|MCP|同花顺/.test(labelStr)) {
    return "plugin";
  }

  // 10. 兜底按中文语义标签识别
  if (labelStr) {
    if (/思考/.test(labelStr)) return "thinking";
    if (/网页|浏览器|联网/.test(labelStr)) return "web";
    if (/搜索|检索|查找/.test(labelStr)) return "search";
    if (/编辑|写入|修改/.test(labelStr)) return "edit";
    if (/读取|查看|解析|论文/.test(labelStr)) return "read";
    if (/终端|命令|脚本|执行代码/.test(labelStr)) return "command";
  }

  return "tool";
}
