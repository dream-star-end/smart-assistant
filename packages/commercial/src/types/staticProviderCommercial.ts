// 静态 key 文本 provider 的 **commercial 侧语义映射**。
//
// 路由元数据(endpoint / matchesRoute / inboundModelIds / canonicalize / strip / maxInputTokens)
// 在 @openclaude/protocol 的 STATIC_KEY_PROVIDERS。本表只放 commercial 独有语义：
//   - keyConfigField     : 该 provider 的静态 key 在 commercial Config 里的字段名(wiring/guard 用)
//   - notConfiguredHttpCode: 缺 key 时 proxy 返回的 503 错误码
//   - rejectMetricLabel  : 缺 key 时打点的 ProxyRejectReason
//   - egress             : 出站出口策略(部署网络拓扑语义),见 StaticProviderCommercialMeta.egress 注释
//
// 故意**不**放进 protocol —— protocol 是 commercial+gateway 共享的纯路由契约，不应耦合
// commercial 的 config/错误码/metrics(Codex plan review #1)。

import type { StaticProviderId } from "@openclaude/protocol";

export interface StaticProviderCommercialMeta {
  /** 静态 key 在 commercial Config 里的字段名(不含 key 值本身) */
  readonly keyConfigField:
    | "DEEPSEEK_API_KEY"
    | "MINIMAX_TOKEN_PLAN_KEY"
    | "ARK_CODING_PLAN_KEY"
    | "ARK_AGENT_PLAN_KEY"
    | "OPENCODE_GO_API_KEY"
    | "MOONSHOT_CODING_PLAN_KEY"
    | "BAILIAN_TOKEN_PLAN_KEY"
    | "SCNET_TOKEN_PLAN_KEY";
  /** 缺 key → 503 错误码 */
  readonly notConfiguredHttpCode:
    | "DEEPSEEK_NOT_CONFIGURED"
    | "MINIMAX_NOT_CONFIGURED"
    | "ARK_NOT_CONFIGURED"
    | "OPENCODEGO_NOT_CONFIGURED"
    | "KIMI_NOT_CONFIGURED"
    | "ARK_K3_NOT_CONFIGURED"
    | "MOONSHOT_NOT_CONFIGURED"
    | "BAILIAN_NOT_CONFIGURED"
    | "SCNET_NOT_CONFIGURED";
  /** 缺 key → reject metric label(须与 admin/metrics.ts ProxyRejectReason 一致) */
  readonly rejectMetricLabel:
    | "deepseek_config"
    | "minimax_config"
    | "ark_config"
    | "opencodego_config"
    | "kimi_config"
    | "ark_k3_config"
    | "moonshot_config"
    | "bailian_config"
    | "scnet_config";
  /**
   * 出站出口策略(commercial 部署网络拓扑语义,非 protocol 路由契约,故落本表)。
   *
   *   - "direct": upstream fetch 显式挂**无代理直连** dispatcher(directEgressDispatcher)。
   *     适用国内/亚洲端点(ark 北京 / deepseek / minimax 新加坡)—— 从海外部署机直连即可达且更稳。
   *     **必须显式直连**,否则会落到 gateway 启动装的全局 EnvHttpProxyAgent(那是给 Anthropic
   *     出海用的日本节点 HTTPS_PROXY),变成"海外→日本→中国"双重跨境,长流式易半路断
   *     (proxy_finalize_aborted / TypeError: fetch failed)。实测 ark/minimax 绕日本 TLS 抖到 ~6s,
   *     直连 ~0.3s。
   *   - "proxy":  不挂 dispatcher,落全局默认出口(EnvHttpProxyAgent / HTTPS_PROXY)。预留给未来
   *     "需出海才可达"的静态 provider。
   *
   * 新增 provider 必须显式声明本字段(无默认),避免再次落进"dispatcher=undefined 被全局代理
   * 静默接管 → 绕日本"的陷阱。
   */
  readonly egress: "direct" | "proxy";
}

export const STATIC_PROVIDER_META: Record<StaticProviderId, StaticProviderCommercialMeta> = {
  deepseek: {
    keyConfigField: "DEEPSEEK_API_KEY",
    notConfiguredHttpCode: "DEEPSEEK_NOT_CONFIGURED",
    rejectMetricLabel: "deepseek_config",
    // api.deepseek.com:国内端点,海外部署机直连可达且优于绕日本(实测 TLS 0.32s vs 1.11s)。
    egress: "direct",
  },
  minimax: {
    // 2026-07-07:切回 MiniMax 官方(回退 06-30 火山迁移;火山 Ark 大图识图挂死,官方 4.9s)。
    // key 改回 MINIMAX_TOKEN_PLAN_KEY;上游 api.minimaxi.com/anthropic/v1/messages(见 staticKeyProviders)。
    keyConfigField: "MINIMAX_TOKEN_PLAN_KEY",
    notConfiguredHttpCode: "MINIMAX_NOT_CONFIGURED",
    rejectMetricLabel: "minimax_config",
    // api.minimaxi.com:新加坡端点,海外直连最快;绕日本 TLS 抖到 ~6s 且半路断 → 必须 direct。
    egress: "direct",
  },
  ark: {
    keyConfigField: "ARK_CODING_PLAN_KEY",
    notConfiguredHttpCode: "ARK_NOT_CONFIGURED",
    rejectMetricLabel: "ark_config",
    // ark.cn-beijing.volces.com:火山北京端点,直连 TLS ~0.3s 且稳;绕日本双重跨境 ~6s 且半路断。
    egress: "direct",
  },
  scnet: {
    keyConfigField: "SCNET_TOKEN_PLAN_KEY",
    notConfiguredHttpCode: "SCNET_NOT_CONFIGURED",
    rejectMetricLabel: "scnet_config",
    // api.scnet.cn 为国内超算互联网入口；生产机直连探活 200，显式 direct
    // 避免绕 Anthropic 日本代理。
    egress: "direct",
  },
  opencodego: {
    keyConfigField: "OPENCODE_GO_API_KEY",
    notConfiguredHttpCode: "OPENCODEGO_NOT_CONFIGURED",
    rejectMetricLabel: "opencodego_config",
    // opencode.ai:Cloudflare 全球 anycast(Go 档服务器美/欧/新加坡),海外部署机直连可达
    // (2026-07-05 部署机直连探针全通);无需绕日本节点。若未来直连劣化再评估切 "proxy"。
    egress: "direct",
  },
  kimi: {
    // 与 minimax 共 key:同一张火山方舟 Agent Plan 订阅(/api/plan)同时托管 MiniMax-M3 与
    // kimi-k2.7-code,key 字段复用 ARK_AGENT_PLAN_KEY(keyConfigField 与 provider 本就非 1:1,
    // minimax 先例)。缺 key 时两 provider 同时 503,各自独立打点。
    keyConfigField: "ARK_AGENT_PLAN_KEY",
    notConfiguredHttpCode: "KIMI_NOT_CONFIGURED",
    rejectMetricLabel: "kimi_config",
    // ark.cn-beijing.volces.com:火山北京端点,同 minimax/ark 必须直连(绕日本双重跨境会断流)。
    egress: "direct",
  },
  "ark-k3": {
    // 火山 Agent Plan K3 与 kimi-k2.7-code 共订阅/key，但能力和平台 model id 独立。
    keyConfigField: "ARK_AGENT_PLAN_KEY",
    notConfiguredHttpCode: "ARK_K3_NOT_CONFIGURED",
    rejectMetricLabel: "ark_k3_config",
    egress: "direct",
  },
  moonshot: {
    // Moonshot 官方「Kimi For Coding」订阅(kimi-k3,2026-07-17)。独立订阅独立 key,
    // 与火山转售的 'kimi'(ARK_AGENT_PLAN_KEY)互不相干。
    keyConfigField: "MOONSHOT_CODING_PLAN_KEY",
    notConfiguredHttpCode: "MOONSHOT_NOT_CONFIGURED",
    rejectMetricLabel: "moonshot_config",
    // api.kimi.com:国内域名(部署机实测直连可达;若走出海代理会被上游按出口 IP 掐断 TLS,
    // 2026-07-17 实测经日本节点 SSL_ERROR_SYSCALL)→ 必须 direct。
    egress: "direct",
  },
  bailian: {
    // 阿里云百炼 Token Plan 正式 qwen3.8-max。聊天中出现过的 key 只用于开发验证，
    // 生产必须先旋转并通过 EnvironmentFile 注入。
    keyConfigField: "BAILIAN_TOKEN_PLAN_KEY",
    notConfiguredHttpCode: "BAILIAN_NOT_CONFIGURED",
    rejectMetricLabel: "bailian_config",
    // token-plan.cn-beijing.maas.aliyuncs.com 为北京端点，显式直连避免绕全局日本代理。
    egress: "direct",
  },
};
