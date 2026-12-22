import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { button, row } from "../../Controls";
import { csvText } from "../../csv";
import { save } from "../../export";
import type { Data } from "../../types";
import type { Ledger, State } from "../state";
import { api, denied, describeError, type Owner } from "./client";
import { active, editJob, example, resultData, resultState, submission, suffix, type Job } from "./model";
import { Editor } from "./Editor";
import { Jobs, type Action } from "./Jobs";

type Props = Owner & {
  open: boolean; pending: boolean; jobId?: string; book: Ledger; data: Data; load: (state: State) => void;
};

function saveScript(job:Job) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([job.spec.script], {type:"text/plain;charset=utf-8"}));
  link.download = "science-" + job.id + suffix[job.spec.engine];
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
}

export function Panel({ auth, epoch, sessionKey, open, pending, jobId, book, data, load }: Props) {
  const [draft, change] = useState(() => example("python"));
  const [jobs, setJobs] = useState<Job[]>();
  const [busy, lock] = useState(false);
  const [error, warn] = useState("");
  const [info, notify] = useState("");
  const [focus, pin] = useState(jobId);
  const [refresh, reload] = useState(0);
  const action = useRef<AbortController | null>(null);
  const latest = useRef(book);
  const retry = useRef<{ key: string; id: string } | null>(null);
  const { first, last } = book.now;

  useLayoutEffect(() => { latest.current = book; }, [book]);
  useLayoutEffect(() => {
    if (open) lock(false);
    return () => {
      action.current?.abort();
      action.current = null;
    };
  }, [open]);

  // Nothing is fetched on render, in a collapsed card or for read-only shares.
  // Only watch the queue when there is actually a pending job.
  useEffect(() => {
    if (!open || busy) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const view = new AbortController();
    const current = () => !view.signal.aborted && auth.snapshot().epoch === epoch && !action.current;
    async function read() {
      if (!current()) return;
      if (document.hidden) { timer = setTimeout(read, 5000); return; }
      try {
        if (pending && focus) {
          const { job } = await api.job(auth, view.signal, focus);
          if (!current()) return;
          if (job.id !== focus) throw new Error("收到的任务不匹配。");
          setJobs([job]);
          if (active(job)) timer = setTimeout(read,5000);
          return;
        }
        const result = await api.list(auth, view.signal);
        if (!current()) return;
        const list = result.jobs;
        if (focus) {
          const selected = list.find(j => j.id === focus);
          if (selected) setJobs([selected, ...list.filter(j => j !== selected)]);
          else {
            // A linked job can be older than the 12 recent summaries.
            const { job } = await api.job(auth, view.signal, focus);
            if (!current()) return;
            setJobs([job, ...list]);
            if (active(job)) { timer = setTimeout(read,5000); return; }
          }
        } else setJobs(list);
        if (list.some(active)) timer = setTimeout(read,5000);
      } catch (e) {
        if (!current()) return;
        if (denied(e)) {
          setJobs(undefined);
          if (pending) warn("此任务不可用，请核对当前登录账号与任务。");
          else if (focus) { pin(undefined); warn("指定任务不可用，请查看自己的最近任务。"); }
          else warn("当前环境未开放科研计算。");
        } else warn(describeError(e));
      }
    }
    void read();
    return () => { view.abort(); clearTimeout(timer); };
  }, [auth, epoch, open, busy, focus, refresh, pending]);

  async function run(work:(signal: AbortSignal) => Promise<() => void>) {
    if (!open || action.current || auth.snapshot().epoch !== epoch) return;
    const request = new AbortController();
    action.current = request;
    const current = () => action.current === request && auth.snapshot().epoch === epoch;
    lock(true); warn(""); notify("");
    try {
      const commit = await work(request.signal);
      if (current()) commit();
    } catch (e) { if (current()) warn(describeError(e)); }
    finally { if (current()) { action.current = null; lock(false); } }
  }

  function rememberStatus(job:Job) {
    setJobs(list => [job, ...(list ?? []).filter(j => j.id !== job.id)]);
    pin(job.id);
  }
  function submit() {
    void run(async signal => {
      if (pending && draft.input === "selection") throw new Error("请先载入计算结果。");
      const spec = submission(draft, { columns:data.columns, rows:data.rows.slice(first,last+1) });
      const key = JSON.stringify([spec,draft.parentId]);
      const requestId = retry.current?.key === key ? retry.current.id : crypto.randomUUID();
      retry.current = { key,id:requestId };
      const { job } = await api.submit(auth,signal,{ requestId,sessionKey,spec,parentId:draft.parentId });
      return () => { retry.current = null; rememberStatus(job); notify("任务已提交，可离开此页面。"); };
    });
  }
  function act(selected: Job, what: Action) {
    void run(async signal => {
      const { job } = await (what === "cancel" ? api.cancel : api.job)(auth,signal,selected.id);
      return () => {
        if (job.id !== selected.id) throw new Error("收到的任务不匹配，请刷新。");
        if (what === "cancel") rememberStatus(job);
        if (what === "script") saveScript(job);
        if (what === "csv") save(new Blob([csvText(resultData(job))],{type:"text/csv;charset=utf-8"}),"csv");
        if (what === "edit") { change(editJob(job)); notify("已载入原脚本与参数，修改后提交重算。"); }
        if (what === "open") {
          if (book !== latest.current) throw new Error("图表刚刚有变化，请再次载入。");
          load(resultState(job));
        }
      };
    });
  }

  if (!open) return null;
  return <section data-science-compute="" aria-label="科研计算池" className="grid min-w-0 grid-cols-1 gap-2 rounded-lg border border-border p-3">
    <div className={row}>
      <strong className="font-medium">{pending ? "我的计算任务" : "我的最近任务"}</strong>
      <button type="button" disabled={busy} className={button}
        onClick={() => { warn(""); notify(""); reload(n => n+1); }}>刷新任务</button>
    </div>
    <span className="text-muted">每次运行最长 3 小时，排队不计时。{!pending && "载入结果前会保存当前版本。"}</span>
    {busy && <span role="status">正在处理…</span>}
    {info && <span role="status">{info}</span>}
    {error && <span role="alert" className="text-danger-fg wrap-anywhere">{error}</span>}
    {jobs ? <>
      <Jobs jobs={jobs} disabled={busy} act={act} />
      {(!pending || draft.parentId) && <Editor disabled={busy} rows={pending ? 0 : last-first+1} columns={data.columns.length}
        draft={draft} change={change} submit={submit} />}
    </> : !error && <span role="status">正在读取任务…</span>}
  </section>;
}
