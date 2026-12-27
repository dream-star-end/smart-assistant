# `oc-system` 全量操作与风险分层速查

> 运行时请以 `oc-system catalog` 返回的本人当前可用目录为准（**53 项全环境操作 + 3 项个人版专属管理员操作（Google Flow 2 项、远端反重力 1 项）= 56 项**）。`--request-id` 每次新提议使用唯一标识（如 UUID）；断流重试复用同一 `--request-id`，先用 `oc-system result <proposalId>` 或 `--request-id <key>` 查询状态。

## 1. CLI 命令模式

```bash
# 1) 查看本人可用操作目录（按页）
oc-system catalog --limit 50

# 2) 只读查询
oc-system read <operationId> --args '{"...":"..."}'

# 3) 中/高风险提议（冻结快照，绝不直接执行；当前 P0 策略下全部写操作均走此路径）
oc-system prepare <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 返回 {"proposal": {...}, "reference": {"type": "system_action", "proposalId": "<uuid>"}}
# 回复中贴出 ```ui {"type":"system_action","proposalId":"<uuid>"} ``` 请用户点确认。

# 4) 低风险直通执行（仅当未来某操作经服务端动态准入评估为 riskTier === 'low' 时放行）
oc-system apply <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 注意：当前 P0 策略下无开放的 low 直通写操作，调用 apply 会被服务端 fail-closed 拒绝（CONFIRMATION_REQUIRED），请一律改用 prepare。

# 5) 查询本人提议/操作结果
oc-system result <proposalId>
oc-system result --request-id <原request-id>
```

---

## 2. 只读操作清单（`oc-system read`，共 30 项全环境 + 1 项个人版 Flow 专属）

### 2.1 普通用户与管理员通用只读（`user` / `admin`，共 25 项）

| 领域 | `operationId` | 常用参数 | 返回摘要（脱敏） |
|---|---|---|---|
| 账户与容器 | `account.profile.get` | `{}` | 邮箱、昵称、角色、注册时间、组织、OAuth/GitHub/微信/QQ 绑定状态（零密钥） |
| 账户与容器 | `org.self.permissions` | `{}` | 本人在当前活跃组织中的最小权限边界（仅 `orgRole`/`canManageBilling`/`billingEnabled`） |
| 账户与容器 | `agent.status.get` | `{}` | 当前容器观测状态与最后活跃时间（不启动容器、不暴露宿主机/镜像信息） |
| 开发者 API | `devapi.keys.list` | `{}` | 本人 API Key 列表（`id`/`label`/`key_prefix`/配额/过期，零明文与哈希） |
| 偏好设置 | `preferences.read` | `{}` | 本人服务端偏好快照（主题、默认模型、思考深度、交互开关、通知、Auto-Dream 等） |
| 模型 | `models.available.list` | `{}` | 本人可用模型目录、单价、锁定项与降级标记 |
| 模型 | `sessions.model.get` | `{"sessionId":"..."}` | 指定本人会话保存的模型选择 |
| 会话 | `sessions.list` | `{"limit"?:20,"before"?:ms,"includeArchived"?:false}` | 本人会话列表 |
| 会话 | `sessions.search` | `{"q":"...","limit"?:20,"projectId"?:null,"includeArchived"?:false,"includeSnippet"?:false}` | 本人会话检索（`includeSnippet` 仅需片段时开，属不可信数据） |
| 项目与资产 | `projects.list` | `{}` | 本人项目列表 |
| 项目与资产 | `projects.get` | `{"projectId":"...","includeInstructions"?:false}` | 项目详情（`includeInstructions` 仅需指令时开） |
| 项目与资产 | `projects.deleted.list` | `{}` | 30 日内可恢复的已删项目 |
| 项目与资产 | `project.assets.list` | `{"projectId":null,"limit"?:100}` | 项目/资料库资产元数据（不含直链与路径） |
| 项目与资产 | `sessions.workspace-policy.get` | `{"sessionId":"..."}` | 会话工作区策略 |
| 插件与 MCP | `plugins.list` | `{}` | 本机与运行时插件/连接器列表、启停态与已连账号数 |
| 插件与 MCP | `mcp.remote.list` | `{}` | 本人远程 MCP 列表（仅 `hasCredentials`/`headerKeys`/`queryParamKeys`，零密文） |
| 专家与技能 | `agents.list` | `{}` | 全能助手、平台预设与已安装专家及能力就绪态 |
| 专家与技能 | `skills.installed.list` | `{"kind"?:"skill"|"agent"|"connector"}` | 本人已安装市场能力清单 |
| 站内通知 | `notifications.count` | `{}` | 本人未读通知数 |
| 站内通知 | `notifications.list` | `{"unreadOnly"?:false,"limit"?:20,"offset"?:0,"includeBody"?:false}` | 通知列表（正文不可信，仅需时传 `includeBody:true`） |
| 用量与计费 | `billing.usage.report` | `{"window"?:"24h"|"7d"|"30d","project"?:"all"|"none"|"<uuid>","includeLedger"?:false}` | 聚合用量统计快照 |
| 用量与计费 | `billing.plans.list` | `{}` | 当前可用充值/加量包方案（含首充资格） |
| 用量与计费 | `billing.subscription.plans` | `{"scope":"user"|"org"}` | 个人/企业订阅档位 |
| 用量与计费 | `billing.subscription.get` | `{}` | 本人订阅与双钱包（套餐期内 + 钱包）余额 |
| 用量与计费 | `billing.order.get` | `{"orderNo":"..."}` | 本人订单状态与金额积分（不含支付凭据） |

### 2.2 平台管理员专属只读（仅实时 `admin` 角色，共 5 项全环境 + 1 项个人版 Flow 专属）

| `operationId` | 常用参数 | 返回摘要（脱敏） |
|---|---|---|
| `admin.ops.overview` | `{}` | 平台一键体检（活跃/营收/请求/告警/账号池/容器/待审） |
| `admin.users.lookup` | `{"query":"...","limit"?:5}` | 按邮箱/ID/昵称查用户余额与状态（零敏感字段） |
| `admin.pools.summary` | `{"onlyDegraded"?:false}` | 订阅账号池统计与脱敏异常账号摘要 |
| `admin.models.list` | `{"query"?:"...","onlyEnabled"?:true}` | 模型上架开关、仅管理员可见与输入/输出定价 |
| `admin.settings.list` | `{"onlyOverridden"?:false}` | 白名单可配置系统设置项当前值与默认值（零密钥） |
| `admin.pools.flow-status` *(个人版 Flow 专属)* | `{}` | 查看个人版 Google Flow 共享接单与配乐状态（限实例所有者 `main` 会话） |

---

## 3. 低风险直通写操作（`riskTier: "low"`）

- **当前 P0 策略下无开放的 `low` 直通写操作**：后端安全闸门（`legacyWriteAdapter` + `preferenceOperations`）将全部 23 项全环境写操作及 2 项个人版专属写操作统一约束为不低于 `medium`，对任一写操作调用 `oc-system apply` 均会被服务端拒绝并返回 `CONFIRMATION_REQUIRED`。
- 所有写操作现阶段一律使用 `oc-system prepare` 生成确认卡交由本人在浏览器确认。未来仅当服务端对特定可逆操作动态放开 L1 准入时，才按 `catalog` 返回的实时 `riskTier` 使用 `apply`。

---

## 4. 中风险需确认写操作（`riskTier: "medium"`，仅 `prepare` + 确认卡）

### 4.1 普通用户与管理员通用中风险（`user` / `admin`，共 15 项）

| `operationId` | 参数结构 | 说明 |
|---|---|---|
| `preferences.update` | `{"patch":{...}}` | 修改本人跨端偏好（`theme`、`default_model`、`default_effort`、`default_swarm_mode`、`running_send_behavior`、`intelligent_ui`、`input_prediction`、`hotkeys`、`notify_email`、`notify_telegram`、`qq_proactive_push`、`wechat_show_tool_calls`、`wechat_proactive_push`、`auto_dream_enabled`、`auto_optimizer_enabled`、`enabled_plugins`、`disabled_plugins`、`system_assistant_profile`、`system_assistant_recommendations`），P0 全字段均为 `medium` |
| `notifications.mark-read` | `{"messageId":"..."}` | 将单条站内通知标为已读 |
| `notifications.read-all` | `{}` | 快照冻结当前未读通知并全部标为已读（无未读时返回 `CONFLICT`） |
| `sessions.metadata.update` | `{"sessionId":"...","patch":{"title"?:"...","pinned"?:true}}` | 修改本人会话标题或置顶状态 |
| `sessions.archive.update` | `{"sessionId":"...","archived":true|false}` | 归档或取消归档本人会话 |
| `sessions.project.move` | `{"sessionId":"...","projectId":"..."|null}` | 将本人会话移入项目或移回未分类（`null`） |
| `sessions.model.update` | `{"sessionId":"...","modelId":"..."}` | 切换本人指定会话的模型（不改全局默认模型） |
| `projects.create` | `{"name":"...","color"?:"...","instructions"?:"..."}` | 新建项目 |
| `projects.update` | `{"projectId":"...","patch":{"name"?:"...","color"?:"...","instructions"?:"...","pinned"?:true,"archived"?:false}}` | 修改项目名称、颜色、指令、置顶或归档状态 |
| `projects.restore` | `{"projectId":"..."}` | 恢复 30 日内软删的项目 |
| `feedback.submit` | `{"description":"...","category"?:"...","sessionId"?:"..."}` | 提交产品问题或功能建议 |
| `plugins.toggle` | `{"slug":"...","enabled":true|false}` | 启用或停用插件 |
| `mcp.remote.create` | `{"name":"...","url":"https://...","slug"?:"...","transport"?:"...","enabled"?:false}` | 新增**免鉴权**远程 MCP（服务端强制 `auth_type: "none"` 且 `enabled: false`；带密钥服务走浏览器页粘贴配置） |
| `mcp.remote.update` | `{"serverId":"...","patch":{"name"?:"...","url"?:"...","transport"?:"...","enabled"?:true}}` | 编辑远程 MCP 基础信息（不含密钥字段） |
| `mcp.remote.toggle` | `{"serverId":"...","enabled":true|false}` | 启用或停用远程 MCP |

### 4.2 平台管理员专属中风险（仅实时 `admin` 角色，共 2 项）

| `operationId` | 参数结构 | 说明 |
|---|---|---|
| `admin.alerts.ack` | `{"ruleId":"..."}` | 确认（认领）正在触发的告警规则（冻结触发代次，冲突报 `CONFLICT`） |
| `admin.pools.reset-cooldown` | `{"accountId":"..."}` | 解除订阅账号冷却并恢复调度 |

---

## 5. 高风险强确认写操作（`riskTier: "high"`, `destructive: true`，仅 `prepare` + 强确认卡）

### 5.1 普通用户与管理员通用高风险（`user` / `admin`，共 4 项）

| `operationId` | 参数结构 | 风险提示要点 |
|---|---|---|
| `sessions.delete` | `{"sessionId":"..."}` | 删除本人会话及其记录，确认前明确标题与影响范围 |
| `projects.delete` | `{"projectId":"..."}` | 软删本人项目（30 日内可恢复，需告知关联会话影响） |
| `mcp.remote.delete` | `{"serverId":"..."}` | 永久移除远程 MCP 服务器配置 |
| `devapi.keys.revoke` | `{"keyId":"..."}` | 立即吊销该开发者 API Key，使用该 Key 的外部调用将立刻失效 |

### 5.2 平台管理员专属高风险（仅实时 `admin` 角色，共 2 项全环境 + 2 项个人版专属）

| `operationId` | 参数结构 | 风险提示要点 |
|---|---|---|
| `admin.users.adjust-credits` | `{"userId":"...","deltaCents":1000,"memo":"..."}` | 调整用户积分余额（单次不超过 ±¥100,000，不可扣成负数，详见 `oc-system skill admin-ops`） |
| `admin.settings.update` | `{"key":"...","value":...,"reason":"..."}` | 修改白名单非密钥标量系统设置，须明确全站影响范围 |
| `admin.pools.flow-enable` *(个人版 Flow 专属)* | `{"slot":1,"music":true,"recoverOnce":false}` | 验证并恢复已登记的 Google Flow 服务专窗（限实例所有者 `main` 会话） |
| `admin.pools.antigravity-reverify` *(个人版远端反重力专属)* | `{"profileId":"<UUID>"}` | 限实例所有者在 `main` 会话本人确认。仅对已登记、活跃但未就绪的远端反重力配置授权当前驱动策略并复验。按原预算实际消耗额度；受理后须回查就绪状态，不能直接宣称已恢复。 |

## 6. 安全刻意不代办项（仅指引浏览器亲自操作）

- **创建开发者 API Key**（明文仅创建瞬间展示一次，不可经 LLM 或回执账本存储）→ `设置 → 开发者 → 密钥与快速接入`
- **含认证密钥/Token 的远程 MCP** → 整理带占位符的 `mcpServers` JSON，引导至 `更多工具 → 插件 → + 添加插件 → 粘贴 MCP 地址或配置`
- **付款/充值/订阅/加量包、改密码、第三方 OAuth 绑定解绑、注销账号、上游凭证录入/模型改价/封禁用户等后台高危操作** → 给出对应安全界面路径，绝不索要凭据。
