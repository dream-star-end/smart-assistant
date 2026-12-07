---
name: ab-test-analysis
description: "严谨的商业 A/B 测试统计评估与实验设计工具，覆盖样本量与功效规划、SRM 分流异常卡方检验、双样本 Z/Welch t/Mann-Whitney U 显著性检验、置信区间、护栏指标核查与结构化上线决策报告。"
version: 1.0.0
---

# A/B 测试统计分析与实验评估（A/B Test Analysis）

## 技能定位与适用场景

用于线上产品改版、营销策略、推荐算法、定价与增长实验的全链路统计评估，帮助团队以严谨的统计证据做出 **全量上线（Ship）/ 不上线（No-Ship）/ 延长实验（Extend）/ 排查重跑（Re-run）** 决策。

适用场景：
- **实验前规划**：根据基线转化率/均值、标准差与最小可检测效应（MDE），测算每组所需样本量与建议运行周期
- **实验后评估**：自动校验样本比例失衡（SRM）、计算转化率/均值提升、置信区间、p 值与观测统计功效
- **护栏指标核查**：在主指标正向时同步检验延迟、崩溃率、退货率或客单价等护栏指标是否出现显著退化
- **争议复盘**：团队看到“方向正向但不知是否显著”或“提前偷看结果（Peeking）”时，给出可复现的规范结论报告

---

## 一、标准六步评估流程

1. **确认实验设计与口径**：明确假设、对照组（Control）与实验组（Treatment）定义、随机化单元（用户 / 会话 / 设备）、唯一主指标、护栏指标清单、目标分流比例与最小可检测效应（MDE）。
2. **首要门禁——SRM 分流异常检查**：对实际样本量与预期分流比例执行卡方检验（默认阈值 `p < 0.01`）。**一旦检出 SRM，必须立即停止解读实验结果**，优先排查埋点丢失、机器人过滤不对称、分流黏性失效或触发条件偏差。
3. **计算各组指标与置信区间**：计算对照组与实验组的转化率/均值、绝对差值、相对提升幅度及 95% 置信区间。
4. **按指标类型执行显著性检验**：
   - **二值转化率指标**（点击率、下单率、次留率）：双样本比例 **Z 检验**（`scipy.stats.norm`）+ 未合并标准误置信区间；
   - **连续型指标**（客单价 ARPU、停留时长、消费额）：同时执行 **Welch 双样本 t 检验**（不假设方差齐性）与 **非参数 Mann-Whitney U 检验**（对高度右偏/长尾金额指标更稳健），并输出 Cohen's d 效应量。
5. **护栏指标一票否决核查**：对每个护栏指标执行同等检验。即使主指标显著提升，只要任一核心护栏指标显著恶化，结论即为 **不建议直接上线**。
6. **形成上线建议与业务影响测算**：综合 SRM、统计显著性、实际业务阈值（MDE）、护栏表现与统计功效，产出可执行决策并测算全量后的年化/月度增量收益（模板见下方及 [assets/ab_test_report_template.md](assets/ab_test_report_template.md)）。

---

## 二、开箱即用脚本：`scripts/ab_test_eval.py`

配套脚本基于 `numpy` 与 `scipy.stats`，支持 **CSV 明细模式**、**汇总统计命令行模式** 与 **实验前样本量规划模式**：

### 1. 汇总统计模式（转化率二值指标）
```bash
python3 scripts/ab_test_eval.py \
  --control-n 10000 --control-conv 850 \
  --treatment-n 10142 --treatment-conv 940 \
  --metric-name "结账转化率" --split 0.5 --alpha 0.05
```

### 2. 汇总统计模式（连续均值指标，Welch t 检验）
```bash
python3 scripts/ab_test_eval.py \
  --control-n 5000 --control-mean 42.5 --control-std 18.2 \
  --treatment-n 5030 --treatment-mean 44.1 --treatment-std 19.0 \
  --metric-name "人均消费额(ARPU)" --alpha 0.05
```

### 3. CSV 明细模式（自动执行 SRM + Z/Welch t + Mann-Whitney U + 护栏指标）
```bash
python3 scripts/ab_test_eval.py \
  --csv experiment_data.csv \
  --group-col variant --control control --treatment treatment \
  --metric-col converted --metric-type auto \
  --guardrail-cols "latency_ms,refund_flag" \
  --split 0.5 --alpha 0.05
```

### 4. 实验前样本量与功效规划模式（`--plan`）
```bash
# 二值转化率样本量估算（基线 8.5%，期望检测相对提升 10%）
python3 scripts/ab_test_eval.py --plan \
  --baseline-rate 0.085 --relative-mde 0.10 \
  --alpha 0.05 --power 0.80 --daily-traffic 4000

# 连续指标样本量估算（均值 42.5，标准差 18.2，期望检测绝对提升 1.5）
python3 scripts/ab_test_eval.py --plan \
  --baseline-mean 42.5 --baseline-std 18.2 --mde 1.5 \
  --alpha 0.05 --power 0.80 --daily-traffic 4000
```

> 所有模式均支持 `--json` 输出机器可读 JSON，或 `--md-out report.md` 直接保存中文报告。

---

## 三、决策判定矩阵

| SRM 检查 | 主指标检验 | 护栏指标 | 推荐决策 |
|---|---|---|---|
| **异常（p < 0.01）** | 任意 | 任意 | **中止解读，排查分流/埋点后重跑** |
| 正常 | 显著正向且超过业务 MDE | 全部通过 | **全量上线（Ship）**，同步估算全量增量收益 |
| 正常 | 显著正向 | 任一显著退化 | **不上线（No-Ship）**，先定位并修复护栏退化原因 |
| 正常 | 不显著（观测功效 < 80%） | 全部通过 | **样本不足 / 延长实验或复核 MDE 假设** |
| 正常 | 不显著（已达规划样本量） | 全部通过 | **不上线（No-Ship）**，保留原方案并复盘假设 |
| 正常 | 显著负向 | 任意 | **立即下线/不上线（No-Ship）**，分析负向根因 |

---

## 四、中文商业实验结论报告模板

完整可填写版本见 [assets/ab_test_report_template.md](assets/ab_test_report_template.md)，核心结构如下：

```markdown
# A/B 实验结论报告：[实验名称]

- **负责人 / 团队**：[姓名 / 部门] | **实验周期**：[YYYY-MM-DD ~ YYYY-MM-DD]
- **最终结论**：[建议全量上线 / 不上线 / 延长实验 / SRM异常需重跑]

## 1. 业务假设与实验设计
- **改动内容**：对照组 vs 实验组核心差异
- **预期影响与商业逻辑**：预计提升 [主指标] ≥ [MDE]，不伤害 [护栏指标]
- **分流单元与比例**：按 [user_id] 随机分流 [50% / 50%]，α=0.05，目标功效 80%

## 2. SRM 分流健康度核查
- 对照组实际 [N_c] vs 预期 [E_c]；实验组实际 [N_t] vs 预期 [E_t]
- 卡方值 χ² = [值]，p = [值] → **SRM 校验通过 / 异常**

## 3. 主指标与护栏指标结果
- **主指标**：对照组 [X%] → 实验组 [Y%]，绝对差 [+Δ]，相对提升 [+L%]，95% CI [下界, 上界]，p = [值]
- **连续指标稳健核验**（如适用）：Welch t 检验 p = [值]；Mann-Whitney U 检验 p = [值]
- **护栏指标**：逐项列示对照组/实验组/变化率/p值/是否通过

## 4. 细分人群一致性与业务影响测算
- 分端（iOS/Android/Web）、新老客、渠道维度结果是否一致（排除辛普森悖论）
- **预期年化/月度商业收益**：按当前日均流量 [Q] × 绝对提升 [Δ] × 单次价值 [V] 给出区间估算（基于 95% CI 下界与点估计）

## 5. 上线决策与后续行动
1. [推全/灰度/复盘动作 — 负责人 — 截止日期]
```

---

## 参考与模板

- 实验设计、样本量公式、SRM 排查与检验选择指南：[references/ab_test_design_guide.md](references/ab_test_design_guide.md)
- 中文商业 A/B 实验结论报告模板：[assets/ab_test_report_template.md](assets/ab_test_report_template.md)
- A/B 统计评估与样本量估算脚本：[scripts/ab_test_eval.py](scripts/ab_test_eval.py)

---

## 上游来源与开源致谢

- 上游仓库：[nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills)（`03-data-analysis-investigation/ab-test-analysis`）
- 开源协议：MIT License（详见同目录 [LICENSE](LICENSE)）
- OpenClaude 平台适配：保留原版 SRM → 主指标 → 护栏指标 → 商业建议方法论，升级重构为基于 `scipy.stats`/`numpy` 的全功能 `scripts/ab_test_eval.py`（支持 CSV 与汇总参数、Z/Welch t/Mann-Whitney U、置信区间、观测功效与样本量规划），并补充中文商业实验结论报告模板。
