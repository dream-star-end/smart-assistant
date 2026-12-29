import { Crown, Search, Users } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession, OrgAvatarColor, OrgMember, OrgTeam } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Badge, Button, Checkbox, Field, Input, Modal, Spinner, Textarea, useToast } from "../ui";
import { ColorSwatchPicker } from "./module-orgUi";
import { orgErrText, orgRoleLabel } from "./orgShared";

export function TeamEditorModal({
  open,
  auth,
  editingTeam,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  auth: AuthSession;
  editingTeam: OrgTeam | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState<OrgAvatarColor>("terracotta");
  const [monthlyBudget, setMonthlyBudget] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editingTeam) {
      setName(editingTeam.name);
      setSlug(editingTeam.slug);
      setDescription(editingTeam.description ?? "");
      setColor(editingTeam.color ?? "terracotta");
      setMonthlyBudget(editingTeam.monthly_budget ?? "");
    } else {
      setName("");
      setSlug("");
      setDescription("");
      setColor("terracotta");
      setMonthlyBudget("");
    }
  }, [open, editingTeam]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || saving) return;
    const rawBudget = monthlyBudget.trim();
    if (rawBudget !== "" && (!/^\d+$/.test(rawBudget) || BigInt(rawBudget) <= 0n)) {
      toast("月度参考预算须为正整数积分，或留空表示不设上限", "error");
      return;
    }
    const cleanSlug = slug.trim().toLowerCase();
    if (cleanSlug !== "" && !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(cleanSlug)) {
      toast("团队短号仅支持小写字母、数字与连字符，且不能以连字符开头或结尾", "error");
      return;
    }

    setSaving(true);
    try {
      const budgetPayload: string | null = rawBudget === "" ? null : rawBudget;
      if (editingTeam) {
        await api.updateOrgTeam(auth, editingTeam.id, {
          name: trimmedName,
          slug: cleanSlug || undefined,
          description: description.trim(),
          color,
          monthly_budget: budgetPayload,
        });
        toast("团队信息已更新", "success");
      } else {
        await api.createOrgTeam(auth, {
          name: trimmedName,
          slug: cleanSlug || undefined,
          description: description.trim(),
          color,
          monthly_budget: budgetPayload,
        });
        toast("团队已创建", "success");
      }
      onOpenChange(false);
      await onSaved();
    } catch (err) {
      toast(orgErrText(err, editingTeam ? "更新团队失败" : "创建团队失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      mobile="sheet"
      size="md"
      title={editingTeam ? `编辑团队 · ${editingTeam.name}` : "新建部门 / 团队"}
      description="按部门或项目划分团队，便于按团队追踪月度消耗、分配邀请与组织通讯录。"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
            取消
          </Button>
          <Button
            type="submit"
            form="org-team-editor-form"
            variant="primary"
            size="sm"
            disabled={saving || name.trim().length === 0}
          >
            {saving ? <Spinner size={14} /> : null}
            {editingTeam ? "保存修改" : "创建团队"}
          </Button>
        </div>
      }
    >
      <form id="org-team-editor-form" onSubmit={handleSubmit} className="flex flex-col gap-3.5">
        <Field label="团队名称" required>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：核心研发、算法研究、增长运营"
            maxLength={80}
            required
          />
        </Field>

        <Field
          label="团队短号（选填）"
          hint="用于团队列表与通讯录中快捷识别团队，留空将自动生成；仅支持小写字母、数字和连字符"
        >
          <Input
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            placeholder="例如：engineering"
            maxLength={64}
            className="font-mono"
          />
        </Field>

        <Field label="团队简介" hint="简述团队职责，成员通讯录中可见（最多 300 字）">
          <Textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="负责产品架构、核心平台与技术基建…"
            rows={3}
            maxLength={300}
          />
        </Field>

        <Field
          label="团队月度参考预算（积分）"
          hint="软预算预警指标：用于部门用量看板与超支预警展示，不中断成员对话（成员硬限额请在成员列表设置）；留空表示不限"
        >
          <Input
            value={monthlyBudget}
            onChange={(e) => setMonthlyBudget(e.target.value)}
            placeholder="留空为不限（如 50000）"
            inputMode="numeric"
          />
        </Field>

        <Field label="团队徽标色">
          <ColorSwatchPicker value={color} onChange={setColor} label="团队徽标色" />
        </Field>
      </form>
    </Modal>
  );
}

export function TeamMembersModal({
  open,
  auth,
  team,
  allMembers,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  auth: AuthSession;
  team: OrgTeam | null;
  allMembers: OrgMember[];
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [selectedMap, setSelectedMap] = useState<Record<string, "lead" | "member">>({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !team) return;
    setQuery("");
    const init: Record<string, "lead" | "member"> = {};
    if (team.members && team.members.length > 0) {
      for (const m of team.members) {
        init[m.user_id] = m.team_role === "lead" ? "lead" : "member";
      }
    } else {
      for (const l of team.leads) {
        init[l.user_id] = "lead";
      }
      for (const m of allMembers) {
        const badge = m.teams?.find((t) => t.id === team.id);
        if (badge) {
          init[m.user_id] = badge.team_role === "lead" ? "lead" : "member";
        }
      }
    }
    setSelectedMap(init);
  }, [open, team, allMembers]);

  const activeMembers = useMemo(
    () => allMembers.filter((m) => m.status === "active"),
    [allMembers],
  );

  const visibleMembers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return activeMembers;
    return activeMembers.filter(
      (m) => (m.display_name ?? "").toLowerCase().includes(q) || m.email.toLowerCase().includes(q),
    );
  }, [activeMembers, query]);

  const selectedEntries = Object.entries(selectedMap);
  const leadCount = selectedEntries.filter(([, r]) => r === "lead").length;

  function toggleMember(uid: string) {
    setSelectedMap((prev) => {
      const next = { ...prev };
      if (next[uid]) {
        delete next[uid];
      } else {
        next[uid] = "member";
      }
      return next;
    });
  }

  function toggleLead(uid: string) {
    setSelectedMap((prev) => {
      const cur = prev[uid];
      if (!cur) return { ...prev, [uid]: "lead" };
      return { ...prev, [uid]: cur === "lead" ? "member" : "lead" };
    });
  }

  async function saveMembers() {
    if (!team || saving) return;
    setSaving(true);
    try {
      const payload = Object.entries(selectedMap).map(([user_id, team_role]) => ({
        user_id,
        team_role,
      }));
      await api.setOrgTeamMembers(auth, team.id, payload);
      toast(`已更新「${team.name}」成员配置`, "success");
      onOpenChange(false);
      await onSaved();
    } catch (err) {
      toast(orgErrText(err, "更新团队成员失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      mobile="sheet"
      size="lg"
      title={team ? `管理成员 · ${team.name}` : "管理团队成员"}
      description="勾选加入该团队的组织成员，并可指定一名或多名团队负责人（Team Lead）。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-caption tabular-nums text-muted">
            已选 {selectedEntries.length} 位成员（含 {leadCount} 位负责人）
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
              取消
            </Button>
            <Button variant="primary" size="sm" onClick={saveMembers} disabled={saving}>
              {saving ? <Spinner size={14} /> : null}
              保存成员配置
            </Button>
          </div>
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        <div className="relative">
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
            placeholder="搜索成员姓名或邮箱"
            aria-label="搜索可选成员"
            className="pl-9"
          />
        </div>

        {visibleMembers.length === 0 ? (
          <div className="oc-surface-recessed flex flex-col items-center gap-1 rounded-xl py-8 text-center text-meta text-faint">
            <Users size={18} />
            <span>没有匹配的组织成员</span>
          </div>
        ) : (
          <ul className="flex max-h-[22rem] flex-col gap-1.5 overflow-y-auto pr-0.5">
            {visibleMembers.map((m) => {
              const roleInTeam = selectedMap[m.user_id];
              const checked = roleInTeam !== undefined;
              const isLead = roleInTeam === "lead";
              return (
                <li
                  key={m.user_id}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 transition-colors",
                    checked
                      ? "border-accent/40 bg-accent-soft/40"
                      : "border-border bg-surface hover:bg-hover/50",
                  )}
                >
                  <Checkbox
                    checked={checked}
                    onChange={() => toggleMember(m.user_id)}
                    className="min-w-0 flex-1"
                    label={
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium text-fg">
                          {m.display_name || m.email}
                        </span>
                        <Badge tone="neutral" size="sm">
                          {orgRoleLabel(m.org_role)}
                        </Badge>
                      </span>
                    }
                    description={m.email}
                  />

                  {checked && (
                    <Button
                      type="button"
                      size="sm"
                      variant={isLead ? "primary" : "secondary"}
                      onClick={() => toggleLead(m.user_id)}
                      aria-pressed={isLead}
                      aria-label={
                        isLead
                          ? `取消 ${m.display_name || m.email} 的负责人身份`
                          : `设 ${m.display_name || m.email} 为负责人`
                      }
                    >
                      <Crown size={13} />
                      {isLead ? "负责人" : "设为负责人"}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
