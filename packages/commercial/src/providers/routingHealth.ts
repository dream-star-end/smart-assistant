export type HealthStatus = "healthy" | "degraded";

// ─── 生效健康派生(动作层/展示层唯一口径)──────────────────────────────
//
// 生效降级 = forced_degraded,或 auto 模式下观测判定为 degraded;forced_healthy 恒健康。
// /api/models 注解、proxy 503 闸、admin badge 全用此派生,不各自解释三态。

export type HealthMode = "auto" | "forced_degraded" | "forced_healthy";

export interface ProviderHealthRow {
  health_status: HealthStatus | null;
  health_mode: HealthMode;
  degraded_since: Date | string | null;
  degrade_reason: string | null;
  /** forced 模式下 since 的兜底展示锚点(admin 设置 mode 的时刻)。 */
  ops_updated_at?: Date | string | null;
}

export interface EffectiveHealth {
  degraded: boolean;
  mode: HealthMode;
  /** 观测判定(与 mode 分离,forced 时供 admin 看「真相 vs 强制」)。 */
  observed: HealthStatus;
  since: string | null;
  reason: string | null;
}

function iso(d: Date | string | null | undefined): string | null {
  if (d == null) return null;
  return typeof d === "string" ? d : d.toISOString();
}

export function effectiveHealth(row: ProviderHealthRow): EffectiveHealth {
  const observed: HealthStatus = row.health_status === "degraded" ? "degraded" : "healthy";
  if (row.health_mode === "forced_degraded") {
    return {
      degraded: true,
      mode: "forced_degraded",
      observed,
      since: iso(row.degraded_since) ?? iso(row.ops_updated_at),
      reason: row.degrade_reason ?? "管理员强制降级",
    };
  }
  if (row.health_mode === "forced_healthy") {
    return { degraded: false, mode: "forced_healthy", observed, since: null, reason: null };
  }
  // auto
  return {
    degraded: observed === "degraded",
    mode: "auto",
    observed,
    since: observed === "degraded" ? iso(row.degraded_since) : null,
    reason: observed === "degraded" ? row.degrade_reason : null,
  };
}
