import { createContext, type ReactNode, useContext } from "react";

/**
 * 「安静表面」上下文（从 Quiet.tsx 拆出以断开 Button → Quiet → StatusPill 静态边，
 * 避免首屏 ChunkErrorBoundary 经 Button 将 StatusPill 拖入入口静态闭包）。
 */
const QuietContext = createContext(false);

export function QuietSurface({ children }: { children: ReactNode }) {
  return <QuietContext.Provider value={true}>{children}</QuietContext.Provider>;
}

export function useQuiet() {
  return useContext(QuietContext);
}
