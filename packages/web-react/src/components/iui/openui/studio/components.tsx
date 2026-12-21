import { defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { z } from "zod";
import { LazyBoundary } from "../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../ui/retryableLazy";
import { safeProgram, safeTick } from "./labProtocol";

const Sheet = createRetryableLazy(() => import("./VisualSheet").then(m => ({ default: m.VisualSheet })));
const Lab = createRetryableLazy(() => import("./RuntimeLab").then(m => ({ default: m.RuntimeLab })));
const title = z.string().min(1).max(180);
const loading = <div className="text-meta text-muted" aria-busy="true">准备实验…</div>;

export const visualSheet = defineComponent({
  name: "VisualSheet", description: "Isolated vector and layout sheet",
  props: z.object({ title, html: z.string(), css: z.string(), height: z.number().optional() }),
  component: function SheetNode({ props }) {
    if (useIsStreaming()) return loading;
    return <LazyBoundary fallback={loading}><Sheet {...props} /></LazyBoundary>;
  },
});

export const lab = defineComponent({
  name: "Lab", description: "User activated, isolated drawing function",
  props: z.object({
    title, mode: z.enum(["canvas", "three", "cinema"]), script: z.string(), inputs: z.array(z.number()).max(12),
    duration: z.number().optional(),
  }),
  component: function LabNode({ props }) {
    if (useIsStreaming()) return loading;
    const { mode, script, inputs, duration = 6000 } = props;
    if (!safeProgram(script) || !safeTick(0, inputs) || !["canvas", "three", "cinema"].includes(mode) ||
      !Number.isInteger(duration) || duration < 1000 || duration > 20000) {
      return <span className="text-meta text-muted">请检查实验参数、画布类型与时长。</span>;
    }
    return <LazyBoundary fallback={loading}><Lab key={mode + script} {...props} duration={duration} /></LazyBoundary>;
  },
});
