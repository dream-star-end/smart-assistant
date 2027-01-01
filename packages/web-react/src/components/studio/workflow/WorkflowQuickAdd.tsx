// OCV5-1378 Quick-add helpers for workflow canvas:
// 1) WorkflowPortDropMenu: smart downstream node popup when dropping a wire on empty canvas.
// 2) WorkflowPaletteSidebar: collapsible 240px left drawer with Nodes / Assets / Templates tabs.

import {
  BookmarkPlus,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Layers,
  LayoutTemplate,
  Music2,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDeveloperMode } from "../../../lib/developerMode";
import { UPLOAD_AUDIO_TYPES, UPLOAD_IMAGE_TYPES } from "../../../lib/studio/api";
import type { ProvidersView, StudioAsset, StudioTake } from "../../../lib/studio/types";
import {
  PORT_COLORS,
  PORT_LABELS,
  WORKFLOW_NODE_KINDS,
  WORKFLOW_NODE_SPECS,
  type WorkflowNodeKind,
  type WorkflowPortType,
  type WorkflowTemplate,
} from "../../../lib/studio/workflowTypes";
import type { AuthSession } from "../../../lib/types";
import { useConfirm } from "../../ui/ConfirmDialog";
import { MediaThumb } from "../MediaThumb";
import { recommendedNodesForPort } from "./graphLayout";
import { filmNodePaused } from "../../../lib/studio/filmState";
import { getNodeKindAvailability, nodeKindIcon } from "./WorkflowNode";

const ASSET_KIND_LABELS: Record<string, string> = {
  character: "角色设定",
  scene: "场景设定",
  prop: "道具设定",
  reference: "参考素材",
  upload: "上传素材",
  voice: "配音素材",
  music: "音乐素材",
};

const UPLOAD_ACCEPT = [...UPLOAD_IMAGE_TYPES, ...UPLOAD_AUDIO_TYPES].join(",");

export interface WorkflowPortDropMenuProps {
  filmFeatures?: ProvidersView["filmFeatures"];
  sourcePortType: WorkflowPortType;
  screenPosition: { x: number; y: number };
  viewport?: { width: number; height: number };
  onPick: (kind: WorkflowNodeKind, targetPort: string) => void;
  onClose: () => void;
}

export function WorkflowPortDropMenu(props: WorkflowPortDropMenuProps) {
  const { sourcePortType, screenPosition, viewport, onPick, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const options = useMemo(() => recommendedNodesForPort(sourcePortType)
    .filter(item => !filmNodePaused(item.kind, props.filmFeatures)), [sourcePortType, props.filmFeatures]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [onClose]);

  const menuW = 248;
  const menuH = Math.min(340, 52 + options.length * 48);
  const maxX = Math.max(12, (viewport?.width ?? 1024) - menuW - 12);
  const maxY = Math.max(12, (viewport?.height ?? 700) - menuH - 12);
  const left = Math.max(12, Math.min(maxX, screenPosition.x));
  const top = Math.max(12, Math.min(maxY, screenPosition.y));

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="添加兼容下游节点"
      className="absolute z-30 rounded-lg border border-border-strong bg-elevated shadow-float overflow-hidden"
      style={{ left, top, width: menuW }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{ background: PORT_COLORS[sourcePortType] }}
          />
          <span>连接「{PORT_LABELS[sourcePortType]}」到…</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭菜单"
          className="rounded p-0.5 text-faint hover:bg-hover hover:text-fg"
        >
          <X size={13} />
        </button>
      </div>

      <div className="max-h-[280px] overflow-y-auto p-1.5 space-y-0.5">
        {options.map((item) => {
          const Icon = nodeKindIcon(item.kind);
          return (
            <button
              key={item.kind}
              type="button"
              role="menuitem"
              onClick={() => onPick(item.kind, item.targetPort)}
              className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
            >
              <span className="mt-0.5 inline-flex h-6 w-6 flex-none items-center justify-center rounded-md bg-accent-soft text-accent">
                <Icon size={13} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1">
                  <span className="truncate text-meta font-medium text-fg">
                    {item.spec.label}
                  </span>
                  <span className="flex-none rounded bg-hover px-1 py-0.5 text-micro text-faint">
                    → {item.targetPortLabel}
                  </span>
                </div>
                <p className="truncate text-caption text-faint">{item.spec.description}</p>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface WorkflowPaletteSidebarProps {
  auth: AuthSession;
  assets: readonly StudioAsset[];
  templates: readonly WorkflowTemplate[];
  providers?: ProvidersView;
  collapsed: boolean;
  hasNodes: boolean;
  onToggleCollapsed: () => void;
  onAddNode: (
    kind: WorkflowNodeKind,
    configOverride?: Record<string, unknown>,
    labelOverride?: string,
  ) => void;
  onApplyTemplate?: (templateId: string, replace?: boolean) => Promise<unknown> | void;
  onSaveTemplate?: (name: string, description?: string) => Promise<unknown> | void;
  onDeleteTemplate?: (templateId: string) => Promise<unknown> | void;
  onUploadAsset?: (file: File) => Promise<unknown> | void;
}

type PaletteTab = "nodes" | "assets" | "templates";

const CATEGORY_GROUPS: ReadonlyArray<{
  key: "source" | "generate" | "process" | "branch" | "compose";
  label: string;
}> = [
  { key: "source", label: "输入" },
  { key: "generate", label: "生成" },
  { key: "process", label: "处理" },
  { key: "branch", label: "对比" },
  { key: "compose", label: "合成" },
];

function assetToMediaKind(asset: StudioAsset): "image" | "audio" | "video" {
  const mime = typeof asset.meta?.mime === "string" ? asset.meta.mime : "";
  if (asset.kind === "voice" || mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  return "image";
}

function assetPreviewTake(asset: StudioAsset): StudioTake | null {
  if (!asset.blobSha) return null;
  const mediaKind = assetToMediaKind(asset);
  if (mediaKind === "audio") return null;
  return {
    id: `asset-${asset.id}`,
    ownerKind: mediaKind === "video" ? "shot_video" : "shot_frame",
    ownerId: asset.id,
    version: 1,
    provider: "upload",
    model: "asset",
    op: "upload",
    status: "succeeded",
    errorCode: null,
    costCredits: "0",
    qa: null,
    blobSha: asset.blobSha,
    createdAt: asset.createdAt,
    finishedAt: asset.createdAt,
  };
}

export function WorkflowPaletteSidebar(props: WorkflowPaletteSidebarProps) {
  const {
    auth,
    assets,
    templates,
    providers,
    collapsed,
    hasNodes,
    onToggleCollapsed,
    onAddNode,
    onApplyTemplate,
    onSaveTemplate,
    onDeleteTemplate,
    onUploadAsset,
  } = props;

  const [developerMode] = useDeveloperMode();
  const [confirm, confirmEl] = useConfirm();
  const [tab, setTab] = useState<PaletteTab>("nodes");
  const [tplName, setTplName] = useState("");
  const [savingTpl, setSavingTpl] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [confirmTplId, setConfirmTplId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const groupedNodes = useMemo(
    () =>
      CATEGORY_GROUPS.map((g) => ({
        ...g,
        items: WORKFLOW_NODE_KINDS.map((k) => WORKFLOW_NODE_SPECS[k]).filter(
          (spec) => spec.category === g.key && !filmNodePaused(spec.kind, providers?.filmFeatures),
        ),
      })).filter(g => g.items.length > 0),
    [providers?.filmFeatures],
  );

  if (collapsed) {
    return (
      <div className="contents">
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label="展开工作流积木栏"
          className="absolute top-3 left-3 z-[15] inline-flex items-center gap-0.5 h-[34px] px-2 rounded-lg border border-border-strong bg-surface text-fg shadow-soft cursor-pointer hover:bg-hover [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:justify-center"
        >
          <Layers size={15} />
          <ChevronRight size={14} />
        </button>
        {confirmEl}
      </div>
    );
  }

  const handleSaveTemplate = async () => {
    const clean = tplName.trim();
    if (!clean || !onSaveTemplate || savingTpl) return;
    setSavingTpl(true);
    try {
      await onSaveTemplate(clean);
      setTplName("");
    } catch {
      // Error is surfaced by parent callback wrapper
    } finally {
      setSavingTpl(false);
    }
  };

  const handleFileChange = async (file: File | undefined) => {
    if (!file || !onUploadAsset) return;
    setUploading(true);
    try {
      await onUploadAsset(file);
    } catch {
      // Error is surfaced by parent callback wrapper
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleApplyTemplateClick = (templateId: string, replace: boolean) => {
    setConfirmTplId(null);
    if (!onApplyTemplate) return;
    void Promise.resolve(onApplyTemplate(templateId, replace)).catch(() => {});
  };

  return (
    <div className="contents">
      <button
        type="button"
        aria-label="关闭积木栏遮罩"
        onClick={onToggleCollapsed}
        className="hidden max-md:block absolute inset-0 z-[24] border-0 bg-black/35 p-0"
      />
      <aside
        className="w-60 max-md:w-[min(280px,84vw)] flex-none flex flex-col h-full border-r border-border bg-surface z-[12] max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-[25] max-md:shadow-float"
        aria-label="工作流积木与模板面板"
        onPointerDown={(e) => e.stopPropagation()}
      >
      {/* Header + Tabs */}
      <div className="flex items-center justify-between border-b border-border px-2.5 py-2">
        <div role="tablist" aria-label="面板分类" className="flex items-center gap-0.5">
          {(
            [
              ["nodes", "积木", Layers],
              ["assets", "资产", FolderOpen],
              ["templates", "模板", LayoutTemplate],
            ] as const
          ).map(([id, label, TabIcon]) => {
            const active = tab === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(id)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-meta font-medium transition-colors ${
                  active
                    ? "bg-accent-soft text-accent"
                    : "text-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <TabIcon size={12} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-label="收起积木栏"
          className="rounded-md p-1 text-faint hover:bg-hover hover:text-fg"
        >
          <ChevronLeft size={14} />
        </button>
      </div>

      {/* Tab Body */}
      <div className="wf-palette-body flex-1 min-h-0 overflow-y-auto p-2.5">
        {tab === "nodes" && (
          <div className="space-y-3">
            {groupedNodes.map((group) => (
              <section key={group.key} className="space-y-1">
                <h4 className="px-1 text-caption font-semibold uppercase tracking-wider text-faint">
                  {group.label}
                </h4>
                <div className="space-y-1">
                  {group.items.map((spec) => {
                    const Icon = nodeKindIcon(spec.kind);
                    const avail = getNodeKindAvailability(spec.kind, providers);
                    return (
                      <button
                        key={spec.kind}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData("application/x-studio-node-kind", spec.kind);
                          e.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => {
                          if (
                            spec.kind === "gen_sfx" &&
                            providers?.creative &&
                            !providers.creative.sfx
                          ) {
                            onAddNode(spec.kind, {
                              mode: "ambient",
                              sound: "rain",
                              seconds: 5,
                            });
                          } else {
                            onAddNode(spec.kind);
                          }
                        }}
                        className={`flex w-full items-center gap-2 px-[7px] py-1.5 rounded-md border border-border bg-bg cursor-pointer transition-colors duration-150 hover:border-accent hover:bg-elevated ${avail.available ? "" : "opacity-65"}`}
                        title={
                          avail.available
                            ? `${spec.description}（点击或拖入画布）`
                            : `${spec.description}（当前能力${avail.reason ?? "未开通"}）`
                        }
                      >
                        <span className="inline-flex h-6 w-6 flex-none items-center justify-center rounded-md bg-hover text-accent">
                          <Icon size={13} />
                        </span>
                        <div className="min-w-0 flex-1 text-left">
                          <div className="flex items-center gap-1">
                            <span className="truncate text-meta font-medium text-fg">
                              {spec.label}
                            </span>
                            {avail.available && avail.badge && (
                              <span className="flex-none rounded bg-success-soft px-1 py-px text-micro font-medium text-success">
                                {avail.badge}
                              </span>
                            )}
                            {!avail.available && (
                              <span className="flex-none rounded bg-warning-soft px-1 py-px text-micro font-medium text-warning">
                                {avail.reason ?? "未开通"}
                              </span>
                            )}
                          </div>
                          <div className="truncate text-micro text-faint">{spec.description}</div>
                        </div>
                        <Plus size={12} className="flex-none text-faint" />
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}

        {tab === "assets" && (
          <div className="space-y-2.5">
            {onUploadAsset && (
              <>
                <input
                  ref={fileRef}
                  type="file"
                  accept={UPLOAD_ACCEPT}
                  className="hidden"
                  onChange={(e) => void handleFileChange(e.target.files?.[0])}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border-strong bg-bg/60 px-2.5 py-2 text-meta font-medium text-fg transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
                >
                  <Upload size={13} />
                  <span>{uploading ? "上传中…" : "上传图片 / 音频素材"}</span>
                </button>
              </>
            )}

            {assets.length === 0 ? (
              <p className="py-6 text-center text-meta text-faint">
                暂无项目素材，上传后点选即可生成素材节点
              </p>
            ) : (
              <div className="space-y-1.5">
                {assets.map((asset) => {
                  const mediaKind = assetToMediaKind(asset);
                  const preview = assetPreviewTake(asset);
                  return (
                    <button
                      key={asset.id}
                      type="button"
                      onClick={() =>
                        onAddNode(
                          "source_asset",
                          {
                            assetId: asset.id,
                            blobSha: asset.blobSha ?? "",
                            mediaKind,
                            name: asset.name,
                          },
                          asset.name,
                        )
                      }
                      className="flex w-full items-center gap-2 px-[7px] py-1.5 rounded-md border border-border bg-bg cursor-pointer transition-colors duration-150 hover:border-accent hover:bg-elevated"
                    >
                      <div className="h-8 w-8 flex-none overflow-hidden rounded-md bg-sidebar flex items-center justify-center">
                        {preview ? (
                          <MediaThumb auth={auth} take={preview} className="h-full w-full" />
                        ) : (
                          <Music2 size={14} className="text-muted" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 text-left">
                        <div className="truncate text-meta font-medium text-fg">
                          {asset.name}
                        </div>
                        <div className="text-micro text-faint">
                          {developerMode ? asset.kind : (ASSET_KIND_LABELS[asset.kind] ?? "项目素材")}
                        </div>
                      </div>
                      <Plus size={12} className="flex-none text-faint" />
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === "templates" && (
          <div className="space-y-2.5">
            {onSaveTemplate && (
              <div className="rounded-lg border border-border bg-bg/60 p-2 space-y-1.5">
                <div className="text-caption font-medium text-muted">存当前画布为模板</div>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    className="h-7 px-[7px] rounded-sm border border-border-strong bg-bg text-fg text-meta outline-none focus:border-accent flex-1 min-w-0"
                    placeholder="输入模板名称…"
                    aria-label="模板名称"
                    value={tplName}
                    onChange={(e) => setTplName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleSaveTemplate();
                    }}
                  />
                  <button
                    type="button"
                    disabled={!hasNodes || !tplName.trim() || savingTpl}
                    onClick={() => void handleSaveTemplate()}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2 text-caption font-medium text-accent-fg disabled:opacity-40"
                    title="保存当前画布为个人模板"
                  >
                    <BookmarkPlus size={12} />
                    保存
                  </button>
                </div>
              </div>
            )}

            {templates.length === 0 ? (
              <p className="py-6 text-center text-meta text-faint">暂无可用模板</p>
            ) : (
              <div className="space-y-1.5">
                {templates.map((tpl) => (
                  <WorkflowTemplateItem
                    key={tpl.id}
                    tpl={tpl}
                    hasNodes={hasNodes}
                    isConfirming={confirmTplId === tpl.id}
                    canApply={Boolean(onApplyTemplate)}
                    canDelete={Boolean(!tpl.builtin && onDeleteTemplate)}
                    onDelete={async () => {
                      const ok = await confirm({
                        title: `删除模板「${tpl.name}」？`,
                        body: "删除后该自建模板将永久移除，无法恢复。",
                        confirmText: "删除模板",
                        cancelText: "取消",
                        danger: true,
                      });
                      if (ok !== true) return;
                      void Promise.resolve(onDeleteTemplate?.(tpl.id)).catch(() => {
                        /* deletion error is handled by caller */
                      });
                    }}
                    onRequestConfirm={() => setConfirmTplId(tpl.id)}
                    onCancelConfirm={() => setConfirmTplId(null)}
                    onApply={(replace) => handleApplyTemplateClick(tpl.id, replace)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      </aside>
      {confirmEl}
    </div>
  );
}

function WorkflowTemplateItem({
  tpl,
  hasNodes,
  isConfirming,
  canApply,
  canDelete,
  onDelete,
  onRequestConfirm,
  onCancelConfirm,
  onApply,
}: {
  tpl: WorkflowTemplate;
  hasNodes: boolean;
  isConfirming: boolean;
  canApply: boolean;
  canDelete: boolean;
  onDelete: () => void;
  onRequestConfirm: () => void;
  onCancelConfirm: () => void;
  onApply: (replace: boolean) => void;
}) {
  return (
    <div className="rounded-lg border border-border bg-surface p-2 space-y-1.5">
      <div className="flex items-start justify-between gap-1">
        <div className="min-w-0">
          <div className="flex items-center gap-1">
            <span className="truncate text-meta font-semibold text-fg">{tpl.name}</span>
            <span className="flex-none rounded bg-hover px-1 py-0.5 text-micro text-faint">
              {tpl.builtin ? "内置" : "自建"}
            </span>
          </div>
          <p className="mt-0.5 line-clamp-2 text-caption text-muted">{tpl.description}</p>
        </div>
        {canDelete && (
          <button
            type="button"
            onClick={onDelete}
            aria-label={`删除模板 ${tpl.name}`}
            className="rounded p-1 text-faint hover:bg-hover hover:text-danger [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11 [@media(hover:none)]:inline-flex [@media(hover:none)]:items-center [@media(hover:none)]:justify-center"
          >
            <Trash2 size={12} />
          </button>
        )}
      </div>
      <div className="flex items-center justify-between text-micro text-faint">
        <span>{tpl.graph.nodes.length} 个节点</span>
        {canApply && !isConfirming && (
          <button
            type="button"
            onClick={() => (hasNodes ? onRequestConfirm() : onApply(true))}
            className="rounded-md bg-accent-soft px-2 py-0.5 text-caption font-medium text-accent hover:bg-accent hover:text-accent-fg"
          >
            一键套用
          </button>
        )}
      </div>
      {canApply && isConfirming && (
        <div
          className="rounded-md border border-warning/40 bg-warning-soft/50 p-1.5 space-y-1.5"
          role="alertdialog"
          aria-label={`确认套用模板 ${tpl.name}`}
        >
          <p className="text-micro text-fg">当前画布已有节点，替换将清空现有工作流：</p>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => onApply(true)}
              className="rounded bg-danger px-2 py-0.5 text-micro font-medium text-danger-fg hover:opacity-90"
            >
              替换画布
            </button>
            <button
              type="button"
              onClick={() => onApply(false)}
              className="rounded bg-accent px-2 py-0.5 text-micro font-medium text-accent-fg hover:opacity-90"
            >
              追加到画布
            </button>
            <button
              type="button"
              onClick={onCancelConfirm}
              className="rounded bg-hover px-2 py-0.5 text-micro text-muted hover:text-fg"
            >
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
