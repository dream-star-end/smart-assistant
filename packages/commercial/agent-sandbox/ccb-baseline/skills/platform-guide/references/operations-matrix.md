# `oc-system` 全量操作与风险分层速查

> 运行时请以 `oc-system catalog` 返回的本人当前可用目录为准。`--request-id` 每次新提议使用唯一标识（如 UUID）；断流重试复用同一 `--request-id`，先用 `oc-system result <proposalId>` 查询状态。

## 1. CLI 命令模式

```bash
# 1) 查看本人可用操作目录（按页）
oc-system catalog --limit 50

# 2) 只读查询
oc-system read <operationId> --args '{"...":"..."}'

# 3) 低风险直通执行（仅服务端评估 riskTier === 'low' 时放行；自动落盘审计账本）
oc-system apply <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 返回 {"action": {...}, "reference": {"type": "system_action", "proposalId": "<uuid>"}}
# 回复中贴出 ```ui {"type":"system_action","proposalId":"<uuid>"} ``` 渲染已生效回执卡并同步前端，再简述改了什么。

# 4) 中/高风险提议（冻结快照，绝不直接执行）
oc-system prepare <operationId> --args '{"...":"..."}' --request-id <唯一ID>
# 返回 {"proposal": {...}, "reference": {"type": "system_action", "proposalId": "<uuid>"}}
# 回复中贴出 ```ui {"type":"system_action","proposalId":"<uuid>"} ``` 请用户点确认。

# 5) 查询本人提议/操作结果
oc-system result <proposalId>
```

---

## 2. 只读操作清单（`oc-system read`，共 24 项）

| 领域 | `operationId` | 常用参数 | 返回摘要（脱敏） |
|---|---|---|---|
| 账户与容器 | `account.profile.get` | `{}` | 邮箱、昵称、角色、注册时间、组织、OAuth/GitHub/微信/QQ 绑定状态（零密钥） |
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

---

## 3. 低风险直通写操作（`riskTier: "low"`，支持 `apply` 与 `prepare`）

| `operationId` | 参数结构 | 说明 |
|---|---|---|
| `preferences.update` *(动态 low)* | `{"patch":{...}}` | **仅含** `theme`、`intelligent_ui`、`input_prediction`、`hotkeys`、`notify_email`、`notify_telegram`、`qq_proactive_push`、`wechat_show_tool_calls`、`wechat_proactive_push`、`system_assistant_recommendations` 时判 `low` |
| `notifications.mark-read` | `{"messageId":"..."}` | 将单条站内通知标为已读 |
| `notifications.read-all` | `{}` | 将当前可见未读通知全部标为已读 |
| `sessions.metadata.update` | `{"sessionId":"...","patch":{"title"?:"...","pinned"?:true}}` | 修改本人会话标题或置顶状态 |
| `sessions.archive.update` | `{"sessionId":"...","archived":true|false}` | 归档或取消归档本人会话 |
| `sessions.project.move` | `{"sessionId":"...","projectId":"..."|null}` | 将本人会话移入项目或移回未分类（`null`） |
| `projects.create` | `{"name":"...","color"?:"...","instructions"?:"..."}` | 新建项目 |
| `projects.update` | `{"projectId":"...","patch":{"name"?:"...","color"?:"...","instructions"?:"...","pinned"?:true,"archived"?:false}}` | 修改项目名称、颜色、指令、置顶或归档状态 |
| `projects.restore` | `{"projectId":"..."}` | 恢复 30 日内软删的项目 |
| `feedback.submit` | `{"description":"...","category"?:"...","sessionId"?:"..."}` | 提交产品问题或功能建议 |

---

## 4. 中风险需确认写操作（`riskTier: "medium"`，仅 `prepare` + 确认卡）

| `operationId` | 参数结构 | 说明 |
|---|---|---|
| `preferences.update` *(动态 medium)* | `{"patch":{...}}` | 凡含 `default_model`、`default_effort`、`auto_dream_enabled`、`auto_optimizer_enabled`、`disabled_plugins`、`enabled_plugins`、`system_assistant_profile`、`default_swarm_mode`、`running_send_behavior` 任意一项即判 `medium` |
| `sessions.model.update` | `{"sessionId":"...","modelId":"..."}` | 切换本人指定会话的模型（不改全局默认模型） |
| `plugins.toggle` | `{"slug":"...","enabled":true|false}` | 启用或停用插件 |
| `mcp.remote.create` | `{"name":"...","url":"https://...","slug"?:"...","transport"?:"...","enabled"?:true}` | 新增**免鉴权**远程 MCP（仅 `authType: "none"`；带密钥服务走浏览器页粘贴配置） |
| `mcp.remote.update` | `{"serverId":"...","patch":{"name"?:"...","url"?:"...","transport"?:"...","enabled"?:true}}` | 编辑远程 MCP 基础信息（不含密钥字段） |
| `mcp.remote.toggle` | `{"serverId":"...","enabled":true|false}` | 启用或停用远程 MCP |

---

## 5. 高风险强确认写操作（`riskTier: "high"`, `destructive: true`，仅 `prepare` + 强确认卡）

| `operationId` | 参数结构 | 风险提示要点 |
|---|---|---|
| `sessions.delete` | `{"sessionId":"..."}` | 删除本人会话及其记录，确认前明确标题与影响范围 |
| `projects.delete` | `{"projectId":"..."}` | 软删本人项目（30 日内可恢复，需告知关联会话影响） |
| `mcp.remote.delete` | `{"serverId":"..."}` | 永久移除远程 MCP 服务器配置 |
| `devapi.keys.revoke` | `{"keyId":"..."}` | 立即吊销该开发者 API Key，使用该 Key 的外部调用将立刻失效 |

## 6. 安全刻意不代办项（仅指引浏览器亲自操作）

- **创建开发者 API Key**（明文仅创建瞬间展示一次，不可经 LLM 或回执账本存储）→ `设置 → 开发者 API → 密钥与快速接入`
- **含认证密钥/Token 的远程 MCP** → 整理带占位符的 `mcpServers` JSON，引导至 `插件 → 添加插件 → 粘贴 MCP 地址或配置`
- **付款/充值/订阅/加量包、改密码、第三方 OAuth 绑定解绑、注销账号、管理员高危操作** → 给出对应安全界面路径，绝不索要凭据。
