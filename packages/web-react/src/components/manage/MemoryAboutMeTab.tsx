import { Check, Sparkles, User } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import type { AuthSession } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Alert, Button, Field, Input, Skeleton, Textarea } from "../ui";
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

const STYLE_PRESETS = ["先给结论再展开", "回复简洁直接", "代码示例优先", "中文回答"];

/**
 * 「关于我」标签页（升级原 `user.md` 空白文本框）：
 * - 结构化偏好区（称呼与身份 / 常用技术栈与工作领域 / 沟通与输出风格）+ 自由补充区；
 * - 双向无损读写 `user.md`，绝不丢弃旧非结构化内容；
 * - 保留加载失败禁写守卫与 409 乐观锁冲突处理。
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
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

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
        setDraft(parseAboutMeProfile(t));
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
  }, [auth, agentId, reloadKey]);

  const serialized = useMemo(() => serializeAboutMeProfile(draft), [draft]);
  const norm = (s: string) => s.replace(/\r\n/g, "\n");
  const dirty = norm(serialized) !== norm(baseline.text);
  const chars = norm(serialized).length;
  const overLimit = limit > 0 && chars > limit;

  const updateField = useCallback((key: keyof AboutMeDraft, value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
  }, []);

  const appendStylePreset = useCallback((preset: string) => {
    setDraft((prev) => {
      const cur = prev.style.trim();
      if (cur.includes(preset)) return prev;
      return { ...prev, style: cur ? `${cur}；${preset}` : preset };
    });
  }, []);

  const save = useCallback(async () => {
    if (!loaded) {
      setErr("个人背景尚未加载完成，请先重新加载再保存。");
      return;
    }
    setSaving(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await api.putMemory(
        auth,
        agentId,
        "user",
        serialized,
        baseline.version || undefined,
      );
      if (res.ok) {
        setBaseline({ text: serialized, version: res.version });
        setServerLatest(null);
        setSaved(true);
        setTimeout(() => setSaved(false), 1500);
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
  }, [auth, agentId, serialized, baseline.version, loaded]);

  const loadLatest = useCallback(() => {
    if (serverLatest === null) return;
    setDraft(parseAboutMeProfile(serverLatest));
    setNotice(null);
    setServerLatest(null);
  }, [serverLatest]);

  return (
    <div
      data-testid="memory-about-me-tab"
      className={cn("flex flex-col gap-4 pt-5 pb-6", className)}
    >
      <div className="flex items-start gap-3">
        <span
          className="oc-icon-badge oc-icon-badge-info mt-0.5 size-8 shrink-0 rounded-lg"
          aria-hidden="true"
        >
          <User size={15} strokeWidth={1.8} />
        </span>
        <div className="min-w-0">
          <h3 className="text-section font-semibold tracking-tight text-fg">
            让所有智能体了解你
          </h3>
          <p className="mt-0.5 text-meta text-muted">
            这里填写的身份背景与沟通偏好为所有智能体共享，切换智能体不会改变。
          </p>
        </div>
      </div>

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
          <Skeleton className="h-36 w-full rounded-xl" />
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
        <div className="oc-surface-card flex flex-col gap-4 rounded-2xl p-4 sm:p-5">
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

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="称呼与身份" hint="希望 AI 怎么称呼你，以及你的角色或职业。">
              <Input
                value={draft.identity}
                onChange={(e) => updateField("identity", e.target.value)}
                disabled={saving}
                placeholder="例如：叫我 Alice，全栈工程师"
                className="oc-field-control"
                autoComplete="off"
              />
            </Field>
            <Field label="常用技术栈 / 工作领域" hint="日常使用的语言、框架、工具或行业背景。">
              <Input
                value={draft.stack}
                onChange={(e) => updateField("stack", e.target.value)}
                disabled={saving}
                placeholder="例如：TypeScript、React、Node.js、pnpm"
                className="oc-field-control"
                autoComplete="off"
              />
            </Field>
          </div>

          <div className="flex flex-col gap-2">
            <Field label="沟通与输出风格" hint="偏好的回答结构、详细程度或语言习惯。">
              <Input
                value={draft.style}
                onChange={(e) => updateField("style", e.target.value)}
                disabled={saving}
                placeholder="例如：先给结论再展开，避免冗长客套"
                className="oc-field-control"
                autoComplete="off"
              />
            </Field>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-caption text-faint">
                <Sparkles size={11} aria-hidden="true" />
                快捷填充：
              </span>
              {STYLE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={saving}
                  onClick={() => appendStylePreset(preset)}
                  className="oc-surface-recessed rounded-full px-2.5 py-0.5 text-caption text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  + {preset}
                </button>
              ))}
            </div>
          </div>

          <Field
            label="自由补充"
            hint="其他想让智能体记住的长期背景或约束；你之前保存的自由文本也会完整保留在这里。"
          >
            <Textarea
              value={draft.notes}
              onChange={(e) => updateField("notes", e.target.value)}
              disabled={saving}
              rows={6}
              aria-label="关于我自由补充"
              placeholder="例如：正在推进的项目背景、忌讳的写法、常用时区与工作节奏…"
              className="oc-field-control min-h-32 resize-y rounded-xl"
            />
          </Field>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
            <Button
              variant="primary"
              size="sm"
              className="oc-btn-tactile oc-btn-primary-craft"
              onClick={() => void save()}
              loading={saving}
              disabled={!dirty || overLimit}
              title={
                overLimit ? `已超出字符预算（${chars}/${limit}），请精简后再保存` : undefined
              }
            >
              {saved ? <Check size={14} strokeWidth={1.9} /> : null}
              {saved ? "已保存" : "保存更改"}
            </Button>
            <span
              className={cn(
                "oc-surface-recessed rounded-full px-2.5 py-0.5 text-caption tabular-nums",
                overLimit ? "font-medium text-danger" : "text-muted",
              )}
            >
              {chars}
              {limit > 0 ? `/${limit}` : ""} 字符
            </span>
            <span className="sr-only" aria-live="polite">
              {saved ? "已保存" : ""}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
