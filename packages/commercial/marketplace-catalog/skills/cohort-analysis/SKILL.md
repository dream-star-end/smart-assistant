---
name: cohort-analysis
description: "基于时间的同期群（Cohort）留存与用户行为诊断分析，支持按日/周/月粒度生成留存矩阵（Markdown/CSV）与热力图 PNG，覆盖留存曲线形态诊断、净收入留存（NRR）与中文留存诊断报告模板。"
version: 1.0.0
---

# 同期群留存分析与诊断（Cohort Analysis）

## 技能定位与适用场景

用于衡量不同时间批次获取的用户/客户在产品生命周期内的留存、复购或营收表现，识别产品是否真正留住核心用户、新批次留存是否在改善，以及流失集中发生在哪个关键周期。

适用场景：
- 回答“本季度新用户的留存比上季度变好了还是变差了？”
- 计算并可视化产品或核心功能的 **按日（D1/D7/D30）/ 按周（W1..W12）/ 按月（M1..M12）** 同期群留存矩阵
- 按获客渠道、付费套餐、首购月份对比不同用户群的长期留存与收入留存（GRR/NRR）
- 定位特定周期的断崖式流失（如试用期结束、首月续费、合同到期）并制定干预策略

---

## 一、标准七步分析流程

1. **明确同期群定义与活跃事件**：先与业务方对齐两个口径——（a）**入群事件**（首次注册、首笔支付或首次核心激活）；（b）**留存/活跃事件**（核心业务行为，避免把无效曝光或被动心跳当成活跃）。
2. **准备明细数据（SQL / CSV）**：从数仓取数可参考 [scripts/cohort_query.sql](scripts/cohort_query.sql)，产出至少包含 `user_id` 与 `event_date`（可选 `cohort_date`、`revenue`、`segment`）的 CSV 明细表，并提前剔除内部测试账号。
3. **运行内置脚本计算留存矩阵**：使用 `scripts/cohort_retention.py` 自动按用户去重（每用户在每周期最多计一次活跃），输出按日/周/月粒度的留存矩阵 Markdown、CSV 与可选热力图 PNG。
4. **控制统计噪声与成熟度偏差**：
   - 设置合理的 `--min-cohort-size`（建议 ≥ 50–100 人），对极小样本同期群做标记或过滤；
   - 切勿拿只有 2 期数据的新同期群与已有 12 期数据的老同期群直接比较全局均值，应**同周期号（同列）横向对比**。
5. **识别留存曲线形态**（详见 [references/cohort_definition_patterns.md](references/cohort_definition_patterns.md)）：
   - **微笑/浴缸趋平曲线**（最终稳定在 20%–35%）：已找到稳定核心用户群，适合放大高匹配获客；
   - **持续下滑趋零**：尚未找到稳固的产品市场契合点（PMF），首要修复产品价值而非加码买量；
   - **新批次逐期抬升 / 逐期走弱**：对比发版记录或渠道结构变化，定位改善/恶化驱动因子；
   - **特定周期台阶式骤降**：排查试用期到期、月卡续费节点或功能瓶颈，提前介入触达。
6. **区分用户留存与收入留存**：用户留存率高不等于付费金额稳定，SaaS/订阅业务需分别计算 **Logo 留存** 与 **GRR / NRR**（可通过 `--revenue-col` 同步测算金额留存）。
7. **输出结构化中文留存诊断报告**：按文末及 [assets/cohort_report_template.md](assets/cohort_report_template.md) 整理核心结论、留存矩阵、曲线诊断与可执行动作。

---

## 二、开箱即用脚本：`scripts/cohort_retention.py`

配套脚本基于 `pandas`、`numpy`、`matplotlib`，直接读取含用户 ID 与事件日期的 CSV，一步产出 **Markdown 留存矩阵 + CSV + 高清热力图 PNG**：

### 1. 按月同期群留存（自动以用户首次事件日期作为入群周期）
```bash
python3 scripts/cohort_retention.py events.csv \
  --user-col user_id \
  --event-date-col event_date \
  --granularity month \
  --max-periods 12 \
  --min-cohort-size 30 \
  --csv-out retention_monthly.csv \
  --heatmap-out retention_monthly.png \
  --md-out cohort_report.md
```

### 2. 按周同期群留存（显式指定注册/入群日期列）
```bash
python3 scripts/cohort_retention.py user_activity.csv \
  --user-col user_id \
  --cohort-date-col signup_date \
  --event-date-col active_date \
  --granularity week \
  --max-periods 8 \
  --heatmap-out retention_weekly.png
```

### 3. 收入留存 / 滚存（Rolling Retention）与细分渠道模式
```bash
# 计算同期群金额留存（以 P0 收入为 100%，可超过 100% 反映增购/NRR）
python3 scripts/cohort_retention.py orders.csv \
  --user-col user_id --event-date-col order_date \
  --revenue-col amount --granularity month \
  --heatmap-out revenue_retention.png

# 同时输出滚动留存（Rolling Retention：第 N 期及之后任意一期曾回访）
python3 scripts/cohort_retention.py events.csv \
  --user-col user_id --event-date-col event_date \
  --granularity week --rolling
```

---

## 三、中文留存诊断报告模板

完整版模板见 [assets/cohort_report_template.md](assets/cohort_report_template.md)，标准汇报骨架如下：

```markdown
# 同期群留存诊断报告：[产品 / 功能名称]

- **分析周期与粒度**：[YYYY-MM ~ YYYY-MM]，[按月 / 按周 / 按日]
- **入群口径**：[首次注册 / 首购 / 首次核心激活]（剔除测试账号，最小样本阈值 ≥ [N]）
- **留存口径**：[有界留存（Bounded）— 第 N 周期内至少发生 1 次核心行为]

## 1. 一句话核心结论
[例：近 3 个月新客 M1 留存从 28.4% 提升至 39.2%（+10.8pp），主要受 4 月新手引导改版驱动；但 M3 后仍存在续费断崖。]

## 2. 同期群留存矩阵（及热力图附件）
| Cohort | Size | P0 | P1 | P2 | P3 | P6 |
|---|---:|---:|---:|---:|---:|---:|
| 2026-01 | 1,240 | 100.0% | 34.2% | 26.8% | 22.5% | 18.9% |

## 3. 曲线形态与流失拐点诊断
- **整体曲线类型**：[趋平健康 / 持续下滑 / 台阶骤降]
- **关键拐点**：[P0 → P1 流失最大（-65.8%），提示首周价值触达不足]
- **跨批次趋势**：[对比早期批次与近期批次同周期留存变化]

## 4. 分渠道 / 分人群拆解（如适用）
- [自然流量 vs 付费投放 / 免费版 vs 付费版在 P1、P3 留存上的差距]

## 5. 口径局限与优先干预建议
1. [针对最大流失拐点的产品/运营动作 — 负责人 — 预期影响指标]
```

---

## 参考与模板

- 同期群分组策略、曲线形态诊断与五大避坑指南：[references/cohort_definition_patterns.md](references/cohort_definition_patterns.md)
- 留存指标标准词典（Bounded/Rolling/WoW/MoM/GRR/NRR/LTV）：[references/retention_metrics_glossary.md](references/retention_metrics_glossary.md)
- SQL 基础取数模板：[scripts/cohort_query.sql](scripts/cohort_query.sql)
- 中文留存诊断报告模板：[assets/cohort_report_template.md](assets/cohort_report_template.md)
- 同期群留存矩阵与热力图脚本：[scripts/cohort_retention.py](scripts/cohort_retention.py)

---

## 上游来源与开源致谢

- 上游仓库：[nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills)（`03-data-analysis-investigation/cohort-analysis`）
- 开源协议：MIT License（详见同目录 [LICENSE](LICENSE)）
- OpenClaude 平台适配：保留原版同期群分组策略、留存词典、SQL 模板与曲线诊断框架，整合重构为一体化可执行脚本 `scripts/cohort_retention.py`（支持日/周/月、用户留存/收入留存/滚动留存、Markdown/CSV/PNG 热力图一步输出），并补充中文留存诊断模板。
