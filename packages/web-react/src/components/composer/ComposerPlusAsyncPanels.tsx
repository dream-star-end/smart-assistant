import { Check, Loader2, Sparkles } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, fetchJsonWithCredentials } from "../../lib/api";
import type { AuthSession, ProjectAsset, SkillSummary } from "../../lib/types";
import { cn } from "../../lib/utils";
import type {
  ComposerAuthInput,
  ComposerLibraryFileRef,
  ComposerSkillRef,
} from "../ComposerPlusMenu";
import {
  fetchComposerSkillsWithAuth,
  filterComposerSkills,
  subscribeSkillsCatalogChanged,
} from "./composerSkillsHelper";

const LibraryFileTileLazy = lazy(() =>
  import("../library/LibraryFileVisual").then((m) => ({ default: m.LibraryFileTile })),
);

function isAuthSession(auth: ComposerAuthInput): auth is AuthSession {
  return (
    typeof auth === "object" &&
    auth !== null &&
    "snapshot" in auth &&
    typeof (auth as AuthSession).snapshot === "function"
  );
}

function formatFileSize(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchLibraryAssetsWithAuth(auth: ComposerAuthInput): Promise<ProjectAsset[]> {
  if (isAuthSession(auth)) {
    return api.searchProjectAssets(auth, "", { limit: 20 });
  }
  const headers = auth && typeof auth === "object" ? auth : undefined;
  const data = await fetchJsonWithCredentials<{ assets?: ProjectAsset[] }>(
    "/api/project-assets?limit=20",
    headers,
  );
  return Array.isArray(data?.assets) ? data.assets : [];
}

export default function ComposerPlusAsyncPanels({
  panel,
  auth,
  query,
  selectedSkillNames,
  selectedLibraryIds,
  onSelectSkill,
  onSelectLibraryFile,
  onClose,
  handleSubPanelKeyDown,
  subListRef,
  renderSubPanelHeader,
}: {
  panel: "skills" | "library";
  auth?: ComposerAuthInput;
  query: string;
  selectedSkillNames?: ReadonlySet<string>;
  selectedLibraryIds?: ReadonlySet<string>;
  onSelectSkill?: (skill: ComposerSkillRef) => void;
  onSelectLibraryFile?: (file: ComposerLibraryFileRef) => void;
  onClose: () => void;
  handleSubPanelKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => void;
  subListRef: RefObject<HTMLDivElement | null>;
  renderSubPanelHeader: (title: string, searchPlaceholder: string) => ReactNode;
}) {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [skillsStatus, setSkillsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const skillsStatusRef = useRef(skillsStatus);
  skillsStatusRef.current = skillsStatus;
  const skillsReqIdRef = useRef(0);

  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [assetsStatus, setAssetsStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const assetsReqIdRef = useRef(0);

  const loadSkills = useCallback(
    (opts?: { silent?: boolean }) => {
      const reqId = ++skillsReqIdRef.current;
      if (!opts?.silent) {
        setSkillsStatus("loading");
      }
      void fetchComposerSkillsWithAuth(auth)
        .then((list) => {
          if (skillsReqIdRef.current !== reqId) return;
          setSkills(list);
          setSkillsStatus("ready");
        })
        .catch(() => {
          if (skillsReqIdRef.current !== reqId) return;
          if (!opts?.silent || skillsStatusRef.current !== "ready") {
            setSkillsStatus("error");
          }
        });
    },
    [auth],
  );

  const loadAssets = useCallback(() => {
    const reqId = ++assetsReqIdRef.current;
    setAssetsStatus("loading");
    void import("../library/LibraryFileVisual").catch(() => {});
    void fetchLibraryAssetsWithAuth(auth)
      .then((list) => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssets(list);
        setAssetsStatus("ready");
      })
      .catch(() => {
        if (assetsReqIdRef.current !== reqId) return;
        setAssetsStatus("error");
      });
  }, [auth]);

  useEffect(
    () => () => {
      skillsReqIdRef.current += 1;
      assetsReqIdRef.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (panel === "skills") {
      loadSkills({ silent: skillsStatusRef.current === "ready" });
    } else if (panel === "library" && assetsStatus === "idle") {
      loadAssets();
    }
  }, [panel, assetsStatus, loadSkills, loadAssets]);

  useEffect(() => {
    if (panel !== "skills") return;
    return subscribeSkillsCatalogChanged(() => {
      loadSkills({ silent: skillsStatusRef.current === "ready" });
    });
  }, [panel, loadSkills]);

  const enabledSkillsCount = useMemo(
    () => filterComposerSkills(skills, "", { onlyEnabled: true }).length,
    [skills],
  );

  const filteredSkills = useMemo(
    () => filterComposerSkills(skills, query, { onlyEnabled: true }),
    [skills, query],
  );

  const filteredAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return assets;
    return assets.filter((a) => a.name.toLowerCase().includes(q));
  }, [assets, query]);

  if (panel === "skills") {
    return (
      <div
        data-testid="composer-menu-skills-panel"
        onKeyDown={handleSubPanelKeyDown}
        className="flex flex-col"
      >
        {renderSubPanelHeader("使用技能", "搜索已安装技能…")}
        <div ref={subListRef} className="max-h-60 overflow-y-auto">
          {skillsStatus === "loading" && (
            <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
              <Loader2 size={14} className="animate-spin" />
              <span>正在加载技能…</span>
            </div>
          )}
          {skillsStatus === "error" && (
            <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
              <span>暂未获取到技能列表</span>
              <button
                type="button"
                onClick={() => loadSkills({ silent: false })}
                className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
              >
                重试
              </button>
            </div>
          )}
          {skillsStatus === "ready" && filteredSkills.length === 0 && (
            <div className="py-6 text-center text-caption text-faint">
              {enabledSkillsCount === 0 ? "暂无已启用技能" : "没有匹配的技能"}
            </div>
          )}
          {skillsStatus === "ready" &&
            filteredSkills.map((item) => {
              const active = selectedSkillNames?.has(item.slug) ?? false;
              return (
                <button
                  key={item.slug}
                  type="button"
                  data-plus-menu-option="true"
                  data-testid={`composer-skill-option-${item.slug}`}
                  onClick={() => {
                    onSelectSkill?.({
                      name: item.slug,
                      displayName: item.title,
                      description: item.skill.description,
                    });
                    onClose();
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <Sparkles
                    size={14}
                    strokeWidth={1.65}
                    aria-hidden
                    className={cn("mt-0.5 shrink-0", active ? "text-accent" : "text-muted")}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-1.5">
                      <span className="truncate text-body font-medium text-fg">
                        {item.title}
                      </span>
                      <span className="shrink-0 font-mono text-micro text-faint">
                        /{item.slug}
                      </span>
                    </span>
                    {item.summary && (
                      <span className="mt-0.5 block truncate text-caption text-faint">
                        {item.summary}
                      </span>
                    )}
                  </span>
                  {active && (
                    <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                  )}
                </button>
              );
            })}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="composer-menu-library-panel"
      onKeyDown={handleSubPanelKeyDown}
      className="flex flex-col"
    >
      {renderSubPanelHeader("资料库文件", "搜索上传资料或产出文件…")}
      <div ref={subListRef} className="max-h-60 overflow-y-auto">
        {assetsStatus === "loading" && (
          <div className="flex items-center justify-center gap-2 py-6 text-caption text-faint">
            <Loader2 size={14} className="animate-spin" />
            <span>正在加载资料库…</span>
          </div>
        )}
        {assetsStatus === "error" && (
          <div className="flex flex-col items-center gap-2 py-5 text-center text-caption text-faint">
            <span>暂未获取到资料库文件</span>
            <button
              type="button"
              onClick={() => setAssetsStatus("idle")}
              className="rounded-md px-2 py-1 text-caption font-medium text-accent hover:bg-hover"
            >
              重试
            </button>
          </div>
        )}
        {assetsStatus === "ready" && filteredAssets.length === 0 && (
          <div className="py-6 text-center text-caption text-faint">
            {assets.length === 0 ? "资料库暂无文件" : "没有匹配的文件"}
          </div>
        )}
        {assetsStatus === "ready" &&
          filteredAssets.map((asset) => {
            const active = selectedLibraryIds?.has(asset.id) ?? false;
            const sizeLabel = formatFileSize(asset.sizeBytes);
            const sourceLabel = asset.source === "output" ? "产出" : "上传";
            return (
              <button
                key={asset.id}
                type="button"
                data-plus-menu-option="true"
                data-testid={`composer-library-option-${asset.id}`}
                onClick={() => {
                  onSelectLibraryFile?.({
                    id: asset.id,
                    name: asset.name,
                    url: asset.url ?? undefined,
                    containerPath: asset.containerPath ?? undefined,
                    mime: asset.mime ?? undefined,
                    source: asset.source,
                    sizeBytes: asset.sizeBytes ?? undefined,
                  });
                  onClose();
                }}
                className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Suspense
                  fallback={<span aria-hidden className="mt-0.5 size-6 shrink-0 rounded-md bg-hover" />}
                >
                  <LibraryFileTileLazy asset={asset} size="xs" showImageThumb className="mt-0.5" />
                </Suspense>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-fg">{asset.name}</span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-micro text-faint">
                    <span>{sourceLabel}</span>
                    {sizeLabel && (
                      <>
                        <span aria-hidden>·</span>
                        <span>{sizeLabel}</span>
                      </>
                    )}
                  </span>
                </span>
                {active && (
                  <Check size={14} strokeWidth={2} aria-hidden className="mt-0.5 shrink-0 text-accent" />
                )}
              </button>
            );
          })}
      </div>
    </div>
  );
}
