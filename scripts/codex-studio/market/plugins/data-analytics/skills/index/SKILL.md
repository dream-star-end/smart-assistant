---
name: index
description: "用 Data Analytics 分析表格、解释指标变化、校验数据并制作报告和看板，不主动连接外部账户。"
---

# 数据分析

在从简本地处理量化问题，不是 ChatGPT Desktop/Work。用 `python3 -I ~/.openclaude/codex-studio/studio.py guide data-analytics index` 读固定版本指引；再将 index 换成实际需要的 metric-diagnostics、analyze-data-quality、validate-data、build-dashboard 或 build-report。若缺包或校验失败明确说明。
只用本轮授权文件或用户指定的数据源。不落盘保存用户偏好、不连接新账号、不自动发布。先核实统计粒度、缺失、重复、单位与比较基期，区分算出的贡献和待验证的原因；保留可复算来源和合计校验。
存在已实际运行的 SQL 时，可将真实结果 JSON 从 stdin 交给 `python3 -I ~/.openclaude/codex-studio/bridge.py table`（或 chart），仅作展示，不执行 SQL。格式示例：{"title":"数量","source":{"query":{"sql":"SELECT 1 AS n"}},"rows":[{"n":1}]}。chart 使用 table.rows 和 chart.type、chart.fields.x.field、chart.fields.y.field。敏感 SQL/非 SQL 输入不走该桥，不编造 SQL。
组件回执不是用户看到的画面。依据校验后的数据用从简 ui 表格或图表、可交互看板或便携 HTML 报告交付，保留口径和局限。不得把未执行的分析写成已完成。
