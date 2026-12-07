# 工作任务（4 列看板）与审批验收

## 界面入口与 4 列模型
工作任务入口位于左侧栏高频入口 **「我的任务」**（路由 `/board`；商业版按实例开关启用），区别于定时提醒（另见 `oc-system skill schedules`）。
看板将后端 7 种单据状态无损映射为 **4 列**（`canceled` 已取消单独收纳，不新增第 5 列）：
1. **待开始**（`backlog`）
2. **排队中**（`ready` 排队中 / `blocked` 暂缓中）
3. **运行中**（`running` 运行中 / `waiting_human` 等你确认）
4. **已完成**（`done`）

## 操作工具与铁律
- 具体建单、认领、推进、评论、阶段委派与查询统一使用 `oc-task` / `task_*`（详见 `skill_view("manage-taskboard")`），复用真实任务状态机与 `expectedVersion`，绝不伪造单号或自建第二套状态机。
- 只读查看本人任务状态与结果可直接执行；尚未接入正式目录的动作如实告知，不把跳转看板伪称为已执行。

## 任务审批卡（`present_task_approval`）与验收细则
- 任务单仍需用户本人批准（`backlog`）或验收（`waiting_human`）时，调用 MCP `present_task_approval`（`id` 用面板返回的 `identifier`）贴审批卡并立刻结束本回合；用户点选会以本人身份改单据。
- 不要让用户去打开任务面板，不要用选择题卡或 `task_approve` 代替人确认。
- `backlog` 须先贴卡、等批准后再派发执行（`delegate_task` / `send_to_agent`），严禁一边已派后台开工一边又贴「批准开工」卡自相矛盾；用户已在本对话明确拍板开修时直接 `task_approve` 推进到 `ready`，不再重复贴卡。
- 子 agent 环境会 skipped；一条回复最多 4 张审批卡。
- 任务验收默认由用户确认；用户明确授权且接口支持时，Agent 可用 `oc-task ticket done`（带 `expectedVersion` / `reason` / `evidence`）关单；个人版（selfhost）在用户明确授权时，Agent 可用 `oc-task ticket cancel <id> --expected-version N --reason TEXT --evidence LINK` 执行带审计取消：均须先读单与评论核实依据/真实交付证据，写后回读状态与审计（`cancel_audit`），盘点标签不算授权，不得冒充 human。商业版取消与全环境重开仍只允许人操作。
