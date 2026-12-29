# Clarvy（从简）· OpenClaude V5

Clarvy（从简）OpenClaude V5 是面向多端对话、持久化工作台、多 Agent 协作与自治交付的全栈 AI 平台代码仓。全仓统一采用 **单主干 `feat/v5-aurora-rewrite`**，通过 `flavor` / `deployEnv` 硬锁与 `ConfigRegistry` 隔离 **`dogfood`（个人版 `v3-dev-sg`）** 与 **`prod`（商业版 `kl-mirror`）** 双发布轨，并配套独立的桌面端与移动端发布轨。

---

## 快速入口（先读路由，再改代码）

| 文档 / 入口 | 定位与适用场景 |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | 仓库薄路由层、单主干双环境物理隔离铁律、并行 Worktree 规范与只读诊断边界 |
| [`AGENTS.md`](AGENTS.md) | 30 秒极速改码路由卡（T0/T1/T2 变更分级、本地快门、十大北极星红线与包级 `AGENTS.md`） |
| [`docs/README.md`](docs/README.md) | **全仓文档总导航地图**（按架构、规范/CI、UI、端侧、运维、RFC 与归档分层索引） |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | 2026-12 V5 系统全景架构总览（四进程作用域、前后端分层与核心子系统） |
| [`docs/V5_SELFHOST_PLAYBOOK.md`](docs/V5_SELFHOST_PLAYBOOK.md) | **`dogfood`（个人版 `v3-dev-sg`）唯一权威手册**：研发、纯机械保命门与搭车快发 |
| [`docs/V5_DEV_PLAYBOOK.md`](docs/V5_DEV_PLAYBOOK.md) | **`prod`（商业版 `kl-mirror`）唯一权威手册**：L0/L1 蓝绿发布、生产红线与排障 |
| [`docs/V5_CI.md`](docs/V5_CI.md) | `.github/workflows/v5-ci.yml` CI 回归矩阵与门禁校验规范 |
| [`docs/V5_WINDOWS_DESKTOP.md`](docs/V5_WINDOWS_DESKTOP.md) | 桌面端（Windows + macOS）架构、本机模式与 `desktop-v*` 独立发布轨 |

> **视觉色板与 UI 规范提示**：前端现行视觉色板以 [`packages/web-react/src/styles.css`](packages/web-react/src/styles.css) 的**中性灰白（浅色）/ 深石墨（暗色）+ 蓝强调色**为准；UI/UX 工程门禁与组件规范见 [`docs/UI_DESIGN_SYSTEM.md`](docs/UI_DESIGN_SYSTEM.md) 与 [`packages/web-react/AGENTS.md`](packages/web-react/AGENTS.md)。

---

## 单主干与双轨发布模型

| 轨道 / 端侧 | 主干 / Tag 触发 | 部署与隔离边界 | 权威手册 |
|---|---|---|---|
| **`dogfood`（个人版 `v3-dev-sg`）** | `feat/v5-aurora-rewrite`（`--env=dogfood`） | 宿主部署目录 `/opt/openclaude/openclaude-v5-selfhost`；纯机械 3 条保命底线（0 阻断 LLM），合入后走 `scripts/oc-lease.sh register --mode ride` 或 `scripts/deploy-v5.sh --env=dogfood`（分派至 `scripts/deploy-v5-selfhost.sh`） | [`docs/V5_SELFHOST_PLAYBOOK.md`](docs/V5_SELFHOST_PLAYBOOK.md) |
| **`prod`（商业版 `kl-mirror`）** | `feat/v5-aurora-rewrite`（`--env=prod`） | 独立商业生产目录 `/opt/openclaude/openclaude-v5-aurora`；严守 `scripts/v5-release-queue.sh`、PR/CI `same-tree-evidence` 绿门、L0 预热 / L1 蓝绿切流与 4 条生产红线（后台/定时任务默认仅作用于 `dogfood`，`prod` 变更按用户明确指令执行） | [`docs/V5_DEV_PLAYBOOK.md`](docs/V5_DEV_PLAYBOOK.md) |
| **桌面端 / 移动端** | `feat/v5-aurora-rewrite` + `desktop-v*` / `mobile-v*` Tag | `apps/desktop/`、`apps/mobile/`、`apps/android/`、`apps/harmony/`；app-only 改动禁入 V5 server 发布队列，由 `.github/workflows/v5-desktop.yml` 与 `.github/workflows/v5-mobile.yml` 独立构建 | [`docs/V5_WINDOWS_DESKTOP.md`](docs/V5_WINDOWS_DESKTOP.md) |

---

## 仓库目录结构

```text
.
├── packages/                      # Node/TS Monorepo 工作区（见 package.json workspaces）
│   ├── protocol/                  # L0 跨进程共享契约、WS 帧、OCP V6.2 强类型协议、模型/权限/错误目录
│   ├── kernel/                    # L1 公共内核基础原语
│   ├── client-core/               # 零 DOM 跨端核心（Web / Desktop / Mobile 共享）
│   ├── plugin-sdk/                # 插件与通道适配器 SDK 契约
│   ├── storage/                   # 容器侧持久存储（memdir 记忆、SQLite FTS5 会话/归档、技能库）
│   ├── mcp-memory/                # MCP 记忆/检索/技能/任务/提醒/蜂群协同工具服务
│   ├── gateway/                   # 用户容器执行网关（EngineAdapter、SessionManager、ToolBroker、RemotePool、Swarm）
│   ├── commercial/                # V5 统一控制面（Master HTTP/WS、Egress 代理、PG 迁移、计费/租户、站点托管、媒体工坊、账号池、node-agent、agent-sandbox）
│   ├── web-react/                 # React + Vite SPA 工作台、管理中心与 Admin 后台
│   ├── cli/                       # CLI 入口（onboard / gateway / doctor / agents）与容器网关打包脚本
│   └── channels/                  # 外部消息通道适配器（wechat / telegram / feishu / webchat）
├── apps/                          # 多端原生与桌面壳
│   ├── desktop/                   # Clarvy Desktop（Windows + macOS Electron 壳 + 随包本机模式）
│   ├── mobile/                    # Capacitor 移动端一期壳与宿主适配器
│   ├── android/                   # 纯原生 Android 客户端（com.clarvy.android）
│   └── harmony/                   # 纯原生 HarmonyOS NEXT 客户端（com.clarvy.harmony）
├── claude-code-best/              # CCB（Claude Code Best）执行内核与子包
├── scripts/                       # 治理快门、CI 校验、发布队列、deploy-v5 / oc-lease 运维脚本
├── deploy/                        # V5 商业版（deploy/v5/）与个人版（deploy/v5-selfhost/）配置、systemd unit 与发布清单
├── arch/                          # 分层架构声明（arch/modules.json）与历史治理基线
├── docs/                          # 全仓工程手册、架构/协议规范、端侧文档、运维 Runbook 与历史归档（docs/README.md）
├── e2e/ & evals/                  # 端到端回归与 OpenUI / 上下文评测集
└── infra/ & ops/                  # 基础设施与专项运维资料
```

---

## 常用本地校验命令

> 前置环境：Node.js 22+（与 CI 对齐）、Bun（用于 `claude-code-best` 相关构建与测试）；运行命令前请先按 [`CLAUDE.md`](CLAUDE.md) 确认处于隔离 worktree。

```bash
# 1. 本地纯机械治理快门（默认 10 项 core 门，0 LLM 调用，权威清单见 scripts/run-governance-fast.ts）
npm run check:governance:fast

# 2. 文档死链与 npm 脚本引用检查
npm run check:docs-links

# 3. TypeScript 全仓类型检查
npm run typecheck

# 4. 核心包单元测试与前端构建 / 门禁
npm run test:protocol
npm run test:gateway
npm run test:commercial:unit
npm run test:web-react
npm run build:web-react
npm run check:ui-gates

# 5. V5 全量回归聚合门（与 .github/workflows/v5-ci.yml 对齐）
npm run check:v5
```

- **历史文档归档**：早期 45.32 个人版、v3 过渡期与已完成的一次性计划已归档至 [`docs/archive/`](docs/archive/README.md)；仍在源码/迁移中被引用的历史 v3 设计保留原位并在 [`docs/README.md`](docs/README.md) 标注状态。
