import { button, row } from "../../Controls";
import { active, engines, summary, type Job } from "./model";

export type Action = "open" | "edit" | "script" | "csv" | "cancel";
type Props = { jobs: Job[]; disabled: boolean; act: (job: Job, action: Action) => void };
export function Jobs({ jobs, disabled, act }: Props) {
  if (!jobs.length) return <span className="text-muted">还没有任务，试试下方示例。</span>;
  return <div className="grid min-w-0 grid-cols-1 gap-2 overflow-auto" style={{ maxHeight:316 }}>
    {jobs.map((j,i) => <div className="grid min-w-0 grid-cols-1 gap-1 border-b border-border pb-2"
      data-job-id={j.id} data-status={j.status} key={j.id}>
      <div className={row}>
        <strong className="min-w-0 flex-1 font-medium wrap-anywhere">{j.spec.title}</strong>
        <span role="status" className="text-accent-strong tabular-nums">{summary(j)}</span>
      </div>
      <div className="text-muted wrap-anywhere">
        {engines[j.spec.engine]} · {j.id.slice(0,8)}{j.parentId ? " ← " + j.parentId.slice(0,8) : ""}
        {" · "}{new Date(j.createdAt).toLocaleString()}
      </div>
      {j.error && <div role="alert" className="text-danger-fg wrap-anywhere">{j.error.slice(0,300)}</div>}
      {active(j) ? <div className={row}>
        {j.status === "running" && <progress aria-label="计算进度" max={100} value={j.progress || undefined}
          className="min-w-0 flex-1" />}
        <button type="button" disabled={disabled || j.cancelRequested} className={button}
          onClick={() => act(j,"cancel")}>取消任务</button>
      </div> : <details open={i === 0 ? true : undefined}>
        <summary className="min-h-11 cursor-pointer py-2">任务操作</summary>
        <div className="flex flex-wrap items-center gap-2">
          {j.status === "completed" && <button type="button" disabled={disabled} className={button}
            onClick={() => act(j,"open")}>载入结果</button>}
          <button type="button" disabled={disabled} className={button} onClick={() => act(j,"edit")}>调参重算</button>
          <button type="button" disabled={disabled} className={button} onClick={() => act(j,"script")}>下载脚本</button>
          {j.status === "completed" && <button type="button" disabled={disabled} className={button}
            onClick={() => act(j,"csv")}>下载结果</button>}
        </div>
      </details>}
    </div>)}
  </div>;
}
