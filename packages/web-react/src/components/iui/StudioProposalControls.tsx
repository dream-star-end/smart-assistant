import { userFacingError } from "../../lib/userErrorView";
import { CheckCircle2, Crosshair, Loader2, Play, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { workflowFailureText, workflowResultUncertain } from "../../lib/studio/format";
import type { StudioIuiActions, StudioWorkflowPatchPayload } from "../../lib/studio/iuiContext";
import {
  bindProposal, isActiveNode, needsRun, scopeWarning, type ProposalBinding,
} from "../../lib/studio/workflowProposal";
import type { WorkflowNode } from "../../lib/studio/workflowTypes";
import { MediaThumb } from "../../hooks/sharedRenderers";

export function useProposalBinding(studio: StudioIuiActions | null, patch: StudioWorkflowPatchPayload) {
  return useMemo(() => studio
    ? bindProposal(patch, studio.nodes, studio.edges, studio.directorTurn)
    : null, [patch, studio]);
}

function focus(studio: StudioIuiActions, ids: string[]) {
  if (studio.focusNodes) studio.focusNodes(ids);
  else if (ids.length) studio.focusNode(ids[0]!);
}

function statusText(nodes: WorkflowNode[], active: boolean, submitted: boolean, director?: boolean) {
  const done = nodes.filter(n => n.status === "succeeded" && !n.stale).length;
  if (active) return "生成中 · " + done + "/" + nodes.length + " 已完成";
  if (nodes.length && done === nodes.length) return "已完成 · " + done + " 个节点";
  if (nodes.some(n => n.status === "failed")) return done ? "部分步骤失败 · 已保留 " + done + " 个结果" : "生成未完成";
  if (submitted) return "已提交运行";
  return director ? "导演已更新画布" : "已应用到画布";
}

type Props = {
  studio: StudioIuiActions;
  binding: ProposalBinding | null;
  save?: () => Promise<{ nodeIds: string[] }>;
  storyboard?: boolean;
  replace?: boolean;
  runAllowed?: boolean;
  disabled?: boolean;
  onBusy?: (value: boolean) => void;
  onSaved?: (ids: string[]) => void;
};

/** Save once, then run by persisted ids. A failed run must leave a saved card,
 * not a button that repeats the graph mutation. Rehydration uses the graph. */
export function StudioProposalControls({
  studio, binding, save, storyboard, replace, runAllowed = true, disabled, onBusy, onSaved,
}: Props) {
  const inFlight = useRef(false);
  const [busy, setBusy] = useState<"save" | "run" | null>(null);
  const [receipt, setReceipt] = useState<string[] | null>(null);
  const [submittedFrom, setSubmittedFrom] = useState<readonly WorkflowNode[] | null>(null);
  const submitted = submittedFrom !== null;
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [preview, setPreview] = useState(false);
  const linked = !!binding || !!receipt;
  const ids = receipt ?? binding?.ids ?? [];
  const selected = new Set(ids);
  const nodes = studio.nodes.filter(n => selected.has(n.id));
  const active = nodes.some(isActiveNode);
  const complete = nodes.length > 0 && nodes.length === ids.length && nodes.every(n => !needsRun(n) && !isActiveNode(n));
  const failed = nodes.some(n => n.status === "failed" || n.status === "canceled");
  const failedNode = nodes.find(n => n.status === "failed");
  const uncertain = nodes.some(n => workflowResultUncertain(n.lastError));
  const paused = studio.view.project.status === "paused";
  const locked = !!busy || disabled || studio.actionsPending || studio.view.project.status === "canceled";
  const duplicateIds = binding?.duplicates ?? [];
  const warning = linked && !complete && !active && !busy
    ? !ids.length ? "原节点已移除，请让导演重新检查画布。"
      : scopeWarning(ids, studio.nodes, studio.edges) ??
        (binding?.navigationOnly ? "画布内容已有调整，请在画布上核对。" : null)
    : null;
  const canRun = runAllowed && !warning && !active && !complete && !submitted && !paused && !uncertain;
  const confirmReplace = !!replace && studio.nodes.length > 0;
  const offerRun = canRun && (linked || !confirmReplace);
  const identity = studio.nodes.map(n => n.id).sort().join(",");
  const confirmBranch = storyboard && !!studio.directorTurn && studio.nodes.some(n => n.kind === "gen_video");

  // A short job may finish or fail before the first queued frame reaches
  // the browser. In particular, a failed first poll must unlock Retry.
  useEffect(() => {
    if (active || complete || (failed && submittedFrom !== studio.nodes)) setSubmittedFrom(null);
    if (active || complete) setError("");
  }, [active, complete, failed, submittedFrom, studio.nodes]);
  useEffect(() => {
    setConfirmed(false);
  }, [studio.projectId, identity]);

  const apply = async (run: boolean) => {
    if (locked || inFlight.current || (run && !canRun)) return;
    inFlight.current = true;
    setBusy(run ? "run" : "save");
    onBusy?.(true);
    setError("");
    let saved = linked;
    try {
      let nodeIds = ids;
      if (!linked) {
        if (!save) return;
        ({ nodeIds } = await save());
        setReceipt(nodeIds);
        onSaved?.(nodeIds);
        saved = true;
      }
      // Never pass []: a dirty run without ids means the entire project.
      if (run && nodeIds.length) {
        await studio.runNodes("dirty", nodeIds);
        setSubmittedFrom(studio.nodes);
      }
    } catch (err) {
      const reason = userFacingError(err, "操作未完成，请核对后再试。");
      setError(saved && run ? "画布已保存，启动未确认。请核对运行状态：" + reason : reason);
    } finally {
      inFlight.current = false;
      setBusy(null);
      onBusy?.(false);
    }
  };

  const finalNode = nodes.find(n => n.kind === "compose_cut" && n.activeTakeId && n.status === "succeeded" && !n.stale);
  const film = finalNode && studio.view.takes.find(t => t.id === finalNode.activeTakeId && t.blobSha && t.status === "succeeded");
  const needsConfirm = !linked && !confirmed && (confirmReplace || confirmBranch);
  return (
    <div className="flex min-w-0 flex-col gap-2 pt-1 text-meta">
      {error && <p className="oc-callout-danger rounded-md p-2 text-danger [overflow-wrap:anywhere]" role="alert">{error}</p>}
      {linked && (
        <div className="flex flex-wrap items-center justify-between gap-1" role="status">
          <span className={"inline-flex items-center gap-1 " + (complete ? "text-success" : "text-muted")}>
            {active || busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> :
              complete ? <CheckCircle2 size={14} aria-hidden /> : <Workflow size={14} aria-hidden />}
            {warning && !nodes.length ? "未找到原节点" : statusText(nodes, active, submitted, binding?.director)}
          </span>
          {!!nodes.length && (
            <div className="flex flex-wrap items-center gap-1">
              {film && (
                <button type="button" className="oc-iui-text-btn" aria-expanded={preview} onClick={() => setPreview(open => !open)}>
                  <Play size={13} aria-hidden />{preview ? "收起预览" : "预览成片"}
                </button>
              )}
              <button type="button" className="oc-iui-text-btn" onClick={() => focus(studio, finalNode ? [finalNode.id] : nodes.map(n => n.id))}>
                <Crosshair size={13} aria-hidden />{finalNode ? "定位成片" : "定位节点"}
              </button>
            </div>
          )}
        </div>
      )}
      {preview && film && (
        <MediaThumb auth={studio.auth} take={film} className="w-full aspect-video" playbackLabel="成片预览" />
      )}
      {failedNode && !active && (
        <div className="rounded-md bg-hover p-2 text-muted [overflow-wrap:anywhere]">
          <button type="button" className="text-left text-accent hover:underline" onClick={() => studio.focusNode(failedNode.id)}>
            {failedNode.label} · 定位
          </button>
          <p>{workflowFailureText(failedNode.lastError)}</p>
        </div>
      )}
      {duplicateIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-1 rounded-md bg-hover p-2 text-muted">
          另有 {duplicateIds.length} 个相同的未运行节点
          <button type="button" className="oc-iui-text-btn" onClick={() => focus(studio, duplicateIds)}>选中重复草稿</button>
        </div>
      )}
      {warning && <p className="text-muted">{warning}</p>}
      {paused && !complete && !active && <p className="text-muted">项目暂停中，恢复项目后可继续生成。</p>}
      {submitted && !active && !complete && !failed && (
        <p className="text-caption text-muted">正在确认运行状态，请勿重复提交。</p>
      )}
      {needsConfirm ? (
        <div className="flex flex-col gap-2">
          <p className="text-muted">{confirmReplace
            ? "此方案会替换当前画布的 " + studio.nodes.length + " 个节点及其连线。"
            : "画布已有视频节点。继续会另建一组分镜，原工作流不变。"}</p>
          <button type="button" className="oc-iui-btn" disabled={locked} onClick={() => setConfirmed(true)}>
            {confirmReplace ? "检查替换方案" : "另建分镜组"}
          </button>
        </div>
      ) : (!linked || canRun) && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            {!linked && (
              <button type="button" className="oc-iui-btn grow" disabled={locked} onClick={() => void apply(false)}>
                {busy === "save" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Workflow size={14} aria-hidden />}
                {busy === "save" ? "保存中…" : confirmReplace ? "确认替换画布" : storyboard ? "加入画布" : "一键落画布"}
              </button>
            )}
            {offerRun && (
              <button type="button" className="oc-iui-btn is-primary grow" disabled={locked} onClick={() => void apply(true)}>
                {busy === "run" ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Play size={14} aria-hidden />}
                {busy === "run" ? "启动中…" : linked
                  ? failed ? "继续未完成节点" : binding?.director ? "运行本组待更新节点" : "运行已添加节点"
                  : storyboard ? "加入并开拍" : "落画布并运行"}
              </button>
            )}
            {!linked && confirmed && <button type="button" className="oc-iui-text-btn" disabled={locked} onClick={() => setConfirmed(false)}>取消</button>}
          </div>
          {offerRun && (
            <span className="text-caption text-muted">{linked ? "仅运行待更新节点" : "只加入画布不扣分"} · 生成可能消耗积分</span>
          )}
        </>
      )}
    </div>
  );
}
