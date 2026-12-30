import type { ClusterEdge, ClusterNode } from "@openclaude/protocol/browser";
import { forwardRef, memo, useEffect, useImperativeHandle, useRef, type RefObject } from "react";
import {
  DEFAULT_PALETTE,
  buildEdgeCurves,
  buildObstacleRects,
  getNodeRect,
  readCachedPalette,
  renderClusterCanvasFrame,
  truncateLabel,
  type ActiveParticle,
  type ActiveRipple,
  type CachedPalette,
  type ClusterEdgeParticleInput,
  type ClusterParticleTone,
  type DraftLinkPreview,
} from "./clusterCanvasDraw";
import type { Point, ViewportTransform } from "./clusterGeometry";

export { buildEdgeCurves, buildObstacleRects, getNodeRect };
export type { ClusterEdgeParticleInput, ClusterParticleTone, DraftLinkPreview };

export interface ClusterEdgeCanvasHandle {
  spawnParticle: (input: ClusterEdgeParticleInput) => void;
}

export interface ClusterEdgeCanvasProps {
  readonly nodes: readonly ClusterNode[];
  readonly edges: readonly ClusterEdge[];
  readonly nodePositions: Readonly<Record<string, Point>>;
  readonly transform: ViewportTransform;
  readonly width: number;
  readonly height: number;
  readonly selectedEdgeId: string | null;
  readonly selectedNodeId: string | null;
  readonly hoveredEdgeId: string | null;
  readonly draftLink: DraftLinkPreview | null;
  readonly hubReplyBubble?: string | null;
}

function observeThemeClassReadOnly(onThemeChange: () => void): (() => void) | null {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return null;
  const observer = new MutationObserver(onThemeChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

function useCanvasRenderLoop(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  propsRef: RefObject<ClusterEdgeCanvasProps>,
  particlesRef: RefObject<ActiveParticle[]>,
  ripplesRef: RefObject<ActiveRipple[]>,
  nextIdRef: RefObject<number>,
) {
  const paletteRef = useRef<CachedPalette>(DEFAULT_PALETTE);
  const rafIdRef = useRef<number | null>(null);
  const scheduleDrawRef = useRef<() => void>(() => {});

  useEffect(() => {
    paletteRef.current = readCachedPalette();

    const drawFrame = (now: number) => {
      rafIdRef.current = null;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const res = renderClusterCanvasFrame(
        canvas,
        propsRef.current,
        paletteRef.current,
        particlesRef.current,
        ripplesRef.current,
        now,
        () => nextIdRef.current++,
      );
      particlesRef.current = res.particles;
      ripplesRef.current = res.ripples;

      const active = particlesRef.current.length > 0 || ripplesRef.current.length > 0;
      if (active) rafIdRef.current = window.requestAnimationFrame(drawFrame);
    };

    const scheduleDraw = () => {
      if (rafIdRef.current === null) rafIdRef.current = window.requestAnimationFrame(drawFrame);
    };
    scheduleDrawRef.current = scheduleDraw;

    const disconnectTheme = observeThemeClassReadOnly(() => {
      paletteRef.current = readCachedPalette();
      scheduleDraw();
    });
    scheduleDraw();

    return () => {
      disconnectTheme?.();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [canvasRef, nextIdRef, particlesRef, propsRef, ripplesRef]);

  return scheduleDrawRef;
}

/**
 * On-demand high-DPI canvas for cluster edges, animated message packets, and arrival ripples.
 * Stops requesting animation frames automatically when idle (0% idle CPU).
 */
export const ClusterEdgeCanvas = memo(
  forwardRef<ClusterEdgeCanvasHandle, ClusterEdgeCanvasProps>(function ClusterEdgeCanvas(props, ref) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const propsRef = useRef<ClusterEdgeCanvasProps>(props);
    propsRef.current = props;
    const particlesRef = useRef<ActiveParticle[]>([]);
    const ripplesRef = useRef<ActiveRipple[]>([]);
    const nextIdRef = useRef(1);
    const scheduleDrawRef = useCanvasRenderLoop(
      canvasRef,
      propsRef,
      particlesRef,
      ripplesRef,
      nextIdRef,
    );

    useImperativeHandle(
      ref,
      () => ({
        spawnParticle(input: ClusterEdgeParticleInput) {
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          particlesRef.current.push({
            id: nextIdRef.current++,
            fromNodeId: input.fromNodeId,
            toNodeId: input.toNodeId,
            edgeId: input.edgeId,
            label: input.label ? truncateLabel(input.label, 12) : "",
            tone: input.tone ?? "accent",
            startTime: now,
            durationMs: input.durationMs ?? 1150,
          });
          if (particlesRef.current.length > 32) {
            particlesRef.current.splice(0, particlesRef.current.length - 32);
          }
          scheduleDrawRef.current();
        },
      }),
      [scheduleDrawRef],
    );

    const {
      nodes,
      edges,
      nodePositions,
      transform,
      width,
      height,
      selectedEdgeId,
      selectedNodeId,
      hoveredEdgeId,
      draftLink,
      hubReplyBubble,
    } = props;

    useEffect(() => {
      void nodes;
      void edges;
      void nodePositions;
      void transform;
      void width;
      void height;
      void selectedEdgeId;
      void selectedNodeId;
      void hoveredEdgeId;
      void draftLink;
      void hubReplyBubble;
      scheduleDrawRef.current();
    }, [
      nodes,
      edges,
      nodePositions,
      transform,
      width,
      height,
      selectedEdgeId,
      selectedNodeId,
      hoveredEdgeId,
      draftLink,
      hubReplyBubble,
      scheduleDrawRef,
    ]);

    return (
      <canvas
        ref={canvasRef}
        data-testid="cluster-edge-canvas"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
    );
  }),
);
