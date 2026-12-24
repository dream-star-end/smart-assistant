# OpenClaude V5 系统架构总览

> **校准日期**：2026-12-24（基于单主干 `feat/v5-aurora-rewrite` 实况重写，取代 2026-05 早期 45.32 个人版架构文档）。
> **关联权威**：协议契约总规范见 [`docs/architecture/V6_PROTOCOL_SPEC.md`](architecture/V6_PROTOCOL_SPEC.md)（OCP-01 ~ OCP-08）；分层模块边界定义见 [`arch/modules.json`](../arch/modules.json)；`dogfood` 与 `prod` 运行/发布手册分见 [`docs/V5_SELFHOST_PLAYBOOK.md`](V5_SELFHOST_PLAYBOOK.md) 与 [`docs/V5_DEV_PLAYBOOK.md`](V5_DEV_PLAYBOOK.md)。

---

## 1. 单主干与双轨运行拓扑

全系统共用唯一代码主干 **`feat/v5-aurora-rewrite`**，按环境通过 `flavor` / `deployEnv` 硬锁与 `ConfigRegistry` 隔离为两条独立运行与发布轨，并向四类客户端提供统一协议接入：

| 轨道 / 端侧 | 运行定位 | 部署与物理边界 |
|---|---|---|
| **`dogfood`（个人版 `v3-dev-sg`）** | 高频自用与先行验证轨道 | 宿主目录 `/opt/openclaude/openclaude-v5-selfhost`，A/B 蓝绿槽 + 纯机械快门（`scripts/run-governance-fast.ts`）+ `scripts/oc-lease.sh` 搭车快发 |
| **`prod`（商业版 `kl-mirror`）** | 多租户商业生产轨道 | 独立宿主机 `/opt/openclaude/openclaude-v5-aurora`，`scripts/v5-release-queue.sh` + L0/L1 蓝绿切流 + 4 条生产红线（对个人版自治永久物理隔离） |
| **多端客户端** | Web / Desktop / Mobile / 原生 App | `packages/web-react`（SPA）、`apps/desktop`（Win+macOS Electron 壳 + 本机模式）、`apps/mobile`（Capacitor）、`apps/android`（纯原生 Java）、`apps/harmony`（纯原生 ArkTS） |

---

## 2. 四进程作用域全景架构

`arch/modules.json` 将全栈代码划分为 4 个严格隔离的进程作用域：**`browser`**（含多端壳）、**`master`**、**`egress`**、**`container`**（及可选远端执行节点）。

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  Clients (browser / shell scope)                                             │
│  Web SPA (packages/web-react) · Desktop (apps/desktop, 含本机模式隧道)        │
│  Mobile Capacitor (apps/mobile) · Android (apps/android) · Harmony (harmony) │
│  IM Channels (packages/channels: WeChat / Telegram)                          │
└──────────────────────────┬───────────────────────────┬───────────────────────┘
                           │ HTTPS / WSS               │ 公网站点 *.congjianai.com
                           ▼                           ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  Control Plane — Master (packages/commercial)                                │
│  HTTP Router & WS UserChatBridge · Auth/Org/Billing (双钱包+套餐)            │
│  Model Catalog & Account Pool · Prompt Queue & Turn Dispatch                 │
│  Site Hosting (sites/ + site-pay/) · Media Studio & Media Generation         │
│  Marketplace & Plugins · Pending Decisions & Approvals · Selfheal & Admin    │
│  Persistent Authority: PostgreSQL (权威数据/迁移) + Redis (状态/锁/总线)      │
├──────────────────────────────────────┬───────────────────────────────────────┤
│  Egress Proxy (commercial/src/egress)│  Compute Pool & Node Agent            │
│  独立进程: LLM/媒体出站代理、凭证代注  │  packages/commercial/node-agent (Go)  │
│  与重试排空，Master 重启不断流        │  容器生命周期、卷挂载与只读基座分发     │
└──────────────────┬───────────────────┴───────────────────┬───────────────────┘
                   │ 上游模型 / 远端执行节点 / 桥接 Worker  │ Docker / 隔离沙箱
                   ▼                                       ▼
┌─────────────────────────────────────┐ ┌──────────────────────────────────────┐
│  Remote Execution & Media Bridges   │ │  User Container (packages/gateway)   │
│  · Remote Pool / Remote Lane Relay  │ │  · SessionManager & Lossless Tape    │
│  · Antigravity / Codex / CCB 账号池 │ │  · EngineAdapter (CCB/Codex/AGY 等)  │
│  · flow-bridge (Google Flow)        │ │  · ActionPolicy & ToolBroker 围栏    │
│  · muse-bridge (Muse 媒体桥)        │ │  · RemoteSwarm & Roundtable 协作     │
│  · ocr-worker (私有 OCR 队列)       │ │  · packages/mcp-memory (MCP 工具面)  │
│                                     │ │  · packages/storage (memdir/SQLite)  │
└─────────────────────────────────────┘ └──────────────────────────────────────┘
```

---

## 3. 代码分层与包职责（`packages/` & `apps/`）

### 3.1 后端与跨端共享包（`L0 → L6` 单向分层）

| 层级 | 包路径 | 核心职责 |
|---|---|---|
| **L0 契约层** | `packages/protocol/` | 跨 `browser`/`master`/`egress`/`container` 共享的零 Node 依赖契约：WS 帧 Schema、OCP V6.2 协议定义（`src/ocp/`）、Lossless Turn Tape、Model Authority、ActionPolicy、Swarm/Team/Roundtable、Media Generation 与错误分类目录 |
| **L0 扩展契约** | `packages/plugin-sdk/` | 通道与插件扩展接口契约 |
| **L0 跨端核心** | `packages/client-core/` | Web / Desktop / Mobile 共享的零 DOM 认证、存储与通信核心 |
| **L1 内核层** | `packages/kernel/` | 公共基础原语与无业务副作用工具 |
| **L2 存储层** | `packages/storage/` | 容器侧持久化抽象：`memdir` Core Memory 双向对账读写、用户画像 `userProfile`、SQLite FTS5 会话/归档检索、技能库与项目上下文 |
| **L3–L5 工具面** | `packages/mcp-memory/` | 暴露给 Agent 引擎的 MCP 工具服务：三层记忆、跨会话检索、技能管理、任务/提醒、子 Agent 委派与蜂群协同 |
| **L3–L6 容器网关** | `packages/gateway/` | 运行在用户容器（或桌面本机模式）内的执行网关：统一封装 `EngineAdapter`（CCB / Codex / Antigravity 等）、`SessionManager`、上下文组装 `promptSlots`、`ToolBroker`、`remotePool/relay`、`remoteSwarm`、`taskboard`、实时浏览器与文件预览 |
| **L3–L6 控制面** | `packages/commercial/` | V5 控制面与出站面主体：Master HTTP/WS、Egress 独立代理、PG 迁移（`src/db/migrations/`）、双钱包计费与企业组织（`billing/`、`org/`、`payment/`）、账号池与远端执行池调度（`account-pool/`、`remoteRelay/`）、容器编排（`agent-sandbox/` + Go `node-agent/`）、公网建站托管（`sites/`、`site-pay/`）、媒体工坊与媒体生成（`media-studio/`、`media-generation/`、`flow/`、`muse/`、`minimax/`）、AI 市场与插件（`marketplace/`、`plugins/`）、个人助理与审批决策（`system-assistant/`、`pendingDecisions/`）、自愈与运营后台（`selfheal/`、`admin/`、`observability/`） |
| **L6 入口与通道** | `packages/cli/`、`packages/channels/` | CLI 入口（`onboard`/`gateway`/`doctor`/`agents`）、容器网关打包脚本与微信/Telegram 等外部消息通道适配 |
| **执行内核** | `claude-code-best/` | CCB Agent Runtime 及内部子包（由 `gateway` 按 `EngineAdapter` 调度） |

### 3.2 前端 SPA（`packages/web-react/`，`F0 → F5` 分层）

- **`F0` Primitives**：`components/ui/`、`lib/utils.ts`、`lib/ui/` 与样式 Token 权威 [`packages/web-react/src/styles.css`](../packages/web-react/src/styles.css)（中性灰白/深石墨 + 蓝强调色）。
- **`F1` Lib**：`lib/`（唯一允许直接 `fetch` 的前端层，排除 `lib/chat/`、`lib/timeline/`）。
- **`F2` State**：`lib/chat/`（`reducer.ts`、`socket.ts`）、`lib/timeline/` 与 IndexedDB 本地镜像（server-wins 合并）。
- **`F3` Hooks**：`hooks/`，仅向 `F0–F2` 单向依赖。
- **`F4` Domains**：平行产品业务域（聊天主工作台、侧边栏、Workbench、Swarm 蜂群、公网站点、媒体工坊 Studio、OpenUI/IUI、设置中心、管理中心与 Admin 运营后台）。
- **`F5` App Shell**：`App.tsx`、`AppDialogs.tsx`、`appLazyViews.tsx` 与 `admin/` 壳层装配。

### 3.3 原生与桌面端（`apps/`）

- **`apps/desktop/`**：Windows + macOS Electron 客户端（本地壳 + 隔离 `WebContentsView` 产品区 + 可选本机模式随包网关与设备配对隧道），由 `desktop-v*` Tag 独立发布。
- **`apps/mobile/`**：Capacitor 移动端一期壳与 5 项宿主安全/存储/深链适配器，由 `mobile-v*` Tag 独立发布。
- **`apps/android/`** & **`apps/harmony/`**：零第三方重依赖的纯原生 Android（Java 8，API 24–35）与 HarmonyOS NEXT（ArkTS/ArkUI Stage，API 12–20）客户端，直连 V5 REST 与 `/ws/user-chat-bridge`。

---

## 4. 核心子系统与关键不变量

1. **PG + SQLite Sidecar 务实分层**
   - **Master PostgreSQL** 是用户身份、账务、模型目录、会话权威（`OC_SESSIONS_STORE=pg`）、Lossless Turn Tape、审批与发布状态的唯一持久化权威。
   - **容器本地 SQLite Sidecar**（`sessions.db`、`taskboard.db`、`delegate-jobs.db`）承担低延迟本地检索与任务状态，运行中禁止直接删除或替换文件。
2. **多引擎执行与 Remote Pool / 远端车道**
   - `gateway` 通过 `EngineAdapter` 统一抽象多引擎生命周期，并借助 `remotePool` 与账号池亲和策略（`account-pool/policy/affinity.ts`）将推理或远程驱动路由到对应车道；**强模型主权**由机械门禁 `npm run check:no-weak-downgrade` 守恒，禁止黑盒降级弱模型。
3. **三层记忆、技能与 Swarm 多 Agent 协作**
   - Core Memory 采用 `memdir` 范式（`agents/<id>/memory/<slug>.md` + `MEMORY.md` 索引），由 `packages/storage/src/memoryDir.ts` 负责读侧安全扫描与双向对账自愈；配合 Recall（FTS5 会话搜索）与 Archival 归档。
   - 多 Agent 协作支持同步/异步委派（`delegate_task` / `send_to_agent`）、圆桌讨论（`roundtable/`）与远端蜂群协作（`remoteSwarm/` + 共享讨论板与独立 worktree 隔离）。
4. **公网建站托管（`sites/` + `site-pay/`）**
   - 支持静态站、SPA 与带 `/api/*` Worker + 内置 SQLite + 加密环境变量 + SSE/SSO 的全栈站点托管，经 `oc-site` 一键发布到 `*.congjianai.com`。
5. **媒体工坊与多模态管线（`media-studio/` + `media-generation/`）**
   - 统一封装图片、视频、配音、音乐、音效、字幕、ffmpeg 合成沙箱与导演编排器，通过隔离的桥接服务（`flow-bridge`、`muse-bridge`、`ocr-worker` 与 MiniMax 独立凭证）执行重型媒体生成。
6. **发布轴与多租户安全边界**
   - 控制面代码（Master）、出站代理（Egress，需 `--egress`）、容器源码热包（Runtime Source Release）与容器基础镜像（Dockerfile）四轴分离，按影响面最小化发布与秒级回滚。
   - 多租户容器代理路由三处同步（`gateway/src/server.ts`、`bridgeApiAllowlist.ts`、`commercial/src/http/router.ts` `BLOCKED_FOR_USER_RULES`）由 `npm run check:route-sync` 机械校验；系统级高危操作经 `ActionPolicy` 与回合隔离的确认卡（`system_proposal` / `present_task_approval`）受控执行。
