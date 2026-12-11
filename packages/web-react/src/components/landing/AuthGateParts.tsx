import { Eye, EyeOff } from "lucide-react";
import { type MouseEvent as ReactMouseEvent, useState } from "react";
import { LEGAL_DOCS, type LegalKind } from "../../lib/legal";
import { cn } from "../../lib/utils";
import { LegalDocBody } from "../LegalPage";
import { IconButton, Input, type InputProps, Modal } from "../ui";

export const LOGIN_PENDING_TIMEOUT_MS = 6000;
export const PUBLIC_CFG_ERROR_TEXT = "安全配置加载失败，请检查网络后重试";

/**
 * 行内文字按钮(忘记密码 / 立即注册 / 去登录 / 重新发送 …)的触屏补丁(a11y-B landing#2):
 * 桌面保持 18–20px 的文字行,hover:none 或窄屏移动端(max-sm)下撑到 44px 命中并左右加一点内距。
 */
export const TOUCH_TEXT_BTN =
  "[@media(hover:none)]:inline-flex [@media(hover:none)]:min-h-11 [@media(hover:none)]:items-center [@media(hover:none)]:px-2 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center max-sm:px-2";

/**
 * 带「显示 / 隐藏」切换的密码框。注册与重置都要把密码输两遍,输错只能整段删掉重来,
 * 移动端尤其难受;切换按钮的可及名带上字段名(显示密码 / 显示确认密码 …),同一表单里
 * 两枚按钮不会同名。切换不改变 value,也不动 autoComplete —— 密码管理器照常工作。
 */
export function PasswordInput({
  fieldLabel,
  className,
  ...props
}: Omit<InputProps, "type"> & { fieldLabel: string }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="relative">
      <Input
        {...props}
        type={shown ? "text" : "password"}
        className={cn("pr-11 max-sm:min-h-11 max-sm:pr-12", className)}
      />
      <IconButton
        size="sm"
        variant="muted"
        shape="square"
        aria-label={`${shown ? "隐藏" : "显示"}${fieldLabel}`}
        aria-pressed={shown}
        onClick={() => setShown((s) => !s)}
        // 输入框在触屏与窄屏移动端下 min-h-11,按钮同样升到 44px;竖向居中而不写死 top 值。
        className="absolute inset-y-0 right-1.5 my-auto max-sm:right-0.5 max-sm:size-11"
      >
        {shown ? <EyeOff size={16} /> : <Eye size={16} />}
      </IconButton>
    </div>
  );
}

/**
 * 《用户协议》《隐私政策》链接对：普通点击就地弹窗展示正文（Modal 正文区自带
 * overflow-y-auto 滚动条），带修饰键/中键仍按 <a href> 原生行为新标签打开 /terms /privacy。
 * 用 <a> 而非 button：登录/注册按钮的可及名唯一性有测试红线（getByRole("button")），
 * 且 <a href> 属交互内容，位于 <label> 内点击时按 HTML 规范不会触发 label 的
 * checkbox 激活转发——链接可点、勾选不误触。弹窗经 Radix Portal 渲染在 body 下,
 * 不落在 <label> DOM 内,同样不会误触勾选。
 */
export function LegalLinks() {
  const [openDoc, setOpenDoc] = useState<LegalKind | null>(null);

  const openInModal = (kind: LegalKind) => (e: ReactMouseEvent<HTMLAnchorElement>) => {
    // 修饰键/非主键点击保留浏览器原生"新标签打开"语义,只有普通左键点击走弹窗。
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    setOpenDoc(kind);
  };

  return (
    <>
      <a
        href="/terms"
        target="_blank"
        rel="noreferrer"
        onClick={openInModal("terms")}
        className="text-accent hover:underline"
      >
        《用户协议》
      </a>
      与
      <a
        href="/privacy"
        target="_blank"
        rel="noreferrer"
        onClick={openInModal("privacy")}
        className="text-accent hover:underline"
      >
        《隐私政策》
      </a>
      <Modal
        open={openDoc !== null}
        onOpenChange={(open) => {
          if (!open) setOpenDoc(null);
        }}
        title={openDoc ? LEGAL_DOCS[openDoc].title : ""}
        // 更新日期与生效日期恒为同一个 TERMS_VERSION:只标一次,窄屏也不再把日期折成两行。
        description={openDoc ? `生效日期：${LEGAL_DOCS[openDoc].updated}` : ""}
        className="max-w-2xl"
      >
        {openDoc && <LegalDocBody kind={openDoc} />}
      </Modal>
    </>
  );
}
