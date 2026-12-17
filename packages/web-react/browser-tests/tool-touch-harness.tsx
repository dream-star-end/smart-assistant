import { createRoot } from "react-dom/client";
import { registerDomainViews } from "../src/hooks/domainViews";
import { ToolCardPolishProbe } from "./tool-card-polish-probe";

registerDomainViews({
  bodies: () => import("../src/components/tool/bodies"),
} as never);

createRoot(document.getElementById("tool-card-polish-root")!).render(<ToolCardPolishProbe />);
