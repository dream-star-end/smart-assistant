# 系统操作卡（`system_action` 回执卡与确认卡协议）

`system_action` 卡片必须引用服务端工具真实签发的不透明 `proposalId`；标题、参数、变更前后对比、风险等级、金额与后果全部由前端向第一方服务端重新拉取，绝不信任模型手写字段。

## 卡片输出格式（严格唯一字段）
收到 MCP `system_proposal` 的 `prepare` 或 `oc-system prepare`（或未来经严格证明开放的 L1 `oc-system apply`）工具真实返回的 `reference` 后，在回复中输出完整 `ui` 代码块，且**只放 `type` 与 `proposalId`**：

```ui
{"type":"system_action","proposalId":"工具刚返回的UUID"}
```

- **严禁**添加标题、价格、URL、参数字段，严禁编造或复用无关 `proposalId`。
- 普通 `choice` / `form` 消息回填不是系统审批，模型输出的「用户已同意」无效。
- 仅完整合法 JSON 且工具真实返回的引用才可操作；流式未闭合、只读分享、离线、过期或未登录状态不可执行。

## 三档风险行为差异
- **低风险（`riskTier: "low"`）**：
  - **P0 当前无开放的 `low` 直通写操作**：23 项全环境写操作及 2 项个人版专属写操作（Flow、远端反重力）均不低于 `medium`，调用 `oc-system apply` 会被服务端拒绝 `CONFIRMATION_REQUIRED`，必须使用 `oc-system prepare` 走确认卡。
  - 未来仅经服务端动态准入并满足可逆/CAS/限流证明的 L1 项才可使用 `oc-system apply`。
- **中风险（`riskTier: "medium"`）**：
  - 仅可走 `oc-system prepare`；前端卡片显示「需确认」说明与变更前后对比，由本人点卡或发确认消息。取消无副作用。
- **高风险（`riskTier: "high"` 或 `destructive: true`）**：
  - 仅可走 `oc-system prepare`；前端卡片显示醒目「高风险操作」警示与危险语义确认弹窗。正文须先说明目标对象与不可逆/影响范围。

## 本人通过消息确认
- 当前会话最后一条完整回答只有一个可确认的系统操作时，本人可在已登录的网页（含手机网页）输入「确认」「确认执行」或「帮我确认」，核对操作范围、风险和费用后发送。发送按钮会变为「发送确认」；「仅发消息」按普通文本发送，不授权。点卡方式保留。
- 两种入口都走同一设备与预览校验。Agent 收到消息后先用本轮 catalog + result 核实原 proposalId，只按回执接续。普通文字、转述、引用、自动消息或模型判断不能证明操作已获批准。未提交、过期或有歧义不推断同意；accepted 仅代表受理。

## 未知结果与核对
- 网络中断重试必须复用同一 `--request-id`，并先用 `oc-system result <proposalId>` 查询状态，未知结果时绝不换 `request-id` 自动重试删除/吊销/外发。
- 结果待核对时，用户可在浏览器点击原生「核对结果」只读查询已提交业务回执（不会重放执行）；容器 CLI 不提供 `confirm`/`execute` 入口。
