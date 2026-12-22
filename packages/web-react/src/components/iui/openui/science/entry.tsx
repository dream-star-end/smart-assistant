import { defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { z } from "zod";
import { LazyBoundary } from "../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../ui/retryableLazy";
import { boardMode, boards, modes } from "./schema";

const Panel = createRetryableLazy(() => import("./Science").then(m => ({ default: m.Science })));
const loading = <div className="text-meta text-muted" aria-busy="true">正在准备科学图表…</div>;
const propsSchema = z.object({
    title: z.string().min(1).max(48), mode: z.enum(modes),
    rows: z.array(z.array(z.number()).min(2).max(6)).max(48).optional(),
    labels: z.array(z.string().max(24)).max(3).optional(),
    params: z.array(z.number()).max(3).optional(), source: z.string().max(160).optional(),
    dataPath: z.string().max(512).optional(), scriptPath: z.string().max(512).optional(),
    dataSha256: z.string().max(64).optional(),
});
export const science = defineComponent({
  name: "Science", description: "Local data, plots, reproducible simulations and editable figures",
  props: propsSchema,
  component: function ScienceNode({ props }) {
    if (useIsStreaming()) return loading;
    return <LazyBoundary fallback={loading}><Panel spec={props} /></LazyBoundary>;
  },
});
export const scienceBoard = defineComponent({
  name: "ScienceBoard", description: "Linked analysis, data exploration and publication",
  props: propsSchema.extend({ mode: z.enum(boards), jobId: z.string().max(36).optional() }),
  component: function BoardNode({ props }) {
    if (useIsStreaming()) return loading;
    const mode = boardMode(props.mode, !!(props.dataPath || props.rows?.length));
    if (!mode) return null;
    return <LazyBoundary fallback={loading}><Panel key={props.jobId} spec={{ ...props, source: props.source || undefined, mode, board: props.mode }} /></LazyBoundary>;
  },
});
