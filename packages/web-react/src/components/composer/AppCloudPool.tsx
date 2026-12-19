import { useEffect, useId, useRef, useState } from "react";
import { visualSummary } from "./visualReport";
import { Button } from "../ui";
import { poolBrief, poolStates, poolTargets, readCloudPoolReport, type PoolMode, type PoolReport, type PoolTarget } from "./cloudPoolReport";

type Props = { onDraft: (text: string) => void; onClose: () => void };
const colors = { passed: "text-success-fg", failed: "text-danger-fg", blocked: "text-warning-fg" };
const liveOptions = [
  { id: "watch", label: "只看画面", detail: "仅查看实时画面，不授予操作权限。" },
  { id: "manual", label: "手动触控", detail: "另行授权后，在串流页接管点按、滑动与返回。" },
  { id: "explore", label: "自主探索", detail: "AI 提议允许点击的按钮和检查目标，你确认后，测试器按当前界面选路，最多 12 次点击。" },
  { id: "ai", label: "AI 操作", detail: "会话 AI 生成计划。先核对动作和摘要，再由你在串流页点击执行一次。" },
] as const;

function duration(ms: number) {
  return ms < 1000 ? ms + " 毫秒" : (ms / 1000).toFixed(1) + " 秒";
}

function streamHelp(code: string) {
  switch (code) {
    case "stream_focus_lost":
      return <span className="text-muted">无法确认目标应用仍在前台，串流已停止。请核对应用状态。</span>;
    case "stream_stalled":
    case "sdk_stalled":
      return <span className="text-muted">没有收到可确认的画面。请检查模拟器绘制状态与节点负载。</span>;
    default:
      return null;
  }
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
        ? <div className="grid gap-1 text-warning-fg">
            <strong>清理待核实 · {report.uncertain}</strong>
            <span>保持相关槽位隔离。请先人工核查进程、监听和临时目录，再按本次代际恢复。</span>
          </div>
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
            {row.stream !== undefined && <span>{row.stream ? "串流首帧已核实" : "串流首帧未核实"}</span>}
            {row.autopilot !== undefined && <span>{row.autopilot ? "AI 目标断言通过" : "AI 目标未核实"}</span>}
            {row.interaction !== undefined && <span>{row.interaction ? "会话正常结束" : "会话异常结束"}</span>}
            {row.exploration && <span>探索 {row.exploration.states} 个界面状态 · {row.exploration.steps}/{row.exploration.limit} 步 · 命中 {row.exploration.reached}/{row.exploration.targets} 个目标</span>}
            <span>{row.total ? "检查 " + row.passed + "/" + row.total : "无检查结果"}</span>
            <span>{duration(row.elapsedMs)}</span>
            <span>{row.clean ? "无需清理或已清理" : "清理未确认"}</span>
          </div>
          {row.state !== "passed" && <code className="break-all text-caption">{row.code}</code>}
          {row.state !== "passed" && row.kind === "Android AVD" && streamHelp(row.code)}
          {row.cleanupHint && <span className="text-warning-fg">待核查：{row.cleanupHint}</span>}
        </div>
      ))}
    </section>
  );
}

export function AppCloudPool({ onDraft, onClose }: Props) {
  const [targets, setTargets] = useState<PoolTarget[]>(["phone"]);
  const [requireKvm, setRequireKvm] = useState(true);
  const [parallel, setParallel] = useState<1 | 2>(1);
  const [mode, setMode] = useState<PoolMode>("batch");
  const modeGroup = useId();
  const live = mode !== "batch";
  const [visual, setVisual] = useState(false);
  const [rtc, setRtc] = useState(false);
  const exclusive = live || visual;
  const selected: PoolTarget[] = exclusive ? ["android-avd"] : targets;
  const concurrency = exclusive ? 1 : parallel;
  const [framePreference, setFast] = useState<boolean | null>(null);
  const fast = framePreference ?? rtc;
  const needsGoal = mode === "ai" || mode === "explore";
  const [goal, setGoal] = useState("");
  const [report, setReport] = useState<PoolReport>();
  const [vision, setVision] = useState<ReturnType<typeof visualSummary>>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);

  function clear() {
    generation.current++;
    setLoading(false);
    setReport(undefined);
    setVision(undefined);
    setError(false);
  }

  async function importBatch(file: File) {
    clear();
    const owner = generation.current;
    setLoading(true);
    try {
      if (file.size > 256 * 1024) throw Error("size");
      const text = await file.text();
      if (owner !== generation.current) return;
      const value: unknown = JSON.parse(text);
      if (value && typeof value === "object" && "schema" in value && value.schema === "clarvy.visual/1")
        setVision(visualSummary(value));
      else setReport(readCloudPoolReport(text));
    } catch {
      if (owner === generation.current) setError(true);
    } finally {
      if (owner === generation.current) setLoading(false);
    }
  }

  return (
    <section className="grid min-w-0 gap-4 text-body" aria-label="设备池云测">
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-1 font-medium">{exclusive ? "运行目标 · 独占模拟器" : "运行目标 · 可多选"}</legend>
        <p className="text-meta text-muted">当前只选择目标，尚未连接或占用设备。Web 模拟浏览器视口，不是原生 App 测试。</p>
        <div className="grid min-w-0 grid-cols-2 gap-2 sm:grid-cols-3">
          {poolTargets.map(t => (
            <label key={t.id} className="oc-surface-card flex min-w-0 cursor-pointer items-center gap-2 p-3">
              <input type="checkbox" aria-label={t.label} checked={selected.includes(t.id)}
                disabled={exclusive && t.id !== "android-avd"}
                onChange={() => {
                  if (t.id === "android-avd") { setRequireKvm(true); setMode("batch"); setVisual(false); setRtc(false); setFast(null); }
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
              <input type="checkbox" checked={exclusive || requireKvm} disabled={exclusive} onChange={e => setRequireKvm(e.target.checked)} />
              要求 KVM 硬件加速
            </label>
            <p className="text-muted">{exclusive || requireKvm
              ? "无法确认模拟器实际使用 KVM 时停止，不回退到软件模拟。"
              : "允许按节点已有配置运行，软件模拟可能超时。"}</p>
            <label className="mt-2 flex items-center gap-2 font-medium">
              <input type="checkbox" checked={live} onChange={e => setMode(e.target.checked ? "watch" : "batch")} />
              实时串流
            </label>
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={visual} onChange={e => setVisual(e.target.checked)} />
              AI 视觉回归
            </label>
            <p className="text-muted">串流或视觉回归独占一台模拟器。视觉检查只比较获准采集的原始截图。</p>
            {live && (
              <fieldset className="oc-surface-recessed grid min-w-0 gap-2 rounded-xl p-3">
                <legend className="font-medium">串流权限</legend>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={rtc} onChange={e => setRtc(e.target.checked)} />
                  WebRTC 视频
                </label>
                <p className="text-muted">直连观看，不能直连时返回原图。触控与测试需在原图模式启动。</p>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={fast} onChange={e => setFast(e.target.checked)} />
                  高帧率模式
                </label>
                <p className="text-muted">WebRTC 默认使用高帧率模式，需授权节点支持 SDK 取帧。上限 24 帧/秒，静止时自动降帧。关闭可减少节点负载。</p>
                <div className="flex flex-wrap gap-3">
                  {liveOptions.map(option => (
                    <label key={option.id} className="flex items-center gap-1">
                      <input type="radio" name={modeGroup} checked={mode === option.id} onChange={() => setMode(option.id)} />
                      {option.label}
                    </label>
                  ))}
                </div>
                <p className="text-muted">{liveOptions.find(option => option.id === mode)?.detail}</p>
              </fieldset>
            )}
          </div>
        )}
      </fieldset>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="并发上限">
        <strong className="font-medium">同时运行</strong>
        {([1, 2] as const).map(n => (
          <Button key={n} type="button" aria-pressed={concurrency === n} disabled={exclusive && n === 2}
            variant={concurrency === n ? "primary" : "secondary"} onClick={() => { if (!exclusive) setParallel(n); }}>并发 {n}</Button>
        ))}
      </div>
      <label className="grid min-w-0 gap-2 font-medium">{mode === "explore" ? "探索目标（必填）" : mode === "ai" ? "AI 操作目标（必填）" : "验证目标（可选）"}
        <textarea rows={2} maxLength={1500} required={needsGoal} value={goal} onChange={e => setGoal(e.target.value)}
          className="min-w-0 rounded-xl border border-border bg-surface p-3 font-normal text-fg focus-visible:ring-2 focus-visible:ring-ring"
          placeholder="例如：验证巡检草稿保存、刷新和重新打开" />
      </label>
      <p className="text-meta text-muted">只使用已授权的自有隔离节点。模拟器安装需另行授权，专属设备只核验前台。发送草稿后才开始检查资源。</p>
      <Button type="button" className="justify-self-start" disabled={!selected.length || (needsGoal && !goal.trim())}
        onClick={() => { onDraft(poolBrief(selected, concurrency, goal, exclusive || requireKvm, mode, live && fast, live && rtc, visual)); onClose(); }}>生成云测任务</Button>

      <div className="oc-surface-recessed grid min-w-0 gap-3 rounded-xl p-3 text-meta">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>查看已有批次</strong>
          {(report || vision || loading || error) && <Button type="button" variant="secondary" onClick={clear}>移除报告</Button>}
        </div>
        <p className="text-muted">报告仅在本机读取，不写入草稿。批次记录不表示设备当前在线。</p>
        <input aria-label="导入云测报告" type="file" accept=".json" className="min-w-0 max-w-full"
          onChange={e => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importBatch(file); }} />
        {loading && <p role="status">正在读取报告…</p>}
        {error && <p role="alert">无法核实批次结果。请检查文件内容，选择不超过 256 KB 的设备池或视觉回归报告。</p>}
        {report && <Results report={report} />}
        {vision && <section aria-label="视觉回归结果" className="grid gap-1">
          <strong className={vision.ok ? colors.passed : colors.failed}>{vision.fixed ? "视觉修复复验通过" : vision.ok ? "基准检查通过" : "视觉差异已复现"}</strong>
          {vision.attempts.map((attempt, i) => <span key={i}>
            {i ? "修复候选 " + i : "原始版本"} · {attempt.passed}/{attempt.total} 个区域通过 · 两次结果一致
          </span>)}
        </section>}
      </div>
    </section>
  );
}
