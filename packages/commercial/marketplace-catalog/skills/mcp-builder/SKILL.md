---
name: mcp-builder
description: "高质量 MCP（Model Context Protocol）服务端开发全流程指南，覆盖协议规范、工具与 Schema 设计、TypeScript SDK 与 Python FastMCP 落地、自检测试与评测集构建。"
version: 1.0.0
---

# MCP 服务端开发指南（MCP Server Development Guide）

> **中文定位与适用场景**：当你需要为外部 API、数据库、企业内部系统或本地工具构建高质量 MCP（Model Context Protocol）服务端，让大模型稳定、安全地调用外部能力时，使用本技能。覆盖从协议与工具规划、TypeScript（SDK v2/v1）或 Python（FastMCP）工程实现，到构建自检、MCP Inspector 调试与评测集编写的完整四阶段流程。
>
> **OpenClaude 环境适配**：
> - 获取在线协议或 SDK 最新文档时，使用 `oc-web extract <url>` 提取正文，无需额外抓取脚本。
> - 安装依赖时默认兼容国内镜像源：
>   - Node/npm：`npm install --registry=https://registry.npmmirror.com`（或沿用工作区既有 registry 配置）
>   - Python/pip：`pip install -i https://pypi.tuna.tsinghua.edu.cn/simple mcp pydantic httpx`（或使用 `uv` 并配置 `UV_DEFAULT_INDEX`）
> - 所有核心协议最佳实践、TypeScript 与 Python FastMCP 参考指南均已打包在本地 `references/` 目录中，可直接离线查阅。

## Overview

Create MCP (Model Context Protocol) servers that enable LLMs to interact with external services through well-designed tools. The quality of an MCP server is measured by how well it enables LLMs to accomplish real-world tasks reliably and safely.

---

# Process

## High-Level Workflow

Creating a high-quality MCP server involves four main phases:

### Phase 1: Deep Research and Planning

#### 1.1 Understand Modern MCP Design

**API Coverage vs. Workflow Tools:**
Balance comprehensive API endpoint coverage with specialized workflow tools. Workflow tools can be more convenient for specific tasks, while comprehensive coverage gives agents flexibility to compose operations. When uncertain, prioritize comprehensive API coverage with composable primitives.

**Tool Naming and Discoverability:**
Clear, descriptive tool names help agents find the right tools quickly. Use consistent snake_case prefixes (e.g., `github_create_issue`, `github_list_repos`) and action-oriented naming (`{service}_{action}_{resource}`).

**Context Management:**
Agents benefit from concise tool descriptions and the ability to filter/paginate results. Design tools that return focused, relevant data and support both Markdown (human-readable) and JSON (machine-readable) output where helpful.

**Actionable Error Messages:**
Error messages should guide agents toward solutions with specific suggestions and next steps, without exposing internal stack traces or secrets.

#### 1.2 Study MCP Protocol Documentation

Start from the bundled [references/mcp_best_practices.md](references/mcp_best_practices.md). When you need the latest upstream specification pages, inspect them with `oc-web extract`:

- Specification sitemap: `https://modelcontextprotocol.io/sitemap.xml`
- Specific markdown spec pages (append `.md`, e.g., `https://modelcontextprotocol.io/specification/draft.md`)

Key topics to confirm:
- Specification overview and JSON-RPC 2.0 lifecycle
- Transport mechanisms (Streamable HTTP for remote servers, `stdio` for local servers; avoid deprecated SSE for new builds)
- Tool, resource, and prompt definitions & tool annotations

#### 1.3 Study Framework Documentation

**Recommended stack:**
- **Language**: TypeScript (strong static typing, mature SDK support, broad runtime compatibility) or Python (FastMCP for rapid API/data integrations)
- **Transport**: Streamable HTTP (stateless JSON by default for simpler scaling) for remote servers; `stdio` for local CLI/container servers (never log to `stdout` on `stdio` servers — log to `stderr`).

**Load bundled framework guides:**
- **MCP Best Practices**: [references/mcp_best_practices.md](references/mcp_best_practices.md) — Core naming, pagination, transport, security, and error-handling standards.

**For TypeScript (recommended):**

The TypeScript SDK has two major versions. Pick one before writing code:
- **v2** (`@modelcontextprotocol/server`): current stable release. Use it for new servers.
- **v1** (`@modelcontextprotocol/sdk`): maintenance/security fixes only. Use it only when an existing `package.json` already depends on `@modelcontextprotocol/sdk` (or migrate via `npx @modelcontextprotocol/codemod@latest v1-to-v2 .`).

Do not mix v1 and v2 imports in the same project.

- **TypeScript Guide (v2)**: [references/node_mcp_server_v2.md](references/node_mcp_server_v2.md)
- **TypeScript Guide (v1, legacy projects only)**: [references/node_mcp_server.md](references/node_mcp_server.md)
- Online SDK README (via `oc-web extract` if needed):
  - v2: `https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/main/README.md` (`https://ts.sdk.modelcontextprotocol.io/v2/llms.txt`)
  - v1: `https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/v1.x/README.md`

**For Python (FastMCP):**
- **Python FastMCP Guide**: [references/python_mcp_server.md](references/python_mcp_server.md)
- Online SDK README (via `oc-web extract` if needed):
  - `https://raw.githubusercontent.com/modelcontextprotocol/python-sdk/main/README.md`

#### 1.4 Plan Your Implementation

**Understand the API:**
Review the target service's API documentation using `oc-web extract` or local OpenAPI specs to identify endpoints, authentication, rate limits, pagination, and data models.

**Tool Selection:**
Prioritize comprehensive coverage of high-value operations, starting with read-only discovery/search tools and clear write/mutation tools.

---

### Phase 2: Implementation

#### 2.1 Set Up Project Structure

Follow the language-specific guide for directory layout, build config, and package installation (supporting domestic npm/PyPI mirrors when needed):
- [references/node_mcp_server_v2.md](references/node_mcp_server_v2.md) (or [references/node_mcp_server.md](references/node_mcp_server.md) for existing v1 projects)
- [references/python_mcp_server.md](references/python_mcp_server.md)

#### 2.2 Implement Core Infrastructure

Create shared utilities before adding individual tools:
- Typed API client reading credentials exclusively from environment variables (never hardcode keys)
- Shared error-handling helpers returning actionable `isError: true` messages
- Response formatters (JSON / Markdown) with size bounds and truncation hints
- Reusable pagination helpers (`limit`, `offset`/`cursor`, `has_more`, `total_count`)

#### 2.3 Implement Tools

For each tool:

- **Input Schema**: Use Zod (TypeScript) or Pydantic v2 (Python) with strict bounds, enums, and concise field descriptions with concrete examples.
- **Output Schema**: Define `outputSchema` and return `structuredContent` alongside text content where supported.
- **Implementation**: Use `async`/`await` for I/O, enforce timeouts, validate external URLs/paths, and return structured pagination metadata.
- **Tool Annotations**: Set accurate hints on every tool:
  - `readOnlyHint`: `true` / `false`
  - `destructiveHint`: `true` / `false`
  - `idempotentHint`: `true` / `false`
  - `openWorldHint`: `true` / `false`

---

### Phase 3: Review and Test

#### 3.1 Code Quality

Review for:
- No duplicated API/formatting logic (DRY)
- Consistent, actionable error handling without leaking credentials or internal paths
- Complete static type coverage (`tsc --noEmit` / mypy or pyright)
- Accurate, unambiguous tool names and parameter descriptions
- For local Streamable HTTP servers: bind `127.0.0.1` and validate `Origin` headers to prevent DNS rebinding

#### 3.2 Build and Test

**TypeScript:**
- Run `npm run build` to verify TypeScript compilation
- For v2 projects: run the self-check verification script from [references/node_mcp_server_v2.md](references/node_mcp_server_v2.md) against the built artifact
- Interactive testing: `npx @modelcontextprotocol/inspector`

**Python:**
- Verify syntax: `python3 -m py_compile your_server.py`
- Run unit tests (e.g., `pytest`) mocking external HTTP endpoints
- Interactive testing: `npx @modelcontextprotocol/inspector` or FastMCP client tests

---

### Phase 4: Create Evaluations

After implementing and smoke-testing your MCP server, build a read-only evaluation set to verify that an LLM can actually solve realistic, multi-step tasks with your tools.

**Load [references/evaluation.md](references/evaluation.md) for the complete evaluation methodology.**

1. **Tool Inspection**: List available tools and inspect their schemas and descriptions.
2. **Content Exploration**: Use read-only calls to understand representative real data.
3. **Question Generation**: Write 10 independent, read-only, complex, realistic, stable, single-answer evaluation questions.
4. **Answer Verification**: Solve each question yourself through your MCP tools and record verifiable answers in XML format:

```xml
<evaluation>
  <qa_pair>
    <question>Find the repository with the highest number of closed bug issues in Q1 2025. What is its name?</question>
    <answer>backend-api</answer>
  </qa_pair>
</evaluation>
```

---

## Reference Files Index

| File | Scope |
|------|-------|
| [references/mcp_best_practices.md](references/mcp_best_practices.md) | Universal MCP design: naming, JSON/Markdown responses, pagination, transports, security, annotations |
| [references/node_mcp_server_v2.md](references/node_mcp_server_v2.md) | TypeScript SDK v2 (`@modelcontextprotocol/server`): Zod schemas, stdio & Streamable HTTP, auth, self-check |
| [references/node_mcp_server.md](references/node_mcp_server.md) | TypeScript SDK v1 (`@modelcontextprotocol/sdk`): legacy project patterns |
| [references/python_mcp_server.md](references/python_mcp_server.md) | Python FastMCP (`mcp`): Pydantic v2 models, `@mcp.tool`, async `httpx`, quality checklist |
| [references/evaluation.md](references/evaluation.md) | Designing 10 verifiable multi-step evaluation questions and running MCP evaluation harnesses |

---

## 上游开源来源与致谢

- 上游仓库：[anthropics/skills](https://github.com/anthropics/skills)（`skills/mcp-builder`）
- 开源协议：Apache License 2.0（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位、国内 npm/pip 镜像源兼容指引，将文档抓取指令由 `WebFetch` 替换为 `oc-web extract`，将核心参考文档统一整理至 `references/` 目录并做通用模型与安全脱敏适配。
