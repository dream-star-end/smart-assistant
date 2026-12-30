import { describe, expect, test } from "vitest";
import { detectShellFileWrites, normalizeToolForDisplay } from "./format";
import { Clock } from "lucide-react";
import {
  AtelierAgentIcon,
  AtelierShieldIcon,
  AtelierTerminalIcon,
  detectOcCli,
  humanStepTitle,
  isMemoryFilePath,
  parseMcpName,
  resolveToolMeta,
  toolSummary,
} from "./meta";
// 跨包取 openclaude-memory 工具名单一权威表(与 index.ts TOOLS 声明同源),做锁步断言。
import {
  MEMORY_MCP_ASSISTANT_TOOL_NAMES,
  MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES,
  MEMORY_MCP_TOOL_NAMES,
  MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES,
} from "../../../../mcp-memory/src/toolNames";

describe("parseMcpName (P5)", () => {
  test("mcp__server__op → { server, op }", () => {
    expect(parseMcpName("mcp__browser__browser_navigate")).toEqual({
      server: "browser",
      op: "browser_navigate",
    });
  });
  test("含连字符 server 名正确切分", () => {
    expect(parseMcpName("mcp__minimax-media__text_to_image")).toEqual({
      server: "minimax-media",
      op: "text_to_image",
    });
  });
  test("非 MCP 名 → null", () => {
    expect(parseMcpName("Bash")).toBeNull();
  });
});

describe("MCP_OP_META 锁步 openclaude-memory 工具名单(漏登记 → 「记忆: <英文>」兜底)", () => {
  // 每个注册工具都必须有 `openclaude-memory:<name>` 专属条目;否则 resolveToolMeta 回落
  // server 兜底 `记忆: <humanizeOp>`(boss 现网看到的「记忆: request review」)。新增工具漏改
  // 这里会直接红,逼两侧同步。
  const names = [
    ...MEMORY_MCP_TOOL_NAMES,
    ...MEMORY_MCP_TRAIN_ONLY_TOOL_NAMES,
    ...MEMORY_MCP_REMOTE_SWARM_TOOL_NAMES,
    ...MEMORY_MCP_ASSISTANT_TOOL_NAMES,
  ];
  test.each(names)("%s → 专属中文标签(非「记忆:」兜底)", (name) => {
    const label = resolveToolMeta(`mcp__openclaude-memory__${name}`).label;
    expect(label.length).toBeGreaterThan(0);
    expect(label.startsWith("记忆:")).toBe(false);
  });
  test("request_review / skill_propose 补齐后有明确标签", () => {
    expect(resolveToolMeta("mcp__openclaude-memory__request_review").label).toBe("申请质量审查");
    expect(resolveToolMeta("mcp__openclaude-memory__skill_propose").label).toBe("提议技能");
    expect(resolveToolMeta("mcp__openclaude-memory__oc_bash").label).toBe("执行命令");
    expect(resolveToolMeta("mcp__openclaude-memory__oc_grep").label).toBe("搜索内容");
    expect(resolveToolMeta("mcp__openclaude-memory__oc_glob").label).toBe("查找文件");
    expect(resolveToolMeta("mcp__openclaude-memory__assistant_worker_steer").label).toBe("补充任务要求");
    expect(resolveToolMeta("assistant_worker_steer").label).toBe("补充任务要求");
    expect(resolveToolMeta("mcp__openclaude-memory__assistant_cluster_get").label).toBe("查看集群拓扑");
    expect(resolveToolMeta("assistant_cluster_get").label).toBe("查看集群拓扑");
    expect(resolveToolMeta("mcp__openclaude-memory__assistant_cluster_mutate").label).toBe("调整集群编排");
    expect(resolveToolMeta("assistant_cluster_mutate").label).toBe("调整集群编排");
    expect(resolveToolMeta("mcp__openclaude-memory__assistant_cluster_operate").label).toBe("操作集群节点");
    expect(resolveToolMeta("assistant_cluster_operate").label).toBe("操作集群节点");
    expect(
      toolSummary("mcp__openclaude-memory__assistant_worker_steer", {
        jobId: "job-1",
        message: "请补充近三个月的价格对比",
      }),
    ).toBe("请补充近三个月的价格对比");
  });
});

describe("codex 系统 server meta(资源清单不再裸 JSON 名)", () => {
  test("codex server 兜底标签 = 系统: <op>", () => {
    expect(resolveToolMeta("mcp__codex__something_new").label).toBe("系统: something new");
  });
  test("list_mcp_resources / templates 专属标签", () => {
    expect(resolveToolMeta("mcp__codex__list_mcp_resources").label).toBe("MCP 资源列表");
    expect(resolveToolMeta("mcp__codex__list_mcp_resource_templates").label).toBe("MCP 资源模板");
  });
});

describe("resolveToolMeta 图标/标签解析 (P5)", () => {
  test("builtin Bash → 终端", () => {
    expect(resolveToolMeta("Bash").label).toBe("终端");
  });
  test("MCP per-op 覆盖优先：browser_navigate → 打开网页", () => {
    expect(resolveToolMeta("mcp__browser__browser_navigate").label).toBe("打开网页");
  });
  test("MCP server 兜底：未知 op → `server 标签: op`", () => {
    expect(resolveToolMeta("mcp__browser__browser_weird").label).toBe("浏览器: browser weird");
  });
  test("未知 MCP server → humanize(op)，扳手图标", () => {
    const m = resolveToolMeta("mcp__unknown_srv__do_thing");
    expect(m.label).toBe("do thing");
  });
  test("完全未知名 → 原样标签", () => {
    expect(resolveToolMeta("Frobnicate").label).toBe("Frobnicate");
  });
  test("Codex 简单 item 有友好标签", () => {
    expect(resolveToolMeta("codex:imageView").label).toBe("查看图片");
    expect(resolveToolMeta("codex:contextCompaction").label).toBe("压缩上下文");
    expect(resolveToolMeta("Codex:userMessage").label).toBe("Codex 消息");
  });
  test("v3 历史裸工具名有友好标签", () => {
    expect(resolveToolMeta("Skill").label).toBe("启用技能");
    expect(resolveToolMeta("TaskOutput").label).toBe("子任务结果");
    expect(resolveToolMeta("EnterPlanMode").label).toBe("进入计划模式");
  });
  test("TaskOutput 带 task_ids / task_id → 等待输出", () => {
    expect(resolveToolMeta("TaskOutput", { task_ids: ["call-7fc87448-abc"] }).label).toBe("等待输出");
    expect(resolveToolMeta("TaskOutput", { task_id: "14441" }).label).toBe("等待输出");
    expect(resolveToolMeta("TaskOutput", { description: "跑子任务" }).label).toBe("子任务结果");
  });
});

describe("toolSummary 摘要 (P5)", () => {
  test("Bash 取 description 或首行命令", () => {
    expect(toolSummary("Bash", { command: "ls -la\necho hi" })).toBe("ls -la");
    expect(toolSummary("Bash", { description: "列目录", command: "ls" })).toBe("列目录");
  });
  test("Edit/Read/Write 取短路径", () => {
    expect(toolSummary("Edit", { file_path: "/a/b/c/d/e.ts" })).toBe("…/c/d/e.ts");
  });
  test("TodoWrite 取 done/total", () => {
    expect(
      toolSummary("TodoWrite", {
        todos: [{ status: "completed" }, { status: "pending" }, { status: "in_progress" }],
      }),
    ).toBe("1/3");
  });
  test("MCP browser_navigate 摘要为 URL", () => {
    expect(toolSummary("mcp__browser__browser_navigate", { url: "https://x.com" })).toBe(
      "https://x.com",
    );
  });
  test("MCP memory delegate_task 摘要带目标 agent", () => {
    expect(
      toolSummary("mcp__openclaude-memory__delegate_task", { agentId: "coder", goal: "修复 bug" }),
    ).toBe("→ coder 修复 bug");
  });
  test("delegate_task 委派系统 agent(hidden-reviewer)显示映射名而非裸 id", () => {
    expect(
      toolSummary("mcp__openclaude-memory__delegate_task", {
        agentId: "hidden-reviewer",
        goal: "审查代码",
      }),
    ).toBe("→ 质量审查员 审查代码");
    expect(toolSummary("delegate_task", { agentId: "hidden-reviewer", goal: "审查代码" })).toBe(
      "→ 质量审查员 审查代码",
    );
  });
  test("delegate_tasks(并行委派)标签为「并行委派」+ 摘要为 N 个并行子任务(带首个 goal)", () => {
    expect(resolveToolMeta("mcp__openclaude-memory__delegate_tasks").label).toBe("并行委派");
    expect(resolveToolMeta("delegate_tasks").label).toBe("并行委派");
    expect(
      toolSummary("mcp__openclaude-memory__delegate_tasks", {
        tasks: [{ agentId: "coding-assistant", goal: "写代码" }, { goal: "查资料" }],
      }),
    ).toBe("2 个并行子任务: 写代码");
    expect(toolSummary("delegate_tasks", { tasks: [{ goal: "只有一个" }] })).toBe(
      "1 个并行子任务: 只有一个",
    );
    // 防御非数组 tasks。
    expect(toolSummary("mcp__openclaude-memory__delegate_tasks", { tasks: "oops" })).toBe(
      "0 个并行子任务",
    );
  });
  test("delegate_wait 标签为「等待委派」+ 摘要为 jobId", () => {
    expect(resolveToolMeta("mcp__openclaude-memory__delegate_wait").label).toBe("等待委派");
    expect(resolveToolMeta("delegate_wait").label).toBe("等待委派");
    expect(
      toolSummary("mcp__openclaude-memory__delegate_wait", { jobId: "dlgjob-abc" }),
    ).toBe("dlgjob-abc");
  });
  test("MCP memory consult_advisor 摘要用提问，不露蛇形工具名", () => {
    expect(
      toolSummary("mcp__openclaude-memory__consult_advisor", {
        question: "这个方案的事务边界对吗",
      }),
    ).toBe("这个方案的事务边界对吗");
    expect(toolSummary("mcp__openclaude-memory__consult_advisor", {})).toBe("");
    expect(toolSummary("mcp__openclaude-memory__consult_advisor", {})).not.toBe("consult_advisor");
  });
  test("MCP memory skill_search / web-context 摘要", () => {
    expect(
      toolSummary("mcp__openclaude-memory__skill_search", { query: "literature-search" }),
    ).toBe("literature-search");
    expect(
      toolSummary("mcp__web-context__web_context_parse_file", { file_path: "/a/b/c.docx" }),
    ).toBe("…/a/b/c.docx");
  });
  test("Codex 简单 item 摘要", () => {
    expect(toolSummary("codex:imageView", { path: "/tmp/a/b.png" })).toBe("…/tmp/a/b.png");
  });
  test("input 为 null → 空摘要", () => {
    expect(toolSummary("Bash", null)).toBe("");
  });
  test("Bash 长命令截断为 40 字加省略号", () => {
    const cmd = "a".repeat(50);
    expect(toolSummary("Bash", { command: cmd })).toBe(`${"a".repeat(40)}…`);
    expect(toolSummary("Bash", { command: cmd }).length).toBe(41);
  });
  test("Read 显示路径", () => {
    // T-26:表头标签已是「读取文件」,摘要只放对象,不再「读取文件 · 读取 …」重复动词。
    expect(toolSummary("Read", { file_path: "src/App.tsx" })).toBe("src/App.tsx");
    expect(toolSummary("Grep", { pattern: "useToast" })).toBe('"useToast"');
    expect(toolSummary("Glob", { pattern: "**/*.tsx" })).toBe("**/*.tsx");
    expect(toolSummary("WebSearch", { query: "OpenClaude v5" })).toBe('"OpenClaude v5"');
  });
  test("WebFetch 长 URL 截断带省略号,不硬切成错误 URL(T-06)", () => {
    const url = "https://github.com/dream-star-end/openclaude-v5-selfhost/pulls/1284";
    const summary = toolSummary("WebFetch", { url });
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).toBe(`${url.slice(0, 60)}…`);
    expect(toolSummary("WebFetch", { url: "https://x.com/a" })).toBe("https://x.com/a");
  });
  test("研究链路 oc-* 摘要取查询词/文件名,折叠态能区分同类卡(T-28)", () => {
    expect(toolSummary("Bash", { command: 'oc-lit search "transformer attention"' })).toBe("transformer attention");
    expect(toolSummary("Bash", { command: "oc-cite verify doi:10.1000/x" })).toBe("doi:10.1000/x");
    expect(toolSummary("Bash", { command: "oc-ingest parse paper.pdf" })).toBe("paper.pdf");
    expect(toolSummary("Bash", { command: 'oc-litrag query "问题" --docs doc_x' })).toBe("问题");
    expect(toolSummary("Bash", { command: 'oc-memory session-search "触控靶 44px"' })).toBe("触控靶 44px");
    expect(toolSummary("Bash", { command: "oc-report --schema s -o /home/agent/out/report.pdf" })).toBe(
      "…/agent/out/report.pdf",
    );
    expect(toolSummary("Bash", { command: "oc-lit --help" })).toBe("");
  });
  test("MCP 未登记 op / consult_advisor 摘要不直显内部标识符(T-28)", () => {
    expect(toolSummary("mcp__openclaude-memory__consult_advisor", { question: "要不要统一 44px?" })).toBe(
      "要不要统一 44px?",
    );
    expect(toolSummary("mcp__openclaude-memory__some_new_op", { foo: 1 })).toBe("");
    expect(toolSummary("mcp__browser__browser_future_op", { foo: 1 })).toBe("");
  });
});

describe("oc-* CLI 语义卡 (Bash 特判)", () => {
  test("detectOcCli 识别行首命令", () => {
    expect(detectOcCli('oc-web extract "https://x.com"')).toBe("oc-web");
  });
  test("detectOcCli 识别管道/连接符后的命令", () => {
    expect(detectOcCli("cd /tmp && oc-cite mint doi:10.1/x")).toBe("oc-cite");
    expect(detectOcCli("which oc-web 2>/dev/null && oc-web --help")).toBe("oc-web");
  });
  test("detectOcCli 不把 oc-lit 误吞成 oc-litrag 的前缀", () => {
    expect(detectOcCli("oc-litrag ask 'q'")).toBe("oc-litrag");
    expect(detectOcCli("oc-lit search 'q'")).toBe("oc-lit");
  });
  test("detectOcCli 认前导环境变量赋值与绝对/相对路径前缀(统一 matchOcTool 的覆盖)", () => {
    expect(detectOcCli("FOO=1 oc-lit snowball 10.x")).toBe("oc-lit");
    expect(detectOcCli("/usr/local/bin/oc-lit search x")).toBe("oc-lit");
    expect(detectOcCli("FOO=1 /usr/bin/oc-cite verify doi:10.1/x")).toBe("oc-cite");
    // env 前缀不误伤:cat 的路径参数不是命令位置。
    expect(detectOcCli("cat /some/oc-web")).toBeNull();
  });
  test("detectOcCli 认 mmx 软链与 oc-web-context", () => {
    expect(detectOcCli("mmx image generate 'a cat'")).toBe("mmx");
    expect(detectOcCli("oc-web-context extract url")).toBe("oc-web-context");
    // oc-web 不吞 oc-web-context(lookahead 保护)。
    expect(detectOcCli("oc-web extract url")).toBe("oc-web");
  });
  test("detectOcCli 只认命令位置,参数/文本里的 oc-web 不误报", () => {
    // 非命令位置(echo/printf 的参数)→ 不识别为 CLI 调用。
    expect(detectOcCli("echo oc-web")).toBeNull();
    expect(detectOcCli("printf 'run oc-web'")).toBeNull();
    expect(detectOcCli("echo oc-web-ish")).toBeNull();
    // 命令位置(行首/分隔符后)→ 识别。
    expect(detectOcCli("  oc-web extract url")).toBe("oc-web");
  });
  test("detectOcCli 对普通命令返回 null", () => {
    expect(detectOcCli("ls -la")).toBeNull();
    expect(detectOcCli(undefined)).toBeNull();
  });
  test("resolveToolMeta(Bash, oc-web) → 动作化网页提取标签", () => {
    const m = resolveToolMeta("Bash", { command: 'oc-web extract "https://x.com"' });
    expect(m.label).toBe("提取网页内容");
    expect(m.tone).toBe("info");
  });
  test("resolveToolMeta(Bash, 普通命令) → 终端(回退)", () => {
    expect(resolveToolMeta("Bash", { command: "ls -la" }).label).toBe("终端");
    expect(resolveToolMeta("Bash").label).toBe("终端");
  });
  test("toolSummary(Bash, oc-*) 只展示安全语义摘要，不外露原始命令", () => {
    expect(
      toolSummary("Bash", {
        command: 'oc-web extract "https://www.woshipm.com/x" --max-chars 8000 2>&1 | head -150',
      }),
    ).toBe("woshipm.com");
    expect(toolSummary("Bash", { command: "which oc-web 2>/dev/null && oc-web --help" })).toBe("");
    expect(toolSummary("Bash", { command: "mmx image generate 'a cat' -o /out.png" })).toBe("out.png · a cat");
  });

  test("oc-minimax / mmx 按子命令给专属标签并提取安全副标题 (OCV5-1081)", () => {
    expect(resolveToolMeta("Bash", { command: "mmx image generate '一只橘猫' -o /home/agent/out/cat.png" }).label).toBe(
      "生成图片",
    );
    expect(resolveToolMeta("Bash", { command: "oc-minimax video generate -p '海浪'" }).label).toBe("生成视频");
    expect(resolveToolMeta("Bash", { command: "mmx music generate --prompt '爵士'" }).label).toBe("生成音乐");
    expect(resolveToolMeta("Bash", { command: "mmx speech --text '你好世界'" }).label).toBe("语音合成");
    expect(resolveToolMeta("Bash", { command: "mmx lyrics --prompt '夏日'" }).label).toBe("生成歌词");
    expect(resolveToolMeta("Bash", { command: "mmx --help" }).label).toBe("媒体生成");

    expect(
      toolSummary("Bash", { command: "mmx image generate '一只橘猫' -o /home/agent/out/cat.png" }),
    ).toBe("cat.png · 一只橘猫");
    expect(
      toolSummary("mcp__openclaude-memory__oc_bash", {
        command: "oc-minimax image generate --prompt '极简房子图标' --output /home/agent/out/icon-home.png",
      }),
    ).toBe("icon-home.png · 极简房子图标");
    expect(toolSummary("Bash", { command: "oc-minimax video generate -p '海浪'" })).toBe("海浪");
    expect(toolSummary("Bash", { command: "mmx speech --text '你好世界'" })).toBe("你好世界");
    expect(toolSummary("Bash", { command: 'mmx image generate -o "/home/agent/out/icon-home.png"' })).toBe(
      "…/agent/out/icon-home.png",
    );
    expect(toolSummary("Bash", { command: "mmx --help" })).toBe("");
    expect(
      humanStepTitle("Bash", { command: "mmx image generate '极简房子图标' -o /home/agent/out/icon-home.png" }),
    ).toBe("生成图片 icon-home.png · 极简房子图标");
  });
  test("oc-task Bash 卡不落成通用终端", () => {
    expect(detectOcCli("oc-task ticket get OCV5-1")).toBe("oc-task");
    expect(resolveToolMeta("Bash", { command: "oc-task ticket get OCV5-1" }).label).toBe(
      "任务单据",
    );
    expect(resolveToolMeta("mcp__openclaude-memory__task_create").label).toBe("创建任务单");
    expect(resolveToolMeta("mcp__openclaude-memory__task_get").label).toBe("查看任务单");
    expect(resolveToolMeta("mcp__openclaude-memory__present_task_approval").label).toBe(
      "任务审批卡",
    );
    expect(toolSummary("mcp__openclaude-memory__task_create", { title: "登录 500" })).toBe(
      "登录 500",
    );
  });

  test("oc-memory delegate 标成委派，不叫记忆", () => {
    const delegated = resolveToolMeta("Bash", { command: "oc-memory delegate --goal '修卡片'" });
    expect(delegated.label).toBe("委派子任务");
    expect(delegated.icon).toBe(AtelierAgentIcon);
    expect(toolSummary("Bash", { command: "oc-memory delegate --goal '修卡片'" })).toBe("修卡片");
    expect(resolveToolMeta("Bash", { command: "oc-memory core-search 记忆" }).label).toBe(
      "记忆检索",
    );
    expect(
      resolveToolMeta("Bash", { command: "oc-memory request-review --draft '草稿'" }).label,
    ).toBe("质量审查");
    expect(
      resolveToolMeta("Bash", { command: "oc-memory request-review --draft '草稿'" }).icon,
    ).toBe(AtelierShieldIcon);
    expect(resolveToolMeta("Bash", { command: "oc-memory delegate-wait dlgjob-1" }).label).toBe(
      "等待委派",
    );
    expect(resolveToolMeta("Bash", { command: "oc-memory delegate-wait dlgjob-1" }).icon).toBe(
      Clock,
    );
    expect(resolveToolMeta("Bash").icon).toBe(AtelierTerminalIcon);
  });

  test("oc-memory delegate 包装形态仍解析为委派，不落回记忆", () => {
    const wrapped = [
      'HOME=/home/agent oc-memory delegate --goal "修卡片"',
      "OPENCLAUDE_GATEWAY_TOKEN_FILE=/proc/1/fd/3 OPENCLAUDE_GATEWAY_PORT=18790 oc-memory delegate-wait dlgjob-abc",
      "cd /tmp && oc-memory delegate --goal '修卡片'",
      "/bin/bash -lc 'HOME=/home/agent oc-memory delegate --goal \"修卡片\"'",
      "oc-memory delegate --goal '很长的目标文本用来确认截断与引号' | tail",
      "FOO=1 /usr/local/bin/oc-memory request-review --draft '草稿'",
    ];
    expect(resolveToolMeta("Bash", { command: wrapped[0] }).label).toBe("委派子任务");
    expect(resolveToolMeta("Bash", { command: wrapped[0] }).icon).toBe(AtelierAgentIcon);
    expect(toolSummary("Bash", { command: wrapped[0] })).toBe("修卡片");
    expect(resolveToolMeta("Bash", { command: wrapped[1] }).label).toBe("等待委派");
    expect(resolveToolMeta("Bash", { command: wrapped[2] }).label).toBe("委派子任务");
    expect(resolveToolMeta("Bash", { command: wrapped[3] }).label).toBe("委派子任务");
    expect(toolSummary("Bash", { command: wrapped[3] })).toBe("修卡片");
    expect(resolveToolMeta("Bash", { command: wrapped[4] }).label).toBe("委派子任务");
    expect(resolveToolMeta("Bash", { command: wrapped[5] }).label).toBe("质量审查");
    expect(resolveToolMeta("Shell", { command: wrapped[0] }).label).toBe("委派子任务");
    expect(resolveToolMeta("run_terminal_command", { command: wrapped[0] }).label).toBe(
      "委派子任务",
    );
  });

  test("oc-memory delegate 摘要不把 CLI flag 当副标题", () => {
    expect(toolSummary("Bash", { command: "oc-memory delegate --help" })).toBe("");
    expect(toolSummary("Bash", { command: "oc-memory delegate --goal" })).toBe("");
    expect(
      toolSummary("Bash", { command: 'oc-memory delegate --agent-id main --goal "修卡片"' }),
    ).toBe("修卡片");
    expect(toolSummary("Bash", { command: "oc-memory request-review --draft --verbose" })).toBe("");
    expect(toolSummary("Bash", { command: "oc-market search --help" })).toBe("");
    expect(toolSummary("Bash", { command: "oc-plugin call --help" })).toBe("");
  });

  test("oc-browser / oc-market 根据动作提供友好标签和摘要", () => {
    expect(
      resolveToolMeta("Bash", { command: "oc-browser open https://example.com/a" }).label,
    ).toBe("打开网页");
    expect(toolSummary("Bash", { command: "oc-browser open https://example.com/a" })).toBe(
      "example.com",
    );
    expect(resolveToolMeta("Bash", { command: "oc-browser click e12" }).label).toBe("点击页面");
    expect(toolSummary("Bash", { command: "oc-browser click e12" })).toBe("元素 e12");
    expect(resolveToolMeta("Bash", { command: "oc-market search image" }).label).toBe(
      "搜索 AI 市场",
    );
    expect(toolSummary("Bash", { command: "oc-market search image" })).toBe("image");
    // 无位置参数时不把英文子命令(snapshot/screenshot)当用户摘要露出(U7)
    expect(toolSummary("Bash", { command: "oc-browser snapshot" })).toBe("");
    expect(toolSummary("Bash", { command: "oc-browser screenshot" })).toBe("");
    expect(toolSummary("mcp__openclaude-memory__memory", { action: "read", section: "用户偏好" })).toBe(
      "读取 用户偏好",
    );
    expect(toolSummary("mcp__openclaude-memory__memory", { action: "replace", target: "项目背景" })).toBe(
      "更新 项目背景",
    );
  });
});

describe("Bash heredoc 写文件语义卡", () => {
  const writeOne =
    "mkdir -p packages/web-react/src && cat > packages/web-react/src/demo.ts <<'EOF'\nexport const x = 1;\nEOF";
  const writeTwo = "cat <<'EOF' > a.ts\none\nEOF\ncat > b.ts <<EOF\ntwo\nEOF";

  test("detectShellFileWrites 识别 mkdir -p + cat heredoc 纯写文件", () => {
    expect(detectShellFileWrites(writeOne)).toMatchObject({
      paths: ["packages/web-react/src/demo.ts"],
      writeCount: 1,
    });
    expect(detectShellFileWrites(writeTwo)?.paths).toEqual(["a.ts", "b.ts"]);
  });

  test("detectShellFileWrites 拒绝 trailing shell side effects", () => {
    expect(detectShellFileWrites(`${writeOne}\nnpm test`)).toBeNull();
    expect(detectShellFileWrites("cat > $TARGET <<'EOF'\nx\nEOF")).toBeNull();
    expect(detectShellFileWrites("cat > a.ts <<'EOF'\nx\nEOF\nchmod +x a.ts")).toBeNull();
  });

  test("resolveToolMeta / toolSummary 将纯 heredoc Bash 显示为写入文件", () => {
    expect(resolveToolMeta("Bash", { command: writeOne }).label).toBe("写入文件");
    expect(toolSummary("Bash", { command: writeOne })).toBe("…/web-react/src/demo.ts");
    expect(toolSummary("Bash", { command: writeTwo })).toBe("a.ts +1");
  });

  test("heredoc 内容里出现 oc-* 命令文本时仍优先按写文件显示", () => {
    const command = "cat > script.sh <<'EOF'\noc-web extract https://example.com\nEOF";
    expect(resolveToolMeta("Bash", { command }).label).toBe("写入文件");
    expect(toolSummary("Bash", { command })).toBe("script.sh");
  });
});

describe("记忆更新重标(Write/Edit 命中记忆文件)", () => {
  const memFile = "/home/agent/.openclaude/agents/main/memory/user-preferences.md";
  const memIndex = "/home/agent/.openclaude/agents/main/MEMORY.md";
  const userProfile = "/home/agent/.openclaude/user.md";

  test("isMemoryFilePath 命中 memdir 记忆文件 / MEMORY.md 索引 / user.md 画像", () => {
    expect(isMemoryFilePath(memFile)).toBe(true);
    expect(isMemoryFilePath(memIndex)).toBe(true);
    expect(isMemoryFilePath(userProfile)).toBe(true);
    expect(isMemoryFilePath("/home/agent/.openclaude/USER.md")).toBe(true); // 大小写容错
  });

  test("isMemoryFilePath 放过普通文件与近似路径", () => {
    expect(isMemoryFilePath("/home/agent/project/MEMORY.md")).toBe(false); // 不在 .openclaude/agents 下
    expect(isMemoryFilePath("/home/agent/.openclaude/agents/main/skills/x.md")).toBe(false);
    expect(isMemoryFilePath("/home/agent/notes/user.md")).toBe(false);
    expect(isMemoryFilePath("")).toBe(false);
    expect(isMemoryFilePath(undefined)).toBe(false);
  });

  test("原生 Write/Edit 写入记忆文件 → 记忆更新(标题+Brain 图标)", () => {
    const w = resolveToolMeta("Write", { file_path: memFile });
    expect(w.label).toBe("记忆更新");
    expect(w.tone).toBe("accent");
    expect(resolveToolMeta("Edit", { file_path: memIndex }).label).toBe("记忆更新");
    expect(resolveToolMeta("Write", { file_path: userProfile }).label).toBe("记忆更新");
  });

  test("Write/Edit 写普通文件 → 仍是写入/编辑文件(不误标)", () => {
    expect(resolveToolMeta("Write", { file_path: "/home/agent/app.ts" }).label).toBe("写入文件");
    expect(resolveToolMeta("Edit", { file_path: "/home/agent/app.ts" }).label).toBe("编辑文件");
  });

  test("Bash heredoc 写入记忆文件也重标记忆更新", () => {
    const command = `cat > ${memIndex} <<'EOF'\n<!-- oc-memdir-index v1 -->\nEOF`;
    expect(resolveToolMeta("Bash", { command }).label).toBe("记忆更新");
    // 非记忆路径的 heredoc 写文件不受影响。
    const other = "cat > /home/agent/a.ts <<'EOF'\nx\nEOF";
    expect(resolveToolMeta("Bash", { command: other }).label).toBe("写入文件");
  });
});

describe("cursor 引擎归一化工具的产品卡支持", () => {
  test("AskUserQuestion 有专属标签与摘要(cursor askQuestionToolCall 归一化名)", () => {
    const meta = resolveToolMeta("AskUserQuestion");
    expect(meta.label).toBe("向用户提问");
    expect(
      toolSummary("AskUserQuestion", {
        questions: [{ question: "下线前需要确认替代方案", options: [{ label: "用 flash 替代" }] }],
      }),
    ).toContain("下线前需要确认替代方案");
  });
  test("AskUserQuestion 空问题时只报数量,不抛错", () => {
    expect(toolSummary("AskUserQuestion", { questions: [] })).toBe("0 个问题");
    expect(toolSummary("AskUserQuestion", null)).toBe("");
  });
});

describe("Codex 工具归一化:cancelled 态与 plan 字段对齐 (fix C)", () => {
  const mcpItem = (status: string) => ({
    type: "mcpToolCall",
    id: "call_1",
    server: "web_context",
    tool: "web_context_extract_url",
    status,
    arguments: { url: "https://example.com" },
  });

  test("status cancelled → 中性取消态,不再标成失败红卡", () => {
    const item = mcpItem("cancelled");
    const d = normalizeToolForDisplay({
      toolName: "codex:mcpToolCall",
      inputJson: item,
      output: JSON.stringify(item),
      _completed: true,
    });
    expect(d.tool.error).toBeFalsy();
    expect(d.tool.cancelled).toBe(true);
  });

  test("status failed 仍归失败,cancelled 标志不误置", () => {
    const item = mcpItem("failed");
    const d = normalizeToolForDisplay({
      toolName: "codex:mcpToolCall",
      inputJson: item,
      output: JSON.stringify(item),
      _completed: true,
    });
    expect(d.tool.error).toBe(true);
    expect(d.tool.cancelled).toBeFalsy();
  });

  test("plan steps 元素读后端权威字段 {step,status}(不再渲染成空列表)", () => {
    const d = normalizeToolForDisplay({
      toolName: "codex:plan",
      inputJson: {
        type: "plan",
        steps: [
          { step: "改代码", status: "inProgress" },
          { step: "跑测试", status: "pending" },
        ],
      },
      _completed: true,
    });
    expect(d.name).toBe("TodoWrite");
    expect(d.input?.todos).toEqual([
      { content: "改代码", status: "inProgress" },
      { content: "跑测试", status: "pending" },
    ]);
  });

  test("item 以 {plan:[{step,…}]} 形态下发时兜底可解析", () => {
    const d = normalizeToolForDisplay({
      toolName: "codex:todo_list",
      inputJson: { type: "todo_list", plan: [{ step: "第一步", status: "completed" }] },
      _completed: true,
    });
    expect(d.name).toBe("TodoWrite");
    expect(d.input?.todos).toEqual([{ content: "第一步", status: "completed" }]);
  });

  test("legacy text/description 字段仍兼容", () => {
    const d = normalizeToolForDisplay({
      toolName: "codex:plan",
      inputJson: { type: "plan", steps: [{ text: "旧字段", status: "pending" }] },
      _completed: true,
    });
    expect(d.input?.todos).toEqual([{ content: "旧字段", status: "pending" }]);
  });
});

describe("subAgentActivity meta + 存量孤儿归一化", () => {
  test("codex:subAgentActivity → 子代理活动标签 + agentPath 尾段摘要", () => {
    expect(resolveToolMeta("codex:subAgentActivity").label).toBe("子代理活动");
    expect(toolSummary("codex:subAgentActivity", { agentPath: "/root/tool_card_probe" })).toBe(
      "/root/tool_card_probe",
    );
  });

  test("toolName unknown + output 是 codex item JSON → 归一化为 codex:<type>", () => {
    // 真实孤儿载荷(生产 sessions.db):toolName='unknown'、inputJson={}、item 整段在 output。
    const d = normalizeToolForDisplay({
      toolName: "unknown",
      inputJson: {},
      output: JSON.stringify({
        type: "subAgentActivity",
        id: "call_8xd930hU3Lw7Hrhn0Go32z1M",
        kind: "started",
        agentThreadId: "019f4bd8-c3b8-7112-a7fb-af393bb6fadb",
        agentPath: "/root/tool_card_probe",
      }),
      _completed: true,
    });
    expect(d.name).toBe("codex:subAgentActivity");
    expect(d.input?.kind).toBe("started");
    expect(d.input?.agentPath).toBe("/root/tool_card_probe");
    // codex item JSON 不再被当输出文本裸 dump。
    expect(d.tool.output).toBeNull();
  });

  test("toolName 缺失也走孤儿兜底", () => {
    const d = normalizeToolForDisplay({
      output: JSON.stringify({ type: "subAgentActivity", kind: "completed" }),
    });
    expect(d.name).toBe("codex:subAgentActivity");
  });

  test("unknown + 非 codex item 输出 → 保持 unknown 不误归一", () => {
    expect(
      normalizeToolForDisplay({ toolName: "unknown", inputJson: {}, output: "plain text" }).name,
    ).toBe("unknown");
    expect(
      normalizeToolForDisplay({ toolName: "unknown", inputJson: {}, output: '{"ok":true}' }).name,
    ).toBe("unknown");
    // 畸形 type(非标识符)不归一。
    expect(
      normalizeToolForDisplay({ toolName: "unknown", inputJson: {}, output: '{"type":"<script>"}' })
        .name,
    ).toBe("unknown");
  });

  test("已具名工具不受孤儿兜底影响(output 恰为 JSON 也不改名)", () => {
    const d = normalizeToolForDisplay({
      toolName: "Bash",
      inputJson: { command: "ls" },
      output: '{"type":"subAgentActivity"}',
      _completed: true,
    });
    expect(d.name).toBe("Bash");
  });
});

describe("子任务摘要不回退到 prompt", () => {
  test("Task 只用安全 description，不用 prompt", () => {
    expect(
      toolSummary("Task", {
        description: "实现会话显示层根治修复",
        prompt: "You are running inside OpenClaude\n/opt/secret",
      }),
    ).toBe("实现会话显示层根治修复");
    expect(
      toolSummary("Agent", {
        prompt: "You are a coding assistant at /home/agent",
        subagentType: { unspecified: {} },
      }),
    ).toBe("");
  });

  test("Cursor 未登记工具名走活动行中文标签", () => {
    expect(resolveToolMeta("StrReplace").label).toBe("写入文件");
    expect(resolveToolMeta("TaskUpdate").label).toBe("更新任务");
    expect(resolveToolMeta("AwaitShell").label).toBe("执行 Shell");
    expect(resolveToolMeta("Frobnicate").label).toBe("Frobnicate");
  });

  test("delegate_task 不再把内部 prompt 当摘要", () => {
    expect(
      toolSummary("delegate_task", {
        agentId: "coder",
        goal: "You are running inside OpenClaude\nuid=3",
        prompt: "FULL_INTERNAL_PROMPT",
      }),
    ).toBe("→ coder");
    expect(toolSummary("delegate_task", { agentId: "coder", goal: "修显示层" })).toBe(
      "→ coder 修显示层",
    );
  });
});

describe("Grok 原生工具卡归一化", () => {
  test("run_terminal_command + 字节数组输出 → Bash 终端卡可读文本", () => {
    const linux = "Linux 6.8.0-117-generic\n";
    const d = normalizeToolForDisplay({
      toolName: "run_terminal_command",
      inputJson: { command: "uname -a", description: "Collect OS info" },
      output: JSON.stringify({ type: "Bash", output: [...new TextEncoder().encode(linux)] }),
      _completed: true,
    });
    expect(d.name).toBe("Bash");
    expect(d.input?.command).toBe("uname -a");
    expect(d.tool.output).toBe(linux);
    expect(resolveToolMeta(d.name, d.input).label).toBe("终端");
    expect(toolSummary(d.name, d.input as Record<string, unknown>)).toBe("Collect OS info");
  });

  test("read_file path 别名 → Read.file_path", () => {
    const d = normalizeToolForDisplay({
      toolName: "GrokBuild:read_file",
      inputJson: { path: "src/a.ts", offset: 10 },
      output: JSON.stringify({ type: "FileContent", content: "export const x = 1\n" }),
      _completed: true,
    });
    expect(d.name).toBe("Read");
    expect(d.input?.file_path).toBe("src/a.ts");
    expect(d.tool.output).toBe("export const x = 1\n");
  });

  test("Grok search_tool / use_tool 包装成产品卡", () => {
    const search = normalizeToolForDisplay({
      toolName: "search_tool",
      inputJson: { query: "skill_search memory", limit: 15 },
      _completed: true,
    });
    expect(search.name).toBe("McpSearch");
    expect(search.input?.query).toBe("skill_search memory");
    expect(resolveToolMeta(search.name, search.input).label).toBe("查找工具");

    const used = normalizeToolForDisplay({
      toolName: "use_tool",
      inputJson: {
        tool_name: "openclaude-memory__skill_view",
        tool_input: { name: "openclaude-instance-topology" },
      },
      output: JSON.stringify({
        type: "MCP",
        tool_name: "skill_view",
        server_name: "openclaude-memory",
        output: { OkayOutput: "topology skill" },
      }),
      _completed: true,
    });
    expect(used.name).toBe("mcp__openclaude-memory__skill_view");
    expect(used.input?.name).toBe("openclaude-instance-topology");
    expect(used.tool.output).toBe("topology skill");
  });

  test("Grok MCP server__tool 名映射到产品 mcp__ 卡", () => {
    const d = normalizeToolForDisplay({
      toolName: "openclaude-memory__skill_search",
      inputJson: { query: "memory" },
      _completed: true,
    });
    expect(d.name).toBe("mcp__openclaude-memory__skill_search");
  });

  test("search_replace 空 old_string 当写入", () => {
    const d = normalizeToolForDisplay({
      toolName: "search_replace",
      inputJson: { path: "src/new.ts", old_string: "", new_string: "hello" },
      _completed: true,
    });
    expect(d.name).toBe("Write");
    expect(d.input?.file_path).toBe("src/new.ts");
    expect(d.input?.content).toBe("hello");
  });
});

describe("CCB ExecuteExtraTool / SearchExtraTools 包装归一化", () => {
  const envelope = (text: string, toolName: string) =>
    JSON.stringify({ result: [{ type: "text", text }], tool_name: toolName });

  test("ExecuteExtraTool → 内层 MCP 工具名 + params,输出取信封 text", () => {
    const d = normalizeToolForDisplay({
      toolName: "ExecuteExtraTool",
      inputJson: {
        tool_name: "mcp__openclaude-memory__skill_save",
        params: { name: "v5-x", description: "d", body: "# b", tags: ["a"] },
      },
      output: envelope('Saved skill "v5-x".', "mcp__openclaude-memory__skill_save"),
      _completed: true,
    });
    expect(d.name).toBe("mcp__openclaude-memory__skill_save");
    expect(d.input).toEqual({ name: "v5-x", description: "d", body: "# b", tags: ["a"] });
    expect(d.tool.output).toBe('Saved skill "v5-x".');
    expect(d.tool.toolName).toBe("mcp__openclaude-memory__skill_save");
    const meta = resolveToolMeta(d.name, d.input);
    expect(meta.label).toBe("保存技能");
  });

  test("ExecuteExtraTool 失败:error 文本原样保留,error 标志不丢", () => {
    const d = normalizeToolForDisplay({
      toolName: "ExecuteExtraTool",
      inputJson: { tool_name: "mcp__openclaude-memory__skill_save", params: { name: "x", content: "c" } },
      output: "error: Cannot read properties of undefined (reading 'trim')",
      error: true,
      _completed: true,
    });
    expect(d.name).toBe("mcp__openclaude-memory__skill_save");
    expect(d.tool.output).toBe("error: Cannot read properties of undefined (reading 'trim')");
    expect(d.tool.error).toBe(true);
  });

  test("ExecuteExtraTool 内层为 CCB 内建(TeamCreate)时按内层名走通用卡", () => {
    const d = normalizeToolForDisplay({
      toolName: "ExecuteExtraTool",
      inputJson: { tool_name: "TeamCreate", params: { team_name: "review" } },
      output: envelope("Team created", "TeamCreate"),
      _completed: true,
    });
    expect(d.name).toBe("TeamCreate");
    expect(d.input).toEqual({ team_name: "review" });
    expect(d.tool.output).toBe("Team created");
  });

  test("ExecuteExtraTool 流式尚无 tool_name 时保留包装名(调用工具),不 dump 半截 params", () => {
    const d = normalizeToolForDisplay({
      toolName: "ExecuteExtraTool",
      partialJson: '{"params": {"na',
      _partial: true,
    });
    expect(d.name).toBe("ExecuteExtraTool");
    expect(resolveToolMeta(d.name, d.input).label).toBe("调用工具");
  });

  test("ExecuteExtraTool 运行中(output 缺省)不伪造输出", () => {
    const d = normalizeToolForDisplay({
      toolName: "ExecuteExtraTool",
      inputJson: { tool_name: "mcp__openclaude-memory__delegate_task", params: { agentId: "auditor", goal: "g" } },
    });
    expect(d.name).toBe("mcp__openclaude-memory__delegate_task");
    expect(d.tool.output == null).toBe(true);
  });

  test("SearchExtraTools:查找工具 meta,摘要剥 select: 前缀", () => {
    expect(resolveToolMeta("SearchExtraTools", { query: "x" }).label).toBe("查找工具");
    expect(toolSummary("SearchExtraTools", { query: "select:mcp__openclaude-memory__skill_view" })).toBe(
      "mcp__openclaude-memory__skill_view",
    );
    expect(toolSummary("ExecuteExtraTool", { tool_name: "TeamCreate" })).toBe("TeamCreate");
  });
});

describe("humanStepTitle（UI-3 过程步骤的人话标题）", () => {
  test("文件类只留文件名，命令只说「运行命令」，等待委派不带任务 ID", () => {
    expect(humanStepTitle("Read", { file_path: "/home/agent/work/周会记录.txt" })).toBe("读取 周会记录.txt");
    expect(humanStepTitle("Edit", { file_path: "src/app/timer.ts" })).toBe("修改 timer.ts");
    expect(humanStepTitle("Write", { file_path: "/w/纪要.docx", content: "x" })).toBe("写入 纪要.docx");
    expect(humanStepTitle("Bash", { command: "python - <<'PY'\nprint(1)\nPY" })).toBe("运行命令");
    expect(humanStepTitle("Bash", { command: "oc-memory delegate-wait dlgjob-mvon5yk2-7398486c106a" })).toBe("等待子任务完成");
    expect(humanStepTitle("Grep", { pattern: "foo.*bar" })).toBe("搜索内容");
  });
  test("技能 ID、蛇形操作名、--help 不进标题；网址只留域名；人话对象保留", () => {
    expect(humanStepTitle("mcp__openclaude-memory__skill_view", { name: "coding-suite" })).toBe("查看技能");
    expect(humanStepTitle("mcp__browser__browser_navigate", { url: "https://www.example.com/a?b=1" })).toBe("打开网页 example.com");
    expect(humanStepTitle("WebSearch", { query: "东京 商务酒店" })).toBe('网页搜索 "东京 商务酒店"');
    expect(humanStepTitle("some_raw_tool", {})).toBe("调用工具");
  });
  test("oc_bash 支持后台续管动作标签、内嵌 oc-* CLI 识别与宿主样板摘要清洗(OCV5-1023)", () => {
    expect(resolveToolMeta("mcp__openclaude-memory__oc_bash", { job_id: "ocb-1", action: "wait" }).label).toBe("等待后台命令");
    expect(resolveToolMeta("mcp__openclaude-memory__oc_bash", { job_id: "ocb-1", action: "status" }).label).toBe("查看后台命令");
    expect(resolveToolMeta("mcp__openclaude-memory__oc_bash", { job_id: "ocb-1", action: "kill" }).label).toBe("终止后台命令");
    expect(toolSummary("mcp__openclaude-memory__oc_bash", { job_id: "ocb-1", action: "wait" })).toBe("");
    expect(
      resolveToolMeta("mcp__openclaude-memory__oc_bash", { command: "oc-web extract https://example.com/doc" }).label,
    ).toBe("提取网页内容");
    expect(
      toolSummary("mcp__openclaude-memory__oc_bash", {
        command: "set -euo pipefail\nenv HOME=/home/agent /home/agent/.local/bin/host 'docker ps'",
      }),
    ).toBe("宿主机 · 查看容器状态");
  });
});
