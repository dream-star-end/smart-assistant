---
name: webapp-testing
description: "本地与沙箱 Web 应用端到端测试与交互验证指南：支持 OpenClaude 内置 oc-browser 快速巡检，以及本地 Python Playwright 配合 dev server 启停脚本捕获 Console 错误与截图验证。"
version: 1.0.0
---

# Web 应用自动化测试与验证指南（Web Application Testing）

> **中文定位与适用场景**：当你需要在真实浏览器中验证本地前端页面或全栈 Web 应用的渲染效果、交互流程、Console 报错、网络请求与视觉截图时，使用本技能。
>
> **OpenClaude 沙箱双路径指引**：
> 1. **路径 A（首选交互式巡检：`oc-browser`）**：当本地开发服务已在运行、或需要快速打开页面查看无障碍快照（accessibility snapshot）、点击/填表、排查页面状态并截屏留证时，优先直接使用平台内置的 `oc-browser`（开箱即用，无需额外安装 Chromium 二进制）。
> 2. **路径 B（可复用自动化脚本：本地 Python Playwright + `scripts/with_server.py`）**：当你需要全自动拉起一个或多个本地 dev server、程序化监听所有 `console` / `pageerror` 事件、执行多步表单断言并在结束后优雅回收服务进程时，使用本技能自带的 `scripts/with_server.py` 配合 Python `playwright`（具体代码模板见 [references/playwright-patterns.md](references/playwright-patterns.md)）。

## Helper Scripts & References

- `scripts/with_server.py` — 优雅启停一个或多个本地开发服务器，等待端口就绪后执行测试命令并在 `finally` 中回收进程。
- [references/playwright-patterns.md](references/playwright-patterns.md) — 常见 Python Playwright 模式：Console/PageError 日志捕获、DOM 元素侦察、本地静态 HTML 验证与截图留证。

> **使用脚本约定**：调用 `scripts/with_server.py` 前先执行 `python3 scripts/with_server.py --help` 确认参数，把它当作黑盒工具直接调用，不必每次把整段脚本读进上下文。

## Decision Tree: Choosing Your Approach

```text
User task → What kind of verification is needed?
    ├─ Quick interactive check / visual confirmation on a running URL
    │    └─ Path A: Use `oc-browser` (open → snapshot → click/fill → screenshot)
    │
    ├─ Static HTML file (no dev server needed)
    │    ├─ Read HTML file directly to identify selectors
    │    └─ Verify via `oc-browser` or Python Playwright `file://` URL (see references/playwright-patterns.md)
    │
    └─ Dynamic local webapp needing automated E2E / console error capture / server lifecycle
         ├─ Server NOT running yet →
         │    1. Run `python3 scripts/with_server.py --help`
         │    2. Wrap your Playwright test script with `scripts/with_server.py`
         └─ Server ALREADY running →
              Run Playwright reconnaissance-then-action:
              1. Navigate and wait for `networkidle`
              2. Capture console errors, page errors, and full-page screenshot
              3. Discover stable selectors from rendered DOM
              4. Execute assertions and close browser cleanly
```

## Path A: Fast Verification with `oc-browser`

When a local server is already listening (e.g., `http://127.0.0.1:5173`) or you want rapid interactive verification in OpenClaude:

```bash
oc-browser open http://127.0.0.1:5173
oc-browser snapshot
oc-browser click e7
oc-browser fill e3 "test@example.com"
oc-browser press Enter
oc-browser snapshot
oc-browser screenshot --filename=/home/agent/.openclaude/generated/verify.png
oc-browser close
```

- 每次页面跳转或交互后重新执行 `oc-browser snapshot` 获取最新元素 `ref`。
- 截图产物写入 `/home/agent/.openclaude/generated/<安全文件名>.png` 便于向用户展示；无需交付的临时排障图可放 `/tmp/`。

## Path B: Automated Testing with `scripts/with_server.py` & Python Playwright

### 1. Managing Dev Server Lifecycle

Always check `--help` first, then run your test script inside `with_server.py` so servers are cleanly terminated even if assertions fail:

**Single server (e.g., Vite / Next.js):**
```bash
python3 scripts/with_server.py \
  --server "npm run dev -- --port 5173" --port 5173 \
  -- python3 /tmp/verify_app.py
```

**Multiple servers (e.g., backend API + frontend dev server):**
```bash
python3 scripts/with_server.py \
  --server "cd backend && python3 server.py" --port 3000 \
  --server "cd frontend && npm run dev -- --port 5173" --port 5173 \
  -- python3 /tmp/verify_app.py
```

### 2. Minimal Verification Script (Console Errors + Screenshot)

Write only Playwright logic inside your test script — server startup and shutdown are handled by `scripts/with_server.py`:

```python
from playwright.sync_api import sync_playwright

console_errors = []
page_errors = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1440, "height": 900})

    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    page.goto("http://127.0.0.1:5173", wait_until="networkidle")
    page.screenshot(path="/tmp/app-home.png", full_page=True)

    # ... assertions and interactions ...
    browser.close()

assert not console_errors, f"Console errors detected: {console_errors}"
assert not page_errors, f"Uncaught page errors detected: {page_errors}"
print("Verification passed with 0 console/page errors.")
```

## Reconnaissance-Then-Action Pattern

1. **Inspect rendered state first** (after `networkidle`):
   - Capture a full-page screenshot (`/tmp/inspect.png`)
   - Enumerate visible buttons, links, inputs, and headings (see `references/playwright-patterns.md`)
2. **Select resilient locators**: prefer `get_by_role(...)`, `get_by_label(...)`, `text=...`, or explicit `data-testid` over fragile CSS chains.
3. **Execute user flows & assert outcomes**: verify visible state changes, HTTP responses, zero console errors, and final visual state.

## Common Pitfalls & Best Practices

- **Don't** inspect the DOM before waiting for `page.wait_for_load_state('networkidle')` (or an explicit ready selector) on SPA/dynamic apps.
- **Do** capture both `console` (`msg.type == "error"`) and `pageerror` (uncaught exceptions) so silent runtime crashes never slip through.
- **Always** run Chromium in `headless=True` mode inside containers and always call `browser.close()` (or wrap in `try/finally`).
- **Environment check**: if `playwright` Python package is not installed in the current sandbox, either switch to Path A (`oc-browser`) or confirm with the user before installing dependencies (`pip install -i https://pypi.tuna.tsinghua.edu.cn/simple playwright`).

---

## 上游开源来源与致谢

- 上游仓库：[anthropics/skills](https://github.com/anthropics/skills)（`skills/webapp-testing`）
- 开源协议：Apache License 2.0（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位与 OpenClaude 沙箱 `oc-browser` + 本地 Python Playwright 双路径指引，保留 `scripts/with_server.py` 优雅启停能力，并将示例脚本收敛整理至 `references/playwright-patterns.md`。
