import {
  ChevronDown,
  ChevronUp,
  Cpu,
  Download,
  FileText,
  Layers,
  Lock,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import { expertLocalApi } from "../../lib/expertLocalApi";
import { formatInstallCount } from "../../lib/marketplace";
import { getPluginStoreMeta } from "../../lib/pluginStoreCatalog";
import { skillDisplayTitle } from "../../lib/skillDisplay";
import type {
  AuthSession,
  MarketplaceCapabilityReadiness,
  MarketplaceDetail,
} from "../../lib/types";
import { Badge, Skeleton } from "../ui";
import type { ExpertStoreItem } from "./ExpertDetailView";

const TOOLSET_LABELS: Record<string, string> = {
  core: "核心工具",
  browser: "浏览器",
  research: "学术检索",
  web_context: "网页提取",
};

const PERSONA_PREVIEW_LIMIT = 240;

interface ParsedAgentManifest {
  model?: string;
  toolsets: string[];
  capabilities: Array<{ kind: "skill" | "plugin"; slug: string; optional?: boolean }>;
  persona?: string;
}

function parseAgentManifest(raw: unknown): ParsedAgentManifest {
  const m = (raw && typeof raw === "object" ? raw : {}) as {
    model?: unknown;
    toolsets?: unknown;
    capabilities?: unknown;
    skillDeps?: unknown;
    persona?: unknown;
  };
  const model = typeof m.model === "string" && m.model.trim() ? m.model.trim() : undefined;
  const toolsets = Array.isArray(m.toolsets)
    ? m.toolsets.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
  const capabilities: ParsedAgentManifest["capabilities"] = Array.isArray(m.capabilities)
    ? m.capabilities
        .filter(
          (item): item is { kind: "skill" | "plugin"; slug: string; optional?: boolean } =>
            Boolean(
              item &&
                typeof item === "object" &&
                ((item as { kind?: unknown }).kind === "skill" ||
                  (item as { kind?: unknown }).kind === "plugin") &&
                typeof (item as { slug?: unknown }).slug === "string" &&
                Boolean((item as { slug: string }).slug.trim()),
            ),
        )
        .map((item) => ({
          kind: item.kind,
          slug: item.slug.trim(),
          optional: Boolean(item.optional),
        }))
    : Array.isArray(m.skillDeps)
      ? m.skillDeps
          .filter((slug): slug is string => typeof slug === "string" && Boolean(slug.trim()))
          .map((slug) => ({ kind: "skill" as const, slug: slug.trim(), optional: false }))
      : [];
  const persona = typeof m.persona === "string" && m.persona.trim() ? m.persona.trim() : undefined;
  return { model, toolsets, capabilities, persona };
}

function reviewEndorsementLabel(source: MarketplaceDetail["reviewSource"]): string {
  if (source === "platform") return "平台官方";
  if (source === "manual") return "人工审核通过";
  if (source === "ai") return "AI 审核通过";
  return "已通过平台审核";
}

function capabilityReadinessLabel(
  readiness: MarketplaceCapabilityReadiness | undefined,
  kind: "skill" | "plugin",
  slug: string,
): { text: string; tone: "success" | "warning" | "danger" | "neutral" } | null {
  const req = readiness?.requirements?.find(
    (item) => item.kind === kind && item.slug === slug,
  );
  if (!req) return null;
  if (req.status === "ready") return { text: "已就绪", tone: "success" };
  if (req.status === "needs_authorization") return { text: "待授权", tone: "warning" };
  if (req.status === "revoked") return { text: "已撤销", tone: "danger" };
  if (req.status === "missing") return { text: "未安装", tone: "neutral" };
  return null;
}

function formatModelDisplay(model?: string | null): string {
  const trimmed = (model ?? "").trim();
  if (!trimmed || trimmed === "auto") return "任意模型 · 跟随会话选择";
  return trimmed;
}

function PersonaSummaryBlock({ persona }: { persona: string }) {
  const [expanded, setExpanded] = useState(false);
  const canCollapse = persona.length > PERSONA_PREVIEW_LIMIT;
  const visible =
    canCollapse && !expanded
      ? `${persona.slice(0, PERSONA_PREVIEW_LIMIT).trimEnd()}…`
      : persona;

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface-subtle/60 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
          <FileText size={14} strokeWidth={1.85} aria-hidden="true" className="text-muted" />
          <span>人设指令摘要</span>
        </div>
        {canCollapse && (
          <button
            type="button"
            data-testid="expert-manifest-persona-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 text-caption font-medium text-accent hover:underline"
          >
            <span>{expanded ? "收起人设" : "展开完整人设"}</span>
            {expanded ? (
              <ChevronUp size={13} aria-hidden="true" />
            ) : (
              <ChevronDown size={13} aria-hidden="true" />
            )}
          </button>
        )}
      </div>
      <p
        data-testid="expert-manifest-persona"
        className="whitespace-pre-wrap break-words text-meta leading-relaxed text-muted"
      >
        {visible}
      </p>
    </div>
  );
}

function ExpertPrivateConfigSection({
  expert,
  loading,
  privatePersona,
}: {
  expert: ExpertStoreItem;
  loading: boolean;
  privatePersona: string | null;
}) {
  return (
    <section
      aria-label="私用专家配置"
      data-testid="expert-private-config-section"
      className="flex flex-col gap-3"
    >
      <div className="flex items-center gap-2 text-section font-semibold text-fg">
        <Lock size={15} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
        <h3>私用配置</h3>
      </div>
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-surface p-3.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <Cpu size={13} aria-hidden="true" />
            绑定模型
          </span>
          <div>
            <Badge tone="neutral" data-testid="expert-manifest-model">
              {formatModelDisplay(expert.model)}
            </Badge>
          </div>
        </div>
        <div className="flex flex-col gap-1">
          <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <ShieldCheck size={13} aria-hidden="true" />
            可见范围与权限
          </span>
          <div className="flex flex-wrap gap-1.5">
            <Badge tone="info">个人私用 · 仅自己可见</Badge>
            <Badge tone="neutral">核心工具</Badge>
          </div>
        </div>
      </div>
      {loading ? (
        <Skeleton className="h-16 w-full rounded-xl" />
      ) : privatePersona ? (
        <PersonaSummaryBlock persona={privatePersona} />
      ) : null}
    </section>
  );
}

export function ExpertManifestSection({
  auth,
  expert,
}: {
  auth?: AuthSession | null;
  expert: ExpertStoreItem;
}) {
  const [developerMode] = useDeveloperMode();
  const [detail, setDetail] = useState<MarketplaceDetail | null>(null);
  const [privatePersona, setPrivatePersona] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const isPrivate = expert.source === "private";
  const shouldFetchMarketplace = Boolean(auth && !expert.isDefault && !isPrivate);
  const shouldFetchPrivatePersona = Boolean(auth && isPrivate);

  useEffect(() => {
    if (!shouldFetchMarketplace || !auth) {
      setDetail(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setDetail(null);
    api
      .getMarketplaceDetail(auth, expert.slug)
      .then((res) => {
        if (!alive) return;
        setDetail(res);
      })
      .catch(() => {
        if (!alive) return;
        setDetail(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, expert.slug, shouldFetchMarketplace]);

  useEffect(() => {
    if (!shouldFetchPrivatePersona || !auth) {
      setPrivatePersona(null);
      return;
    }
    let alive = true;
    setLoading(true);
    expertLocalApi
      .getAgentPersona(auth, expert.slug)
      .then((doc) => {
        if (!alive) return;
        setPrivatePersona(doc.text.trim() || null);
      })
      .catch(() => {
        if (!alive) return;
        setPrivatePersona(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, expert.slug, shouldFetchPrivatePersona]);

  if (expert.isDefault) return null;

  if (isPrivate) {
    return (
      <ExpertPrivateConfigSection
        expert={expert}
        loading={loading}
        privatePersona={privatePersona}
      />
    );
  }

  if (!shouldFetchMarketplace) return null;

  if (loading && !detail) {
    return (
      <section aria-label="专家配置清单" className="flex flex-col gap-2.5">
        <Skeleton className="h-5 w-28 rounded-md" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </section>
    );
  }

  if (!detail) return null;

  const manifest = parseAgentManifest(detail.manifest);
  const installCount =
    typeof detail.installCount === "number" ? detail.installCount : expert.installCount;

  return (
    <section
      aria-label="专家配置清单"
      data-testid="expert-manifest-section"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-section font-semibold text-fg">
          <ShieldCheck size={16} strokeWidth={1.9} aria-hidden="true" className="text-fg" />
          <h3>配置与信任信息</h3>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge tone="success" data-testid="expert-manifest-review-badge">
            {reviewEndorsementLabel(detail.reviewSource)}
          </Badge>
          {detail.version && (
            <Badge tone="neutral" data-testid="expert-manifest-version">
              v{detail.version}
            </Badge>
          )}
          {typeof installCount === "number" && installCount > 0 && (
            <span
              data-testid="expert-manifest-install-count"
              className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-caption font-medium text-muted"
            >
              <Download size={11} aria-hidden="true" />
              {formatInstallCount(installCount)} 次安装
            </span>
          )}
          {typeof expert.users30d === "number" && expert.users30d > 0 && (
            <span className="rounded-full bg-hover px-2 py-0.5 text-caption text-faint">
              近 30 日 {expert.users30d} 人使用
            </span>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 rounded-xl border border-border bg-surface p-3.5 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <Cpu size={13} aria-hidden="true" />
            绑定模型
          </span>
          <div>
            <Badge tone="neutral" data-testid="expert-manifest-model">
              {formatModelDisplay(manifest.model)}
            </Badge>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="flex items-center gap-1.5 text-caption font-medium text-faint">
            <Wrench size={13} aria-hidden="true" />
            工具权限
          </span>
          <div className="flex flex-wrap gap-1.5" data-testid="expert-manifest-toolsets">
            {manifest.toolsets.length > 0 ? (
              manifest.toolsets.map((toolset) => (
                <Badge key={toolset} tone="info">
                  {TOOLSET_LABELS[toolset] ?? toolset}
                </Badge>
              ))
            ) : (
              <Badge tone="neutral">默认核心工具</Badge>
            )}
          </div>
        </div>
      </div>

      {manifest.capabilities.length > 0 && (
        <div
          data-testid="expert-manifest-capabilities"
          className="flex flex-col gap-2 rounded-xl border border-border/80 bg-surface-subtle/60 p-3.5"
        >
          <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
            <Layers size={14} strokeWidth={1.85} aria-hidden="true" className="text-muted" />
            <span>组合能力（{manifest.capabilities.length} 项）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {manifest.capabilities.map((cap) => {
              const status = capabilityReadinessLabel(
                detail.capabilityReadiness,
                cap.kind,
                cap.slug,
              );
              const kindText = cap.kind === "plugin" ? "插件" : "技能";
              const friendlyName =
                cap.kind === "plugin"
                  ? getPluginStoreMeta(cap.slug).displayName
                  : skillDisplayTitle({ name: cap.slug }).title || cap.slug;
              const capLabel = developerMode
                ? `${kindText}: ${cap.slug}`
                : `${kindText} · ${friendlyName}`;
              return (
                <Badge
                  key={`${cap.kind}:${cap.slug}`}
                  tone={status?.tone ?? "neutral"}
                >
                  {capLabel}
                  {cap.optional ? "（可选）" : ""}
                  {status ? ` · ${status.text}` : ""}
                </Badge>
              );
            })}
          </div>
        </div>
      )}

      {manifest.persona && <PersonaSummaryBlock persona={manifest.persona} />}
    </section>
  );
}
