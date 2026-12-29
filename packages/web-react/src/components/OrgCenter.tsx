import { Lock } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { canManageOrgBilling } from "../lib/orgBilling";
import { PRODUCT_CAPABILITIES } from "../lib/productCapabilities";
import type { AuthSession, OrgRole, OrgSubscriptionInfo, User } from "../lib/types";
import { Badge, Modal, Tabs } from "./ui";
import { AtelierLazyIcon } from "./ui/AtelierLazyIcons";
import { CreateOrgWizard } from "./org/CreateOrgWizard";
import { InvoicesTab } from "./org/InvoicesTab";
import { MembersTab } from "./org/MembersTab";
import { OrgSubscribeDialog, type OrgSubMode } from "./org/OrgSubscribeDialog";
import { orgErrText, orgRoleLabel, type OrgSection } from "./org/orgShared";
import { OverviewTab } from "./org/OverviewTab";
import { ReportsTab } from "./org/ReportsTab";
import { SkillsTab } from "./org/SkillsTab";

// 共享 helper 已迁至叶子模块 org/orgShared(权威源);此处 re-export 兼容既有引用点。
export { orgErrText, orgRoleLabel, type OrgSection } from "./org/orgShared";

type LegacyOrgModalSection = "overview" | "members" | "skills" | "reports" | "invoices";

const SECTIONS: { id: LegacyOrgModalSection; label: string }[] = [
  { id: "overview", label: "概览" },
  { id: "members", label: "成员" },
  { id: "skills", label: "技能" },
  { id: "reports", label: "报表" },
  { id: "invoices", label: "发票" },
];

function toLegacyModalSection(sec?: OrgSection): LegacyOrgModalSection {
  if (
    sec === "members" ||
    sec === "skills" ||
    sec === "reports" ||
    sec === "invoices" ||
    sec === "overview"
  ) {
    return sec;
  }
  return "overview";
}

/**
 * 组织中心（企业版 P3.1）：概览 / 成员 / 技能 / 报表 / 发票 五分区。
 *
 * 骨架镜像 SettingsCenter（Dialog + 分段 Tabs + 滚动 body）。org 由服务端从 caller
 * membership 推导，前端任何请求**不带** org_id。各分区懒加载（组件按 section 条件渲染，
 * 首次挂载即拉；useEffect 依赖数组绝不含自身 loading，防永久转圈——见各 Tab 注释）。
 *
 * 计费面注意：批次 B（充值/余额/订单/流水）、批次 C（技能）端点集成期可能 404/501，
 * 相关 Tab 一律 try/catch，失败时以 orgErrText 展示后端文案（优先 ApiError.message），
 * 绝不白屏。大数（credits / token / amount_cents）全程字符串，禁止 Number() 化。
 *
 * 入口权限：App 仅对 org owner/admin 开放本中心（成员在设置·账户页只读展示归属）。
 * callerRole 仍按 user.org.role 传下，成员维度控件（改角色）在 owner 才显示。
 */
export function OrgCenter({
  open,
  auth,
  user,
  onClose,
  onRefreshMe,
  initialSection = "overview",
}: {
  open: boolean;
  auth: AuthSession | null;
  user: User | null;
  onClose: () => void;
  /** 充值到账 / 成员变更后调用（App 重拉 /api/me）。 */
  onRefreshMe?: () => void;
  /** 教程等外部入口可直达具体分区；无组织用户仍优先显示创建向导。 */
  initialSection?: OrgSection;
}) {
  const [section, setSection] = useState<LegacyOrgModalSection>(() =>
    toLegacyModalSection(initialSection),
  );

  const noOrg = !user?.org;
  const callerRole: OrgRole = user?.org?.role ?? "member";
  // 计费写面门:owner 恒可 + 财务委派被授予者(三期)。派生自 /api/me 的 org.billing_delegate。
  const canManageBilling = canManageOrgBilling(callerRole, user?.org?.billing_delegate);

  // ── 订阅单一权威源(二期):OrgCenter 顶层拉一次,概览渲染 + 成员满席闸共用。 ──
  const [subInfo, setSubInfo] = useState<OrgSubscriptionInfo | null>(null);
  const [subLoading, setSubLoading] = useState(false);
  const [subErr, setSubErr] = useState<string | null>(null);
  const [subReload, setSubReload] = useState(0);
  // 到账后概览重拉(org 钱包 / 成员数),bump 传入 OverviewTab 的 reloadKey。
  const [overviewReload, setOverviewReload] = useState(0);
  // owner 订阅 / 加席弹层(两模式);OrgCenter 托管,概览与成员页均可触发。
  const [payDialog, setPayDialog] = useState<OrgSubMode | null>(null);

  // 关闭面板：复位分区（避免重开残留在非概览页）。
  useEffect(() => {
    if (open) {
      setSection(toLegacyModalSection(initialSection));
    } else {
      setSection("overview");
      setPayDialog(null);
    }
  }, [open, initialSection]);

  // 有 org 时拉订阅(member 可读)。依赖不含 subLoading(防转圈);noOrg / 未登录不拉。
  useEffect(() => {
    if (!open || !auth || noOrg) {
      setSubInfo(null);
      return;
    }
    let alive = true;
    setSubLoading(true);
    setSubErr(null);
    api
      .getOrgSubscription(auth)
      .then((info) => {
        if (alive) setSubInfo(info);
      })
      .catch((e) => {
        if (alive) setSubErr(orgErrText(e, "加载订阅信息失败"));
      })
      .finally(() => {
        if (alive) setSubLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, auth, noOrg, subReload]);

  // 订阅 / 加席到账:刷新归属 + 重拉订阅 + 概览。
  const onSubPaid = useCallback(() => {
    onRefreshMe?.();
    setSubReload((n) => n + 1);
    setOverviewReload((n) => n + 1);
  }, [onRefreshMe]);

  const showWizard = !!auth && noOrg;

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      mobile="center"
      size="lg"
      title={
        <OrgCenterTitle
          showWizard={showWizard}
          orgName={user?.org?.name}
          hasOrg={Boolean(user?.org)}
          callerRole={callerRole}
        />
      }
      toolbar={
        !showWizard ? (
          <Tabs
            aria-label="组织分区"
            idBase="org"
            variant="underline"
            size="md"
            layout="grid"
            bordered={false}
            value={section}
            onValueChange={(v) => setSection(v as LegacyOrgModalSection)}
            items={SECTIONS.map((s) => ({
              value: s.id,
              label: s.label,
              featureId: PRODUCT_CAPABILITIES.organization.id,
            }))}
            className="-mb-3 px-1"
          />
        ) : undefined
      }
      className={
        showWizard
          ? "max-h-[min(85dvh,46rem)] rounded-2xl bg-surface"
          : "h-[min(85dvh,46rem)] rounded-2xl bg-surface"
      }
      bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden p-0"
    >
      <div
        role={showWizard ? undefined : "tabpanel"}
        id={showWizard ? undefined : `org-panel-${section}`}
        aria-labelledby={showWizard ? undefined : `org-tab-${section}`}
        className="min-h-0 flex-1 overflow-y-auto"
        data-product-feature={PRODUCT_CAPABILITIES.organization.id}
      >
        {!auth ? (
          <div className="px-5 py-10">
            <div className="oc-surface-card mx-auto flex max-w-sm flex-col items-center gap-2.5 rounded-2xl px-6 py-8 text-center">
              <span className="oc-icon-badge size-10 rounded-xl" aria-hidden="true">
                <Lock size={17} strokeWidth={1.8} />
              </span>
              <p className="text-body text-muted">请先登录。</p>
            </div>
          </div>
        ) : showWizard ? (
          <CreateOrgWizard auth={auth} onCreated={() => onRefreshMe?.()} onCancel={onClose} />
        ) : (
          <>
            {section === "overview" && (
              <OverviewTab
                auth={auth}
                onRefreshMe={onRefreshMe}
                reloadKey={overviewReload}
                subInfo={subInfo}
                subLoading={subLoading}
                subErr={subErr}
                onRetrySub={() => setSubReload((n) => n + 1)}
                canManageBilling={canManageBilling}
                onSubscribe={() => setPayDialog("subscribe")}
                onAddSeats={() => setPayDialog("seats")}
              />
            )}
            {section === "members" && (
              <MembersTab
                auth={auth}
                callerRole={callerRole}
                onRefreshMe={onRefreshMe}
                subscription={subInfo?.subscription ?? null}
                canManageBilling={canManageBilling}
                onAddSeats={() => setPayDialog("seats")}
              />
            )}
            {section === "skills" && <SkillsTab auth={auth} />}
            {section === "reports" && <ReportsTab auth={auth} />}
            {section === "invoices" && (
              <InvoicesTab auth={auth} canManageBilling={canManageBilling} />
            )}
          </>
        )}
      </div>

      {/* owner 订阅 / 加席弹层(挂在内容子树内,走 openModalStack 避免关闭子弹窗级联误关组织中心)。 */}
      {auth && !noOrg && (
        <OrgSubscribeDialog
          open={payDialog != null}
          auth={auth}
          mode={payDialog ?? "subscribe"}
          subInfo={subInfo}
          onSwitchMode={setPayDialog}
          onClose={() => setPayDialog(null)}
          onPaid={onSubPaid}
        />
      )}
    </Modal>
  );
}

function OrgCenterTitle({
  showWizard,
  orgName,
  hasOrg,
  callerRole,
}: {
  showWizard: boolean;
  orgName?: string;
  hasOrg: boolean;
  callerRole: OrgRole;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <span
        className="oc-icon-badge oc-icon-badge-accent size-7 shrink-0 rounded-lg"
        aria-hidden="true"
      >
        <AtelierLazyIcon name="org" size={15} />
      </span>
      <span className="min-w-0 truncate text-title font-semibold tracking-tight text-fg">
        {showWizard ? "创建组织" : (orgName ?? "组织")}
      </span>
      {!showWizard && hasOrg && (
        <Badge tone="neutral" size="sm">
          {orgRoleLabel(callerRole)}
        </Badge>
      )}
    </span>
  );
}
