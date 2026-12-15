// Keep the global augmentation independent of the timeline implementation.
export type ShadowEntry = "full" | "incremental" | "live-units" | "durable-frames";

export type ShadowMismatch = {
  identity: string;
  oldKeep: boolean;
  newKeep: boolean;
  oldText?: string;
  newText?: string;
};

export type ShadowObservation = {
  entry: ShadowEntry;
  sessionId?: string;
  mismatchCount: number;
  mismatches: ShadowMismatch[];
  oldMs: number;
  newMs: number;
  diffMs: number;
  totalMs: number;
  sampled: boolean;
};

export type ShadowStats = {
  samples: number;
  byEntry: Record<ShadowEntry, {
    samples: number;
    mismatches: number;
    p95TotalMs: number;
    p95OldMs: number;
    p95NewMs: number;
    p95DiffMs: number;
  }>;
  last?: ShadowObservation;
};

declare global {
  interface Window {
    __OC_TIMELINE_LIFECYCLE_V1?: string;
    __OC_TIMELINE_LIFECYCLE_SHADOW_FORCE?: boolean;
    __timelineLifecycleShadowStats?: ShadowStats;
    __timelineLifecycleLastShadow?: ShadowObservation;
  }
}
