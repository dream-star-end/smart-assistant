#!/usr/bin/env python3
"""
A/B Test Statistical Evaluator & Sample Size Planner

Supports:
1. Summary-stat binary conversion rate evaluation (SRM chi-square + 2-proportion Z-test + CI + observed power)
2. Summary-stat continuous metric evaluation (SRM chi-square + Welch's t-test + CI + observed power)
3. CSV row-level experiment evaluation (SRM + Z-test or Welch's t-test + Mann-Whitney U + guardrail checks)
4. Pre-launch sample size & power planning (--plan)

Built on numpy + scipy.stats + Python stdlib.
"""

from __future__ import annotations

import argparse
import csv
import json
import math
import sys
from pathlib import Path
from typing import Any

import numpy as np
from scipy import stats


def srm_chi_square(n_control: int, n_treatment: int, expected_control_ratio: float = 0.5, alpha_srm: float = 0.01) -> dict[str, Any]:
    """Run Pearson chi-square goodness-of-fit test for Sample Ratio Mismatch (SRM)."""
    if n_control <= 0 or n_treatment <= 0:
        raise ValueError("Both control and treatment sample sizes must be positive integers.")
    if not (0.0 < expected_control_ratio < 1.0):
        raise ValueError("expected_control_ratio (--split) must be strictly between 0 and 1.")

    total = n_control + n_treatment
    exp_c = total * expected_control_ratio
    exp_t = total * (1.0 - expected_control_ratio)
    chi2_stat, p_val = stats.chisquare(f_obs=[n_control, n_treatment], f_exp=[exp_c, exp_t])

    return {
        "n_control": int(n_control),
        "n_treatment": int(n_treatment),
        "total": int(total),
        "actual_control_ratio": round(n_control / total, 6),
        "expected_control_ratio": round(expected_control_ratio, 6),
        "expected_control": round(exp_c, 2),
        "expected_treatment": round(exp_t, 2),
        "chi2": round(float(chi2_stat), 4),
        "p_value": round(float(p_val), 6),
        "alpha_srm": alpha_srm,
        "srm_detected": bool(p_val < alpha_srm),
    }


def _wilson_ci(successes: int, n: int, alpha: float = 0.05) -> tuple[float, float]:
    z = float(stats.norm.ppf(1.0 - alpha / 2.0))
    p = successes / n
    denom = 1.0 + z * z / n
    center = (p + z * z / (2.0 * n)) / denom
    half = (z * math.sqrt((p * (1.0 - p) + z * z / (4.0 * n)) / n)) / denom
    return max(0.0, center - half), min(1.0, center + half)


def plan_sample_size_binary(
    baseline_rate: float,
    mde: float,
    *,
    alpha: float = 0.05,
    power: float = 0.80,
    split: float = 0.5,
    daily_traffic: int | None = None,
) -> dict[str, Any]:
    """Compute required sample sizes for a two-tailed two-proportion Z-test."""
    if not (0.0 < baseline_rate < 1.0):
        raise ValueError("baseline_rate must be between 0 and 1.")
    p1 = baseline_rate
    p2 = baseline_rate + mde
    if not (0.0 < p2 < 1.0) or abs(mde) < 1e-12:
        raise ValueError("baseline_rate + mde must be strictly between 0 and 1 and mde != 0.")
    if not (0.0 < split < 1.0):
        raise ValueError("split must be between 0 and 1.")

    z_alpha = float(stats.norm.ppf(1.0 - alpha / 2.0))
    z_beta = float(stats.norm.ppf(power))
    ratio_t_to_c = (1.0 - split) / split  # k = n_t / n_c
    p_bar = (p1 + ratio_t_to_c * p2) / (1.0 + ratio_t_to_c)

    num = (
        z_alpha * math.sqrt(p_bar * (1.0 - p_bar) * (1.0 + 1.0 / ratio_t_to_c))
        + z_beta * math.sqrt(p1 * (1.0 - p1) + p2 * (1.0 - p2) / ratio_t_to_c)
    ) ** 2
    n_control = math.ceil(num / ((p2 - p1) ** 2))
    n_treatment = math.ceil(n_control * ratio_t_to_c)
    total = n_control + n_treatment

    out: dict[str, Any] = {
        "mode": "plan_binary",
        "baseline_rate": round(p1, 6),
        "target_rate": round(p2, 6),
        "absolute_mde": round(mde, 6),
        "relative_mde_pct": round(mde / p1 * 100.0, 2),
        "alpha": alpha,
        "target_power": power,
        "split": split,
        "required_control_n": n_control,
        "required_treatment_n": n_treatment,
        "required_total_n": total,
    }
    if daily_traffic and daily_traffic > 0:
        out["daily_traffic"] = daily_traffic
        out["estimated_days"] = math.ceil(total / daily_traffic)
    return out


def plan_sample_size_continuous(
    baseline_std: float,
    mde: float,
    *,
    baseline_mean: float | None = None,
    alpha: float = 0.05,
    power: float = 0.80,
    split: float = 0.5,
    daily_traffic: int | None = None,
) -> dict[str, Any]:
    """Compute required sample sizes for a two-tailed two-sample mean test."""
    if baseline_std <= 0:
        raise ValueError("baseline_std must be > 0.")
    if abs(mde) < 1e-12:
        raise ValueError("mde must be non-zero.")
    if not (0.0 < split < 1.0):
        raise ValueError("split must be between 0 and 1.")

    z_alpha = float(stats.norm.ppf(1.0 - alpha / 2.0))
    z_beta = float(stats.norm.ppf(power))
    ratio_t_to_c = (1.0 - split) / split

    n_control = math.ceil(((z_alpha + z_beta) ** 2) * (baseline_std ** 2) * (1.0 + 1.0 / ratio_t_to_c) / (mde ** 2))
    n_treatment = math.ceil(n_control * ratio_t_to_c)
    total = n_control + n_treatment

    out: dict[str, Any] = {
        "mode": "plan_continuous",
        "baseline_mean": round(baseline_mean, 6) if baseline_mean is not None else None,
        "baseline_std": round(baseline_std, 6),
        "absolute_mde": round(mde, 6),
        "relative_mde_pct": round(mde / baseline_mean * 100.0, 2) if baseline_mean and abs(baseline_mean) > 1e-12 else None,
        "cohens_d_target": round(mde / baseline_std, 4),
        "alpha": alpha,
        "target_power": power,
        "split": split,
        "required_control_n": n_control,
        "required_treatment_n": n_treatment,
        "required_total_n": total,
    }
    if daily_traffic and daily_traffic > 0:
        out["daily_traffic"] = daily_traffic
        out["estimated_days"] = math.ceil(total / daily_traffic)
    return out


def eval_binary_metric(
    n_control: int,
    conv_control: int,
    n_treatment: int,
    conv_treatment: int,
    *,
    metric_name: str = "conversion",
    alpha: float = 0.05,
    target_power: float = 0.80,
) -> dict[str, Any]:
    """Two-proportion Z-test, Wilson per-group CIs, unpooled diff CI, and observed power."""
    if not (0 <= conv_control <= n_control) or not (0 <= conv_treatment <= n_treatment):
        raise ValueError("Conversions must satisfy 0 <= conv <= n for both groups.")

    p_c = conv_control / n_control
    p_t = conv_treatment / n_treatment
    diff = p_t - p_c
    rel_lift = (diff / p_c * 100.0) if p_c > 0 else None

    p_pool = (conv_control + conv_treatment) / (n_control + n_treatment)
    se_pool = math.sqrt(p_pool * (1.0 - p_pool) * (1.0 / n_control + 1.0 / n_treatment))
    z_stat = (diff / se_pool) if se_pool > 0 else 0.0
    p_val = float(2.0 * stats.norm.sf(abs(z_stat)))

    se_unpooled = math.sqrt(p_c * (1.0 - p_c) / n_control + p_t * (1.0 - p_t) / n_treatment)
    z_crit = float(stats.norm.ppf(1.0 - alpha / 2.0))
    ci_low = diff - z_crit * se_unpooled
    ci_high = diff + z_crit * se_unpooled

    c_ci = _wilson_ci(conv_control, n_control, alpha)
    t_ci = _wilson_ci(conv_treatment, n_treatment, alpha)

    # Observed statistical power at the observed effect size
    if se_unpooled > 0 and abs(diff) > 0:
        obs_power = float(
            stats.norm.sf(z_crit - abs(diff) / se_unpooled)
            + stats.norm.cdf(-z_crit - abs(diff) / se_unpooled)
        )
    else:
        obs_power = alpha

    # Required per-group n to detect this observed effect at target_power (when diff != 0)
    req_n_for_obs = None
    if abs(diff) > 1e-9 and 0.0 < p_c < 1.0 and 0.0 < p_t < 1.0:
        plan = plan_sample_size_binary(p_c, diff, alpha=alpha, power=target_power, split=0.5)
        req_n_for_obs = plan["required_control_n"]

    return {
        "metric": metric_name,
        "metric_type": "binary",
        "test_primary": "two_proportion_z_test",
        "n_control": int(n_control),
        "conv_control": int(conv_control),
        "rate_control": round(p_c, 6),
        "ci_control": [round(c_ci[0], 6), round(c_ci[1], 6)],
        "n_treatment": int(n_treatment),
        "conv_treatment": int(conv_treatment),
        "rate_treatment": round(p_t, 6),
        "ci_treatment": [round(t_ci[0], 6), round(t_ci[1], 6)],
        "absolute_diff": round(diff, 6),
        "relative_lift_pct": round(rel_lift, 2) if rel_lift is not None else None,
        "ci_diff": [round(ci_low, 6), round(ci_high, 6)],
        "statistic": round(z_stat, 4),
        "p_value": round(p_val, 6),
        "alpha": alpha,
        "significant": bool(p_val < alpha),
        "observed_power": round(obs_power, 4),
        "required_n_per_group_for_observed_effect": req_n_for_obs,
    }


def eval_continuous_summary(
    n_control: int,
    mean_control: float,
    std_control: float,
    n_treatment: int,
    mean_treatment: float,
    std_treatment: float,
    *,
    metric_name: str = "metric",
    alpha: float = 0.05,
    target_power: float = 0.80,
) -> dict[str, Any]:
    """Welch's two-sample t-test from summary stats with Satterthwaite df, CI, Cohen's d, power."""
    if n_control < 2 or n_treatment < 2:
        raise ValueError("Continuous t-test requires n >= 2 in each group.")
    if std_control < 0 or std_treatment < 0:
        raise ValueError("Standard deviations must be non-negative.")

    diff = mean_treatment - mean_control
    rel_lift = (diff / mean_control * 100.0) if abs(mean_control) > 1e-12 else None

    v_c = (std_control ** 2) / n_control
    v_t = (std_treatment ** 2) / n_treatment
    se = math.sqrt(v_c + v_t)

    if se > 0:
        t_stat, p_val = stats.ttest_ind_from_stats(
            mean1=mean_treatment,
            std1=std_treatment,
            nobs1=n_treatment,
            mean2=mean_control,
            std2=std_control,
            nobs2=n_control,
            equal_var=False,
        )
        df = ((v_c + v_t) ** 2) / ((v_c ** 2) / (n_control - 1) + (v_t ** 2) / (n_treatment - 1))
        t_crit = float(stats.t.ppf(1.0 - alpha / 2.0, df))
        ci_low = diff - t_crit * se
        ci_high = diff + t_crit * se
        z_crit = float(stats.norm.ppf(1.0 - alpha / 2.0))
        obs_power = float(
            stats.norm.sf(z_crit - abs(diff) / se)
            + stats.norm.cdf(-z_crit - abs(diff) / se)
        )
    else:
        t_stat, p_val, df = 0.0, 1.0, float(n_control + n_treatment - 2)
        ci_low, ci_high = diff, diff
        obs_power = alpha

    # Pooled SD for Cohen's d
    pooled_sd = math.sqrt(
        (((n_control - 1) * (std_control ** 2)) + ((n_treatment - 1) * (std_treatment ** 2)))
        / (n_control + n_treatment - 2)
    )
    cohens_d = (diff / pooled_sd) if pooled_sd > 0 else 0.0

    # Per-group mean CIs
    t_c = float(stats.t.ppf(1.0 - alpha / 2.0, n_control - 1))
    t_t = float(stats.t.ppf(1.0 - alpha / 2.0, n_treatment - 1))
    c_ci = [mean_control - t_c * std_control / math.sqrt(n_control), mean_control + t_c * std_control / math.sqrt(n_control)]
    t_ci = [mean_treatment - t_t * std_treatment / math.sqrt(n_treatment), mean_treatment + t_t * std_treatment / math.sqrt(n_treatment)]

    req_n_for_obs = None
    if abs(diff) > 1e-9 and std_control > 0:
        plan = plan_sample_size_continuous(std_control, diff, baseline_mean=mean_control, alpha=alpha, power=target_power)
        req_n_for_obs = plan["required_control_n"]

    return {
        "metric": metric_name,
        "metric_type": "continuous",
        "test_primary": "welch_t_test",
        "n_control": int(n_control),
        "mean_control": round(mean_control, 6),
        "std_control": round(std_control, 6),
        "ci_control": [round(c_ci[0], 6), round(c_ci[1], 6)],
        "n_treatment": int(n_treatment),
        "mean_treatment": round(mean_treatment, 6),
        "std_treatment": round(std_treatment, 6),
        "ci_treatment": [round(t_ci[0], 6), round(t_ci[1], 6)],
        "absolute_diff": round(diff, 6),
        "relative_lift_pct": round(rel_lift, 2) if rel_lift is not None else None,
        "ci_diff": [round(ci_low, 6), round(ci_high, 6)],
        "statistic": round(float(t_stat), 4),
        "df": round(float(df), 2),
        "p_value": round(float(p_val), 6),
        "cohens_d": round(cohens_d, 4),
        "alpha": alpha,
        "significant": bool(p_val < alpha),
        "observed_power": round(obs_power, 4),
        "required_n_per_group_for_observed_effect": req_n_for_obs,
    }


def eval_continuous_samples(
    control_vals: np.ndarray,
    treatment_vals: np.ndarray,
    *,
    metric_name: str = "metric",
    alpha: float = 0.05,
    target_power: float = 0.80,
) -> dict[str, Any]:
    """Run Welch's t-test + Mann-Whitney U non-parametric check on raw samples."""
    c = control_vals[np.isfinite(control_vals)]
    t = treatment_vals[np.isfinite(treatment_vals)]
    res = eval_continuous_summary(
        n_control=len(c),
        mean_control=float(np.mean(c)),
        std_control=float(np.std(c, ddof=1)),
        n_treatment=len(t),
        mean_treatment=float(np.mean(t)),
        std_treatment=float(np.std(t, ddof=1)),
        metric_name=metric_name,
        alpha=alpha,
        target_power=target_power,
    )
    u_stat, u_p = stats.mannwhitneyu(t, c, alternative="two-sided")
    res["median_control"] = round(float(np.median(c)), 6)
    res["median_treatment"] = round(float(np.median(t)), 6)
    res["mann_whitney_u"] = round(float(u_stat), 2)
    res["mann_whitney_p"] = round(float(u_p), 6)
    res["mann_whitney_significant"] = bool(u_p < alpha)
    return res


def _is_binary_array(arr: np.ndarray) -> bool:
    uniq = set(np.unique(arr[np.isfinite(arr)]).tolist())
    return uniq.issubset({0.0, 1.0}) and len(uniq) >= 1


def eval_from_csv(
    csv_path: Path,
    *,
    group_col: str,
    metric_col: str,
    control_label: str,
    treatment_label: str,
    metric_type: str = "auto",
    guardrail_cols: list[str] | None = None,
    split: float = 0.5,
    alpha: float = 0.05,
    alpha_srm: float = 0.01,
    target_power: float = 0.80,
) -> dict[str, Any]:
    """Read row-level experiment CSV and evaluate SRM, primary metric, and guardrails."""
    if not csv_path.exists():
        raise FileNotFoundError(f"CSV file not found: {csv_path}")

    cols_needed = [metric_col] + (guardrail_cols or [])
    grouped: dict[str, dict[str, list[float]]] = {
        control_label: {c: [] for c in cols_needed},
        treatment_label: {c: [] for c in cols_needed},
    }
    row_counts = {control_label: 0, treatment_label: 0}

    with csv_path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        if not reader.fieldnames:
            raise ValueError("CSV file has no header row.")
        for req in [group_col, *cols_needed]:
            if req not in reader.fieldnames:
                raise ValueError(f"Column '{req}' not found in CSV headers: {reader.fieldnames}")

        for row in reader:
            g = (row.get(group_col) or "").strip()
            if g not in row_counts:
                continue
            row_counts[g] += 1
            for col in cols_needed:
                raw = (row.get(col) or "").strip()
                if raw == "" or raw.lower() in ("na", "nan", "null", "none"):
                    continue
                if raw.lower() == "true":
                    val = 1.0
                elif raw.lower() == "false":
                    val = 0.0
                else:
                    val = float(raw)
                grouped[g][col].append(val)

    srm = srm_chi_square(row_counts[control_label], row_counts[treatment_label], split, alpha_srm)

    def _eval_col(col: str, mtype: str) -> dict[str, Any]:
        c_arr = np.asarray(grouped[control_label][col], dtype=float)
        t_arr = np.asarray(grouped[treatment_label][col], dtype=float)
        detected = "binary" if (mtype == "binary" or (mtype == "auto" and _is_binary_array(np.concatenate([c_arr, t_arr])))) else "continuous"
        if detected == "binary":
            return eval_binary_metric(
                n_control=len(c_arr),
                conv_control=int(np.sum(c_arr)),
                n_treatment=len(t_arr),
                conv_treatment=int(np.sum(t_arr)),
                metric_name=col,
                alpha=alpha,
                target_power=target_power,
            )
        return eval_continuous_samples(c_arr, t_arr, metric_name=col, alpha=alpha, target_power=target_power)

    primary = _eval_col(metric_col, metric_type)
    guardrails = [_eval_col(gc, "auto") for gc in (guardrail_cols or [])]

    return {
        "mode": "eval_csv",
        "source": csv_path.name,
        "srm": srm,
        "primary": primary,
        "guardrails": guardrails,
        "decision": derive_decision(srm, primary, guardrails),
    }


def derive_decision(srm: dict[str, Any], primary: dict[str, Any], guardrails: list[dict[str, Any]] | None = None) -> dict[str, str]:
    """Synthesize SRM, primary significance, and guardrail status into a clear verdict."""
    if srm["srm_detected"]:
        return {
            "verdict": "RE-RUN_SRM_DETECTED",
            "label_zh": "中止解读 · 检出 SRM 分流异常，需先排查工程分流与埋点",
        }
    g_flags = [g["metric"] for g in (guardrails or []) if g["significant"]]
    if primary["significant"]:
        if primary["absolute_diff"] > 0:
            if g_flags:
                return {
                    "verdict": "HOLD_GUARDRAIL_ALERT",
                    "label_zh": f"暂缓上线 · 主指标显著正向，但护栏指标存在显著变动（{', '.join(g_flags)}），需核查方向",
                }
            return {
                "verdict": "SHIP",
                "label_zh": "建议上线（Ship）· SRM 通过，主指标显著正向且护栏指标无显著异常",
            }
        return {
            "verdict": "NO_SHIP_NEGATIVE",
            "label_zh": "不建议上线（No-Ship）· 主指标呈现统计显著负向影响",
        }
    if primary.get("observed_power", 0.0) < 0.80:
        return {
            "verdict": "INCONCLUSIVE_UNDERPOWERED",
            "label_zh": "暂不上线 / 视情况延长实验 · 主指标未达显著且观测统计功效低于 80%",
        }
    return {
        "verdict": "NO_SHIP_NOT_SIGNIFICANT",
        "label_zh": "不建议上线（No-Ship）· 主指标差异未达统计显著",
    }


def format_markdown_report(result: dict[str, Any]) -> str:
    """Format planning or evaluation result into clean Chinese Markdown."""
    if result["mode"].startswith("plan_"):
        lines = [
            "# A/B 实验样本量与统计功效规划",
            "",
            "| 参数项 | 数值 |",
            "|---|---|",
            f"| 指标类型 | {'二值转化率' if result['mode'] == 'plan_binary' else '连续数值指标'} |",
            f"| 显著性水平 α（双尾） / 目标功效 | {result['alpha']} / {result['target_power']:.0%} |",
            f"| 分流比例（Control : Treatment） | {result['split']:.1%} : {1 - result['split']:.1%} |",
        ]
        if result["mode"] == "plan_binary":
            lines.extend(
                [
                    f"| 基线转化率 → 目标转化率 | {result['baseline_rate']:.2%} → {result['target_rate']:.2%} |",
                    f"| 最小可检测效应（MDE） | {result['absolute_mde']:+.4%}（相对 {result['relative_mde_pct']:+.2f}%） |",
                ]
            )
        else:
            lines.extend(
                [
                    f"| 基线标准差 σ | {result['baseline_std']} |",
                    f"| 最小可检测效应（MDE） | {result['absolute_mde']:+.4f}（Cohen's d = {result['cohens_d_target']}） |",
                ]
            )
        lines.extend(
            [
                f"| **对照组所需样本量** | **{result['required_control_n']:,}** |",
                f"| **实验组所需样本量** | **{result['required_treatment_n']:,}** |",
                f"| **总计所需样本量** | **{result['required_total_n']:,}** |",
            ]
        )
        if "estimated_days" in result:
            lines.append(f"| 预计运行天数（日均流量 {result['daily_traffic']:,}） | **约 {result['estimated_days']} 天**（建议至少覆盖 1–2 个完整自然周） |")
        lines.append("")
        return "\n".join(lines)

    srm = result["srm"]
    p = result["primary"]
    dec = result["decision"]
    is_bin = p["metric_type"] == "binary"

    def _fmt_val(v: float) -> str:
        return f"{v:.4%}" if is_bin else f"{v:.4f}"

    lines = [
        f"# A/B 测试统计评估报告：{p['metric']}",
        "",
        f"**综合结论**：**{dec['label_zh']}**",
        "",
        "## 1. SRM 分流异常检查（前置门禁）",
        "",
        "| 分组 | 预期样本量 | 实际样本量 | 实际占比 |",
        "|---|---:|---:|---:|",
        f"| 对照组（Control） | {srm['expected_control']:,.1f} | {srm['n_control']:,} | {srm['actual_control_ratio']:.2%} |",
        f"| 实验组（Treatment） | {srm['expected_treatment']:,.1f} | {srm['n_treatment']:,} | {1 - srm['actual_control_ratio']:.2%} |",
        "",
        f"- 卡方值 χ² = `{srm['chi2']}`，p = `{srm['p_value']}`（阈值 `α_srm = {srm['alpha_srm']}`）→ **{'检出 SRM 异常！请先排查分流/埋点' if srm['srm_detected'] else '通过（未检出 SRM）'}**",
        "",
        "## 2. 主指标显著性检验",
        "",
        "| 分组 | 样本量 N | 指标值 | 95% 置信区间 |",
        "|---|---:|---:|---|",
    ]
    c_val = p["rate_control"] if is_bin else p["mean_control"]
    t_val = p["rate_treatment"] if is_bin else p["mean_treatment"]
    lines.extend(
        [
            f"| 对照组（Control） | {p['n_control']:,} | {_fmt_val(c_val)} | [{_fmt_val(p['ci_control'][0])}, {_fmt_val(p['ci_control'][1])}] |",
            f"| 实验组（Treatment） | {p['n_treatment']:,} | {_fmt_val(t_val)} | [{_fmt_val(p['ci_treatment'][0])}, {_fmt_val(p['ci_treatment'][1])}] |",
            "",
            f"- **绝对差值**：`{p['absolute_diff']:+.4%}`" if is_bin else f"- **绝对差值**：`{p['absolute_diff']:+.4f}`",
            f"- **相对提升**：`{p['relative_lift_pct']:+.2f}%`" if p["relative_lift_pct"] is not None else "- **相对提升**：N/A",
            f"- **差值 {(1 - p['alpha']):.0%} 置信区间**：`[{_fmt_val(p['ci_diff'][0])}, {_fmt_val(p['ci_diff'][1])}]`",
            f"- **主检验（{p['test_primary']}）**：统计量 = `{p['statistic']}`，**p 值 = `{p['p_value']}`** → **{'统计显著' if p['significant'] else '不显著'}（α={p['alpha']}）**",
            f"- **观测统计功效**：`{p['observed_power']:.1%}`"
            + (
                f"（按当前观测效应达到 80% 功效需每组约 `{p['required_n_per_group_for_observed_effect']:,}` 样本）"
                if p.get("required_n_per_group_for_observed_effect")
                else ""
            ),
        ]
    )

    if not is_bin and "mann_whitney_p" in p:
        lines.append(
            f"- **非参数核验（Mann-Whitney U）**：U = `{p['mann_whitney_u']}`，p = `{p['mann_whitney_p']}`"
            f"（中位数 Control `{p['median_control']}` vs Treatment `{p['median_treatment']}`，Cohen's d = `{p['cohens_d']}`）"
        )
    elif not is_bin:
        lines.append(f"- **效应量 Cohen's d**：`{p['cohens_d']}`（Welch 自由度 df = `{p['df']}`）")

    guardrails = result.get("guardrails") or []
    if guardrails:
        lines.extend(
            [
                "",
                "## 3. 护栏指标核查",
                "",
                "| 护栏指标 | 类型 | 对照组 | 实验组 | 相对变化 | p 值 | 显著性 |",
                "|---|---|---:|---:|---:|---:|---|",
            ]
        )
        for g in guardrails:
            gb = g["metric_type"] == "binary"
            gc = f"{g['rate_control']:.4%}" if gb else f"{g['mean_control']:.4f}"
            gt = f"{g['rate_treatment']:.4%}" if gb else f"{g['mean_treatment']:.4f}"
            gl = f"{g['relative_lift_pct']:+.2f}%" if g["relative_lift_pct"] is not None else "N/A"
            lines.append(
                f"| `{g['metric']}` | {g['metric_type']} | {gc} | {gt} | {gl} | {g['p_value']} | "
                f"{'显著变动（需核查）' if g['significant'] else '无显著差异'} |"
            )

    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="A/B Test Statistical Evaluator & Sample Size Planner.")
    parser.add_argument("--plan", action="store_true", help="Pre-launch sample size & power planning mode")
    parser.add_argument("--baseline-rate", type=float, default=None, help="Baseline conversion rate in (0, 1) for --plan")
    parser.add_argument("--baseline-mean", type=float, default=None, help="Baseline mean for continuous --plan")
    parser.add_argument("--baseline-std", type=float, default=None, help="Baseline standard deviation for continuous --plan")
    parser.add_argument("--mde", type=float, default=None, help="Absolute minimum detectable effect for --plan")
    parser.add_argument("--relative-mde", type=float, default=None, help="Relative MDE (e.g. 0.10 for +10%%) for --plan")
    parser.add_argument("--daily-traffic", type=int, default=None, help="Expected total daily traffic for duration estimate")

    parser.add_argument("--csv", default=None, help="Path to row-level experiment CSV")
    parser.add_argument("--group-col", default="variant", help="Variant column name in CSV (default: variant)")
    parser.add_argument("--control", default="control", help="Control group label in CSV (default: control)")
    parser.add_argument("--treatment", default="treatment", help="Treatment group label in CSV (default: treatment)")
    parser.add_argument("--metric-col", default="converted", help="Primary metric column name in CSV (default: converted)")
    parser.add_argument("--metric-type", choices=["auto", "binary", "continuous"], default="auto", help="Primary metric type")
    parser.add_argument("--guardrail-cols", default=None, help="Comma-separated guardrail column names in CSV")

    parser.add_argument("--control-n", type=int, default=None, help="Control sample size (summary mode)")
    parser.add_argument("--control-conv", type=int, default=None, help="Control conversions (binary summary mode)")
    parser.add_argument("--treatment-n", type=int, default=None, help="Treatment sample size (summary mode)")
    parser.add_argument("--treatment-conv", type=int, default=None, help="Treatment conversions (binary summary mode)")
    parser.add_argument("--control-mean", type=float, default=None, help="Control mean (continuous summary mode)")
    parser.add_argument("--control-std", type=float, default=None, help="Control std (continuous summary mode)")
    parser.add_argument("--treatment-mean", type=float, default=None, help="Treatment mean (continuous summary mode)")
    parser.add_argument("--treatment-std", type=float, default=None, help="Treatment std (continuous summary mode)")

    parser.add_argument("--metric-name", default="conversion", help="Display name for metric in summary mode")
    parser.add_argument("--split", type=float, default=0.5, help="Expected control traffic ratio (default: 0.5)")
    parser.add_argument("--alpha", type=float, default=0.05, help="Two-tailed significance level (default: 0.05)")
    parser.add_argument("--alpha-srm", type=float, default=0.01, help="SRM chi-square alpha threshold (default: 0.01)")
    parser.add_argument("--power", type=float, default=0.80, help="Target statistical power (default: 0.80)")
    parser.add_argument("--json", action="store_true", help="Emit JSON output to stdout")
    parser.add_argument("--md-out", default=None, help="Optional path to write Markdown report")
    args = parser.parse_args()

    result: dict[str, Any]
    if args.plan:
        if args.baseline_rate is not None:
            mde = args.mde if args.mde is not None else (args.baseline_rate * args.relative_mde if args.relative_mde is not None else None)
            if mde is None:
                parser.error("--plan with --baseline-rate requires --mde or --relative-mde")
            result = plan_sample_size_binary(
                args.baseline_rate, mde, alpha=args.alpha, power=args.power, split=args.split, daily_traffic=args.daily_traffic
            )
        elif args.baseline_std is not None:
            mde = args.mde
            if mde is None and args.relative_mde is not None and args.baseline_mean is not None:
                mde = args.baseline_mean * args.relative_mde
            if mde is None:
                parser.error("--plan with --baseline-std requires --mde (or --baseline-mean + --relative-mde)")
            result = plan_sample_size_continuous(
                args.baseline_std, mde, baseline_mean=args.baseline_mean, alpha=args.alpha, power=args.power, split=args.split, daily_traffic=args.daily_traffic
            )
        else:
            parser.error("--plan requires either --baseline-rate (binary) or --baseline-std (continuous)")
    elif args.csv:
        g_cols = [c.strip() for c in args.guardrail_cols.split(",") if c.strip()] if args.guardrail_cols else None
        result = eval_from_csv(
            Path(args.csv),
            group_col=args.group_col,
            metric_col=args.metric_col,
            control_label=args.control,
            treatment_label=args.treatment,
            metric_type=args.metric_type,
            guardrail_cols=g_cols,
            split=args.split,
            alpha=args.alpha,
            alpha_srm=args.alpha_srm,
            target_power=args.power,
        )
    elif args.control_n is not None and args.treatment_n is not None and args.control_conv is not None and args.treatment_conv is not None:
        srm = srm_chi_square(args.control_n, args.treatment_n, args.split, args.alpha_srm)
        primary = eval_binary_metric(
            args.control_n, args.control_conv, args.treatment_n, args.treatment_conv,
            metric_name=args.metric_name, alpha=args.alpha, target_power=args.power,
        )
        result = {
            "mode": "eval_summary_binary",
            "srm": srm,
            "primary": primary,
            "guardrails": [],
            "decision": derive_decision(srm, primary),
        }
    elif (
        args.control_n is not None
        and args.treatment_n is not None
        and args.control_mean is not None
        and args.control_std is not None
        and args.treatment_mean is not None
        and args.treatment_std is not None
    ):
        srm = srm_chi_square(args.control_n, args.treatment_n, args.split, args.alpha_srm)
        primary = eval_continuous_summary(
            args.control_n, args.control_mean, args.control_std,
            args.treatment_n, args.treatment_mean, args.treatment_std,
            metric_name=args.metric_name, alpha=args.alpha, target_power=args.power,
        )
        result = {
            "mode": "eval_summary_continuous",
            "srm": srm,
            "primary": primary,
            "guardrails": [],
            "decision": derive_decision(srm, primary),
        }
    else:
        parser.error(
            "Provide --plan, or --csv <file>, or summary stats (--control-n/--control-conv/--treatment-n/--treatment-conv "
            "or --control-n/--control-mean/--control-std/--treatment-n/--treatment-mean/--treatment-std)."
        )

    md_report = format_markdown_report(result)
    if args.md_out:
        out_path = Path(args.md_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(md_report, encoding="utf-8")

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif not args.md_out:
        print(md_report)

    return 0


if __name__ == "__main__":
    sys.exit(main())
