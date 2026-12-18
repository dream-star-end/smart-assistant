import { useEffect, useRef, useState } from "react";
import { Button } from "../ui";
import { loopTargets, readLoopReport, testBrief, type LoopReport, type LoopTarget } from "./appLoopReport";

type Props = { onDraft: (text: string) => void; onClose: () => void };
const scope = {
  web: "静态页面 · 浏览器行为断言",
  android: "Gradle app · APK 构建、结构和单元测试",
  harmony: "Stage 工程 · 仅构建与 HAP 结构检查，未验证功能或设备",
};

function Summary({ report }: { report: LoopReport }) {
  const color = report.state === "passed" || report.state === "fixed" ? "text-success-fg"
    : report.state === "blocked" ? "text-warning-fg" : "text-danger-fg";
  return (
    <section className="oc-surface-card grid min-w-0 gap-2 p-3 text-meta" aria-label="测试报告摘要">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className={color}>{report.label}</strong>
        <span>{report.kind === "device" ? "设备回放" : `修复 ${report.retries} / 2 次`}</span>
      </div>
      {report.kind === "device" ? <p>
        完成 {report.executed} / {report.steps} 步{report.failedStep ? ` · 第 ${report.failedStep} 步未完成` : ""}。
        只反映此次录制场景，不能替代完整验收。
      </p> : <>
        {report.rows.map((row, index) => (
          <div key={index} className="grid grid-cols-2 gap-1 border-t border-border pt-2">
            <span>{index ? `修复 ${index}` : "基线"} · {" "}
              <span className={row.state === "passed" ? "text-success-fg"
                : row.state === "blocked" ? "text-warning-fg" : "text-danger-fg"}>
                {row.state === "passed" ? "通过" : row.state === "blocked" ? "受阻" : "失败"}
              </span>
            </span>
            <span className="text-end">检查 {row.passed}/{row.total}{row.tests ? ` · 测试 ${row.tests} 项` : ""}</span>
          </div>
        ))}
        <details className="min-w-0 text-muted">
          <summary className="cursor-pointer">查看 SHA-256 摘要</summary>
          <div className="mt-2 grid min-w-0 gap-2 break-all font-mono text-caption">
            <span>测试集 · {report.suite}</span>
            {report.rows.map((row, index) => (
              <div key={index}>
                <div>{index ? `修复 ${index}` : "基线"} · 源码 {row.source}</div>
                {row.artifact && <div>产物 · {row.artifact}</div>}
              </div>
            ))}
          </div>
        </details>
      </>}
    </section>
  );
}

export function AppTestLoop({ onDraft, onClose }: Props) {
  const [target, setTarget] = useState<LoopTarget>("web");
  const [goal, setGoal] = useState("");
  const [report, setReport] = useState<LoopReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  function clear() {
    generation.current++;
    setReport(undefined);
    setError(false);
    setLoading(false);
  }
  async function load(file: File) {
    clear();
    const request = generation.current;
    setLoading(true);
    try {
      if (file.size > 256 * 1024) throw Error("size");
      const text = await file.text();
      if (generation.current !== request) return;
      const value = readLoopReport(text);
      setTarget(value.target);
      setReport(value);
    } catch {
      if (generation.current === request) setError(true);
    } finally {
      if (generation.current === request) setLoading(false);
    }
  }
  return (
    <section className="grid min-w-0 gap-3 text-body" aria-label="自动测试与修复">
      <div className="flex flex-wrap gap-2" role="group" aria-label="测试目标">
        {(Object.keys(loopTargets) as LoopTarget[]).map((id) => (
          <Button key={id} type="button" variant={target === id ? "primary" : "secondary"}
            aria-pressed={target === id} onClick={() => { if (target !== id) { clear(); setTarget(id); } }}>
            {loopTargets[id]}
          </Button>
        ))}
      </div>
      <p className="text-meta text-muted">{scope[target]}</p>
      <label className="grid min-w-0 gap-2 font-medium">希望验证的行为（可选）
        <textarea rows={2} maxLength={1500} value={goal} onChange={(event) => setGoal(event.target.value)}
          className="min-w-0 rounded-xl border border-border bg-surface p-3 font-normal text-fg focus-visible:ring-2 focus-visible:ring-ring"
          placeholder="例如：连续点两次保存，只产生一条记录" />
      </label>
      <div className="oc-surface-recessed grid min-w-0 gap-2 rounded-xl p-3 text-meta">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <strong>已有测试报告？</strong>
          {(loading || error || report) && <Button type="button" variant="secondary" onClick={clear}>移除报告</Button>}
        </div>
        <p className="text-muted">可选 checkloop 汇总或匿名回放 JSON。文件仅在本地读取，草稿只引用摘要，不包含原始日志。请勿导入录制计划。</p>
        <input type="file" accept=".json" aria-label="导入测试报告" className="min-w-0 max-w-full"
          onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void load(file); }} />
        {loading && <p role="status">正在读取…</p>}
        {error && <p role="alert">无法核对报告格式或结果。请换用 256 KB 以内的有效报告，或移除报告后继续。</p>}
        {report && <Summary report={report} />}
      </div>
      <p className="text-meta text-muted">只生成草稿，发送后才开始。先检查副本，再针对失败项最多修复两次并全量复测。设备回放需你在本机确认。</p>
      <Button type="button" variant="primary" className="justify-self-start" disabled={loading || error}
        onClick={() => { onDraft(testBrief(target, goal, report)); onClose(); }}>生成测试修复任务</Button>
    </section>
  );
}
