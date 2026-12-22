import { useMemo, useState } from "react";
import { useProjectScope } from "../../../../../hooks/useProjectScope";
import { useAuthAccessGeneration } from "../../../../../hooks/useAuthAccessGeneration";
import { useChatInteraction } from "../../../../../lib/chat/tool/context";
import type { Owner } from "./compute/client";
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
function usePanels(s: State, data: ReturnType<typeof dataFor>, zoom: boolean, pending: boolean) {
  const { tab, first, last, method, options, series, unit, session } = s;
  const result = useMemo(() => !pending && tab === "analysis" ? attempt(() => calculate(s, data)) : undefined,
    [pending, tab, data, first, last, method, options, series, unit, session]);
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

// A ledger can contain private files or server job results after the user
// explicitly imports them. Never restore it into another account / project.
let identity = 0;
const identities = new WeakMap<Owner["auth"], number>();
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
  if (props.jobId && !owner) return <span role="status" className="text-muted">请在自己的登录会话里查看私有计算任务。</span>;
  const saved = props.retained && retainedBy.get(props.retained);
  return <Workbench key={key} {...props} owner={owner}
    retained={saved === key ? props.retained : undefined}
    close={book => { retainedBy.set(book,key); props.close(book); }} />;
}

function Workbench({ session, preset, verify, scriptName, scriptUrl, retained, close, owner, jobId }: Props & { owner?:Owner }) {
  const [pool, expand] = useState<boolean>();
  const [baseline, pin] = useState<State>();
  const pending = !!jobId && !baseline;
  const [book, revise] = useState<Ledger>(() => retained ?? ({ now:initialize(session, preset), versions:[] }));
  const [records, show] = useState(false);
  const [feedback, info] = useState("");
  const [error, warn] = useState("");
  const [generation, renew] = useState(0);
  const s = book.now;
  const data = useMemo(() => dataFor(s.session), [s.session]);
  const output = usePanels(s, data, s.zoom, pending);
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
      revise(next); warn(""); info("已保存版本 " + next.versions.length + "，离开前请导出 JSON。");
    } catch (e) { warn(message(e)); }
  }
  const original = s.session.input === session.input && s.session.provenance === session.provenance;
  const proof = s.session.provenance;
  return <section data-science-board="" data-tab={pending ? "job" : s.tab} data-count={pending ? 0 : s.last-s.first+1} aria-label={s.session.title}
    className="grid min-w-0 grid-cols-1 gap-3 text-meta">
    <div className={row}>
      <strong className="min-w-0 flex-1 truncate text-section font-semibold">{s.session.title}</strong>
      {!jobId && <button type="button" className={button} onClick={() => close(book)} title="工作台保留到更换单图输入或离开会话为止">返回单图</button>}
    </div>
    <div className="flex flex-wrap items-center gap-1" role="group" aria-label="工作台视图">
      {!pending && tabs.map(([key,name]) => <button key={key} type="button" aria-pressed={s.tab === key}
        className={button + " aria-pressed:bg-accent-soft aria-pressed:text-accent-strong"}
        onClick={() => update({tab:key})}>{name}</button>)}
      {owner && (pending || s.tab !== "large") && <button type="button" className={button + " aria-expanded:bg-accent-soft"}
        aria-expanded={!!pool} onClick={() => expand(!pool)}>{pending ? "计算池 · 查看任务结果" : "计算池"}</button>}
    </div>
    {pending && !pool && <span className="text-muted">仅本人可查看。打开任务后，点击「载入结果」绘制实际数据。</span>}
    {owner && pool !== undefined && <LazyBoundary fallback={loading}>
      <Compute {...owner} open={pool && (pending || s.tab !== "large")} pending={pending}
        jobId={jobId} book={book} data={data} load={now => {
          if (pending) {
            pin(now); apply({ now,versions:[] }); info("已载入计算结果。");
          } else {
            apply({ ...remember(book), now }); info("已载入计算结果，打开版本记录可对照读数。");
          }
          expand(false);
        }} />
    </LazyBoundary>}
    {!pending && <>
    {s.tab !== "large" && <div className="grid min-w-0 grid-cols-1 gap-1 text-muted wrap-anywhere">
      <span data-source="">{s.session.source}{!original && !jobId && " · 文件或选段说明"}</span>
      {original && verify === "matched" && <span data-sha256-status="matched">源文件 SHA-256 匹配 · 非物理校验</span>}
      {original && verify === "mismatch" && <span data-sha256-status="mismatch" role="alert" className="text-danger-fg">源文件 SHA-256 不匹配，请勿用作已核验数据。</span>}
      {original && verify === "unavailable" && <span data-sha256-status="unavailable">浏览器无法核验文件</span>}
      {proof && <details><summary className="cursor-pointer">数据与脚本来源</summary>
        <span className="break-all">{proof.dataPath} {proof.dataSha256}</span>
        {original && scriptUrl && scriptName && <a href={scriptUrl} download={scriptName} referrerPolicy="no-referrer"
          className="block text-accent-strong">下载复现脚本 · {scriptName}</a>}
        {!original && <span>导入的来源标记未重新核实，不加载外部路径。</span>}
      </details>}
    </div>}
    {s.tab === "analysis" ?
      <Insights key={generation} data={data} state={s} update={update} zoom={s.zoom} magnify={zoom => update({ zoom })} {...output} /> :
      <LazyBoundary fallback={loading}>
        {s.tab === "field" ?
          <Field key={generation} mode={s.session.mode} data={data} settings={s.gpu} change={gpu => update({gpu})} /> :
          <Traces key={generation} accept={(table,source) => {
            try { apply({ ...book, now:segment(table,source) }); }
            catch (e) { warn(message(e)); }
          }} />}
      </LazyBoundary>}
    {s.tab !== "large" && <>
      <div className={row}>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={button} onClick={capture}>保存版本</button>
          <button type="button" className={button} aria-expanded={records} onClick={() => show(!records)}>版本记录</button>
        </div>
        <button type="button" className={button} onClick={() => apply({ ...book, now:baseline ?? initialize(session,preset) })}>复位</button>
      </div>
      {records && <History book={book} apply={apply} />}
      <Files book={book} panels={output.panels} restore={apply} />
    </>}
    </>}
    {feedback && <span role="status">{feedback}</span>}
    {error && <span role="alert" className="text-danger-fg">{error}</span>}
  </section>;
}
