import { MemoryLearningOptions } from "./MemoryLearningOptions";
import { Archive, ChevronRight, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import {
  type AutoDreamFeatureView,
  extractAutoDreamFeature,
  extractPrefs,
} from "../../lib/modelPreferences";
import type {
  AuthSession,
  ContextHealthReport,
  ContextHygieneRunRecord,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import {
  Badge,
  Button,
  ListSkeleton,
  StatusDot,
  Switch,
  TimeAgo,
  useToast,
  useConfirm,
} from "../ui";

export { DeprecatedProjectMemoryDisclosure } from "./DeprecatedProjectMemoryDisclosure";

/** 自动新增记忆的保留天数（storage AUTO_MEMORY_TTL_DAYS）。 */
const AUTO_MEMORY_TTL_DAYS = 30;

// ── W2: 同页内共享真实自动整理开关态，避免状态卡写死「运行中」 ─────────────────
let sharedAutoDreamRunning: boolean | null = null;
const autoDreamStateListeners = new Set<() => void>();

function publishAutoDreamRunning(next: boolean | null): void {
  if (sharedAutoDreamRunning === next) return;
  sharedAutoDreamRunning = next;
  for (const listener of autoDreamStateListeners) listener();
}

function subscribeAutoDreamRunning(listener: () => void): () => void {
  autoDreamStateListeners.add(listener);
  return () => {
    autoDreamStateListeners.delete(listener);
  };
}

function getAutoDreamRunningSnapshot(): boolean | null {
  return sharedAutoDreamRunning;
}

/** 仅单测隔离用：重置共享自动整理运行态。 */
export function _resetAutoDreamRunningForTest(): void {
  publishAutoDreamRunning(null);
}

export type RestoreOutcomePayload = {
  ok?: boolean;
  restored?: unknown[];
  skipped?: unknown[];
  preservedEditedFiles?: string[];
};

function classifySkippedEntry(entry: unknown): "protected" | "corrupted" {
  const raw =
    typeof entry === "string"
      ? entry.trim()
      : entry && typeof entry === "object" && typeof (entry as { reason?: unknown }).reason === "string"
        ? String((entry as { reason: string }).reason).trim()
        : "";
  if (/(?:^|:)target_exists$/i.test(raw)) return "protected";
  return "corrupted";
}

/**
 * W2: 诚实分类撤销/恢复结果，严格区隔「安全保留（人工修改/已存在）」与「归档缺失或损坏」，绝不吞错伪报成功。
 */
export function formatRestoreOutcomeFeedback(
  settled: ReadonlyArray<PromiseSettledResult<RestoreOutcomePayload | null>>,
): { message: string; tone: "success" | "info" | "error"; changed: boolean } {
  let restoredCount = 0;
  let protectedCount = 0;
  let corruptedCount = 0;
  let failedCount = 0;

  for (const item of settled) {
    if (item.status === "rejected") {
      failedCount += 1;
      continue;
    }
    const val = item.value;
    if (!val) continue;
    if (val.ok === false) failedCount += 1;
    restoredCount += Array.isArray(val.restored) ? val.restored.length : 0;
    protectedCount += Array.isArray(val.preservedEditedFiles) ? val.preservedEditedFiles.length : 0;
    if (Array.isArray(val.skipped)) {
      for (const skippedEntry of val.skipped) {
        if (classifySkippedEntry(skippedEntry) === "protected") protectedCount += 1;
        else corruptedCount += 1;
      }
    }
  }

  if (restoredCount === 0) {
    if (corruptedCount > 0 && protectedCount > 0) {
      return {
        message: `恢复未成功：${corruptedCount} 项未能恢复（归档文件缺失或损坏），另有 ${protectedCount} 项因含人工修改或已存在而安全保留`,
        tone: "error",
        changed: false,
      };
    }
    if (corruptedCount > 0) {
      return {
        message: `恢复未成功：${corruptedCount} 项未能恢复（归档文件缺失或损坏）`,
        tone: "error",
        changed: false,
      };
    }
    if (protectedCount > 0 && failedCount === 0) {
      return {
        message: `恢复未成功：${protectedCount} 项因含人工修改或已存在而安全保留`,
        tone: "error",
        changed: false,
      };
    }
    return {
      message: "恢复未成功，请稍后重试",
      tone: "error",
      changed: false,
    };
  }

  const notes: string[] = [];
  if (protectedCount > 0) {
    notes.push(`另有 ${protectedCount} 项因含人工修改或已存在而安全保留`);
  }
  if (corruptedCount > 0) {
    notes.push(`另有 ${corruptedCount} 项未能恢复（归档文件缺失或损坏）`);
  }
  if (failedCount > 0) {
    notes.push("部分内容恢复失败，请稍后重试");
  }
  if (notes.length > 0) {
    return {
      message: `已恢复 ${restoredCount} 项，${notes.join("，")}`,
      tone: "info",
      changed: true,
    };
  }
  return {
    message: `已恢复原样（共恢复 ${restoredCount} 项）`,
    tone: "success",
    changed: true,
  };
}

function summarizeRecentAutoCare(
  report: ContextHealthReport,
  autoRunning: boolean | null,
  scope: "memory" | "all" = "all",
): string {
  const runs = report.recentRuns ?? [];
  const latestSemantic = runs.find((r) => typeof r.semanticSummary === "string" && r.semanticSummary.trim());
  if (latestSemantic?.semanticSummary) {
    return latestSemantic.semanticSummary.trim();
  }
  const mergedGroups = runs.reduce((sum, r) => sum + (r.mergedMemoryGroups ?? 0), 0);
  const archivedMemories = runs.reduce((sum, r) => sum + (r.expiredMemoriesArchived ?? 0), 0);
  const archivedSkills =
    scope === "memory" ? 0 : runs.reduce((sum, r) => sum + (r.coldSkillsArchived ?? 0), 0);
  const parts: string[] = [];
  if (mergedGroups > 0) parts.push(`合并了 ${mergedGroups} 组相似记忆`);
  if (archivedMemories > 0) parts.push(`收纳了 ${archivedMemories} 条过期记忆`);
  if (archivedSkills > 0) parts.push(`收纳了 ${archivedSkills} 个久未使用技能`);
  if (parts.length > 0) {
    return `近期后台已自动${parts.join("、")}，随时可在已收纳记录中恢复。`;
  }
  if (autoRunning === false) {
    return "自动整理当前已暂停，可在下方重新开启，或随时查看已收纳记录。";
  }
  return scope === "memory"
    ? "过期记忆与重复内容会自动收纳到记忆回收站，随时可恢复原样。"
    : "过期记忆、重复内容与久未使用的技能会自动收纳，你无需手动管理。";
}

function describeHygieneRun(run: ContextHygieneRunRecord, scope: "memory" | "all" = "all"): string {
  if (typeof run.semanticSummary === "string" && run.semanticSummary.trim()) {
    return run.semanticSummary.trim();
  }
  const parts: string[] = [];
  if ((run.mergedMemoryGroups ?? 0) > 0) {
    parts.push(`合并 ${run.mergedMemoryGroups} 组相似记忆`);
  }
  if (run.expiredMemoriesArchived > 0) {
    parts.push(`收纳 ${run.expiredMemoriesArchived} 条过期记忆`);
  }
  if (scope !== "memory" && run.coldSkillsArchived > 0) {
    parts.push(`收纳 ${run.coldSkillsArchived} 个久未使用技能`);
  }
  return parts.length > 0 ? parts.join(" · ") : "已自动检查，当前保持干净";
}

function healthMetrics(s: ContextHealthReport["summary"], memoryOnly: boolean, archiveTotal: number) {
  return [
    { label: "长期记忆", value: `${s.coreMemoryCount} 条`, sub: "对话中自动参考" },
    memoryOnly
      ? {
          label: "待整理记忆",
          value: `${(s.expiredMemoryCount ?? 0) + (s.oversizedMemoryCount ?? 0)} 条`,
          sub: "已过期或篇幅较长",
        }
      : { label: "已启用技能", value: `${s.activeSkillCount} 个`, sub: "按需自动调用" },
    {
      label: memoryOnly ? "已收纳记忆" : "已收纳记录",
      value: `${archiveTotal} ${memoryOnly ? "条" : "项"}`,
      sub: "随时可恢复原样",
    },
  ];
}

function AutoCareHeading({ memoryOnly, running }: { memoryOnly: boolean; running: boolean | null }) {
  const subject = memoryOnly ? "记忆" : "上下文";
  return (
    <h4 className="flex flex-wrap items-center gap-2 text-section font-semibold leading-5 tracking-tight text-fg">
      <StatusDot tone={running ? "success" : "neutral"} className="shrink-0" />
      <span>{subject}{running ? "自动保持干净" : "自动整理"}</span>
      {running !== null && (
        <Badge tone={running ? "success" : "neutral"} size="sm" className="oc-badge-craft">
          {running ? "运行中" : "已暂停"}
        </Badge>
      )}
    </h4>
  );
}

/**
 * OCV5-841: 「上下文自动整理」安心托管状态卡（Clarvy Atelier 暖色调）。
 * 状态徽标如实绑定真实自动整理开关态：开启且生效时显示「运行中」，关闭/暂停时显示「已暂停」。
 */
export function ContextHealthSummaryCard({
  report,
  autoEnabled,
  scope = "all",
  onOpenSlim,
  onOpenArchive,
}: {
  report: ContextHealthReport;
  /** 可选显式开关态；缺省时自动同步同页 AutoDreamToggleRow 的真实开关态。 */
  autoEnabled?: boolean | null;
  /** `memory` 时仅展示记忆指标，不混入技能计数。 */
  scope?: "memory" | "all";
  onOpenSlim: () => void;
  onOpenArchive: () => void;
}) {
  const sharedRunning = useSyncExternalStore(
    subscribeAutoDreamRunning,
    getAutoDreamRunningSnapshot,
    getAutoDreamRunningSnapshot,
  );
  const effectiveRunning = autoEnabled !== undefined ? autoEnabled : sharedRunning;

  const s = report.summary;
  const memoryOnly = scope === "memory";
  const archiveTotal = (s.archivedMemoryCount ?? 0) + (memoryOnly ? 0 : (s.archivedSkillCount ?? 0));
  const summaryLine = summarizeRecentAutoCare(report, effectiveRunning, scope);
  const metrics = healthMetrics(s, memoryOnly, archiveTotal);
  const isRunning = effectiveRunning === true;

  return (
    <section
      aria-label={memoryOnly ? "记忆自动整理状态" : "上下文自动整理状态"}
      data-testid="context-health-summary-card"
      className="oc-surface-card overflow-hidden rounded-xl"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              "oc-icon-badge mt-0.5 size-8 shrink-0 rounded-lg",
              isRunning && "oc-icon-badge-accent",
            )}
            aria-hidden="true"
          >
            <Sparkles size={15} strokeWidth={1.8} />
          </span>
          <div className="min-w-0">
            <AutoCareHeading memoryOnly={memoryOnly} running={effectiveRunning} />
            <p className="mt-1 max-w-[66ch] text-caption leading-relaxed text-muted">
              {summaryLine}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            className="oc-btn-tactile oc-btn-secondary-craft gap-1.5"
            onClick={onOpenArchive}
          >
            <Archive size={13} strokeWidth={1.8} aria-hidden="true" />
            {memoryOnly ? "已收纳记忆" : "查看已收纳记录"}
            {archiveTotal > 0 ? `（${archiveTotal}）` : ""}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="px-2 text-caption font-normal text-muted hover:text-fg"
            onClick={onOpenSlim}
          >
            手动整理
          </Button>
        </div>
      </div>

      <dl className="grid grid-cols-3 gap-px border-t border-border/80 bg-border/80">
        {metrics.map((item) => (
          <div key={item.label} className="flex flex-col gap-0.5 bg-surface px-3.5 py-2.5">
            <dt className="text-caption text-faint">{item.label}</dt>
            <dd className="text-section font-semibold tabular-nums tracking-tight text-fg">
              {item.value}
            </dd>
            <span className="text-caption text-faint">{item.sub}</span>
          </div>
        ))}
      </dl>
    </section>
  );
}

function useLearningPreferences(auth: AuthSession) {
  const [feature, setFeature] = useState<AutoDreamFeatureView | null>(null);
  const [enhanced, setEnhanced] = useState(false);
  const [prefsEnabled, setPrefsEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const applySnapshot = useCallback((snap: unknown) => {
    const parsed = extractAutoDreamFeature(snap);
    const prefs = extractPrefs(snap);
    const rawEnabled = prefs.auto_dream_enabled === true;
    const enabled = parsed?.legacy_enabled ?? parsed?.enabled ?? rawEnabled;
    setEnhanced(prefs.auto_dream_enhanced === true);
    setFeature(parsed);
    setPrefsEnabled(rawEnabled);
    publishAutoDreamRunning(enabled && parsed?.effective !== false);
    return { enabled, enhanced: prefs.auto_dream_enhanced === true };
  }, []);

  useEffect(() => {
    let alive = true;
    const epoch = auth.snapshot().epoch;
    const current = () => alive && auth.snapshot().epoch === epoch;
    setLoadFailed(false);
    api.getPreferences(auth)
      .then((snap) => {
        if (!current()) return;
        applySnapshot(snap);
        setLoaded(true);
      })
      .catch(() => {
        if (!current()) return;
        setFeature(null);
        setLoaded(true);
        setLoadFailed(true);
        publishAutoDreamRunning(null);
      });
    return () => { alive = false; };
  }, [auth, applySnapshot]);

  const on = feature ? (feature.legacy_enabled ?? feature.enabled) === true : prefsEnabled;
  const unavailable = Boolean(feature && !on && !(feature.eligible && feature.available));
  const unavailableReason =
    feature && !on && !feature.eligible
      ? "当前套餐暂未包含此功能，升级后即可开启。"
      : feature && !on && !feature.available
        ? "暂时无法自动记住新内容，仍可手动添加记忆。"
        : loadFailed
          ? "读取自动学习记忆状态失败，请稍后重试。"
          : null;
  const canEnhance = feature?.enhanced_available === true && on && feature.effective &&
    feature.optimizer_enabled !== true;
  return {
    feature, on, enhanced, canEnhance, unavailable, unavailableReason, loaded, loadFailed,
    applySnapshot, setEnhanced, setFeature,
  };
}

function useLearningControls(auth: AuthSession, onChanged: () => void) {
  const prefs = useLearningPreferences(auth);
  const { canEnhance, enhanced, unavailable, loadFailed, setEnhanced, setFeature, applySnapshot } = prefs;
  const [confirm, confirmEl] = useConfirm();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  const toggleEnhancement = async (checked: boolean) => {
    if (saving || (checked && !canEnhance)) return;
    const epoch = auth.snapshot().epoch;
    const current = () => live.current && auth.snapshot().epoch === epoch;
    if (checked && !await confirm({
      title: "开启增强整理？",
      body: "允许使用额外的 AI 服务整理已授权的记忆片段，计入现有用量。可随时关闭。",
      confirmText: "允许并开启",
      cancelText: "取消",
    })) return;
    if (!current()) return;
    setSaving(true);
    try {
      const snap = await api.patchPreferences(auth, checked
        ? { auto_dream_enhanced: true, auto_dream_enabled: true }
        : { auto_dream_enhanced: false });
      if (!current()) return;
      const enabled = extractPrefs(snap).auto_dream_enhanced === true;
      setEnhanced(enabled);
      setFeature(extractAutoDreamFeature(snap));
      if (enabled !== checked) {
        toast("增强整理设置未生效，请重新打开查看。", "error");
        return;
      }
      toast(checked ? "已开启增强整理" : "已关闭增强整理", "success");
      onChanged();
    } catch {
      if (current()) toast("这次没有保存成功，请稍后重试。", "error");
    } finally {
      if (current()) setSaving(false);
    }
  };

  const toggleLearning = async (checked: boolean) => {
    if (saving || unavailable || loadFailed) return;
    const epoch = auth.snapshot().epoch;
    const current = () => live.current && auth.snapshot().epoch === epoch;
    setSaving(true);
    try {
      const snap = await api.patchPreferences(auth, !checked && enhanced
        ? { auto_dream_enabled: false, auto_dream_enhanced: false } : { auto_dream_enabled: checked });
      if (!current()) return;
      const applied = applySnapshot(snap);
      if (applied.enabled !== checked || (!checked && applied.enhanced)) {
        toast("设置未生效，请重新查看。", "error");
        return;
      }
      toast(checked ? "已开启「自动记住新内容」" : "已关闭「自动记住新内容」", "success");
      onChanged();
    } catch {
      if (current()) toast(checked ? "开启失败" : "关闭失败", "error");
    } finally {
      if (current()) setSaving(false);
    }
  };

  return { prefs, saving, toggleLearning, toggleEnhancement, confirmEl };
}

/**
 * 只有打开设置时才加载偏好。关闭学习不会关闭自动参考；开启时后端互斥旧版全面优化。
 */
export function AutoDreamToggleRow({
  auth,
  agentId,
  recentHygieneRuns,
  scope = "all",
  onChanged,
}: {
  auth: AuthSession;
  agentId: string;
  recentHygieneRuns?: ContextHygieneRunRecord[];
  scope?: "memory" | "all";
  onChanged: () => void;
}) {
  const { prefs, saving, toggleLearning, toggleEnhancement, confirmEl } = useLearningControls(auth, onChanged);
  const { loaded, loadFailed, feature, on, enhanced, canEnhance, unavailable, unavailableReason } = prefs;
  if (!loaded) {
    return (
      <section
        aria-label="自动学习记忆"
        className="oc-surface-card overflow-hidden rounded-xl px-4 py-3.5"
      >
        <ListSkeleton rows={1} />
      </section>
    );
  }
  if (scope === "memory") {
    return (
      <>
        <MemoryLearningOptions
          on={on} enhanced={enhanced} feature={feature} ttlDays={AUTO_MEMORY_TTL_DAYS}
          busy={saving} unavailable={unavailableReason} failed={loadFailed}
          canEnhance={canEnhance} onLearning={toggleLearning} onEnhancement={toggleEnhancement}
        />
        {confirmEl}
      </>
    );
  }

  return (
    <section
      aria-label="自动学习记忆"
      data-testid="auto-dream-toggle-card"
      className="oc-surface-card overflow-hidden rounded-xl"
    >
      <div className="flex items-start justify-between gap-4 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              "oc-icon-badge mt-0.5 size-8 shrink-0 rounded-lg",
              on && "oc-icon-badge-accent",
            )}
            aria-hidden="true"
          >
            <Sparkles size={15} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-section font-semibold leading-5 tracking-tight text-fg">
                自动学习记忆
              </h4>
              <Badge
                tone={on ? "success" : "neutral"}
                size="sm"
                className="oc-badge-craft"
              >
                {on ? "已开启" : "已关闭"}
              </Badge>
            </div>
            <p className="mt-1 max-w-[68ch] text-body tabular-nums text-muted">
              {feature ? (
                <>
                  关闭后不再自动学习新记忆，不影响已有记忆。{feature.project_age_fallback
                    ? <>同一范围累计 {feature.min_new_sessions} 个新会话后分批整理，项目内容等待满 {feature.min_interval_hours} 小时也会排入整理。</>
                    : <>开启时每 {feature.min_interval_hours} 小时最多一次，累计 {feature.min_new_sessions} 个新会话后从近期对话提炼长期信息</>}
                  （只新增，不改、不删已有记忆，保留{" "}
                  {AUTO_MEMORY_TTL_DAYS} 天，按实际用量扣积分）。
                </>
              ) : (
                <>
                  开启后系统会定期从近期对话提炼长期信息（只新增，不改、不删已有记忆，保留{" "}
                  {AUTO_MEMORY_TTL_DAYS} 天）。
                </>
              )}
              过期记忆、重复内容与久未使用的技能会自动收纳到已收纳记录，随时可恢复原样。
            </p>
            {on && feature && !feature.effective && (
              <p className="mt-1.5 flex items-center gap-1.5 text-meta text-warning">
                <StatusDot tone="warning" />
                <span>当前暂不可用，整理已安全暂停。</span>
              </p>
            )}
            {unavailableReason && (
              <p className="mt-1.5 flex items-center gap-1.5 text-meta text-muted">
                <StatusDot tone="neutral" />
                <span>{unavailableReason}</span>
              </p>
            )}
          </div>
        </div>
        <Switch
          aria-label="自动学习记忆"
          className="mt-0.5 shrink-0"
          checked={on}
          disabled={saving || unavailable || loadFailed}
          onCheckedChange={toggleLearning}
        />
      </div>
      <MemoryCleanupTools auth={auth} agentId={agentId} recentHygieneRuns={recentHygieneRuns}
        scope={scope} onChanged={onChanged} />
      {confirmEl}
    </section>
  );
}

interface CleanupProps {
  auth: AuthSession;
  agentId: string;
  scope: "memory" | "all";
  recentHygieneRuns?: ContextHygieneRunRecord[];
  onChanged: () => void;
}

function useMemoryCleanup({ auth, agentId, scope, recentHygieneRuns, onChanged }: CleanupProps) {
  const toast = useToast();
  const [runningHygiene, setRunningHygiene] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [runs, setRuns] = useState<ContextHygieneRunRecord[] | null>(null);
  const [undoingBatch, setUndoingBatch] = useState<string | null>(null);
  useEffect(() => {
    if (!historyOpen || typeof api.getContextHygieneHistory !== "function") return;
    let alive = true;
    api
      .getContextHygieneHistory(auth, agentId, 10)
      .then((res) => {
        if (alive) setRuns(res.runs ?? []);
      })
      .catch(() => {
        if (alive) setRuns(recentHygieneRuns ?? []);
      });
    return () => {
      alive = false;
    };
  }, [historyOpen, auth, agentId, recentHygieneRuns]);

  const runHygieneNow = async () => {
    if (runningHygiene || typeof api.runContextHygiene !== "function") return;
    setRunningHygiene(true);
    try {
      // B2 安全边界：快捷按钮只执行纯可逆的过期记忆收纳，绝不触发不可逆永久裁剪。
      const res = await api.runContextHygiene(auth, agentId, {
        dryRun: false,
        archiveExpiredMemories: true,
        archiveColdSkills: false,
        pruneSkillHistory: false,
        decayArchival: false,
      });
      const r = res.run;
      const archived = r?.expiredMemoriesArchived ?? 0;
      const detail =
        archived > 0
          ? `已收纳 ${archived} 条过期记忆，随时可在「${scope === "memory" ? "记忆回收站" : "已收纳记录"}」中恢复原样`
          : "当前记忆很干净，无需额外收纳";
      toast(`整理完成：${detail}`, "success");
      onChanged();
    } catch (e) {
      toast(apiErrorMessage(e, "整理失败，请稍后重试", "toast"), "error");
    } finally {
      setRunningHygiene(false);
    }
  };

  const undoBatch = async (batchId: string) => {
    if (undoingBatch) return;
    setUndoingBatch(batchId);
    try {
      const tasks: Array<Promise<RestoreOutcomePayload | null>> = [];
      if (typeof api.restoreArchivedMemories === "function") {
        tasks.push(api.restoreArchivedMemories(auth, agentId, { batchId }));
      }
      if (scope !== "memory" && typeof api.restoreArchivedSkills === "function") {
        tasks.push(api.restoreArchivedSkills(auth, { batchId }));
      }
      if (tasks.length === 0) {
        toast("恢复未成功，请稍后重试", "error");
        return;
      }
      const settled = await Promise.allSettled(tasks);
      const outcome = formatRestoreOutcomeFeedback(settled);
      toast(outcome.message, outcome.tone);
      if (outcome.changed) onChanged();
    } finally {
      setUndoingBatch(null);
    }
  };

  const displayedRuns = runs ?? recentHygieneRuns ?? [];
  return { displayedRuns, runningHygiene, runHygieneNow, historyOpen, setHistoryOpen, undoBatch, undoingBatch };
}

/** 手动收纳不执行对话学习，不应让用户误以为可以手动触发付费整理。 */
export function MemoryCleanupTools(props: CleanupProps) {
  const { scope } = props;
  const { displayedRuns, runningHygiene, runHygieneNow, historyOpen, setHistoryOpen, undoBatch, undoingBatch } =
    useMemoryCleanup(props);
  return (
    <div className="border-t border-border/80">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <Button
          size="sm"
          variant="secondary"
          className="oc-btn-tactile oc-btn-secondary-craft min-h-9 max-sm:min-h-11 gap-1.5 px-2.5 text-caption"
          title={`仅收纳已过期记忆，随时可在「${scope === "memory" ? "记忆回收站" : "已收纳记录"}」中恢复原样`}
          loading={runningHygiene}
          disabled={runningHygiene}
          onClick={() => void runHygieneNow()}
        >
          <Sparkles size={12} strokeWidth={1.8} aria-hidden="true" />
          {scope === "memory" ? "收纳过期记忆" : "立即整理"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={historyOpen}
          className="min-h-11 gap-1 px-2 text-caption font-normal text-muted"
          onClick={() => setHistoryOpen((v) => !v)}
        >
          <ChevronRight
            size={12}
            aria-hidden="true"
            className={cn("transition-transform", historyOpen && "rotate-90")}
          />
          {scope === "memory" ? "收纳记录" : "最近整理记录"}
        </Button>
      </div>
      {historyOpen && (
        <div className="border-t border-border/80 bg-bg/40 px-4 py-3 text-caption">
          {displayedRuns.length === 0 ? (
            <p className="text-muted">还没有自动整理记录。</p>
          ) : (
            <ul className="space-y-2">
              {displayedRuns.slice(0, 5).map((run) => {
                const canUndo = Boolean(
                  run.batchId &&
                    (run.expiredMemoriesArchived > 0 ||
                      (scope !== "memory" && run.coldSkillsArchived > 0) ||
                      (run.mergedMemoryGroups ?? 0) > 0),
                );
                return (
                  <li
                    key={run.runId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface px-3 py-2"
                  >
                    <div className="min-w-0 flex-1 text-muted">
                      <span className="font-medium text-fg">
                        {run.mode === "manual" ? "手动触发" : "后台自动整理"}
                      </span>
                      {" · "}
                      <TimeAgo value={run.finishedAt} className="text-faint" />
                      {" · "}
                      <span>{describeHygieneRun(run, scope)}</span>
                    </div>
                    {canUndo && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 gap-1 px-2 text-caption text-accent"
                        loading={undoingBatch === run.batchId}
                        disabled={undoingBatch !== null}
                        onClick={() => void undoBatch(run.batchId!)}
                      >
                        <RotateCcw size={11} strokeWidth={1.8} aria-hidden="true" />
                        {scope === "memory" ? "撤销本次收纳" : "撤销本次自动整理"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
