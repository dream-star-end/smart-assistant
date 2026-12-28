/** Public catalog capability schema shared by import and admin validation. */
import { PLATFORM_REASONING_EFFORTS, type PlatformReasoningEffort } from '@openclaude/protocol/engineModels'

/**
 * 本进程能理解的 capability_profile schema 版本上限。
 * DB 行的 capability_schema_version > 本值 = 未来版本 → 消费侧 **fail-closed**
 * (R2-m15):该行不可路由、resolve() 抛错。**新增 profile 字段必须 bump 本常量**,
 * 并同步 gateway/容器侧的消费上限(切片 2)。
 */
export const CAPABILITY_SCHEMA_VERSION = 1;

/** capability_profile(JSONB)的 v1 形状 —— 与 0143 fn_model_catalog_capability 同源。 */
export interface ModelCapabilityProfile {
  /** 代理是否剥图:true = 保留图片发给上游;false = master proxy strip 图。不是模型能力的推断。 */
  supportsVision: boolean;
  reasoning: {
    /** 该模型可接受/展示的思考档位;空数组 = 不支持思考深度。 */
    supported: readonly PlatformReasoningEffort[];
    /** 仅 codex 型号有值;用户未覆盖时 runner 必须沿用它。 */
    codexModelDefault: PlatformReasoningEffort | null;
  };
  /** Observed node capabilities and the separately proven transport intersection. */
  remote?: { source: 'codex-app-server:model/list'; observed_service_tiers: string[]; observed_vision: boolean;
    service_tiers: string[]; supports_fast: boolean };
  /** CCB 本地曾经 baked 的执行开关；权威化后随 descriptor 每 turn 下发。 */
  ccb: {
    capabilityZero: boolean;
    supportsThinking: boolean;
    /** Catalog may declare the token. Issuance still requires the ready route. */
    contextOwner?: "box-native-v1";
  };
}

const EFFORT_SET: ReadonlySet<string> = new Set(PLATFORM_REASONING_EFFORTS);

function readReasoning(
  modelId: string,
  reasoning: Record<string, unknown> | undefined,
): ModelCapabilityProfile['reasoning'] {
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) {
    throw new TypeError(`model ${modelId}: capability_profile.reasoning must be an object`);
  }
  const supportedRaw = reasoning.supported;
  if (!Array.isArray(supportedRaw)) {
    throw new TypeError(`model ${modelId}: capability_profile.reasoning.supported must be an array`);
  }
  const supported: PlatformReasoningEffort[] = [];
  for (const e of supportedRaw) {
    if (typeof e !== "string" || !EFFORT_SET.has(e)) {
      throw new TypeError(`model ${modelId}: unknown reasoning effort ${String(e)}`);
    }
    supported.push(e as PlatformReasoningEffort);
  }
  const def = reasoning.codex_model_default;
  if (def !== null && (typeof def !== "string" || !EFFORT_SET.has(def))) {
    throw new TypeError(`model ${modelId}: invalid codex_model_default ${String(def)}`);
  }
  return {
    supported,
    codexModelDefault: (def as PlatformReasoningEffort | null) ?? null,
  };
}

function readCcbSettings(modelId: string, obj: Record<string, unknown>): ModelCapabilityProfile['ccb'] {
  const ccb = obj.ccb as Record<string, unknown> | undefined;
  if (
    !ccb ||
    typeof ccb !== "object" ||
    Array.isArray(ccb) ||
    typeof ccb.capability_zero !== "boolean" ||
    typeof ccb.supports_thinking !== "boolean"
  ) {
    throw new TypeError(`model ${modelId}: capability_profile.ccb must declare capability_zero/supports_thinking`);
  }
  let contextOwner: "box-native-v1" | undefined;
  if (ccb.context_owner !== undefined) {
    if (ccb.context_owner !== "box-native-v1") {
      throw new TypeError(`model ${modelId}: capability_profile.ccb.context_owner must be box-native-v1`);
    }
    contextOwner = "box-native-v1";
  }
  return {
    capabilityZero: ccb.capability_zero,
    supportsThinking: ccb.supports_thinking,
    ...(contextOwner === undefined ? {} : { contextOwner }),
  };
}

function readRemoteProof(modelId: string, obj: Record<string, unknown>): ModelCapabilityProfile['remote'] {
  let remote: ModelCapabilityProfile['remote'];
  if (obj.remote !== undefined) {
    const r = obj.remote as NonNullable<ModelCapabilityProfile['remote']>;
    if (!r || r.source !== 'codex-app-server:model/list' || typeof r.observed_vision !== 'boolean'
        || r.supports_fast !== false || !Array.isArray(r.service_tiers) || r.service_tiers.length !== 0
        || !Array.isArray(r.observed_service_tiers) || !r.observed_service_tiers.every(t => typeof t === 'string'))
      throw new TypeError(`model ${modelId}: remote capability proof invalid`);
    remote = structuredClone(r);
  }
  return remote;
}

/**
 * capability_profile 解析。DB 有 CHECK(jsonb object) 但没有 schema 校验 —— 形状校验在这里
 * fail-closed:任何缺字段/类型不符 → 抛错(载入期发现,而不是把畸形 descriptor 签进 envelope)。
 */
export function parseCapabilityProfile(modelId: string, raw: unknown): ModelCapabilityProfile {
  const obj = raw as Record<string, unknown> | null;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new TypeError(`model ${modelId}: capability_profile must be an object`);
  }
  const vision = obj.supports_vision;
  const reasoning = obj.reasoning as Record<string, unknown> | undefined;
  if (typeof vision !== "boolean") {
    throw new TypeError(`model ${modelId}: capability_profile.supports_vision must be boolean`);
  }
  const parsedReasoning = readReasoning(modelId, reasoning);
  const settings = readCcbSettings(modelId, obj);
  const remote = readRemoteProof(modelId, obj);
  return {
    ...(remote ? { remote } : {}),
    supportsVision: vision,
    reasoning: parsedReasoning,
    ccb: settings,
  };
}

/** 快照处于 unknown(收到 epoch NOTIFY 但尚未重建成功)→ 拒新请求(fail-closed)。 */
export class CatalogUnknownError extends Error {
  constructor(readonly cause?: unknown) {
    super("model catalog snapshot is unknown (rebuild pending or failed)");
    this.name = "CatalogUnknownError";
  }
}

/** capability_schema_version 超出本进程理解范围 → 该模型不可执行(fail-closed)。 */
export class UnknownCapabilitySchemaError extends Error {
  constructor(
    readonly modelId: string,
    readonly version: number,
  ) {
    super(
      `model ${modelId} declares capability_schema_version=${version} > supported ${CAPABILITY_SCHEMA_VERSION}`,
    );
    this.name = "UnknownCapabilitySchemaError";
  }
}
