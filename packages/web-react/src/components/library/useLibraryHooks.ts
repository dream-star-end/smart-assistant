import {
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { batchDeleteProjectAssets, batchPatchProjectAssets } from "../../lib/libraryAssetsApi";
import type { AuthSession, ProjectAsset } from "../../lib/types";
import { useToast } from "../ui";
import type { LibraryUploadProgress } from "./LibraryUploadProgress";
import {
  type AssetDateGroup,
  LIBRARY_LIST_LIMIT,
  LIBRARY_SEARCH_LIMIT,
  type LibraryProjectFilter,
  type LibraryProjectOption,
  type LibrarySourceFilter,
} from "./libraryUtils";

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function hasDraggedFiles(e: DragEvent): boolean {
  const types = Array.from(e.dataTransfer?.types ?? []);
  if (types.includes("Files")) return true;
  return (e.dataTransfer?.files?.length ?? 0) > 0;
}

export function useAuthIdentity(auth: AuthSession) {
  const [accessGen, setAccessGen] = useState(() => auth.getAccessGeneration());
  useEffect(
    () => auth.subscribeAccessGeneration(() => setAccessGen(auth.getAccessGeneration())),
    [auth],
  );
  const authIdentityKey = `${accessGen}:${auth.snapshot().epoch}`;
  const authIdentityRef = useRef(authIdentityKey);
  authIdentityRef.current = authIdentityKey;
  return { authIdentityKey, authIdentityRef };
}

export function useLibraryProjects(params: {
  auth: AuthSession;
  authIdentityKey: string;
  authIdentityRef: { current: string };
  projects?: ReadonlyArray<LibraryProjectOption>;
}) {
  const { auth, authIdentityKey, authIdentityRef, projects } = params;
  const [fetchedProjects, setFetchedProjects] = useState<LibraryProjectOption[]>([]);

  useEffect(() => {
    if (projects !== undefined) return;
    const reqIdentity = authIdentityKey;
    let cancelled = false;
    void api
      .listChatProjects(auth)
      .then((list) => {
        if (cancelled || authIdentityRef.current !== reqIdentity) return;
        setFetchedProjects(
          list
            .filter((p) => !p.archivedAt)
            .map((p) => ({ id: p.id, name: p.name, color: p.color ?? null })),
        );
      })
      .catch(() => {
        // 项目列表不可用或离线时静默降级，不影响资料库主流程
      });
    return () => {
      cancelled = true;
    };
  }, [auth, authIdentityKey, authIdentityRef, projects]);

  const effectiveProjects = projects ?? fetchedProjects;
  const projectMap = useMemo(
    () => new Map(effectiveProjects.map((p) => [p.id, p])),
    [effectiveProjects],
  );
  return { effectiveProjects, projectMap };
}

export function useLibraryAssetsData(params: {
  auth: AuthSession;
  authIdentityKey: string;
  authIdentityRef: { current: string };
  debouncedQuery: string;
  sourceFilter: LibrarySourceFilter;
  projectFilter: LibraryProjectFilter;
  reloadNonce: number;
}) {
  const { auth, authIdentityKey, authIdentityRef, debouncedQuery, sourceFilter, projectFilter, reloadNonce } = params;
  const [assets, setAssets] = useState<ProjectAsset[]>([]);
  const [listLimit, setListLimit] = useState<number>(LIBRARY_LIST_LIMIT);
  const [fetchedLimit, setFetchedLimit] = useState<number>(LIBRARY_LIST_LIMIT);
  const [fetchedIsSearch, setFetchedIsSearch] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exhaustedCap, setExhaustedCap] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const prevCountRef = useRef(0);

  // Reset expanded list limit whenever query / filters / auth identity change.
  useEffect(() => {
    setListLimit(LIBRARY_LIST_LIMIT);
    setExhaustedCap(false);
    prevCountRef.current = 0;
  }, [authIdentityKey, debouncedQuery, sourceFilter, projectFilter]);

  useEffect(() => {
    if (reloadNonce < 0) return;
    const reqIdentity = authIdentityKey;
    const ac = new AbortController();
    const isSearch = debouncedQuery.length > 0;
    const requestLimit = isSearch ? LIBRARY_SEARCH_LIMIT : listLimit;
    const isLoadMore = !isSearch && listLimit > LIBRARY_LIST_LIMIT;
    const apiProjectId =
      projectFilter === "all" ? undefined : projectFilter === "none" ? null : projectFilter;
    if (isLoadMore) {
      setLoadingMore(true);
    } else {
      setLoading(true);
    }
    setError(null);

    void api
      .searchProjectAssets(auth, debouncedQuery, {
        source: sourceFilter === "all" ? undefined : sourceFilter,
        projectId: apiProjectId,
        limit: requestLimit,
        signal: ac.signal,
      })
      .then((list) => {
        if (ac.signal.aborted || authIdentityRef.current !== reqIdentity) return;
        if (isLoadMore && list.length <= prevCountRef.current) {
          setExhaustedCap(true);
        }
        prevCountRef.current = list.length;
        setAssets(list);
        setFetchedLimit(requestLimit);
        setFetchedIsSearch(isSearch);
      })
      .catch((err) => {
        if (ac.signal.aborted || authIdentityRef.current !== reqIdentity) return;
        setError(apiErrorMessage(err, "加载资料库文件失败"));
      })
      .finally(() => {
        if (!ac.signal.aborted && authIdentityRef.current === reqIdentity) {
          setLoading(false);
          setLoadingMore(false);
        }
      });

    return () => ac.abort();
  }, [auth, authIdentityKey, authIdentityRef, debouncedQuery, sourceFilter, projectFilter, reloadNonce, listLimit]);

  const loadMore = useCallback(() => {
    setListLimit((cur) => Math.min(cur + LIBRARY_LIST_LIMIT, 1000));
  }, []);

  const canLoadMore = !fetchedIsSearch && !exhaustedCap && listLimit < 1000 && assets.length >= fetchedLimit;

  return { assets, setAssets, fetchedLimit, fetchedIsSearch, loading, loadingMore, canLoadMore, exhaustedCap, loadMore, error, setError };
}

async function uploadSequentialBatch(params: {
  auth: AuthSession;
  files: File[];
  uploadProjectId: string | null;
  signal: AbortSignal;
  isIdentityValid: () => boolean;
  onProgress: (progress: LibraryUploadProgress) => void;
}) {
  const { auth, files, uploadProjectId, signal, isIdentityValid, onProgress } = params;
  const batchTotalBytes = files.reduce((sum, f) => sum + Math.max(0, f.size), 0);
  let completedBytes = 0;
  let successCount = 0;
  let lastUploadedName = "";
  let firstError: string | null = null;
  let wasCancelled = false;

  for (let idx = 0; idx < files.length; idx += 1) {
    const file = files[idx]!;
    if (signal.aborted || !isIdentityValid()) {
      wasCancelled = signal.aborted;
      break;
    }
    const emit = (sentBytes: number, totalBytes: number) => {
      if (!signal.aborted) {
        onProgress({
          currentIndex: idx + 1,
          total: files.length,
          fileName: file.name,
          sentBytes,
          totalBytes,
          completedBytes,
          batchTotalBytes,
        });
      }
    };
    emit(0, file.size);
    try {
      const uploaded = await api.uploadFile(auth, file, { signal, onProgress: emit });
      if (signal.aborted || !isIdentityValid()) {
        wasCancelled = signal.aborted;
        break;
      }
      await api.createProjectAsset(auth, {
        projectId: uploadProjectId,
        source: "upload",
        name: file.name,
        url: uploaded.url,
        mime: uploaded.mimeType || file.type || undefined,
        size: uploaded.size ?? file.size,
        digest: uploaded.digest,
      });
      successCount += 1;
      lastUploadedName = file.name;
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        wasCancelled = true;
        break;
      }
      if (!firstError) firstError = apiErrorMessage(err, `上传「${file.name}」失败`);
    }
    completedBytes += Math.max(0, file.size);
  }
  return { successCount, lastUploadedName, firstError, wasCancelled };
}

function useUploadDragHandlers(
  dragOver: boolean,
  setDragOver: React.Dispatch<React.SetStateAction<boolean>>,
  uploadFiles: (files: File[]) => Promise<void>,
) {
  const dragDepthRef = useRef(0);
  return useMemo(
    () => ({
      onDragEnter: (e: DragEvent) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragOver(true);
      },
      onDragOver: (e: DragEvent) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        setDragOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        if (!hasDraggedFiles(e) && !dragOver) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        const related = e.relatedTarget as Node | null;
        if (dragDepthRef.current === 0 || (related && !e.currentTarget.contains(related))) {
          dragDepthRef.current = 0;
          setDragOver(false);
        }
      },
      onDrop: (e: DragEvent) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragOver(false);
        void uploadFiles(Array.from(e.dataTransfer?.files ?? []));
      },
    }),
    [dragOver, setDragOver, uploadFiles],
  );
}

export function useLibraryUpload(params: {
  auth: AuthSession;
  authIdentityRef: { current: string };
  projectFilter: LibraryProjectFilter;
  onSuccessReload: () => void;
  setError: (msg: string | null) => void;
}) {
  const { auth, authIdentityRef, projectFilter, onSuccessReload, setError } = params;
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<LibraryUploadProgress | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      const list = files.filter((f) => f && f.size >= 0 && f.name);
      if (list.length === 0 || uploading) return;
      const reqIdentity = authIdentityRef.current;
      const uploadProjectId = projectFilter !== "all" && projectFilter !== "none" ? projectFilter : null;
      const ac = new AbortController();
      abortRef.current = ac;
      setUploading(true);
      setError(null);
      try {
        const res = await uploadSequentialBatch({
          auth,
          files: list,
          uploadProjectId,
          signal: ac.signal,
          isIdentityValid: () => authIdentityRef.current === reqIdentity,
          onProgress: setUploadProgress,
        });
        if (authIdentityRef.current !== reqIdentity) return;
        if (res.successCount > 0) onSuccessReload();
        if (res.wasCancelled) {
          toast(res.successCount > 0 ? `已取消上传（已完成 ${res.successCount} 个文件）` : "已取消上传", "info");
          return;
        }
        if (res.successCount > 0) {
          toast(res.successCount === 1 ? `已上传「${res.lastUploadedName}」` : `已上传 ${res.successCount} 个参考资料`, "success");
        }
        if (res.firstError) {
          setError(res.firstError);
          toast(res.firstError, "error");
        }
      } finally {
        abortRef.current = null;
        if (authIdentityRef.current === reqIdentity) {
          setUploading(false);
          setUploadProgress(null);
        }
      }
    },
    [auth, authIdentityRef, onSuccessReload, projectFilter, setError, toast, uploading],
  );

  const cancelUpload = useCallback(() => abortRef.current?.abort(), []);
  const dragHandlers = useUploadDragHandlers(dragOver, setDragOver, uploadFiles);
  return { uploading, uploadProgress, dragOver, dragHandlers, uploadFiles, cancelUpload };
}

async function runBatchAssign(params: {
  auth: AuthSession;
  ids: string[];
  targetPid: string | null;
  projectMap: ReadonlyMap<string, LibraryProjectOption>;
  setAssets: React.Dispatch<React.SetStateAction<ProjectAsset[]>>;
  setPreviewAsset: React.Dispatch<React.SetStateAction<ProjectAsset | null>>;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  toast: ReturnType<typeof useToast>;
}) {
  const { auth, ids, targetPid, projectMap, setAssets, setPreviewAsset, setSelectedIds, toast } = params;
  const { updated, failed } = await batchPatchProjectAssets(auth, ids, { projectId: targetPid });
  if (updated.length > 0) {
    const map = new Map(updated.map((u) => [u.id, u]));
    setAssets((cur) => cur.map((item) => map.get(item.id) ?? item));
    setPreviewAsset((cur) => (cur ? (map.get(cur.id) ?? cur) : null));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      updated.forEach((u) => next.delete(u.id));
      return next;
    });
  }
  const targetName = targetPid === null ? "未归属" : (projectMap.get(targetPid)?.name ?? "目标项目");
  if (failed.length === 0) {
    toast(targetPid === null ? `已取消 ${updated.length} 个文件的项目归属` : `已将 ${updated.length} 个文件归属到「${targetName}」`, "success");
    return;
  }
  toast(updated.length > 0 ? `已归属 ${updated.length} 个文件，${failed.length} 个失败` : "批量归属项目失败，请稍后重试", "error");
}

async function runBatchDelete(params: {
  auth: AuthSession;
  ids: string[];
  setAssets: React.Dispatch<React.SetStateAction<ProjectAsset[]>>;
  setPreviewAsset: React.Dispatch<React.SetStateAction<ProjectAsset | null>>;
  setSelectedIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  setSelectionMode: React.Dispatch<React.SetStateAction<boolean>>;
  toast: ReturnType<typeof useToast>;
}) {
  const { auth, ids, setAssets, setPreviewAsset, setSelectedIds, setSelectionMode, toast } = params;
  const { deletedIds, failed } = await batchDeleteProjectAssets(auth, ids);
  if (deletedIds.length > 0) {
    const deletedSet = new Set(deletedIds);
    setAssets((cur) => cur.filter((item) => !deletedSet.has(item.id)));
    setPreviewAsset((cur) => (cur && deletedSet.has(cur.id) ? null : cur));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      deletedIds.forEach((id) => next.delete(id));
      return next;
    });
  }
  if (failed.length === 0) {
    toast(`已删除 ${deletedIds.length} 个文件`, "success");
    setSelectionMode(false);
    return;
  }
  toast(deletedIds.length > 0 ? `已删除 ${deletedIds.length} 个文件，${failed.length} 个删除失败` : "批量删除失败，请稍后重试", "error");
}

function useSelectionState(filteredAssets: ProjectAsset[]) {
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const selectedVisibleAssets = useMemo(
    () => filteredAssets.filter((a) => selectedIds.has(a.id)),
    [filteredAssets, selectedIds],
  );
  const allFilteredSelected =
    filteredAssets.length > 0 && selectedVisibleAssets.length === filteredAssets.length;

  const toggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      if (prev) setSelectedIds(new Set());
      return !prev;
    });
  }, []);

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const toggleSelectAsset = useCallback((assetId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else next.add(assetId);
      return next;
    });
  }, []);

  const toggleSelectAllFiltered = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) filteredAssets.forEach((a) => next.delete(a.id));
      else filteredAssets.forEach((a) => next.add(a.id));
      return next;
    });
  }, [allFilteredSelected, filteredAssets]);

  return {
    selectionMode,
    setSelectionMode,
    selectedIds,
    setSelectedIds,
    selectedVisibleAssets,
    allFilteredSelected,
    toggleSelectionMode,
    exitSelectionMode,
    toggleSelectAsset,
    toggleSelectAllFiltered,
  };
}

export function useLibraryBatchSelection(params: {
  auth: AuthSession;
  filteredAssets: ProjectAsset[];
  listGroups: AssetDateGroup[] | null;
  loading: boolean;
  projectMap: ReadonlyMap<string, LibraryProjectOption>;
  setAssets: React.Dispatch<React.SetStateAction<ProjectAsset[]>>;
  setPreviewAsset: React.Dispatch<React.SetStateAction<ProjectAsset | null>>;
  confirm: (opts: {
    title: string;
    body?: React.ReactNode;
    confirmText?: string;
    danger?: boolean;
  }) => Promise<boolean | "alt">;
}) {
  const { auth, filteredAssets, listGroups, loading, projectMap, setAssets, setPreviewAsset, confirm } = params;
  const toast = useToast();
  // 与 LibraryContentBody 一致：加载时仅有骨架屏，列表按日期分组，网格沿用查询顺序。
  const visibleAssets = useMemo(() => {
    if (loading) return [];
    return listGroups?.flatMap((group) => group.items) ?? filteredAssets;
  }, [loading, listGroups, filteredAssets]);
  const sel = useSelectionState(visibleAssets);
  const [batchTargetProject, setBatchTargetProject] = useState("");
  const [batchAssigning, setBatchAssigning] = useState(false);
  const [batchDeleting, setBatchDeleting] = useState(false);

  const handleBatchAssign = useCallback(async () => {
    if (sel.selectedVisibleAssets.length === 0 || !batchTargetProject) return;
    setBatchAssigning(true);
    try {
      await runBatchAssign({
        auth,
        ids: sel.selectedVisibleAssets.map((a) => a.id),
        targetPid: batchTargetProject === "none" ? null : batchTargetProject,
        projectMap,
        setAssets,
        setPreviewAsset,
        setSelectedIds: sel.setSelectedIds,
        toast,
      });
    } finally {
      setBatchAssigning(false);
    }
  }, [auth, batchTargetProject, projectMap, sel.selectedVisibleAssets, sel.setSelectedIds, setAssets, setPreviewAsset, toast]);

  const handleBatchDelete = useCallback(async () => {
    if (sel.selectedVisibleAssets.length === 0) return;
    const choice = await confirm({
      title: `删除选中的 ${sel.selectedVisibleAssets.length} 个文件？`,
      body: "删除后将从资料库移除，所选文件的所有历史版本也会一并清除且不可恢复。",
      confirmText: `删除 (${sel.selectedVisibleAssets.length})`,
      danger: true,
    });
    if (choice !== true) return;
    setBatchDeleting(true);
    try {
      await runBatchDelete({
        auth,
        ids: sel.selectedVisibleAssets.map((a) => a.id),
        setAssets,
        setPreviewAsset,
        setSelectedIds: sel.setSelectedIds,
        setSelectionMode: sel.setSelectionMode,
        toast,
      });
    } finally {
      setBatchDeleting(false);
    }
  }, [auth, confirm, sel.selectedVisibleAssets, sel.setSelectedIds, sel.setSelectionMode, setAssets, setPreviewAsset, toast]);

  return {
    selectionMode: sel.selectionMode,
    selectedIds: sel.selectedIds,
    selectedVisibleAssets: sel.selectedVisibleAssets,
    totalFilteredCount: visibleAssets.length,
    allFilteredSelected: sel.allFilteredSelected,
    batchTargetProject,
    setBatchTargetProject,
    batchAssigning,
    batchDeleting,
    toggleSelectionMode: sel.toggleSelectionMode,
    exitSelectionMode: sel.exitSelectionMode,
    toggleSelectAsset: sel.toggleSelectAsset,
    toggleSelectAllFiltered: sel.toggleSelectAllFiltered,
    handleBatchAssign,
    handleBatchDelete,
  };
}
