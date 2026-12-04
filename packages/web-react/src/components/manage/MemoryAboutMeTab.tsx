import {
  Check,
  ChevronRight,
  Code2,
  Plus,
  RotateCcw,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Alert,
  Button,
  Field,
  Input,
  Skeleton,
  StatusDot,
  Textarea,
} from "../ui";
import { Disclosure } from "./MemoryShared";

export interface AboutMeDraft {
  identity: string;
  stack: string;
  style: string;
  notes: string;
}

const SECTION_HEADINGS = {
  identity: "## 称呼与身份",
  stack: "## 常用技术栈与工作领域",
  style: "## 沟通与输出风格",
  notes: "## 其他背景补充",
} as const;

type StructuredFieldKey = keyof typeof SECTION_HEADINGS;

function matchSectionHeading(line: string): StructuredFieldKey | null {
  const trimmed = line.trim();
  if (trimmed === SECTION_HEADINGS.identity || trimmed === "## 称呼与背景") return "identity";
  if (
    trimmed === SECTION_HEADINGS.stack ||
    trimmed === "## 常用技术栈/工作领域" ||
    trimmed === "## 工作领域与技术栈"
  ) {
    return "stack";
  }
  if (trimmed === SECTION_HEADINGS.style || trimmed === "## 沟通与输出偏好") return "style";
  if (trimmed === SECTION_HEADINGS.notes || trimmed === "## 自由补充") return "notes";
  return null;
}

/**
 * 将 `user.md` 无损解析为结构化偏好 + 自由补充区。
 * - 若文档不含任何已知 `## ` 结构化小节，全文原样落入 `notes`，绝不丢失用户已有自由文本。
 * - 若文档包含已知小节之外的自定义段落/小节，一并保留在 `notes` 中。
 */
export function parseAboutMeProfile(raw: string): AboutMeDraft {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return { identity: "", stack: "", style: "", notes: "" };
  }

  const lines = normalized.split("\n");
  const hasKnownHeading = lines.some((l) => matchSectionHeading(l) !== null);
  if (!hasKnownHeading) {
    return { identity: "", stack: "", style: "", notes: normalized };
  }

  const buckets: Record<StructuredFieldKey, string[]> = {
    identity: [],
    stack: [],
    style: [],
    notes: [],
  };
  let current: StructuredFieldKey | "preamble" | "other" = "preamble";
  const leftover: string[] = [];

  for (const line of lines) {
    const matched = matchSectionHeading(line);
    if (matched) {
      current = matched;
      continue;
    }
    if (/^##\s+/.test(line.trim())) {
      current = "other";
      leftover.push(line);
      continue;
    }
    if (current === "preamble" || current === "other") {
      leftover.push(line);
    } else {
      buckets[current].push(line);
    }
  }

  const trimBlock = (arr: string[]) => arr.join("\n").replace(/^\n+|\n+$/g, "");
  const notesParts = [trimBlock(leftover), trimBlock(buckets.notes)].filter(Boolean);

  return {
    identity: trimBlock(buckets.identity),
    stack: trimBlock(buckets.stack),
    style: trimBlock(buckets.style),
    notes: notesParts.join("\n\n"),
  };
}

/**
 * 将结构化表单与自由补充区序列化回 `user.md`。
 * - 当结构化字段全空时直接输出 `notes` 原文（保障旧非结构化 `user.md` 100% 无损往返）。
 * - 仅序列化非空结构化分区，保持 `user.md` 简洁易读。
 */
export function serializeAboutMeProfile(draft: AboutMeDraft): string {
  const identity = draft.identity.trim();
  const stack = draft.stack.trim();
  const style = draft.style.trim();
  const notes = draft.notes.replace(/\r\n/g, "\n").replace(/^\n+|\n+$/g, "");

  if (!identity && !stack && !style) {
    return draft.notes.replace(/\r\n/g, "\n");
  }

  const blocks: string[] = [];
  if (identity) blocks.push(`${SECTION_HEADINGS.identity}\n${identity}`);
  if (stack) blocks.push(`${SECTION_HEADINGS.stack}\n${stack}`);
  if (style) blocks.push(`${SECTION_HEADINGS.style}\n${style}`);
  if (notes) blocks.push(`${SECTION_HEADINGS.notes}\n${notes}`);
  return blocks.join("\n\n");
}

export interface SeparatedAboutMeNotes {
  /** 用户在「补充说明」编辑框看到的干净文本。 */
  userNotes: string;
  /** 从文档中智能隔离出的系统维护注释 / 内部路径收敛说明（按原序）。 */
  systemComments: string[];
  /** 位于用户正文之前的系统注释块。 */
  leadingComments: string[];
  /** 位于用户正文之后的系统注释块。 */
  trailingComments: string[];
  /** 原始 notes 文本：当用户未改动编辑框时直接原样返回，保证 100% 字节级无损。 */
  originalNotes: string;
}

const INTERNAL_CONVERGENCE_LINE_RE =
  /^(?:<!--[\s\S]*-->|.*(?:按单一权威源原则收敛|(?:\/home\/(?:agent|openclaude)|\/root)\/\.openclaude\/).*)$/;

/**
 * 智能隔离 `notes` 中的系统 HTML 注释块（`<!-- ... -->`）或纯内部路径收敛说明：
 * - 前台编辑框只呈现干净的用户内容，不把系统维护注释与容器内部路径糊给用户；
 * - 保存时原样无损保留所有隔离出的注释块。
 */
export function splitSystemCommentsFromNotes(rawNotes: string): SeparatedAboutMeNotes {
  const normalized = rawNotes.replace(/\r\n/g, "\n");
  if (!normalized.trim()) {
    return {
      userNotes: normalized,
      systemComments: [],
      leadingComments: [],
      trailingComments: [],
      originalNotes: normalized,
    };
  }

  // 第一步：提取独立成行的单行/多行 HTML 注释块 <!-- ... -->
  const leadingComments: string[] = [];
  const trailingComments: string[] = [];
  const userLines: string[] = [];
  const lines = normalized.split("\n");
  let seenUserContent = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.startsWith("<!--")) {
      const commentLines = [line];
      let closed = trimmed.includes("-->");
      while (!closed && i + 1 < lines.length) {
        i += 1;
        const nextLine = lines[i]!;
        commentLines.push(nextLine);
        if (nextLine.includes("-->")) closed = true;
      }
      const block = commentLines.join("\n").trim();
      if (closed) {
        if (seenUserContent) trailingComments.push(block);
        else leadingComments.push(block);
        i += 1;
        continue;
      }
      // 未闭合的片段按普通用户文本保留，避免误吞
      seenUserContent = true;
      userLines.push(...commentLines);
      i += 1;
      continue;
    }

    if (trimmed && INTERNAL_CONVERGENCE_LINE_RE.test(trimmed)) {
      if (seenUserContent) trailingComments.push(trimmed);
      else leadingComments.push(trimmed);
      i += 1;
      continue;
    }

    if (trimmed) seenUserContent = true;
    userLines.push(line);
    i += 1;
  }

  const systemComments = [...leadingComments, ...trailingComments];
  if (systemComments.length === 0) {
    return {
      userNotes: normalized,
      systemComments: [],
      leadingComments: [],
      trailingComments: [],
      originalNotes: normalized,
    };
  }

  const userNotes = userLines
    .join("\n")
    .replace(/^\n+|\n+$/g, "")
    .replace(/\n{3,}/g, "\n\n");

  return {
    userNotes,
    systemComments,
    leadingComments,
    trailingComments,
    originalNotes: normalized,
  };
}

/**
 * 将用户编辑后的干净 `userNotes` 与被隔离的系统注释无损合并回 `notes`。
 * 若用户未改动 `userNotes`，直接返回 `originalNotes` 保证字节级无损。
 */
export function reconstructNotesWithSystemComments(
  separated: SeparatedAboutMeNotes,
  nextUserNotes: string,
): string {
  const normNext = nextUserNotes.replace(/\r\n/g, "\n");
  if (normNext === separated.userNotes) {
    return separated.originalNotes;
  }
  const cleanBody = normNext.replace(/^\n+|\n+$/g, "");
  if (separated.systemComments.length === 0) {
    return normNext;
  }
  return [
    ...separated.leadingComments,
    ...(cleanBody ? [cleanBody] : []),
    ...separated.trailingComments,
  ].join("\n\n");
}

const STACK_SUGGESTIONS = [
  "TypeScript",
  "Python",
  "全栈开发",
  "科研写作",
  "产品设计",
  "数据分析",
] as const;

const STYLE_PREFERENCE_GROUPS = [
  {
    id: "structure",
    label: "表达结构",
    options: ["先给结论再展开", "结构化分点"],
  },
  {
    id: "tone",
    label: "回复语气",
    options: ["简洁直接", "避免客套寒暄"],
  },
  {
    id: "domain",
    label: "专业偏好",
    options: ["代码示例优先", "中文回答", "附来源依据"],
  },
] as const;

const ALL_STYLE_OPTIONS: readonly string[] = STYLE_PREFERENCE_GROUPS.flatMap((g) => g.options);
const STYLE_OPTION_SET = new Set<string>(ALL_STYLE_OPTIONS);

function parseStackTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、;；\n]+|\s+\/\s+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function mergeStackWithPending(stack: string, pending: string): string {
  const pendingTags = parseStackTags(pending);
  if (pendingTags.length === 0) return stack;
  const existing = parseStackTags(stack);
  const seen = new Set(existing.map((t) => t.toLowerCase()));
  const merged = [...existing];
  for (const tag of pendingTags) {
    if (!seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      merged.push(tag);
    }
  }
  return merged.join("、");
}

function parseStyleTokens(raw: string): string[] {
  return raw
    .split(/[;；\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function splitStyleIntoPresetsAndCustom(rawStyle: string): {
  selectedPresets: Set<string>;
  customText: string;
} {
  const tokens = parseStyleTokens(rawStyle);
  const selectedPresets = new Set<string>();
  const customTokens: string[] = [];
  for (const tok of tokens) {
    if (STYLE_OPTION_SET.has(tok)) {
      selectedPresets.add(tok);
    } else if (tok === "回复简洁直接") {
      selectedPresets.add("简洁直接");
    } else {
      customTokens.push(tok);
    }
  }
  return {
    selectedPresets,
    customText: customTokens.join("；"),
  };
}

function composeStyleString(selectedPresets: ReadonlySet<string>, customText: string): string {
  const orderedPresets = ALL_STYLE_OPTIONS.filter((opt) => selectedPresets.has(opt));
  const customTokens = parseStyleTokens(customText).filter((tok) => !selectedPresets.has(tok));
  return [...orderedPresets, ...customTokens].join("；");
}

function extractAvatarInitial(identity: string): string | null {
  const trimmed = identity.trim();
  if (!trimmed) return null;
  const cleaned = trimmed
    .replace(/^(?:叫我|我是|称呼[:：]?|请叫我)\s*/, "")
    .trim();
  const first = Array.from(cleaned || trimmed)[0];
  return first ? first.toUpperCase() : null;
}

function saveShortcutLabel(): string {
  if (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)) {
    return "⌘S";
  }
  return "Ctrl+S";
}

/**
 * 「关于我」个人名片与偏好工坊（OCV5-1025 Clarvy Atelier 重构）：
 * - 顶部实时「AI 眼中的你」个人名片预览条；
 * - 身份与交互式技术栈/领域标签输入；
 * - 分组式可点选切换的沟通与输出偏好矩阵 + 自定义偏好联动；
 * - 补充说明与系统维护注释智能隔离（默认隐藏 `<!-- ... -->` 脏文本，保存时 100% 无损保留）；
 * - 克制的底部操作栏（仅改动时亮起保存与还原，支持 ⌘S/Ctrl+S，接近上限时才强调字符预算）。
 */
export function MemoryAboutMeTab({
  auth,
  agentId,
  className,
}: {
  auth: AuthSession;
  agentId: string;
  className?: string;
}) {
  const [draft, setDraft] = useState<AboutMeDraft>({
    identity: "",
    stack: "",
    style: "",
    notes: "",
  });
  const [separatedNotes, setSeparatedNotes] = useState<SeparatedAboutMeNotes>(() =>
    splitSystemCommentsFromNotes(""),
  );
  const [userNotesInput, setUserNotesInput] = useState("");
  const [stackInput, setStackInput] = useState("");
  const [baseline, setBaseline] = useState<{ text: string; version: string }>({
    text: "",
    version: "",
  });
  const [limit, setLimit] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serverLatest, setServerLatest] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const stackInputId = useId();
  const customStyleInputId = useId();
  const savedTimerRef = useRef<number | null>(null);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  const hydrateFromRaw = useCallback((raw: string) => {
    const parsed = parseAboutMeProfile(raw);
    const sep = splitSystemCommentsFromNotes(parsed.notes);
    setDraft(parsed);
    setSeparatedNotes(sep);
    setUserNotesInput(sep.userNotes);
    setStackInput("");
  }, []);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    void reloadKey;
    let alive = true;
    setLoading(true);
    setLoaded(false);
    setLoadErr(null);
    setErr(null);
    setNotice(null);
    setServerLatest(null);
    api
      .getMemory(auth, agentId, "user")
      .then((d) => {
        if (!alive) return;
        const t = d.text || "";
        hydrateFromRaw(t);
        setBaseline({ text: t, version: d.version ?? "" });
        setLimit(typeof d.limit === "number" ? d.limit : 0);
        setLoaded(true);
      })
      .catch((e) => {
        if (alive) setLoadErr(apiErrorMessage(e, "加载个人背景失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, agentId, reloadKey, hydrateFromRaw]);

  const effectiveDraft = useMemo<AboutMeDraft>(
    () => ({
      ...draft,
      stack: mergeStackWithPending(draft.stack, stackInput),
      notes: reconstructNotesWithSystemComments(separatedNotes, userNotesInput),
    }),
    [draft, stackInput, separatedNotes, userNotesInput],
  );

  const serialized = useMemo(() => serializeAboutMeProfile(effectiveDraft), [effectiveDraft]);
  const norm = (s: string) => s.replace(/\r\n/g, "\n");
  const dirty = norm(serialized) !== norm(baseline.text);
  const chars = norm(serialized).length;
  const overLimit = limit > 0 && chars > limit;
  const nearLimit = limit > 0 && !overLimit && chars / limit >= 0.8;
  const limitPct = limit > 0 ? Math.min(100, Math.round((chars / limit) * 100)) : 0;

  const stackTags = useMemo(() => parseStackTags(draft.stack), [draft.stack]);
  const previewStackTags = useMemo(
    () => parseStackTags(effectiveDraft.stack),
    [effectiveDraft.stack],
  );
  const { selectedPresets, customText: customStyleText } = useMemo(
    () => splitStyleIntoPresetsAndCustom(draft.style),
    [draft.style],
  );
  const previewStyles = useMemo(
    () => parseStyleTokens(effectiveDraft.style),
    [effectiveDraft.style],
  );
  const remainingSuggestions = useMemo(() => {
    const existing = new Set(previewStackTags.map((t) => t.toLowerCase()));
    return STACK_SUGGESTIONS.filter((s) => !existing.has(s.toLowerCase()));
  }, [previewStackTags]);

  const updateField = useCallback((key: keyof AboutMeDraft, value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  }, []);

  const addStackTags = useCallback((raw: string) => {
    const incoming = parseStackTags(raw);
    if (incoming.length === 0) return;
    setDraft((prev) => ({
      ...prev,
      stack: mergeStackWithPending(prev.stack, incoming.join("、")),
    }));
  }, []);

  const removeStackTag = useCallback((tagToRemove: string) => {
    const key = tagToRemove.toLowerCase();
    setDraft((prev) => ({
      ...prev,
      stack: parseStackTags(prev.stack)
        .filter((t) => t.toLowerCase() !== key)
        .join("、"),
    }));
  }, []);

  const commitStackInput = useCallback(() => {
    if (!stackInput.trim()) {
      setStackInput("");
      return;
    }
    addStackTags(stackInput);
    setStackInput("");
  }, [stackInput, addStackTags]);

  const handleStackKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" || e.key === "," || e.key === "，" || e.key === "、") {
        if (stackInput.trim()) {
          e.preventDefault();
          commitStackInput();
        }
        return;
      }
      if (e.key === "Backspace" && !stackInput && stackTags.length > 0) {
        e.preventDefault();
        removeStackTag(stackTags[stackTags.length - 1]!);
      }
    },
    [stackInput, stackTags, commitStackInput, removeStackTag],
  );

  const toggleStylePreset = useCallback((preset: string) => {
    setDraft((prev) => {
      const { selectedPresets: curPresets, customText } = splitStyleIntoPresetsAndCustom(
        prev.style,
      );
      const next = new Set(curPresets);
      if (next.has(preset)) next.delete(preset);
      else next.add(preset);
      return { ...prev, style: composeStyleString(next, customText) };
    });
  }, []);

  const handleCustomStyleChange = useCallback((nextCustom: string) => {
    setDraft((prev) => {
      const { selectedPresets: curPresets } = splitStyleIntoPresetsAndCustom(prev.style);
      return { ...prev, style: composeStyleString(curPresets, nextCustom) };
    });
  }, []);

  const revertChanges = useCallback(() => {
    hydrateFromRaw(baseline.text);
    setErr(null);
  }, [baseline.text, hydrateFromRaw]);

  const save = useCallback(async () => {
    if (!loaded) {
      setErr("个人背景尚未加载完成，请先重新加载再保存。");
      return;
    }
    if (overLimit) return;
    setSaving(true);
    setErr(null);
    setNotice(null);
    const payload = serialized;
    try {
      const res = await api.putMemory(
        auth,
        agentId,
        "user",
        payload,
        baseline.version || undefined,
      );
      if (res.ok) {
        hydrateFromRaw(payload);
        setBaseline({ text: payload, version: res.version });
        setServerLatest(null);
        setSaved(true);
        if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = window.setTimeout(() => setSaved(false), 1800);
        return;
      }
      setBaseline({ text: res.conflict.text, version: res.conflict.version });
      setServerLatest(res.conflict.text);
      setNotice(
        "智能体在你编辑期间更新了这份背景信息。再次保存将以你的版本为准；也可以放弃当前修改、载入最新内容。",
      );
    } catch (e) {
      setErr(apiErrorMessage(e, "保存失败"));
    } finally {
      setSaving(false);
    }
  }, [auth, agentId, serialized, baseline.version, loaded, overLimit, hydrateFromRaw]);

  const loadLatest = useCallback(() => {
    if (serverLatest === null) return;
    hydrateFromRaw(serverLatest);
    setNotice(null);
    setServerLatest(null);
  }, [serverLatest, hydrateFromRaw]);

  // ⌘S / Ctrl+S 快捷保存
  useEffect(() => {
    if (!loaded || !dirty || saving || overLimit) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [loaded, dirty, saving, overLimit, save]);

  const avatarInitial = extractAvatarInitial(effectiveDraft.identity);
  const hasPreviewContent =
    Boolean(effectiveDraft.identity.trim()) ||
    previewStackTags.length > 0 ||
    previewStyles.length > 0;

  return (
    <div
      data-testid="memory-about-me-tab"
      className={cn("flex flex-col gap-4 pt-4 pb-6", className)}
    >
      {notice && (
        <Alert
          tone="info"
          density="compact"
          className="oc-callout oc-callout-info rounded-xl"
          onDismiss={() => setNotice(null)}
        >
          <p>{notice}</p>
          {serverLatest !== null && (
            <>
              <Disclosure
                label="查看智能体写入的最新内容"
                srLabel="服务端最新背景信息"
                text={serverLatest || "（空）"}
              />
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  size="sm"
                  className="oc-btn-tactile oc-btn-primary-craft"
                  onClick={() => void save()}
                  loading={saving}
                >
                  用我的版本覆盖
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  className="oc-btn-tactile oc-btn-secondary-craft"
                  onClick={loadLatest}
                >
                  放弃我的修改，载入最新
                </Button>
              </div>
            </>
          )}
        </Alert>
      )}

      {loading ? (
        <output aria-busy="true" className="block space-y-3">
          <span className="sr-only">加载中…</span>
          <Skeleton className="h-24 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
          <Skeleton className="h-32 w-full rounded-xl" />
        </output>
      ) : !loaded ? (
        <Alert
          tone="danger"
          className="oc-callout oc-callout-danger rounded-xl"
          title="没能读到你的背景信息"
          action={
            <Button
              size="sm"
              variant="secondary"
              className="oc-btn-tactile oc-btn-secondary-craft"
              onClick={reload}
            >
              重试
            </Button>
          }
        >
          {loadErr ?? "加载失败"}（可能是智能体正在启动）。为避免覆盖你已有的内容，加载成功前不能编辑。
        </Alert>
      ) : (
        <div className="flex flex-col gap-4">
          {err && (
            <Alert
              tone="danger"
              density="compact"
              className="oc-callout oc-callout-danger rounded-xl"
              onDismiss={() => setErr(null)}
            >
              {err}
            </Alert>
          )}

          {/* 顶部实时名片预览条 · AI 眼中的你 */}
          <section
            aria-label="AI 眼中的你"
            data-testid="about-me-preview-card"
            className="oc-surface-card rounded-xl border border-border/80 bg-bg/65 p-4"
          >
            <div className="flex flex-wrap items-start gap-3.5">
              <span
                aria-hidden="true"
                className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-accent/20 bg-accent-soft text-title font-semibold text-accent"
              >
                {avatarInitial ?? <User size={18} strokeWidth={1.75} />}
              </span>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-caption font-medium tracking-wide text-faint">
                    AI 眼中的你
                  </span>
                  <span
                    data-testid="about-me-sync-status"
                    className={cn(
                      "inline-flex items-center gap-1.5 text-caption font-medium",
                      saved
                        ? "text-success"
                        : dirty
                          ? "text-warning"
                          : "text-muted",
                    )}
                  >
                    {saved ? (
                      <>
                        <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                        <span>已保存并同步</span>
                      </>
                    ) : dirty ? (
                      <>
                        <StatusDot tone="warning" className="shrink-0" />
                        <span>有未保存更改</span>
                      </>
                    ) : (
                      <>
                        <StatusDot tone="success" className="shrink-0" />
                        <span>所有智能体共享 · 已同步</span>
                      </>
                    )}
                  </span>
                </div>

                {hasPreviewContent ? (
                  <>
                    <p className="mt-1 truncate text-section font-semibold text-fg">
                      {effectiveDraft.identity.trim() || "未填写称呼与角色"}
                    </p>
                    {(previewStackTags.length > 0 || previewStyles.length > 0) && (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        {previewStackTags.slice(0, 6).map((tag) => (
                          <span
                            key={`pv-stack-${tag}`}
                            className="rounded-md border border-border/80 bg-surface px-2 py-0.5 text-caption text-muted"
                          >
                            {tag}
                          </span>
                        ))}
                        {previewStackTags.length > 6 && (
                          <span className="text-caption text-faint">
                            +{previewStackTags.length - 6}
                          </span>
                        )}
                        {previewStyles.slice(0, 4).map((style) => (
                          <span
                            key={`pv-style-${style}`}
                            className="rounded-full bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent"
                          >
                            {style}
                          </span>
                        ))}
                        {previewStyles.length > 4 && (
                          <span className="text-caption text-faint">
                            +{previewStyles.length - 4}
                          </span>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="mt-1">
                    <p className="text-body font-medium text-fg">
                      还没有告诉 AI 如何称呼你
                    </p>
                    <p className="mt-0.5 text-meta text-muted">
                      填写下方名片与沟通偏好，所有智能体都会按你的背景与习惯来配合你。
                    </p>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 分区一 · 身份与专业背景 */}
          <section className="oc-surface-card flex flex-col gap-4 rounded-xl p-4 sm:p-5">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <h3 className="text-section font-semibold tracking-tight text-fg">
                  身份与专业背景
                </h3>
                <p className="mt-0.5 text-meta text-muted">
                  帮助智能体准确称呼你，并按你的专业语境与技术栈展开回答。
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field label="称呼与角色" hint="希望 AI 怎么称呼你，以及你的职业或角色。">
                <Input
                  value={draft.identity}
                  onChange={(e) => updateField("identity", e.target.value)}
                  disabled={saving}
                  placeholder="例如：叫我 Alice，全栈工程师"
                  className="oc-field-control"
                  autoComplete="off"
                />
              </Field>

              <div className="flex min-w-0 flex-col gap-1.5">
                <label
                  htmlFor={stackInputId}
                  className="text-meta font-medium text-fg"
                >
                  常用领域与技术栈
                </label>
                <div
                  className={cn(
                    "oc-field-control flex min-h-9 flex-wrap items-center gap-1.5 rounded-lg border border-border-control bg-surface px-2.5 py-1.5 transition-colors focus-within:border-border-strong focus-within:ring-2 focus-within:ring-ring/25",
                    saving && "opacity-60",
                  )}
                >
                  {stackTags.map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-bg px-2 py-0.5 text-caption font-medium text-fg"
                    >
                      <span className="truncate">{tag}</span>
                      <button
                        type="button"
                        disabled={saving}
                        aria-label={`移除 ${tag}`}
                        onClick={() => removeStackTag(tag)}
                        className="inline-flex size-4 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X size={11} strokeWidth={2} aria-hidden="true" />
                      </button>
                    </span>
                  ))}
                  <input
                    id={stackInputId}
                    type="text"
                    value={stackInput}
                    disabled={saving}
                    onChange={(e) => setStackInput(e.target.value)}
                    onKeyDown={handleStackKeyDown}
                    onBlur={commitStackInput}
                    placeholder={
                      stackTags.length === 0
                        ? "输入后按回车或逗号添加，如 TypeScript"
                        : "继续添加…"
                    }
                    autoComplete="off"
                    className="min-w-28 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-body placeholder:text-faint md:text-body"
                  />
                </div>
                {remainingSuggestions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {remainingSuggestions.map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        disabled={saving}
                        onClick={() => addStackTags(tag)}
                        className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-bg/60 px-2 py-0.5 text-caption text-muted transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3"
                      >
                        <Plus size={11} strokeWidth={2} aria-hidden="true" />
                        <span>{tag}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 分区二 · 沟通与输出偏好 */}
          <section className="oc-surface-card flex flex-col gap-3.5 rounded-xl p-4 sm:p-5">
            <div>
              <h3 className="text-section font-semibold tracking-tight text-fg">
                沟通与输出偏好
              </h3>
              <p className="mt-0.5 text-meta text-muted">
                点选即可切换常用偏好，下方可补充个性化表达要求。
              </p>
            </div>

            <div className="flex flex-col gap-3" data-testid="about-me-style-matrix">
              {STYLE_PREFERENCE_GROUPS.map((group) => (
                <div
                  key={group.id}
                  className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3"
                >
                  <span className="w-16 shrink-0 text-caption font-medium text-faint">
                    {group.label}
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {group.options.map((opt) => {
                      const active = selectedPresets.has(opt);
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={saving}
                          aria-pressed={active}
                          onClick={() => toggleStylePreset(opt)}
                          className={cn(
                            "oc-spring-press inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-meta transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11 [@media(hover:none)]:px-3.5",
                            active
                              ? "border-accent/40 bg-accent-soft font-medium text-accent"
                              : "border-border bg-bg/60 text-muted hover:border-border-strong hover:bg-hover hover:text-fg",
                          )}
                        >
                          {active && <Check size={12} strokeWidth={2.2} aria-hidden="true" />}
                          <span>{opt}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>

            <div className="border-t border-border/60 pt-3">
              <label
                htmlFor={customStyleInputId}
                className="mb-1.5 block text-caption font-medium text-muted"
              >
                自定义偏好（可选）
              </label>
              <Input
                id={customStyleInputId}
                value={customStyleText}
                onChange={(e) => handleCustomStyleChange(e.target.value)}
                disabled={saving}
                placeholder="例如：默认使用 pnpm、对比方案时给出推荐项"
                className="oc-field-control"
                autoComplete="off"
              />
            </div>
          </section>

          {/* 分区三 · 补充说明（与系统注释智能隔离） */}
          <section className="oc-surface-card flex flex-col gap-3 rounded-xl p-4 sm:p-5">
            <div>
              <h3 className="text-section font-semibold tracking-tight text-fg">
                补充说明
              </h3>
              <p className="mt-0.5 text-meta text-muted">
                记录长期协作背景、忌讳的写法或常用时区；已有自由文本会完整保留。
              </p>
            </div>

            <Textarea
              value={userNotesInput}
              onChange={(e) => setUserNotesInput(e.target.value)}
              disabled={saving}
              rows={5}
              aria-label="关于我自由补充"
              placeholder="例如：长期推进的研究方向、代码评审偏好、常用时区与工作节奏…"
              className="oc-field-control min-h-28 resize-y rounded-lg"
            />

            {(separatedNotes.systemComments.length > 0 || serialized.trim().length > 0) && (
              <div className="flex flex-col gap-2 pt-0.5">
                {separatedNotes.systemComments.length > 0 && (
                  <details
                    data-testid="about-me-system-comments"
                    className="group rounded-lg border border-border/60 bg-bg/50 px-3 py-2"
                  >
                    <summary className="flex cursor-pointer list-none items-center gap-1.5 text-caption text-faint select-none hover:text-muted [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        size={12}
                        strokeWidth={2}
                        aria-hidden="true"
                        className="shrink-0 transition-transform duration-150 group-open:rotate-90"
                      />
                      <ShieldCheck size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                      <span>
                        系统自动维护备注（{separatedNotes.systemComments.length} 条 · 保存时原样保留）
                      </span>
                    </summary>
                    <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-surface p-2.5 font-mono text-caption text-faint">
                      {separatedNotes.systemComments.join("\n\n")}
                    </pre>
                  </details>
                )}

                {serialized.trim().length > 0 && (
                  <details
                    data-testid="about-me-raw-preview"
                    className="group rounded-lg px-1 py-0.5"
                  >
                    <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-caption text-faint select-none hover:text-muted [&::-webkit-details-marker]:hidden">
                      <ChevronRight
                        size={12}
                        strokeWidth={2}
                        aria-hidden="true"
                        className="shrink-0 transition-transform duration-150 group-open:rotate-90"
                      />
                      <Code2 size={12} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
                      <span>查看原始文档</span>
                    </summary>
                    <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-bg/70 p-3 font-mono text-caption text-muted">
                      {serialized}
                    </pre>
                  </details>
                )}
              </div>
            )}
          </section>

          {/* 底部操作栏：克制安静，仅改动时亮起主操作与还原 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3.5">
            <div className="flex min-w-0 items-center gap-3">
              {overLimit || nearLimit ? (
                <div className="flex items-center gap-2">
                  <div
                    aria-hidden="true"
                    className="h-1.5 w-20 overflow-hidden rounded-full bg-border/70"
                  >
                    <div
                      className={cn(
                        "h-full rounded-full transition-all",
                        overLimit ? "bg-danger" : "bg-warning",
                      )}
                      style={{ width: `${limitPct}%` }}
                    />
                  </div>
                  <span
                    className={cn(
                      "text-caption tabular-nums",
                      overLimit ? "font-medium text-danger" : "text-warning",
                    )}
                  >
                    {overLimit
                      ? `超出字符上限（${chars}/${limit}）`
                      : `已用 ${chars}/${limit} 字符`}
                  </span>
                </div>
              ) : (
                <span className="text-caption text-faint">
                  {dirty ? `按 ${saveShortcutLabel()} 快速保存` : "修改后自动提示保存"}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {dirty || saving ? (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={revertChanges}
                    className="[@media(hover:none)]:min-h-11"
                  >
                    <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
                    <span>还原</span>
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    className="oc-btn-tactile oc-btn-primary-craft [@media(hover:none)]:min-h-11"
                    onClick={() => void save()}
                    loading={saving}
                    disabled={overLimit}
                    title={
                      overLimit ? `已超出字符预算（${chars}/${limit}），请精简后再保存` : undefined
                    }
                  >
                    保存更改
                  </Button>
                </>
              ) : saved ? (
                <span className="inline-flex items-center gap-1 text-caption font-medium text-success">
                  <Check size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>已保存</span>
                </span>
              ) : (
                <span className="text-caption text-faint">已同步</span>
              )}
              <span className="sr-only" aria-live="polite">
                {saved ? "已保存" : ""}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
