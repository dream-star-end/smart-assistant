#!/usr/bin/env python3
"""
Cohort Retention Matrix & Heatmap Generator

Reads a CSV containing user IDs and event dates (plus optional explicit cohort date,
revenue column, or segment column) and computes weekly / monthly / daily cohort
retention matrices in Markdown, CSV, JSON, and optional high-DPI PNG heatmap.

Built on pandas + numpy + matplotlib.

Usage:
    python3 scripts/cohort_retention.py events.csv --user-col user_id --event-date-col event_date --granularity month
    python3 scripts/cohort_retention.py events.csv --granularity week --csv-out ret.csv --heatmap-out ret.png
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd


def _to_period_start(ts: pd.Series, granularity: str) -> pd.Series:
    dt = pd.to_datetime(ts, errors="coerce")
    if granularity == "month":
        return dt.dt.to_period("M").dt.to_timestamp()
    if granularity == "week":
        # ISO week starting Monday
        return (dt - pd.to_timedelta(dt.dt.weekday, unit="D")).dt.normalize()
    if granularity == "day":
        return dt.dt.normalize()
    raise ValueError(f"Unsupported granularity: {granularity}")


def _period_diff(cohort_start: pd.Series, event_start: pd.Series, granularity: str) -> pd.Series:
    if granularity == "month":
        return (event_start.dt.year - cohort_start.dt.year) * 12 + (event_start.dt.month - cohort_start.dt.month)
    if granularity == "week":
        return ((event_start - cohort_start).dt.days // 7).astype("Int64")
    if granularity == "day":
        return (event_start - cohort_start).dt.days.astype("Int64")
    raise ValueError(f"Unsupported granularity: {granularity}")


def _format_cohort_label(ts: pd.Timestamp, granularity: str) -> str:
    if granularity == "month":
        return ts.strftime("%Y-%m")
    return ts.strftime("%Y-%m-%d")


def compute_cohort_retention(
    df: pd.DataFrame,
    *,
    user_col: str,
    event_date_col: str,
    cohort_date_col: str | None = None,
    revenue_col: str | None = None,
    granularity: str = "month",
    min_cohort_size: int = 1,
    max_periods: int = 12,
    rolling: bool = False,
) -> dict[str, Any]:
    """Compute cohort sizes, bounded (and optional rolling) retention matrix, and diagnostics."""
    for col in [user_col, event_date_col]:
        if col not in df.columns:
            raise ValueError(f"Required column '{col}' not found in CSV headers: {list(df.columns)}")
    if cohort_date_col and cohort_date_col not in df.columns:
        raise ValueError(f"Specified --cohort-date-col '{cohort_date_col}' not found.")
    if revenue_col and revenue_col not in df.columns:
        raise ValueError(f"Specified --revenue-col '{revenue_col}' not found.")

    work = df.copy()
    work[user_col] = work[user_col].astype(str).str.strip()
    work = work[work[user_col] != ""]
    work["_event_dt"] = _to_period_start(work[event_date_col], granularity)
    work = work.dropna(subset=["_event_dt"])

    if work.empty:
        raise ValueError("No valid rows remain after parsing dates and user IDs.")

    if cohort_date_col:
        work["_cohort_dt"] = _to_period_start(work[cohort_date_col], granularity)
        work = work.dropna(subset=["_cohort_dt"])
        # Ensure one canonical cohort date per user (earliest recorded)
        user_cohort = work.groupby(user_col)["_cohort_dt"].min()
        work["_cohort_dt"] = work[user_col].map(user_cohort)
    else:
        user_cohort = work.groupby(user_col)["_event_dt"].min()
        work["_cohort_dt"] = work[user_col].map(user_cohort)

    work["_period"] = _period_diff(work["_cohort_dt"], work["_event_dt"], granularity)
    dropped_negative = int((work["_period"] < 0).sum())
    work = work[work["_period"] >= 0].copy()

    if work.empty:
        raise ValueError("No non-negative period observations remain after aligning event_date >= cohort_date.")

    max_obs_period_global = work["_event_dt"].max()
    cohort_dates = sorted(work["_cohort_dt"].unique())

    # Cohort initial sizes (distinct users in each cohort)
    cohort_sizes_raw = work.groupby("_cohort_dt")[user_col].nunique()
    valid_cohorts = [c for c in cohort_dates if int(cohort_sizes_raw.loc[c]) >= min_cohort_size]
    excluded_small = len(cohort_dates) - len(valid_cohorts)

    if not valid_cohorts:
        raise ValueError(
            f"No cohorts meet --min-cohort-size={min_cohort_size}. "
            f"Largest cohort has {int(cohort_sizes_raw.max())} users."
        )

    work = work[work["_cohort_dt"].isin(valid_cohorts)].copy()
    max_possible_period = int(min(max_periods, int(work["_period"].max())))
    periods = list(range(0, max_possible_period + 1))

    # Build retention table (either user retention or revenue retention)
    mode = "revenue" if revenue_col else "user"
    matrix_rows: list[dict[str, Any]] = []
    rolling_rows: list[dict[str, Any]] = []

    if revenue_col:
        work["_rev"] = pd.to_numeric(work[revenue_col], errors="coerce").fillna(0.0)
        piv_num = work[work["_period"] <= max_possible_period].pivot_table(
            index="_cohort_dt", columns="_period", values="_rev", aggfunc="sum", fill_value=0.0
        )
        base_series = piv_num.get(0, pd.Series(0.0, index=piv_num.index))
    else:
        dedup = work[work["_period"] <= max_possible_period][["_cohort_dt", "_period", user_col]].drop_duplicates()
        piv_num = dedup.pivot_table(index="_cohort_dt", columns="_period", values=user_col, aggfunc="nunique", fill_value=0)
        base_series = cohort_sizes_raw.reindex(valid_cohorts).astype(float)

    # For rolling retention (user mode only): each user's max observed period
    user_max_period = work.groupby(["_cohort_dt", user_col])["_period"].max().reset_index()

    # Determine each cohort's mature horizon relative to the dataset's latest event period
    cohort_max_mature: dict[pd.Timestamp, int] = {}
    for c_ts in valid_cohorts:
        diff_val = int(_period_diff(pd.Series([c_ts]), pd.Series([max_obs_period_global]), granularity).iloc[0])
        cohort_max_mature[c_ts] = min(max_possible_period, max(0, diff_val))

    rate_df = pd.DataFrame(index=[_format_cohort_label(c, granularity) for c in valid_cohorts], columns=[f"P{p}" for p in periods], dtype=float)
    size_list: list[int] = []

    for c_ts in valid_cohorts:
        label = _format_cohort_label(c_ts, granularity)
        size_u = int(cohort_sizes_raw.loc[c_ts])
        size_list.append(size_u)
        denom = float(base_series.loc[c_ts]) if c_ts in base_series.index else 0.0
        mature_cap = cohort_max_mature[c_ts]

        row_rec: dict[str, Any] = {"cohort": label, "size": size_u}
        if revenue_col:
            row_rec["base_revenue"] = round(denom, 2)

        for p in periods:
            col_key = f"P{p}"
            if p > mature_cap:
                row_rec[col_key] = None
                rate_df.loc[label, col_key] = np.nan
                continue
            num_val = float(piv_num.loc[c_ts, p]) if (c_ts in piv_num.index and p in piv_num.columns) else 0.0
            rate = (num_val / denom * 100.0) if denom > 0 else 0.0
            row_rec[col_key] = round(rate, 2)
            rate_df.loc[label, col_key] = round(rate, 2)
        matrix_rows.append(row_rec)

        if rolling and not revenue_col:
            sub_u = user_max_period[user_max_period["_cohort_dt"] == c_ts]["_period"].to_numpy()
            r_rec: dict[str, Any] = {"cohort": label, "size": size_u}
            for p in periods:
                col_key = f"P{p}"
                if p > mature_cap:
                    r_rec[col_key] = None
                else:
                    cnt = int((sub_u >= p).sum())
                    r_rec[col_key] = round(cnt / size_u * 100.0, 2) if size_u > 0 else 0.0
            rolling_rows.append(r_rec)

    # Weighted average across mature cohorts for each period
    weighted_avg: dict[str, float | None] = {}
    sizes_arr = np.asarray(size_list, dtype=float)
    for p in periods:
        col_key = f"P{p}"
        col_vals = rate_df[col_key].to_numpy(dtype=float)
        mask = ~np.isnan(col_vals)
        if mask.any() and sizes_arr[mask].sum() > 0:
            weighted_avg[col_key] = round(float(np.average(col_vals[mask], weights=sizes_arr[mask])), 2)
        else:
            weighted_avg[col_key] = None

    # Automated diagnostic signals (P1 trend & curve flattening check)
    diagnostics: list[str] = []
    if "P1" in rate_df.columns:
        p1_valid = rate_df["P1"].dropna()
        if len(p1_valid) >= 4:
            half = len(p1_valid) // 2
            early_p1 = float(p1_valid.iloc[:half].mean())
            recent_p1 = float(p1_valid.iloc[-half:].mean())
            delta_p1 = recent_p1 - early_p1
            if delta_p1 >= 3.0:
                diagnostics.append(f"P1 留存趋势改善：近期批次均值 {recent_p1:.1f}% 较早期批次 {early_p1:.1f}% 提升 +{delta_p1:.1f}pp。")
            elif delta_p1 <= -3.0:
                diagnostics.append(f"P1 留存趋势走弱：近期批次均值 {recent_p1:.1f}% 较早期批次 {early_p1:.1f}% 下降 {delta_p1:.1f}pp，建议排查获客渠道或产品改动。")
            else:
                diagnostics.append(f"P1 留存整体平稳：早期批次均值 {early_p1:.1f}% vs 近期批次 {recent_p1:.1f}%（差值 {delta_p1:+.1f}pp）。")

    if weighted_avg.get("P1") is not None and weighted_avg.get("P3") is not None:
        drop_0_1 = 100.0 - weighted_avg["P1"]
        drop_1_3 = weighted_avg["P1"] - weighted_avg["P3"]
        diagnostics.append(f"平均首期流失（P0→P1）为 {drop_0_1:.1f}pp；中期衰减（P1→P3）为 {drop_1_3:.1f}pp。")

    if weighted_avg.get("P3") is not None and weighted_avg.get("P6") is not None:
        tail_drop = weighted_avg["P3"] - weighted_avg["P6"]
        if tail_drop <= 5.0 and weighted_avg["P6"] >= 15.0:
            diagnostics.append(f"长尾趋平信号良好：P3 ({weighted_avg['P3']:.1f}%) → P6 ({weighted_avg['P6']:.1f}%) 仅衰减 {tail_drop:.1f}pp，已形成核心留存群体。")
        elif weighted_avg["P6"] < 10.0:
            diagnostics.append(f"长尾留存偏低：P6 加权均值降至 {weighted_avg['P6']:.1f}%，需重点审视核心留存价值与产品契合度。")

    return {
        "mode": mode,
        "granularity": granularity,
        "cohorts_count": len(valid_cohorts),
        "excluded_small_cohorts": excluded_small,
        "dropped_pre_cohort_events": dropped_negative,
        "total_users": int(sum(size_list)),
        "periods": [f"P{p}" for p in periods],
        "matrix": matrix_rows,
        "rolling_matrix": rolling_rows if rolling and not revenue_col else None,
        "weighted_avg": weighted_avg,
        "diagnostics": diagnostics,
        "_rate_df": rate_df,
        "_sizes": size_list,
    }


def save_heatmap_png(result: dict[str, Any], out_path: Path) -> str:
    """Render a clean, high-DPI cohort retention heatmap PNG (ASCII-safe labels)."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    rate_df: pd.DataFrame = result["_rate_df"]
    sizes: list[int] = result["_sizes"]
    n_rows, n_cols = rate_df.shape
    vals = rate_df.to_numpy(dtype=float)

    fig_w = max(7.0, 0.78 * n_cols + 2.8)
    fig_h = max(4.2, 0.48 * n_rows + 1.8)
    fig, ax = plt.subplots(figsize=(fig_w, fig_h))

    vmax = 100.0 if result["mode"] == "user" else max(100.0, float(np.nanmax(vals)) if np.isfinite(vals).any() else 100.0)
    cmap = plt.get_cmap("YlGnBu").copy()
    cmap.set_bad(color="#F3F4F6")

    masked = np.ma.masked_invalid(vals)
    im = ax.imshow(masked, aspect="auto", cmap=cmap, vmin=0.0, vmax=vmax)

    y_labels = [f"{idx} (n={sz:,})" for idx, sz in zip(rate_df.index, sizes)]
    ax.set_xticks(range(n_cols))
    ax.set_xticklabels(list(rate_df.columns), fontsize=9)
    ax.set_yticks(range(n_rows))
    ax.set_yticklabels(y_labels, fontsize=9)

    for i in range(n_rows):
        for j in range(n_cols):
            v = vals[i, j]
            if np.isnan(v):
                continue
            txt_color = "white" if v >= vmax * 0.55 else "#111827"
            ax.text(j, i, f"{v:.1f}%", ha="center", va="center", fontsize=8, color=txt_color, fontweight="normal")

    cbar = fig.colorbar(im, ax=ax, fraction=0.035, pad=0.03)
    cbar.set_label("Retention (%)", fontsize=9)
    title_kind = "Revenue Retention" if result["mode"] == "revenue" else "User Retention"
    ax.set_title(f"Cohort {title_kind} Matrix ({result['granularity'].capitalize()})", fontsize=12, pad=12)
    ax.set_xlabel("Periods Since Cohort Entry", fontsize=9)
    ax.set_ylabel("Cohort (Initial Size)", fontsize=9)
    fig.tight_layout()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=150)
    plt.close(fig)
    return str(out_path)


def format_markdown(result: dict[str, Any], heatmap_path: str | None = None) -> str:
    """Render cohort retention matrix and diagnostic summary as Chinese Markdown."""
    gran_zh = {"month": "按月（Monthly）", "week": "按周（Weekly）", "day": "按日（Daily）"}.get(
        result["granularity"], result["granularity"]
    )
    mode_zh = "收入留存（Revenue Retention）" if result["mode"] == "revenue" else "用户有界留存（Bounded User Retention）"
    periods: list[str] = result["periods"]

    lines: list[str] = [
        f"# 同期群留存分析报告（{gran_zh}）",
        "",
        "| 概览项 | 数值 |",
        "|---|---|",
        f"| 留存口径 | {mode_zh} |",
        f"| 有效同期群数量 | {result['cohorts_count']}（已过滤小样本批次：{result['excluded_small_cohorts']}） |",
        f"| 纳入统计去重用户数 | {result['total_users']:,} |",
        f"| 过滤早于入群日期的异常事件 | {result['dropped_pre_cohort_events']:,} |",
        "",
        "## 1. 同期群留存矩阵（%）",
        "",
        "| Cohort | Size | " + " | ".join(periods) + " |",
        "|---|---:|" + "|".join(["---:"] * len(periods)) + "|",
    ]

    for row in result["matrix"]:
        cells = [f"{row[p]:.1f}%" if row[p] is not None else "—" for p in periods]
        lines.append(f"| `{row['cohort']}` | {row['size']:,} | " + " | ".join(cells) + " |")

    avg_cells = [f"**{result['weighted_avg'][p]:.1f}%**" if result["weighted_avg"][p] is not None else "—" for p in periods]
    lines.append(f"| **Weighted Avg** | **{result['total_users']:,}** | " + " | ".join(avg_cells) + " |")

    if result.get("rolling_matrix"):
        lines.extend(
            [
                "",
                "## 2. 滚动留存矩阵（Rolling Retention, %）",
                "",
                "| Cohort | Size | " + " | ".join(periods) + " |",
                "|---|---:|" + "|".join(["---:"] * len(periods)) + "|",
            ]
        )
        for row in result["rolling_matrix"]:
            cells = [f"{row[p]:.1f}%" if row[p] is not None else "—" for p in periods]
            lines.append(f"| `{row['cohort']}` | {row['size']:,} | " + " | ".join(cells) + " |")

    lines.extend(["", "## 诊断要点", ""])
    if result["diagnostics"]:
        for item in result["diagnostics"]:
            lines.append(f"- {item}")
    else:
        lines.append("- 同期群数量或观测期数较少，建议积累至少 4 个周期后再做趋势判定。")

    if heatmap_path:
        lines.extend(["", f"- 留存热力图：`{heatmap_path}`"])

    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Cohort Retention Matrix & Heatmap Generator.")
    parser.add_argument("csv_path", help="Path to input CSV containing user IDs and event dates")
    parser.add_argument("--user-col", default="user_id", help="User identifier column (default: user_id)")
    parser.add_argument("--event-date-col", default="event_date", help="Activity/event date column (default: event_date)")
    parser.add_argument("--cohort-date-col", default=None, help="Optional explicit cohort/signup date column")
    parser.add_argument("--revenue-col", default=None, help="Optional revenue/amount column for revenue retention")
    parser.add_argument("--segment-col", default=None, help="Optional column to filter or split by segment value")
    parser.add_argument("--segment-value", default=None, help="Optional specific value of --segment-col to analyze")
    parser.add_argument("--granularity", choices=["day", "week", "month"], default="month", help="Cohort granularity (default: month)")
    parser.add_argument("--min-cohort-size", type=int, default=1, help="Minimum users per cohort (default: 1)")
    parser.add_argument("--max-periods", type=int, default=12, help="Maximum periods after P0 to display (default: 12)")
    parser.add_argument("--rolling", action="store_true", help="Also compute rolling (unbounded) user retention matrix")
    parser.add_argument("--csv-out", default=None, help="Optional output path for retention matrix CSV")
    parser.add_argument("--heatmap-out", default=None, help="Optional output path for retention heatmap PNG")
    parser.add_argument("--md-out", default=None, help="Optional output path for Markdown report")
    parser.add_argument("--json-out", default=None, help="Optional output path for JSON summary")
    args = parser.parse_args()

    in_path = Path(args.csv_path)
    if not in_path.exists():
        raise FileNotFoundError(f"Input CSV not found: {in_path}")

    df = pd.read_csv(in_path, low_memory=False)
    if args.segment_col:
        if args.segment_col not in df.columns:
            raise ValueError(f"Segment column '{args.segment_col}' not found in CSV.")
        if args.segment_value is not None:
            df = df[df[args.segment_col].astype(str) == str(args.segment_value)].copy()

    result = compute_cohort_retention(
        df,
        user_col=args.user_col,
        event_date_col=args.event_date_col,
        cohort_date_col=args.cohort_date_col,
        revenue_col=args.revenue_col,
        granularity=args.granularity,
        min_cohort_size=args.min_cohort_size,
        max_periods=args.max_periods,
        rolling=args.rolling,
    )

    if args.csv_out:
        csv_out_path = Path(args.csv_out)
        csv_out_path.parent.mkdir(parents=True, exist_ok=True)
        out_df = result["_rate_df"].copy()
        out_df.insert(0, "size", result["_sizes"])
        out_df.index.name = "cohort"
        out_df.to_csv(csv_out_path, encoding="utf-8")

    heatmap_saved = None
    if args.heatmap_out:
        heatmap_saved = save_heatmap_png(result, Path(args.heatmap_out))

    md_text = format_markdown(result, heatmap_saved)
    if args.md_out:
        md_path = Path(args.md_out)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(md_text, encoding="utf-8")
    else:
        print(md_text)

    if args.json_out:
        serializable = {k: v for k, v in result.items() if not k.startswith("_")}
        if heatmap_saved:
            serializable["heatmap_path"] = heatmap_saved
        json_path = Path(args.json_out)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(serializable, ensure_ascii=False, indent=2), encoding="utf-8")

    return 0


if __name__ == "__main__":
    sys.exit(main())
