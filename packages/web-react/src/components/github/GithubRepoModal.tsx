import { Check, GitBranch, Lock, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, apiErrorMessage } from "../../lib/api";
import { describeGithubScopes, githubErrorText } from "../../lib/github";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import type {
  AuthSession,
  GithubBranch,
  GithubLink,
  GithubRepo,
  RepoSelection,
} from "../../lib/types";
import { cn } from "../../lib/utils";
import type { ToastTone } from "../ui";
import { Avatar, Badge, Button, Input, Modal, Spinner, useConfirm } from "../ui";

/**
 * GitHub 仓库绑定 modal（对齐 v3 github.js openGithubModal）。
 *
 * 顶部账号栏：未关联→"连接 GitHub"(POST /auth/github/start + 跳转 OAuth)；已关联→
 * avatar/@login/scopes + 解绑(DELETE /me/github，级联清所有会话选择)。
 * 主体：仓库列表(GET /me/github/repos，搜索过滤、private 标记) + 分支列表(default 顶置)。
 * 底部：确认绑定(经 onConfirm → PUT + WS bind) / 解除当前会话绑定(onUnbind)。
 */
function GithubBranchColumn({
  selRepo,
  branches,
  branchesLoading,
  selBranch,
  onSelectBranch,
}: {
  selRepo: GithubRepo | null;
  branches: readonly GithubBranch[];
  branchesLoading: boolean;
  selBranch: string | null;
  onSelectBranch: (name: string) => void;
}) {
  return (
    <div className="flex min-h-0 min-w-0 flex-col border-t border-border/70 bg-bg/40 sm:border-t-0">
      <div className="flex items-center justify-between px-3.5 pt-3 text-caption font-semibold uppercase tracking-wide text-faint">
        <span>分支</span>
        {branches.length > 0 && (
          <span className="tabular-nums font-normal">{branches.length}</span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
        {!selRepo ? (
          <p className="px-2 py-8 text-center text-meta text-faint">
            先选择左侧仓库
          </p>
        ) : branchesLoading ? (
          <div aria-live="polite" className="flex items-center justify-center gap-2 py-10 text-body text-faint">
            <Spinner /> 加载分支…
          </div>
        ) : branches.length === 0 ? (
          <p aria-live="polite" className="px-2 py-8 text-center text-meta text-faint">
            无分支
          </p>
        ) : (
          <ul className="flex flex-col gap-1" aria-label="分支">
            {branches.map((b) => {
              const active = selBranch === b.name;
              return (
                <li key={b.name} className="min-w-0">
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelectBranch(b.name)}
                    className={cn(
                      "oc-btn-tactile flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                      active
                        ? "border border-accent/35 bg-accent-soft text-accent shadow-soft"
                        : "border border-transparent hover:bg-hover/70",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate font-mono text-meta font-medium text-fg" title={b.name}>
                      {b.name}
                    </span>
                    {b.name === selRepo.default_branch && (
                      <Badge tone="neutral">默认分支</Badge>
                    )}
                    {active && (
                      <Check size={14} className="shrink-0" aria-hidden />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

export function GithubRepoModal({
  open,
  auth,
  sessionId,
  selection,
  onClose,
  onConfirm,
  onUnbind,
  onAccountUnlinked,
  toast,
}: {
  open: boolean;
  auth: AuthSession | null;
  sessionId: string | undefined;
  /** 当前会话已有的绑定（决定是否显示"解除绑定"）。*/
  selection: RepoSelection | null;
  onClose: () => void;
  onConfirm: (owner: string, repo: string, branch: string) => Promise<void>;
  onUnbind: () => Promise<void>;
  /** 账号解绑后回调：后端已级联清所有会话选择 → 重新权威化当前会话 selection（清 pill/banner/版本）。*/
  onAccountUnlinked?: () => void;
  toast: (message: string, tone?: ToastTone) => void;
}) {
  const [link, setLink] = useState<GithubLink | null>(null);
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkErr, setLinkErr] = useState<string | null>(null);
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  const [repos, setRepos] = useState<GithubRepo[]>([]);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposErr, setReposErr] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const [selRepo, setSelRepo] = useState<GithubRepo | null>(null);
  const [branches, setBranches] = useState<GithubBranch[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [selBranch, setSelBranch] = useState<string | null>(null);

  const [confirming, setConfirming] = useState(false);
  const [unbinding, setUnbinding] = useState(false);
  const [confirm, confirmEl] = useConfirm();

  const linked = link?.linked === true;
  const hasBinding = !!selection && selection.selected;

  const loadLink = useCallback(() => {
    if (!auth) return;
    setLinkLoading(true);
    setLinkErr(null);
    return api
      .getGithubLink(auth)
      .then((l) => {
        setLink(l);
        setLinkErr(null);
      })
      .catch((e) => {
        setLinkErr(apiErrorMessage(e, "账号状态加载失败"));
      })
      .finally(() => {
        setLinkLoading(false);
      });
  }, [auth]);

  // 打开：复位瞬态 + 拉账号关联状态。
  useEffect(() => {
    if (!open || !auth) {
      setSearch("");
      setSelRepo(null);
      setBranches([]);
      setSelBranch(null);
      return;
    }
    let alive = true;
    setLinkLoading(true);
    setLinkErr(null);
    api
      .getGithubLink(auth)
      .then((l) => {
        if (alive) setLink(l);
      })
      .catch((e) => {
        if (alive) setLinkErr(apiErrorMessage(e, "账号状态加载失败"));
      })
      .finally(() => {
        if (alive) setLinkLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth]);

  const loadRepos = useCallback(() => {
    if (!auth) return;
    setReposLoading(true);
    setReposErr(null);
    return api
      .listGithubRepos(auth)
      .then((r) => {
        setRepos(r);
        setReposErr(null);
      })
      .catch((e) => {
        setReposErr(apiErrorMessage(e, "加载仓库失败"));
      })
      .finally(() => {
        setReposLoading(false);
      });
  }, [auth]);

  // 已关联：拉仓库列表。
  useEffect(() => {
    if (!open || !auth || !linked) return;
    let alive = true;
    setReposLoading(true);
    setReposErr(null);
    api
      .listGithubRepos(auth)
      .then((r) => {
        if (alive) setRepos(r);
      })
      .catch((e) => {
        if (alive) setReposErr(apiErrorMessage(e, "加载仓库失败"));
      })
      .finally(() => {
        if (alive) setReposLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, linked]);

  const onPickRepo = useCallback(
    (repo: GithubRepo) => {
      if (!auth) return;
      setSelRepo(repo);
      setSelBranch(null);
      setBranches([]);
      setBranchesLoading(true);
      api
        .listGithubBranches(auth, repo.owner.login, repo.name)
        .then((bs) => {
          // default 分支顶置。
          const sorted = [...bs].sort((a, b) =>
            a.name === repo.default_branch
              ? -1
              : b.name === repo.default_branch
                ? 1
                : 0,
          );
          setBranches(sorted);
          setSelBranch(repo.default_branch);
        })
        .catch((e) => toast(apiErrorMessage(e, "加载分支失败", "toast"), "error"))
        .finally(() => setBranchesLoading(false));
    },
    [auth, toast],
  );

  const startLink = useCallback(async () => {
    if (!auth || linking) return;
    setLinking(true);
    try {
      const { authorizeUrl } = await api.startGithubOAuth(auth);
      window.location.href = authorizeUrl; // 跳 GitHub 授权页，回调后 302 回 /?github_linked=1
    } catch (e) {
      const code = (e as { code?: string }).code;
      toast(
        code ? githubErrorText(code) : apiErrorMessage(e, "连接失败"),
        "error",
      );
      setLinking(false);
    }
  }, [auth, linking, toast]);

  const doUnlink = useCallback(async () => {
    if (!auth || unlinking) return;
    const ok = await confirm({
      title: "解绑 GitHub 账号？",
      body: "解绑后将同时清空全部会话已绑定的 GitHub 仓库，正在进行中的仓库同步也会中止。此操作不会删除 GitHub 上的代码。",
      confirmText: "确认解绑",
      danger: true,
    });
    if (ok !== true) return;
    setUnlinking(true);
    try {
      const r = await api.unlinkGithub(auth);
      setLink({ linked: false });
      setRepos([]);
      setSelRepo(null);
      setBranches([]);
      setSelBranch(null);
      // 后端已级联清所有会话选择 → 通知上层重拉当前会话 selection（清 pill/banner + 升版本哨兵，
      // 防迟到 status 复活已清 UI；对齐 v3 解绑后 refreshGithubPill）。
      onAccountUnlinked?.();
      toast(`已解绑 GitHub · ${r.sessionsCleared} 个会话已清空`, "success");
    } catch (e) {
      const code = (e as { code?: string }).code;
      toast(
        code ? githubErrorText(code) : apiErrorMessage(e, "解绑失败"),
        "error",
      );
    } finally {
      setUnlinking(false);
    }
  }, [auth, unlinking, confirm, onAccountUnlinked, toast]);

  const doConfirm = useCallback(async () => {
    if (!selRepo || !selBranch || confirming) return;
    setConfirming(true);
    try {
      await onConfirm(selRepo.owner.login, selRepo.name, selBranch);
      onClose();
    } catch (e) {
      const code = (e as { code?: string }).code;
      toast(
        code ? githubErrorText(code) : apiErrorMessage(e, "绑定失败"),
        "error",
      );
    } finally {
      setConfirming(false);
    }
  }, [selRepo, selBranch, confirming, onConfirm, onClose, toast]);

  const doUnbind = useCallback(async () => {
    if (unbinding) return;
    setUnbinding(true);
    try {
      await onUnbind();
      onClose();
    } catch (e) {
      toast(apiErrorMessage(e, "解除绑定失败", "toast"), "error");
    } finally {
      setUnbinding(false);
    }
  }, [unbinding, onUnbind, onClose, toast]);

  const filteredRepos = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return repos;
    return repos.filter((r) => r.full_name.toLowerCase().includes(q));
  }, [repos, search]);

  // 草稿态（尚未发送首条消息、没有 sessionId）：确认按钮禁用此前无任何提示（GH-02）。
  const draftNoSession = !sessionId;
  const draftHint = "先发送一条消息创建会话，再绑定仓库";

  return (
    <>
    {confirmEl}
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="绑定 GitHub 仓库"
      size="lg"
      mobile="sheet"
      data-product-feature={PRODUCT_CAPABILITIES.github.id}
      bodyClassName="flex min-h-0 flex-col overflow-hidden p-0"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            {hasBinding ? (
              <Button
                variant="subtle"
                size="sm"
                onClick={doUnbind}
                disabled={unbinding}
              >
                {unbinding ? "解除中…" : "解除当前绑定"}
              </Button>
            ) : draftNoSession && linked ? (
              <p aria-live="polite" className="text-caption text-muted">
                {draftHint}
              </p>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={onClose}>
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={doConfirm}
              title={draftNoSession && linked ? draftHint : undefined}
              disabled={
                !linked || !selRepo || !selBranch || confirming || draftNoSession
              }
            >
              {confirming ? "绑定中…" : "确认绑定"}
            </Button>
          </div>
        </div>
      }
    >
          {/* 账号栏 */}
          <div className="border-b border-border/70 bg-bg/60 px-5 py-3.5">
            {!auth || linkLoading ? (
              <div className="flex items-center gap-2 text-body text-faint">
                <Spinner /> 加载账号状态…
              </div>
            ) : linkErr ? (
              <div className="oc-callout oc-callout-danger flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5">
                <span className="text-body text-danger">{linkErr}</span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadLink()}
                >
                  重试
                </Button>
              </div>
            ) : link && !link.linked ? (
              <div className="oc-surface-card flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="oc-icon-badge oc-icon-badge-accent size-8 rounded-lg" aria-hidden="true">
                    <GitBranch size={15} strokeWidth={1.75} />
                  </span>
                  <span className="text-body text-muted">
                    连接 GitHub 账号后即可把仓库绑定到当前会话
                  </span>
                </div>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={startLink}
                  disabled={linking}
                >
                  <GitBranch size={14} /> {linking ? "跳转中…" : "连接 GitHub"}
                </Button>
              </div>
            ) : link && link.linked ? (
              <div className="oc-surface-card flex items-center gap-3 rounded-xl px-3.5 py-2.5">
                <Avatar
                  size="sm"
                  src={link.avatar_url || undefined}
                  fallback={link.login?.[0]?.toUpperCase() || "G"}
                  className="oc-avatar-ring"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-section font-semibold text-fg" title={`@${link.login}`}>
                    @{link.login}
                  </div>
                  <div className="truncate text-caption text-faint" title={link.scopes || undefined}>
                    {describeGithubScopes(link.scopes)}
                  </div>
                </div>
                <Button
                  variant="subtle"
                  size="sm"
                  onClick={() => void doUnlink()}
                  disabled={unlinking}
                >
                  {unlinking ? "解绑中…" : "解绑"}
                </Button>
              </div>
            ) : null}
          </div>

          {/* 选仓 + 分支 */}
          {linked && (
            // grid 两列与列容器都要 min-w-0：否则超长仓库名把第一列按内容撑开，分支列右侧被裁掉（GH-01）。
            <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 gap-0 overflow-hidden sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
              {/* 仓库列 */}
              <div className="flex min-h-0 min-w-0 flex-col border-border/70 sm:border-r">
                <div className="px-3.5 pt-3">
                  <div className="relative">
                    <Search
                      size={14}
                      className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
                    />
                    <Input
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="搜索仓库…"
                      aria-label="搜索仓库"
                      className="h-9 pl-9 text-body"
                    />
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
                  {reposLoading ? (
                    <div aria-live="polite" className="flex items-center justify-center gap-2 py-10 text-body text-faint">
                      <Spinner /> 加载仓库…
                    </div>
                  ) : reposErr ? (
                    <div role="alert" className="flex flex-col items-center gap-2.5 px-2 py-8 text-center">
                      <p className="text-body text-danger">{reposErr}</p>
                      <Button variant="secondary" size="sm" onClick={() => void loadRepos()}>
                        重试
                      </Button>
                    </div>
                  ) : filteredRepos.length === 0 ? (
                    <p aria-live="polite" className="px-2 py-8 text-center text-body text-faint">
                      无匹配仓库
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-1" aria-label="仓库">
                      {filteredRepos.map((r) => {
                        const active = selRepo?.full_name === r.full_name;
                        return (
                          <li key={r.full_name} className="min-w-0">
                            <button
                              type="button"
                              aria-pressed={active}
                              onClick={() => onPickRepo(r)}
                              className={cn(
                                "oc-btn-tactile flex w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11",
                                active
                                  ? "border border-accent/35 bg-accent-soft text-accent shadow-soft"
                                  : "border border-transparent hover:bg-hover/70",
                              )}
                            >
                              <span className="min-w-0 flex-1 truncate text-body" title={r.full_name}>
                                <span className="text-faint">
                                  {r.owner.login}/
                                </span>
                                <span className="font-semibold text-fg">
                                  {r.name}
                                </span>
                              </span>
                              {r.private && (
                                <Lock
                                  size={12}
                                  className="shrink-0 text-faint"
                                  aria-label="私有"
                                />
                              )}
                              {active && (
                                <Check size={14} className="shrink-0" aria-hidden />
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>

              {/* 分支列 */}
              <GithubBranchColumn
                selRepo={selRepo}
                branches={branches}
                branchesLoading={branchesLoading}
                selBranch={selBranch}
                onSelectBranch={setSelBranch}
              />
            </div>
          )}
    </Modal>
    </>
  );
}
