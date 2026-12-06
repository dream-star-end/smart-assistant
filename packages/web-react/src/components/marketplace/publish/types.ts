import { isMarketplaceCategoryId } from "@openclaude/protocol/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type HumanMetaDraft,
  OUTCOME_MAX_LEN,
  OUTCOMES_MAX,
  USE_CASE_MAX_LEN,
  USE_CASE_MIN_LEN,
  USE_CASES_MAX,
  clearPublishDraft,
  loadPublishDraft,
  marketplaceArtifactKind,
  savePublishDraft,
  validateHumanMeta,
} from "../../../lib/marketplace";
import type { MarketplaceCapabilityRef, MarketplaceMyPublish } from "../../../lib/types";

export type PublishKind = "skill" | "agent" | "connector";
export type PublishStep = 1 | 2 | 3;
export type PublishView = "create" | "mine";
export type MetaScope = "category" | "useCases" | "outcomes" | "humanMd";

export type FormError = {
  field: string | null;
  scope?: MetaScope;
  step?: PublishStep;
  expandAdvanced?: boolean;
  message: string;
};

export type MetaErrors = Partial<Record<MetaScope, string>>;

export type MissingFieldItem = {
  label: string;
  step: PublishStep;
  fieldId: string;
  expandAdvanced?: boolean;
};

export type SkillDraft = {
  slug: string;
  /** 用户手动改过 slug 后停止跟随名称联动。 */
  slugTouched: boolean;
  version: string;
  name: string;
  description: string;
  tags: string;
  body: string;
  meta: HumanMetaDraft;
  files: Array<{ path: string; content: string }>;
  benchmark: { withPassRate: number; withoutPassRate: number; cases: number } | null;
};

export type AgentDraft = {
  name: string;
  slug: string;
  slugTouched: boolean;
  version: string;
  tags: string;
  description: string;
  avatarEmoji: string;
  model: string;
  toolsets: string[];
  capabilityDeps: MarketplaceCapabilityRef[];
  persona: string;
  meta: HumanMetaDraft;
};

export type ConnectorDraft = {
  version: string;
  tags: string;
  specJson: string;
  decisionJson: string;
  meta: HumanMetaDraft;
};

export type SubmittedSnapshot =
  | { kind: "skill"; slug: string; draft: SkillDraft }
  | { kind: "agent"; slug: string; draft: AgentDraft }
  | { kind: "connector"; slug: string; draft: ConnectorDraft };

export type RefillNotice = {
  kind: PublishKind;
  name: string;
  note: string | null;
  /** true = 完整内容已载回；false = 只回填了名称/标识，正文需重写。 */
  restored: boolean;
  mode?: "refill" | "new-version";
};

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
export const SLUG_HINT = "小写字母 / 数字 / 连字符，2–64 位。";
export const VERSION_HINT = "N.N.N，例如 1.0.0。";
export const SUBMIT_HINT = "提交后进入平台审核，通过后立即上架。";

export const TOOLSET_OPTIONS: {
  value: string;
  label: string;
  hint: string;
  locked?: boolean;
}[] = [
  { value: "core", label: "核心", hint: "文件 / 终端 / 基础工具", locked: true },
  { value: "browser", label: "浏览器", hint: "操作真实浏览器" },
  { value: "research", label: "研究检索", hint: "文献检索与引用" },
  { value: "web_context", label: "网页提取", hint: "抓取网页 / 文档" },
];

export const PUBLISH_STEPS: ReadonlyArray<{
  step: PublishStep;
  title: string;
  subtitle: string;
}> = [
  { step: 1, title: "基本信息", subtitle: "名称、简介与分类" },
  { step: 2, title: "能力内容", subtitle: "指令、人设或声明" },
  { step: 3, title: "展示与提交", subtitle: "场景、示例与核对" },
];

export const KIND_CARDS: ReadonlyArray<{
  value: PublishKind;
  title: string;
  en: string;
  blurb: string;
  tabLabel: string;
}> = [
  {
    value: "skill",
    title: "技能",
    en: "Skill",
    blurb: "教 AI 按规范完成某类专业任务，支持附带参考资料与评测。",
    tabLabel: "发布技能",
  },
  {
    value: "agent",
    title: "专家",
    en: "Expert",
    blurb: "组合专属人设、推荐模型、工具权限与技能，开箱即用。",
    tabLabel: "发布专家",
  },
  {
    value: "connector",
    title: "插件",
    en: "Plugin",
    blurb: "声明式接入外部 API 与工作流，经平台安全审核后签名上架。",
    tabLabel: "发布插件",
  },
];

export const SKILL_ID = {
  name: "publish-skill-name",
  slug: "publish-skill-slug",
  version: "publish-skill-version",
  tags: "publish-skill-tags",
  description: "publish-skill-description",
  body: "publish-skill-body",
  content: "publish-skill-content-section",
  files: "publish-skill-files-section",
  meta: "publish-skill-meta",
} as const;

export const AGENT_ID = {
  name: "publish-agent-name",
  slug: "publish-agent-slug",
  version: "publish-agent-version",
  avatar: "publish-agent-avatar",
  model: "publish-agent-model",
  tags: "publish-agent-tags",
  description: "publish-agent-description",
  toolsets: "publish-agent-toolsets",
  persona: "publish-agent-persona",
  capabilities: "publish-agent-capabilities",
  meta: "publish-agent-meta",
} as const;

export const CONNECTOR_ID = {
  version: "publish-connector-version",
  tags: "publish-connector-tags",
  spec: "publish-connector-spec",
  decision: "publish-connector-decision",
  meta: "publish-connector-meta",
} as const;

export function emptyHumanMeta(): HumanMetaDraft {
  return { category: "", useCases: [""], outcomeExamples: [], humanMd: "" };
}

export function emptySkillDraft(): SkillDraft {
  return {
    slug: "",
    slugTouched: false,
    version: "1.0.0",
    name: "",
    description: "",
    tags: "",
    body: "",
    meta: emptyHumanMeta(),
    files: [],
    benchmark: null,
  };
}

export const AGENT_MODEL_AUTO_VALUE = "auto";
export const AGENT_MODEL_AUTO_LABEL = "任意模型（跟随用户当前会话选择）";

export function emptyAgentDraft(): AgentDraft {
  return {
    name: "",
    slug: "",
    slugTouched: false,
    version: "1.0.0",
    tags: "",
    description: "",
    avatarEmoji: "🤖",
    model: AGENT_MODEL_AUTO_VALUE,
    toolsets: ["core"],
    capabilityDeps: [],
    persona: "",
    meta: emptyHumanMeta(),
  };
}

export function emptyConnectorDraft(): ConnectorDraft {
  return {
    version: "1.0.0",
    tags: "插件",
    specJson: "",
    decisionJson: "",
    meta: emptyHumanMeta(),
  };
}

export function scrollIntoViewSafe(
  el: Element | null | undefined,
  block: ScrollLogicalPosition = "center",
) {
  if (!el || typeof el.scrollIntoView !== "function") return;
  el.scrollIntoView({ block, behavior: "smooth" });
}

export function focusField(id: string) {
  if (typeof document === "undefined") return;
  const el = document.getElementById(id);
  if (!el) return;
  scrollIntoViewSafe(el);
  if (typeof el.focus === "function") el.focus({ preventScroll: true });
}

export function bumpPatch(version: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!m) return version;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

export function publishKindOf(r: MarketplaceMyPublish): PublishKind {
  if (r.kind === "agent") return "agent";
  if (r.kind === "connector" || marketplaceArtifactKind(r) === "plugin") return "connector";
  return "skill";
}

export function parseTagList(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function metaFieldError(meta: HumanMetaDraft, idPrefix: string): FormError | null {
  const message = validateHumanMeta(meta);
  if (!message) return null;
  if (!isMarketplaceCategoryId(meta.category)) {
    return { field: `${idPrefix}-category`, scope: "category", step: 1, message };
  }
  const useCases = meta.useCases.map((s) => s.trim()).filter(Boolean);
  const useCasesBad =
    useCases.length < 1 ||
    useCases.length > USE_CASES_MAX ||
    useCases.some((s) => s.length < USE_CASE_MIN_LEN || s.length > USE_CASE_MAX_LEN);
  if (useCasesBad) {
    return { field: `${idPrefix}-usecase-0`, scope: "useCases", step: 3, message };
  }
  const outcomes = meta.outcomeExamples.map((s) => s.trim()).filter(Boolean);
  const outcomesBad =
    outcomes.length > OUTCOMES_MAX || outcomes.some((s) => s.length > OUTCOME_MAX_LEN);
  if (outcomesBad) {
    return { field: `${idPrefix}-outcome-0`, scope: "outcomes", step: 3, message };
  }
  return { field: `${idPrefix}-humanmd`, scope: "humanMd", step: 3, message };
}

export type JsonParse =
  | { state: "empty" }
  | { state: "ok"; value: Record<string, unknown>; actions: number }
  | { state: "error"; message: string };

function jsonErrorHint(message: string, text: string): string {
  const m = /position (\d+)/.exec(message);
  if (!m) return `格式有误：${message}`;
  const line = text.slice(0, Number(m[1])).split("\n").length;
  return `第 ${line} 行附近格式有误：${message}`;
}

export function parseJsonObject(raw: string): JsonParse {
  const text = raw.trim();
  if (!text) return { state: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return {
      state: "error",
      message: jsonErrorHint(e instanceof Error ? e.message : String(e), text),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "error", message: "必须是 JSON 对象（以 { 开头）。" };
  }
  const value = parsed as Record<string, unknown>;
  const actions =
    value.actions && typeof value.actions === "object" ? Object.keys(value.actions).length : 0;
  return { state: "ok", value, actions };
}

// ── 草稿持久化与脏状态句柄 ───────────────────────────────────────────────────

function normalizeContent(v: unknown): unknown {
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" ? undefined : t;
  }
  if (Array.isArray(v)) {
    const items = v.map(normalizeContent).filter((x) => x !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => [k, normalizeContent(val)] as const)
      .filter(([, val]) => val !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  return v === null ? undefined : v;
}

function sameContent(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalizeContent(a) ?? null) === JSON.stringify(normalizeContent(b) ?? null);
}

export const INTERACTION_FLAGS = ["slugTouched"] as const;
export const NO_INTERACTION_FLAGS = [] as const;

export type DraftApi<T extends object> = {
  value: T;
  set: (patch: Partial<T> | ((cur: T) => Partial<T>)) => void;
  seed: (patch: Partial<T> | ((cur: T) => Partial<T>)) => void;
  reset: () => void;
  isDirty: (keys?: readonly (keyof T & string)[]) => boolean;
  restored: boolean;
};

const DRAFT_PERSIST_MS = 300;

export function useDraft<T extends object>(
  create: () => T,
  interactionFlags: readonly (keyof T & string)[] = NO_INTERACTION_FLAGS,
  persistKey?: string,
): DraftApi<T> {
  const [state, setState] = useState<{ value: T; baseline: T; restored: boolean }>(() => {
    const v = create();
    const stored = persistKey ? loadPublishDraft(persistKey, create) : null;
    return stored
      ? { value: stored, baseline: v, restored: true }
      : { value: v, baseline: v, restored: false };
  });
  const createRef = useRef(create);
  createRef.current = create;

  const set = useCallback((patch: Partial<T> | ((cur: T) => Partial<T>)) => {
    setState((s) => ({
      ...s,
      value: { ...s.value, ...(typeof patch === "function" ? patch(s.value) : patch) },
    }));
  }, []);

  const seed = useCallback((patch: Partial<T> | ((cur: T) => Partial<T>)) => {
    setState((s) => {
      const p = typeof patch === "function" ? patch(s.value) : patch;
      return { ...s, value: { ...s.value, ...p }, baseline: { ...s.baseline, ...p } };
    });
  }, []);

  const reset = useCallback(() => {
    setState(() => {
      const v = createRef.current();
      return { value: v, baseline: v, restored: false };
    });
  }, []);

  const changed = useMemo(() => {
    const skip = new Set<string>(interactionFlags);
    const value = state.value as Record<string, unknown>;
    const baseline = state.baseline as Record<string, unknown>;
    const out = new Set<string>();
    for (const k of new Set([...Object.keys(value), ...Object.keys(baseline)])) {
      if (skip.has(k)) continue;
      if (!sameContent(value[k], baseline[k])) out.add(k);
    }
    return out;
  }, [state, interactionFlags]);

  const isDirty = useCallback(
    (keys?: readonly (keyof T & string)[]) =>
      keys ? keys.some((k) => changed.has(k)) : changed.size > 0,
    [changed],
  );

  const dirty = changed.size > 0;
  useEffect(() => {
    if (!persistKey) return;
    const t = window.setTimeout(() => {
      if (dirty) savePublishDraft(persistKey, state.value);
      else clearPublishDraft(persistKey);
    }, DRAFT_PERSIST_MS);
    return () => window.clearTimeout(t);
  }, [persistKey, dirty, state.value]);

  return useMemo(
    () => ({ value: state.value, set, seed, reset, isDirty, restored: state.restored }),
    [state.value, state.restored, set, seed, reset, isDirty],
  );
}
