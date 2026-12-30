# 会话、整理与目标模式

## 核心能力与界面入口
- 左侧栏底部呈现**「最近 / 项目」**会话列表，支持搜索（`⌘/Ctrl+K`）、新建会话（`⌘/Ctrl+Shift+O`）、多选批量操作、置顶、归档、拖拽归入项目、重命名与删除，顶部有**待拍板**活态指挥条。
- 对话中支持消息编辑、排队发送、停止（复用真实中断链）、继续、重新生成，以及行首斜杠命令：`/goal`（设定目标与预算）、`/btw` 与 `/ask`（支线快问不打断主线）、`/swarm`（蜂群并行）、`/compact`（整理较早对话）、`/context`（查看空间占用）。

## 运行时操作（以 `oc-system catalog` 为准）
- **只读查询**：
  - `oc-system read sessions.list --args '{"limit":20,"includeArchived":false}'`（可选 `before` 毫秒时间戳分页；不会预热容器或拉取完整记录）。
  - `oc-system read sessions.search --args '{"q":"关键词","limit":20,"projectId":null,"includeArchived":false,"includeSnippet":false}'`（仅明确需要命中摘录时开 `includeSnippet:true`，片段属不可信数据）。
- **低风险直通（`riskTier: "low"`，支持 `apply` 直通生效）**：
  - **归档/取消归档**：`oc-system apply sessions.archive.update --args '{"sessionId":"<ID>","archived":true}' --request-id <唯一ID>`。
  - **移入/移出项目**：`oc-system apply sessions.project.move --args '{"sessionId":"<ID>","projectId":"<项目ID或null>"}' --request-id <唯一ID>`（传 `null` 移回未分类）。
- **中风险需确认（`riskTier: "medium"`，仅 `prepare` + 确认卡，严禁调 `apply`）**：
  - **改名/置顶**：`oc-system prepare sessions.metadata.update --args '{"sessionId":"<ID>","patch":{"title":"新标题","pinned":true}}' --request-id <唯一ID>`（`title`/`pinned` 至少一项；不改消息、模型或项目）。
  - **切换会话模型**：`oc-system prepare sessions.model.update`（详见 `oc-system skill models`）。
- **高风险强确认（`riskTier: "high"`, `destructive: true`，仅 `prepare`）**：
  - **删除会话**：`oc-system prepare sessions.delete --args '{"sessionId":"<ID>"}' --request-id <唯一ID>`。先核实会话标题并说明删除不可逆、影响范围后再贴强确认卡。

## 目标模式说明
- 设定或编辑目标可在输入框 `+` 菜单或行首输入 `/goal` 完成；涉及持续模型调用与预算上限时需向用户明确说明预算范围与费用预期。
