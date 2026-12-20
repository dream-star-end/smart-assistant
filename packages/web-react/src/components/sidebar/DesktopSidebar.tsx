import { type ReactNode, useState } from "react";
import { readArchivedExpanded } from "./sidebarStorage";

/** Avoid running a second, CSS-hidden session tree on phones. Keep the
 * original tree after first display (resize must preserve scroll/search).
 * An expanded archive still needs its existing on-mount history load. */
export function DesktopSidebar({
  visible, userId, children,
}: {
  visible: boolean;
  userId?: string;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(() => visible || readArchivedExpanded(userId));
  if (!mounted && visible) setMounted(true);
  if (!mounted) return null;
  return <div className="hidden md:contents">{children}</div>;
}
