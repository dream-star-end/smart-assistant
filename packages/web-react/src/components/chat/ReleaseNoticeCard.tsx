import { useEffect, useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { readReleaseNotices, type ReleaseNotice } from "../../lib/api/releaseNotices";
import type { AuthSession } from "../../lib/types";

const phases: Record<string, string> = {
  "pr-registered": "等待合并", "pr-auto-merged": "已合并", "pr-promoted": "已进入发布队列",
  "pr-automerge-relocked": "已更新待合并版本", "pr-coalesced": "已合并重复登记",
  registered: "等待发布", satisfied: "主服务已切换，探针通过", failed: "发布未完成",
  "train-started": "正在构建和检查，尚未切换",
  "train-deferred": "切换条件暂未满足，仍在队列中",
  "blocked:host-budget": "等待宿主释放构建资源",
  "blocked:test-batch": "等待开发测试批次结束",
  "blocked:test-mutex": "等待测试释放互斥锁",
  "blocked:build-disk": "构建磁盘空间不足",
  "blocked:strict-journal": "等待账务记录核对完成",
  "blocked:strict-binding": "远端任务绑定待核实，发布仍在排队",
  "blocked:draining": "等待在途请求完成",
  "blocked:recovery-lock": "发布队列因回滚保护锁暂停，待核验恢复",
  "blocked:unverified": "正在核实发布条件",
  "ci-failed": "代码检查未通过", blocked: "发布暂缓", cancelled: "已取消", "pr-cancelled": "已取消",
  "recovery-opened": "发布服务正在排查", "recovery-started": "发布服务正在恢复",
  "escalation-receipt": "已交由负责人处理", "recovery-closed": "发布服务已恢复",
  busy: "等待回调条件就绪", "retry-pending": "已安排重新通知会话", accepted: "会话已收到回调",
  fallback: "会话未接单，转交工单中", expired: "原指令已失效",
};

const waits = {
  runtime_handoff: "等待运行环境切换，现有任务继续执行",
  verify_capacity: "等待验收名额",
  verify_transition: "等待下一批发布切换",
  no_transport: "等待会话连接恢复",
  awaiting_start: "回调已排队，等待确认启动",
};

function describe(n: ReleaseNotice) {
  if (n.phase === "feature") {
    const generation = n.generation == null || (n.code !== "absent" && n.activation === "unverified")
      ? "" : " · 第" + n.generation + "代";
    const scope = (n.feature ?? "变更") + "（范围：" + (n.scope ?? "未核实") + generation + "）";
    if (n.code === "absent") return scope + "代码覆盖已撤回，激活与验收未核实";
    if (n.activation === "disabled") return scope + "已撤回（开关关闭）";
    if (n.activation === "reverted") return scope + "已撤回（反向变更）";
    if (n.code !== "contained" || n.activation !== "active") return scope + "激活与验收未核实";
    return scope + "已激活，" + (n.acceptance === "passed" ? "验收通过" :
      n.acceptance === "failed" ? "验收未通过" : "验收未核实");
  }
  if (n.phase === "busy" && n.wait && Object.hasOwn(waits, n.wait)) return waits[n.wait];
  if (n.phase === "satisfied" && n.policy === "verify") return "主服务已切换，待确认运行版本和业务效果";
  return Object.hasOwn(phases, n.phase) ? phases[n.phase]! : "状态已更新";
}

const receiptPhases = new Set(["busy", "retry-pending", "accepted", "fallback", "expired"]);

// Delivery order is not proof order. Only the current ride can own the
// headline; a late receipt or another scope cannot erase a withdrawal.
function featureHeadline(rows: ReleaseNotice[], progress?: ReleaseNotice) {
  const id = progress?.id ?? rows.find(n => n.phase === "feature")?.id;
  const effects = rows.filter(n => n.phase === "feature" && n.id === id &&
    (!progress || (n.revision > progress.revision && n.sha === progress.sha)) &&
    n.feature && n.scope && Number.isSafeInteger(n.version) && Number.isSafeInteger(n.generation) &&
    Number.isSafeInteger(n.seq));
  const version = Math.max(...effects.map(n => n.version!));
  const current = new Map<string, ReleaseNotice>();
  for (const effect of effects) {
    if (effect.version !== version) continue;
    const key = JSON.stringify([effect.feature, effect.scope]);
    const prior = current.get(key);
    if (!prior || prior.seq! < effect.seq!) current.set(key, effect);
  }
  const latest = [...current.values()];
  const revoked = latest.filter(n => n.code === "absent" || n.activation === "disabled" || n.activation === "reverted");
  const scoped = latest.filter(n => n.source !== "git");
  const selected = revoked.length ? revoked : scoped.length ? scoped : latest;
  if (!selected[0]) return null;
  const summary = selected.slice(0, 2).map(describe).join("；");
  const more = selected.length > 2 ? "（共 " + selected.length + " 个范围）" : "";
  return { latest: selected[0], summary: summary + more };
}

// A late callback for an older delivery belongs in history, not in the
// headline of the latest release. A new registration or relock resets it.
function headline(newest: ReleaseNotice[]) {
  const progress = newest.find(row => row.phase !== "feature" && !receiptPhases.has(row.phase));
  const feature = featureHeadline(newest, progress);
  if (feature) return feature;
  const latest = progress ? newest.find(row => row.id === progress.id && row.phase !== "feature") : newest[0];
  if (!latest) return null;
  let summary = describe(latest);
  if (progress && receiptPhases.has(latest.phase)) {
    if (progress.phase === "satisfied" && latest.policy === "verify" && latest.phase === "busy") {
      summary = "主服务已切换 · " + (latest.wait ? describe(latest) : "等待新版本生效或会话空闲");
      return { latest: progress, summary };
    } else if (progress.phase === "satisfied" && latest.policy === "verify" && latest.phase === "accepted") {
      summary = "主服务已切换 · 验收回调已送达";
    } else if (["satisfied", "failed", "ci-failed"].includes(progress.phase)) {
      summary = [phases[progress.phase], summary].join(" · ");
    } else {
      // A queued check may have been superseded by a relock on this ride.
      return { latest: progress, summary: describe(progress) };
    }
  }
  return { latest, summary };
}

function Feed({ auth, scope }: { auth: AuthSession; scope: string }) {
  const [rows, setRows] = useState<ReleaseNotice[]>([]);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    const { epoch } = auth.snapshot();
    let after = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;
    const current = () => !stopped && auth.snapshot().epoch === epoch;
    async function refresh() {
      clearTimeout(timer);
      if (!current() || document.hidden || request) return;
      const controller = new AbortController();
      request = controller;
      let delay = 600;
      const timeout = setTimeout(() => controller.abort(), 12000);
      try {
        const page = await readReleaseNotices(auth, scope, after, controller.signal);
        if (!current() || request !== controller) return;
        if (page === null) { stopped = true; setRows([]); return; }
        setOffline(false);
        const fresh = page.filter((row) => row.revision > after).sort((a, b) => a.revision - b.revision);
        if (fresh.length) {
          after = fresh[fresh.length - 1]!.revision;
          setRows((old) => [...new Map([...old, ...fresh].map((r) => [r.revision, r])).values()].slice(-50));
          if (page.length === 50) delay = 0;
        }
      } catch {
        if (current() && request === controller) setOffline(true);
        delay = 15000;
      } finally {
        clearTimeout(timeout);
        if (request === controller) {
          request = undefined;
          if (current() && !document.hidden) timer = setTimeout(refresh, delay);
        }
      }
    }
    function pause() { clearTimeout(timer); request?.abort(); request = undefined; }
    function visibility() { if (document.hidden) pause(); else void refresh(); }
    void refresh();
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      stopped = true;
      pause();
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [auth, scope]);

  const newest = rows.slice().reverse();
  const view = headline(newest);
  if (!view) return null;
  const { latest, summary } = view;
  return (
    <details className="oc-surface-card mx-3 mb-1 shrink-0 text-meta">
      <summary className="min-h-11 cursor-pointer px-3 py-3">
        <span className="font-medium">发布 · {latest.ticket ?? (latest.pr ? "PR #" + latest.pr : latest.sha)}</span>
        <span className="ml-2" aria-live="polite">{summary}{offline && " · 更新中断"}</span>
        <time className="ml-2 text-faint" dateTime={latest.recorded}>
          {new Date(latest.recorded).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
      </summary>
      <ol className="max-h-48 space-y-2 overflow-y-auto px-3 pb-3">
        {newest.map((row) => (
          <li key={row.revision} className="flex flex-wrap items-baseline gap-x-2">
            <time className="text-faint" dateTime={row.recorded}>{new Date(row.recorded).toLocaleString()}</time>
            <span>{row.ticket} {row.pr && "#" + row.pr} {row.sha?.slice(0, 7)}</span>
            <span>{describe(row)} {row.incident}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

export default function ReleaseNoticeCard(props: {
  auth: AuthSession; userId: string; session: string; agent: string; project: string;
}) {
  const generation = useAuthAccessGeneration(props.auth);
  const scope = new URLSearchParams({ session: props.session, agent: props.agent, project: props.project }).toString();
  return <Feed key={JSON.stringify([props.userId, generation, scope])} auth={props.auth} scope={scope} />;
}
