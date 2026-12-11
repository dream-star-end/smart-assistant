import {
  Building2,
  Crown,
  Lock,
  Pencil,
  Plus,
  Search,
  Trash2,
  UserCog,
  Users,
  Wallet,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { budgetView } from "../../lib/orgBilling";
import type {
  AuthSession,
  OrgDirectoryMember,
  OrgDirectoryResponse,
  OrgMember,
  OrgRole,
  OrgSummary,
  OrgTeam,
} from "../../lib/types";
import { formatCredits } from "../../lib/utils";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Input,
  Progress,
  SegmentedControl,
  Spinner,
  useConfirm,
  useToast,
} from "../ui";
import { StatTile } from "../settings/StatTile";
import { orgColorBadgeStyle, TeamBadgeChip } from "./module-orgUi";
import { TeamEditorModal, TeamMembersModal } from "./module-TeamModals";
import { orgErrText, orgRoleLabel } from "./orgShared";

type DirectoryView = "teams" | "people";

const DIRECTORY_VIEW_OPTIONS: { value: DirectoryView; label: string }[] = [
  { value: "teams", label: "按团队浏览" },
  { value: "people", label: "全部同事" },
];

function sumBigStr(values: string[]): string {
  let acc = 0n;
  for (const v of values) {
    if (/^-?\d+$/.test(v)) {
      try {
        acc += BigInt(v);
      } catch {
        /* ignore */
      }
    }
  }
  return acc.toString();
}

/**
 * 部门与团队架构 + 普通成员通讯录（角色自适应）：
 * - member 视角：调用 GET /api/org/directory 展示团队架构与同事通讯录（受 allow_member_directory 控制）。
 * - admin/owner 视角：完整部门与团队治理工作台（新建/编辑/删除团队、预算进度、成员与负责人分配）。
 */
export function TeamsTab({
  auth,
  callerRole,
  currentUserId,
  org = null,
  onTeamsChanged,
}: {
  auth: AuthSession;
  callerRole: OrgRole;
  currentUserId?: string;
  org?: OrgSummary | null;
  onTeamsChanged?: () => void;
}) {
  const isManager = callerRole === "owner" || callerRole === "admin";
  if (!isManager) {
    return <MemberDirectoryView auth={auth} currentUserId={currentUserId} org={org} />;
  }
  return <AdminTeamsWorkspace auth={auth} onTeamsChanged={onTeamsChanged} />;
}

function MemberDirectoryView({
  auth,
  currentUserId,
  org,
}: {
  auth: AuthSession;
  currentUserId?: string;
  org?: OrgSummary | null;
}) {
  const [directory, setDirectory] = useState<OrgDirectoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<DirectoryView>("teams");

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick triggers manual refresh
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    api
      .getOrgDirectory(auth)
      .then((res) => {
        if (alive) setDirectory(res);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载组织通讯录失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadTick]);

  const q = query.trim().toLowerCase();

  const filteredTeams = useMemo(() => {
    const list = directory?.teams ?? [];
    if (!q) return list;
    return list.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.leads.some((l) => (l.display_name ?? l.email).toLowerCase().includes(q)) ||
        (t.members ?? []).some(
          (m) => (m.display_name ?? "").toLowerCase().includes(q) || m.email.toLowerCase().includes(q),
        ),
    );
  }, [directory, q]);

  const filteredPeople = useMemo(() => {
    const list = directory?.members ?? [];
    if (!q) return list;
    return list.filter(
      (m) =>
        (m.display_name ?? "").toLowerCase().includes(q) ||
        m.email.toLowerCase().includes(q) ||
        m.teams.some((t) => t.name.toLowerCase().includes(q)),
    );
  }, [directory, q]);

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载团队与通讯录…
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
  if (!directory) return null;

  if (!directory.directory_enabled) {
    const myTeams = org?.my_membership?.teams ?? [];
    return (
      <div className="flex flex-col gap-4 p-4 sm:p-5">
        <EmptyState
          icon={Lock}
          title="管理员已关闭成员通讯录可见性"
          hint="根据当前组织隐私策略，成员通讯录暂不对普通成员开放。如需了解团队分工或联系管理员，请向组织管理员咨询。"
        />
        {myTeams.length > 0 && (
          <div className="oc-surface-card rounded-xl p-4">
            <div className="mb-2 text-section font-semibold text-fg">我所属的团队</div>
            <div className="flex flex-wrap gap-2">
              {myTeams.map((t) => (
                <TeamBadgeChip key={t.id} team={t} />
              ))}
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2">
          <SegmentedControl<DirectoryView>
            aria-label="通讯录视图"
            size="sm"
            value={view}
            onValueChange={setView}
            options={DIRECTORY_VIEW_OPTIONS}
          />
          <span className="text-caption tabular-nums text-faint">
            {directory.teams.length} 个团队 · {directory.members.length} 位成员
          </span>
        </div>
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
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索同事或团队"
            aria-label="搜索同事或团队"
            className="pl-9"
          />
        </div>
      </div>

      {view === "teams" ? (
        filteredTeams.length === 0 ? (
          <EmptyState
            icon={Building2}
            title={q ? "没有匹配的团队" : "组织尚未划分团队"}
            hint={
              q
                ? "请尝试更换关键词，或切换至「全部同事」查看完整通讯录。"
                : "管理员创建部门与团队后，可在此清晰浏览团队架构与负责人。"
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {filteredTeams.map((team) => {
              const teamMembers =
                team.members ??
                directory.members
                  .filter((m) => m.teams.some((t) => t.id === team.id))
                  .map((m) => ({
                    user_id: m.user_id,
                    display_name: m.display_name,
                    email: m.email,
                    org_role: m.org_role,
                    team_role: (m.teams.find((t) => t.id === team.id)?.team_role ?? "member") as
                      | "lead"
                      | "member",
                    added_at: m.joined_at,
                  }));
              return (
                <article key={team.id} className="oc-surface-card flex min-w-0 flex-col gap-3 rounded-xl p-4">
                  <div className="flex items-start gap-3">
                    <span
                      aria-hidden="true"
                      className="flex size-10 shrink-0 items-center justify-center rounded-xl border text-section font-semibold"
                      style={orgColorBadgeStyle(team.color)}
                    >
                      {team.name.trim().charAt(0).toUpperCase() || "T"}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-section font-semibold text-fg">{team.name}</h3>
                        <span className="font-mono text-caption text-faint">@{team.slug}</span>
                      </div>
                      {team.description && (
                        <p className="mt-0.5 line-clamp-2 text-caption text-muted">{team.description}</p>
                      )}
                    </div>
                    <Badge tone="neutral" size="sm">
                      {team.member_count} 人
                    </Badge>
                  </div>

                  {team.leads.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
                      <Crown size={12} className="shrink-0 text-accent" />
                      <span>负责人：</span>
                      {team.leads.map((l) => (
                        <span key={l.user_id} className="font-medium text-fg">
                          {l.display_name || l.email}
                        </span>
                      ))}
                    </div>
                  )}

                  {teamMembers.length > 0 && (
                    <div className="oc-surface-recessed flex flex-wrap gap-1.5 rounded-lg p-2.5">
                      {teamMembers.map((m) => {
                        const isMe = currentUserId != null && m.user_id === currentUserId;
                        return (
                          <span
                            key={m.user_id}
                            className="inline-flex max-w-full items-center gap-1 rounded-full bg-surface px-2.5 py-0.5 text-caption text-fg shadow-soft"
                          >
                            <span className="truncate">{m.display_name || m.email}</span>
                            {m.team_role === "lead" && (
                              <Crown size={10} className="shrink-0 text-accent" aria-label="负责人" />
                            )}
                            {isMe && <span className="text-accent">（我）</span>}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )
      ) : filteredPeople.length === 0 ? (
        <EmptyState
          icon={Users}
          title="没有匹配的同事"
          hint="试试搜索其他姓名、邮箱前缀或团队名称。"
        />
      ) : (
        <ul className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
          {filteredPeople.map((person: OrgDirectoryMember) => {
            const isMe = currentUserId != null && person.user_id === currentUserId;
            const initial = (person.display_name || person.email || "?").trim().charAt(0).toUpperCase();
            return (
              <li
                key={person.user_id}
                className="oc-surface-card flex min-w-0 flex-col gap-2 rounded-xl p-3.5"
              >
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className="oc-avatar-ring flex size-9 shrink-0 items-center justify-center rounded-full bg-hover text-meta font-semibold text-muted"
                    >
                      {initial}
                    </span>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-section font-semibold text-fg">
                          {person.display_name || person.email}
                        </span>
                        {isMe && (
                          <Badge tone="accent" size="sm">
                            我
                          </Badge>
                        )}
                      </div>
                      <div className="truncate text-caption text-muted">{person.email}</div>
                    </div>
                  </div>
                  <Badge tone={person.org_role === "owner" ? "accent" : "neutral"} size="sm">
                    {orgRoleLabel(person.org_role)}
                  </Badge>
                </div>
                {person.teams.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {person.teams.map((t) => (
                      <TeamBadgeChip key={t.id} team={t} compact />
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AdminTeamsWorkspace({
  auth,
  onTeamsChanged,
}: {
  auth: AuthSession;
  onTeamsChanged?: () => void;
}) {
  const [teams, setTeams] = useState<OrgTeam[]>([]);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState<OrgTeam | null>(null);
  const [memberModalTeam, setMemberModalTeam] = useState<OrgTeam | null>(null);

  const [confirm, confirmEl] = useConfirm();
  const toast = useToast();

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadTick triggers manual refresh
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    Promise.all([api.listOrgTeams(auth), api.listOrgMembers(auth)])
      .then(([tms, ms]) => {
        if (!alive) return;
        setTeams(tms);
        setMembers(ms);
      })
      .catch((e) => {
        if (alive) setErr(orgErrText(e, "加载部门与团队失败"));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, reloadTick]);

  async function reloadAll(notifyParent = true) {
    try {
      const [tms, ms] = await Promise.all([api.listOrgTeams(auth), api.listOrgMembers(auth)]);
      setTeams(tms);
      setMembers(ms);
      if (notifyParent) onTeamsChanged?.();
    } catch (e) {
      toast(orgErrText(e, "刷新团队数据失败"), "error");
    }
  }

  async function handleDelete(team: OrgTeam) {
    const ok = await confirm({
      title: `删除团队「${team.name}」？`,
      body: "删除后团队分组将被移除，但原成员仍保留在组织中且历史用量数据不受影响。",
      danger: true,
      confirmText: "删除团队",
    });
    if (ok !== true) return;
    setBusyId(team.id);
    try {
      await api.deleteOrgTeam(auth, team.id);
      toast("团队已删除", "success");
      await reloadAll(true);
    } catch (e) {
      toast(orgErrText(e, "删除团队失败"), "error");
    } finally {
      setBusyId(null);
    }
  }

  const filteredTeams = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return teams;
    return teams.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.leads.some((l) => (l.display_name ?? l.email).toLowerCase().includes(q)),
    );
  }, [teams, query]);

  const totalTeamSpent = useMemo(() => sumBigStr(teams.map((t) => t.month_org_spent)), [teams]);
  const assignedMemberCount = useMemo(
    () => members.filter((m) => m.status === "active" && (m.teams?.length ?? 0) > 0).length,
    [members],
  );
  const activeMemberCount = useMemo(
    () => members.filter((m) => m.status === "active").length,
    [members],
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-body text-faint">
        <Spinner /> 加载部门与团队…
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

  return (
    <div className="flex min-w-0 flex-col gap-4 p-4 sm:p-5">
      {/* 顶部概览卡 */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatTile label="部门与团队" value={String(teams.length)} unit="个" icon={<Building2 size={13} />} />
        <StatTile
          label="已分组活跃成员"
          value={`${assignedMemberCount} / ${activeMemberCount}`}
          unit="人"
          icon={<Users size={13} />}
        />
        <StatTile
          label="团队本月消耗汇总"
          value={formatCredits(totalTeamSpent)}
          unit="积分"
          icon={<Wallet size={13} />}
          accent
        />
      </div>

      {/* 工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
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
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索团队名称、@slug 或负责人"
            aria-label="搜索团队"
            className="pl-9"
          />
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={() => {
            setEditingTeam(null);
            setEditorOpen(true);
          }}
        >
          <Plus size={15} /> 新建团队
        </Button>
      </div>

      {teams.length === 0 ? (
        <EmptyState
          icon={Building2}
          title="尚未创建部门与团队"
          hint="创建研发、设计、运营等团队后，可在邀请成员时自动分配团队，并按部门维度统计本月消耗与预算。"
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setEditingTeam(null);
                setEditorOpen(true);
              }}
            >
              <Plus size={15} /> 创建第一个团队
            </Button>
          }
        />
      ) : filteredTeams.length === 0 ? (
        <p className="oc-surface-recessed rounded-xl py-8 text-center text-meta text-faint">
          没有匹配的团队。
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {filteredTeams.map((team) => {
            const bv = budgetView(team.monthly_budget, team.month_org_spent);
            const budgetLabel =
              team.monthly_budget == null ? "不限" : formatCredits(team.monthly_budget);
            const busy = busyId === team.id;
            return (
              <article
                key={team.id}
                className="oc-surface-card oc-surface-card-hover flex min-w-0 flex-col justify-between gap-3 rounded-xl p-4"
              >
                <div className="flex flex-col gap-2.5">
                  <div className="flex items-start gap-3">
                    <span
                      aria-hidden="true"
                      className="flex size-10 shrink-0 items-center justify-center rounded-xl border text-section font-semibold"
                      style={orgColorBadgeStyle(team.color)}
                    >
                      {team.name.trim().charAt(0).toUpperCase() || "T"}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="truncate text-section font-semibold text-fg">{team.name}</h3>
                        <span className="font-mono text-caption text-faint">@{team.slug}</span>
                      </div>
                      {team.description ? (
                        <p className="mt-0.5 line-clamp-2 text-caption text-muted">
                          {team.description}
                        </p>
                      ) : (
                        <p className="mt-0.5 text-caption text-faint">暂无团队简介</p>
                      )}
                    </div>
                    <Badge tone="neutral" size="sm">
                      {team.member_count} 人
                    </Badge>
                  </div>

                  {/* 团队负责人 */}
                  <div className="flex flex-wrap items-center gap-1.5 text-caption text-muted">
                    <Crown size={12} className="shrink-0 text-accent" />
                    <span>负责人：</span>
                    {team.leads.length === 0 ? (
                      <span className="text-faint">未指定</span>
                    ) : (
                      team.leads.map((l) => (
                        <span
                          key={l.user_id}
                          className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 font-medium text-fg"
                        >
                          {l.display_name || l.email}
                        </span>
                      ))
                    )}
                  </div>

                  {/* 团队本月累计消耗 vs 月度参考预算 */}
                  <div className="oc-surface-recessed rounded-lg px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2 text-caption">
                      <span className="text-muted">本月团队消耗</span>
                      <span className="font-semibold tabular-nums text-fg">
                        {formatCredits(team.month_org_spent)}
                        <span className="font-normal text-faint"> / {budgetLabel} 积分</span>
                      </span>
                    </div>
                    {bv.hasBudget && (
                      <Progress
                        value={bv.pct}
                        className="mt-1.5"
                        aria-label={`${team.name}月度预算进度`}
                      />
                    )}
                    {bv.over && (
                      <p className="mt-1 text-caption text-warning">
                        已超出团队月度参考预算（软预算预警，不中断成员对话）
                      </p>
                    )}
                  </div>
                </div>

                {/* 操作栏 */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setMemberModalTeam(team)}
                    disabled={busy}
                  >
                    <UserCog size={14} /> 管理成员
                  </Button>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`编辑团队 ${team.name}`}
                      onClick={() => {
                        setEditingTeam(team);
                        setEditorOpen(true);
                      }}
                      disabled={busy}
                    >
                      <Pencil size={14} /> 编辑
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`删除团队 ${team.name}`}
                      onClick={() => void handleDelete(team)}
                      disabled={busy}
                      className="text-danger hover:bg-hover"
                    >
                      <Trash2 size={14} /> 删除
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <TeamEditorModal
        open={editorOpen}
        auth={auth}
        editingTeam={editingTeam}
        onOpenChange={setEditorOpen}
        onSaved={() => reloadAll(true)}
      />

      <TeamMembersModal
        open={memberModalTeam != null}
        auth={auth}
        team={memberModalTeam}
        allMembers={members}
        onOpenChange={(v) => {
          if (!v) setMemberModalTeam(null);
        }}
        onSaved={() => reloadAll(true)}
      />

      {confirmEl}
    </div>
  );
}
