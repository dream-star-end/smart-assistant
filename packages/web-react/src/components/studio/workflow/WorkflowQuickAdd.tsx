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
import type { StudioAsset, StudioTake } from "../../../lib/studio/types";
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
import { MediaThumb } from "../MediaThumb";
import { recommendedNodesForPort } from "./graphLayout";
import { nodeKindIcon } from "./WorkflowNode";

export interface WorkflowPortDropMenuProps {
  sourcePortType: WorkflowPortType;
  screenPosition: { x: number; y: number };
  viewport?: { width: number; height: number };
  onPick: (kind: WorkflowNodeKind, targetPort: string) => void;
  onClose: () => void;
}

export function WorkflowPortDropMenu(props: WorkflowPortDropMenuProps) {
  const { sourcePortType, screenPosition, viewport, onPick, onClose } = props;
  const menuRef = useRef<HTMLDivElement>(null);
  const options = useMemo(() => recommendedNodesForPort(sourcePortType), [sourcePortType]);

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
        <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-fg">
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
                  <span className="truncate text-[12px] font-medium text-fg">
                    {item.spec.label}
                  </span>
                  <span className="flex-none rounded bg-hover px-1 py-0.5 text-[10px] text-faint">
                    → {item.targetPortLabel}
                  </span>
                </div>
                <p className="truncate text-[10.5px] text-faint">{item.spec.description}</p>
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
    collapsed,
    hasNodes,
    onToggleCollapsed,
    onAddNode,
    onApplyTemplate,
    onSaveTemplate,
    onDeleteTemplate,
    onUploadAsset,
  } = props;

  const [tab, setTab] = useState<PaletteTab>("nodes");
  const [tplName, setTplName] = useState("");
  const [savingTpl, setSavingTpl] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const groupedNodes = useMemo(
    () =>
      CATEGORY_GROUPS.map((g) => ({
        ...g,
        items: WORKFLOW_NODE_KINDS.map((k) => WORKFLOW_NODE_SPECS[k]).filter(
          (spec) => spec.category === g.key,
        ),
      })),
    [],
  );

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapsed}
        aria-label="展开工作流积木栏"
        className="absolute top-3 left-3 z-[15] inline-flex items-center gap-0.5 h-[34px] px-2 rounded-[10px] border border-border-strong bg-surface text-fg shadow-soft cursor-pointer hover:bg-hover"
      >
        <Layers size={15} />
        <ChevronRight size={14} />
      </button>
    );
  }

  const handleSaveTemplate = async () => {
    const clean = tplName.trim();
    if (!clean || !onSaveTemplate || savingTpl) return;
    setSavingTpl(true);
    try {
      await onSaveTemplate(clean);
      setTplName("");
    } finally {
      setSavingTpl(false);
    }
  };

  const handleFileChange = async (file: File | undefined) => {
    if (!file || !onUploadAsset) return;
    setUploading(true);
    try {
      await onUploadAsset(file);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <aside
      className="w-60 flex-none flex flex-col h-full border-r border-border bg-surface z-[12]"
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
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors ${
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
      <div className="flex-1 min-h-0 overflow-y-auto p-2.5">
        {tab === "nodes" && (
          <div className="space-y-3">
            {groupedNodes.map((group) => (
              <section key={group.key} className="space-y-1">
                <h4 className="px-1 text-[10.5px] font-semibold uppercase tracking-wider text-faint">
                  {group.label}
                </h4>
                <div className="space-y-1">
                  {group.items.map((spec) => {
                    const Icon = nodeKindIcon(spec.kind);
                    return (
                      <button
                        key={spec.kind}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData("application/x-studio-node-kind", spec.kind);
                          e.dataTransfer.effectAllowed = "copy";
                        }}
                        onClick={() => onAddNode(spec.kind)}
                        className="flex w-full items-center gap-2 px-[7px] py-1.5 rounded-[9px] border border-border bg-bg cursor-pointer transition-colors duration-150 hover:border-accent hover:bg-elevated"
                        title={`${spec.description}（点击或拖入画布）`}
                      >
                        <span className="inline-flex h-6 w-6 flex-none items-center justify-center rounded-md bg-hover text-accent">
                          <Icon size={13} />
                        </span>
                        <div className="min-w-0 flex-1 text-left">
                          <div className="truncate text-[12px] font-medium text-fg">
                            {spec.label}
                          </div>
                          <div className="truncate text-[10px] text-faint">{spec.description}</div>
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
                  accept="image/*,audio/*,video/*"
                  className="hidden"
                  onChange={(e) => void handleFileChange(e.target.files?.[0])}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileRef.current?.click()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border-strong bg-bg/60 px-2.5 py-2 text-[12px] font-medium text-fg transition-colors hover:border-accent hover:text-accent disabled:opacity-50"
                >
                  <Upload size={13} />
                  <span>{uploading ? "上传中…" : "上传图片 / 音频素材"}</span>
                </button>
              </>
            )}

            {assets.length === 0 ? (
              <p className="py-6 text-center text-[11.5px] text-faint">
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
                      className="flex w-full items-center gap-2 px-[7px] py-1.5 rounded-[9px] border border-border bg-bg cursor-pointer transition-colors duration-150 hover:border-accent hover:bg-elevated"
                    >
                      <div className="h-8 w-8 flex-none overflow-hidden rounded-md bg-sidebar flex items-center justify-center">
                        {preview ? (
                          <MediaThumb auth={auth} take={preview} className="h-full w-full" />
                        ) : (
                          <Music2 size={14} className="text-muted" />
                        )}
                      </div>
                      <div className="min-w-0 flex-1 text-left">
                        <div className="truncate text-[12px] font-medium text-fg">
                          {asset.name}
                        </div>
                        <div className="text-[10px] text-faint">{asset.kind}</div>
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
                <div className="text-[11px] font-medium text-muted">存当前画布为模板</div>
                <div className="flex items-center gap-1">
                  <input
                    type="text"
                    className="h-7 px-[7px] rounded-[7px] border border-border-strong bg-bg text-fg text-[11.5px] outline-none focus:border-accent flex-1 min-w-0"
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
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-medium text-accent-fg disabled:opacity-40"
                    title="保存当前画布为个人模板"
                  >
                    <BookmarkPlus size={12} />
                    保存
                  </button>
                </div>
              </div>
            )}

            {templates.length === 0 ? (
              <p className="py-6 text-center text-[11.5px] text-faint">暂无可用模板</p>
            ) : (
              <div className="space-y-1.5">
                {templates.map((tpl) => (
                  <div
                    key={tpl.id}
                    className="rounded-lg border border-border bg-surface p-2 space-y-1.5"
                  >
                    <div className="flex items-start justify-between gap-1">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1">
                          <span className="truncate text-[12px] font-semibold text-fg">
                            {tpl.name}
                          </span>
                          <span className="flex-none rounded bg-hover px-1 py-0.5 text-[9.5px] text-faint">
                            {tpl.builtin ? "内置" : "自建"}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[10.5px] text-muted">
                          {tpl.description}
                        </p>
                      </div>
                      {!tpl.builtin && onDeleteTemplate && (
                        <button
                          type="button"
                          onClick={() => void onDeleteTemplate(tpl.id)}
                          aria-label={`删除模板 ${tpl.name}`}
                          className="rounded p-1 text-faint hover:bg-danger-soft hover:text-danger"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-faint">
                      <span>{tpl.graph.nodes.length} 个节点</span>
                      {onApplyTemplate && (
                        <button
                          type="button"
                          onClick={() => void onApplyTemplate(tpl.id, true)}
                          className="rounded-md bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent hover:bg-accent hover:text-accent-fg"
                        >
                          一键套用
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
