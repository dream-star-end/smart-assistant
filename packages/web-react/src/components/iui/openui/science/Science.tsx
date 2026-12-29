import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useFreshSignedUrl, useSignedSrc } from "../../../../hooks/useSignedMedia";
import { fetchSignedResource } from "../../../../lib/api/resourceFetch";
import { isDeveloperModeEnabled } from "../../../../lib/developerMode";
import { LazyBoundary } from "../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../ui/retryableLazy";
import type { Ledger } from "./board/state";
import { button, Controls, DataPreview, row } from "./Controls";
import { fileLimit } from "./csv";
import {
  camera,
  choices,
  evaluate,
  fromRemoteBytes,
  initial,
  names,
  spatial,
  type Session,
} from "./experiment";
import { artifact, type Format, formats, save } from "./export";
import { Plot } from "./Plot";
import { normalizeSha256, readResponseBytes, resolveSciencePath, sha256Hex } from "./provenance";
import type { BoardKind, Sha256Status, Specification } from "./schema";

const Board = createRetryableLazy(() => import("./board/Board").then(m => ({ default: m.Board })));

function renderFigure(state: Session) {
  const result = evaluate(state);
  return { state, ...result };
}

type Picture = ReturnType<typeof renderFigure>;

function start(spec: Specification) {
  try { return { picture: renderFigure(initial(spec)) }; }
  catch (e) { return { message: problem(e) }; }
}

function problem(e: unknown) {
  if (e instanceof SyntaxError) return "结果格式有误";
  if (e instanceof Error && /[\u4e00-\u9fff]/.test(e.message)) return e.message.slice(0, 160);
  return "暂时无法绘制这组数据";
}

function computeVerifyStatus(rawExpected: string | undefined, actual: string | null): Sha256Status {
  const trimmed = rawExpected?.trim() ?? "";
  if (!trimmed) return "none";
  const expected = normalizeSha256(trimmed);
  if (!expected) return "mismatch";
  if (!actual) return "unavailable";
  return actual === expected ? "matched" : "mismatch";
}

// Signed tables and controls exist only inside this answer, never inside
// the SDK's shared state, model context, draft source or transcript storage.
function Bench({ original, verify = "none", preset, jobId }: { jobId?:string; original: Picture; verify?: Sha256Status; preset?: BoardKind }) {
  const [board, open] = useState(!!preset);
  const retained = useRef<{ origin:Session; book:Ledger } | undefined>(undefined);
  const [picture, present] = useState(original);
  const [feedback, inform] = useState("");
  const [error, warn] = useState("");
  const [format, choose] = useState<Format>("svg");
  const [pending, busy] = useState(false);
  const [expanded, expand] = useState(false);
  const [generation, renew] = useState(0);
  const svg = useRef<SVGSVGElement>(null);
  const op = useRef(0);
  useLayoutEffect(() => () => { op.current++; }, []);
  const { state, marks, fig, reading, formula } = picture;
  const { mode, view, input, source } = state;
  const activeData = state.provenance?.dataPath ? resolveSciencePath(state.provenance.dataPath, "data") : null;
  const activeScript = state.provenance?.scriptPath ? resolveSciencePath(state.provenance.scriptPath, "script") : null;
  const { url: scriptUrl } = useSignedSrc((expanded || board) && activeScript ? activeScript.path : null);
  function update(s: Session) {
    if (pending) return;
    try {
      present(renderFigure(s));
      warn(""); inform("");
    } catch (e) { warn(problem(e)); }
  }
  function reset() {
    op.current++;
    busy(false);
    warn(""); inform(""); expand(false);
    present(original);
    renew(n => n + 1);
  }
  async function exportFigure() {
    if (!svg.current) return;
    const id = ++op.current;
    busy(true); warn(""); inform("");
    try {
      const blob = await artifact(format, state, marks, fig.data, svg.current);
      if (id !== op.current) return;
      save(blob, format); inform("已生成 " + formats[format]);
    } catch {
      if (id === op.current) warn("导出失败，请重试或改用 SVG");
    } finally { if (id === op.current) busy(false); }
  }
  if (board) return <LazyBoundary fallback={<span role="status">正在绘制图表…</span>}>
    <Board jobId={jobId} session={state} preset={preset ?? mode} verify={verify} scriptUrl={scriptUrl ?? undefined}
      scriptName={activeScript?.basename} retained={retained.current?.origin === state ? retained.current.book : undefined}
      close={book => { retained.current = { origin:state, book }; open(false); }} />
  </LazyBoundary>;
  return <section className="grid min-w-0 grid-cols-1 gap-3 text-meta" data-oui-science="" data-mode={mode}
    data-yaw={view.yaw} data-pitch={view.pitch} aria-label={state.title}>
    <div className="overflow-hidden rounded-lg border border-border">
      <Plot svg={svg} key={generation + ":" + mode} marks={marks} title={state.title} view={view}
        rotate={spatial(mode) && !pending ? v => update({ ...state, view: v }) : undefined} />
    </div>
    {reading && <div className="rounded-lg bg-accent-soft px-3 py-2 font-medium text-accent-strong tabular-nums" data-reading="">{reading}</div>}
    <div className={row + " text-muted"}>
      <span className="min-w-0 flex-auto wrap-anywhere" data-source="">{source}</span>
      <div className="flex flex-wrap items-center gap-2">
        {verify === "matched" && (
          <span className="rounded-md bg-success-soft px-2 py-0.5 font-medium text-success" data-sha256-status="matched">
            实算数据已核验 · SHA-256 匹配
          </span>
        )}
        {verify === "mismatch" && (
          <span role="alert" className="rounded-md bg-warning-soft px-2 py-0.5 font-medium text-warning" data-sha256-status="mismatch">
            数据已变更 · SHA-256 不一致
          </span>
        )}
        {verify === "unavailable" && (
          <span className="text-muted" data-sha256-status="unavailable">当前环境无法校验 SHA-256</span>
        )}
        <span>{fig.data.rows.length} {mode === "spectrum" ? "个频点" : "行"}{spatial(mode) && " · 拖动旋转"}</span>
      </div>
    </div>
    <Controls state={state} update={update} />
    <div className={row}>
      <button className={button} type="button" aria-expanded={expanded}
        onClick={() => expand(!expanded)}>{expanded ? "收起详情" : "数据与说明"}</button>
      {(!input || spatial(mode) || picture !== original) &&
        <button type="button" className={button} onClick={reset}>复位</button>}
    </div>
    {pending && <span role="status">正在处理…</span>}
    {feedback && <span role="status" className="text-muted">{feedback}</span>}
    {error && <span role="alert" className="text-danger">{error}。已保留原图。</span>}
    {expanded && <div className="grid min-w-0 grid-cols-1 gap-2">
      {formula && <div className="text-muted wrap-anywhere">{formula}</div>}
      <div className={row}>
        <div className="flex flex-wrap items-center gap-2">
          {input && <select className={button} aria-label="图形类型" value={mode} disabled={pending}
            onChange={e => {
              const next = choices(input.columns.length).find(x => x === e.target.value);
              if (next) update({ ...state, mode: next, view: camera });
            }}>
            {choices(input.columns.length).map(m => <option key={m} value={m}>{names[m]}</option>)}
          </select>}
          <button type="button" className={button} disabled={pending} onClick={() => open(true)}>科研工作台</button>
          {activeScript && scriptUrl && (
            <a href={scriptUrl} download={activeScript.basename} referrerPolicy="no-referrer"
              className={button + " inline-flex items-center no-underline"} data-script-download="">
              下载复现脚本
            </a>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className={button} aria-label="导出格式" value={format} disabled={pending}
            onChange={e => choose(e.target.value as Format)}>
            {Object.entries(formats).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
          <button type="button" className={button} disabled={pending} onClick={() => void exportFigure()}>导出</button>
        </div>
      </div>
      {state.provenance && (
        <div className="grid min-w-0 grid-cols-1 gap-1 rounded-lg border border-border bg-hover px-3 py-2 text-muted" data-provenance="">
          {activeData && <span className="wrap-anywhere">数据文件：{activeData.relative}</span>}
          {activeScript && <span className="wrap-anywhere">复现脚本：{activeScript.relative}</span>}
          {state.provenance.dataSha256 && (
            <span className="font-mono text-caption break-all">SHA-256：{state.provenance.dataSha256}</span>
          )}
        </div>
      )}
      <span className="text-muted">CSV 保存图中数值，实验 JSON 包含原始数据、参数和视角。编辑图形可选 SVG 或 PPTX。</span>
      <DataPreview key={generation + ":" + mode} data={fig.data} />
    </div>}
  </section>;
}

type RemoteState =
  | { phase: "loading" }
  | { phase: "ready"; picture: Picture; verify: Sha256Status; loadId: number }
  | { phase: "error"; message: string };

function RemoteScience({ spec, rawDataPath }: { spec: Specification; rawDataPath: string }) {
  const { mode, title, source, scriptPath, dataSha256 } = spec;
  const labelsKey = spec.labels?.length ? spec.labels.join("\0") : "";
  const labels = useMemo(() => (labelsKey ? labelsKey.split("\0") : undefined), [labelsKey]);
  const resolvedData = useMemo(() => resolveSciencePath(rawDataPath, "data"), [rawDataPath]);
  const resolvedScript = useMemo(() => resolveSciencePath(scriptPath, "script"), [scriptPath]);
  const { get } = useFreshSignedUrl(resolvedData?.path ?? null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [remote, setRemote] = useState<RemoteState>({ phase: "loading" });
  const loadSeq = useRef(0);

  useEffect(() => {
    if (!resolvedData) return;
    let cancelled = false;
    const controller = new AbortController();
    const seq = ++loadSeq.current;
    setRemote({ phase: "loading" });
    void (async () => {
      try {
        const fetched = await fetchSignedResource(
          (opts) => get({ forceResign: opts?.forceResign || retryNonce > 0 }),
          { signal: controller.signal },
        );
        if (cancelled || controller.signal.aborted) return;
        if (!fetched) {
          setRemote({ phase: "error", message: "暂时无法读取这组数据" });
          return;
        }
        if (!fetched.response.ok) {
          const msg = fetched.response.status === 404
            ? `未找到数据文件（${resolvedData.basename}）`
            : isDeveloperModeEnabled()
              ? `数据加载失败（HTTP ${fetched.response.status}）`
              : "数据加载失败，请点击重试或让助手重新生成";
          setRemote({ phase: "error", message: msg });
          return;
        }
        const bytes = await readResponseBytes(fetched.response, fileLimit);
        if (cancelled || controller.signal.aborted) return;
        const actualSha256 = await sha256Hex(bytes);
        if (cancelled || controller.signal.aborted) return;
        const nextSpec: Specification = {
          title, mode, labels, source, dataPath: rawDataPath, scriptPath, dataSha256,
        };
        const session = fromRemoteBytes(bytes, nextSpec, resolvedData, resolvedScript, actualSha256);
        const picture = renderFigure(session);
        const verify = computeVerifyStatus(dataSha256, actualSha256);
        setRemote({ phase: "ready", picture, verify, loadId: seq });
      } catch {
        if (cancelled || controller.signal.aborted) return;
        setRemote({ phase: "error", message: "这组数据暂时无法绘制" });
      }
    })();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    resolvedData,
    resolvedScript,
    rawDataPath,
    mode,
    title,
    labels,
    source,
    scriptPath,
    dataSha256,
    retryNonce,
    get,
  ]);

  if (resolvedData && remote.phase === "ready") {
    return <Bench preset={spec.board} key={`${resolvedData.path}:${remote.loadId}`} original={remote.picture} verify={remote.verify} />;
  }

  const safeTitle = title?.trim() || "科学图表";
  return (
    <section className="grid min-w-0 grid-cols-1 gap-3 rounded-lg border border-border bg-surface p-3 text-meta"
      data-oui-science="" data-mode={mode} aria-label={safeTitle}>
      <div className={row}>
        <strong className="text-section font-semibold">{safeTitle}</strong>
        {resolvedData && remote.phase === "error" && (
          <button type="button" className={button} onClick={() => setRetryNonce((n) => n + 1)}>重试</button>
        )}
      </div>
      {resolvedData && remote.phase === "loading" ? (
        <output aria-busy="true" className="text-muted">正在绘制图表…</output>
      ) : (
        <span role="alert" className="text-muted">
          {remote.phase === "error" ? remote.message : "数据路径不受支持"}。可以在对话里说「请重新画这张图」。
        </span>
      )}
    </section>
  );
}

function InlineScience({ spec }: { spec: Specification }) {
  const [seed] = useState(() => start(spec));
  return seed.picture ? <Bench jobId={spec.jobId} preset={spec.board} original={seed.picture} /> :
    <div role="alert" className="text-meta text-muted">{seed.message}。可以在对话里让助手重新绘图。</div>;
}

export function Science({ spec }: { spec: Specification }) {
  const rawDataPath = typeof spec.dataPath === "string" ? spec.dataPath.trim() : "";
  if (rawDataPath) return <RemoteScience key={rawDataPath} spec={spec} rawDataPath={rawDataPath} />;
  return <InlineScience spec={spec} />;
}
