import { Boxes, Check, MessageSquarePlus, Plus, Search, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { useDeveloperMode } from "../../lib/developerMode";
import type { AuthSession, OrgRole, OrgSkill, OrgSkillsResponse } from "../../lib/types";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Input,
  SegmentedControl,
  Spinner,
  useConfirm,
  useToast,
} from "../ui";
import { shortTime } from "../../lib/billingLabels";
import { orgErrText } from "./orgShared";

type SkillFilter = "all" | "installed" | "available";

function matchesSkillQuery(skill: OrgSkill, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    skill.name.toLowerCase().includes(q) ||
    skill.slug.toLowerCase().includes(q) ||
    (skill.summary ?? "").toLowerCase().includes(q)
  );
}

/**
 * 组织共享技能与能力中心：
 * - 实时搜索 + 「全部 / 已启用 / 可安装」分段视图 + 响应式双栏高质感卡片网格。
 * - member 角色隐藏安装/卸载写操作，提供「在对话中使用」快捷联动（onAskInChat）。
 * - admin/owner 可一键为全组织安装或移除共享技能。
 */
export function SkillsTab({
  auth,
  callerRole = "admin",
  onAskInChat,
}: {
  auth: AuthSession;
  callerRole?: OrgRole;
  onAskInChat?: (prompt: string) => void;
}) {
  const [data, setData] = useState<OrgSkillsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SkillFilter>("all");
  const [confirm, confirmEl] = useConfirm();
  const [developerMode] = useDeveloperMode();
  const toast = useToast();

  const canManageSkills = callerRole === "owner" || callerRole === "admin";

  const request = useMemo(() => ({ auth, reloadTick }), [auth, reloadTick]);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .getOrgSkills(request.auth)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载组织技能失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [request]);

  const installed = data?.installed ?? [];
  const available = data?.available ?? [];

  const filteredInstalled = useMemo(
    () => installed.filter((s) => matchesSkillQuery(s, query)),
    [installed, query],
  );
  const filteredAvailable = useMemo(
    () => available.filter((s) => matchesSkillQuery(s, query)),
    [available, query],
  );

  const filterOptions: { value: SkillFilter; label: string }[] = useMemo(
    () =>
      canManageSkills
        ? [
            { value: "all", label: `全部 (${installed.length + available.length})` },
            { value: "installed", label: `已启用 (${installed.length})` },
            { value: "available", label: `市场可安装 (${available.length})` },
          ]
        : [
            { value: "all", label: `全部 (${installed.length + available.length})` },
            { value: "installed", label: `已启用 (${installed.length})` },
          ],
    [canManageSkills, installed.length, available.length],
  );

  async function reload() {
    try {
      setData(await api.getOrgSkills(auth));
    } catch (e) {
      toast(orgErrText(e, "刷新技能列表失败"), "error");
    }
  }

  async function install(skill: OrgSkill) {
    setBusySlug(skill.slug);
    try {
      await api.installOrgSkill(auth, skill.slug);
      await reload();
      toast(`已为全组织启用「${skill.name}」`, "success");
    } catch (e) {
      toast(orgErrText(e, "安装技能失败"), "error");
    } finally {
      setBusySlug(null);
    }
  }

  async function uninstall(skill: OrgSkill) {
    const ok = await confirm({
      title: `从组织移除技能「${skill.name}」？`,
      body: "移除后，组织内所有成员的对话将不再自动加载该共享技能。",
      danger: true,
      confirmText: "移除",
    });
    if (ok !== true) return;
    setBusySlug(skill.slug);
    try {
      await api.uninstallOrgSkill(auth, skill.slug);
      await reload();
      toast("已从组织移除", "success");
    } catch (e) {
      toast(orgErrText(e, "移除技能失败"), "error");
    } finally {
      setBusySlug(null);
    }
  }

  function handleUseInChat(skill: OrgSkill) {
    if (!onAskInChat) return;
    onAskInChat(`请使用组织共享技能「${skill.name}」帮我处理接下来的任务。`);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载组织技能…
      </div>
    );
  }
  if (err) {
    return (
      <div className="px-5 py-4">
        <Alert
          tone="danger"
          className="text-meta"
          action={
            <Button size="sm" variant="secondary" onClick={() => setReloadTick((n) => n + 1)}>
              重试
            </Button>
          }
        >
          {err}
        </Alert>
      </div>
    );
  }
  if (!data) return null;

  if (installed.length === 0 && available.length === 0) {
    return (
      <EmptyState
        icon={Boxes}
        title="暂无组织技能"
        hint="组织共享技能库为空。上架后全组织成员的对话即可自动复用统一能力。"
      />
    );
  }

  const showInstalled = filter === "all" || filter === "installed";
  const showAvailable =
    (canManageSkills && (filter === "all" || filter === "available")) ||
    (!canManageSkills && filter === "all" && available.length > 0);
  const noSearchHit =
    query.trim().length > 0 &&
    (!showInstalled || filteredInstalled.length === 0) &&
    (!showAvailable || filteredAvailable.length === 0);

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      {!canManageSkills && (
        <Alert tone="info" className="text-meta">
          组织已启用的共享技能会自动注入你的对话能力库，点击「在对话中使用」即可直接调用；如需新增其他技能，请联系组织管理员安装。
        </Alert>
      )}

      {/* 搜索与分段切换栏 */}
      <SkillToolbar
        filter={filter}
        onFilterChange={setFilter}
        filterOptions={filterOptions}
        query={query}
        onQueryChange={setQuery}
      />

      {noSearchHit ? (
        <div className="oc-surface-recessed rounded-xl py-8 text-center text-meta text-faint">
          没有匹配「{query.trim()}」的技能。
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          {showInstalled && (
            <SkillSection
              title="已启用"
              subtitle="全组织成员对话默认可用"
              empty={query.trim() ? "没有匹配的已启用技能。" : "组织尚未启用任何共享技能。"}
              skills={filteredInstalled}
              icon="installed"
              showTechnicalSlug={developerMode}
              renderActions={(s) => (
                <div className="flex flex-wrap items-center gap-1.5">
                  {onAskInChat && (
                    <Button
                      variant={canManageSkills ? "secondary" : "primary"}
                      size="sm"
                      onClick={() => handleUseInChat(s)}
                    >
                      <MessageSquarePlus size={14} /> 在对话中使用
                    </Button>
                  )}
                  {canManageSkills && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void uninstall(s)}
                      disabled={busySlug === s.slug}
                      aria-label={`移除技能 ${s.name}`}
                      className="text-danger hover:bg-hover"
                    >
                      {busySlug === s.slug ? <Spinner size={14} /> : <Trash2 size={14} />}
                      移除
                    </Button>
                  )}
                </div>
              )}
            />
          )}

          {showAvailable && (
            <SkillSection
              title="市场可安装"
              subtitle={
                canManageSkills
                  ? "一键安装后同步至组织内所有成员"
                  : "以下技能可由组织管理员安装后全员共享"
              }
              empty={query.trim() ? "没有匹配的可安装技能。" : "当前没有待安装的共享技能。"}
              skills={filteredAvailable}
              icon="available"
              showTechnicalSlug={developerMode}
              renderActions={(s) =>
                canManageSkills ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void install(s)}
                    disabled={busySlug === s.slug}
                  >
                    {busySlug === s.slug ? <Spinner size={14} /> : <Plus size={14} />}
                    为全组织安装
                  </Button>
                ) : (
                  <Badge tone="neutral" size="sm">
                    待管理员安装
                  </Badge>
                )
              }
            />
          )}
        </div>
      )}

      {confirmEl}
    </div>
  );
}

function SkillToolbar({
  filter,
  onFilterChange,
  filterOptions,
  query,
  onQueryChange,
}: {
  filter: SkillFilter;
  onFilterChange: (value: SkillFilter) => void;
  filterOptions: { value: SkillFilter; label: string }[];
  query: string;
  onQueryChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5">
      <SegmentedControl<SkillFilter>
        aria-label="技能分类"
        size="sm"
        value={filter}
        onValueChange={onFilterChange}
        options={filterOptions}
      />
      <div className="relative w-full sm:w-64">
        <Search
          size={14}
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint"
        />
        <Input
          type="search"
          inputSize="sm"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="搜索技能名称或简介"
          aria-label="搜索组织技能"
          className="pl-9"
        />
      </div>
    </div>
  );
}

function SkillSection({
  title,
  subtitle,
  empty,
  skills,
  renderActions,
  icon = "installed",
  showTechnicalSlug = false,
}: {
  title: string;
  subtitle: string;
  empty: string;
  skills: OrgSkill[];
  renderActions: (s: OrgSkill) => ReactNode;
  icon?: "installed" | "available";
  showTechnicalSlug?: boolean;
}) {
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <div className="flex items-baseline gap-2">
          <h3 className="text-caption font-semibold uppercase tracking-wide text-faint">{title}</h3>
          <span className="text-caption text-faint">{subtitle}</span>
        </div>
        <span className="oc-badge-craft rounded-full bg-hover px-2 py-0.5 text-caption font-medium tabular-nums text-muted">
          {skills.length}
        </span>
      </div>
      {skills.length === 0 ? (
        <div className="oc-surface-recessed rounded-xl py-5 text-center text-meta text-faint">
          {empty}
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {skills.map((s) => (
            <li
              key={s.slug}
              className="oc-surface-card oc-surface-card-hover flex min-w-0 flex-col justify-between gap-3 rounded-xl p-3.5"
            >
              <div className="flex items-start gap-3">
                {icon === "installed" ? (
                  <span
                    className="oc-icon-badge oc-icon-badge-accent size-9 shrink-0 rounded-lg"
                    data-testid="org-skill-icon-installed"
                  >
                    <Check size={16} strokeWidth={2} />
                  </span>
                ) : (
                  <span
                    className="oc-icon-badge size-9 shrink-0 rounded-lg"
                    data-testid="org-skill-icon-available"
                  >
                    <Boxes size={16} strokeWidth={1.75} />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-section font-semibold text-fg">{s.name}</span>
                    {s.version && (
                      <Badge tone="neutral" size="sm">
                        v{s.version}
                      </Badge>
                    )}
                  </div>
                  {showTechnicalSlug && (
                    <div className="truncate font-mono text-caption text-faint">{s.slug}</div>
                  )}
                  {s.summary && (
                    <p className="mt-1 line-clamp-2 text-caption leading-relaxed text-muted">
                      {s.summary}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                <span className="text-caption tabular-nums text-faint">
                  {icon === "installed"
                    ? s.installed_at
                      ? `启用于 ${shortTime(s.installed_at)}`
                      : "全组织已启用"
                    : "组织共享能力"}
                </span>
                <div className="shrink-0">{renderActions(s)}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
