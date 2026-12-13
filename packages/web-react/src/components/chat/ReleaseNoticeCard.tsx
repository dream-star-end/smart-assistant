import { useEffect, useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { readReleaseNotices, type ReleaseNotice } from "../../lib/api/releaseNotices";
import type { AuthSession } from "../../lib/types";

const phases: Record<string, string> = {
  "pr-registered": "等待合并", "pr-auto-merged": "已合并", "pr-promoted": "已进入发布队列",
  "pr-automerge-relocked": "已更新待合并版本", "pr-coalesced": "已合并重复登记",
  registered: "等待发布", satisfied: "已上线，探针通过", failed: "发布未完成",
  "ci-failed": "代码检查未通过", blocked: "发布暂缓", cancelled: "已取消", "pr-cancelled": "已取消",
  "recovery-opened": "发布服务正在排查", "recovery-started": "发布服务正在恢复",
  "escalation-receipt": "已交由负责人处理", "recovery-closed": "发布服务已恢复",
  busy: "等待本会话空闲", accepted: "会话已接单", fallback: "会话未接单，转交工单中", expired: "原指令已失效",
};

function describe(n: ReleaseNotice) {
  if (n.phase === "satisfied" && n.policy === "verify") return "已上线，待业务验证";
  return phases[n.phase] ?? "状态已更新";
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

  const latest = rows.at(-1);
  if (!latest) return null;
  const milestone = rows.slice().reverse().find((row) => row.id === latest.id && ["satisfied", "failed", "ci-failed"].includes(row.phase));
  const summary = milestone && ["busy", "accepted", "fallback"].includes(latest.phase)
    ? `${phases[milestone.phase]} · ${describe(latest)}` : describe(latest);
  return (
    <details className="oc-surface-card mx-3 mb-1 shrink-0 text-meta">
      <summary className="min-h-11 cursor-pointer px-3 py-3">
        <span className="font-medium">发布 · {latest.ticket ?? (latest.pr ? "PR #" + latest.pr : latest.sha)}</span>
        <span className="ml-2" aria-live="polite">{summary}{offline && " · 更新中断"}</span>
      </summary>
      <ol className="max-h-48 space-y-2 overflow-y-auto px-3 pb-3">
        {rows.slice().reverse().map((row) => (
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
