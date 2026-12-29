---
name: research-tournament
description: 用"锦标赛辩论"挑最优方案/假设/综述提纲:生成 N 个候选 → 两两评审(pairwise judge)→ 用 `oc-rank` 算确定性 Elo 排名 → 从胜者综合(融合亚军亮点)。适用于少量实质不同且难以直接量化排序的候选;有明确可测目标时直接按指标选择。
tags: [research, tournament, debate, ranking, reference-for:multi-model-review]
---

# 方案比较：何时需要两两评审

先剔除不满足硬约束的方案。**有可直接验证的指标就按指标选，不生成额外候选、不投票。** 仅当少量方案有难以量化的实质取舍时，先约定判据，再逐对记录理由和胜负。已有候选直接复用；若获准委派补充方案，可用 `delegate_task` 从不同角度生成。最多 6 个，超出先分组筛选。

给候选固定 ID，同一对只记录一次。`winner` 是 `a`、`b` 或 `draw`，不是候选 ID。示例 `matches.json`：

```json
{"items":["c1","c2","c3"],"matches":[{"a":"c1","b":"c2","winner":"a"},{"a":"c1","b":"c3","winner":"a"},{"a":"c2","b":"c3","winner":"b"}]}
```

核对配对完整后运行 `oc-rank elo --matches matches.json`，保留输入顺序和输出 `ranked`（`id,rating,wins,losses,draws`），不心算 Elo。`ranked[0]` 仅代表本次评审排序，不是事实证明。说明关键取舍，合并其他候选优点后重验硬约束；事实或引用另用 `oc-litrag` / `oc-cite` 核实。
