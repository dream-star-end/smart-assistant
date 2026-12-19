import type { HostMoveDrill } from "@openclaude/protocol/selfhostGovernance";
import { Download, FlaskConical, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Button, Card } from "../../../components/ui";
import { getHostMoveDrill, startHostMoveDrill } from "../../../lib/api/governanceApi";
import { ApiError } from "../../../lib/api/http";
import { adminSession } from "../../auth";
import { download } from "./download";

const states: Record<HostMoveDrill["state"], string> = {
  unconfigured: "未配置", idle: "待演练", starting: "准备中", running: "演练中",
  passed: "合成演练通过", failed: "演练未通过", interrupted: "演练中断",
};
const phases: Record<HostMoveDrill["phase"], string> = {
  none: "", precheck: "检查资源", isolation: "建立隔离环境", transfer: "传输合成样本",
  restore: "恢复与核对", cleanup: "清理临时资源", complete: "已完成",
};
const reasons: Record<NonNullable<HostMoveDrill["reason"]>, string> = {
  policy: "请核对主机配对与演练策略。",
  resources: "可用资源不足或当前不适合演练。请避开备份时段，稍后再试。",
  isolation: "隔离条件未通过。请核对网络、存储和进程限制。",
  transfer: "合成样本传输未完成，请核对两机连接。",
  restore: "恢复或核对未通过，请查看宿主演练记录。",
  cleanup: "尚未确认清理完成，请先检查临时资源与原有服务。",
  interrupted: "请先核对原有服务和隔离环境是否已清理，再决定是否重试。",
  internal: "请查看宿主演练记录，确认故障原因与清理结果。",
};

function gb(bytes: number) {
  return bytes > 0 && bytes < 1e6 ? "< 0.001 GB" : `${(bytes / 1e9).toFixed(3)} GB`;
}

function Capacity({ data }: { data: NonNullable<HostMoveDrill["capacity"]> }) {
  return (
    <section className="space-y-1 border-t border-border pt-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="font-medium text-fg">个人版 R2 全库备份</h3>
        <span className="text-meta">估算于 {new Date(data.measuredAt).toLocaleString("zh-CN", { hour12: false })}</span>
      </div>
      <p className="tabular-nums">
        已用 {gb(data.usedBytes)}，上限 {gb(data.capBytes)}，新旧两代共存预计需要 {gb(data.coexistBytes)}。
        {data.shortfallBytes > 0
          ? <strong className="text-fg">还缺 {gb(data.shortfallBytes)}，请先确认额外容量，不要删除旧备份。</strong>
          : "估算容量足够，仍需验证完整备份。"}
      </p>
    </section>
  );
}

function DrillResult({ data }: { data: HostMoveDrill }) {
  const { runRelease, evidence, state, updatedAt } = data;
  const stale = runRelease !== null && runRelease !== data.release;
  return (
    <>
      {state === "unconfigured" && (
        <p>请先在宿主机登记指定 PG 主机并启用隔离策略。此页面不接收地址、口令或私钥。</p>
      )}
      {runRelease && updatedAt && (
        <div className="space-y-1 border-t border-border pt-3">
          <p className="text-meta">
            演练版本 {runRelease.slice(0, 9)} · {new Date(updatedAt).toLocaleString("zh-CN", { hour12: false })} 更新
          </p>
          {stale && <p className="text-fg">当前版本已变为 {data.release.slice(0, 9)}，此记录不能验证当前版本，请重新演练。</p>}
          {(state === "starting" || state === "running") && (
            <p>正在{phases[data.phase] || "准备演练"}。可离开页面，稍后刷新状态查看结果。</p>
          )}
          {data.reason && <p className="text-fg">{reasons[data.reason]}</p>}
          {state === "passed" && evidence && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-fg">
                  {evidence.profiles} 种配置共 {evidence.cases} 案，逐案核对 {evidence.volumes} 个卷目录。
                  两版各检出 {evidence.missed} 次漏触发，均已阻止接管。
                </p>
                <p className="text-meta">
                  峰值 {evidence.peakMiB} MiB · {evidence.peakTasks} 个任务 · 无内存溢出 · 原服务稳定 · 临时环境已清理
                </p>
              </div>
              <Button size="sm" onClick={() => download(data)}>
                <Download size={14} />{stale ? "下载历史演练报告" : "下载演练报告"}
              </Button>
            </div>
          )}
        </div>
      )}
      {data.capacity ? <Capacity data={data.capacity} /> : (
        <p className="text-meta">暂无个人版 R2 容量估算，演练开始时只读检查一次。</p>
      )}
    </>
  );
}

type Action = "read" | "start";

export function DrillPanel() {
  const request = useRef<AbortController | null>(null);
  const [drill, setDrill] = useState<HostMoveDrill | null>(null);
  const [pending, setPending] = useState<Action | null>("read");
  const [error, setError] = useState("");
  const [reused, setReused] = useState(false);
  const load = useCallback(async (action: Action, previous?: string | null) => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(action);
    setError("");
    setReused(false);
    setDrill(null);
    try {
      const run = action === "read" ? getHostMoveDrill : startHostMoveDrill;
      const data = await run(adminSession, controller.signal);
      if (request.current !== controller) return;
      if (data?.domain !== "oc-v5-drill/v1" || data.synthetic !== true || data.canCutover !== false
        || !Object.hasOwn(states, data.state) || (data.state === "passed" && !data.evidence)) throw new Error();
      setDrill(data);
      setReused(action === "start" && !!previous && data.runId === previous);
    } catch (err) {
      if (request.current !== controller) return;
      setError(err instanceof ApiError && err.status === 429
        ? "操作过于频繁，请稍后刷新状态。"
        : action === "start" ? "尚未确认演练是否开始，请先刷新状态，不要重复提交。" : "暂时无法读取演练状态，请稍后刷新。");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(null);
      }
    }
  }, []);

  useEffect(() => {
    // Do not spend the short GET rate limit on a discarded StrictMode mount.
    const id = window.setTimeout(() => void load("read"), 0);
    return () => {
      window.clearTimeout(id);
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  const active = drill?.state === "starting" || drill?.state === "running";
  const historical = drill?.state === "passed" && drill.runRelease !== drill.release;
  const tone = historical || drill?.reason ? "warning" : drill?.state === "passed" ? "success" : "neutral";

  return (
    <Card className="min-w-0 space-y-3 p-4 text-body leading-relaxed text-muted sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-title font-semibold text-fg">异机隔离演练</h2>
          <output>
            {drill && <Badge tone={tone}>{historical ? "历史记录" : states[drill.state]}</Badge>}
            {pending && (pending === "start" ? "正在提交…" : "正在读取…")}
          </output>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="ghost" loading={pending === "read"} disabled={!!pending} onClick={() => void load("read")}>
            {pending !== "read" && <RefreshCw size={14} />}刷新状态
          </Button>
          <Button size="sm" disabled={!!pending || !drill?.configured || active} loading={pending === "start"}
            onClick={() => void load("start", drill?.runId)}>
            {pending !== "start" && <FlaskConical size={14} />}一键隔离演练
          </Button>
        </div>
      </div>
      <p>在已配对的 PG 主机上，用合成数据分别验证个人版和商业版的正常恢复、定时任务漏触发拦截。不传真实用户数据，演练通过也不代表可以接管。</p>
      <details className="text-meta">
        <summary className="cursor-pointer">资源上限与防重复策略 · 20 分钟内不重复启动</summary>
        <p className="mt-1">隔离环境限 1.5 核、内存 3 GiB、禁用交换空间、128 个任务、独立磁盘 14 GiB。读写分别限 24 / 12 MB/s，最长运行 15 分钟。</p>
      </details>
      {error && <p role="alert" className="text-fg">{error}</p>}
      {reused && <p className="text-fg">已返回上一次演练记录，未重复启动。</p>}
      {drill && <DrillResult data={drill} />}
    </Card>
  );
}
