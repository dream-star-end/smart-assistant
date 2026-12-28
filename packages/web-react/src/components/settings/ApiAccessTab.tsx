import { Lock } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, apiErrorMessage, fetchAuthenticatedJson } from "../../lib/api";
import type {
  ApiKeySummary,
  ApiKeyUsageByKey,
  ApiKeyUsageRecent,
  ApiKeyUsageReport,
  AuthSession,
  DeveloperApiModel,
  DeveloperApiModelsResponse,
  DeveloperApiProtocol,
  UsageReportModel,
  UsageReportWindow,
} from "../../lib/types";
import { userFacingError } from "../../lib/userErrorView";
import { formatCompactCount, formatCredits, groupDigits } from "../../lib/utils";
import { ChartCard, chartNum, lineConfig, useChart } from "../charts";
import { Alert, Badge, Button, SegmentedControl, Select, Skeleton, Switch, Tabs } from "../ui";
import { ApiKeysSection } from "./ApiKeysSection";
import { DeveloperModelsPanel } from "./developer/DeveloperModelsPanel";
import {
  DeveloperPlaygroundPanel,
  type PlaygroundPreset,
} from "./developer/DeveloperPlaygroundPanel";
import { formatKeyPrefix, protocolMeta } from "./developer/protocolUtils";
import { API_REQUEST_STATUS_LABEL, formatReportBucket, REPORT_WINDOW_NOUN, shortTime } from "./labels";
import { StatTile } from "./StatTile";
import { TablePager, useTablePage } from "./TablePager";

const WINDOWS: { value: UsageReportWindow; label: string }[] = [
  { value: "24h", label: "24 小时" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
];

const ALL_KEYS = "";
const ALL_PROTOCOLS = "";

const PROTOCOL_FILTER_OPTIONS = [
  { value: ALL_PROTOCOLS, label: "全部协议" },
  { value: "openai_chat", label: "OpenAI Chat" },
  { value: "openai_responses", label: "OpenAI Responses" },
  { value: "anthropic", label: "Anthropic" },
  { value: "gemini", label: "Gemini" },
];

const RECENT_FIRST_PAGE_SIZE = 50;
const RECENT_PAGE_SIZE = 50;
const AUDIT_PAGE_SIZE = 20;

type ApiKeyUsageRecentPage = {
  window: UsageReportWindow;
  key_id: string | null;
  entries: ApiKeyUsageRecent[];
  next_before: string | null;
};

/** `GET /api/me/api-keys/messages` 单行(与后端 ApiKeyMessageAuditEntry 同形)。 */
export type ApiKeyMessageAuditEntry = {
  id: string;
  created_at: string;
  request_id: string;
  api_key_id: string | null;
  requested_model: string;
  model: string;
  protocol?: string | null;
  ttft_ms?: number | null;
  effort: string | null;
  effort_source: string | null;
  account_id: string | null;
  body_sha256: string;
  body_bytes: number;
  message_count: number;
  tool_count: number;
  stream: boolean;
  last_user_message: string | null;
  last_user_message_truncated: boolean;
  status: string;
  terminal_code: string | null;
  error_message: string | null;
  duration_ms: number | null;
  input_tokens: string | null;
  output_tokens: string | null;
  cache_read_tokens: string | null;
  cache_write_tokens: string | null;
  client_user_agent: string | null;
};

type ApiKeyMessageAuditPage = {
  entries: ApiKeyMessageAuditEntry[];
  next_before: string | null;
};

async function getJson<T>(auth: AuthSession, path: string, signal?: AbortSignal): Promise<T> {
  return fetchAuthenticatedJson<T>(auth, path, { signal });
}

const EFFORT_SOURCE_LABEL: Record<string, string> = {
  pinned: "固定",
  request: "按请求",
  clamped: "自动匹配",
  default: "默认",
  classifier: "自动判定",
};

const EFFORT_LEVEL_LABEL: Record<string, string> = {
  low: "轻度",
  medium: "标准",
  high: "深度",
  xhigh: "超深",
  max: "极致",
};

/** 审计行的档位展示：`深度 · 按请求`；无档位时显示「—」。 */
export function effortLabel(effort: string | null, source: string | null): string {
  const e = effort ? (EFFORT_LEVEL_LABEL[effort.toLowerCase()] ?? effort) : null;
  const s = source ? (EFFORT_SOURCE_LABEL[source] ?? source) : null;
  if (!e) return s ?? "—";
  return s ? `${e} · ${s}` : e;
}

/** 毫秒 → 人读耗时(`820ms` / `3.4s`);null 显示「—」。 */
export function durationLabel(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 用户消息折叠展示的字符上限(超出点「展开」看全文)。 */
export const AUDIT_MESSAGE_PREVIEW_CHARS = 120;

const EMPTY_ROWS: never[] = [];

type DeveloperTab = "keys" | "models" | "playground" | "analytics";
type AnalyticsView = "usage" | "audit";

const ANALYTICS_VIEW_OPTIONS: { value: AnalyticsView; label: string }[] = [
  { value: "usage", label: "调用统计" },
  { value: "audit", label: "请求审计" },
];

/** 无访问权限或 403 权限竞态时的统一空态提示卡（零 403 报错、无大片空白）。 */
function AdminOnlyNoticeCard() {
  return (
    <div className="px-5 py-8 md:px-7" data-testid="api-access-admin-only">
      <div className="oc-surface-card mx-auto flex max-w-md flex-col items-center gap-3 rounded-2xl px-6 py-8 text-center">
        <span className="oc-icon-badge size-10 rounded-xl" aria-hidden="true">
          <Lock size={17} strokeWidth={1.8} />
        </span>
        <div className="space-y-1.5">
          <h3 className="text-section font-semibold text-fg">开发者 API 暂未开放</h3>
          <p className="text-meta leading-relaxed text-muted">
            暂未对当前账号开放，仅支持管理员或已开通权限的账号使用。如需接入 OpenAI、Anthropic 或 Gemini
            兼容接口，请联系管理员开通权限。
          </p>
        </div>
      </div>
    </div>
  );
}

/**
 * 设置 → 开发者 API 工作台（4-Tab：密钥与快速接入 | 可用模型 | 在线调试 | 统计与审计）。
 *
 * Props 保持向后兼容（`canAccess` 缺省时回落 `isAdmin`）。
 */
export function ApiAccessTab({
  auth,
  isAdmin = false,
  canAccess,
}: {
  auth: AuthSession;
  isAdmin?: boolean;
  canAccess?: boolean;
}) {
  const hasAccess = canAccess ?? isAdmin;
  const [keys, setKeys] = useState<ApiKeySummary[]>([]);
  const [activeTab, setActiveTab] = useState<DeveloperTab>("keys");
  const [analyticsView, setAnalyticsView] = useState<AnalyticsView>("usage");
  const [accessDenied, setAccessDenied] = useState(false);
  const [sessionKey, setSessionKey] = useState("");
  const [playgroundPreset, setPlaygroundPreset] = useState<PlaygroundPreset | null>(null);
  const [modelsData, setModelsData] = useState<DeveloperApiModelsResponse | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsErr, setModelsErr] = useState<string | null>(null);
  const [modelsReloadTick, setModelsReloadTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 身份或权限放开变化时重置 403 竞态拒绝标记。
  useEffect(() => {
    setAccessDenied(false);
  }, [auth, hasAccess]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: modelsReloadTick 是显式重试触发器。
  useEffect(() => {
    if (!hasAccess || accessDenied) return;
    if (typeof api.listDeveloperApiModels !== "function") return;
    let alive = true;
    setModelsLoading(true);
    setModelsErr(null);
    api
      .listDeveloperApiModels(auth)
      .then((res) => {
        if (alive) setModelsData(res);
      })
      .catch((e) => {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 403) {
          setAccessDenied(true);
          return;
        }
        setModelsErr(apiErrorMessage(e, "加载可用模型列表失败"));
      })
      .finally(() => {
        if (alive) setModelsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, hasAccess, accessDenied, modelsReloadTick]);

  const handleForbidden = useCallback(() => {
    setAccessDenied(true);
  }, []);

  const handleTryInPlayground = useCallback((model: DeveloperApiModel) => {
    setPlaygroundPreset({
      protocol: model.native_protocol as DeveloperApiProtocol,
      model: model.id,
      nonce: Date.now(),
    });
    setActiveTab("playground");
  }, []);

  const tabs = useMemo<{ value: DeveloperTab; label: string }[]>(
    () => [
      { value: "keys", label: "密钥与快速接入" },
      { value: "models", label: "可用模型" },
      { value: "playground", label: "在线调试" },
      { value: "analytics", label: "统计与审计" },
    ],
    [],
  );

  if (!hasAccess || accessDenied) {
    return <AdminOnlyNoticeCard />;
  }

  const models = modelsData?.models ?? [];
  const endpoints = modelsData?.endpoints ?? null;

  return (
    <div className="flex min-w-0 flex-col">
      <div className="px-5 pt-2 md:px-7">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b border-border">
          <Tabs
            variant="underline"
            size="md"
            bordered={false}
            aria-label="开发者视图"
            value={activeTab}
            onValueChange={(v) => setActiveTab(v as DeveloperTab)}
            items={tabs}
            className="-mb-px"
          />
        </div>
      </div>

      {activeTab === "keys" && (
        <ApiKeysSection
          auth={auth}
          models={models}
          endpoints={endpoints}
          sessionKey={sessionKey}
          onSessionKeyChange={setSessionKey}
          onKeysChange={setKeys}
          onForbidden={handleForbidden}
        />
      )}

      {activeTab === "models" && (
        <DeveloperModelsPanel
          models={models}
          loading={modelsLoading}
          error={modelsErr}
          onRetry={() => setModelsReloadTick((t) => t + 1)}
          onTryInPlayground={handleTryInPlayground}
        />
      )}

      {activeTab === "playground" && (
        <DeveloperPlaygroundPanel
          models={models}
          endpoints={endpoints}
          sessionKey={sessionKey}
          onSessionKeyChange={setSessionKey}
          preset={playgroundPreset}
        />
      )}

      {activeTab === "analytics" && (
        <div className="flex min-w-0 flex-col">
          <div className="flex items-center justify-between gap-3 px-5 pt-4 md:px-7">
            <SegmentedControl<AnalyticsView>
              aria-label="统计与审计视图"
              size="sm"
              value={analyticsView}
              onValueChange={setAnalyticsView}
              options={ANALYTICS_VIEW_OPTIONS}
            />
          </div>

          {analyticsView === "usage" ? (
            <ApiKeyUsagePanel auth={auth} keys={keys} onForbidden={handleForbidden} />
          ) : (
            <ApiKeyAuditPanel auth={auth} keys={keys} forbiddenNotice />
          )}
        </div>
      )}
    </div>
  );
}

/** 消耗统计面板。导出供单测直接挂载(免走 ApiKeysSection 的列表请求)。 */
export function ApiKeyUsagePanel({
  auth,
  keys,
  onForbidden,
}: {
  auth: AuthSession;
  keys: ApiKeySummary[];
  onForbidden?: () => void;
}) {
  const [window, setWindow] = useState<UsageReportWindow>("7d");
  const [keyId, setKeyId] = useState<string>(ALL_KEYS);
  const [report, setReport] = useState<ApiKeyUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [moreRecent, setMoreRecent] = useState<ApiKeyUsageRecent[]>([]);
  const [recentBefore, setRecentBefore] = useState<string | null | undefined>(undefined);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentErr, setRecentErr] = useState<string | null>(null);
  const filterGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (keyId !== ALL_KEYS && !keys.some((k) => k.id === keyId)) setKeyId(ALL_KEYS);
  }, [keys, keyId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick 是显式重试触发器。
  useEffect(() => {
    const gen = ++filterGenRef.current;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setLoading(true);
    setErr(null);
    setForbidden(false);
    setReport(null);
    setMoreRecent([]);
    setRecentBefore(undefined);
    setRecentLoading(false);
    setRecentErr(null);
    api
      .getApiKeyUsage(auth, window, keyId === ALL_KEYS ? undefined : keyId)
      .then((r) => {
        if (filterGenRef.current === gen) setReport(r);
      })
      .catch((e) => {
        if (filterGenRef.current !== gen) return;
        if (e instanceof ApiError && e.status === 403) {
          setForbidden(true);
          onForbidden?.();
          return;
        }
        setErr(apiErrorMessage(e, "加载 API Key 消耗统计失败"));
      })
      .finally(() => {
        if (filterGenRef.current === gen) setLoading(false);
      });
    return () => {
      filterGenRef.current += 1;
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [auth, window, keyId, reloadTick, onForbidden]);

  const recentRows = useMemo(
    () => (report ? [...report.recent, ...moreRecent] : []),
    [report, moreRecent],
  );

  const recentHasMore =
    recentBefore === undefined
      ? (report?.recent.length ?? 0) >= RECENT_FIRST_PAGE_SIZE
      : recentBefore !== null;

  const loadMoreRecent = useCallback(async () => {
    const last = recentRows[recentRows.length - 1];
    if (!last || recentLoading) return;
    const cursor = recentBefore === undefined ? last.id : recentBefore;
    if (cursor === null) return;
    const gen = filterGenRef.current;
    loadMoreAbortRef.current?.abort();
    const ac = new AbortController();
    loadMoreAbortRef.current = ac;
    setRecentLoading(true);
    setRecentErr(null);
    try {
      const qs = new URLSearchParams({
        window,
        before: cursor,
        limit: String(RECENT_PAGE_SIZE),
      });
      if (keyId !== ALL_KEYS) qs.set("key_id", keyId);
      const page = await getJson<ApiKeyUsageRecentPage>(
        auth,
        `/api/me/api-keys/usage/recent?${qs.toString()}`,
        ac.signal,
      );
      if (filterGenRef.current !== gen || ac.signal.aborted) return;
      setMoreRecent((prev) => [...prev, ...page.entries]);
      setRecentBefore(page.next_before);
    } catch (e) {
      if (filterGenRef.current !== gen || ac.signal.aborted) return;
      if (e instanceof ApiError && e.status === 403) {
        setForbidden(true);
        onForbidden?.();
        return;
      }
      setRecentErr(apiErrorMessage(e, "加载更多明细失败"));
    } finally {
      if (loadMoreAbortRef.current === ac) loadMoreAbortRef.current = null;
      if (filterGenRef.current === gen) setRecentLoading(false);
    }
  }, [auth, window, keyId, recentRows, recentBefore, recentLoading, onForbidden]);

  const byKeyPage = useTablePage<ApiKeyUsageByKey>(report?.by_key ?? EMPTY_ROWS);
  const byModelPage = useTablePage<UsageReportModel>(report?.by_model ?? EMPTY_ROWS);

  const rs = report?.summary ?? null;
  const trendLabels = report ? report.trend.map((p) => formatReportBucket(p.bucket, window)) : [];
  const creditTrend = report ? report.trend.map((p) => chartNum(p.credits)) : [];
  const chartReady = !loading && report !== null;
  const creditRef = useRef<HTMLCanvasElement>(null);

  useChart(
    creditRef,
    (theme) =>
      lineConfig(theme, {
        labels: trendLabels,
        series: [{ label: "积分消耗", data: creditTrend, colorToken: "accent", fill: true }],
      }),
    [report, window, chartReady],
  );

  const keyOptions = [
    { value: ALL_KEYS, label: "全部密钥" },
    ...keys.map((k) => ({
      value: k.id,
      label: k.disabledAt ? `${k.label}(已停用)` : k.label,
    })),
  ];

  const hasProtocolInRecent = useMemo(
    () => recentRows.some((r) => Boolean(r.protocol)),
    [recentRows],
  );

  if (forbidden) return <AdminOnlyNoticeCard />;

  return (
    <div className="min-w-0 px-5 py-4 md:px-7" data-api-key-usage>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<UsageReportWindow>
            aria-label="统计窗口"
            size="sm"
            value={window}
            onValueChange={setWindow}
            options={WINDOWS}
            className="[@media(hover:none)]:[&_button]:min-w-11"
          />
          <Select
            aria-label="按密钥过滤"
            value={keyId}
            onValueChange={setKeyId}
            options={keyOptions}
            inputSize="sm"
            className="w-40"
          />
        </div>
        <span className="text-caption text-faint">
          仅统计外部 API 请求 · 近 {REPORT_WINDOW_NOUN[window]}
        </span>
      </div>

      {loading ? (
        <div>
          <div className="grid grid-cols-2 gap-2">
            {["s1", "s2", "s3", "s4"].map((id) => (
              <Skeleton key={id} className="h-[58px] rounded-xl" />
            ))}
          </div>
          <Skeleton className="mt-3 h-[220px] rounded-xl" />
        </div>
      ) : err ? (
        <div>
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={() => setReloadTick((t) => t + 1)}
          >
            重试
          </Button>
        </div>
      ) : (
        report &&
        rs && (
          <>
            <div className="grid grid-cols-2 gap-2">
              <StatTile label="请求数" value={groupDigits(rs.requests)} />
              <StatTile label="消耗积分" value={formatCredits(rs.credits)} unit="积分" accent />
              <StatTile label="输入 token" value={formatCompactCount(rs.input_tokens)} />
              <StatTile label="输出 token" value={formatCompactCount(rs.output_tokens)} />
            </div>

            <div className="mt-3">
              <ChartCard
                title="积分消耗趋势"
                height={200}
                ariaLabel={`API Key 积分消耗趋势，近 ${REPORT_WINDOW_NOUN[window]}`}
                dataTable={{
                  columns: ["时间", "消耗积分"],
                  rows: report.trend.map((point, index) => [
                    trendLabels[index],
                    `${formatCredits(point.credits)} 积分`,
                  ]),
                  emptyText: "该时段暂无积分消耗数据。",
                }}
              >
                <canvas ref={creditRef} />
              </ChartCard>
            </div>

            <SubHeading>按密钥</SubHeading>
            {report.by_key.length === 0 ? (
              <EmptyRow>
                该时段暂无 API Key 用量。经任意协议（OpenAI / Anthropic /
                Gemini）发起请求后即可在此查看统计。
              </EmptyRow>
            ) : (
              <TableShell caption={`按密钥用量，近 ${REPORT_WINDOW_NOUN[window]}`} minWidth="32rem">
                <thead className={THEAD_CLS}>
                  <tr>
                    <th className="px-3 py-2">名称</th>
                    <th className="px-3 py-2">前缀</th>
                    <th className="px-3 py-2">状态</th>
                    <th className="px-3 py-2 text-right">请求</th>
                    <th className="px-3 py-2 text-right">输入</th>
                    <th className="px-3 py-2 text-right">输出</th>
                    <th className="px-3 py-2 text-right">积分</th>
                  </tr>
                </thead>
                <tbody>
                  {byKeyPage.pageRows.map((row) => (
                    <tr key={row.api_key_id} className="border-t border-border">
                      <td className="max-w-[12rem] truncate px-3 py-2 text-fg">
                        {row.label ?? (row.revoked ? "(已撤销)" : "(未知)")}
                      </td>
                      <td className="px-3 py-2 font-mono text-faint">
                        {row.key_prefix ? formatKeyPrefix(row.key_prefix) : "—"}
                      </td>
                      <td className="px-3 py-2">
                        <KeyStatus revoked={row.revoked} disabled={row.disabled} />
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {groupDigits(row.requests)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(row.input_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(row.output_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">
                        {formatCredits(row.credits)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}
            <TablePager
              label="按密钥"
              page={byKeyPage.page}
              pageCount={byKeyPage.pageCount}
              onPageChange={byKeyPage.setPage}
            />

            <SubHeading>按模型</SubHeading>
            {report.by_model.length === 0 ? (
              <EmptyRow>该时段暂无模型用量。发起请求后这里按模型拆分输入/输出与积分。</EmptyRow>
            ) : (
              <TableShell caption={`按模型用量，近 ${REPORT_WINDOW_NOUN[window]}`} minWidth="36rem">
                <thead className={THEAD_CLS}>
                  <tr>
                    <th className="px-3 py-2">模型</th>
                    <th className="px-3 py-2 text-right">请求</th>
                    <th className="px-3 py-2 text-right">输入</th>
                    <th className="px-3 py-2 text-right">输出</th>
                    <th className="px-3 py-2 text-right">缓存命中</th>
                    <th className="px-3 py-2 text-right">缓存写入</th>
                    <th className="px-3 py-2 text-right">积分</th>
                  </tr>
                </thead>
                <tbody>
                  {byModelPage.pageRows.map((model) => (
                    <tr key={model.model} className="border-t border-border">
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-fg">
                        {model.model}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {groupDigits(model.requests)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(model.input_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(model.output_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(model.cache_read_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(model.cache_write_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">
                        {formatCredits(model.credits)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}

            <TablePager
              label="按模型"
              page={byModelPage.page}
              pageCount={byModelPage.pageCount}
              onPageChange={byModelPage.setPage}
            />

            <SubHeading>最近明细</SubHeading>
            {recentRows.length === 0 ? (
              <EmptyRow>
                该时段暂无请求记录。可尝试换更长的时间窗口，或在「在线调试」中发送测试请求验证链路。
              </EmptyRow>
            ) : (
              <TableShell
                caption={`最近 API Key 请求，近 ${REPORT_WINDOW_NOUN[window]}`}
                minWidth="38rem"
                maxHeight="28rem"
              >
                <thead className={THEAD_CLS}>
                  <tr>
                    <th className="px-3 py-2">时间</th>
                    <th className="px-3 py-2">密钥</th>
                    {hasProtocolInRecent && <th className="px-3 py-2">协议</th>}
                    <th className="px-3 py-2">模型</th>
                    <th className="px-3 py-2 text-right">输入</th>
                    <th className="px-3 py-2 text-right">输出</th>
                    <th className="px-3 py-2 text-right">积分</th>
                    <th className="px-3 py-2">状态</th>
                  </tr>
                </thead>
                <tbody>
                  {recentRows.map((row) => (
                    <tr key={row.id} className="border-t border-border">
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted">
                        {shortTime(row.created_at)}
                      </td>
                      <td className="max-w-[10rem] truncate px-3 py-2 text-fg">
                        {row.label ?? "(已撤销)"}
                      </td>
                      {hasProtocolInRecent && (
                        <td className="whitespace-nowrap px-3 py-2">
                          <ProtocolBadge protocol={row.protocol} />
                        </td>
                      )}
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-fg">{row.model}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(row.input_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {formatCompactCount(row.output_tokens)}
                      </td>
                      <td className="px-3 py-2 text-right font-medium tabular-nums">
                        {formatCredits(row.cost_credits)}
                      </td>
                      <td className="px-3 py-2">
                        <StatusChip status={row.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableShell>
            )}

            {recentRows.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-2">
                {recentHasMore ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={recentLoading}
                    onClick={() => void loadMoreRecent()}
                    data-testid="recent-load-more"
                  >
                    {recentLoading ? "加载中…" : "加载更多"}
                  </Button>
                ) : (
                  <span className="text-caption text-faint">已到底</span>
                )}
                <span className="text-caption text-faint tabular-nums">
                  已显示 {recentRows.length} 条
                </span>
                {recentErr && <output className="text-caption text-danger">{recentErr}</output>}
              </div>
            )}
          </>
        )
      )}
    </div>
  );
}

/**
 * 请求审计面板。数据源 `GET /api/me/api-keys/messages`：
 * 支持按密钥、协议、仅失败筛选，展示协议徽标、模型、思考档位、状态、总耗时 / TTFT 首字延迟及最后一条用户输入。
 *
 * **安全**：用户消息是不可信输入，只能作为文本节点渲染(React 默认转义)，绝不使用 dangerouslySetInnerHTML。
 */
export function ApiKeyAuditPanel({
  auth,
  keys,
  onForbidden,
  forbiddenNotice = false,
}: {
  auth: AuthSession;
  keys: ApiKeySummary[];
  onForbidden?: () => void;
  /** 收到 403 时展示温和权限提示而非直接返回 null（嵌入工作台时避免空白）。 */
  forbiddenNotice?: boolean;
}) {
  const [keyId, setKeyId] = useState<string>(ALL_KEYS);
  const [protocol, setProtocol] = useState<string>(ALL_PROTOCOLS);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [entries, setEntries] = useState<ApiKeyMessageAuditEntry[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const filterGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (keyId !== ALL_KEYS && !keys.some((k) => k.id === keyId)) setKeyId(ALL_KEYS);
  }, [keys, keyId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick 是显式重试触发器。
  useEffect(() => {
    const gen = ++filterGenRef.current;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    const ac = new AbortController();
    setLoading(true);
    setMore(false);
    setErr(null);
    setEntries([]);
    setNextBefore(null);
    const qs = new URLSearchParams({ limit: String(AUDIT_PAGE_SIZE) });
    if (keyId !== ALL_KEYS) qs.set("key_id", keyId);
    if (protocol !== ALL_PROTOCOLS) qs.set("protocol", protocol);
    if (errorsOnly) qs.set("errors_only", "1");
    getJson<ApiKeyMessageAuditPage>(auth, `/api/me/api-keys/messages?${qs.toString()}`, ac.signal)
      .then((page) => {
        if (filterGenRef.current !== gen || ac.signal.aborted) return;
        setEntries(page.entries);
        setNextBefore(page.next_before);
      })
      .catch((e) => {
        if (filterGenRef.current !== gen || ac.signal.aborted) return;
        if (e instanceof ApiError && e.status === 403) {
          setHidden(true);
          onForbidden?.();
          return;
        }
        setErr(apiErrorMessage(e, "加载请求审计失败"));
      })
      .finally(() => {
        if (filterGenRef.current === gen) setLoading(false);
      });
    return () => {
      filterGenRef.current += 1;
      ac.abort();
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [auth, keyId, protocol, errorsOnly, reloadTick, onForbidden]);

  const loadMore = useCallback(async () => {
    if (nextBefore === null || more) return;
    const gen = filterGenRef.current;
    loadMoreAbortRef.current?.abort();
    const ac = new AbortController();
    loadMoreAbortRef.current = ac;
    setMore(true);
    setErr(null);
    try {
      const qs = new URLSearchParams({
        limit: String(AUDIT_PAGE_SIZE),
        before: nextBefore,
      });
      if (keyId !== ALL_KEYS) qs.set("key_id", keyId);
      if (protocol !== ALL_PROTOCOLS) qs.set("protocol", protocol);
      if (errorsOnly) qs.set("errors_only", "1");
      const page = await getJson<ApiKeyMessageAuditPage>(
        auth,
        `/api/me/api-keys/messages?${qs.toString()}`,
        ac.signal,
      );
      if (filterGenRef.current !== gen || ac.signal.aborted) return;
      setEntries((prev) => [...prev, ...page.entries]);
      setNextBefore(page.next_before);
    } catch (e) {
      if (filterGenRef.current !== gen || ac.signal.aborted) return;
      setErr(apiErrorMessage(e, "加载更多审计失败"));
    } finally {
      if (loadMoreAbortRef.current === ac) loadMoreAbortRef.current = null;
      if (filterGenRef.current === gen) setMore(false);
    }
  }, [auth, keyId, protocol, errorsOnly, nextBefore, more]);

  const keyOptions = useMemo(
    () => [
      { value: ALL_KEYS, label: "全部密钥" },
      ...keys.map((k) => ({
        value: k.id,
        label: k.disabledAt ? `${k.label}(已停用)` : k.label,
      })),
    ],
    [keys],
  );

  if (hidden) {
    if (!forbiddenNotice) return null;
    return (
      <div className="min-w-0 px-5 py-4 md:px-7">
        <EmptyRow>当前账号权限暂不支持查看请求审计明细。</EmptyRow>
      </div>
    );
  }

  return (
    <div className="min-w-0 px-5 py-4 md:px-7" data-api-key-audit>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <Select
            aria-label="审计按密钥过滤"
            value={keyId}
            onValueChange={setKeyId}
            options={keyOptions}
            inputSize="sm"
            className="w-40"
          />
          <Select
            aria-label="审计按协议过滤"
            value={protocol}
            onValueChange={setProtocol}
            options={PROTOCOL_FILTER_OPTIONS}
            inputSize="sm"
            className="w-40"
          />
          <span className="flex items-center gap-2 text-caption text-muted">
            <Switch
              aria-label="只看失败"
              checked={errorsOnly}
              onCheckedChange={(on) => setErrorsOnly(on === true)}
            />
            只看失败
          </span>
        </div>
        <span className="text-caption text-faint">
          展示每条外部 API 请求的协议、延迟与最后一条用户输入
        </span>
      </div>

      {loading ? (
        <div className="space-y-2">
          {["a1", "a2", "a3"].map((id) => (
            <Skeleton key={id} className="h-[52px] rounded-xl" />
          ))}
        </div>
      ) : err ? (
        <div>
          <Alert tone="danger" className="text-meta">
            {err}
          </Alert>
          <Button
            size="sm"
            variant="secondary"
            className="mt-2"
            onClick={() => setReloadTick((t) => t + 1)}
          >
            重试
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <EmptyRow>
          {errorsOnly
            ? "当前筛选下没有失败请求。关闭「只看失败」可查看全部请求。"
            : "暂无审计记录。经 API Key 发起一次请求后，这里会出现它的协议、延迟、输入与结果。"}
        </EmptyRow>
      ) : (
        <>
          <TableShell caption="外部 API 请求审计" minWidth="48rem" maxHeight="32rem">
            <thead className={THEAD_CLS}>
              <tr>
                <th className="px-3 py-2">时间</th>
                <th className="px-3 py-2">密钥</th>
                <th className="px-3 py-2">协议</th>
                <th className="px-3 py-2">模型</th>
                <th className="px-3 py-2">档位</th>
                <th className="px-3 py-2">状态</th>
                <th className="px-3 py-2 text-right">总耗时 / 首字延迟</th>
                <th className="px-3 py-2">用户消息</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <AuditRow key={e.id} entry={e} keys={keys} />
              ))}
            </tbody>
          </TableShell>
          <div className="flex flex-wrap items-center gap-2 pt-2">
            {nextBefore !== null ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={more}
                onClick={() => void loadMore()}
                data-testid="audit-load-more"
              >
                {more ? "加载中…" : "加载更多"}
              </Button>
            ) : (
              <span className="text-caption text-faint">已到底</span>
            )}
            <span className="text-caption text-faint tabular-nums">已显示 {entries.length} 条</span>
          </div>
        </>
      )}
    </div>
  );
}

function AuditRow({ entry, keys }: { entry: ApiKeyMessageAuditEntry; keys: ApiKeySummary[] }) {
  const [open, setOpen] = useState(false);
  const msg = entry.last_user_message ?? "";
  const long = msg.length > AUDIT_MESSAGE_PREVIEW_CHARS;
  const label = keys.find((k) => k.id === entry.api_key_id)?.label ?? "(已撤销)";
  const status = requestStatus(entry.status, entry.terminal_code);
  return (
    <tr className="border-t border-border align-top">
      <td className="whitespace-nowrap px-3 py-2 tabular-nums text-muted">
        {shortTime(entry.created_at)}
      </td>
      <td className="max-w-[8rem] truncate px-3 py-2 text-fg">{label}</td>
      <td className="whitespace-nowrap px-3 py-2">
        <ProtocolBadge protocol={entry.protocol} />
      </td>
      <td className="whitespace-nowrap px-3 py-2 font-mono text-fg">{entry.model}</td>
      <td className="whitespace-nowrap px-3 py-2 text-muted">
        {effortLabel(entry.effort, entry.effort_source)}
      </td>
      <td className="px-3 py-2">
        <StatusChip status={entry.status} code={entry.terminal_code} />
      </td>
      <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-muted">
        <div>{durationLabel(entry.duration_ms)}</div>
        {entry.ttft_ms !== null && entry.ttft_ms !== undefined && (
          <div className="text-caption text-faint" data-testid="audit-ttft">
            TTFT {durationLabel(entry.ttft_ms)}
          </div>
        )}
      </td>
      <td className="px-3 py-2">
        {msg === "" ? (
          <span className="text-faint">—</span>
        ) : (
          <pre
            className="max-w-[22rem] whitespace-pre-wrap break-words font-sans text-meta text-fg"
            data-testid="audit-message"
          >
            {open || !long ? msg : `${msg.slice(0, AUDIT_MESSAGE_PREVIEW_CHARS)}…`}
          </pre>
        )}
        {long && (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            className="mt-1 rounded px-1 text-caption text-accent underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            {open ? "收起" : "展开"}
          </button>
        )}
        {entry.last_user_message_truncated && (
          <span className="ml-1 text-caption text-faint">(服务端已截断)</span>
        )}
        {status.tone === "danger" && entry.error_message && (
          <p className="mt-1 text-caption text-danger" data-testid="audit-error">
            {userFacingError(entry.error_message, "请求未完成，请检查请求参数和访问权限。")}
          </p>
        )}
      </td>
    </tr>
  );
}

function ProtocolBadge({ protocol }: { protocol?: string | null }) {
  if (!protocol) return <span className="text-faint">—</span>;
  const meta = protocolMeta(protocol);
  return (
    <Badge tone={meta.tone} size="sm" className="whitespace-nowrap">
      {meta.shortLabel}
    </Badge>
  );
}

function requestStatus(status: string, code?: string | null) {
  const base = (status || "").toLowerCase();
  if (base === "success" || base === "ok") return { tone: "success", label: "成功" } as const;
  const value = code?.toLowerCase() || base;
  if ([base, value].some((item) => ["cancelled", "canceled", "user_cancelled"].includes(item))) {
    return { tone: "neutral", label: "已取消" } as const;
  }
  const reason = value !== "success" && value !== "ok" && Object.hasOwn(API_REQUEST_STATUS_LABEL, value) ? value : base;
  const label = Object.hasOwn(API_REQUEST_STATUS_LABEL, reason) ? API_REQUEST_STATUS_LABEL[reason] : "未完成";
  return { tone: "danger", label } as const;
}

function StatusChip({ status, code }: { status: string; code?: string | null }) {
  const { tone, label } = requestStatus(status, code);
  return <Badge tone={tone} size="sm" className="whitespace-nowrap">{label}</Badge>;
}

function KeyStatus({ revoked, disabled }: { revoked: boolean; disabled: boolean }) {
  if (revoked) {
    return (
      <Badge tone="neutral" size="sm" className="whitespace-nowrap">
        已撤销
      </Badge>
    );
  }
  if (disabled) {
    return (
      <Badge tone="warning" size="sm" className="whitespace-nowrap">
        已禁用
      </Badge>
    );
  }
  return (
    <Badge tone="success" size="sm" className="whitespace-nowrap">
      启用中
    </Badge>
  );
}

function SubHeading({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-5 pb-2 text-caption font-semibold uppercase tracking-wider text-faint">
      {children}
    </div>
  );
}

function EmptyRow({ children }: { children: React.ReactNode }) {
  return (
    <div className="oc-surface-recessed rounded-xl px-4 py-5 text-center text-meta text-faint">
      {children}
    </div>
  );
}

const THEAD_CLS =
  "sticky top-0 z-10 bg-bg/95 text-caption font-medium uppercase tracking-wide text-faint [&_th]:whitespace-nowrap";

function TableShell({
  caption,
  minWidth,
  maxHeight,
  children,
}: {
  caption: string;
  minWidth: string;
  maxHeight?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className="oc-surface-card overflow-auto rounded-xl"
      style={maxHeight ? { maxHeight } : undefined}
    >
      <table
        className="w-full text-left text-meta [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-hover/60"
        style={{ minWidth }}
      >
        <caption className="sr-only">{caption}</caption>
        {children}
      </table>
    </div>
  );
}
