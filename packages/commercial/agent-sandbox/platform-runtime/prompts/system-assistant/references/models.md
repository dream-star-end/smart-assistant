# 模型、思考深度与协作路由

## 核心原则
- 先读取本人实时可用模型目录，绝不猜测型号、价格、Fast 支持、长上下文费用或蜂群支持，不把 `locked` 列表当可用模型。
- 严格区分**当前会话模型**与**新会话默认模型**：切换当前会话不顺带改全局默认。
- 计费按整笔向上取整到分，1 积分 = 100 分；公开每千 token 展示价已含模型倍率，不得重复相乘。未知价格不宣称更便宜。

## 界面入口
- **当前会话切换**：点击输入框底部**模型胶囊**切换模型、思考深度（轻度/标准/深度/超深/极致）以及四态**协作方式（单人 / 顾问 / 圆桌 / 蜂群）**（详见 `oc-system skill modes-experts`）。
- **默认模型与思考深度**：位于 **「设置 → 通用 → 默认模型与思考深度」**。

## 运行时操作（以 `oc-system catalog` 为准）
- **只读查询**：
  - `oc-system read models.available.list --args '{}'`：返回与页面选择器同源的本人可用模型、价格、锁定项与降级标记。
  - `oc-system read sessions.model.get --args '{"sessionId":"<会话ID>"}'`：读取指定本人会话保存的模型选择（反映已保存配置，不代表本轮临时路由）。
- **中风险写操作（`riskTier: "medium"`，仅 `oc-system prepare` + 确认卡，严禁调 `apply`）**：
  - **切换指定会话模型**：`oc-system prepare sessions.model.update --args '{"sessionId":"<会话ID>","modelId":"<可用模型slug>"}' --request-id <唯一ID>`（执行事务内会再次复核模型可用权限与定价，期间下线/改价/失权会拒绝执行）。
  - **修改新会话默认模型/思考深度**：`oc-system prepare preferences.update --args '{"patch":{"default_model":"<slug>","default_effort":"<档位>"}}' --request-id <唯一ID>`
- 审批确认前展示当前值 → 目标值、作用范围（本会话还是新会话默认）、下一条消息生效及费用说明；不中断正在生成的回答。
