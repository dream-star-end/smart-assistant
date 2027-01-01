import { ReportChoice, reportLabel } from "./ClusterReporting";
import type {
  ClusterModelTier,
  ClusterNode,
  ClusterTemplate,
  ClusterReportMode,
  CreateClusterNodeRequest,
} from "@openclaude/protocol/browser";
import { X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import type { PublicModel } from "../../lib/types";
import { ClusterIconGlyph, modelTierLabel } from "./ClusterNodeCard";
import { formatModelOptionLabel } from "./clusterModelFormat";

const TIER_CHOICES: readonly ClusterModelTier[] = ["fast", "balanced", "heavy"];

function TemplateGrid({
  templates,
  busy,
  onRecruit,
}: {
  templates: readonly ClusterTemplate[];
  busy: boolean;
  onRecruit: (tpl: ClusterTemplate) => void;
}) {
  return (
    <section className="space-y-2">
      <div className="text-meta font-semibold text-muted">推荐常驻岗位（一键招入）</div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {templates.map((tpl) => (
          <button
            key={tpl.key}
            type="button"
            disabled={busy}
            onClick={() => onRecruit(tpl)}
            className="flex items-start gap-2.5 rounded-xl border border-border bg-bg/50 p-3 text-left transition-colors hover:border-accent/50 hover:bg-hover disabled:opacity-50"
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
              <ClusterIconGlyph icon={tpl.icon} className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="truncate text-body font-semibold text-fg">{tpl.name}</span>
                <span className="shrink-0 rounded-full bg-surface px-1.5 py-0.5 text-micro text-muted ring-1 ring-border">
                  {modelTierLabel(tpl.modelTier, false)}
                </span>
              </div>
              <p className="mt-0.5 line-clamp-2 text-caption leading-snug text-faint">{tpl.role}</p>
              <p className="mt-1 text-caption text-accent">{reportLabel({reportMode:tpl.reportMode ?? (tpl.key === "alert-watch" ? "escalate" : "direct")})}</p>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

function CustomNodeIdentityFields({
  name,
  role,
  nameInputRef,
  onNameChange,
  onRoleChange,
}: {
  name: string;
  role: string;
  nameInputRef: RefObject<HTMLInputElement | null>;
  onNameChange: (v: string) => void;
  onRoleChange: (v: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
      <div className="space-y-1">
        <label htmlFor="cluster-new-name" className="text-caption font-medium text-muted">
          节点名称 *
        </label>
        <input
          ref={nameInputRef}
          id="cluster-new-name"
          type="text"
          required
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder="例如：竞品情报哨兵"
          className="oc-field-control w-full rounded-xl px-3 py-1.5 text-body text-fg outline-none"
        />
      </div>
      <div className="space-y-1">
        <label htmlFor="cluster-new-role" className="text-caption font-medium text-muted">
          岗位副标题
        </label>
        <input
          id="cluster-new-role"
          type="text"
          value={role}
          onChange={(e) => onRoleChange(e.target.value)}
          placeholder="例如：市场 · 每日发布追踪"
          className="oc-field-control w-full rounded-xl px-3 py-1.5 text-body text-fg outline-none"
        />
      </div>
    </div>
  );
}

function CustomNodeTierAndLinkFields({
  tier,
  connectTo,
  nodes,
  onTierChange,
  onConnectChange,
}: {
  tier: ClusterModelTier;
  connectTo: string;
  nodes: readonly ClusterNode[];
  onTierChange: (tier: ClusterModelTier) => void;
  onConnectChange: (nodeId: string) => void;
}) {
  return (
    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
      <div className="space-y-1">
        <span className="text-caption font-medium text-muted">模型档位</span>
        <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-bg/60 p-1">
          {TIER_CHOICES.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => onTierChange(option)}
              className={`rounded-lg py-1 text-caption font-medium transition-colors ${
                tier === option ? "bg-surface text-accent shadow-soft" : "text-muted hover:text-fg"
              }`}
            >
              {modelTierLabel(option, false)}
            </button>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <label htmlFor="cluster-new-connect" className="text-caption font-medium text-muted">
          协作连线（可选）
        </label>
        <select
          id="cluster-new-connect"
          value={connectTo}
          onChange={(e) => onConnectChange(e.target.value)}
          className="oc-field-control h-[34px] w-full rounded-xl px-2.5 text-meta text-fg outline-none"
        >
          <option value="">暂不连线</option>
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              连给「{n.name}」
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

function CustomNodeModelField({
  selectedModel,
  models,
  busy,
  onChange,
}: {
  selectedModel: string;
  models?: readonly PublicModel[];
  busy: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor="cluster-new-model" className="text-caption font-medium text-muted">
        指定具体模型（可选）
      </label>
      <select
        id="cluster-new-model"
        aria-label="指定具体模型"
        value={selectedModel}
        disabled={busy}
        onChange={(e) => onChange(e.target.value)}
        className="oc-field-control h-[34px] w-full rounded-xl px-2.5 text-meta text-fg outline-none disabled:opacity-50"
      >
        <option value="">自动按档位映射（推荐）</option>
        {(models ?? []).map((m) => (
          <option key={m.id} value={m.id} disabled={Boolean(m.degraded)}>
            {formatModelOptionLabel(m)}
          </option>
        ))}
      </select>
    </div>
  );
}

interface CustomNodeFormProps {
  nodes: readonly ClusterNode[];
  models?: readonly PublicModel[];
  busy: boolean;
  nameInputRef: RefObject<HTMLInputElement | null>;
  onClose: () => void;
  onCreate: (req: CreateClusterNodeRequest) => Promise<boolean>;
}

function CustomNodeForm({
  nodes,
  models,
  busy,
  nameInputRef,
  onClose,
  onCreate,
}: CustomNodeFormProps) {
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [tier, setTier] = useState<ClusterModelTier>("fast");
  const [selectedModel, setSelectedModel] = useState("");
  const [duty, setDuty] = useState("");
  const [connectTo, setConnectTo] = useState("");
  const [mode,setMode] = useState<ClusterReportMode>("direct");
  const [executor, setExecutor] = useState("research-assistant");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const ok = await onCreate({
      name: trimmed,
      targetAgentId: executor,
      role: role.trim() || "常驻协作者",
      modelTier: tier,
      model: selectedModel || undefined,
      duty: duty.trim() || "按需响应上游交接或手动唤醒，无实质进展回复 HEARTBEAT_OK。",
      reportMode: mode,
      connectToNodeId: connectTo || undefined,
    });
    if (ok) {
      setName("");
      setRole("");
      setSelectedModel("");
      setDuty("");
      setConnectTo("");
    }
  };

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="text-meta font-semibold text-muted">自定义常驻节点</div>
      <form onSubmit={handleSubmit} className="space-y-3">
        <label className="block text-meta text-muted">执行成员
          <select className="oc-field-control mt-1 h-11 w-full rounded-xl px-2 text-body text-fg sm:h-9"
            value={executor} disabled={busy} onChange={e => setExecutor(e.target.value)}>
            <option value="research-assistant">研究助手</option>
            <option value="coding-assistant">编程助手</option>
            <option value="personal-butler">个人管家</option>
            <option value="deep-writer-knowledge">写作助手</option>
            <option value="qa-automation-engineer">测试工程师</option>
          </select>
        </label>
        <CustomNodeIdentityFields
          name={name}
          role={role}
          nameInputRef={nameInputRef}
          onNameChange={setName}
          onRoleChange={setRole}
        />
        <ReportChoice value={mode} disabled={busy} onChange={v => {
          setMode(v);
          const hub=nodes.find(n=>n.isHub)?.id;
          if ((v === "escalate" || v === "handoff") && !connectTo && hub) setConnectTo(hub);
          if (connectTo === hub && (v === "direct" || v === "copy")) setConnectTo("");
        }} />
        <CustomNodeTierAndLinkFields
          tier={tier}
          connectTo={connectTo}
          nodes={nodes}
          onTierChange={setTier}
          onConnectChange={setConnectTo}
        />
        {connectTo && !nodes.find(n=>n.id===connectTo)?.isHub &&
          <p className="text-caption text-warning">专业岗位连线会额外交接任务，可能产生唤醒费用。</p>}
        {connectTo && nodes.find(n=>n.id===connectTo)?.isHub && (mode==="direct" || mode==="copy") &&
          <p className="text-caption text-muted">当前汇报方式不会自动唤醒个人助理。</p>}
        <CustomNodeModelField
          selectedModel={selectedModel}
          models={models}
          busy={busy}
          onChange={setSelectedModel}
        />
        <div className="space-y-1">
          <label htmlFor="cluster-new-duty" className="text-caption font-medium text-muted">
            岗位职责
          </label>
          <textarea
            id="cluster-new-duty"
            rows={2}
            value={duty}
            onChange={(e) => setDuty(e.target.value)}
            placeholder="描述巡检目标与触发下游的条件，无实质变化回复 HEARTBEAT_OK…"
            className="oc-field-control w-full resize-none rounded-xl px-3 py-2 text-meta text-fg outline-none"
          />
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-border bg-surface px-3.5 py-2 text-meta font-medium text-muted hover:bg-hover"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!name.trim() || busy}
            className="rounded-xl bg-accent px-4 py-2 text-meta font-medium text-accent-fg hover:bg-accent-strong disabled:opacity-45"
          >
            创建节点
          </button>
        </div>
      </form>
    </section>
  );
}

export interface ClusterCreateNodeModalProps {
  readonly open: boolean;
  readonly templates: readonly ClusterTemplate[];
  readonly nodes: readonly ClusterNode[];
  readonly models?: readonly PublicModel[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onRecruitTemplate: (tpl: ClusterTemplate) => Promise<void>;
  readonly onCreateCustom: (req: CreateClusterNodeRequest) => Promise<boolean>;
}

export function ClusterCreateNodeModal({
  open,
  templates,
  nodes,
  models,
  busy,
  onClose,
  onRecruitTemplate,
  onCreateCustom,
}: ClusterCreateNodeModalProps) {
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialogRef.current;
    if (!open || !el) return;
    if (el.showModal) el.showModal();
    else el.setAttribute("open", "");
    return () => el.close?.();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Do not open the mobile keyboard over the template picker.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      aria-label="新建常驻节点"
      data-testid="cluster-create-modal"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-black/25 p-4 backdrop-blur-md"
    >
      <div className="oc-dialog-in flex max-h-[88vh] w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-float">
        <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
          <div>
            <h2 className="text-title font-semibold text-fg">招入常驻节点</h2>
            <p className="mt-0.5 text-meta text-faint">
              岗位独立履职，按所选方式汇报。创建后按需唤醒，不会自动巡检。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭新建弹窗"
            onClick={onClose}
            className="rounded-lg p-1.5 text-faint hover:bg-hover hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4 [scrollbar-width:thin]">
          <TemplateGrid
            templates={templates}
            busy={busy}
            onRecruit={(tpl) => void onRecruitTemplate(tpl)}
          />
          <CustomNodeForm
            nodes={nodes}
            models={models}
            busy={busy}
            nameInputRef={nameInputRef}
            onClose={onClose}
            onCreate={onCreateCustom}
          />
        </div>
      </div>
    </dialog>
  );
}
