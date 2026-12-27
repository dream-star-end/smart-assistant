// Shared schema, defaults and tolerant read normalization; no admin mutations.
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

// ─── config_json schema(严格) ───────────────────────────────────────

export const ResearchConfigJson = Type.Object(
  {
    litSources: Type.Object(
      {
        openalexMailto: Type.Optional(Type.String()),
        crossrefMailto: Type.Optional(Type.String()),
        unpaywallEmail: Type.Optional(Type.String()),
        ncpssdEnabled: Type.Optional(Type.Boolean()),
        /** S2 源开关(无 key 共享限速池;s2ApiKey secret 可配)。默认关。 */
        s2Enabled: Type.Optional(Type.Boolean()),
        /** PubMed 源开关(NCBI E-utilities,免费无 key)。默认开(见 DEFAULT)。 */
        pubmedEnabled: Type.Optional(Type.Boolean()),
        /** PubMed polite email(E-utilities tool/email 参数;未配回落 mailto 类配置)。 */
        pubmedEmail: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    ingest: Type.Object(
      {
        engine: Type.Union([
          Type.Literal("auto"),
          Type.Literal("local"),
          Type.Literal("mineru"),
          Type.Literal("mistral"),
        ]),
        mineruEndpoint: Type.Optional(Type.String()),
        grobidEndpoint: Type.Optional(Type.String()),
        mistralEndpoint: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    litrag: Type.Object(
      {
        embedBackend: Type.Union([Type.Literal("local"), Type.Literal("http")]),
        embedEndpoint: Type.Optional(Type.String()),
        vectorBackend: Type.Union([Type.Literal("inproc"), Type.Literal("qdrant")]),
        qdrantUrl: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    cite: Type.Object(
      {
        retraction: Type.Union([Type.Literal("crossref"), Type.Literal("off")]),
        strictDomains: Type.Array(Type.String()),
      },
      { additionalProperties: false },
    ),
    // MiniCheck 蕴含闸⑤(P1.5):off → 跳过;http → 调 endpoint;llm → 走平台 flash 模型
    // (缺省 deepseek-v4-flash,可选 model 覆写);strict=true 时低分 verified 降级 unsupported。
    minicheck: Type.Object(
      {
        backend: Type.Union([Type.Literal("off"), Type.Literal("http"), Type.Literal("llm")]),
        endpoint: Type.Optional(Type.String()),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        threshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
        strict: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    limits: Type.Object(
      {
        dailyCap: Type.Optional(Type.Integer()),
        perContainerPerMin: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    // 全文下载子系统(R5 Phase A;fetchFulltext 链)。默认关:关时 fetch 路由 404、
    // 行为与未上线前字节一致;unpaywallEmail 缺省回落 litSources.unpaywallEmail(调用方)。
    // Optional:旧 admin payload 不带 fetch 也过验(读路径由 coerce 补默认)。
    fetch: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          /** Unpaywall API polite email(必须真实邮箱;example.com 类会被 422 拒)。 */
          unpaywallEmail: Type.Optional(Type.String()),
          /** 显式机构 proxy URL(EZproxy/forward proxy);仅 fetchFulltext 链内生效。 */
          proxyUrl: Type.Optional(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ResearchConfigJson = Static<typeof ResearchConfigJson>

/** 缺省配置:全部走免费公开 API + 进程内 fallback,不依赖任何 secret/外部 infra。 */
export const DEFAULT_RESEARCH_CONFIG: ResearchConfigJson = {
  litSources: { ncpssdEnabled: false, s2Enabled: false, pubmedEnabled: true },
  ingest: { engine: "auto" },
  litrag: { embedBackend: "local", vectorBackend: "inproc" },
  cite: { retraction: "crossref", strictDomains: ["bio", "clinical", "policy"] },
  minicheck: { backend: "off" },
  limits: {},
  fetch: { enabled: false },
};

/** 把 DB 的 config_json 归一成强类型(缺字段用默认填补,容旧版本)。 */
export function coerceConfigJson(raw: unknown): ResearchConfigJson {
  if (raw && typeof raw === "object") {
    const merged = mergeWithDefault(raw as Record<string, unknown>);
    if (Value.Check(ResearchConfigJson, merged)) return merged;
  }
  return DEFAULT_RESEARCH_CONFIG;
}

/** 浅合并默认(每个子对象级)。仅用于读路径容错,不用于 patch 校验。 */
function mergeWithDefault(raw: Record<string, unknown>): ResearchConfigJson {
  const d = DEFAULT_RESEARCH_CONFIG;
  const sub = (k: keyof ResearchConfigJson) => ({
    ...(d[k] as object),
    ...((raw[k] as object) ?? {}),
  });
  return {
    litSources: sub("litSources"),
    ingest: sub("ingest"),
    litrag: sub("litrag"),
    cite: sub("cite"),
    minicheck: sub("minicheck"),
    limits: sub("limits"),
    fetch: sub("fetch"),
  } as ResearchConfigJson;
}
