import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  PRODUCT_CAPABILITY_LIST,
  type ProductFeatureId,
} from "../../../packages/web-react/src/lib/productCapabilities.ts";

export const ROOT = resolve(import.meta.dirname, "../../..");
export const WEB_ROOT = join(ROOT, "packages/web-react");
export const CAPTURE_DIST = join(WEB_ROOT, "dist-tutorial-capture");
export const OUTPUT = join(WEB_ROOT, "public/tutorials");
export const PROVENANCE_PATH = join(WEB_ROOT, "tutorial-capture-provenance.json");
export const WIDTH = 960;
export const PRODUCT_HEIGHT = 500;
export const HEIGHT = 540;
export const FOOTER_HEIGHT = HEIGHT - PRODUCT_HEIGHT;
export const FPS = 8;
export const VIDEO_FRAMES = 32;
export const PIPELINE_VERSION = 2;
export const FIXED_NOW = "2026-07-15T08:00:00.000Z";
export const CHROME_FLAGS = [
  "--no-sandbox",
  "--disable-gpu",
  "--hide-scrollbars",
  "--font-render-hinting=none",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
] as const;

export const FEATURE_IDS = PRODUCT_CAPABILITY_LIST.map(
  (item) => item.id as ProductFeatureId,
);

export const PREVIEW_VIEWPORT = {
  width: 1280,
  height: 800,
  deviceScaleFactor: 1,
  isMobile: false,
} as const;

export const PREVIEW_TARGET = {
  selector: "#hero-cta",
  tag: "button",
  role: "button",
  ariaLabel: "开始体验",
  text: "开始体验",
  bounds: { x: 120, y: 570, width: 230, height: 64 },
} as const;

export type CollabFixtureRow = {
  mode: "solo" | "advisor" | "team";
  advisorModel: string | null;
};

export type CollabFixtureState = {
  rev: number;
  sessions: Map<string, CollabFixtureRow>;
};

export type SentSessionRecord = {
  agentId: string;
  messages: any[];
};

export type FixtureResponse = {
  status: number;
  contentType: string;
  headers?: Record<string, string>;
  body: string | Buffer;
};

export type ActionTrace = {
  step: string;
  selector: string;
  tag: string;
  role: string | null;
  label: string;
  expectedFeatureId: ProductFeatureId;
  matchedFeatureId: string | null;
  matchedControl: boolean;
  dialogTitle: string | null;
  activeTabs: string[];
  assertions: string[];
};

export type CaptureStage = {
  label: string;
  product: Buffer;
  dHash: string;
};

export type ScenarioResult = {
  featureId: ProductFeatureId;
  caption: string;
  stages: CaptureStage[];
  actions: ActionTrace[];
  assertions: string[];
  bodyText: string;
};

export type ScenarioContext = {
  page: any;
  featureId: ProductFeatureId;
  caption: string;
  stages: CaptureStage[];
  actions: ActionTrace[];
  assertions: string[];
};

export type ScenarioDefinition = {
  featureId: ProductFeatureId;
  run: (ctx: ScenarioContext) => Promise<void>;
};

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function json(body: unknown, status = 200): FixtureResponse {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(body),
  };
}

export function errorJson(
  status: number,
  code: string,
  message: string,
): FixtureResponse {
  return json({ error: { code, message } }, status);
}

export const pause = (ms: number) =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export const xmlEscape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[char]!,
  );
