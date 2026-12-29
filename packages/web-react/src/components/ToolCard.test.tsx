import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { setDeveloperModeEnabled } from "../lib/developerMode";
import { MediaSignProvider } from "./chat/media";
import { ToolCard } from "./ToolCard";
import { preloadToolBody } from "./tool/lazyToolBody";
import { loadBeforeAll } from "../test/moduleLoad";

// These tests assert expanded tool bodies synchronously, so the lazy chunk must be loaded first.
loadBeforeAll(preloadToolBody);

afterEach(() => {
  cleanup();
  setDeveloperModeEnabled(false);
});

describe("ToolCard 二级分派 + 状态 (P5)", () => {
  test("带 task_ids 的 TaskOutput 标签是等待输出", () => {
    render(
      <ToolCard
        message={{
          toolName: "TaskOutput",
          inputJson: { task_ids: ["call-7fc87448-146b-411e-973e-a9271d19fe32-63"], description: "" },
          _completed: false,
        }}
      />,
    );
    expect(screen.getByText("等待输出")).toBeInTheDocument();
    expect(screen.queryByText("子任务结果")).toBeNull();
    expect(screen.getByText(/等待后台命令/)).toBeInTheDocument();
  });

  test("Bash 运行中：非开发者模式默认折叠保留一行进度，开发者模式默认展开终端命令", () => {
    const { container } = render(
      <ToolCard message={{ toolName: "Bash", inputJson: { command: "ls -la" }, _completed: false }} />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
    // 非开发者模式下底层 Bash 运行中默认折叠，仅保留表头摘要
    expect(screen.getAllByText("ls -la")).toHaveLength(1);
    expect(screen.getByTitle("ls -la")).toHaveClass("truncate");
    // 点击表头可按需展开
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    expect(screen.getByText("查看终端命令与输出")).toBeInTheDocument();

    cleanup();
    setDeveloperModeEnabled(true);
    render(
      <ToolCard message={{ toolName: "Bash", inputJson: { command: "ls -la" }, _completed: false }} />,
    );
    // 开发者模式下运行中默认展开，命令出现两处：header 摘要 + 展开体终端行
    expect(screen.getAllByText("ls -la")).toHaveLength(2);
  });

  test("被中断 turn 的未完成历史子任务显示已取消，不再伪装运行中", () => {
    const { container } = render(
      <ToolCard
        message={{
          toolName: "Agent",
          inputJson: { description: "调研登录流程" },
          _completed: false,
          _timelineRecord: true,
          _dispatchOutcome: "interrupted",
        }}
      />,
    );

    expect(screen.getByText("已取消")).toBeInTheDocument();
    expect(screen.queryByText("运行中")).not.toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
  });

  test("实时未完成子任务没有历史终态证据时仍显示运行中", () => {
    const { container } = render(
      <ToolCard
        message={{ toolName: "Agent", inputJson: { description: "调研登录流程" }, _completed: false }}
      />,
    );

    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.queryByText("已取消")).not.toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
  });

  test("被中断 turn 中已经完成的历史子任务仍显示完成", () => {
    const { container } = render(
      <ToolCard
        message={{
          toolName: "Agent",
          inputJson: { description: "调研登录流程" },
          _completed: true,
          _timelineRecord: true,
          _dispatchOutcome: "interrupted",
        }}
      />,
    );

    expect(screen.getByText("完成")).toBeInTheDocument();
    expect(screen.queryByText("已取消")).not.toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
  });

  test("涉及 token 的工具卡用紧凑数字实时替换自己的调用消耗", () => {
    const message = {
      toolName: "Bash",
      inputJson: { command: "sleep 1" },
      _completed: false,
    };
    const { rerender } = render(
      <ToolCard message={message} tokenUsage={{ totalTokens: 128, callId: "ccb-1" }} />,
    );
    expect(screen.getByText("128")).toBeInTheDocument();

    rerender(<ToolCard message={message} tokenUsage={{ totalTokens: 2048, callId: "ccb-1" }} />);
    expect(screen.getByText("2.05k")).toBeInTheDocument();
    expect(screen.queryByText("128")).not.toBeInTheDocument();
  });

  test("同一次模型调用产出多张卡时明确显示共享 token，不伪造均分", () => {
    render(
      <ToolCard
        message={{ toolName: "Bash", inputJson: { command: "pwd" }, _completed: true }}
        tokenUsage={{ totalTokens: 123_456, callId: "ccb-2", shared: true }}
      />,
    );
    expect(screen.getByText("共123k")).toBeInTheDocument();
    expect(screen.getByLabelText("同一次模型调用由多张卡片共享，共 123,456 token")).toBeInTheDocument();
  });

  test("Read 卡剥掉 vitest ANSI，展开后只见正文不见 [33m", () => {
    const output =
      "     \u001b[33m\u001b[2m✓\u001b[22m\u001b[39m 保留未就绪 Agent 供用户理解状态，但禁止选择执行 \u001b[33m 581\u001b[2mms\u001b[22m\u001b[39m\n \u001b[32m✓\u001b[39m src/components/GoalDialog.test.tsx \u001b[2m(\u001b[22m\u001b[2m3 tests\u001b[22m\u001b[2m)\u001b[22m\u001b[33m 1970\u001b[2mms\u001b[22m\u001b[39m";
    render(
      <ToolCard
        message={{
          toolName: "Read",
          inputJson: { file_path: "/home/agent/.openclaude/workspace/sessions/webmt9/out.log" },
          output,
          _completed: true,
        }}
      />,
    );
    // 表头可及名 = 标签 + 摘要 + 状态(aria-labelledby,T-22),不再是覆盖一切的「展开读取文件详情」。
    fireEvent.click(screen.getByRole("button", { name: /读取文件 …\/sessions\/webmt9\/out\.log 完成/ }));
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("保留未就绪 Agent");
    expect(pre?.textContent).toContain("GoalDialog.test.tsx");
    expect(pre?.textContent).toContain("1970ms");
    expect(pre?.textContent).not.toMatch(/\[33m|\[2m|\[22m|\[39m|\[32m/);
  });

  test("Bash heredoc 纯写文件：普通模式收起原始命令，开发者模式直出原始命令", () => {
    const command = "mkdir -p packages/web-react/src && cat > packages/web-react/src/demo.ts <<'EOF'\nexport const x = 1;\nEOF";
    render(<ToolCard message={{ toolName: "Bash", inputJson: { command }, _completed: true, output: "ok" }} />);
    expect(screen.getByText("写入文件")).toBeInTheDocument();
    expect(screen.getByText("…/web-react/src/demo.ts")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("已写入 1 个文件")).toBeInTheDocument();
    expect(screen.getByText("查看原始终端命令")).toBeInTheDocument();

    cleanup();
    setDeveloperModeEnabled(true);
    render(<ToolCard message={{ toolName: "Bash", inputJson: { command }, _completed: true, output: "ok" }} />);
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("原始终端命令")).toBeInTheDocument();
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("$ mkdir -p packages/web-react/src");
    expect(pre?.textContent).toContain("export const x = 1;");
    expect(pre?.textContent).toContain("ok");
  });

  test("Bash heredoc 原始命令不截断，长文件内容也可审计", () => {
    const marker = "TAIL_MARKER_SHOULD_STAY_VISIBLE";
    const command = `cat > big.txt <<'EOF'\n${"x".repeat(2200)}\n${marker}\nEOF`;
    render(<ToolCard message={{ toolName: "Bash", inputJson: { command }, _completed: true }} />);
    fireEvent.click(screen.getByRole("button"));
    expect(document.querySelector("pre")?.textContent).toContain(marker);
  });

  test("超长通用结果:可「展开全部」+ 分段「继续显示」直至完整内容(F4)", () => {
    const marker = "EXACT_TOOL_OUTPUT_FINAL_MARKER";
    const output = `${"x".repeat(270_000)}${marker}`;
    render(
      <ToolCard
        message={{ toolName: "custom_hardcap_probe", inputJson: { value: "long" }, output, _completed: true }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /custom_hardcap_probe/ }));
    // 默认截断,尾部 marker 不可见
    expect(document.body.textContent).not.toContain(marker);
    // 展开全部 → 首屏 256KB,仍有剩余 → 继续显示 → 完整内容可达
    fireEvent.click(screen.getByRole("button", { name: /展开全部/ }));
    expect(document.body.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: /继续显示/ }));
    expect(document.body.textContent).toContain(marker);
    // 可再收起
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(document.body.textContent).not.toContain(marker);
    expect(screen.queryByText("查看原始完整记录")).not.toBeInTheDocument();
  });

  test("结构化 tool_result 的附加字段不生成结果详情入口", () => {
    render(
      <ToolCard
        message={{
          toolName: "custom_structured_result",
          inputJson: { query: "test" },
          output: "text fallback",
          outputJson: { future_field: { marker: "EXACT_STRUCTURED_MARKER" } },
          _completed: true,
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByRole("button", { name: "结果详情" })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("EXACT_STRUCTURED_MARKER");
    expect(screen.queryByText("查看原始完整记录")).not.toBeInTheDocument();
  });

  test("Bash heredoc 失败：错误走人话与技术详情，非纯写命令不误标", () => {
    const command = "cat > a.ts <<'EOF'\ncontent\nEOF";
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command },
          _completed: true,
          error: true,
          output: "Permission denied",
        }}
      />,
    );
    expect(screen.getByText("写入文件")).toBeInTheDocument();
    expect(screen.getByText("未成功")).toBeInTheDocument();
    expect(screen.queryByText("失败")).not.toBeInTheDocument();
    expect(screen.getByText("写入文件未成功，请稍后重试")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /技术详情/ })).toBeInTheDocument();
    cleanup();

    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: `${command}\nnpm test` },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
  });

  test("完成态：✓ 无 spinner，默认折叠，点击展开 Edit diff", () => {
    const { container } = render(
      <ToolCard
        message={{
          toolName: "Edit",
          inputJson: { file_path: "/x/y.ts", old_string: "foo", new_string: "bar" },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("编辑文件")).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
    // 默认折叠 → diff 不可见
    expect(screen.queryByText("foo")).not.toBeInTheDocument();
    // 展开:行级 diff(F2)—— 符号、内容、行号分列渲染
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("foo")).toBeInTheDocument();
    expect(screen.getByText("bar")).toBeInTheDocument();
    expect(screen.getByText("-")).toBeInTheDocument();
    expect(screen.getByText("+")).toBeInTheDocument();
  });

  test("行级 diff:未变行渲染为上下文行,不再整段刷红刷绿(F2)", () => {
    render(
      <ToolCard
        message={{
          toolName: "Edit",
          inputJson: {
            file_path: "/x/y.ts",
            old_string: "keep\nold-line\nkeep2",
            new_string: "keep\nnew-line\nkeep2",
          },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    // 未变行是上下文(无 bg 着色),变化行分别标红/绿(OCV5-838 词级高亮会拆 span,按行 textContent 匹配)
    const ctx = screen.getByText("keep").closest("div");
    expect(ctx?.className).not.toContain("oc-diff-del");
    expect(ctx?.className).not.toContain("oc-diff-add");
    const diffRows = Array.from(ctx?.parentElement?.children ?? []);
    const oldRow = diffRows.find((el) => el.textContent?.includes("old-line"));
    const newRow = diffRows.find((el) => el.textContent?.includes("new-line"));
    expect(oldRow?.className).toContain("oc-diff-del");
    expect(newRow?.className).toContain("oc-diff-add");
    // 行号:上下文行同时有旧/新行号
    const row = screen.getByText("keep").closest("div");
    expect(row?.textContent).toContain("1");
  });

  test("流式 partialJson 驱动 Edit diff 边流边渲（new_string 半截）", () => {
    // 运行中 + 仅 partialJson：file_path/old_string 完整，new_string 正在键入
    render(
      <ToolCard
        message={{
          toolName: "Edit",
          partialJson: '{"file_path":"/a.ts","old_string":"foo","new_string":"ba',
          _partial: true,
          _completed: false,
        }}
      />,
    );
    // 运行中默认展开
    expect(screen.getByText("foo")).toBeInTheDocument();
    expect(screen.getByText("ba")).toBeInTheDocument();
  });

  test("错误态：「未成功」徽标 + 淡危险边框 + 默认展开 + 表头错误首行(F1)", () => {
    const { container } = render(
      <ToolCard
        message={{ toolName: "Write", inputJson: { file_path: "/a" }, error: true, _completed: true, output: "denied" }}
      />,
    );
    expect(screen.getByText("未成功")).toBeInTheDocument();
    expect(screen.queryByText("失败")).not.toBeInTheDocument();
    expect(container.querySelector(".oc-card-danger-subtle")).toBeInTheDocument();
    // 非开发者模式：主文案人话化，原文收入折叠技术详情
    expect(screen.getAllByText("操作未成功").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByTestId("error-tech-details")).toHaveTextContent("denied");

    cleanup();
    setDeveloperModeEnabled(true);
    render(
      <ToolCard
        message={{ toolName: "Write", inputJson: { file_path: "/a" }, error: true, _completed: true, output: "denied" }}
      />,
    );
    expect(screen.getAllByText("denied").length).toBeGreaterThanOrEqual(2);
  });

  test("TodoWrite 勾选列表 + done/total 摘要", () => {
    render(
      <ToolCard
        message={{
          toolName: "TodoWrite",
          inputJson: {
            todos: [
              { content: "任务A", status: "completed" },
              { content: "任务B", status: "pending" },
            ],
          },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("任务A")).toBeInTheDocument();
    expect(screen.getByText("任务B")).toBeInTheDocument();
  });

  test("MCP browser_navigate：标签 + 浏览器卡地址栏链接", () => {
    render(
      <ToolCard
        message={{
          toolName: "mcp__browser__browser_navigate",
          inputJson: { url: "https://example.com" },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("打开网页")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    const link = screen.getByTestId("browser-address");
    expect(link).toHaveAttribute("href", "https://example.com");
    expect(link).toHaveTextContent("example.com");
  });

  test("未知 MCP server → generic kv-list 兜底", () => {
    render(
      <ToolCard
        message={{ toolName: "mcp__unknown__do_thing", inputJson: { foo: "bar" }, _completed: true }}
      />,
    );
    // humanize(op) 标签
    expect(screen.getByText("do thing")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("foo")).toBeInTheDocument();
    expect(screen.getByText("bar")).toBeInTheDocument();
  });

  test("无 input/output 时不制造空详情入口(表头也不渲染成 button,L5)", () => {
    render(<ToolCard message={{ toolName: "Read", _completed: true }} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByText("查看原始完整记录")).not.toBeInTheDocument();
    expect(screen.getByText("读取文件")).toBeInTheDocument();
  });

  test("agent-group 子块（ChildBlock 形态）复用本组件渲染", () => {
    // ChildBlock 结构兼容 ToolLike：toolName/inputJson/_completed/output
    render(
      <ToolCard
        message={{ toolName: "Bash", inputJson: { command: "pwd" }, _completed: true, output: "/home" }}
      />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
    // 命令在表头摘要（唯一精确匹配的元素）
    expect(screen.getByText("pwd")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    // 展开体为**单一终端块**（$ 命令 + 输出合一，不再命令一框/输出一框的嵌套方框）
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("$ pwd");
    expect(pre?.textContent).toContain("/home");
  });

  test("AI 市场调用使用统一外壳、动作化标题与渐进结果列表", () => {
    const results = Array.from({ length: 10 }, (_, index) => ({
      slug: `skill-${index + 1}`,
      name: `能力 ${index + 1}`,
      kind: "skill",
      description: `能力说明 ${index + 1}`,
    }));
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-market search design" },
          output: JSON.stringify(results),
          _completed: true,
        }}
      />,
    );
    // L5:表头按钮的可及名是 aria-label「展开{工具}详情」
    const header = screen.getByRole("button", { name: /搜索 AI 市场/ });
    const card = header.closest("div.overflow-hidden.rounded-md");
    expect(card).toBeTruthy();
    expect(card).toHaveClass("rounded-md");
    expect(header).toHaveClass("px-3", "py-2");
    fireEvent.click(header);
    expect(card?.querySelector(".border-t")).toHaveClass("px-3", "py-2");
    expect(screen.getByText("能力 1")).toBeInTheDocument();
    expect(screen.queryByText("能力 9")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /查看更多/ }));
    expect(screen.getByText("能力 10")).toBeInTheDocument();
    expect(screen.queryByText("查看原始完整记录")).not.toBeInTheDocument();
  });

  test("浏览器调用使用统一状态与友好动作正文", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-browser click e12" },
          output: "Clicked element e12",
          _completed: true,
        }}
      />,
    );
    const header = screen.getByRole("button", { name: /点击页面/ });
    const card = header.closest("div.overflow-hidden.rounded-md");
    expect(card).toBeTruthy();
    expect(card).toHaveClass("rounded-md");
    expect(header).toHaveClass("px-3", "py-2");
    fireEvent.click(header);
    expect(screen.getAllByText("点击页面").length).toBeGreaterThanOrEqual(1);
    // 浏览器卡的动作序列:动作 + 目标元素。
    expect(screen.getByTestId("browser-actions")).toHaveTextContent("点击e12");
    expect(screen.queryByText(/oc-browser click/)).not.toBeInTheDocument();
  });

  test("网页反爬阻断显示受阻而非绿色完成，并默认展开原因", () => {
    const { container } = render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-web extract https://blocked.example" },
          output: "oc-web: blocked: Cloudflare challenge",
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("受阻")).toBeInTheDocument();
    expect(screen.getByText("站点阻止了自动内容提取")).toBeInTheDocument();
    expect(screen.getByText(/Cloudflare 访问保护/)).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
    expect(screen.queryByText("查看原始完整记录")).not.toBeInTheDocument();
  });

  test("Cursor shell 信封 exitCode 非 0 显示未成功，不走绿色完成", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-memory delegate --help" },
          output: JSON.stringify({
            success: {
              command: "oc-memory delegate --help",
              exitCode: 1,
              stdout: "",
              stderr: 'oc-memory: delegate requires --goal "<text>"',
            },
            isBackground: false,
          }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("未成功")).toBeInTheDocument();
    expect(screen.queryByText("完成")).not.toBeInTheDocument();
  });

  test("oc-cursor 成功日志前缀 + exitCode 0 显示完成，不标未成功", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "true" },
          output: JSON.stringify({
            success: {
              command: "true",
              exitCode: 0,
              stdout: "",
              stderr: "oc-cursor: using Cursor credential slot 2/3",
            },
            isBackground: false,
          }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("完成")).toBeInTheDocument();
    expect(screen.queryByText("未成功")).not.toBeInTheDocument();
    expect(screen.queryByText("失败")).not.toBeInTheDocument();
  });

  test("Codex MCP skill_search 解包为记忆工具卡，不展示 wrapper JSON", () => {
    const started = {
      type: "mcpToolCall",
      id: "call_skill",
      server: "openclaude_memory",
      tool: "skill_search",
      status: "inProgress",
      arguments: { query: "literature-search", limit: 5 },
      pluginId: null,
      result: null,
      error: null,
      durationMs: null,
    };
    const completed = {
      ...started,
      status: "completed",
      result: {
        content: [{ type: "text", text: "Found 1 matching skill(s):\n\n### literature-search" }],
        structuredContent: null,
        _meta: null,
      },
      durationMs: 87,
    };
    render(
      <ToolCard
        message={{
          toolName: "codex:mcpToolCall",
          inputJson: started,
          inputPreview: JSON.stringify(started),
          output: JSON.stringify(completed),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("技能检索")).toBeInTheDocument();
    expect(screen.getByText("literature-search")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    // skill_search 命中富卡:汇总行 + 技能卡(不再裸 query KV / 原始 Found 文本)。
    expect(screen.getByText("找到 1 个相关技能")).toBeInTheDocument();
    expect(screen.getAllByText("literature-search").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("codex:mcpToolCall");
    expect(text).not.toContain("mcpToolCall");
    expect(text).not.toContain("pluginId");
    expect(text).not.toContain("structuredContent");
  });

  test("Codex wrapper 的附加持久化字段不生成结果详情入口", () => {
    const started = {
      type: "mcpToolCall",
      id: "call_future",
      server: "openclaude_memory",
      tool: "skill_search",
      status: "inProgress",
      arguments: { query: "browser", futureArgument: "FUTURE_INPUT_MARKER" },
    };
    const completed = {
      ...started,
      status: "completed",
      result: { content: [{ type: "text", text: "Found 0 matching skill(s)" }] },
      futureResult: { marker: "FUTURE_OUTPUT_MARKER" },
    };
    render(
      <ToolCard
        message={{
          toolName: "codex:mcpToolCall",
          inputJson: started,
          output: JSON.stringify(completed),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /技能检索/ }));
    expect(document.body.textContent).not.toContain("FUTURE_OUTPUT_MARKER");
    // Input remains part of the semantic tool body; only the generic result
    // disclosure (and its raw future output fields) is removed.
    expect(document.body.textContent).toContain("FUTURE_INPUT_MARKER");
    expect(screen.queryByRole("button", { name: "结果详情" })).not.toBeInTheDocument();
  });

  test("Codex dynamic oc-* wrapper 不生成结果详情且不泄漏 shell 命令", () => {
    const secretCommand = "oc-market search design --secret never-show";
    const started = {
      type: "dynamicToolCall",
      id: "dynamic_oc",
      name: "Bash",
      status: "inProgress",
      arguments: { command: secretCommand },
    };
    const completed = {
      ...started,
      status: "completed",
      result: { content: [{ type: "text", text: "[]" }] },
      futureResult: { marker: "SAFE_FUTURE_MARKER" },
    };
    render(
      <ToolCard
        message={{
          toolName: "codex:dynamicToolCall",
          inputJson: started,
          output: JSON.stringify(completed),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /搜索 AI 市场/ }));
    expect(screen.queryByRole("button", { name: "结果详情" })).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("SAFE_FUTURE_MARKER");
    expect(document.body.textContent).not.toContain(secretCommand);
    expect(document.body.textContent).not.toContain("never-show");
  });

  test("Codex MCP failed web-context 显示友好标签、参数与错误文本", () => {
    const started = {
      type: "mcpToolCall",
      id: "call_web",
      server: "web-context",
      tool: "web_context_extract_url",
      status: "inProgress",
      arguments: { url: "https://example.com", max_chars: 2000 },
    };
    const failed = {
      ...started,
      status: "failed",
      result: { content: [{ type: "text", text: '{ "ok": false, "error": "Invalid IP address: undefined" }' }] },
      durationMs: 352,
    };
    render(
      <ToolCard
        message={{
          toolName: "codex:mcpToolCall",
          inputJson: started,
          output: JSON.stringify(failed),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("网页提取")).toBeInTheDocument();
    expect(screen.getByText("未成功")).toBeInTheDocument();
    // F1:未成功默认展开,参数与错误文本免点击可见(参数键走中文标签表,T-27)
    expect(screen.getByText("地址")).toBeInTheDocument();
    expect(screen.getByText("最大字数")).toBeInTheDocument();
    expect(screen.getAllByText("https://example.com").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(/Invalid IP address/).length).toBeGreaterThanOrEqual(1);
  });

  test("Codex MCP 运行中只展示 args，不展示空 result wrapper", () => {
    const started = {
      type: "mcpToolCall",
      id: "call_running",
      server: "openclaude_memory",
      tool: "skill_search",
      status: "inProgress",
      arguments: { query: "browser" },
      pluginId: null,
      result: null,
    };
    const { container } = render(
      <ToolCard message={{ toolName: "codex:mcpToolCall", inputJson: started, _completed: false }} />,
    );
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
    expect(screen.getByText("技能检索")).toBeInTheDocument();
    expect(screen.getAllByText("browser").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("pluginId");
    expect(text).not.toContain("result");
  });

  test("Codex webSearch（含旧 Codex 前缀）复用 WebSearch 卡", () => {
    const completed = { type: "webSearch", id: "ws", action: "search", query: "OpenClaude v5", results: 3 };
    render(
      <ToolCard
        message={{
          toolName: "Codex:webSearch",
          inputJson: { type: "webSearch", id: "ws", action: "search", query: "OpenClaude v5" },
          output: JSON.stringify(completed),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("网页搜索")).toBeInTheDocument();
    // 折叠摘要只放查询词(动词由标签承担,T-26);展开后仍须保留完整查询和结果数。
    expect(screen.getByText('"OpenClaude v5"')).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /网页搜索/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("OpenClaude v5")).toBeInTheDocument();
    expect(screen.getByText("结果数")).toBeInTheDocument();
    expect(screen.getByText("3")).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("结果数")).not.toBeInTheDocument();
  });

  test("Codex plan/todo_list 复用 TodoWrite 列表", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:plan",
          inputJson: {
            type: "plan",
            steps: [
              { text: "调研工具形态", status: "pending" },
              { text: "实现适配", status: "pending" },
            ],
          },
          output: JSON.stringify({
            type: "todo_list",
            items: [
              { text: "调研工具形态", completed: true },
              { text: "实现适配", completed: true },
            ],
          }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("任务列表")).toBeInTheDocument();
    expect(screen.getByText("2/2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("调研工具形态")).toBeInTheDocument();
    expect(screen.getByText("实现适配")).toBeInTheDocument();
  });

  test("Codex 取消态 → 中性「已取消」徽标,不显示红色失败、不转圈", () => {
    const item = {
      type: "mcpToolCall",
      id: "call_cancel",
      server: "openclaude_memory",
      tool: "skill_search",
      status: "cancelled",
      arguments: { query: "x" },
    };
    const { container } = render(
      <ToolCard
        message={{
          toolName: "codex:mcpToolCall",
          inputJson: item,
          output: JSON.stringify(item),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("已取消")).toBeInTheDocument();
    expect(screen.queryByText("失败")).toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  test("Codex 取消态在未标 _completed 时也不当运行中(不转圈)", () => {
    const item = {
      type: "mcpToolCall",
      id: "call_cancel2",
      server: "openclaude_memory",
      tool: "skill_search",
      status: "cancelled",
      arguments: { query: "y" },
    };
    const { container } = render(
      <ToolCard
        message={{ toolName: "codex:mcpToolCall", inputJson: item, output: JSON.stringify(item), _completed: false }}
      />,
    );
    expect(screen.getByText("已取消")).toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  test("Codex image/context 简单 item 不 raw dump id/type wrapper", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:imageView",
          inputJson: { type: "imageView", id: "img1", path: "/home/agent/.openclaude/uploads/a.png" },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("查看图片")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByText("…/.openclaude/uploads/a.png").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("imageView");
    expect(text).not.toContain("img1");
  });

  test("Codex imageGeneration 运行中显示友好等待态，不展示 raw status wrapper", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:imageGeneration",
          inputJson: {
            type: "imageGeneration",
            id: "ig_running",
            status: "in_progress",
            revisedPrompt: null,
            result: "",
          },
          _completed: false,
        }}
      />,
    );
    expect(screen.getByText("生成图片")).toBeInTheDocument();
    expect(screen.getByText("图片生成中，通常需要几十秒，请稍候…")).toBeInTheDocument();
    const text = document.body.textContent || "";
    expect(text).not.toContain("in_progress");
    expect(text).not.toContain("ig_running");
    expect(text).not.toContain("imageGeneration");
  });

  test("Codex imageGeneration 完成后显示生成结果，不保留 status in_progress", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:imageGeneration",
          inputJson: {
            type: "imageGeneration",
            id: "ig_done",
            status: "in_progress",
            revisedPrompt: null,
            result: "",
          },
          output:
            "imageGeneration → /home/agent/.codex/generated_images/thread/ig_done.png",
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("生成图片")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("图片已生成")).toBeInTheDocument();
    expect(screen.getByText("…/generated_images/thread/ig_done.png")).toBeInTheDocument();
    const text = document.body.textContent || "";
    expect(text).not.toContain("in_progress");
    expect(text).not.toContain("imageGeneration →");
  });

  test("Codex imageGeneration 失败仍展示错误输出", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:imageGeneration",
          inputJson: { type: "imageGeneration", id: "ig_error", status: "failed" },
          output: "imageGeneration failed: quota exceeded",
          error: true,
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("生成图片")).toBeInTheDocument();
    expect(screen.getByText("未成功")).toBeInTheDocument();
    // F1:未成功默认展开,错误输出免点击可见(表头首行 + 展开体至少各一处)
    expect(screen.getAllByText(/imageGeneration failed: quota exceeded/).length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("ig_error");
  });

  test("Codex clock.sleep 显示预计休眠时间，提前唤醒和中断后不再显示休眠中", () => {
    const message = { toolName: "codex:sleep", inputJson: { type: "sleep", id: "sleep-private", durationMs: 300000 } };
    const { rerender } = render(<ToolCard message={{ ...message, _completed: false }} />);
    expect(screen.getByText("休眠中")).toBeInTheDocument();
    expect(screen.getByText("预计 5 分")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("sleep-private");
    rerender(<ToolCard message={{ ...message, output: "休眠已结束", _completed: true }} />);
    expect(screen.queryByText("休眠中")).toBeNull();
    expect(screen.queryByText("预计 5 分")).toBeNull();
    expect(screen.getByText("休眠已结束")).toBeInTheDocument();
    rerender(<ToolCard message={{ ...message, _timelineRecord: true, _dispatchOutcome: "interrupted" }} />);
    expect(screen.queryByText("休眠中")).toBeNull();
    expect(screen.getByText("已取消")).toBeInTheDocument();
  });

  test("Codex contextCompaction 合并 completed-only 字段", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:contextCompaction",
          inputJson: { type: "contextCompaction", id: "ctx1" },
          output: JSON.stringify({
            type: "contextCompaction",
            id: "ctx1",
            tokensBefore: 12000,
            tokensAfter: 7000,
            note: "已压缩",
          }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("压缩上下文")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    // 键中文化 + 数字千分位(T-27)
    expect(screen.getByText("压缩前 token")).toBeInTheDocument();
    expect(screen.getByText("12,000")).toBeInTheDocument();
    expect(screen.getByText("压缩后 token")).toBeInTheDocument();
    expect(screen.getByText("7,000")).toBeInTheDocument();
    expect(screen.getByText("已压缩")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("tokens before");
  });

  test("Codex dynamicToolCall builtin 复用原生 Bash body", () => {
    const started = {
      type: "dynamicToolCall",
      id: "dyn1",
      name: "Bash",
      status: "inProgress",
      arguments: { command: "pwd" },
    };
    const completed = {
      ...started,
      status: "completed",
      result: { content: [{ type: "text", text: "/home/agent" }] },
    };
    render(
      <ToolCard
        message={{
          toolName: "codex:dynamicToolCall",
          inputJson: started,
          output: JSON.stringify(completed),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("$ pwd");
    expect(pre?.textContent).toContain("/home/agent");
  });

  test("openclaude-memory list_reminders 渲染为友好的定时任务列表", () => {
    const started = {
      type: "mcpToolCall",
      id: "call_cron",
      server: "openclaude_memory",
      tool: "list_reminders",
      status: "inProgress",
      arguments: {},
    };
    const text = [
      "共 3 个定时提醒/任务:",
      "- **daily-reflection** (ID: `daily-reflection`) — `17 3 * * *` · 重复 · 启用中 · 仅记录 · 下次 2026-07-04T19:17:00.000Z",
      "- **weekly-curation** (ID: `weekly-curation`) — `31 4 * * 0` · 重复 · 启用中 · 仅记录 · 下次 2026-07-04T20:31:00.000Z",
      "- **Quick skill extraction pass** (ID: `skill-check`) — `47 */6 * * *` · 重复 · 已停用 · 推送对话",
    ].join("\n");
    render(
      <ToolCard
        message={{
          toolName: "codex:mcpToolCall",
          inputJson: started,
          output: JSON.stringify({ ...started, status: "completed", result: { content: [{ type: "text", text }] } }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("定时任务列表")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("当前共有 3 个定时任务")).toBeInTheDocument();
    expect(screen.getAllByText("daily-reflection").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("weekly-curation").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Quick skill extraction pass")).toBeInTheDocument();
    // 普通模式隐藏内部 ID 与原始 Cron
    expect(screen.queryByText("skill-check")).not.toBeInTheDocument();
    expect(screen.queryByText("17 3 * * *")).not.toBeInTheDocument();
    expect(document.body.textContent || "").not.toContain("- **daily-reflection**");
  });

  test("openclaude-memory list_reminders 空列表显示空状态", () => {
    render(
      <ToolCard
        message={{
          toolName: "mcp__openclaude-memory__list_reminders",
          inputJson: {},
          output: "当前没有任何定时提醒/任务。可用 create_reminder 创建。",
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("还没有定时任务")).toBeInTheDocument();
    expect(screen.getByText(/每天 9 点提醒我/)).toBeInTheDocument();
  });

  test("openclaude-memory list_reminders 解析失败时保留 raw fallback", () => {
    render(
      <ToolCard
        message={{
          toolName: "mcp__openclaude-memory__list_reminders",
          inputJson: {},
          output: "共 2 个定时提醒/任务:\n* bad legacy line",
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByText(/当前共有/)).not.toBeInTheDocument();
    expect(document.querySelector("pre")?.textContent).toContain("bad legacy line");
  });

  test("openclaude-memory list_reminders 一坏行不作废整卡:有效任务出卡 + 坏行附底(不漏任务)", () => {
    render(
      <ToolCard
        message={{
          toolName: "mcp__openclaude-memory__list_reminders",
          inputJson: {},
          output: [
            "共 2 个定时提醒/任务:",
            "- **ok-job** (ID: `ok`) — `0 9 * * *` · 重复 · 启用中 · 推送对话",
            "- malformed reminder line",
          ].join("\n"),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    // 韧性解析:有效任务照常出卡,坏行作 leftover 纯文本附底(不整段回退、不漏任务)。
    expect(screen.getByText("当前共有 2 个定时任务")).toBeInTheDocument();
    expect(screen.getByText("ok-job")).toBeInTheDocument();
    expect(screen.getByText("- malformed reminder line")).toBeInTheDocument();
  });

  test.each([
    [
      "create_reminder",
      { schedule: "bad cron", message: "喝水" },
      "error: 创建提醒失败: bad cron",
      "创建提醒未成功",
      "",
    ],
    [
      "update_reminder",
      { id: "missing", schedule: "0 9 * * *" },
      "error: 任务不存在: missing(用 list_reminders 查 ID)",
      "修改任务未成功",
      "任务信息已更新",
    ],
    [
      "delete_reminder",
      { id: "missing" },
      "error: 任务不存在: missing(用 list_reminders 查 ID)",
      "删除任务未成功",
      "这个任务不会再触发。",
    ],
  ])("openclaude-memory %s 失败时展示人话错误与技术详情而不是成功文案", (op, inputJson, output, title, misleading) => {
    render(
      <ToolCard
        message={{
          toolName: `mcp__openclaude-memory__${op}`,
          inputJson,
          output,
          error: true,
          _completed: true,
        }}
      />,
    );
    expect(screen.getAllByText("未成功").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(title)).toBeInTheDocument();
    const reason = output.replace(/^error:\s*/i, "");
    expect(document.body.textContent || "").toContain(reason);
    expect(document.body.textContent || "").not.toContain("error:");
    if (misleading) expect(document.body.textContent || "").not.toContain(misleading);
  });

  // 注:openclaude-memory `memory` 读/写状态卡已随核心记忆 memdir 化退役(后端 handleMemory
  // 退役 + 前端 §-blob 记忆卡删除),记忆读写现由记忆中心文件列表 + Write/Edit「记忆更新」卡承载;
  // 历史会话里的 memory op 退化为通用 KvList 展示,故此处不再有专属卡断言。

});

describe("codex fileChange(apply_patch)的 Write/Edit 卡", () => {
  const demoPath = "/home/agent/.openclaude/generated/tool-card-demo.txt";

  test("Write(add)→ 显示新文件内容,不再空壳/裸 changes JSON", () => {
    render(
      <ToolCard
        message={{
          toolName: "Write",
          inputJson: {
            file_path: demoPath,
            kind: "add",
            changes: [
              {
                path: demoPath,
                kind: { type: "add" },
                diff: "OpenClaude 工具卡片演示文件\n状态：由受控 apply_patch 调用创建，可安全删除。\n",
              },
            ],
          },
          output: `add: ${demoPath}`,
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("写入文件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("OpenClaude 工具卡片演示文件");
    expect(pre?.textContent).toContain("可安全删除");
    // header 摘要 + 展开体 FileMeta 都显示短路径。
    expect(screen.getAllByText("…/.openclaude/generated/tool-card-demo.txt").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain('"changes"');
    expect(text).not.toContain('{"type":"add"}');
  });

  test("Edit(update)→ unified diff 按行着色(+绿/-红)", () => {
    render(
      <ToolCard
        message={{
          toolName: "Edit",
          inputJson: {
            file_path: "/home/agent/demo.txt",
            kind: "update",
            changes: [
              {
                path: "/home/agent/demo.txt",
                kind: { type: "update" },
                diff: "@@ -1,2 +1,2 @@\n-旧的一行\n+新的一行\n 上下文行",
              },
            ],
          },
          output: "update: /home/agent/demo.txt",
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("编辑文件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    const ctxRow = screen.getByText("上下文行").closest("div");
    const codexDiffRows = Array.from(ctxRow?.parentElement?.children ?? []);
    const delRow = codexDiffRows.find((el) => el.textContent?.includes("旧的一行"));
    const addRow = codexDiffRows.find((el) => el.textContent?.includes("新的一行"));
    expect(delRow?.className).toContain("oc-diff-del");
    expect(delRow?.innerHTML).toContain("text-danger");
    expect(addRow?.className).toContain("oc-diff-add");
    expect(addRow?.innerHTML).toContain("text-success");
    expect(screen.getByText("上下文行")).toBeInTheDocument();
  });

  test("Edit(delete)→ 明确「删除文件」状态行(danger,非绿色成功)", () => {
    render(
      <ToolCard
        message={{
          toolName: "Edit",
          inputJson: {
            file_path: demoPath,
            kind: "delete",
            changes: [{ path: demoPath, kind: { type: "delete" }, diff: "" }],
          },
          output: `delete: ${demoPath}`,
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    const del = screen.getByText("删除文件");
    expect(del.className).toContain("text-danger");
    expect(del.className).not.toContain("text-success");
    // 原始 "delete: /path" output 不再当绿色成功状态行渲染。
    expect(document.body.textContent || "").not.toContain(`delete: ${demoPath}`);
  });

  test("多 changes 逐个显示 path", () => {
    render(
      <ToolCard
        message={{
          toolName: "Edit",
          inputJson: {
            file_path: "/a/1.txt",
            kind: "update",
            changes: [
              { path: "/a/1.txt", kind: { type: "update" }, diff: "-x\n+y" },
              { path: "/a/2.txt", kind: { type: "delete" }, diff: "" },
            ],
          },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByText("/a/1.txt").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("/a/2.txt")).toBeInTheDocument();
    expect(screen.getByText("删除文件")).toBeInTheDocument();
    const ySpan = screen.getByText("y");
    expect(ySpan.closest("div")?.textContent).toContain("+");
    expect(ySpan.closest("div")?.className).toContain("oc-diff-add");
  });

  test("claude 原生 Write(content)行为不变,不误入 codex 分支", () => {
    render(
      <ToolCard
        message={{
          toolName: "Write",
          inputJson: { file_path: "/a/b.ts", content: "export const x = 1;" },
          output: "File created successfully",
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(document.querySelector("pre")?.textContent).toContain("export const x = 1;");
    // 已知英文回执映射中文(T-27)
    expect(screen.getByText("文件已创建")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("File created successfully");
  });
});

describe("codex imageView 缩略图", () => {
  const sign = async (paths: string[]) =>
    Object.fromEntries(paths.map((p) => [p, `/api/media?sig=x&path=${encodeURIComponent(p)}`]));

  test("path 型 imageView → 签名缩略图 + 路径 FileMeta,不裸 JSON", async () => {
    const { container } = render(
      <MediaSignProvider sign={sign}>
        <ToolCard
          message={{
            toolName: "codex:imageView",
            inputJson: { type: "imageView", id: "exec-8f2a", path: "/opt/openclaude/tool-card-example.png" },
            _completed: true,
          }}
        />
      </MediaSignProvider>,
    );
    fireEvent.click(screen.getByRole("button"));
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    expect(container.querySelector("img")?.getAttribute("src")).toContain("/api/media?sig=x");
    expect(screen.getAllByText("…/opt/openclaude/tool-card-example.png").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("exec-8f2a");
    expect(text).not.toContain('"path"');
  });

  test("非法/相对路径不产 img,仍保留路径文本", () => {
    const { container } = render(
      <ToolCard
        message={{
          toolName: "codex:imageView",
          inputJson: { type: "imageView", id: "exec-1", path: "javascript:alert(1)//x.png" },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(container.querySelector("img")).toBeNull();
  });
});

describe("subAgentActivity 卡(含存量孤儿形状)", () => {
  test("存量孤儿(toolName unknown + item 在 output)→ 子代理活动语义卡,不裸 JSON", () => {
    const payload = {
      type: "subAgentActivity",
      id: "call_8xd930hU3Lw7Hrhn0Go32z1M",
      kind: "started",
      agentThreadId: "019f4bd8-c3b8-7112-a7fb-af393bb6fadb",
      agentPath: "/root/tool_card_probe",
    };
    render(
      <ToolCard message={{ toolName: "unknown", inputJson: {}, output: JSON.stringify(payload), _completed: true }} />,
    );
    expect(screen.getByText("子代理活动")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("已启动")).toBeInTheDocument();
    expect(screen.getAllByText("/root/tool_card_probe").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain('"agentThreadId"');
    expect(text).not.toContain("019f4bd8");
    expect(text).not.toContain('{"type":"subAgentActivity"');
    expect(text).not.toContain("call_8xd930hU3Lw7Hrhn0Go32z1M");
  });

  test("kind=completed(直接 codex: 名)→ 已完成", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:subAgentActivity",
          inputJson: {
            type: "subAgentActivity",
            id: "call_x",
            kind: "completed",
            agentThreadId: "th",
            agentPath: "/root/tool_card_probe",
          },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("已完成")).toBeInTheDocument();
  });

  test("未知 kind → 「子代理活动」兜底,不外露英文原词", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:subAgentActivity",
          inputJson: { type: "subAgentActivity", kind: "paused", agentPath: "/root/x" },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    // kind=paused 未映射 → 中文兜底「子代理活动」,不再直显英文 paused。
    expect(screen.getAllByText("子代理活动").length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toContain("paused");
  });
});

describe("Task / Agent 子任务卡不回显 prompt 与 JSON 参数", () => {
  const internalPrompt = [
    "You are running inside OpenClaude",
    "uid=3 HOME=/home/agent",
    "host 'cmd'",
    "/opt/openclaude/openclaude-v5-selfhost",
    "目标: 实现会话显示层根治修复",
  ].join("\n");

  test("展开体只保留短标题，不含 prompt / subagentType / 路径", () => {
    render(
      <ToolCard
        message={{
          toolName: "Task",
          inputJson: {
            description: "实现会话显示层根治修复",
            prompt: internalPrompt,
            subagentType: { unspecified: {} },
          },
          _completed: false,
        }}
      />,
    );
    expect(screen.getByText("子任务")).toBeInTheDocument();
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getAllByText("实现会话显示层根治修复").length).toBeGreaterThanOrEqual(1);
    const text = document.body.textContent || "";
    expect(text).not.toContain("You are running inside OpenClaude");
    expect(text).not.toContain("subagentType");
    expect(text).not.toContain("unspecified");
    expect(text).not.toContain("/opt/openclaude");
    expect(text).not.toContain("HOME=");
    expect(text).not.toContain("uid=3");
    expect(text).not.toContain("host 'cmd'");
  });

  test("失败结果仍可展开查看，且不泄漏内部 prompt", () => {
    render(
      <ToolCard
        message={{
          toolName: "Task",
          inputJson: {
            description: "调研登录流程",
            prompt: "INTERNAL_PROMPT_MARKER /home/agent/secret.env",
            subagentType: { unspecified: {} },
          },
          output: "子任务失败: 模型超时",
          error: true,
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("未成功")).toBeInTheDocument();
    // F1:未成功默认展开,错误结果免点击可见(表头首行 + 展开体)
    expect(screen.getAllByText(/子任务失败: 模型超时/).length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toContain("INTERNAL_PROMPT_MARKER");
  });

  test("折叠交互仍可用", () => {
    render(
      <ToolCard
        message={{
          toolName: "Agent",
          inputJson: { description: "调研登录流程", prompt: "secret-agent-prompt" },
          output: "最终结论：根因在 reducer",
          _completed: true,
        }}
      />,
    );
    expect(screen.queryByText("最终结论：根因在 reducer")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("最终结论：根因在 reducer")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("secret-agent-prompt");
    fireEvent.click(screen.getByRole("button"));
    expect(screen.queryByText("最终结论：根因在 reducer")).not.toBeInTheDocument();
  });
});

describe("GenericBody 对 Cursor 原始 args 走活动行标签，不删结果", () => {
  test("TaskUpdate 不回显 JSON 参数，仍显示输出", () => {
    render(
      <ToolCard
        message={{
          toolName: "TaskUpdate",
          inputJson: { id: "OCV5-1", body: "secret-update-payload", merge: true },
          output: "updated",
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByText("更新任务").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("运行子任务")).not.toBeInTheDocument();
    expect(screen.getByText("updated")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("secret-update-payload");
    expect(document.body.textContent).not.toContain("OCV5-1");
  });

  test("StrReplace 不回显绝对路径和 diff 参数；Write 结果卡仍保留路径", () => {
    render(
      <ToolCard
        message={{
          toolName: "StrReplace",
          inputJson: {
            path: "/home/agent/work/display-hardening/packages/commercial/src/db/pgSessionsBackend.ts",
            old_string: "OLD_SNIPPET_MARKER",
            new_string: "NEW_SNIPPET_MARKER",
          },
          output: "ok",
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getAllByText("写入文件").length).toBeGreaterThanOrEqual(1);
    expect(document.body.textContent).not.toContain("pgSessionsBackend.ts");
    expect(document.body.textContent).not.toContain("OLD_SNIPPET_MARKER");
    expect(screen.getByText("ok")).toBeInTheDocument();
  });

  test("Write 真正的结果卡仍显示内容，不改成纯动作标签", () => {
    render(
      <ToolCard
        message={{
          toolName: "Write",
          inputJson: { file_path: "/tmp/openclaude/demo.ts", content: "export const x = 1;" },
          output: "wrote file",
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("写入文件")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(document.querySelector("pre")?.textContent).toContain("export const x = 1;");
    expect(screen.getByText("wrote file")).toBeInTheDocument();
  });
});

describe("codex 通用卡 KvList 噪音字段", () => {
  test("appContext/error/null durationMs 不进 KvList,业务字段保留", () => {
    render(
      <ToolCard
        message={{
          toolName: "codex:customEvent",
          inputJson: {
            type: "customEvent",
            id: "evt1",
            status: "completed",
            appContext: { foo: "bar" },
            error: null,
            durationMs: null,
            note: "自定义说明",
          },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText("自定义说明")).toBeInTheDocument();
    const text = document.body.textContent || "";
    expect(text).not.toContain("appContext");
    expect(text).not.toContain("evt1");
    expect(text).not.toContain("durationMs");
  });
});

describe("缺陷 #8：Cursor 工具卡正文不得退化成字面 Bash", () => {
  test("a) output:null + text:Bash 的委派卡不出现字面 Bash，且不回显 $ command", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          text: "Bash",
          output: null,
          inputJson: { command: "oc-memory delegate --goal x" },
          _completed: false,
        }}
      />,
    );
    expect(screen.getAllByText("委派子任务").length).toBeGreaterThan(0);
    expect(screen.queryByText("Bash")).not.toBeInTheDocument();
    expect(document.body.textContent || "").not.toMatch(/\$\s*oc-memory/);
  });

  test("env 前缀的 oc-memory delegate 卡头是委派子任务，不是记忆", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          text: "Bash",
          output: "操作已完成。",
          inputJson: {
            command: 'HOME=/home/agent oc-memory delegate --goal "修卡片"',
          },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("委派子任务")).toBeInTheDocument();
    expect(screen.queryByText("记忆")).not.toBeInTheDocument();
  });

  test("b) 运行中普通 Bash 只显示 $ command，无假输出行 Bash", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          text: "Bash",
          output: null,
          inputJson: { command: "ls -la" },
          _completed: false,
        }}
      />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
    expect(screen.getAllByText("ls -la").length).toBeGreaterThan(0);
    expect(screen.queryByText("Bash")).not.toBeInTheDocument();
  });

  test("c) 历史带真实 stdout 的卡仍显示 stdout", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          text: "Bash",
          output: "UNIQUE_STDOUT_MARKER\n",
          outputJson: { stdout: "UNIQUE_STDOUT_MARKER\n", exitCode: 0 },
          inputJson: { command: "ls" },
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(screen.getByText(/UNIQUE_STDOUT_MARKER/)).toBeInTheDocument();
    expect(screen.queryByText("Bash")).not.toBeInTheDocument();
  });
});

describe("T-01:Grok 输出归一化不再吞掉非 Grok 工具的结构化 JSON(完整 ToolCard 路径)", () => {
  test("oc-report 的 {output, references, warnings} 经 ToolCard 仍渲染成产物卡", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-report --schema s --manifest m -o /home/agent/out/report.pdf" },
          output: JSON.stringify({
            output: "/home/agent/out/report.pdf",
            references: 12,
            coverage: { verifiedClaims: 11, totalClaims: 12 },
            warnings: ["第 3 段未接地"],
          }),
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("研究报告")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /研究报告/ }));
    expect(screen.getByText("报告已生成")).toBeInTheDocument();
    expect(screen.getByText("12 条参考文献")).toBeInTheDocument();
    expect(screen.getByText(/1 处未接地\/红标/)).toBeInTheDocument();
    expect(screen.getAllByText("report.pdf").length).toBeGreaterThanOrEqual(1);
  });

  test("oc-task --json 的 {title, status, body} 不被折成只剩 body", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-task ticket get OCV5-312 --json" },
          output: JSON.stringify({
            identifier: "OCV5-312",
            title: "tools 卡片触控靶",
            status: "waiting_human",
            body: "正文文字",
          }),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /任务单据/ }));
    expect(screen.getByText("tools 卡片触控靶")).toBeInTheDocument();
    expect(screen.getByText("OCV5-312")).toBeInTheDocument();
    expect(screen.getByText("正文文字")).toBeInTheDocument();
  });

  test("普通 Bash 的 JSON stdout 含 output 键时按原样显示,不替换成字段值", () => {
    const raw = JSON.stringify({ id: "job-1", output: "done", status: "ok" });
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "curl -s https://api.example/job" },
          output: raw,
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain('"id":"job-1"');
    expect(pre?.textContent).toContain('"status":"ok"');
  });

  test("Grok 原生名 + Vec<u8> 信封仍解码为正文(历史 tape 修复不回退)", () => {
    const bytes = Array.from(new TextEncoder().encode("grok-stdout-line\n"));
    render(
      <ToolCard
        message={{
          toolName: "run_terminal_command",
          inputJson: { command: "ls" },
          outputJson: { output: bytes, exit_code: 0 },
          _completed: true,
        }}
      />,
    );
    expect(screen.getByText("终端")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    expect(document.querySelector("pre")?.textContent).toContain("grok-stdout-line");
  });
});

describe("T-02/T-03:Cursor shell 信封的表头摘要与展开体", () => {
  const envelope = JSON.stringify({
    success: {
      command: "npm test",
      exitCode: 1,
      stdout: "1 passed\n",
      stderr: "FAIL src/a.test.ts\nAssertionError: expected 1 to be 2",
    },
    isBackground: false,
  });

  test("表头错误摘要取 stderr 首行,不露 JSON;开发者模式展开体拆成 stdout / stderr / 退出码", () => {
    setDeveloperModeEnabled(true);
    render(<ToolCard message={{ toolName: "Bash", inputJson: { command: "npm test" }, output: envelope, _completed: true }} />);
    expect(screen.getByText("未成功")).toBeInTheDocument();
    const header = screen.getByRole("button", { name: /终端/ });
    expect(header).toHaveAccessibleName(/FAIL src\/a\.test\.ts/);
    expect(header.textContent).not.toContain('{"success"');
    // 未成功默认展开:展开体是解包后的流,不是 JSON 外壳
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("$ npm test");
    expect(pre?.textContent).toContain("1 passed");
    expect(pre?.textContent).toContain("AssertionError: expected 1 to be 2");
    expect(pre?.textContent).toContain("退出码 1");
    expect(pre?.textContent).not.toContain('"success"');
    expect(pre?.textContent).not.toContain("isBackground");
    // stderr 段用危险色
    expect(screen.getByText(/AssertionError/).className).toContain("text-danger");
  });

  test("oc-connect 确认触发的表头摘要是固定文案「待确认」,不是原始 JSON", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "oc-connect call imap send_mail --to a@b.c" },
          output: JSON.stringify({ oc_connect: { type: "confirmation_required", id: "cf_1" } }),
          error: true,
          _completed: true,
        }}
      />,
    );
    const header = screen.getByRole("button", { name: /调用插件/ });
    expect(header).toHaveAccessibleName(/待确认/);
    expect(header.textContent).not.toContain("oc_connect");
    expect(header.textContent).not.toContain("confirmation_required");
  });

  test("成功信封(exitCode 0)展开体只显示 stdout,不显示退出码行", () => {
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "true" },
          output: JSON.stringify({ success: { command: "true", exitCode: 0, stdout: "all good\n", stderr: "" }, isBackground: false }),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    const pre = document.querySelector("pre");
    expect(pre?.textContent).toContain("all good");
    expect(pre?.textContent).not.toContain("退出码");
    expect(pre?.textContent).not.toContain('"success"');
  });
});

describe("T-09:终端输出接展开原语,不再是嵌套滚动区", () => {
  test("长 stdout 默认 2000 字截断 + 「展开全部」可见全部;pre 无 max-h 嵌套滚动", () => {
    const marker = "TERMINAL_TAIL_MARKER";
    const output = `${"y".repeat(3000)}\n${marker}`;
    render(<ToolCard message={{ toolName: "Bash", inputJson: { command: "cat big.log" }, output, _completed: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /终端/ }));
    const pre = document.querySelector("pre");
    expect(pre?.className).not.toContain("max-h-80");
    expect(pre?.textContent).not.toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: /展开全部/ }));
    expect(document.querySelector("pre")?.textContent).toContain(marker);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(document.querySelector("pre")?.textContent).not.toContain(marker);
  });

  test("bashTail 头部截断提示用千分位数字、中文标点", () => {
    setDeveloperModeEnabled(true);
    render(
      <ToolCard
        message={{
          toolName: "Bash",
          inputJson: { command: "npm run build" },
          output: "Command running in background with ID: bg-1",
          bashTail: { tail: "…tail…", truncatedHead: true, totalBytes: 48213 },
          _completed: false,
        }}
      />,
    );
    expect(screen.getByText(/输出过长，已省略开头部分（共 48,213 字节）/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("head 已截断");
  });
});

describe("T-08:卡内文字型操作在触屏下有 44px 命中面积", () => {
  test("展开全部 / 收起 / 展开全部（文件）按钮都带 hover:none 下的 min-h-11", () => {
    render(
      <ToolCard
        message={{
          toolName: "Grep",
          inputJson: { pattern: "x", output_mode: "files_with_matches" },
          output: Array.from({ length: 40 }, (_, i) => `/a/b/file-${i}.ts`).join("\n"),
          _completed: true,
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /搜索内容/ }));
    const more = screen.getByRole("button", { name: /展开全部（共 40 个文件）/ });
    expect(more.className).toContain("[@media(hover:none)]:min-h-11");
    // 摘要键中文化:output_mode 不再直显 files_with_matches
    expect(document.body.textContent).toContain("匹配的文件");
    expect(document.body.textContent).not.toContain("files_with_matches");
  });
});

describe("INC-20261002-TOOL-HIT-TARGET 工具卡表头的命中面积", () => {
  // 292f59093 曾把表头降到 min-h-10(40px),真浏览器 T13 的 44px 指针/键盘命中契约随之失效;
  // a492e45d 改回 min-h-11。这里在 jsdom 层先锁住 class,不必等真浏览器门。
  test("工具卡表头默认至少 44px 高(min-h-11),不是 40px", () => {
    render(
      <ToolCard message={{ toolName: "Bash", inputJson: { command: "pwd" }, _completed: true, output: "/home" }} />,
    );
    const header = screen.getByRole("button", { name: "终端 pwd 完成" });
    expect(header.className).toMatch(/(^|\s)min-h-11(\s|$)/);
    expect(header.className).not.toMatch(/(^|\s)min-h-10(\s|$)/);
  });
});

describe("T-22/T-07:表头可及名、状态播报与迟到错误", () => {
  test("表头按钮 aria-labelledby 拼出标签 + 摘要 + 状态;状态区 aria-live=polite", () => {
    const { container } = render(
      <ToolCard message={{ toolName: "Bash", inputJson: { command: "pwd" }, _completed: true, output: "/home" }} />,
    );
    const header = screen.getByRole("button", { name: "终端 pwd 完成" });
    expect(header).not.toHaveAttribute("aria-label");
    expect(header).toHaveAttribute("aria-labelledby");
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain("完成");
  });

  test("运行中:状态区含 sr-only 运行中,完成后 live 区文案切到完成", () => {
    const running = { toolName: "Bash", inputJson: { command: "sleep 1" }, _completed: false };
    const { rerender, container } = render(<ToolCard message={running} />);
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain("运行中");
    rerender(<ToolCard message={{ ...running, _completed: true, output: "ok" }} />);
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toContain("完成");
  });

  test("挂载时完成折叠、随后归并成 error 的历史卡会按 F1 自动展开(T-07)", () => {
    const base = { toolName: "Write", inputJson: { file_path: "/a", content: "x" }, _completed: true, output: "ok" };
    const { rerender } = render(<ToolCard message={base} />);
    expect(screen.queryByText("x")).not.toBeInTheDocument();
    rerender(<ToolCard message={{ ...base, error: true, output: "denied" }} />);
    expect(screen.getByText("未成功")).toBeInTheDocument();
    expect(document.querySelector("pre")?.textContent).toContain("x");
  });

  test("用户手动折叠过的卡,迟到的 error 不再强制弹开", () => {
    const base = { toolName: "Write", inputJson: { file_path: "/a", content: "x" }, _completed: false };
    const { rerender } = render(<ToolCard message={base} />);
    // 运行中默认展开 → 用户手动收起
    fireEvent.click(screen.getByRole("button", { name: /写入文件/ }));
    expect(document.querySelector("pre")).toBeNull();
    rerender(<ToolCard message={{ ...base, _completed: true, error: true, output: "denied" }} />);
    expect(document.querySelector("pre")).toBeNull();
  });

  test("窄屏错误首行:表头内一份(sm 以上显示)+ 表头下一份(sm 以下显示,aria-hidden)", () => {
    const { container } = render(
      <ToolCard message={{ toolName: "Write", inputJson: { file_path: "/a" }, error: true, _completed: true, output: "denied" }} />,
    );
    const inHeader = container.querySelector('[id$="-error"]');
    expect(inHeader?.className).toContain("sm:inline");
    const below = container.querySelector('[aria-hidden="true"].sm\\:hidden');
    expect(below?.textContent).toBe("操作未成功");
  });
});

describe("T-26/T-31:表头摘要去重复动词;Glob 走文件列表", () => {
  test("Read/Grep/Glob 表头摘要只放对象", () => {
    render(<ToolCard message={{ toolName: "Read", inputJson: { file_path: "/x/y/z/App.tsx" }, _completed: true, output: "a" }} />);
    expect(screen.getByRole("button", { name: "读取文件 …/y/z/App.tsx 完成" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("读取 …");
  });

  test("Glob 输出按文件列表呈现(与 Grep 同款),非路径输出保持文本块", () => {
    render(
      <ToolCard
        message={{ toolName: "Glob", inputJson: { pattern: "**/*.tsx" }, output: "/a/b/c.tsx\n/a/b/d.tsx", _completed: true }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /搜索文件/ }));
    expect(document.querySelectorAll("li").length).toBe(2);
    expect(screen.getByText("…/a/b/c.tsx")).toBeInTheDocument();
    cleanup();
    render(<ToolCard message={{ toolName: "Glob", inputJson: { pattern: "*.nope" }, output: "No files found", _completed: true }} />);
    fireEvent.click(screen.getByRole("button", { name: /搜索文件/ }));
    expect(document.querySelectorAll("li").length).toBe(0);
    expect(document.querySelector("pre")?.textContent).toContain("No files found");
  });
});

