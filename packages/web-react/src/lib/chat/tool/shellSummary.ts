/**
 * Shell / oc_bash 命令剥壳与用户友好步骤摘要提取（纯函数，无 React / 业务依赖）。
 *
 * 解决过程时间轴步骤行出现「执行命令 set」、宿主桥接噪音（`env HOME=... /home/agent/.local/bin/host "..."`、
 * `set -euo pipefail`、`export GIT_CONFIG_...`）以及 `oc_bash` 后台续管缺少人话说明的问题。
 */
import { stripShellWrapperForDisplay } from "./format";

export const RAW_SHELL_NOISE_RE =
  /^\s*(?:env\s+[A-Za-z_]\w*=|export\s+GIT_CONFIG_|set\s+-[a-z]*[euo]|\/home\/agent\/\.local\/bin\/host\b)/;

const SHELL_WRAPPER_RE =
  /^\s*(?:\/(?:usr\/)?bin\/)?(?:ba|z|a|da|k)?sh\s+-(?:[a-z]*c)\s+(['"])([\s\S]*?)\1\s*$/;

const HOST_BRIDGE_PREFIX_RE =
  /^(?:env\s+(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)?(?:\/\S+\/)?host(?:\s+bash\s+-s)?\b\s*/;

const SSH_BRIDGE_PREFIX_RE =
  /^(?:env\s+(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)?ssh(?:\s+-[A-Za-z0-9]+(?:\s+\S+)?)*\s+\S+@\S+\s+/;

const BOILERPLATE_HEAD_LINE_RE =
  /^(?:set\s+[-+][a-zA-Z]+(?:\s+(?:[-+]o\s+)?[a-zA-Z0-9_-]+)*|shopt\s+.*|export\s+(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s*)+|unset\s+.*|local\s+.*|declare\s+.*|readonly\s+.*|umask\s+.*|cd\s+(?:"[^"]*"|'[^']*'|\S+)|pushd\s+\S+|popd|true|false|:|#.*|['"])$/;

const PURE_VAR_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)$/;

const HEREDOC_START_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_.-]*)\1(?:\s|$)/;

const SKIP_BINS = new Set([
  "set",
  "shopt",
  "export",
  "unset",
  "local",
  "declare",
  "typeset",
  "readonly",
  "umask",
  "cd",
  "pushd",
  "popd",
  "true",
  "false",
  ":",
  "exit",
  "return",
  "break",
  "continue",
  "shift",
  "trap",
  "eval",
  "exec",
  "source",
  ".",
  "[",
  "[[",
  "test",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "select",
  "function",
  "wait",
  "sleep",
  "read",
  "mkdir",
  "echo",
  "printf",
  "host",
  "env",
  "{",
  "}",
  "(",
  ")",
]);

const PREFIX_WRAPPERS = new Set([
  "if",
  "elif",
  "then",
  "else",
  "do",
  "while",
  "until",
  "!",
  "time",
  "command",
  "nohup",
  "setsid",
  "sudo",
]);

const HOST_WORKSPACE_PREFIX_RE =
  /\/var\/lib\/docker\/volumes\/[^/\s]+\/_data\/workspace\/(?:[^/\s]+\/)?|\/home\/agent\/\.openclaude\/workspace\/(?:sessions\/[^/\s]+\/)?/g;

const SAFE_FALLBACK_CLI = new Set([
  "git",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "cargo",
  "docker",
  "kubectl",
  "gh",
  "npx",
  "vitest",
  "jest",
  "tsc",
  "vite",
  "pytest",
  "go",
  "curl",
  "rg",
  "grep",
  "find",
  "ls",
  "node",
  "tsx",
  "python",
  "python3",
  "make",
  "ssh",
  "rsync",
]);

export function looksLikeRawShellNoise(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  return (
    RAW_SHELL_NOISE_RE.test(s) ||
    /\/home\/agent\/\.local\/bin\/host\b/.test(s) ||
    /^\s*(?:set\s+[-+][a-zA-Z]|export\s+[A-Za-z_]\w*=)/.test(s)
  );
}

/** 从带引号或截断引号的尾段剥出内部脚本文本。 */
function stripOuterShellQuote(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const first = trimmed[0];
  if (first !== "'" && first !== '"') return trimmed;
  const last = trimmed[trimmed.length - 1];
  const inner = trimmed.length >= 2 && last === first ? trimmed.slice(1, -1) : trimmed.slice(1);
  if (first === '"') {
    return inner.replace(/\\(["$`\\])/g, "$1");
  }
  return inner;
}

/** 剥离 `/bin/bash -lc`、前导 `set -euo pipefail` + `env HOME=... host "..."` / `host <<'EOF'` 等壳层。 */
export function unwrapShellForSummary(rawCmd: string): { body: string; isHost: boolean } {
  let cmd = stripShellWrapperForDisplay(rawCmd).trim();
  let isHost = false;

  for (let pass = 0; pass < 4 && cmd; pass += 1) {
    const shellWrap = SHELL_WRAPPER_RE.exec(cmd);
    if (shellWrap?.[2]) {
      cmd = shellWrap[2].trim();
      continue;
    }

    // 跳过位于 host / ssh 调用之前的 set / export / cd 样板行或分号段
    const lines = cmd.split(/\r?\n/);
    let firstIdx = 0;
    while (firstIdx < lines.length) {
      const line = (lines[firstIdx] ?? "").trim();
      if (!line || BOILERPLATE_HEAD_LINE_RE.test(line) || PURE_VAR_ASSIGN_RE.test(line)) {
        firstIdx += 1;
        continue;
      }
      break;
    }
    const remainder = lines.slice(firstIdx).join("\n").trim();

    if (HOST_BRIDGE_PREFIX_RE.test(remainder)) {
      isHost = true;
      const afterHost = remainder.replace(HOST_BRIDGE_PREFIX_RE, "").trim();
      const heredoc = HEREDOC_START_RE.exec(afterHost);
      if (heredoc && afterHost.indexOf("\n") >= 0) {
        const delim = heredoc[2] ?? "";
        const bodyLines = afterHost.split(/\r?\n/).slice(1);
        const endIdx = bodyLines.findIndex((l) => l.trim() === delim);
        cmd = (endIdx >= 0 ? bodyLines.slice(0, endIdx) : bodyLines).join("\n").trim();
      } else {
        cmd = stripOuterShellQuote(afterHost).trim();
      }
      continue;
    }

    if (SSH_BRIDGE_PREFIX_RE.test(remainder)) {
      isHost = true;
      const afterSsh = remainder.replace(SSH_BRIDGE_PREFIX_RE, "").trim();
      cmd = stripOuterShellQuote(afterSsh).trim();
      continue;
    }

    break;
  }

  return { body: cmd, isHost };
}

/** 引号感知切分 `;` / `&&` / `||` 语句，避免把引号内的分号或逻辑符切碎。 */
function splitShellStatements(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i += 1;
        cur += line[i] ?? "";
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "#") {
      // 行中注释（前面是空白）截断
      if (i === 0 || /\s/.test(line[i - 1] ?? "")) break;
    }
    if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    if ((ch === "&" && line[i + 1] === "&") || (ch === "|" && line[i + 1] === "|")) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** 引号感知分词（只用于摘要提取，不严格要求闭合引号以兼容被截断的 inputPreview）。 */
function splitWordsLoose(segment: string): string[] {
  const words: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < segment.length) {
        i += 1;
        cur += segment[i] ?? "";
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        words.push(cur);
        cur = "";
      }
      continue;
    }
    if (ch === "|" || ch === "<" || ch === ">") {
      if (cur) {
        words.push(cur);
        cur = "";
      }
      break;
    }
    cur += ch;
  }
  if (cur) words.push(cur);
  return words;
}

function normalizeBinName(raw: string): string {
  const unquoted = raw.replace(/^['"]|['"]$/g, "");
  return unquoted.split("/").pop() ?? "";
}

function isScriptFile(token: string): boolean {
  return /\.(?:sh|bash|py|mjs|cjs|js|ts|mts|rb|pl)$/i.test(token);
}

function basenameOf(token: string): string {
  return token.replace(/^['"]|['"]$/g, "").replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";
}

function intentForScriptName(scriptBase: string, nextArg: string): string {
  const lower = scriptBase.toLowerCase();
  if (lower === "oc-lease.sh" || lower === "oc-lease") {
    if (nextArg === "register") return "登记发布列车";
    if (nextArg === "status" || nextArg === "train" || nextArg === "list") return "查看发布列车状态";
    return "操作发布列车";
  }
  if (/^deploy-/.test(lower) || /release/.test(lower)) return "执行发布部署";
  if (/governance|ssot|check-rules/.test(lower)) return "运行治理门禁检查";
  if (/smoke|canary|verify|audit/.test(lower)) return "运行线上核验";
  if (/backup|rollback/.test(lower)) return "执行备份或回退操作";
  return scriptBase.length <= 28 ? `运行脚本 ${scriptBase}` : "运行脚本";
}

function intentForPackageScript(scriptName: string): string {
  const lower = scriptName.toLowerCase();
  if (lower.includes("governance")) return "运行治理门禁检查";
  if (lower.includes("test") || lower.includes("vitest") || lower.includes("jest")) return "运行测试";
  if (lower.includes("typecheck") || lower === "tsc") return "类型检查";
  if (lower.includes("build")) return "构建项目";
  if (lower.includes("lint") || lower.includes("biome") || lower.includes("format")) return "代码规范检查";
  if (lower.includes("dev") || lower.includes("start")) return "启动服务";
  return scriptName.length <= 24 ? `运行脚本 ${scriptName}` : "运行项目脚本";
}

function parseEffectiveTokens(statement: string): string[] {
  const words = splitWordsLoose(statement);
  let i = 0;
  while (i < words.length) {
    const w = words[i] ?? "";
    const lower = w.toLowerCase();
    if (PREFIX_WRAPPERS.has(lower)) {
      i += 1;
      continue;
    }
    if (lower === "timeout" && i + 1 < words.length) {
      i += 2;
      continue;
    }
    if (lower === "env") {
      i += 1;
      while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] ?? "")) {
        i += 1;
      }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i += 1;
      continue;
    }
    break;
  }
  return words.slice(i);
}

/** 取命令行中的首个非选项参数（跳过带值短/长选项如 git -C <dir>、pnpm --filter <pkg>）。 */
function firstSubcommand(tokens: readonly string[], startIndex: number, flagsWithValue: ReadonlySet<string>): { sub: string; nextIdx: number } {
  let i = startIndex;
  while (i < tokens.length) {
    const t = tokens[i] ?? "";
    if (!t) {
      i += 1;
      continue;
    }
    if (flagsWithValue.has(t)) {
      i += 2;
      continue;
    }
    if (t.startsWith("-")) {
      i += 1;
      continue;
    }
    return { sub: t, nextIdx: i + 1 };
  }
  return { sub: "", nextIdx: i };
}

function describeStatementIntent(statement: string): string {
  const tokens = parseEffectiveTokens(statement);
  if (tokens.length === 0) return "";
  const rawBin = tokens[0] ?? "";
  const bin = normalizeBinName(rawBin);
  const lower = bin.toLowerCase();
  if (!bin || SKIP_BINS.has(lower) || bin.startsWith("-")) return "";

  // 直接执行的 .sh / 脚本（如 /opt/.../scripts/oc-lease.sh register）
  if (isScriptFile(bin)) {
    const next = (tokens[1] ?? "").toLowerCase();
    return intentForScriptName(bin, next);
  }

  // bash / sh <script.sh>
  if (lower === "bash" || lower === "sh" || lower === "zsh") {
    const { sub, nextIdx } = firstSubcommand(tokens, 1, new Set(["-c", "-o"]));
    if (sub && isScriptFile(sub)) {
      return intentForScriptName(basenameOf(sub), (tokens[nextIdx] ?? "").toLowerCase());
    }
    return "";
  }

  // git（跳过 -C <dir> / --git-dir <dir> / -c <kv>）
  if (lower === "git") {
    const { sub } = firstSubcommand(tokens, 1, new Set(["-C", "--git-dir", "--work-tree", "-c"]));
    const s = sub.toLowerCase();
    if (s === "status") return "查看代码状态";
    if (s === "log" || s === "show" || s === "rev-parse" || s === "merge-base" || s === "describe") return "核对代码提交";
    if (s === "diff") return "查看代码变更";
    if (s === "fetch" || s === "pull") return "拉取远端代码";
    if (s === "push") return "推送代码到远端";
    if (s === "commit") return "提交代码变更";
    if (s === "merge" || s === "rebase" || s === "cherry-pick") return "合并代码分支";
    if (s === "worktree") return "管理工作树";
    if (s === "branch" || s === "checkout" || s === "switch") return "查看或切换分支";
    if (s === "stash") return "暂存代码改动";
    if (s === "add") return "暂存待提交文件";
    if (s === "clone") return "克隆代码仓库";
    return "执行 Git 操作";
  }

  // pnpm / npm / yarn / bun / npx
  if (lower === "pnpm" || lower === "npm" || lower === "yarn" || lower === "bun" || lower === "npx") {
    const { sub, nextIdx } = firstSubcommand(
      tokens,
      1,
      new Set(["--filter", "-F", "--prefix", "-C", "--dir", "--cwd", "-w"]),
    );
    const s = sub.toLowerCase();
    if (s === "run" || s === "exec") {
      const next = tokens[nextIdx] ?? "";
      return next ? intentForPackageScript(next) : "运行项目脚本";
    }
    if (s === "test" || s === "vitest" || s === "jest") return "运行测试";
    if (s === "tsc" || s === "typecheck") return "类型检查";
    if (s === "build" || s === "vite") return "构建项目";
    if (s === "biome" || s === "eslint" || s === "lint") return "代码规范检查";
    if (s === "install" || s === "ci" || s === "add" || s === "i") return "安装依赖";
    if (s) return intentForPackageScript(sub);
    return "运行包管理命令";
  }

  // 直接调用的测试/构建/检查工具
  if (lower === "vitest" || lower === "jest" || lower === "pytest") return "运行测试";
  if (lower === "tsc") return "类型检查";
  if (lower === "vite") return "构建前端资源";
  if (lower === "biome" || lower === "eslint" || lower === "prettier") return "代码规范检查";
  if (lower === "cargo" || lower === "go") {
    const s = (tokens[1] ?? "").toLowerCase();
    if (s === "test") return "运行测试";
    if (s === "build" || s === "check") return "构建检查";
    return "运行编译命令";
  }
  if (lower === "make") return "构建项目";

  // 系统服务与日志
  if (lower === "systemctl") {
    const { sub } = firstSubcommand(tokens, 1, new Set(["-p", "--property", "-n", "--lines"]));
    const s = sub.toLowerCase();
    if (s === "restart" || s === "reload" || s === "start" || s === "stop") return "管理服务进程";
    return "检查服务状态";
  }
  if (lower === "journalctl") return "查看系统日志";

  // Docker 容器
  if (lower === "docker") {
    const { sub } = firstSubcommand(tokens, 1, new Set(["-H", "--context"]));
    const s = sub.toLowerCase();
    if (s === "logs") return "查看容器日志";
    if (s === "ps" || s === "inspect" || s === "stats" || s === "images") return "查看容器状态";
    if (s === "exec") return "在容器内执行操作";
    if (s === "build") return "构建容器镜像";
    if (s === "rm" || s === "stop" || s === "restart" || s === "start" || s === "run") return "管理容器";
    return "执行容器操作";
  }

  // 数据库与网络
  if (lower === "psql" || lower === "sqlite3" || lower === "mysql" || lower === "redis-cli") return "查询数据库";
  if (lower === "curl" || lower === "wget" || lower === "http") {
    return /\/healthz?\b|\/readyz?\b/i.test(statement) ? "检查服务健康状态" : "发起网络请求";
  }

  // 文件检索、读取与日志查看
  if (lower === "rg" || lower === "grep" || lower === "egrep" || lower === "fgrep" || lower === "ag") return "搜索内容";
  if (lower === "find" || lower === "fd" || lower === "locate") return "查找文件";
  if (lower === "tail" || lower === "head" || lower === "cat" || lower === "nl" || lower === "sed" || lower === "awk") {
    return /\.log\b|lease-trains|journal|stderr|stdout/i.test(statement) ? "查看运行日志" : "查看文件内容";
  }
  if (lower === "ls" || lower === "tree" || lower === "stat" || lower === "readlink" || lower === "realpath" || lower === "wc" || lower === "file") {
    return "查看目录与文件";
  }

  // 进程、端口、资源与文件维护
  if (lower === "ps" || lower === "pgrep" || lower === "lsof" || lower === "ss" || lower === "netstat") return "检查进程与端口";
  if (lower === "df" || lower === "du" || lower === "free" || lower === "uptime") return "检查磁盘与资源";
  if (lower === "kill" || lower === "pkill" || lower === "killall") return "清理进程";
  if (lower === "cp" || lower === "mv" || lower === "rsync" || lower === "ln" || lower === "tar" || lower === "unzip" || lower === "zip") {
    return "整理与同步文件";
  }
  if (lower === "rm") return "清理临时文件";
  if (lower === "chmod" || lower === "chown") return "调整文件权限";
  if (lower === "gh") return "查询或操作 GitHub";
  if (lower === "kubectl") return "检查集群状态";

  // 解释器脚本
  if (lower === "node" || lower === "tsx" || lower === "python" || lower === "python3") {
    const { sub } = firstSubcommand(tokens, 1, new Set(["-e", "-p", "-c", "-m", "--eval"]));
    if (sub && isScriptFile(sub)) {
      return intentForScriptName(basenameOf(sub), "");
    }
    return "运行脚本";
  }

  // OpenClaude 平台 CLI
  if (lower === "oc-memory") return "调用记忆与委派工具";
  if (lower === "oc-web" || lower === "oc-web-context") return "提取网页与文档";
  if (lower === "oc-browser") return "操作浏览器";
  if (lower === "oc-task") return "操作任务单";
  if (lower === "oc-lit" || lower === "oc-cite" || lower === "oc-ingest") return "检索与处理文献";
  if (lower === "oc-site") return "管理公网站点";
  if (lower === "oc-muse") return "生成多媒体内容";
  if (lower === "oc-studio") {
    const { sub, nextIdx } = firstSubcommand(
      tokens,
      1,
      new Set(["-p", "--project", "-f", "--format", "-o", "--output"]),
    );
    const s = sub.toLowerCase();
    if (s === "status") return "查询媒体工坊状态";
    if (s === "projects") return "列出媒体工坊项目";
    if (s === "create") return "创建媒体工坊项目";
    if (s === "inspect") return "查看媒体工坊项目";
    if (s === "update") return "更新媒体工坊项目";
    if (s === "delete") return "删除媒体工坊项目";
    if (s === "lifecycle") return "切换项目运行状态";
    if (s === "templates") return "管理工作流模板";
    if (s === "workflow") {
      const sub2 = (tokens[nextIdx] ?? "").toLowerCase();
      if (sub2 === "run") return "运行媒体工作流";
      if (sub2 === "apply-template") return "套用工作流模板";
      if (sub2 === "select-take") return "采纳候选版本";
      if (sub2 === "get") return "查看媒体工作流";
      return "编排媒体工作流";
    }
    if (s === "image") return "生成工坊图像";
    if (s === "video") return "生成工坊视频";
    if (s === "tts") return "生成 AI 配音";
    if (s === "dialogue") return "生成双人对话配音";
    if (s === "music") return "创作 AI 原创配乐";
    if (s === "music-search") return "检索配乐曲库";
    if (s === "music-use") return "选用项目配乐";
    if (s === "sfx") return "生成 AI 音效";
    if (s === "ambient") return "合成环境音";
    if (s === "voice-create") return "定制专属音色";
    if (s === "stt") return "提取语音字幕";
    if (s === "upscale") return "超分增强视频";
    if (s === "place") return "编排时间轴音轨";
    if (s === "upload") return "上传媒体素材";
    if (s === "wait") return "等待工坊任务完成";
    if (s === "export") return "导出合成成片";
    if (s === "download") return "下载工坊产物";
    return "调用媒体工坊";
  }

  if (SAFE_FALLBACK_CLI.has(lower)) return bin;
  return "";
}

/**
 * 为过程时间轴步骤行提取简洁、用户友好的中文意图摘要（最多合并 2 个不重复动作）。
 * 绝不返回 `set` / `env` / `export` / `host` 等 shell 样板词，也不泄露长路径或命令行 flag。
 */
export function extractShellStepIntent(rawCmd: string): string {
  const { body, isHost } = unwrapShellForSummary(rawCmd);
  if (!body) return isHost ? "宿主机操作" : "";

  const intents: string[] = [];
  const seen = new Set<string>();
  const lines = body.split(/\r?\n/);
  let heredocDelim: string | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (heredocDelim !== null) {
      if (line === heredocDelim) heredocDelim = null;
      continue;
    }
    if (!line || line.startsWith("#")) continue;

    // 检测当前行是否开启 heredoc（命令头部仍可解析，后续正文行跳过）
    const hd = HEREDOC_START_RE.exec(line);
    if (hd?.[2]) heredocDelim = hd[2];

    for (const stmt of splitShellStatements(line)) {
      if (BOILERPLATE_HEAD_LINE_RE.test(stmt) || PURE_VAR_ASSIGN_RE.test(stmt)) continue;
      const intent = describeStatementIntent(stmt);
      if (intent && !seen.has(intent)) {
        seen.add(intent);
        intents.push(intent);
        if (intents.length >= 2) break;
      }
    }
    if (intents.length >= 2) break;
  }

  if (intents.length > 0) {
    const joined = intents.join("、");
    return isHost ? `宿主机 · ${joined}` : joined;
  }

  // 若全是样板/echo，仍尝试识别工单号或宿主操作
  const ticket = /\b[A-Z]{2,8}-\d{2,6}\b/.exec(rawCmd)?.[0];
  if (isHost) return ticket ? `宿主机操作 · ${ticket}` : "宿主机操作";
  return "";
}

function cleanSingleCommandLine(rawLine: string): string {
  let line = rawLine.trim();
  line = line.replace(/^env\s+(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, "");
  line = line.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)+(?=\S)/, "");
  line = line.replace(/^(?:\.\.\/)*node_modules\/\.bin\//, "");
  line = line.replace(/^\/(?:usr\/local\/bin|usr\/bin|bin|home\/agent\/\.local\/bin)\//, "");
  line = line.replace(HOST_WORKSPACE_PREFIX_RE, "");
  return line.replace(/\s+/g, " ").trim();
}

/**
 * 为技术详情面板（InspectorPanel）清洗单行命令预览：剥壳 + 跳过 `set`/`export`/`cd` 样板，保留首个真实命令行。
 */
export function extractCleanShellCommandLine(rawCmd: string, max = 64): string {
  const { body, isHost } = unwrapShellForSummary(rawCmd);
  if (!body) return isHost ? "宿主机命令" : "";

  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const rawLine of lines) {
    for (const seg of splitShellStatements(rawLine)) {
      if (BOILERPLATE_HEAD_LINE_RE.test(seg) || PURE_VAR_ASSIGN_RE.test(seg)) continue;
      const cleaned = cleanSingleCommandLine(seg);
      if (!cleaned || BOILERPLATE_HEAD_LINE_RE.test(cleaned) || looksLikeRawShellNoise(cleaned)) continue;
      return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
    }
  }

  const ticket = /\b[A-Z]{2,8}-\d{2,6}\b/.exec(rawCmd)?.[0];
  if (ticket) return `宿主机操作 · ${ticket}`;
  return isHost ? "宿主机命令" : "";
}

/** `oc_bash` 后台任务续管（传 `job_id`、无 `command`）的人话标签与语气。 */
export function describeOcBashJobAction(
  input: Record<string, unknown> | null | undefined,
): { label: string; tone: "accent" | "warning" } | null {
  if (!input) return null;
  const cmd = typeof input.command === "string" ? input.command.trim() : "";
  const jobId = typeof input.job_id === "string" ? input.job_id.trim() : "";
  if (cmd || !jobId) return null;
  const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "wait";
  if (action === "kill") return { label: "终止后台命令", tone: "warning" };
  if (action === "status") return { label: "查看后台命令", tone: "accent" };
  return { label: "等待后台命令", tone: "accent" };
}
