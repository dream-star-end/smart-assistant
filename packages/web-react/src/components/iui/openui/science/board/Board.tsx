import { useMemo, useState } from "react";
import { useProjectScope } from "../../../../../hooks/useProjectScope";
import { useAuthAccessGeneration } from "../../../../../hooks/useAuthAccessGeneration";
import { useChatInteraction } from "../../../../../lib/chat/tool/context";
import type { AuthSession } from "../../../../../lib/types";
import { LazyBoundary } from "../../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../../ui/retryableLazy";
import { button, row } from "../Controls";
import type { Session } from "../experiment";
import type { BoardKind, Sha256Status } from "../schema";
import { Files } from "./files";
import { History } from "./History";
import { Insights } from "./Insights";
import { calculate, mainPanel, message, otherPanels, raw, type Panel } from "./process";
import { dataFor, initialize, remember, segment, type Ledger, type State, type Tab } from "./state";
import type { Change } from "./chart";
import type { Result } from "../analysis";

const Compute = createRetryableLazy(() => import("./compute/Panel").then(m => ({ default: m.Panel })));
const Field = createRetryableLazy(() => import("../gpu").then(m => ({ default: m.Field })));
const Traces = createRetryableLazy(() => import("../large").then(m => ({ default: m.Traces })));
const tabs: [Tab,string][] = [["analysis","联动分析"],["field","三维场"],["large","长序列"]];
const loading = <span role="status">正在准备视图…</span>;
type Props = { jobId?:string; session:Session; preset:BoardKind; verify:Sha256Status; scriptUrl?:string; scriptName?:string; retained?:Ledger; close:(book:Ledger)=>void };

function attempt<T>(fn: () => T) {
  try { return { value:fn(), error:"" }; }
  catch (e) { return { value:undefined, error:message(e) }; }
}
function usePanels(s: State, data: ReturnType<typeof dataFor>, zoom: boolean) {
  const { tab, first, last, method, options, series, unit, session } = s;
  const result = useMemo(() => tab === "analysis" ? attempt(() => calculate(s, data)) : undefined,
    [tab, data, first, last, method, options, series, unit, session]);
  return useMemo<{ panels:Panel[]; result?:Result; problem:string }>(() => {
    if (!result) return { panels: [], problem:"" };
    const main = attempt(() => mainPanel(s, raw(s, data), zoom));
    if (!main.value) return { panels:[], problem:main.error };
    const computed = result.value;
    if (!computed) return { panels:[main.value], problem:result.error };
    const linked = attempt(() => otherPanels(s, data, computed));
    return linked.value ? { panels:[main.value, ...linked.value], result:computed, problem:"" } :
      { panels:[main.value], problem:linked.error };
  }, [result, data, s, zoom]);
}

// Do not reuse private chart state across account, project or session changes.
let identity = 0;
const identities = new WeakMap<AuthSession, number>();
const retainedBy = new WeakMap<Ledger, string>();

export function Board(props: Props) {
  const { auth, token } = useProjectScope();
  const { sessionId, reason } = useChatInteraction();
  useAuthAccessGeneration(auth);
  const snapshot = auth?.snapshot();
  const owner = auth && snapshot?.token && sessionId && !reason ?
    { auth, epoch:snapshot.epoch, sessionKey:sessionId } : undefined;
  if (auth && !identities.has(auth)) identities.set(auth, ++identity);
  const key = JSON.stringify([auth && identities.get(auth),snapshot?.epoch,token,sessionId,!!owner,props.jobId]);
  if (props.jobId) {
    if (!owner) return <span role="status" className="text-muted">仅本人可在原对话中查看计算结果。</span>;
    return <LazyBoundary fallback={loading}>
      <Compute key={key} {...owner} jobId={props.jobId} />
    </LazyBoundary>;
  }
  const saved = props.retained && retainedBy.get(props.retained);
  return <Workbench key={key} {...props}
    retained={saved === key ? props.retained : undefined}
    close={book => { retainedBy.set(book,key); props.close(book); }} />;
}

function Workbench({ session, preset, verify, scriptName, scriptUrl, retained, close }: Props) {
  const [book, revise] = useState<Ledger>(() => retained ?? ({ now:initialize(session, preset), versions:[] }));
  const [records, show] = useState(false);
  const [feedback, info] = useState("");
  const [error, warn] = useState("");
  const [generation, renew] = useState(0);
  const s = book.now;
  const data = useMemo(() => dataFor(s.session), [s.session]);
  const output = usePanels(s, data, s.zoom);
  const update: Change = partial => {
    warn(""); info("");
    revise(prev => ({ ...prev, now:{ ...prev.now, ...partial } }));
  };
  function apply(next: Ledger) {
    renew(n => n+1); show(false); warn(""); info(""); revise(next);
  }
  function capture() {
    try {
      const next = remember(book);
      revise(next); warn(""); info("已保存版本 " + next.versions.length + "。");
    } catch (e) { warn(message(e)); }
  }
  const original = s.session.input === session.input && s.session.provenance === session.provenance;
  const proof = s.session.provenance;
  const tools = <div className="grid min-w-0 grid-cols-1 gap-3">
    <div className={row}>
      <div className="flex flex-wrap items-center gap-1" role="group" aria-label="工作台视图">
        {tabs.filter(([key]) => key !== "large" || preset === "large").map(([key,name]) =>
          <button key={key} type="button" aria-pressed={s.tab === key}
            className={button + " aria-pressed:bg-accent-soft aria-pressed:text-accent-strong"}
            onClick={() => update({tab:key})}>{name}</button>)}
      </div>
      <button type="button" className={button} onClick={() => close(book)}>返回单图</button>
    </div>
    {s.tab !== "large" && <>
      {proof && <div className="grid min-w-0 grid-cols-1 gap-1 text-muted">
        <span className="break-all">{proof.dataPath} {proof.dataSha256}</span>
        {original && scriptUrl && scriptName && <a href={scriptUrl} download={scriptName} referrerPolicy="no-referrer"
          className="block text-accent-strong">下载复现脚本 · {scriptName}</a>}
      </div>}
      <div className={row}>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={button} onClick={capture}>保存版本</button>
          <button type="button" className={button} aria-expanded={records} onClick={() => show(!records)}>版本记录</button>
        </div>
        <button type="button" className={button} onClick={() => apply({ ...book, now:initialize(session,preset) })}>复位</button>
      </div>
      {records && <History book={book} apply={apply} />}
      <Files book={book} panels={output.panels} />
    </>}
  </div>;
  return <section data-science-board="" data-tab={s.tab} data-count={s.last-s.first+1} aria-label={s.session.title}
    className="grid min-w-0 grid-cols-1 gap-3 text-meta">
    {s.tab !== "large" && <div className="flex min-w-0 flex-wrap items-center gap-2 text-muted wrap-anywhere">
      <span data-source="">{s.session.source}</span>
      {original && verify === "matched" && <span data-sha256-status="matched">文件校验通过</span>}
      {original && verify === "mismatch" && <span data-sha256-status="mismatch" role="alert" className="text-danger-fg">数据与原文件不符，请先让助手核对。</span>}
      {original && verify === "unavailable" && <span data-sha256-status="unavailable">浏览器无法核验文件</span>}
    </div>}
    {s.tab === "analysis" ?
      <Insights key={generation} data={data} state={s} update={update} zoom={s.zoom} magnify={zoom => update({ zoom })} {...output} tools={tools} /> :
      <LazyBoundary fallback={loading}>
        {s.tab === "field" ?
          <Field key={generation} mode={s.session.mode} data={data} settings={s.gpu} change={gpu => update({gpu})} /> :
          <Traces key={generation} accept={(table,source) => {
            try { apply({ ...book, now:segment(table,source) }); }
            catch (e) { warn(message(e)); }
          }} />}
      </LazyBoundary>}
    {s.tab !== "analysis" && <details>
      <summary className="min-h-11 cursor-pointer py-2">图表详情</summary>{tools}
    </details>}
    {feedback && <span role="status">{feedback}</span>}
    {error && <span role="alert" className="text-danger-fg">{error}</span>}
  </section>;
}
