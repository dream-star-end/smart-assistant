# OpenClaude V6.2 · 协议先行重构架构总规范（Protocol-First Agent OS Spec · SSoT）

> **版本与地位**：V6.2 唯一权威总蓝图（2026-12-16 · 基于 `HEAD cc111a8e2` 实测、五大家族异构评审、969+ 硬上限实扫及近 30 天 274 次修复提交与 5,200+ 回合真实事故反推定稿）。  
> **正式废弃旧文档冲突项**：本规范正式取代并废弃 `blueprint-kernel-rsi.md` 中 §4.2（单机 2/3 quorum WAL）、§7–8（个人版 800 轮 DID + 8 张重表），以及 `blueprint-ux.md` 中「全局 Auto 路由自动选模型/降级思考深度」设计；严守 2026-11-20「主脑旗舰强模型显式掌舵、永不黑盒降级」红线。

---

## 0. 第一性原理：协议定生死，实现可随时替换

过去 30 天全仓 979 次提交中有 **274 次是救火式修复（28.0%）**，同时沉淀出 **969+（全仓预计 2,500+）处 AI 随手拍脑袋写死的硬上限**、**405 次前端空白视口**、**74 次归入 `other` 的黑盒恢复原因**、**12 次媒体工坊状态撕裂** 与 **提示词白名单 vs 远端车道策略双写漂移**。

根因不是某段代码写差了，而是**层与层之间缺少完备、机器可验证的协议（Protocol）**——没有协议约束，任何新功能、新引擎、新模型在改代码时都会各自发明一套写权、一套上限、一套错误码、一套同步胶水，最终必然陷入「东补西补」。

**V6.2 协议制定五条宪法**：
1. **先冻协议，再写实现**：任何新能力、新引擎、新页面、原生加速（Rust/Go）必须实现既定协议；实现细节可分波次迭代替换，但协议不变量不可破坏。
2. **每个域只有一个权威事实源（Single Source of Truth）**：执行看 `PG Step Journal`，声明看 `Manifest`，大对象看 `Artifact Store`，展示看 `Lossless Tape`，计量看 `metrics-registry.yaml`——**零双写、零双权威**。
3. **对外拥抱开放标准，对内死守差异化护城河**：对外边界统一收归唯一 `protocol-adapters/` 对齐 **MCP（2026-07-28） / OTel `gen_ai.*` / AG-UI & A2UI / A2A v1.0**；对内死守 **防注入 `SystemActionBlock`（`previewHash+nonce`）+ 无损 Tape/Epoch 恢复 + 主脑零黑盒降级** 三大护城河。
4. **反静默、反黑盒、反永久双轨**：禁止静默截断（必返回 `artifact_ref` / `next_cursor`）、禁止未分类 `other` 吞错、禁止无 `expires_after` 的永久兼容层。
5. **物理底线机械化（0 阻断 LLM）**：本地 `pre-push < 10s`，所有协议契约、硬上限登记、安全红线由纯机械门禁守护；90 天零命中的死门自动淘汰。

---

## 1. 横切协议脊柱（Universal Envelope & Identity Spine）

所有 8 大协议共享同一套不可变标识、时序与幂等脊柱，杜绝跨层 join 靠猜、断链与重复副作用：

| 脊柱字段 | 权威生成方 | 语义与硬不变量 |
|---|---|---|
| `schema_v` | 协议包 `@openclaude/protocol` | 显式契约版本；破坏性变更必升主版本，拒绝静默宽容旧写者 |
| `traceparent` | 入口网关（W3C Trace Context） | 全链路唯一因果串联键（UI → Master → Container → Remote Lane → Tool → DB），**不作业务主键** |
| `root_task_id` | 准入层（稳定 UUID） | 用户原始根任务主键；重试、子委派、后台续跑全部折回此分母 |
| `process_id` / `parent_process_id` | `AgentProcess` 调度内核 | 逻辑进程树标识（PG Journal 行，非 OS PID）；取消与预算沿树硬传播 |
| `lease_epoch` | 租约管理器（单调递增 bigint） | **写权唯一凭据（PID 不是所有权）**；旧 epoch 任何提交、发帧、扣费、兑换令牌一律机械拒收 |
| `step_seq` / `event_seq` | `PG Step Journal`（进程内单调） | 崩溃恢复、断连重放、暂停/转向（`SIGPAUSE`/`SIGSTEER`）的精确生效水位 |
| `effect_id` | 工具/外部写意图发起点 | 跨重试稳定的副作用幂等键（**不含 `attempt_no`**）；外部写前记 `intent`，状态不明必落 `UNKNOWN` 人工对账 |
| `capability_id@ver` | `Manifest Registry` | 能力/工具/模型/上限的唯一声明引用，绑定风险分级与埋点元数据 |
| `artifact_digest` | `Artifact & Provenance Store` | 内容寻址 SHA-256 句柄；大文本、文件、VFS Diff、脱敏评测产物一律传句柄不塞 PG 行或日志标签 |
| `build_sha` / `runtime_digest` | 宿主签名发布清单 | 控制面、容器镜像与规则版本的精确血缘，保证前后量化对比与回滚同树可证 |

---

## 2. 协议驱动全景架构图（三张核心图）

### 图 1：OpenClaude V6.2 八大一等协议（OCP-01 ~ OCP-08）全景分层架构图

```mermaid
flowchart TB
  subgraph Shells["多形态人机壳层（全部只是 OS Shell · 既有 Web UI 冻结 0 改动）"]
    WebLegacy["既有 Web 工作台（冻结不动）"]
    NewPages["同风格净室新页（/actions · #tab=systemEval · #tab=traceWaterfall · #tab=rsiCockpit）"]
    OtherClients["Mobile（SQLite WAL + /m/decision） · Desktop · IM / 微信 · CLI"]
  end

  subgraph P6["OCP-06 · Surface, Stream & Projection 协议（AG-UI/A2UI 语义 + 无损 frameSeq/Tape）"]
    SurfProto["统一前端事件流 · 断连零放弃恢复 · 空白视口自愈 · 富工作台草稿投影 · 130KiB 懒闭包"]
  end

  subgraph ControlPlane["OS 控制与声明核心（协议驱动 · 单一事实源）"]
    P1["OCP-01 · Manifest & Registry 协议（Capability · Model/Lane · LimitRegistry L0-L3 · Metrics YAML）"]
    P2["OCP-02 · Process, Journal & Effect 协议（PG Step Journal+Outbox · lease_epoch · effect_id · Cancel树）"]
    P4["OCP-04 · Capability, Auth & HITL 协议（L0-L3 权限推导 · 宿主凭证代注 · SystemActionBlock 防注入）"]
    P7["OCP-07 · World State, Memory & Event Bus 协议（双时态失效链 · VFS黑板 · OS事件总线 · Sleep-time）"]
  end

  subgraph ExecPlane["执行与资源平面（可替换实现 · 强围栏隔离）"]
    P3["OCP-03 · Engine Driver & Remote Lane 协议（Session Fencing · Tool-Broker无感续签 · 4类标准错误机 · 主脑防降级）"]
    P5["OCP-05 · CoW VFS, Sandbox & Artifact 协议（bwrap+overlayfs 毫秒fork/diff · 1.5GB轻基座 · 内容寻址血缘 · 反静默截断）"]
    HostQoS["Host Resource Admission & Auto-GC 协议（服务 > 发布 > 测试 > 后台 · 磁盘88%熔断与自动回收）"]
  end

  subgraph GuardPlane["观测、量化评估、门禁与保命闭环"]
    P8["OCP-08 · Telemetry, Eval, Gate & L1 Survival 协议（OTel gen_ai.* + 6+1埋点含limit.hit · 三层门禁+90天死门淘汰 · 唯一Rust Oxc提取 · 外置RSI与L1双热备0.1s幂等回滚）"]
  end

  WebLegacy --> SurfProto
  NewPages --> SurfProto
  OtherClients --> SurfProto
  SurfProto <--> P2
  SurfProto <--> P4
  SurfProto <--> P7
  P1 -. "声明式驱动与机械校验" .-> P2
  P1 -. "声明式驱动与机械校验" .-> P3
  P1 -. "声明式驱动与机械校验" .-> P4
  P1 -. "唯一指标与上限字典" .-> P8
  P2 <--> P3
  P2 <--> P5
  P4 --> P3
  P4 --> P5
  P7 <--> P5
  HostQoS -. "物理配额与QoS准入" .-> P2
  HostQoS -. "物理配额与QoS准入" .-> P5
  P2 --> P8
  P3 --> P8
  P5 --> P8
  SurfProto --> P8
  P8 -. "L1独立热退 & RSI提案(禁改考卷)" .-> P1
```

---

### 图 2：五大「单一事实源（SSoT）」防漂移派生图（根治“东补西补”的核心机制）

```mermaid
flowchart LR
  subgraph SSoT["五大不可分叉的单一事实源（Single Sources of Truth）"]
    M["1. Manifest SSoT（Capability / Model / LimitRegistry / Protocol）"]
    J["2. Execution SSoT（PG Step Journal + Outbox + Lease Epoch）"]
    A["3. Artifact SSoT（内容寻址不可变大对象 + VFS Snapshot + 血缘）"]
    T["4. Display SSoT（Lossless Turn Tape · 展示唯一权威）"]
    E["5. Metrics SSoT（metrics-registry.yaml · 唯一指标与门禁口径）"]
  end

  subgraph Derived["全部下游均为受控派生 / 投影（禁止反向篡改与手工双写）"]
    D1["MCP Schema · 提示词白名单 · 远端车道策略 · L0-L3 权限 · UI入口"]
    D2["AgentProcess 状态 · 恢复点 · effect_id 对账 · 取消传播 · 计费结算"]
    D3["反静默截断句柄 · 媒体工坊/文档版本草稿 · Harbor 零成本重判产物"]
    D4["live_frames 分段投影 · Web/Mobile/Desktop/IM 聊天时间线"]
    D5["Admin /systemEval 页 · Gate-0 机械门禁 · 90天死门淘汰 · 外置 RSI Pareto"]
  end

  M --> D1
  M -. "limit.hit / 零新魔法上限门" .-> D5
  J --> D2
  J --> D4
  A --> D3
  T --> D4
  E --> D5
  D2 --> D5
  D3 --> D5
```

---

### 图 3：单次任务跨协议生命周期与异常自愈流（端到端闭环）

```mermaid
sequenceDiagram
  autonumber
  participant Shell as 人机壳层 (OCP-06)
  participant Manifest as 声明与上限 (OCP-01/04)
  participant Kernel as 逻辑进程内核 (OCP-02)
  participant Lane as 引擎与远端车道 (OCP-03)
  participant VFS as CoW沙箱与产物 (OCP-05)
  participant Eval as 埋点/评估/L1 (OCP-08)

  Shell->>Manifest: 提交根任务 (携带显式模型/深度与 traceparent)
  Manifest-->>Kernel: 校验能力/风险级/主脑不降级/动态预算配额 (拒绝则显式分类返回)
  Kernel->>Kernel: PG 单事务写 Step Journal + 分配 lease_epoch + 绑定 root_task_id
  Kernel->>VFS: 按需毫秒级 CoW fork 工作区 (仅文件系统，不复制进程树)
  Kernel->>Lane: 派发执行 (携带 Launch Fence + 剩余 Deadline + 短时 Capability Token)
  Note over Lane: 遇服务重启自动续签 Tool-Broker；遇会话错位自动隔离重建；外部写先记 effect_id intent
  Lane-->>VFS: 大输出落 Artifact 返回句柄 (严禁静默截断)
  Lane-->>Kernel: 返回步骤结果或 4 类标准错误 (PERMANENT/RETRYABLE/REAUTH/RESYNC)
  Kernel->>Kernel: 校验 lease_epoch -> 原子推进 Journal + Outbox (旧 epoch 拒收)
  Kernel-->>Shell: 经 AG-UI/frameSeq 分段投影推送 (断连按水位零丢失补齐)
  Kernel-->>Eval: 异步批写 6+1 最小事实 (含 limit.hit / user_explicit_model / outcome)
  Eval-->>Eval: 同源更新 /systemEval Scorecard · 触发事故转 Eval · 异常由 L1 0.1s 幂等热退
```

---

## 3. 八大核心协议（OCP-01 ~ OCP-08）精炼契约总表

| 协议编号与名称 | 解决的真实顽疾（对号入座） | 核心协议契约与不变量（实现可演进，契约不可破） | 外部标准与保留护城河 |
|---|---|---|---|
| **OCP-01 · Manifest & Registry** | 969+（全仓 2,500+）拍脑袋硬上限；提示词与远端白名单双写漂移；+50 能力 400+ 手工同步件 | ① **Capability Manifest** 声明 `effects` 自动推导 L0–L3 风险并派生 schema/权限/埋点/eval 骨架；② **Model & Lane Catalog** 单源驱动提示词、UI 与远端校验；③ **LimitRegistry（L0–L3）** 强制 6 字段（含 `rationale/on_hit/expires_after`），`CFG-UNREGISTERED-HARD-LIMIT` 拦截新魔法数；④ **`metrics-registry.yaml`** 唯一指标源。 | 统一收口于 `protocol-adapters/`；所有动态边界经 `limits.enforce()` 触发 `limit.hit`。 |
| **OCP-02 · Process, Journal & Effect** | 5 套写权打架；CoW 无法撤回外部副作用；660s 超时遗留孤儿进程；跨天任务靠 cron/leftover 拼补丁 | ① `AgentProcess` 为 PG 逻辑进程（非 OS 进程 fork），状态机 `CREATED→RUNNING⇄SUSPENDED/WAITING_HUMAN→TERMINAL`；② `PG Step Journal + Outbox` 唯一推进执行权；③ `lease_epoch` 强围栏写权；④ 外部写前落 `effect_id` intent（不含 `attempt`），状态不明必入 `UNKNOWN` 人工对账；⑤ `Deadline/Cancel` 沿进程树硬传播。 | 借鉴 **DBOS**（零新集群）；旧兼容路径强制带 `expires_after` 与流量归零删除条件。 |
| **OCP-03 · Engine Driver & Remote Lane** | 64 次远端续接 fix；`ANTIGRAVITY_CONVERSATION_MISMATCH` 连崩；重启后 `broker_http_401` 锁死；74 次 `other` 黑盒；M4/Codex 非完整流乱重试 | ① **Remote Launch/Session Fencing**：绑定 `(session, launch_id, epoch)`，错位自动隔离重开而非死循环；② **Tool-Broker 自动无感续签**：重启自动换票，消灭 401 僵死；③ **4 类标准终态错误机**（`PERMANENT / RETRYABLE / REAUTH / RESYNC`），清零 `other`；④ `llm.call` 强校 `user_explicit_model`（主脑永不黑盒降级）；⑤ 非完整流独立隔离结算。 | 对外工具调用全面对齐 **MCP（2026-07-28 无状态 Streamable HTTP / Tasks）**。 |
| **OCP-04 · Capability, Auth & HITL** | `host 'cmd'` 粗粒度越权；Shell 正则可绕过；系统确认卡被错误混入通用审批的风险 | ① 废除任意 shell 透传，收敛为声明式白名单宿主 RPC Broker；② **Gondolin 式宿主凭证代注**：密钥永不落容器 env，仅在受控代理层按域名代注；③ 短时最小权限 Capability Token 绑 `lease_epoch`；④ **`SystemActionBlock` 独立安全轨**（`previewHash + nonce + identity` 本人复核，绝不混入 `/api/me/pending-decisions` 4 源通用审批）。 | 保留并升维 `SystemActionBlock` 与 `actionPolicy` 四档引擎为 OS 核心安全护城河。 |
| **OCP-05 · CoW VFS, Sandbox & Artifact** | 17.5GB 胖容器冷启 13–34s；非 Git 实验无毫秒回滚；大输出静默截断丢信息；媒体工坊草稿版本撕裂 | ① 统一 `vfs://<ws>@<snap>/<path>`，支持 `fork/snapshot/diff/rollback`（L0 `bwrap+overlayfs`/Reflink 毫秒级文件系统隔离，L1 1.5GB 轻基座+只读卷，L2 预留 MicroVM）；② **Artifact & Provenance Store** 内容寻址存大对象与全链血缘；③ **反静默截断契约**：超限必返回 `{truncated:true, shown, total, artifact_ref|next_cursor}`。 | 吸收 **Turso AgentFS / XFS Reflink / Harbor** 产物存盘零成本重判范式。 |
| **OCP-06 · Surface, Stream & Projection** | 405 次前端空白视口；39 次 WS 断连放弃；3,386MB `live_frames` 逐帧单事务；Desktop/Mobile 0% 复用与串台；130 KiB 首屏预算 | ① `Tape/Journal` 是唯一权威，`live_frames` 改为分段批量写入的可重建投影；② 前端三层契约（`client-core` 零 DOM 核 ↔ Thin Hook Adapter ↔ 冻结旧 UI / 同风格净室新页）；③ 唯一 `http.ts` 刷新权威（`buildRequest` 只造请求）；④ 强制 **后台切回空白视口自愈 + 断连零放弃恢复** 与 **富工作台草稿投影**；⑤ 130 KiB 首屏闭包硬门。 | 前端事件语义对齐 **AG-UI / A2UI**；保留无损 `frameSeq/_writeEpoch` 护城河。 |
| **OCP-07 · World State, Memory & Event Bus** | Touch-to-Renew 让陈旧事实永生；跨天 Goal 无机器可读状态；`AutoDream` 仅 300 字摘录去重 | ① 记忆强制**双时态 4 字段** `(valid_from, valid_to, recorded_at, superseded_by)`，新事实自动封闭旧事实并传播删除；② VFS 项目级 **World State 黑板**（CAS 原子读写）；③ OS 级 **Typed Event Bus**（Webhook/Cron/子进程/文件事件统一路由至 `/actions`）；④ 热路径只读冻结保 55m KV Cache，空闲期受控预算 **Sleep-time Compute**（只写候选不直改权威）。 | 吸收 **Graphiti 双时态** 与 **Letta Sleep-time Compute**（绝不引图数据库）。 |
| **OCP-08 · Telemetry, Eval, Gate & L1 Survival** | 门禁 59.5s / `tsc` 535s；磁盘冲 94% 与构建测试撞车；4 次补偿回滚失败；无前后量化基准 | ① **OTel `gen_ai.*` + 6+1 薄埋点接缝**（含 `limit.hit`，异步批写，表限 ≤200MB，禁原文/密钥/思维链）；② **三层治理**（Hard `<10s` 本地闭包 / Trend 连续两窗 >15% 报警含 88 帧 Nightly / Pure + **90 天死门淘汰律**）；③ **Host Resource Admission & Auto-GC** 统一排程服务/发布/测试/GC；④ 唯一原生 Rust（CI 预编译 **Oxc+Rayon** 语法提取）+ 独立验证 Go **`tsgo`**；⑤ 宿主 Root **L1 双热备 0.1s 幂等回滚 + `oc-rsi-watch.timer`** + 外置 **RSI（Incident→Eval + Harbor + GEPA Pareto，禁改考卷）**。 | 对齐 **W3C Trace + OTel GenAI**；仅外边界预留 **A2A v1.0**。 |

---

## 4. 协议先行视角下的“先做什么、后做什么”（精简 5 波次落地节奏）

协议一旦冻结，**实现完全可以小步快跑、逐协议垂直点亮，每波都有硬指标 delta 可看**：

1. **Wave 0 · 冻协议、立表计、保命与立竿见影止血（1–2 周）**：
   - 冻结 `OCP-01`（`Manifest / LimitRegistry / metrics-registry.yaml`）与 `OCP-08`（6+1 埋点接缝 + `packages/eval-telemetry` ≤1.5k LOC + 只读 `/admin.html#tab=systemEval`），在 `HEAD cc111a8e2` 拍出不可变 **`BaselineManifest`**；
   - 落地 Gate-0 PR1–PR4（含 `CFG-UNREGISTERED-HARD-LIMIT`、宿主机 `ensureRollback` 双热备 + `oc-rsi-watch.timer` + **Host Auto-GC** 解决 89%/94% 磁盘危机）；
   - 落地 3 项零风险性能治本：`entrypoint` 去 `npx/tsx`、`oc-trace` 单 PG 会话先查索引、`outboundPersistQueue` 分段微批写。
2. **Wave 1 · 点亮 `OCP-03`（远端止血）与 `OCP-06`（前端解耦 + 净室新页）**：
   - 修通近 30 天头号痛点：Remote Launch Fencing + Tool-Broker 自动续签 + RPC 取消硬传播 + 4 类标准错误机（清零 `other`）；
   - 前端旧工作台 0 像素改动静默解耦 + 根治 **405 次空白视口 & 39 次 WS 断连放弃**；同步上线同风格净室页 Admin `#tab=traceWaterfall` / `#tab=rsiCockpit` 与 User `/actions`（+只读 `system-actions/pending`）。
3. **Wave 2 · 点亮 `OCP-02 / OCP-04 / OCP-05`（垂直切片切入 Agent OS 真微内核）**：
   - 第一条垂直切片让 `AgentProcess`（PG Step Journal + `effect_id` + `lease_epoch`）接管完整 Turn，旧 dispatch 挂 `expires_after` 退出时钟；
   - 落地 `bwrap+overlayfs` 毫秒级 CoW 沙箱 + 宿主凭证代注 + 反静默截断 `Artifact Store`，拿**媒体工坊/任务板**做首批富交互验证；
   - 离线 CI 并行对拍唯一原生 Rust（Oxc 事实提取）与 Go 版 `tsgo`，零漏报且端到端提速才切换。
4. **Wave 3 · 点亮 `OCP-07`（双时态记忆、World State、Event Bus 与三端实接）**：
   - PG 记忆加双时态 4 字段 + VFS 项目级 World State 黑板 + OS Event Bus + 受控 Sleep-time Compute；
   - `apps/mobile`（原生 SQLite WAL + `/m/decision/:id`）与 `apps/desktop` 实接 `client-core`，消除跨端串台；拆除过渡桥与到期旧路径。
5. **Wave 4 · 点亮外置工程 RSI 闭环（零污染共用主干）**：
   - 启动个人版独立外置 RSI 守护：消费 `/systemEval` 与 `Artifact Store`，运行 **Incident-to-Eval 最小复现 + Harbor 产物零成本重判 + GEPA Pareto（含 `LimitRegistry` 弹性预算旋钮）**，以受控 PR 走 `dogfood` 机械快轨持续单调进化。
