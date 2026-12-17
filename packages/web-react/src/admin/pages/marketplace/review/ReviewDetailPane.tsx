import { marketplaceCategoryLabel } from "@openclaude/protocol/marketplaceTaxonomy";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  FlaskConical,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { benchmarkSuspect, bundleHasEvals } from "../../../../lib/marketplace";
import type { MarketplacePending } from "../../../../lib/types";
import { cn } from "../../../../lib/utils";
import { Markdown } from "../../../../hooks/sharedRenderers";
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  CopyChip,
  Field,
  Tabs,
  Textarea,
  TimeAgo,
} from "../../../../components/ui";
import { CardMark } from "../../../../components/ui/CardMark";
import { friendlyRiskFlags } from "../../../../lib/riskFlags";
import {
  EVALS_HINT,
  type ReviewDetailTab,
  benchmarkSuspectHint,
  humanMetaMissing,
  kindLabel,
  waitedDays,
} from "./types";

function parseJsonStatus(raw: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "必须是 JSON 对象（以 { 开头）" };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "JSON 格式有误" };
  }
}

/**
 * 审核工作台右侧审阅详情区：
 * - 头部摘要卡 + 白话 AI 初审结论横幅（10 秒看清风险）
 * - 三分页检视器：展示信息 / 能力内容 / 安全与验收
 * - 底部固定裁决栏：退回修改 / 通过并上架（插件未勾选验收时温和提示并一键定位到「安全与验收」）
 */
export function ReviewDetailPane({
  row,
  activeTab,
  onTabChange,
  decisionText,
  onDecisionChange,
  verified,
  onVerifiedChange,
  rowError,
  onDismissRowError,
  busy,
  onApprove,
  onReject,
  onMobileBack,
}: {
  row: MarketplacePending;
  activeTab: ReviewDetailTab;
  onTabChange: (tab: ReviewDetailTab) => void;
  decisionText: string;
  onDecisionChange: (text: string) => void;
  verified: boolean;
  onVerifiedChange: (checked: boolean) => void;
  rowError?: string;
  onDismissRowError: () => void;
  busy: string | null;
  onApprove: () => void;
  onReject: () => void;
  onMobileBack?: () => void;
}) {
  const [decisionOpen, setDecisionOpen] = useState(true);
  const flags = useMemo(() => friendlyRiskFlags(row.riskFlags), [row.riskFlags]);
  const waited = waitedDays(row.createdAt);
  const hasEvals = bundleHasEvals(row.rawBundle);
  const suspect = benchmarkSuspect(row.benchmark);
  const metaMissing = humanMetaMissing(row);
  const isConnector = row.kind === "connector";
  const needsVerification = isConnector && !verified;

  const approving = busy === `approve:${row.versionId}`;
  const rejecting = busy === `reject:${row.versionId}`;
  const otherBusy = busy !== null && !approving && !rejecting;

  const jsonCheck = useMemo(() => parseJsonStatus(decisionText), [decisionText]);

  // 切换审阅条目时重置 SecurityDecision 展开态
  useEffect(() => {
    void row.versionId;
    setDecisionOpen(true);
  }, [row.versionId]);

  const useCases = Array.isArray(row.useCases) ? row.useCases.filter((s) => s.trim()) : [];
  const outcomes = Array.isArray(row.outcomeExamples)
    ? row.outcomeExamples.filter((s) => s.trim())
    : [];
  const humanMd = row.humanMd?.trim();

  // 解析智能体结构化摘要（仅 agent 且 manifest 为对象时）
  const agentManifest =
    row.kind === "agent" && row.manifest && typeof row.manifest === "object"
      ? (row.manifest as {
          model?: string;
          toolsets?: string[];
          capabilities?: Array<{ kind: string; slug: string; optional?: boolean }>;
        })
      : null;

  const tabIdBase = `review-detail-tabs-${row.versionId}`;
  const securityBadgeCount = flags.length + (needsVerification ? 1 : 0);

  return (
    <article
      id={`review-detail-${row.versionId}`}
      aria-label={`审阅 ${row.name}`}
      className="oc-surface-card flex min-w-0 flex-col overflow-hidden rounded-2xl"
    >
      {/* 移动端返回条 */}
      {onMobileBack && (
        <div className="flex items-center border-b border-border/80 px-3 py-2 lg:hidden">
          <Button variant="ghost" size="sm" onClick={onMobileBack}>
            <ArrowLeft size={14} strokeWidth={1.85} aria-hidden="true" />
            返回待审队列
          </Button>
        </div>
      )}

      {/* 头部摘要卡 */}
      <header className="flex flex-col gap-3.5 border-b border-border/80 px-5 py-4">
        <div className="flex flex-wrap items-start gap-3">
          <CardMark
            name={row.name}
            category={row.category}
            size="lg"
            tone={row.kind === "connector" ? "info" : row.kind === "agent" ? "accent" : "default"}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-title font-semibold tracking-tight text-fg">
                {row.name}
              </h3>
              <span className="font-mono text-meta tabular-nums text-faint">v{row.version}</span>
              <Badge
                tone={row.kind === "agent" ? "accent" : row.kind === "connector" ? "info" : "neutral"}
                size="sm"
              >
                {kindLabel(row.kind)}
              </Badge>
              {waited >= 1 && (
                <Badge tone="warning" size="sm">
                  等待 {waited} 天
                </Badge>
              )}
              {hasEvals && (
                <Badge tone="info" size="sm">
                  <FlaskConical size={11} strokeWidth={1.9} aria-hidden="true" />带 evals
                </Badge>
              )}
              {metaMissing && (
                <Badge tone="warning" size="sm">
                  人向元数据缺失
                </Badge>
              )}
              {suspect && row.benchmark && (
                <Badge tone="warning" size="sm">
                  自报增益存疑
                </Badge>
              )}
            </div>
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-muted">
              <span className="font-mono">{row.slug}</span>
              <span aria-hidden="true">·</span>
              <span>分类：{marketplaceCategoryLabel(row.category)}</span>
              <span aria-hidden="true">·</span>
              <span>提交者 #{row.submittedBy}</span>
              <span aria-hidden="true">·</span>
              <span>
                <TimeAgo value={row.createdAt} className="tabular-nums" />
                提交
              </span>
            </p>
          </div>
        </div>

        {/* AI 初审结论横幅（白话化） */}
        <div className="flex flex-col gap-2">
          {row.aiNote ? (
            <div className="oc-callout oc-callout-info flex items-start gap-2.5 rounded-xl px-3.5 py-2.5">
              <span
                aria-hidden="true"
                className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-6 shrink-0 rounded-md"
              >
                <Sparkles size={13} strokeWidth={1.85} />
              </span>
              <p className="text-meta leading-relaxed text-fg">
                <span className="font-semibold text-accent">AI 意见（供参考）：</span>
                {row.aiNote}
              </p>
            </div>
          ) : flags.length === 0 && !needsVerification ? (
            <div className="oc-surface-recessed flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-meta text-muted">
              <ShieldCheck size={15} strokeWidth={1.85} aria-hidden="true" className="shrink-0 text-success" />
              <span>AI 初审未检出高危风险，核对展示信息与能力内容后即可拍板。</span>
            </div>
          ) : null}

          {flags.length > 0 && (
            <div className="flex flex-col gap-1.5">
              {flags.map((f) => (
                <Alert key={f.label} tone={f.tone} density="compact">
                  <span className="font-semibold">{f.label}：</span>
                  {f.message}
                  {f.sample && (
                    <code className="mt-1 block break-all rounded bg-code px-1.5 py-0.5 font-mono text-caption">
                      {f.sample}
                    </code>
                  )}
                </Alert>
              ))}
            </div>
          )}

          {(hasEvals || (suspect && row.benchmark)) && (
            <ul className="oc-surface-recessed flex flex-col gap-1 rounded-xl px-3.5 py-2.5 text-caption leading-relaxed text-muted">
              {hasEvals && (
                <li>
                  <span className="font-semibold text-fg">带 evals：</span>
                  {EVALS_HINT}
                </li>
              )}
              {suspect && row.benchmark && (
                <li>
                  <span className="font-semibold text-fg">自报增益存疑：</span>
                  {benchmarkSuspectHint(row.benchmark)}
                </li>
              )}
            </ul>
          )}
        </div>
      </header>

      {/* 分页检视器 */}
      <div className="border-b border-border/80 bg-surface px-5 pt-2">
        <Tabs
          variant="underline"
          bordered={false}
          aria-label="审阅检视分区"
          idBase={tabIdBase}
          value={activeTab}
          onValueChange={(v) => onTabChange(v as ReviewDetailTab)}
          items={[
            { value: "overview", label: "展示信息" },
            { value: "content", label: "能力内容" },
            {
              value: "security",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  <span>安全与验收</span>
                  {securityBadgeCount > 0 && (
                    <Badge tone={isConnector && needsVerification ? "warning" : "danger"} size="sm">
                      {securityBadgeCount}
                    </Badge>
                  )}
                </span>
              ),
            },
          ]}
        />
      </div>

      {/* 检视正文区 */}
      <div
        role="tabpanel"
        id={`${tabIdBase}-panel-${activeTab}`}
        aria-labelledby={`${tabIdBase}-tab-${activeTab}`}
        className="flex flex-1 flex-col gap-4 px-5 py-4"
      >
        {activeTab === "overview" && (
          <>
            {metaMissing && (
              <Alert tone="warning" density="compact" title="人向元数据不完整">
                该投稿缺少「分类」或「适用场景」，建议确认是否需要退回发布者补齐。
              </Alert>
            )}

            <section className="flex flex-col gap-1.5">
              <h4 className="text-caption font-semibold text-faint">一句话简介</h4>
              <p className="text-body leading-relaxed text-fg">{row.description}</p>
            </section>

            {row.tags && row.tags.length > 0 && (
              <section className="flex flex-col gap-1.5">
                <h4 className="text-caption font-semibold text-faint">标签</h4>
                <div className="flex flex-wrap gap-1.5">
                  {row.tags.map((tag) => (
                    <Badge key={tag} tone="neutral" size="sm">
                      {tag}
                    </Badge>
                  ))}
                </div>
              </section>
            )}

            <div className="oc-surface-recessed flex flex-col gap-3.5 rounded-xl p-4 text-meta leading-relaxed">
              <div>
                <span className="font-semibold text-muted">分类：</span>
                <span className="text-fg">{marketplaceCategoryLabel(row.category)}</span>
              </div>

              <div>
                <span className="font-semibold text-muted">适用场景：</span>
                {useCases.length > 0 ? (
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-fg">
                    {useCases.map((u, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static read-only review list items may contain duplicate text
                      <li key={i}>{u}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="text-faint">未提供</span>
                )}
              </div>

              {outcomes.length > 0 && (
                <div>
                  <span className="font-semibold text-muted">效果示例：</span>
                  <ul className="mt-1 list-disc space-y-1 pl-5 text-fg">
                    {outcomes.map((o, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static read-only review list items may contain duplicate text
                      <li key={i}>{o}</li>
                    ))}
                  </ul>
                </div>
              )}

              {humanMd && (
                <div className="border-t border-border/70 pt-3">
                  <span className="mb-1.5 block font-semibold text-muted">详细介绍：</span>
                  <div className="text-fg">
                    <Markdown>{humanMd}</Markdown>
                  </div>
                </div>
              )}
            </div>

            {row.benchmark && (
              <p className="text-meta tabular-nums text-muted">
                发布者自报实测：通过率 {Math.round(row.benchmark.withoutPassRate * 100)}% →{" "}
                {Math.round(row.benchmark.withPassRate * 100)}%（{row.benchmark.cases} 用例；未经平台验证）
              </p>
            )}
          </>
        )}

        {activeTab === "content" && (
          <>
            {agentManifest && (
              <div className="oc-surface-recessed flex flex-wrap items-center gap-2 rounded-xl px-3.5 py-2.5 text-caption">
                {agentManifest.model && (
                  <Badge tone="neutral" size="sm">
                    推荐模型：{agentManifest.model}
                  </Badge>
                )}
                {Array.isArray(agentManifest.toolsets) && agentManifest.toolsets.length > 0 && (
                  <Badge tone="info" size="sm">
                    工具权限：{agentManifest.toolsets.join(" / ")}
                  </Badge>
                )}
                {Array.isArray(agentManifest.capabilities) &&
                  agentManifest.capabilities.length > 0 && (
                    <Badge tone="accent" size="sm">
                      组合能力：{agentManifest.capabilities.length} 项
                    </Badge>
                  )}
              </div>
            )}

            <div className="oc-code-shell">
              <div className="oc-code-shell-header flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-caption font-semibold text-muted">
                  {row.kind === "skill"
                    ? "技能正文（SKILL.md）"
                    : row.kind === "agent"
                      ? "专家配置与人设"
                      : "插件声明原文"}
                </span>
                <CopyChip value={row.rawArtifact} label="复制全文" mono={false} />
              </div>
              <pre
                aria-label="原始工件内容，可滚动"
                // biome-ignore lint/a11y/noNoninteractiveTabindex: 嵌套滚动区必须支持键盘聚焦滚动
                tabIndex={0}
                className="max-h-96 overflow-auto whitespace-pre-wrap break-words px-3.5 py-3 font-mono text-meta leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {row.rawArtifact}
              </pre>
            </div>

            {row.rawBundle && Object.keys(row.rawBundle).length > 0 && (
              <div className="flex flex-col gap-2">
                <h4 className="text-caption font-semibold text-faint">
                  附属文件（{Object.keys(row.rawBundle).length} 个）
                </h4>
                {Object.entries(row.rawBundle).map(([path, content]) => (
                  <details key={path} className="oc-code-shell">
                    <summary className="oc-code-shell-header cursor-pointer px-3 py-2 font-mono text-caption text-muted outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:none)]:min-h-11">
                      附属文件：{path}（{content.length} 字）
                    </summary>
                    <pre
                      aria-label={`${path} 内容，可滚动`}
                      // biome-ignore lint/a11y/noNoninteractiveTabindex: 嵌套滚动区需可键盘聚焦
                      tabIndex={0}
                      className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3.5 py-2.5 font-mono text-caption leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      {content}
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === "security" && (
          <>
            {isConnector ? (
              <div className="flex flex-col gap-4">
                {/* 插件功能验收核对清单卡 */}
                <div className="oc-callout oc-callout-warning flex flex-col gap-3 rounded-xl p-4">
                  <div className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="oc-icon-badge oc-icon-badge-warning size-7 shrink-0 rounded-lg"
                    >
                      <ShieldAlert size={15} strokeWidth={1.85} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <h4 className="text-section font-semibold tracking-tight text-fg">
                        插件人工功能验收清单
                      </h4>
                      <p className="mt-0.5 text-caption leading-relaxed text-muted">
                        插件涉及外部网络请求与凭据授权，批准上架前必须使用隔离测试账号完成以下核对：
                      </p>
                    </div>
                  </div>

                  <ol className="list-decimal space-y-1 pl-6 text-meta text-fg">
                    <li>使用隔离测试账号完成插件凭据绑定，确认未泄露至非声明域名；</li>
                    <li>核验身份探针（identity probe）返回真实账号身份且无越权；</li>
                    <li>逐项触发声明动作（read / write / send），确认读写影响与安全决策一致。</li>
                  </ol>

                  <div className="border-t border-border/70 pt-2.5">
                    <Checkbox
                      className="flex text-meta font-medium leading-relaxed text-fg"
                      controlClassName="mt-0.5"
                      label="我已使用隔离测试账号完成绑定、身份探针及声明动作的真实功能验收。"
                      checked={verified}
                      onChange={(e) => onVerifiedChange(e.currentTarget.checked)}
                    />
                  </div>
                </div>

                {/* SecurityDecision 审查与 JSON 校验区 */}
                <div className="oc-surface-recessed overflow-hidden rounded-xl border border-border/80">
                  <button
                    type="button"
                    onClick={() => setDecisionOpen((v) => !v)}
                    aria-expanded={decisionOpen}
                    aria-controls={decisionOpen ? `security-decision-editor-${row.versionId}` : undefined}
                    className="flex min-h-11 w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left outline-none hover:bg-hover/60 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="flex items-center gap-2">
                      <span className="text-meta font-semibold text-fg">
                        实际 SecurityDecision JSON
                      </span>
                      <Badge tone={jsonCheck.ok ? "success" : "danger"} size="sm">
                        {jsonCheck.ok ? "JSON 有效" : "JSON 有误"}
                      </Badge>
                    </span>
                    <ChevronDown
                      size={14}
                      strokeWidth={1.85}
                      aria-hidden="true"
                      className={cn(
                        "text-faint transition-transform duration-150",
                        decisionOpen && "rotate-180",
                      )}
                    />
                  </button>

                  {decisionOpen && (
                    <div
                      id={`security-decision-editor-${row.versionId}`}
                      className="flex flex-col gap-2.5 border-t border-border/70 p-3.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-caption text-muted">
                          初值来自发布者建议，并非平台事实；请核对每个 apiOrigins 与 action effect。
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={!jsonCheck.ok}
                          onClick={() => {
                            if (jsonCheck.ok) {
                              onDecisionChange(JSON.stringify(jsonCheck.value, null, 2));
                            }
                          }}
                        >
                          格式化 JSON
                        </Button>
                      </div>
                      <Field
                        label="实际 SecurityDecision"
                        error={jsonCheck.ok ? undefined : jsonCheck.error}
                      >
                        <Textarea
                          rows={10}
                          className="resize-y font-mono"
                          value={decisionText}
                          onChange={(e) => onDecisionChange(e.target.value)}
                        />
                      </Field>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {flags.length === 0 ? (
                  <div className="oc-surface-recessed flex items-center gap-2.5 rounded-xl px-4 py-3.5">
                    <CheckCircle2
                      size={16}
                      strokeWidth={1.9}
                      aria-hidden="true"
                      className="shrink-0 text-success"
                    />
                    <span className="text-meta text-fg">
                      静态安全扫描未检出密钥泄露、注入或高危脚本风险。
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {flags.map((f) => (
                      <Alert key={f.label} tone={f.tone} density="compact">
                        <span className="font-semibold">{f.label}：</span>
                        {f.message}
                        {f.hint && <span className="mt-0.5 block text-muted">{f.hint}</span>}
                        {f.sample && (
                          <code className="mt-1 block break-all rounded bg-code px-1.5 py-0.5 font-mono text-caption">
                            {f.sample}
                          </code>
                        )}
                      </Alert>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="oc-surface-recessed flex flex-wrap items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-caption text-faint">
              <span>工件校验指纹（artifactHash）</span>
              <code className="font-mono text-muted">{row.artifactHash}</code>
            </div>
          </>
        )}
      </div>

      {/* 底部固定裁决栏 */}
      <footer className="oc-surface-glass sticky bottom-0 z-[var(--z-sticky)] flex flex-col gap-2.5 border-t border-border/80 px-5 py-3.5">
        {rowError && (
          <Alert tone="danger" density="compact" onDismiss={onDismissRowError}>
            {rowError}
          </Alert>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {needsVerification ? (
              <p className="flex flex-wrap items-center gap-1.5 text-caption text-warning">
                <span>插件批准前需勾选功能验收</span>
                {activeTab !== "security" && (
                  <button
                    type="button"
                    onClick={() => onTabChange("security")}
                    className="inline-flex items-center font-semibold underline underline-offset-2 outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                  >
                    前往安全与验收
                  </button>
                )}
              </p>
            ) : (
              <p className="text-caption text-faint">
                通过后立即对市场所有用户上架；退回将附带说明同步给发布者。
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={onReject}
              loading={rejecting}
              disabled={otherBusy}
            >
              {rejecting ? null : <X size={14} strokeWidth={1.9} aria-hidden="true" />}
              退回修改
            </Button>

            {needsVerification ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onTabChange("security")}
                disabled={otherBusy}
              >
                <ShieldAlert size={14} strokeWidth={1.85} aria-hidden="true" />
                去完成功能验收
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                onClick={onApprove}
                loading={approving}
                disabled={otherBusy}
              >
                {approving ? null : <Check size={14} strokeWidth={2} aria-hidden="true" />}
                通过并上架
              </Button>
            )}
          </div>
        </div>
      </footer>
    </article>
  );
}
