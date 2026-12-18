import {
  type CollabFixtureState,
  FIXED_NOW,
} from "./types.ts";

export const AGENTS = [
  {
    id: "main",
    slug: "main",
    name: "全能助手",
    description: "统筹复杂工作并交付完整结果",
    installed: true,
    isDefault: true,
  },
  {
    id: "research-assistant",
    slug: "research-assistant",
    name: "科研助手",
    description: "检索文献、核对证据并撰写研究报告",
    avatarEmoji: "🔬",
    model: "deepseek",
    version: "2.1.0",
    installed: true,
    preset: true,
  },
  {
    id: "coding-assistant",
    slug: "coding-assistant",
    name: "编程助手",
    description: "阅读仓库、实现功能并运行测试",
    avatarEmoji: "💻",
    model: "gpt-5.6-sol",
    version: "3.0.0",
    installed: true,
    preset: true,
  },
];

export const MODELS = {
  models: [
    {
      id: "deepseek",
      display_name: "DeepSeek V4 Flash",
      supported_efforts: ["low", "medium", "high"],
    },
    {
      id: "gpt-5.6-sol",
      display_name: "GPT-5.6-Sol",
      supported_efforts: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "gpt-5.6-terra",
      display_name: "GPT-5.6-Terra",
      supported_efforts: ["low", "medium", "high", "xhigh", "max"],
    },
  ],
};

export const USER = {
  id: "tutorial-user",
  email: "learner@example.invalid",
  email_verified: true,
  role: "user",
  display_name: "教程用户",
  avatar_url: null,
  credits: "2680",
  created_at: "2026-01-01T00:00:00.000Z",
  org: {
    id: "tutorial-org",
    name: "示例研发组",
    role: "owner",
    status: "active",
    billing_enabled: true,
    billing_delegate: false,
  },
};

export const SESSION_ROWS = [
  {
    id: "session-client-research",
    agentId: "research-assistant",
    title: "客户研究与竞品分析",
    pinned: true,
    createdAt: 1784059200000,
    lastAt: 1784100600000,
    messageCount: 4,
    updatedAt: 1784100600000,
  },
  {
    id: "session-quarterly-report",
    agentId: "main",
    title: "季度经营复盘",
    pinned: false,
    createdAt: 1783972800000,
    lastAt: 1784097000000,
    messageCount: 5,
    updatedAt: 1784097000000,
  },
  {
    id: "session-preview-review",
    agentId: "coding-assistant",
    title: "容器网页验收",
    pinned: false,
    createdAt: 1783936800000,
    lastAt: 1784066400000,
    messageCount: 2,
    updatedAt: 1784066400000,
  },
  {
    id: "session-mobile-release",
    agentId: "coding-assistant",
    title: "移动端发布检查",
    pinned: false,
    createdAt: 1783886400000,
    lastAt: 1784010600000,
    messageCount: 3,
    updatedAt: 1784010600000,
  },
];

export const RICH_MESSAGES = [
  {
    id: "srv-user-1",
    role: "user",
    text: "整理本季度经营数据，并交付一份可下载的复盘报告和发布会主视觉。",
    ts: 1784096400000,
    _seq: 1,
    _source: "server",
    status: "sent",
  },
  {
    id: "srv-assistant-1",
    role: "assistant",
    text: "已完成复盘。核心结论：收入保持增长，续费率改善，下一步优先处理试用转化。\n\n成果文件：`/root/.openclaude/tutorial-quarterly-report.docx`\n\n发布会主视觉：`/root/.openclaude/tutorial-launch-visual.png`",
    ts: 1784096460000,
    completedAt: 1784096465000,
    _seq: 2,
    _source: "server",
    usage: {
      inputTokens: 1240,
      outputTokens: 680,
      costCredits: "18",
      traceId: "tutorial-trace-001",
    },
  },
];

export const MARKET_CARD = {
  slug: "evidence-research",
  kind: "skill",
  name: "证据研究助手",
  description: "检索一手资料、交叉核对并生成带引用的研究结论。",
  tags: ["研究", "引用"],
  installCount: 128,
  category: "research-knowledge",
  useCases: ["行业研究与竞品对比", "论文证据梳理"],
  featuredRank: 1,
  usage30d: 486,
  users30d: 96,
  rating: { up: 42, down: 2 },
  benchmark: { withPassRate: 0.92, withoutPassRate: 0.61, cases: 24 },
};

export const USAGE = {
  summary: {
    input_tokens: "86520",
    output_tokens: "24360",
    cache_read_tokens: "41200",
    cache_write_tokens: "6300",
    requests_total: "126",
    billed_credits: "780",
    debited_credits: "742",
  },
  legacy_unattributed: {
    requests: "0",
    input_tokens: "0",
    output_tokens: "0",
    cache_read_tokens: "0",
    cache_write_tokens: "0",
    billed_credits: "0",
  },
  savings: {
    savings_credits: "96",
    savings_is_estimate: false,
    savings_unavailable: false,
    savings_rows_skipped: 0,
  },
  cache: { hit_rate: 0.476 },
  sessions: {
    rows: [
      {
        session_id: "session-quarterly-report",
        requests: "18",
        input_tokens: "24500",
        output_tokens: "7200",
        cache_read_tokens: "13400",
        cache_write_tokens: "1800",
        billed_credits: "168",
        last_used_at: FIXED_NOW,
        delegate_credits: "0",
        delegate_requests: "0",
        delegates: [],
      },
    ],
    limit: 20,
    offset: 0,
    has_more: false,
  },
  ledger: {
    rows: [
      {
        id: "ledger-tutorial-1",
        delta: "-18",
        balance_after: "2680",
        reason: "chat",
        ref_type: "session",
        ref_id: "session-quarterly-report",
        memo: "季度经营复盘",
        created_at: FIXED_NOW,
      },
    ],
    next_before: null,
  },
  cutoff_started_at: null,
};

export function usageReport(window: string) {
  return {
    window,
    summary: {
      requests: "42",
      input_tokens: "42500",
      output_tokens: "11800",
      cache_read_tokens: "21800",
      cache_write_tokens: "3200",
      credits: "286",
    },
    trend: [
      { bucket: "2026-07-13", requests: "9", credits: "58" },
      { bucket: "2026-07-14", requests: "14", credits: "94" },
      { bucket: "2026-07-15", requests: "19", credits: "134" },
    ],
    models: [
      { model: "DeepSeek V4 Flash", requests: "26", credits: "128" },
      { model: "GPT-5.6-Sol", requests: "16", credits: "158" },
    ],
    ledger: {
      trend: [
        { bucket: "2026-07-13", credited: "0", debited: "58" },
        { bucket: "2026-07-14", credited: "300", debited: "94" },
        { bucket: "2026-07-15", credited: "0", debited: "134" },
      ],
      by_reason: [
        { reason: "chat", debited: "242" },
        { reason: "skill_eval", debited: "44" },
      ],
    },
  };
}

export const ORG_TOTALS = {
  requests: "86",
  input_tokens: "125000",
  output_tokens: "34600",
  cache_read_tokens: "68200",
  cache_write_tokens: "8400",
  credits: "980",
};

export function orgUsage(window: string) {
  return {
    window,
    summary: ORG_TOTALS,
    members: [
      {
        user_id: "tutorial-user",
        email: "learner@example.invalid",
        display_name: "教程用户",
        ...ORG_TOTALS,
      },
      {
        user_id: "tutorial-colleague",
        email: "colleague@example.invalid",
        display_name: "协作成员",
        requests: "28",
        input_tokens: "42000",
        output_tokens: "9800",
        cache_read_tokens: "19000",
        cache_write_tokens: "2400",
        credits: "310",
      },
    ],
    models: [
      { model: "DeepSeek V4 Flash", ...ORG_TOTALS },
      {
        model: "GPT-5.6-Sol",
        requests: "31",
        input_tokens: "52000",
        output_tokens: "14800",
        cache_read_tokens: "22400",
        cache_write_tokens: "3200",
        credits: "420",
      },
    ],
    trend: [
      { bucket: "2026-07-13T00:00:00.000Z", requests: "22", credits: "220" },
      { bucket: "2026-07-14T00:00:00.000Z", requests: "29", credits: "330" },
      { bucket: "2026-07-15T00:00:00.000Z", requests: "35", credits: "430" },
    ],
  };
}

export const COLLAB_ADVISOR_MODELS = [
  { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", engine: "codex" },
];

export function collabFixtureDoc(
  state: CollabFixtureState,
  sessionId: string | undefined,
) {
  const row = sessionId ? state.sessions.get(sessionId) : undefined;
  const mode = row?.mode ?? "solo";
  const advisorModel = row?.advisorModel ?? null;
  return {
    rev: state.rev,
    defaultMode: "solo",
    defaultAdvisorModel: null,
    session: {
      mode,
      advisorModel,
      configVersion: `tutorial-${mode}-${advisorModel ?? "none"}`,
      source: row ? "session" : "default",
    },
    advisorModels: COLLAB_ADVISOR_MODELS,
    advisorConsultAllowed: true,
  };
}

export function chatReply(
  peer: { id?: string; kind?: string },
  agentId: string | undefined,
) {
  const peerId = String(peer?.id ?? "tutorial-peer");
  const safePeer = peerId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    type: "outbound.message",
    sessionKey: `agent:${agentId || "main"}:webchat:dm:${safePeer}`,
    channel: "webchat",
    peer: { id: peerId, kind: "dm" },
    blocks: [
      {
        kind: "text",
        text: "已根据要求整理：\n\n| 结论 | 负责人 | 截止时间 |\n|---|---|---|\n| 完成需求确认 | 产品负责人 | 7 月 18 日 |\n| 交付验收版本 | 研发负责人 | 7 月 22 日 |",
        messageId: "tutorial-reply-1",
      },
    ],
    isFinal: true,
    frameSeq: 1,
    ts: Date.parse(FIXED_NOW),
    meta: { stopReason: "end_turn" },
  };
}
