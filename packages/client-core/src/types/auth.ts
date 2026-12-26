import type { OrgMembershipBrief } from './org'

/**
 * 当前用户。`displayName` / `roles` 是 UI 既有展示字段（Sidebar / SettingsCenter 等读它），
 * 由 api 层从 v5 后端的 `display_name` / `role` 适配而来，保证组件层零改动。
 * 其余字段是 v5 `/api/me` 的原生字段（按需消费；做成可选以免 demo fixture 冗余）。
 * 重要：`credits` 是字符串大数（可能越过 2^53），**绝不数值化**。
 */
export type User = {
  id: string;
  displayName: string;
  roles: string[];
  email?: string;
  role?: "user" | "admin";
  emailVerified?: boolean;
  avatarUrl?: string | null;
  /** 余额（积分），字符串大数，勿 Number() 化。 */
  credits?: string;
  createdAt?: string;
  /** 企业版(P3.1):caller 的 active org 归属。无归属 → null / 缺省。 */
  org?: OrgMembershipBrief | null;
  /**
   * cohort 分批切流 lane（P3 RFC D1）：`g<generation>.<slot>`（如 g42.B）或 null。
   * 由服务端 evaluateLane 在 /api/me 等响应体下发（同时 Set-Cookie oc_v5lane）；前端仅作
   * 状态/观测持有——**字段缺失=后端未部署 lane=向后兼容视为已就绪**（laneReady 不依赖本值）。
   */
  lane?: string | null;
  /**
   * 媒体工作室是否对当前用户开放（由后端 `/api/me` / `/api/auth/login` 按 D13 判定下发）。
   * 明确为 `false` 时前端跳过 `/api/studio/providers` 探测以消除首屏 404；缺省时保持旧后端兼容探测。
   */
  studioAvailable?: boolean;
};

/** access token 与身份代次的原子快照。epoch 每次登录尝试/登出/失效都递增。 */
export type AuthSnapshot = { token: string; epoch: number };

/**
 * 鉴权会话：access token + 身份 epoch 的唯一权威源（仅存内存，绝不落地）。
 *
 * 所有异步 refresh / REST replay / WS 恢复都必须拿起始 epoch 做 commit/expire；这样旧账号的
 * 晚到响应只能变成 stale no-op，绝不能覆盖新登录，也不能把新登录误判过期。
 */
export type AuthSession = {
  snapshot: () => AuthSnapshot;
  /** Changes on a new access token as well as identity changes; privileged UI subscribes to this fence. */
  getAccessGeneration: () => number;
  subscribeAccessGeneration: (listener: () => void) => () => void;
  /** 开始新身份边界（登录尝试/主动清理）：递增 epoch 并清 token，返回新 epoch。 */
  beginIdentity: () => number;
  /** 仅 expectedEpoch 仍为当前身份时写 token。 */
  commitToken: (expectedEpoch: number, token: string) => boolean;
  /** 仅 expectedEpoch 仍为当前身份时失效一次并通知 UI；重复/晚到调用返回 false。 */
  expire: (expectedEpoch: number) => boolean;
};

/** @deprecated 历史命名，等同 AuthSession；保留以减小调用点改动面。 */
export type Auth = AuthSession;

// ─── v5 REST 契约形态 ────────────────────────────────────────────────

/** 登录成功（POST /api/auth/login）。access token 仅存内存，refresh 走 HttpOnly cookie。 */
export type LoginResult = {
  accessToken: string;
  accessExp: number;
  refreshExp: number;
  remember: boolean;
  user: User;
  /**
   * cohort 分批切流 lane（P3 RFC D1，`g<generation>.<slot>` 或 null）。服务端下发/清除
   * cookie 后在响应体附带；缺失=后端未部署 lane=向后兼容（laneReady 视为已就绪，见 useLaneGate）。
   */
  lane?: string | null;
};

/** 静默刷新（POST /api/auth/refresh）。v5 仅回 access token，不回 user。 */
export type RefreshResult = {
  accessToken: string;
  accessExp: number;
  remember: boolean;
};

/** 静默续期的可判别结果；只有 invalid 才允许把用户带回登录页。 */
export type RefreshOutcome =
  | { kind: "success"; epoch: number; result: RefreshResult }
  | { kind: "invalid"; epoch: number }
  // throttled=true 表示限频早返(nextAllowedAt 未到,本次没发真实网络请求):不是新的失败
  // 证据,消费方不得计入重试次数,只补睡 retryAfterMs(两层时钟亚毫秒错位的收口语义)。
  // superseded=true 表示整段 REFRESH_RACE 阶梯都没等到新 cookie:跨 tab 锁内仍撞 race,说明本浏览器
  // 带的 refresh cookie 已被更早一次续期换掉、新 cookie 没落地,不会自愈(OCV5-638)。
  | {
      kind: "transient";
      epoch: number;
      retryAfterMs: number;
      throttled?: boolean;
      superseded?: boolean;
    }
  | { kind: "stale"; epoch: number };

/** 注册（POST /api/auth/register，201）。 */
export type RegisterResult = { userId: string; verifyEmailSent: boolean };

/** 邮箱验证（POST /api/auth/verify-email）。成功响应同时带 session(同 LoginResult)。 */
export type VerifyEmailResult = {
  userId: string;
  newlyVerified: boolean;
  accessToken: string;
  accessExp: number;
  refreshExp: number;
  remember: boolean;
  user: User;
  lane?: string | null;
};

/** 公开配置（GET /api/public/config）。匿名可读，驱动 Turnstile / 注册开关。 */
export type PublicConfig = {
  turnstileSiteKey: string;
  turnstileBypass: boolean;
  requireEmailVerified: boolean;
  featureRemoteSsh: boolean;
  featureImage2: boolean;
  allowRegistration: boolean;
  /** 经验分享（OCV5-577）：图片上传与带图投稿是否开启。旧后端缺省 false。 */
  featureCommunityBlog?: boolean;
  /** 经验分享投稿是否先走 AI 自动审核（OC_TUTORIAL_AI_MODERATION=on）。 */
  featureCommunityBlogAiReview?: boolean;
  /** 会话级 inflight 委派条。缺省或 false = 不探测（商业 flag 关时不打 404）。 */
  featureDelegateInflight?: boolean;
  /** 开发者 API 是否对全体已登录用户开放（个人版默认 true；商业版默认 false）。 */
  featureDeveloperApiPublic?: boolean;
  /** 极简个人助理模式前台入口开关（个人版默认 true；商业版默认 false，OC_ASSISTANT_MODE_ENABLED 可覆盖）。 */
  featureAssistantMode?: boolean;
  /** Only expose session-goal actions on deployments with a goal service. */
  featureSessionGoals?: boolean;
  featureChatApps?: boolean;
  featureCodexUltraOnce?: boolean;
  featureCodexPersistent?: boolean;
};

/**
 * 公开模型视图（GET /api/public/models）。字段宽松透传：前端只做展示与选择，
 * 模型准入、计费与思考能力权威均在后端/protocol。
 */
export type PublicModel = {
  id: string;
  /** protocol modelReasoningPolicy 的 API 投影；空数组 = 不支持思考深度。 */
  supported_efforts?: Array<"low" | "medium" | "high" | "xhigh" | "max">;
  /** Additional per-turn options from a verified V4 Codex offer, never preference defaults. */
  remote_codex_options?: import("@openclaude/protocol/browser").RemoteCodexOptions;
  /** Catalog execution metadata used to decide whether a populated session needs native compaction before switching. */
  engine?: "ccb" | "codex" | "grok" | "cursor" | "zcode" | "antigravity" | "pi";
  /** Execution placement projected by GET /api/public/models ('local' default or 'remote_pool'). */
  placement?: "local" | "remote_pool";
  context_window?: number | null;
  supports_vision?: boolean;
  /** Blended cost vs DeepSeek V4 Pro (one decimal), from GET /api/public/models. */
  cost_x?: number;
  /**
   * 0108 provider 健康度:后端 /api/models 对归属 provider 生效降级的模型注解 true
   * (只注解不过滤)。ModelSelector 据此标「暂不可用」徽记 + 禁选。
   */
  degraded?: boolean;
  /** Limited-time promo copy from model_pricing.promo_label (e.g. 限时半价). */
  promo_label?: string;
  [k: string]: unknown;
};

/** GET /api/public/models locked_models: visible except for the subscription floor. */
export type LockedPublicModel = {
  id: string;
  display_name?: string;
  engine?: string;
  min_plan_code: string;
  min_plan_name?: string;
  cost_x?: number;
  promo_label?: string;
};

/** 运行中发送策略（与后端 `user_preferences.running_send_behavior` 对齐）。 */
export type RunningSendBehavior = "steer" | "queue" | "interrupt";

/** 结构化用户偏好视图（后端 strict allowlist；字段均为可选）。 */
export type UserPreferences = {
  theme?: "light" | "dark" | "auto";
  default_model?: string;
  default_effort?: "low" | "medium" | "high" | "xhigh" | "max";
  default_swarm_mode?: boolean;
  running_send_behavior?: RunningSendBehavior | null;
  notify_email?: boolean;
  notify_telegram?: boolean;
  qq_proactive_push?: boolean;
  wechat_show_tool_calls?: boolean;
  wechat_proactive_push?: boolean;
  auto_dream_enabled?: boolean;
  auto_optimizer_enabled?: boolean;
  hotkeys?: Record<string, string>;
  intelligent_ui?: boolean;
  input_prediction?: boolean;
  disabled_plugins?: string[];
  enabled_plugins?: string[];
  system_assistant_profile?: { enabled: boolean; nickname: string; sessionId: string };
  system_assistant_recommendations?: boolean;
};

/** PATCH /api/me/preferences 补丁形态（null 表示删除该 key）。 */
export type PreferencesPatch = {
  [K in keyof UserPreferences]?: UserPreferences[K] | null;
};

/** 用户偏好快照（GET/PATCH /api/me/preferences）。strict allowlist 在后端，前端宽松透传。 */
export type Preferences = Record<string, unknown>;
