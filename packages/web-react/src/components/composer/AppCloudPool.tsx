import { useEffect, useRef, useState } from "react";
import { Button } from "../ui";
import { poolBrief, poolStates, poolTargets, readCloudPoolReport, type PoolReport, type PoolTarget } from "./cloudPoolReport";

type Props = { onDraft: (text: string) => void; onClose: () => void };
const colors = { passed: "text-success-fg", failed: "text-danger-fg", blocked: "text-warning-fg" };

function duration(ms: number) {
  return ms < 1000 ? ms + " 毫秒" : (ms / 1000).toFixed(1) + " 秒";
}

function Results({ report }: { report: PoolReport }) {
  return (
    <section aria-label="云测批次结果" className="grid min-w-0 gap-3 text-meta">
      <div className="flex flex-wrap items-center gap-2">
        <strong className={colors[report.state]}>批次{poolStates[report.state]}</strong>
        <span>并发上限 {report.parallel}</span>
        <span>总耗时 {duration(report.elapsedMs)}</span>
      </div>
      <dl className="grid grid-cols-3 gap-2">
        {(["passed", "failed", "blocked"] as const).map(key => (
          <div key={key} className="oc-surface-card p-2 text-center">
            <dt className="text-muted">{poolStates[key]}</dt>
            <dd className={"text-section font-medium " + colors[key]}>{report.counts[key]}</dd>
          </div>
        ))}
      </dl>
      {report.uncertain > 0
        ? <strong className="text-warning-fg">清理待核实 · {report.uncertain}</strong>
        : <p>没有待核实的清理项</p>}
      {report.rows.map(row => (
        <div key={row.slot} className="grid min-w-0 gap-1 border-t border-border pt-2">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="break-all font-mono">{row.slot}</span>
            <strong className={colors[row.state]}>{poolStates[row.state]}</strong>
          </div>
          <div className="flex flex-wrap gap-2 text-muted">
            <span>{row.kind}</span>
            {row.kvmActive && <span>报告记录：已使用 KVM 加速</span>}
            <span>{row.total ? "检查 " + row.passed + "/" + row.total : "无检查结果"}</span>
            <span>{duration(row.elapsedMs)}</span>
            <span>{row.clean ? "无需清理或已清理" : "清理未确认"}</span>
          </div>
          {row.state !== "passed" && <code className="break-all text-caption">{row.code}</code>}
        </div>
      ))}
    </section>
  );
}

export function AppCloudPool({ onDraft, onClose }: Props) {
  const [targets, setTargets] = useState<PoolTarget[]>(["phone"]);
  const [requireKvm, setRequireKvm] = useState(true);
  const [parallel, setParallel] = useState<1 | 2>(1);
  const [goal, setGoal] = useState("");
  const [report, setReport] = useState<PoolReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);

  function clear() {
    generation.current++;
    setLoading(false);
    setReport(undefined);
    setError(false);
  }

  async function importBatch(file: File) {
    clear();
    const owner = generation.current;
    setLoading(true);
    try {
      if (file.size > 256 * 1024) throw Error("size");
      const text = await file.text();
      if (owner === generation.current) setReport(readCloudPoolReport(text));
    } catch {
      if (owner === generation.current) setError(true);
    } finally {
      if (owner === generation.current) setLoading(false);
    }
  }

  return (
    <section className="grid min-w-0 gap-4 text-body" aria-label="设备池云测">
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-1 font-medium">运行目标 · 可多选</legend>
        <p className="text-meta text-muted">当前只选择目标，尚未连接或占用设备。Web 模拟浏览器视口，不是原生 App 测试。</p>
        <div className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3">
          {poolTargets.map(t => (
            <label key={t.id} className="oc-surface-card flex min-w-0 cursor-pointer items-center gap-2 p-3">
              <input type="checkbox" aria-label={t.label} checked={targets.includes(t.id)}
                onChange={() => {
                  if (t.id === "android-avd") setRequireKvm(true);
                  setTargets(prev => prev.includes(t.id) ? prev.filter(id => id !== t.id) : [...prev, t.id]);
                }} />
              <span className="grid min-w-0 gap-1">
                <span>{t.label}</span>
                <span className="text-caption text-muted">{t.detail}</span>
              </span>
            </label>
          ))}
        </div>
        {targets.includes("android-avd") && (
          <div className="grid gap-1 text-meta">
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={requireKvm} onChange={e => setRequireKvm(e.target.checked)} />
              要求 KVM 硬件加速
            </label>
            <p className="text-muted">{requireKvm
              ? "无法确认模拟器实际使用 KVM 时停止，不回退到软件模拟。"
              : "允许按节点已有配置运行，软件模拟可能超时。"}</p>
          </div>
        )}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="并发上限">
        <strong className="font-medium">同时运行</strong>
        {([1, 2] as const).map(n => (
          <Button key={n} type="button" aria-pressed={parallel === n}
            variant={parallel === n ? "primary" : "secondary"} onClick={() => setParallel(n)}>并发 {n}</Button>
        ))}
      </div>
      <label className="grid min-w-0 gap-2 font-medium">验证目标（可选）
        <textarea rows={2} maxLength={1500} value={goal} onChange={e => setGoal(e.target.value)}
          className="min-w-0 rounded-xl border border-border bg-surface p-3 font-normal text-fg focus-visible:ring-2 focus-visible:ring-ring"
          placeholder="例如：验证巡检草稿保存、刷新和重新打开" />
      </label>
      <p className="text-meta text-muted">只使用已授权的自有隔离节点。模拟器安装需另行授权，专属设备只核验前台。发送草稿后才开始检查资源。</p>
      <Button type="button" className="justify-self-start" disabled={!targets.length}
        onClick={() => { onDraft(poolBrief(targets, parallel, goal, requireKvm)); onClose(); }}>生成云测任务</Button>

      <div className="oc-surface-recessed grid min-w-0 gap-3 rounded-xl p-3 text-meta">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>查看已有批次</strong>
          {(report || loading || error) && <Button type="button" variant="secondary" onClick={clear}>移除报告</Button>}
        </div>
        <p className="text-muted">报告仅在本机读取，不写入草稿。批次记录不表示设备当前在线。</p>
        <input aria-label="导入云测报告" type="file" accept=".json" className="min-w-0 max-w-full"
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importBatch(file); }} />
        {loading && <p role="status">正在读取报告…</p>}
        {error && <p role="alert">无法核实批次结果。请检查文件内容，选择不超过 256 KB 的设备池报告。</p>}
        {report && <Results report={report} />}
      </div>
    </section>
  );
}
