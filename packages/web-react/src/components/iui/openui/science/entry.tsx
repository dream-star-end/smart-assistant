import { defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { z } from "zod";
import { LazyBoundary } from "../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../ui/retryableLazy";
import { modes } from "./schema";

const Panel = createRetryableLazy(() => import("./Science").then(m => ({ default: m.Science })));
const loading = <div className="text-meta text-muted" aria-busy="true">正在准备科学图表…</div>;
export const science = defineComponent({
  name: "Science", description: "Local data, plots, reproducible simulations and editable figures",
  props: z.object({
    title: z.string().min(1).max(48), mode: z.enum(modes),
    rows: z.array(z.array(z.number()).min(2).max(6)).max(48).optional(),
    labels: z.array(z.string().max(24)).max(3).optional(),
    params: z.array(z.number()).max(3).optional(), source: z.string().max(160).optional(),
    dataPath: z.string().max(512).optional(), scriptPath: z.string().max(512).optional(),
    dataSha256: z.string().max(64).optional(),
  }),
  component: function ScienceNode({ props }) {
    if (useIsStreaming()) return loading;
    return <LazyBoundary fallback={loading}><Panel spec={props} /></LazyBoundary>;
  },
});
