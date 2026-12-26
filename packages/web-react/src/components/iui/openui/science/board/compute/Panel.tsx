import { useEffect, useState } from "react";
import type { AuthSession } from "../../../../../../lib/types";
import { fetchAuthenticatedJson } from "../../../../../../lib/api/http";
import { DataPreview } from "../../Controls";
import { clean, parseCsv } from "../../csv";
import { camera, type Session } from "../../experiment";
import { Chart } from "../chart";
import { Inspect } from "../Inspect";
import { initialize } from "../state";
import { mainPanel, raw } from "../process";

type Props = { auth: AuthSession; epoch: number; sessionKey: string; jobId: string };
const COMPUTE_SOURCES = { python: "Python", octave: "Octave" } as const;
type Receipt = {
  id: string; status: "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled";
  title: string; engine: keyof typeof COMPUTE_SOURCES; resultCsv?: string; progress: number;
};
type Result = { message: string } | { session: Session };
const unavailable = "暂时看不到这次结果，直接在对话里让我检查即可。";

function result(job: Receipt, id: string): Result {
  if (job.id !== id) return { message: unavailable };
  switch (job.status) {
    case "queued": return { message: "计算已排队，可以继续对话。" };
    case "running": return { message: "正在计算，可以继续对话。" };
    case "cancelled": return { message: "这次计算已取消。" };
    case "timed_out": return { message: "计算已到 3 小时上限，可以让我拆分后再算。" };
    case "failed": return { message: "这次计算未完成，可以直接让我检查原因。" };
    case "completed": break;
    default: return { message: unavailable };
  }
  if (!job.resultCsv || typeof job.engine !== "string" || !Object.hasOwn(COMPUTE_SOURCES, job.engine)) {
    return { message: unavailable };
  }
  const input = parseCsv(job.resultCsv);
  if (input.columns.length > 4) return { message: unavailable };
  const ordered = input.rows.every((r,i) => !i || r[0] > input.rows[i-1][0]);
  return { session: {
    mode: ordered ? "line" : "scatter", input, title: clean(job.title,48),
    source: COMPUTE_SOURCES[job.engine], view: camera, labels: [], values: [],
  } };
}

// Board keys this subtree by account, auth epoch, project, conversation and receipt.
// This is a read of a single answer, not a subscription or a task dispatcher.
export function Panel({auth, epoch, sessionKey, jobId}: Props) {
  const [view, show] = useState<Result>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !signal.aborted && auth.snapshot().epoch === epoch;
    const id = jobId.toLowerCase();
    const query = new URLSearchParams({view:"result", sessionId:sessionKey});
    async function read() {
      try {
        if (!current()) return;
        const { job } = await fetchAuthenticatedJson<{job:Receipt}>(auth,
          "/api/science-compute/jobs/" + encodeURIComponent(id) + "?" + query, { signal, cache:"no-store" });
        if (current()) show(result(job, id));
      } catch {
        if (current()) show({ message: unavailable });
      }
    }
    void read();
    return () => controller.abort();
  }, [auth, epoch, sessionKey, jobId]);
  if (!view || "message" in view) return <span role="status" className="text-muted">
    {view?.message ?? "正在读取计算结果…"}
  </span>;
  return <Figure session={view.session} />;
}

function Figure({session}: {session: Session}) {
  const [state, set] = useState(() => initialize(session,"linked"));
  const data = session.input!;
  const count = data.rows.length;
  let main;
  try {
    main = count > 1 ? mainPanel(state, raw(state,data), state.zoom) : null;
  } catch {
    // A valid table can exceed the scatter/drawing budget. Keep the numbers.
    return <section className="grid min-w-0 grid-cols-1 gap-2 text-meta" aria-label={session.title}>
      <strong>{session.title}</strong>
      <span className="text-muted">这组数据不适合直接画图。可以在对话里让我整理成图。</span>
      <DataPreview data={data} />
    </section>;
  }
  return <section data-science-board="" data-count={count} aria-label={session.title}
    className="grid min-w-0 grid-cols-1 gap-2 text-meta">
    {main ? <Chart panel={main} data={data} state={state} zoom={state.zoom} compact
      update={patch => set(s => ({ ...s, ...patch }))} magnify={zoom => set(s => ({ ...s, zoom }))} />
    : <>
      <strong className="text-section wrap-anywhere">{session.title}</strong>
      <dl className="grid grid-cols-2 gap-2">
        {data.columns.map((name,i) => <div className="min-w-0 wrap-anywhere" key={name}>
          <dt className="text-muted">{name}</dt>
          <dd className="text-section font-semibold tabular-nums">{data.rows[0][i]}</dd>
        </div>)}
      </dl>
    </>}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span data-source="" className="text-muted">{session.source} · {count} 行</span>
      {main && <Inspect panels={[main]} />}
    </div>
  </section>;
}
