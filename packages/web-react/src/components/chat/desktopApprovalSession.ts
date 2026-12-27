import { createContext } from "react";

// Scoped to the main timeline. The same account can have a desktop conversation,
// a cloud conversation and a Quick Ask window open at once.
export const DesktopApprovalSession = createContext<string | undefined>(undefined);
