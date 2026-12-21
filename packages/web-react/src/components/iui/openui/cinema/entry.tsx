import { defineComponent, useIsStreaming } from "@openuidev/react-lang";
import { z } from "zod";
import { LazyBoundary } from "../../../ChunkErrorBoundary";
import { createRetryableLazy } from "../../../ui/retryableLazy";

const View = createRetryableLazy(() => import("./Cinema").then(m => ({ default: m.Cinema })));
const loading = <div className="text-meta text-muted" aria-busy="true">正在准备光影画布…</div>;

export function CinemaView(props: Parameters<typeof View>[0]) {
  return <LazyBoundary fallback={loading}><View {...props} /></LazyBoundary>;
}

export const cinema = defineComponent({
  name: "Cinema", description: "Host-rendered immersive light, particles and lens layers",
  props: z.object({
    title: z.string().min(1).max(180), layers: z.array(z.unknown()).min(1).max(24),
    palette: z.enum(["ember", "ice", "violet"]).optional(), note: z.string().max(240).optional(),
  }),
  component: function CinemaNode({ props }) {
    if (useIsStreaming()) return loading;
    return <CinemaView {...props} />;
  },
});
