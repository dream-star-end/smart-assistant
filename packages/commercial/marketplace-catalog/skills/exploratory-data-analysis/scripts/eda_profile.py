#!/usr/bin/env python3
"""
Exploratory Data Analysis (EDA) Profiler

Read-only, bounded exploratory data analysis CLI built on the standard Python
data stack (pandas, numpy, scipy, matplotlib). Produces schema profiling,
missingness & split-leakage audits, distribution & normality tests, IQR/MAD
outlier sensitivity, Pearson/Spearman correlation matrices, optional plots,
and structured Markdown/JSON data quality reports.

Usage:
    python3 scripts/eda_profile.py data.csv --md-out report.md
    python3 scripts/eda_profile.py data.csv --group-col channel --entity-col user_id --split-col split --plots-dir plots
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from scipy import stats


MAX_FILE_BYTES_DEFAULT = 256 * 1024 * 1024  # 256 MiB guard


def _safe_float(val: Any, digits: int = 4) -> float | None:
    if val is None:
        return None
    try:
        f = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(f):
        return None
    return round(f, digits)


def load_dataset(
    file_path: Path,
    *,
    delimiter: str | None = None,
    max_rows: int = 200_000,
    missing_tokens: list[str] | None = None,
    max_bytes: int = MAX_FILE_BYTES_DEFAULT,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Safely load a bounded local dataset in read-only mode."""
    if not file_path.exists() or not file_path.is_file():
        raise FileNotFoundError(f"Input file not found or not a regular file: {file_path}")

    size_bytes = file_path.stat().st_size
    if size_bytes > max_bytes:
        raise ValueError(
            f"File size ({size_bytes:,} bytes) exceeds safety cap ({max_bytes:,} bytes). "
            "Pass a stratified sample or raise --max-bytes explicitly."
        )

    suffix = file_path.suffix.lower()
    meta: dict[str, Any] = {
        "file_name": file_path.name,
        "format": suffix or "unknown",
        "size_bytes": size_bytes,
        "max_rows_cap": max_rows,
        "truncated": False,
    }

    na_vals = list(missing_tokens) if missing_tokens else None

    if suffix in (".csv", ".tsv"):
        sep = delimiter if delimiter is not None else ("\t" if suffix == ".tsv" else ",")
        # Read one extra row to detect truncation cleanly without reading the entire file
        df = pd.read_csv(
            file_path,
            sep=sep,
            nrows=max_rows + 1,
            na_values=na_vals,
            keep_default_na=True,
            low_memory=False,
        )
        if len(df) > max_rows:
            meta["truncated"] = True
            df = df.iloc[:max_rows].copy()
        return df, meta

    if suffix == ".json":
        with file_path.open("r", encoding="utf-8") as fh:
            raw = json.load(
                fh,
                parse_constant=lambda c: (_ for _ in ()).throw(
                    ValueError(f"Non-standard JSON constant rejected: {c}")
                ),
            )
        if isinstance(raw, list):
            if len(raw) > max_rows:
                meta["truncated"] = True
                raw = raw[:max_rows]
            df = pd.DataFrame(raw)
        elif isinstance(raw, dict):
            df = pd.DataFrame(raw)
            if len(df) > max_rows:
                meta["truncated"] = True
                df = df.iloc[:max_rows].copy()
        else:
            raise ValueError("JSON root must be an array of records or a columnar object.")
        if na_vals:
            df = df.replace(na_vals, np.nan)
        return df, meta

    if suffix == ".npy":
        arr = np.load(file_path, mmap_mode="r", allow_pickle=False)
        if arr.dtype == object:
            raise ValueError("Refused to inspect NumPy object dtype array (pickle boundary).")
        if arr.ndim == 1:
            n_take = min(arr.shape[0], max_rows)
            meta["truncated"] = arr.shape[0] > max_rows
            df = pd.DataFrame({"value": np.asarray(arr[:n_take])})
        elif arr.ndim == 2:
            n_take = min(arr.shape[0], max_rows)
            meta["truncated"] = arr.shape[0] > max_rows
            cols = [f"col_{i}" for i in range(arr.shape[1])]
            df = pd.DataFrame(np.asarray(arr[:n_take, :]), columns=cols)
        else:
            flat = arr.flat
            n_take = min(arr.size, max_rows)
            meta["truncated"] = arr.size > max_rows
            sample = np.array([flat[i] for i in range(n_take)])
            df = pd.DataFrame({"flattened_value": sample})
            meta["original_shape"] = list(arr.shape)
        return df, meta

    if suffix in (".xlsx", ".xls"):
        try:
            import openpyxl  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                "Optional dependency 'openpyxl' is not installed for Excel files. "
                "Export a values-only UTF-8 CSV copy after reviewing sheets/formulas."
            ) from exc
        df = pd.read_excel(file_path, nrows=max_rows + 1, na_values=na_vals)
        if len(df) > max_rows:
            meta["truncated"] = True
            df = df.iloc[:max_rows].copy()
        return df, meta

    if suffix in (".parquet", ".feather"):
        try:
            import pyarrow  # noqa: F401
        except ImportError as exc:
            raise RuntimeError(
                "Optional dependency 'pyarrow' is not installed for Parquet/Feather files. "
                "Install pyarrow or export a bounded CSV sample."
            ) from exc
        df = pd.read_parquet(file_path) if suffix == ".parquet" else pd.read_feather(file_path)
        if len(df) > max_rows:
            meta["truncated"] = True
            df = df.iloc[:max_rows].copy()
        return df, meta

    raise ValueError(
        f"Unsupported format '{suffix}'. Supported core formats: .csv, .tsv, .json, .npy "
        "(optional: .xlsx/.parquet if openpyxl/pyarrow are installed)."
    )


def analyze_numeric_column(series: pd.Series) -> dict[str, Any]:
    """Compute classical + robust location/scale, normality test, and outlier sensitivity."""
    clean = pd.to_numeric(series, errors="coerce").dropna()
    n = int(len(clean))
    if n == 0:
        return {"valid_count": 0}

    vals = clean.to_numpy(dtype=float)
    finite_mask = np.isfinite(vals)
    n_non_finite = int((~finite_mask).sum())
    vals = vals[finite_mask]
    n = int(len(vals))
    if n == 0:
        return {"valid_count": 0, "non_finite_count": n_non_finite}

    mean_v = float(np.mean(vals))
    std_v = float(np.std(vals, ddof=1)) if n > 1 else 0.0
    q25, median_v, q75 = [float(x) for x in np.percentile(vals, [25, 50, 75])]
    iqr_v = q75 - q25
    mad_v = float(np.median(np.abs(vals - median_v)))

    # IQR fence outliers
    if iqr_v > 0:
        lower_f = q25 - 1.5 * iqr_v
        upper_f = q75 + 1.5 * iqr_v
        iqr_outliers = int(((vals < lower_f) | (vals > upper_f)).sum())
    else:
        lower_f, upper_f, iqr_outliers = q25, q75, 0

    # Modified Z-score via MAD (Iglewicz & Hoaglin threshold 3.5)
    if mad_v > 0:
        mod_z = 0.6745 * (vals - median_v) / mad_v
        mad_outliers = int((np.abs(mod_z) > 3.5).sum())
    else:
        mad_outliers = 0

    # 5% trimmed mean for outlier influence sensitivity
    trim_mean_v = float(stats.trim_mean(vals, 0.05)) if n >= 20 else mean_v

    # Skewness, kurtosis, normality
    skew_v = float(stats.skew(vals, bias=False)) if n >= 3 and std_v > 0 else 0.0
    kurt_v = float(stats.kurtosis(vals, bias=False)) if n >= 4 and std_v > 0 else 0.0

    norm_test_name = None
    norm_p = None
    if std_v > 0:
        if 3 <= n <= 5000:
            norm_test_name = "shapiro"
            _, norm_p = stats.shapiro(vals)
        elif n >= 8:
            norm_test_name = "normaltest"
            _, norm_p = stats.normaltest(vals)

    # Log1p skewness sensitivity for non-negative skewed variables
    log1p_skew = None
    if float(np.min(vals)) >= 0.0 and n >= 3 and std_v > 0:
        log_vals = np.log1p(vals)
        if float(np.std(log_vals)) > 0:
            log1p_skew = float(stats.skew(log_vals, bias=False))

    zero_count = int((vals == 0).sum())
    neg_count = int((vals < 0).sum())

    return {
        "valid_count": n,
        "non_finite_count": n_non_finite,
        "min": _safe_float(np.min(vals)),
        "q25": _safe_float(q25),
        "median": _safe_float(median_v),
        "q75": _safe_float(q75),
        "max": _safe_float(np.max(vals)),
        "mean": _safe_float(mean_v),
        "std": _safe_float(std_v),
        "iqr": _safe_float(iqr_v),
        "mad": _safe_float(mad_v),
        "trim_mean_5pct": _safe_float(trim_mean_v),
        "mean_vs_trim_diff_pct": _safe_float(
            ((mean_v - trim_mean_v) / abs(trim_mean_v) * 100.0)
            if abs(trim_mean_v) > 1e-12
            else 0.0,
            2,
        ),
        "skewness": _safe_float(skew_v, 3),
        "kurtosis": _safe_float(kurt_v, 3),
        "log1p_skewness": _safe_float(log1p_skew, 3),
        "normality_test": norm_test_name,
        "normality_p": _safe_float(norm_p, 6),
        "iqr_outlier_count": iqr_outliers,
        "iqr_outlier_pct": _safe_float(iqr_outliers / n * 100.0, 2),
        "mad_outlier_count": mad_outliers,
        "mad_outlier_pct": _safe_float(mad_outliers / n * 100.0, 2),
        "zero_pct": _safe_float(zero_count / n * 100.0, 2),
        "negative_pct": _safe_float(neg_count / n * 100.0, 2),
    }


def run_eda(
    df: pd.DataFrame,
    meta: dict[str, Any],
    *,
    group_col: str | None = None,
    entity_col: str | None = None,
    split_col: str | None = None,
    corr_threshold: float = 0.70,
) -> dict[str, Any]:
    """Run full EDA diagnostics and return structured summary dictionary."""
    n_rows, n_cols = df.shape
    dup_rows = int(df.duplicated().sum()) if n_rows > 0 else 0
    mem_mb = float(df.memory_usage(deep=True).sum() / (1024 * 1024))

    numeric_cols = [
        c for c in df.columns if pd.api.types.is_numeric_dtype(df[c]) and not pd.api.types.is_bool_dtype(df[c])
    ]
    categorical_cols = [c for c in df.columns if c not in numeric_cols]

    # Per-column missingness & schema
    schema_rows = []
    for col in df.columns:
        s = df[col]
        miss_n = int(s.isna().sum())
        miss_pct = (miss_n / n_rows * 100.0) if n_rows > 0 else 0.0
        n_unique = int(s.nunique(dropna=True))
        schema_rows.append(
            {
                "column": str(col),
                "dtype": str(s.dtype),
                "missing_count": miss_n,
                "missing_pct": round(miss_pct, 2),
                "unique_count": n_unique,
                "unique_ratio_pct": round((n_unique / max(n_rows - miss_n, 1)) * 100.0, 2),
            }
        )

    # Numeric profiles
    numeric_profiles: dict[str, dict[str, Any]] = {}
    for col in numeric_cols:
        numeric_profiles[str(col)] = analyze_numeric_column(df[col])

    # Categorical summary (cardinality + top-3 frequency shares, avoiding printing PII IDs when high cardinality)
    categorical_profiles: dict[str, dict[str, Any]] = {}
    for col in categorical_cols:
        s = df[col].dropna().astype(str)
        n_valid = int(len(s))
        n_unique = int(s.nunique())
        top_share = None
        top_items: list[dict[str, Any]] = []
        if n_valid > 0:
            vc = s.value_counts().head(3)
            top_share = round(float(vc.iloc[0]) / n_valid * 100.0, 2)
            # Only show category labels when low cardinality (<= 50 unique values) to avoid leaking direct IDs
            if n_unique <= 50:
                for label, cnt in vc.items():
                    top_items.append(
                        {"value": str(label)[:40], "count": int(cnt), "pct": round(int(cnt) / n_valid * 100.0, 2)}
                    )
        categorical_profiles[str(col)] = {
            "valid_count": n_valid,
            "unique_count": n_unique,
            "high_cardinality": n_unique > 50,
            "top_category_pct": top_share,
            "top_categories": top_items,
        }

    # Missingness by group_col
    group_missing_audit: list[dict[str, Any]] = []
    if group_col and group_col in df.columns:
        g_counts = df[group_col].fillna("(MISSING)").astype(str)
        top_groups = g_counts.value_counts().head(10).index.tolist()
        sub = df[g_counts.isin(top_groups)]
        sub_g = g_counts[g_counts.isin(top_groups)]
        for col in df.columns:
            if col == group_col:
                continue
            rates = sub[col].isna().groupby(sub_g).mean() * 100.0
            if len(rates) >= 2:
                spread = float(rates.max() - rates.min())
                if spread >= 5.0:
                    group_missing_audit.append(
                        {
                            "column": str(col),
                            "max_missing_pct": round(float(rates.max()), 2),
                            "min_missing_pct": round(float(rates.min()), 2),
                            "spread_pct": round(spread, 2),
                            "by_group": {str(k): round(float(v), 2) for k, v in rates.items()},
                        }
                    )
        group_missing_audit.sort(key=lambda x: x["spread_pct"], reverse=True)

    # Split / entity leakage audit
    leakage_audit: dict[str, Any] | None = None
    if split_col and split_col in df.columns:
        split_counts = df[split_col].fillna("(MISSING)").astype(str).value_counts().to_dict()
        leakage_audit = {
            "split_col": split_col,
            "split_row_counts": {str(k): int(v) for k, v in split_counts.items()},
            "entity_col": entity_col,
            "overlapping_entities": None,
            "overlap_pairs": [],
        }
        if entity_col and entity_col in df.columns:
            valid_pairs = df[[split_col, entity_col]].dropna()
            splits = sorted(valid_pairs[split_col].astype(str).unique().tolist())
            sets = {
                sp: set(valid_pairs.loc[valid_pairs[split_col].astype(str) == sp, entity_col].astype(str))
                for sp in splits
            }
            all_overlaps: set[str] = set()
            pair_list = []
            for i in range(len(splits)):
                for j in range(i + 1, len(splits)):
                    s1, s2 = splits[i], splits[j]
                    inter = sets[s1] & sets[s2]
                    if inter:
                        all_overlaps |= inter
                        pair_list.append({"split_a": s1, "split_b": s2, "overlap_count": len(inter)})
            leakage_audit["overlapping_entities"] = len(all_overlaps)
            leakage_audit["overlap_pairs"] = pair_list

    # Correlations (Pearson & Spearman) on numeric columns with variance > 0
    valid_num_cols = [
        c for c in numeric_cols if numeric_profiles[str(c)].get("valid_count", 0) >= 3
        and (numeric_profiles[str(c)].get("std") or 0) > 0
    ]
    high_corr_pairs: list[dict[str, Any]] = []
    pearson_dict: dict[str, dict[str, float | None]] = {}
    spearman_dict: dict[str, dict[str, float | None]] = {}

    if len(valid_num_cols) >= 2:
        # Cap to first 30 numeric columns to keep runtime and report bounded
        corr_cols = valid_num_cols[:30]
        num_df = df[corr_cols].apply(pd.to_numeric, errors="coerce")
        p_mat = num_df.corr(method="pearson")
        s_mat = num_df.corr(method="spearman")

        for c1 in corr_cols:
            pearson_dict[str(c1)] = {str(c2): _safe_float(p_mat.loc[c1, c2], 4) for c2 in corr_cols}
            spearman_dict[str(c1)] = {str(c2): _safe_float(s_mat.loc[c1, c2], 4) for c2 in corr_cols}

        for i in range(len(corr_cols)):
            for j in range(i + 1, len(corr_cols)):
                c1, c2 = corr_cols[i], corr_cols[j]
                pr = _safe_float(p_mat.loc[c1, c2], 4)
                sr = _safe_float(s_mat.loc[c1, c2], 4)
                max_abs = max(abs(pr or 0.0), abs(sr or 0.0))
                if max_abs >= corr_threshold:
                    high_corr_pairs.append(
                        {
                            "col_a": str(c1),
                            "col_b": str(c2),
                            "pearson": pr,
                            "spearman": sr,
                            "max_abs": round(max_abs, 4),
                        }
                    )
        high_corr_pairs.sort(key=lambda x: x["max_abs"], reverse=True)

    # Quality risk flags
    risks: list[dict[str, str]] = []
    if dup_rows > 0:
        risks.append(
            {
                "level": "medium" if dup_rows / max(n_rows, 1) > 0.01 else "low",
                "item": f"检测到 {dup_rows:,} 条完全重复行（占 {dup_rows / max(n_rows, 1) * 100:.2f}%）",
            }
        )
    for row in schema_rows:
        if row["missing_pct"] >= 20.0:
            risks.append({"level": "high", "item": f"字段 `{row['column']}` 缺失率达 {row['missing_pct']:.2f}%"})
        elif row["missing_pct"] >= 5.0:
            risks.append({"level": "medium", "item": f"字段 `{row['column']}` 缺失率为 {row['missing_pct']:.2f}%"})
    if leakage_audit and (leakage_audit.get("overlapping_entities") or 0) > 0:
        risks.append(
            {
                "level": "high",
                "item": f"跨切分实体泄漏：字段 `{entity_col}` 在 `{split_col}` 之间存在 {leakage_audit['overlapping_entities']} 个重叠实体",
            }
        )
    for item in group_missing_audit[:5]:
        risks.append(
            {
                "level": "medium",
                "item": f"分组缺失失衡：字段 `{item['column']}` 按 `{group_col}` 分组缺失率极差达 {item['spread_pct']:.1f}%",
            }
        )
    for col, prof in numeric_profiles.items():
        if (prof.get("iqr_outlier_pct") or 0) >= 5.0:
            risks.append(
                {
                    "level": "low",
                    "item": f"字段 `{col}` IQR 异常值占比 {prof['iqr_outlier_pct']:.2f}%（均值 {prof['mean']} vs 5% 截尾均值 {prof['trim_mean_5pct']}）",
                }
            )

    return {
        "meta": meta,
        "overview": {
            "rows_inspected": n_rows,
            "columns": n_cols,
            "numeric_columns": len(numeric_cols),
            "categorical_columns": len(categorical_cols),
            "duplicate_rows": dup_rows,
            "duplicate_pct": round(dup_rows / max(n_rows, 1) * 100.0, 2),
            "memory_mb": round(mem_mb, 3),
        },
        "risks": risks,
        "schema": schema_rows,
        "numeric_profiles": numeric_profiles,
        "categorical_profiles": categorical_profiles,
        "group_missing_audit": group_missing_audit,
        "leakage_audit": leakage_audit,
        "correlations": {
            "threshold": corr_threshold,
            "high_pairs": high_corr_pairs,
            "pearson": pearson_dict,
            "spearman": spearman_dict,
        },
    }


def generate_plots(df: pd.DataFrame, summary: dict[str, Any], plots_dir: Path) -> list[str]:
    """Generate optional diagnostic PNG charts using non-interactive matplotlib backend."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plots_dir.mkdir(parents=True, exist_ok=True)
    generated: list[str] = []

    # 1. Missingness chart (only if any missingness exists)
    miss_rows = [r for r in summary["schema"] if r["missing_count"] > 0]
    if miss_rows:
        miss_rows = sorted(miss_rows, key=lambda x: x["missing_pct"], reverse=True)[:20]
        fig, ax = plt.subplots(figsize=(8, max(3.0, 0.35 * len(miss_rows) + 1.2)))
        labels = [r["column"] for r in miss_rows][::-1]
        vals = [r["missing_pct"] for r in miss_rows][::-1]
        ax.barh(labels, vals, color="#D97706")
        ax.set_xlabel("Missing Rate (%)")
        ax.set_title("Missingness by Column (Top 20)")
        ax.set_xlim(0, min(100, max(vals) * 1.15 + 2))
        for idx, v in enumerate(vals):
            ax.text(v + 0.5, idx, f"{v:.1f}%", va="center", fontsize=8)
        fig.tight_layout()
        out = plots_dir / "missingness.png"
        fig.savefig(out, dpi=140)
        plt.close(fig)
        generated.append(str(out))

    # 2. Numeric distributions (up to 9 columns)
    num_cols = [c for c, p in summary["numeric_profiles"].items() if p.get("valid_count", 0) >= 2][:9]
    if num_cols:
        ncols = min(3, len(num_cols))
        nrows = math.ceil(len(num_cols) / ncols)
        fig, axes = plt.subplots(nrows, ncols, figsize=(4.2 * ncols, 3.2 * nrows))
        axes_flat = np.atleast_1d(axes).ravel()
        for ax, col in zip(axes_flat, num_cols):
            vals = pd.to_numeric(df[col], errors="coerce").dropna().to_numpy(dtype=float)
            vals = vals[np.isfinite(vals)]
            ax.hist(vals, bins=min(30, max(8, int(math.sqrt(len(vals))))), color="#2563EB", alpha=0.8, edgecolor="white")
            ax.axvline(float(np.median(vals)), color="#DC2626", linestyle="--", linewidth=1.2, label="median")
            ax.set_title(str(col)[:28], fontsize=9)
            ax.tick_params(labelsize=8)
        for ax in axes_flat[len(num_cols):]:
            ax.axis("off")
        fig.suptitle("Numeric Column Distributions (red dashed = median)", fontsize=11)
        fig.tight_layout()
        out = plots_dir / "distributions.png"
        fig.savefig(out, dpi=140)
        plt.close(fig)
        generated.append(str(out))

    # 3. Correlation heatmap
    pearson_map = summary["correlations"]["pearson"]
    if len(pearson_map) >= 2:
        cols = list(pearson_map.keys())[:15]
        mat = np.array([[pearson_map[r].get(c) or 0.0 for c in cols] for r in cols], dtype=float)
        size = max(5.0, 0.55 * len(cols) + 2.0)
        fig, ax = plt.subplots(figsize=(size, size * 0.88))
        im = ax.imshow(mat, cmap="RdBu_r", vmin=-1.0, vmax=1.0)
        ax.set_xticks(range(len(cols)))
        ax.set_yticks(range(len(cols)))
        ax.set_xticklabels([c[:18] for c in cols], rotation=45, ha="right", fontsize=8)
        ax.set_yticklabels([c[:18] for c in cols], fontsize=8)
        if len(cols) <= 12:
            for i in range(len(cols)):
                for j in range(len(cols)):
                    v = mat[i, j]
                    ax.text(j, i, f"{v:.2f}", ha="center", va="center", fontsize=7, color="white" if abs(v) > 0.55 else "black")
        fig.colorbar(im, ax=ax, fraction=0.046, pad=0.04)
        ax.set_title("Pearson Correlation Matrix")
        fig.tight_layout()
        out = plots_dir / "correlation_heatmap.png"
        fig.savefig(out, dpi=140)
        plt.close(fig)
        generated.append(str(out))

    return generated


def format_markdown(summary: dict[str, Any], plot_paths: list[str] | None = None) -> str:
    """Format the structured EDA summary into a concise Chinese Markdown report."""
    m = summary["meta"]
    ov = summary["overview"]
    lines: list[str] = [
        f"# 探索性数据分析（EDA）数据质量报告：{m['file_name']}",
        "",
        "> **说明**：本报告为只读探索性统计摘要，未改动原始数据，也不构成因果或验证性推断。",
        "",
        "## 1. 数据集概况与扫描边界",
        "",
        "| 指标 | 数值 |",
        "|---|---|",
        f"| 文件格式 / 体积 | `{m['format']}` / {m['size_bytes']:,} bytes |",
        f"| 扫描行数 / 是否截断 | {ov['rows_inspected']:,} / {'是（达上限 ' + str(m['max_rows_cap']) + '）' if m['truncated'] else '否（全量扫描）'} |",
        f"| 字段数（数值 / 类别） | {ov['columns']}（{ov['numeric_columns']} / {ov['categorical_columns']}） |",
        f"| 完全重复行 | {ov['duplicate_rows']:,}（{ov['duplicate_pct']:.2f}%） |",
        f"| 内存占用估算 | {ov['memory_mb']:.3f} MB |",
        "",
        "## 2. 数据质量风险提示",
        "",
    ]

    if summary["risks"]:
        level_map = {"high": "高", "medium": "中", "low": "低"}
        for r in summary["risks"]:
            lines.append(f"- **[{level_map.get(r['level'], r['level'])}]** {r['item']}")
    else:
        lines.append("- 未检测到显著缺失率、重复行或跨集泄漏风险。")

    lines.extend(
        [
            "",
            "## 3. 字段模式与缺失概览",
            "",
            "| 字段 | 类型 | 缺失数 | 缺失率(%) | 唯一值数 | 唯一占比(%) |",
            "|---|---|---:|---:|---:|---:|",
        ]
    )
    for row in summary["schema"]:
        lines.append(
            f"| `{row['column']}` | `{row['dtype']}` | {row['missing_count']:,} | "
            f"{row['missing_pct']:.2f}% | {row['unique_count']:,} | {row['unique_ratio_pct']:.2f}% |"
        )

    if summary["group_missing_audit"]:
        lines.extend(["", "### 分组缺失率失衡审计（组间极差 ≥ 5%）", ""])
        for g in summary["group_missing_audit"]:
            detail = ", ".join(f"{k}: {v:.1f}%" for k, v in g["by_group"].items())
            lines.append(f"- `{g['column']}`：极差 **{g['spread_pct']:.1f}%**（{detail}）")

    if summary["leakage_audit"]:
        la = summary["leakage_audit"]
        lines.extend(
            [
                "",
                "### 数据切分与实体泄漏审计",
                "",
                f"- 切分列 `{la['split_col']}` 行数分布：{la['split_row_counts']}",
            ]
        )
        if la["entity_col"]:
            ov_cnt = la["overlapping_entities"]
            status = "通过（0 重叠）" if ov_cnt == 0 else f"告警：存在 {ov_cnt} 个跨集重叠实体"
            lines.append(f"- 实体列 `{la['entity_col']}` 跨切分重叠检查：**{status}**")
            for pair in la["overlap_pairs"]:
                lines.append(f"  - `{pair['split_a']}` ∩ `{pair['split_b']}`：{pair['overlap_count']} 个重叠实体")

    if summary["numeric_profiles"]:
        lines.extend(
            [
                "",
                "## 4. 数值变量分布、正态性与异常值敏感性",
                "",
                "| 字段 | 均值 | 标准差 | 中位数 | IQR | 5%截尾均值 | 偏度 | 正态检验 p | IQR异常(%) | MAD异常(%) |",
                "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
            ]
        )
        for col, p in summary["numeric_profiles"].items():
            if p.get("valid_count", 0) == 0:
                lines.append(f"| `{col}` | - | - | - | - | - | - | - | - | - |")
                continue
            p_str = f"{p['normality_p']:.4g}" if p.get("normality_p") is not None else "-"
            lines.append(
                f"| `{col}` | {p['mean']} | {p['std']} | {p['median']} | {p['iqr']} | "
                f"{p['trim_mean_5pct']} | {p['skewness']} | {p_str} | "
                f"{p['iqr_outlier_pct']}% | {p['mad_outlier_pct']}% |"
            )

    high_pairs = summary["correlations"]["high_pairs"]
    lines.extend(["", f"## 5. 强相关变量对（|r| ≥ {summary['correlations']['threshold']:.2f}）", ""])
    if high_pairs:
        lines.extend(["| 变量 A | 变量 B | Pearson r | Spearman ρ |", "|---|---|---:|---:|"])
        for pair in high_pairs[:20]:
            lines.append(f"| `{pair['col_a']}` | `{pair['col_b']}` | {pair['pearson']} | {pair['spearman']} |")
    else:
        lines.append("- 未发现达到阈值的强相关数值变量对。")

    if plot_paths:
        lines.extend(["", "## 6. 可视化产物", ""])
        for p in plot_paths:
            lines.append(f"- `{p}`")

    lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description="Bounded, read-only Exploratory Data Analysis (EDA) profiler.")
    parser.add_argument("input", help="Path to local input file (.csv, .tsv, .json, .npy, optional .xlsx/.parquet)")
    parser.add_argument("--delimiter", default=None, help="Explicit delimiter override for CSV/TSV")
    parser.add_argument("--missing-tokens", default=None, help="Comma-separated custom missing tokens (e.g. NA,-999)")
    parser.add_argument("--max-rows", type=int, default=200_000, help="Row inspection cap (default: 200000)")
    parser.add_argument("--max-bytes", type=int, default=MAX_FILE_BYTES_DEFAULT, help="Input file byte cap")
    parser.add_argument("--group-col", default=None, help="Optional categorical column for group missingness audit")
    parser.add_argument("--entity-col", default=None, help="Optional entity ID column for split-leakage audit")
    parser.add_argument("--split-col", default=None, help="Optional dataset split column (e.g. train/val/test)")
    parser.add_argument("--corr-threshold", type=float, default=0.70, help="High-correlation alert threshold (default: 0.70)")
    parser.add_argument("--plots-dir", default=None, help="Optional directory to write diagnostic PNG charts")
    parser.add_argument("--md-out", default=None, help="Optional path to write Markdown report")
    parser.add_argument("--json-out", default=None, help="Optional path to write JSON summary")
    args = parser.parse_args()

    tokens = [t.strip() for t in args.missing_tokens.split(",") if t.strip()] if args.missing_tokens else None
    df, meta = load_dataset(
        Path(args.input),
        delimiter=args.delimiter,
        max_rows=args.max_rows,
        missing_tokens=tokens,
        max_bytes=args.max_bytes,
    )
    summary = run_eda(
        df,
        meta,
        group_col=args.group_col,
        entity_col=args.entity_col,
        split_col=args.split_col,
        corr_threshold=args.corr_threshold,
    )

    plot_paths: list[str] = []
    if args.plots_dir:
        plot_paths = generate_plots(df, summary, Path(args.plots_dir))
        summary["plots"] = plot_paths

    md_text = format_markdown(summary, plot_paths)
    if args.md_out:
        out_path = Path(args.md_out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(md_text, encoding="utf-8")
    else:
        print(md_text)

    if args.json_out:
        json_path = Path(args.json_out)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")

    return 0


if __name__ == "__main__":
    sys.exit(main())
