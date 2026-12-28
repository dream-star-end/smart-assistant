// ─────────────────────────────────────────────────────────────────────────────
// wire 契约(与容器侧 gateway/src/modelCatalogClient.ts **逐字节同值**)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * bridge turn 的完整签名 authority envelope(base64url)。
 *
 * **parity 契约**:容器侧的同名常量在 `gateway/src/modelCatalogClient.ts`;两侧各持一份是
 * 有意的(gateway 不允许 import commercial —— 容器不该看见计费/DB 代码),漂移由
 * `__tests__/modelAuthorityGate.test.ts` 的跨包一致性断言守护。
 */
export const AUTHORITY_HEADER = "x-oc-model-authority";
/** turn lease envelope(base64url)。turn 内后续上游请求的长命凭据(R4-M1)。 */
export const TURN_LEASE_HEADER = "x-oc-turn-lease";
/** 本地路径(cron/synthetic/delegate)的 container-catalog token。 */
export const LOCAL_CATALOG_HEADER = "x-oc-local-catalog";

/** local_catalog token 的 kind 字面量(不与 bridge authority 混用)。 */
export const LOCAL_CATALOG_KIND = "local_catalog";

export type AuthorityKind = "bridge_signed" | "local_catalog";

/**
 * 容器 catalog client 自铸的本地路径 token。
 *
 * **不是授权凭据**:无签名,容器可任意构造 —— 所以 egress 只从它取 epoch 做 fence,
 * 其余(这个 uid 能不能用这个模型)全部走服务端权威(容器身份 → uid → grants → catalog)。
 * 伪造一个"更新的 epoch"不会带来任何越权:epoch 必须与 **DB 当前值**相等才放行,
 * 伪造只会让自己被拒。
 *
 * **`projectionRevision` 同理不可信(MAJOR-7,2026-07-12)**:它曾被原样写进 decision →
 * 落 `usage_records.projection_revision`,于是容器能**污染审计证据**(金额与授权始终安全 ——
 * 那两条走服务端权威 —— 但"这笔消费是在哪份用户投影下发生的"这条审计线索可被任意伪造)。
 * 现在 egress 按**已认证 uid 的当前 role/grants** 用同一份 fenced 快照重算,token 里的值
 * 降级为**比对值**:不一致只告警(合法漂移见 `recomputeProjectionRevision` 注释),永不落库。
 */
export interface LocalCatalogToken {
  v: 1;
  kind: typeof LOCAL_CATALOG_KIND;
  /** 该 uid 投影的哈希(全局 executionRevision 不下发容器,R2-M12)。 */
  projectionRevision: string;
  /** 容器 catalog 快照的 epoch(十进制字符串;BigInt 不能直接进 JSON)。 */
  securityEpoch: string;
}

export function encodeLocalCatalogToken(token: LocalCatalogToken): string {
  return Buffer.from(JSON.stringify(token), "utf8").toString("base64url");
}

/** 解析(fail-closed:任何形状不符 → 抛 GateReject,不做"尽力解析")。 */
export function parseLocalCatalogToken(raw: string): LocalCatalogToken {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new ModelGateReject("authority_invalid", "local catalog token undecodable");
  }
  const o = parsed as Partial<LocalCatalogToken> | null;
  if (
    !o ||
    typeof o !== "object" ||
    o.v !== 1 ||
    o.kind !== LOCAL_CATALOG_KIND ||
    typeof o.projectionRevision !== "string" ||
    o.projectionRevision === "" ||
    typeof o.securityEpoch !== "string" ||
    !/^\d+$/.test(o.securityEpoch)
  ) {
    throw new ModelGateReject("authority_invalid", "local catalog token shape invalid");
  }
  return {
    v: 1,
    kind: LOCAL_CATALOG_KIND,
    projectionRevision: o.projectionRevision,
    securityEpoch: o.securityEpoch,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 拒绝语义
// ─────────────────────────────────────────────────────────────────────────────

export type GateRejectKind =
  /** 模型不在 catalog active / 无价 / capability schema 未来版本 / engine 不该走本代理。 */
  | "not_available"
  /** 无凭据 / 验签失败 / 绑定字段(uid/containerId/model)不符。 */
  | "authority_invalid"
  /** epoch 或 executionRevision 漂移 —— 安全或计费配置在 turn 中途变了。 */
  | "config_changed"
  /** 本进程快照 unknown(NOTIFY 后重建未成 / DB 不可达)。 */
  | "catalog_unavailable";

/** 客户端可见的错误码(**不含** model/engine/provider/revision —— 不给探测面)。 */
const REJECT_CODE: Record<GateRejectKind, string> = {
  not_available: "MODEL_NOT_AVAILABLE",
  authority_invalid: "MODEL_AUTHORITY_INVALID",
  config_changed: "MODEL_CONFIG_CHANGED_RETRY_TURN",
  catalog_unavailable: "MODEL_CATALOG_UNAVAILABLE",
};

const REJECT_STATUS: Record<GateRejectKind, number> = {
  not_available: 403,
  authority_invalid: 403,
  config_changed: 409,
  catalog_unavailable: 503,
};

/** 客户端可见 message(通用文案;真实原因只进服务端日志的 `detail`)。 */
const REJECT_MESSAGE: Record<GateRejectKind, string> = {
  not_available: "model not available",
  authority_invalid: "model authority missing or invalid",
  config_changed: "model configuration changed, please retry in a new turn",
  catalog_unavailable: "model catalog unavailable",
};

export class ModelGateReject extends Error {
  readonly kind: GateRejectKind;
  /** 只进日志,不出网。 */
  readonly detail: string;

  constructor(kind: GateRejectKind, detail: string) {
    super(`${REJECT_CODE[kind]}: ${detail}`);
    this.name = "ModelGateReject";
    this.kind = kind;
    this.detail = detail;
  }

  get code(): string {
    return REJECT_CODE[this.kind];
  }
  get status(): number {
    return REJECT_STATUS[this.kind];
  }
  get clientMessage(): string {
    return REJECT_MESSAGE[this.kind];
  }
}
