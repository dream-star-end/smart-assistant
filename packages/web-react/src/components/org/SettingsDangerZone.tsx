import { AlertTriangle, Crown, LifeBuoy, LogOut } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import type { AuthSession, OrgMember, OrgSummary } from "../../lib/types";
import { Alert, Button, CopyChip, Input, Modal, Select, Spinner, useToast } from "../ui";
import { orgErrText, orgRoleLabel } from "./orgShared";

export interface SettingsDangerZoneProps {
  auth: AuthSession;
  org: OrgSummary;
  isOwner: boolean;
  currentUserId?: string;
  onRefreshAll?: () => void;
}

/**
 * 组织危险操作区（独立子组件，内置二次确认 Modal）：
 * - `owner`：将组织所有权转让给其他活跃成员（需输入组织名二次确认）；
 *   若为单人组织（`member_count <= 1`），明确展示「邀请新拥有者后转让」与「联系客服协助解散/注销」双路径，避免死循环；
 * - `admin` / `member`：自主退出当前组织（二次确认弹窗）。
 */
export function SettingsDangerZone({
  auth,
  org,
  isOwner,
  currentUserId,
  onRefreshAll,
}: SettingsDangerZoneProps) {
  const toast = useToast();

  const [leaveModalOpen, setLeaveModalOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [leaveErr, setLeaveErr] = useState<string | null>(null);

  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [members, setMembers] = useState<OrgMember[]>([]);
  const [membersLoading, setMembersLoading] = useState(false);
  const [targetOwnerId, setTargetOwnerId] = useState("");
  const [transferConfirmName, setTransferConfirmName] = useState("");
  const [transferring, setTransferring] = useState(false);
  const [transferErr, setTransferErr] = useState<string | null>(null);

  const isSoloOwner = isOwner && org.member_count <= 1;
  const supportTicketInfo = `组织注销/解散申请｜组织名称：${org.name}｜组织 ID：${org.id}`;

  useEffect(() => {
    if (!transferModalOpen || !isOwner) return;
    let alive = true;
    setMembersLoading(true);
    setTransferErr(null);
    api
      .listOrgMembers(auth)
      .then((list) => {
        if (!alive) return;
        const candidates = list.filter(
          (m) => m.status === "active" && m.org_role !== "owner" && m.user_id !== currentUserId,
        );
        setMembers(candidates);
        setTargetOwnerId((cur) =>
          candidates.some((c) => c.user_id === cur) ? cur : (candidates[0]?.user_id ?? ""),
        );
      })
      .catch((e) => {
        if (alive) setTransferErr(orgErrText(e, "加载组织成员列表失败"));
      })
      .finally(() => {
        if (alive) setMembersLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [auth, currentUserId, isOwner, transferModalOpen]);

  const handleConfirmLeave = useCallback(async () => {
    if (leaving) return;
    setLeaving(true);
    setLeaveErr(null);
    try {
      await api.leaveOrg(auth);
      setLeaveModalOpen(false);
      toast("已退出组织", "success");
      onRefreshAll?.();
    } catch (e) {
      const msg = orgErrText(e, "退出组织失败");
      setLeaveErr(msg);
      toast(msg, "error");
    } finally {
      setLeaving(false);
    }
  }, [auth, leaving, onRefreshAll, toast]);

  const handleConfirmTransfer = useCallback(async () => {
    if (transferring || !targetOwnerId) return;
    if (transferConfirmName.trim() !== org.name.trim()) {
      setTransferErr(`请输入准确的组织名称「${org.name}」以确认所有权转让`);
      return;
    }
    setTransferring(true);
    setTransferErr(null);
    try {
      await api.transferOrgOwner(auth, targetOwnerId);
      setTransferModalOpen(false);
      setTransferConfirmName("");
      toast("已转让组织所有权", "success");
      onRefreshAll?.();
    } catch (e) {
      const msg = orgErrText(e, "转让组织所有权失败");
      setTransferErr(msg);
      toast(msg, "error");
    } finally {
      setTransferring(false);
    }
  }, [auth, onRefreshAll, org.name, targetOwnerId, toast, transferConfirmName, transferring]);

  const memberOptions = members.map((m) => ({
    value: m.user_id,
    label: m.display_name ? `${m.display_name} (${m.email})` : m.email,
    description: `当前角色：${orgRoleLabel(m.org_role)}`,
  }));

  return (
    <>
      <section className="oc-callout oc-callout-danger rounded-2xl p-5" data-testid="org-danger-zone">
        <div className="flex items-center gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-danger size-8 rounded-lg" aria-hidden="true">
            <AlertTriangle size={15} strokeWidth={1.75} />
          </span>
          <div>
            <h2 className="text-section font-semibold text-fg">危险操作区</h2>
            <p className="text-caption text-muted">
              涉及组织归属权变更或退出组织，执行前请仔细核对影响范围
            </p>
          </div>
        </div>

        {isOwner ? (
          <div className="mt-4 flex flex-col gap-4 border-t border-border/60 pt-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="text-body font-semibold text-fg">转让组织所有权</div>
                <p className="mt-0.5 text-caption text-muted">
                  将拥有者身份移交给组织内另一位活跃成员；转让后你的角色将降为管理员（如需退出组织请先完成转让）。
                </p>
              </div>
              <Button
                type="button"
                variant="danger"
                size="sm"
                onClick={() => {
                  setTransferConfirmName("");
                  setTransferErr(null);
                  setTransferModalOpen(true);
                }}
                data-testid="org-open-transfer-btn"
                className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
              >
                <Crown size={14} strokeWidth={1.75} />
                转让组织所有权
              </Button>
            </div>

            {isSoloOwner && (
              <div
                className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3.5"
                data-testid="org-solo-owner-guidance"
              >
                <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
                  <LifeBuoy size={14} strokeWidth={1.75} className="text-warning" aria-hidden="true" />
                  当前组织仅你 1 位成员，如何退出或解散组织？
                </div>
                <ul className="list-disc space-y-1 pl-4 text-caption leading-relaxed text-muted">
                  <li>
                    <strong className="font-medium text-fg">方式一（保留组织并移交）</strong>
                    ：先在「成员与邀请」中邀请新拥有者加入，再通过上方「转让组织所有权」完成交接后即可自行退出。
                  </li>
                  <li>
                    <strong className="font-medium text-fg">方式二（解散 / 注销组织）</strong>
                    ：单人组织涉及余额与发票资产核销，暂不支持在线自助注销。请复制下方组织信息联系平台客服协助解散。
                  </li>
                </ul>
                <div className="flex flex-wrap items-center gap-2 pt-0.5 text-caption text-faint">
                  <span>客服核验信息：</span>
                  <CopyChip
                    value={supportTicketInfo}
                    label={`复制组织信息（${org.name}）`}
                    className="bg-surface text-fg"
                  />
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="mt-4 flex flex-col gap-3 border-t border-border/60 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="text-body font-semibold text-fg">退出当前组织</div>
              <p className="mt-0.5 text-caption text-muted">
                退出后你将立即失去组织共享钱包结算、团队归属与组织共享技能权限（个人会话与个人积分不受影响）。
              </p>
            </div>
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={() => {
                setLeaveErr(null);
                setLeaveModalOpen(true);
              }}
              data-testid="org-open-leave-btn"
              className="shrink-0 gap-1.5 [@media(hover:none)]:min-h-11"
            >
              <LogOut size={14} strokeWidth={1.75} />
              退出当前组织
            </Button>
          </div>
        )}
      </section>

      <Modal
        open={leaveModalOpen}
        onOpenChange={(o) => !leaving && setLeaveModalOpen(o)}
        size="sm"
        title="确认退出当前组织？"
      >
        <div className="flex flex-col gap-4">
          <p className="text-body leading-relaxed text-muted">
            你将退出组织「<strong className="font-semibold text-fg">{org.name}</strong>
            」。退出后你的后续对话将改回个人账户计费，如需再次加入需由组织管理员重新邀请。
          </p>
          {leaveErr && (
            <Alert tone="danger" className="text-meta">
              {leaveErr}
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={leaving}
              onClick={() => setLeaveModalOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={leaving}
              onClick={() => void handleConfirmLeave()}
              data-testid="org-confirm-leave-btn"
            >
              {leaving ? <Spinner size={14} /> : null}
              确认退出组织
            </Button>
          </div>
        </div>
      </Modal>

      <TransferOwnerModal
        open={transferModalOpen}
        onOpenChange={(o) => !transferring && setTransferModalOpen(o)}
        orgName={org.name}
        supportTicketInfo={supportTicketInfo}
        membersLoading={membersLoading}
        memberOptions={memberOptions}
        targetOwnerId={targetOwnerId}
        onTargetOwnerChange={setTargetOwnerId}
        transferConfirmName={transferConfirmName}
        onTransferConfirmNameChange={setTransferConfirmName}
        transferErr={transferErr}
        transferring={transferring}
        onConfirm={() => void handleConfirmTransfer()}
      />
    </>
  );
}

interface TransferOwnerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgName: string;
  supportTicketInfo: string;
  membersLoading: boolean;
  memberOptions: Array<{ value: string; label: string; description: string }>;
  targetOwnerId: string;
  onTargetOwnerChange: (value: string) => void;
  transferConfirmName: string;
  onTransferConfirmNameChange: (value: string) => void;
  transferErr: string | null;
  transferring: boolean;
  onConfirm: () => void;
}

function TransferOwnerModal(props: TransferOwnerModalProps) {
  const {
    open, onOpenChange, orgName, supportTicketInfo, membersLoading, memberOptions,
    targetOwnerId, onTargetOwnerChange, transferConfirmName, onTransferConfirmNameChange,
    transferErr, transferring, onConfirm,
  } = props;
  const confirmDisabled =
    transferring ||
    memberOptions.length === 0 ||
    !targetOwnerId ||
    transferConfirmName.trim() !== orgName.trim();
  return (
    <Modal open={open} onOpenChange={onOpenChange} size="md" title="转让组织所有权">
      <div className="flex flex-col gap-4">
        <Alert tone="warning" className="text-meta">
          转让完成后新拥有者将接管全部计费、套餐续费、默认钱包开关与成员角色权限，你本人将转为管理员。
        </Alert>

        {membersLoading ? (
          <div className="flex items-center gap-2 py-4 text-body text-muted">
            <Spinner size={15} /> 正在加载可接任成员…
          </div>
        ) : memberOptions.length === 0 ? (
          <div className="oc-surface-recessed flex flex-col gap-2.5 rounded-xl p-3.5 text-body text-muted">
            <p>当前组织暂无其他活跃成员可接任拥有者，你可以选择以下任一方式：</p>
            <ul className="list-disc space-y-1 pl-4 text-meta">
              <li>先在「成员与邀请」中邀请一位新成员加入，随后返回此处将所有权转让给对方。</li>
              <li>若希望解散或注销当前单人组织，请复制下方组织信息联系平台客服协助处理。</li>
            </ul>
            <div className="pt-0.5">
              <CopyChip value={supportTicketInfo} label={`复制组织信息（${orgName}）`} className="bg-surface text-fg" />
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <span className="text-meta font-medium text-fg">选择新拥有者</span>
              <Select aria-label="选择新拥有者" value={targetOwnerId} onValueChange={onTargetOwnerChange} options={memberOptions} />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="org-transfer-confirm-input" className="text-meta font-medium text-fg">
                请输入组织名称「{orgName}」确认操作
              </label>
              <Input
                id="org-transfer-confirm-input"
                value={transferConfirmName}
                onChange={(e) => onTransferConfirmNameChange(e.target.value)}
                placeholder={orgName}
              />
            </div>
          </>
        )}

        {transferErr && (
          <Alert tone="danger" className="text-meta">
            {transferErr}
          </Alert>
        )}

        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" disabled={transferring} onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="button" variant="danger" disabled={confirmDisabled} onClick={onConfirm} data-testid="org-confirm-transfer-btn">
            {transferring ? <Spinner size={14} /> : null}
            确认转让所有权
          </Button>
        </div>
      </div>
    </Modal>
  );
}
