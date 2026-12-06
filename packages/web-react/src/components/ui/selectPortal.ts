export const SELECT_CONTENT_ATTR = "data-oc-select-content";

type OutsideEventLike = {
  target?: EventTarget | null;
  detail?: { originalEvent?: { target?: EventTarget | null } };
  preventDefault: () => void;
};

/**
 * 判断事件目标是否落在 Select 浮层 portal 节点内。
 * 独立为轻量纯模块，避免 DropdownMenu / Popover / Modal / Sheet 把完整 Select 拖入首屏包。
 */
export function isWithinSelectPortal(target: EventTarget | null | undefined): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(`[${SELECT_CONTENT_ATTR}]`));
}

export function isWithinSelectPortalEvent(
  event: Pick<OutsideEventLike, "target" | "detail">,
): boolean {
  return (
    isWithinSelectPortal(event.target) ||
    isWithinSelectPortal(event.detail?.originalEvent?.target)
  );
}

export function guardSelectPortalOutside<E extends OutsideEventLike>(
  handler?: (event: E) => void,
): (event: E) => void {
  return (event: E) => {
    if (isWithinSelectPortalEvent(event)) {
      event.preventDefault();
      return;
    }
    handler?.(event);
  };
}
