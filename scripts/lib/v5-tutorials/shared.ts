/**
 * Shared constants, types, hashing, serialization, and atomic file helpers
 * for `scripts/check-v5-tutorials.ts`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import {
  PRODUCT_CAPABILITIES,
  PRODUCT_CAPABILITY_LIST,
  type ProductFeatureId,
} from "../../../packages/web-react/src/lib/productCapabilities.ts";
import type { TutorialMediaKey } from "../../../packages/web-react/src/lib/tutorialCatalog.ts";

export const ROOT = resolve(import.meta.dirname, "../../..");
export const WEB_ROOT = join(ROOT, "packages/web-react");
export const SRC_ROOT = join(WEB_ROOT, "src");
export const MANIFEST_PATH = join(WEB_ROOT, "tutorial-sync.json");
export const HISTORY_PATH = join(WEB_ROOT, "tutorial-sync-history.jsonl");
export const HISTORY_ANCHOR_PATH = join(
  WEB_ROOT,
  "tutorial-sync-history-head.json",
);
export const CAPTURE_PROVENANCE_PATH = join(
  WEB_ROOT,
  "tutorial-capture-provenance.json",
);
export const HISTORY_REPO_PATH = relative(ROOT, HISTORY_PATH).replaceAll(
  "\\",
  "/",
);
export const MAX_TOTAL_MEDIA_BYTES = 6 * 1024 * 1024;
export const MAX_MEDIA_PAIR_BYTES = 768 * 1024;
export const REQUIRED_WIDTH = 960;
export const REQUIRED_HEIGHT = 540;
export const MIN_DURATION_SECONDS = 2;
export const MAX_DURATION_SECONDS = 12;

export type MediaSnapshot = {
  version: number;
  poster: string;
  video: string;
  caption: string;
  posterSha256: string;
  videoSha256: string;
  posterBytes: number;
  videoBytes: number;
  width: number;
  height: number;
  durationSeconds: number;
  codec: "VP8";
};

export type CapabilitySnapshot = {
  contentVersion: number;
  contentHash: string;
  registryHash: string;
  sourceHash: string;
  /** 入口身份：文件 + JSX 组件 + asChild + 是否条件包裹。与 sourceHash 分离，避免 --source-only 吞新增/挪走入口。 */
  entryIdentityHash: string;
  mediaKey: TutorialMediaKey;
  mediaVersion: number;
  mediaHash: string;
};

export type CaseSnapshot = {
  contentVersion: number;
  contentHash: string;
};

export type TutorialSnapshot = {
  schema: 1;
  catalogSchema: number;
  capabilities: Record<string, CapabilitySnapshot>;
  cases: Record<string, CaseSnapshot>;
  media: Record<TutorialMediaKey, MediaSnapshot>;
};

export type TutorialAudit = {
  schema: 1;
  sequence: number;
  previousAuditSha256: string | null;
  at: string;
  actor: string;
  mode: "bootstrap" | "source-only" | "tutorial-sync";
  note: string;
  sourceChanged: string[];
  registryChanged: string[];
  contentChanged: string[];
  mediaChanged: string[];
  /** Added after the case-first tutorial catalog; absent on historical rows. */
  caseChanged?: string[];
  /** Added in OCV5-16 stage C; absent on historical rows. */
  identityChanged?: string[];
  added: string[];
  retired: string[];
  snapshotSha256: string;
};

export type TutorialHistoryAnchor = {
  schema: 1;
  entries: number;
  historySha256: string;
  headAuditSha256: string;
};

export type Marker = {
  id: ProductFeatureId;
  file: string;
  line: number;
  semantic: string;
  identity: string;
};

export type CaptureActionTrace = {
  step: string;
  selector: string;
  tag: string;
  label: string;
  expectedFeatureId: ProductFeatureId;
  matchedFeatureId: string | null;
  matchedControl: boolean;
  dialogTitle: string | null;
  activeTabs: string[];
  assertions: string[];
};

export type CaptureScenario = {
  mediaVersion: number;
  caption: string;
  stages: Array<{ label: string; dHash: string }>;
  actions: CaptureActionTrace[];
  assertions: string[];
  poster: { sha256: string; bytes: number };
  video: { sha256: string; bytes: number };
};

export type CaptureProvenance = {
  schema: number;
  pipelineVersion: number;
  generatedAt: string;
  sourceCommit: string;
  sourceTreeHash: string;
  productionEntry: string;
  fixtureBoundary: string;
  networkPolicy: string;
  toolchain: Record<string, unknown>;
  scenarios: Record<string, CaptureScenario>;
};

export type TutorialCliArgs = {
  command: "check" | "accept";
  sourceOnly: boolean;
  bootstrap: boolean;
  note: string;
  retire: string[];
  ids: string[];
};

export const FEATURE_IDS = new Set(
  PRODUCT_CAPABILITY_LIST.map((feature) => feature.id),
);
export const FEATURE_BY_KEY = new Map(
  Object.entries(PRODUCT_CAPABILITIES).map(([key, value]) => [
    key,
    value.id as ProductFeatureId,
  ]),
);

export function fail(message: string): never {
  throw new Error(message);
}

export function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(rec[key])}`)
    .join(",")}}`;
}

export function writeAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(temp, content, { encoding: "utf8", mode: 0o644 });
  renameSync(temp, path);
}
