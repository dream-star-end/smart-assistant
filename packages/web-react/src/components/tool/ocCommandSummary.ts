import { shortPath } from "./format";
import type { OcCli } from "./meta";

export function commandOp(command: string, cli: string): string {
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

export function displayDomain(value: string): string {
  try {
    return new URL(value).hostname.replace(/^www\./, "");
  } catch {
    return value.slice(0, 60);
  }
}

export function ocCommandSummary(cli: OcCli, command: string): string {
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

/** 折叠表头单行截断：超出 max 字加省略号。 */
export function clipOneLine(text: string, max = 40): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
