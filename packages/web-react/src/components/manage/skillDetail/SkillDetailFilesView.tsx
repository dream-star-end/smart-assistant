import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileArchive,
  FileCode2,
  FileJson,
  FileText,
  Folder,
  FolderOpen,
} from "lucide-react";
import { type MutableRefObject, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../../lib/api";
import type { AuthSession, SkillDetail, SkillSummary } from "../../../lib/types";
import { cn } from "../../../lib/utils";
import { Alert, IconButton, Skeleton, useToast } from "../../ui";
import type { WorkbenchTab } from "../SkillEditor";
import { SkillMarkdownPreview, YamlHighlightedLine } from "./SkillMarkdownPreview";
import {
  SKILL_MD,
  type SkillFileEntry,
  type SkillFileResponse,
  type SkillFileTreeNode,
  buildSkillFileTree,
  copyTextToClipboard,
  detectCodeLanguage,
  flattenSkillFileTree,
  formatBytes,
  isMarkdownPath,
  normalizeSkillFileEntry,
  splitYamlFrontmatter,
  synthesizeSkillMarkdown,
} from "./skillFileHelpers";
import type { MarketplaceDetailWithPrecheck } from "./skillSafetyAndLifecycle";

export interface SkillDetailFilesViewProps {
  auth: AuthSession;
  skill: SkillSummary;
  detail: SkillDetail | null;
  marketDetail: MarketplaceDetailWithPrecheck | null;
  detailLoading: boolean;
  installedState: boolean;
  isWritable: boolean;
  selectedFile: string;
  onSelectFile: (path: string) => void;
  fileCacheRef: MutableRefObject<Map<string, SkillFileEntry>>;
  toolbarRight: ReactNode;
  onBackToOverview: () => void;
  onOpenWorkbench?: (tab: WorkbenchTab) => void;
}

/** 视图 B：二级技能文件树与源码/Markdown 阅读器。 */
export function SkillDetailFilesView({
  auth,
  skill,
  detail,
  marketDetail,
  detailLoading,
  installedState,
  isWritable,
  selectedFile,
  onSelectFile,
  fileCacheRef,
  toolbarRight,
  onBackToOverview,
  onOpenWorkbench,
}: SkillDetailFilesViewProps) {
  const toast = useToast();
  const [rootExpanded, setRootExpanded] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(() => new Set());
  const [mobileFilesOpen, setMobileFilesOpen] = useState(false);
  const [fileEntry, setFileEntry] = useState<SkillFileEntry | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [copiedYaml, setCopiedYaml] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const fileTree = useMemo(() => {
    if (!installedState && marketDetail) {
      const extraFiles = Object.keys(marketDetail.rawBundle ?? {});
      return buildSkillFileTree([SKILL_MD, ...extraFiles]);
    }
    return buildSkillFileTree(detail?.files);
  }, [detail?.files, installedState, marketDetail]);

  const flatFiles = useMemo(() => flattenSkillFileTree(fileTree), [fileTree]);

  useEffect(() => {
    if (!selectedFile) return;
    const cacheKey = `${skill.name}:${selectedFile}`;
    const cached = fileCacheRef.current.get(cacheKey);
    if (cached !== undefined) {
      setFileEntry(cached);
      setFileError(null);
      setFileLoading(false);
      return;
    }

    // 未安装市场技能：直接从 marketDetail.rawSkillMd / rawBundle 渲染
    if (!installedState && marketDetail) {
      const content =
        selectedFile === SKILL_MD
          ? marketDetail.rawSkillMd || marketDetail.rawArtifact || ""
          : (marketDetail.rawBundle?.[selectedFile] ?? "");
      const entry: SkillFileEntry = { content, isBinary: false, truncated: false };
      fileCacheRef.current.set(cacheKey, entry);
      setFileEntry(entry);
      setFileError(null);
      setFileLoading(false);
      return;
    }

    let alive = true;
    setFileLoading(true);
    setFileError(null);
    setFileEntry(null);

    const loadFile = async () => {
      try {
        const res = (await api.getSkillFile(auth, skill.name, selectedFile)) as SkillFileResponse;
        if (!alive) return;
        const entry = normalizeSkillFileEntry(res);
        fileCacheRef.current.set(cacheKey, entry);
        setFileEntry(entry);
      } catch (e) {
        if (!alive) return;
        if (selectedFile === SKILL_MD && (detail?.body || skill.description)) {
          const fallback: SkillFileEntry = {
            content: synthesizeSkillMarkdown(skill, detail),
            isBinary: false,
            truncated: false,
          };
          fileCacheRef.current.set(cacheKey, fallback);
          setFileEntry(fallback);
        } else {
          setFileError(apiErrorMessage(e, `读取 ${selectedFile} 失败`));
        }
      } finally {
        if (alive) setFileLoading(false);
      }
    };

    void loadFile();
    return () => {
      alive = false;
    };
  }, [selectedFile, auth, skill, detail, installedState, marketDetail, fileCacheRef]);

  const handleCopyYaml = useCallback(
    async (yamlText: string) => {
      const ok = await copyTextToClipboard(yamlText);
      if (ok) {
        setCopiedYaml(true);
        setTimeout(() => setCopiedYaml(false), 1800);
        toast("已复制 YAML 配置", "success");
      }
    },
    [toast],
  );

  const handleCopyCode = useCallback(
    async (codeText: string) => {
      const ok = await copyTextToClipboard(codeText);
      if (ok) {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
        toast("已复制文件内容", "success");
      }
    },
    [toast],
  );

  const toggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const parsedMarkdown = useMemo(() => {
    if (!fileEntry || fileEntry.isBinary || !isMarkdownPath(selectedFile)) return null;
    return splitYamlFrontmatter(fileEntry.content);
  }, [fileEntry, selectedFile]);
  const fileSizeLabel = formatBytes(fileEntry?.size);

  const renderTreeNodes = (nodes: SkillFileTreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.type === "dir") {
        const expanded = expandedDirs.has(node.path);
        return (
          <div key={node.path}>
            <button
              type="button"
              onClick={() => toggleDir(node.path)}
              aria-expanded={expanded}
              style={{ paddingLeft: `${depth * 14 + 8}px` }}
              className="flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-meta text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              {expanded ? (
                <ChevronDown size={13} className="shrink-0 text-faint" aria-hidden="true" />
              ) : (
                <ChevronRight size={13} className="shrink-0 text-faint" aria-hidden="true" />
              )}
              {expanded ? (
                <FolderOpen
                  size={14}
                  strokeWidth={1.75}
                  className="shrink-0 text-muted"
                  aria-hidden="true"
                />
              ) : (
                <Folder
                  size={14}
                  strokeWidth={1.75}
                  className="shrink-0 text-muted"
                  aria-hidden="true"
                />
              )}
              <span className="min-w-0 truncate">{node.name}</span>
            </button>
            {expanded && node.children && node.children.length > 0 && (
              <div className="mt-0.5">{renderTreeNodes(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }

      const active = selectedFile === node.path;
      const isJson = node.name.toLowerCase().endsWith(".json");
      const isMd = isMarkdownPath(node.name);
      return (
        <button
          key={node.path}
          type="button"
          onClick={() => onSelectFile(node.path)}
          aria-current={active ? "page" : undefined}
          style={{ paddingLeft: `${depth * 14 + 22}px` }}
          className={cn(
            "flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 text-left text-meta transition-colors",
            active
              ? "bg-sidebar-active font-medium text-fg"
              : "text-muted hover:bg-hover hover:text-fg",
          )}
        >
          {isMd ? (
            <FileText
              size={14}
              strokeWidth={1.75}
              className="shrink-0 text-muted"
              aria-hidden="true"
            />
          ) : isJson ? (
            <FileJson
              size={14}
              strokeWidth={1.75}
              className="shrink-0 text-muted"
              aria-hidden="true"
            />
          ) : (
            <FileCode2
              size={14}
              strokeWidth={1.75}
              className="shrink-0 text-muted"
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 truncate">{node.name}</span>
        </button>
      );
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-skill-modal-view="details">
      {/* 二级顶栏：左 `< 技能详情` 返回按钮 + 右相同工具栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-border px-4 py-3 max-sm:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setMobileFilesOpen(false);
              onBackToOverview();
            }}
            className="oc-btn-tactile inline-flex items-center gap-1 rounded-lg px-2 py-1 text-section font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronLeft size={16} strokeWidth={1.85} aria-hidden="true" />
            <span>技能详情</span>
          </button>
          <span className="hidden truncate font-mono text-caption text-faint sm:inline">
            {skill.name}
          </span>
        </div>
        {toolbarRight}
      </div>

      {/* 二级双栏内容：桌面端左文件树（md:176px / lg:200px）+ 右阅读器；<768px 顶部全宽文件选择胶囊 */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside
          aria-label="技能文件目录"
          className="hidden shrink-0 flex-col border-r border-border bg-bg/50 md:flex md:w-[176px] lg:w-[200px]"
        >
          <div className="px-3.5 pb-1.5 pt-3 text-caption font-medium text-faint">文件</div>
          <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
            {detailLoading && !detail && !marketDetail ? (
              <div className="flex flex-col gap-2 px-1.5 pt-1">
                <Skeleton className="h-6 w-full rounded-md" />
                <Skeleton className="h-6 w-4/5 rounded-md" />
                <Skeleton className="h-6 w-3/4 rounded-md" />
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  onClick={() => setRootExpanded((prev) => !prev)}
                  aria-expanded={rootExpanded}
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-meta font-medium text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {rootExpanded ? (
                    <ChevronDown size={13} className="shrink-0 text-faint" aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} className="shrink-0 text-faint" aria-hidden="true" />
                  )}
                  {rootExpanded ? (
                    <FolderOpen
                      size={14}
                      strokeWidth={1.75}
                      className="shrink-0 text-muted"
                      aria-hidden="true"
                    />
                  ) : (
                    <Folder
                      size={14}
                      strokeWidth={1.75}
                      className="shrink-0 text-muted"
                      aria-hidden="true"
                    />
                  )}
                  <span className="min-w-0 truncate">{skill.name}</span>
                </button>
                {rootExpanded && (
                  <div className="mt-0.5 flex flex-col gap-0.5">
                    {renderTreeNodes(fileTree, 1)}
                  </div>
                )}
              </div>
            )}
          </nav>
        </aside>

        <section
          aria-label="文件内容阅读器"
          className="flex min-w-0 flex-1 flex-col overflow-hidden bg-surface"
        >
          <div
            data-testid="skill-mobile-file-picker"
            className="shrink-0 border-b border-border/75 bg-bg/50 px-4 py-2.5 md:hidden"
          >
            <button
              type="button"
              data-testid="skill-mobile-file-trigger"
              aria-expanded={mobileFilesOpen}
              aria-label={`切换技能文件，当前：${selectedFile}`}
              onClick={() => setMobileFilesOpen((v) => !v)}
              className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border bg-surface px-3 py-2 text-left text-meta text-fg transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FolderOpen size={14} className="shrink-0 text-muted" aria-hidden="true" />
                <span className="truncate font-mono text-caption font-medium text-fg">
                  {selectedFile}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 text-caption text-faint">
                <span className="tabular-nums">{flatFiles.length} 个文件</span>
                <ChevronDown
                  size={14}
                  className={cn("transition-transform", mobileFilesOpen && "rotate-180")}
                  aria-hidden="true"
                />
              </span>
            </button>

            {mobileFilesOpen && (
              <div
                data-testid="skill-mobile-file-list"
                className="mt-2 max-h-52 space-y-0.5 overflow-y-auto rounded-xl border border-border bg-surface p-1.5 shadow-soft"
              >
                {flatFiles.map((node) => {
                  const active = selectedFile === node.path;
                  const isJson = node.name.toLowerCase().endsWith(".json");
                  const isMd = isMarkdownPath(node.name);
                  return (
                    <button
                      key={node.path}
                      type="button"
                      onClick={() => {
                        onSelectFile(node.path);
                        setMobileFilesOpen(false);
                      }}
                      className={cn(
                        "flex min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left font-mono text-caption transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "bg-sidebar-active font-medium text-fg"
                          : "text-muted hover:bg-hover hover:text-fg",
                      )}
                    >
                      {isMd ? (
                        <FileText size={13} className="shrink-0 text-muted" aria-hidden="true" />
                      ) : isJson ? (
                        <FileJson size={13} className="shrink-0 text-muted" aria-hidden="true" />
                      ) : (
                        <FileCode2 size={13} className="shrink-0 text-muted" aria-hidden="true" />
                      )}
                      <span className="min-w-0 truncate">{node.path}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-sm:px-4">
            {fileLoading ? (
              <div className="flex flex-col gap-3">
                <Skeleton className="h-24 w-full rounded-xl" />
                <Skeleton className="h-6 w-2/3 rounded-md" />
                <Skeleton className="h-4 w-full rounded-md" />
                <Skeleton className="h-4 w-5/6 rounded-md" />
              </div>
            ) : fileError ? (
              <Alert tone="danger" density="compact">
                {fileError}
              </Alert>
            ) : fileEntry?.isBinary ? (
              <div
                data-testid="skill-binary-file-card"
                className="oc-surface-recessed flex flex-col items-center justify-center gap-3 rounded-xl border border-border/80 px-6 py-12 text-center"
              >
                <span className="oc-icon-badge size-11 rounded-xl text-muted" aria-hidden="true">
                  <FileArchive size={20} strokeWidth={1.75} />
                </span>
                <div className="space-y-1">
                  <p className="break-all font-mono text-section font-semibold text-fg">
                    {selectedFile}
                  </p>
                  {fileSizeLabel && (
                    <p className="text-caption tabular-nums text-muted">
                      二进制文件 · {fileSizeLabel}
                    </p>
                  )}
                </div>
                <p className="max-w-sm text-meta leading-relaxed text-muted">
                  该文件为二进制资源（如图片、字体或压缩包），为避免乱码暂不在代码阅读器中直接展开文本。
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {fileEntry?.truncated && (
                  <div
                    data-testid="skill-truncated-banner"
                    className="rounded-xl border border-warning/30 bg-warning-soft/70 px-3.5 py-2 text-caption text-warning"
                  >
                    文件内容较长{fileSizeLabel ? `（共 ${fileSizeLabel}）` : ""}
                    ，当前已截断展示前段文本，完整内容请前往编辑工作台查看。
                  </div>
                )}

                {parsedMarkdown ? (
                  <div>
                    {parsedMarkdown.frontmatter !== null && (
                      <div
                        data-yaml-frontmatter=""
                        className="mb-6 overflow-hidden rounded-xl border border-border bg-code"
                      >
                        <div className="flex items-center justify-between border-b border-border/75 px-4 py-2">
                          <span className="text-caption font-medium tracking-wide text-muted">
                            YAML
                          </span>
                          <IconButton
                            size="sm"
                            shape="square"
                            aria-label="复制 YAML"
                            onClick={() => void handleCopyYaml(parsedMarkdown.frontmatter ?? "")}
                            className="size-7 text-muted hover:text-fg"
                          >
                            {copiedYaml ? (
                              <Check size={13} className="text-success" />
                            ) : (
                              <Copy size={13} strokeWidth={1.75} />
                            )}
                          </IconButton>
                        </div>
                        <pre className="overflow-x-auto px-4 py-3.5 font-mono text-body leading-relaxed">
                          <code>
                            {parsedMarkdown.frontmatter.split(/\r?\n/).map((line, i) => (
                              <div key={`${i}-${line.slice(0, 24)}`} className="min-h-[1.5em]">
                                <YamlHighlightedLine line={line} />
                              </div>
                            ))}
                          </code>
                        </pre>
                      </div>
                    )}
                    <div className="text-body text-fg">
                      <SkillMarkdownPreview
                        content={parsedMarkdown.body.trim() || "（该文档暂无正文内容）"}
                      />
                    </div>
                  </div>
                ) : (
                  <div
                    data-code-file-viewer=""
                    className="overflow-hidden rounded-xl border border-border bg-code"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-border/75 px-4 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-caption font-medium text-fg">
                          {selectedFile}
                        </span>
                        <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-micro font-medium text-muted">
                          {detectCodeLanguage(selectedFile)}
                        </span>
                      </div>
                      <IconButton
                        size="sm"
                        shape="square"
                        aria-label="复制文件内容"
                        onClick={() => void handleCopyCode(fileEntry?.content ?? "")}
                        className="size-7 shrink-0 text-muted hover:text-fg"
                      >
                        {copiedCode ? (
                          <Check size={13} className="text-success" />
                        ) : (
                          <Copy size={13} strokeWidth={1.75} />
                        )}
                      </IconButton>
                    </div>
                    <pre className="overflow-x-auto px-4 py-3.5 font-mono text-body leading-relaxed text-fg">
                      <code>{fileEntry?.content || "（空文件）"}</code>
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>

          {installedState && onOpenWorkbench && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border/70 bg-bg/40 px-5 py-2 text-caption text-muted">
              <span className="truncate font-mono text-faint">{selectedFile}</span>
              <button
                type="button"
                onClick={() => onOpenWorkbench(selectedFile === SKILL_MD ? "body" : "files")}
                className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 font-medium text-fg transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
              >
                <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                <span>{isWritable ? "在编辑工作台中修改" : "在编辑工作台中查看"}</span>
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
