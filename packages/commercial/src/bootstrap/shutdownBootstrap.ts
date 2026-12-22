/**
 * Graceful shutdown ordering and dependency health probing for @openclaude/commercial.
 *
 * Extracted from packages/commercial/src/index.ts (OCV5-830).
 */
import type { Server as HttpServer } from "node:http";
import type { Server as HttpsServer } from "node:https";
import type IORedis from "ioredis";
import { shutdownDurableMetricRollups } from "../admin/durableMetricRollups.js";
import { setConfigSyncBus } from "../admin/configSyncBus.js";
import { markGatewayShutdownEvidence } from "../billing/finalizeJournalReconciler.js";
import { shutdownModelCatalogRuntime } from "../billing/modelCatalogRuntime.js";
import { getImagePromoteScheduler } from "../compute-pool/imagePromote.js";
import { closePool, getPool } from "../db/index.js";
import { closeModelCatalogAdminPool } from "../db/modelCatalogAdmin.js";

export interface CommercialShutdownHandles {
  stopLogTiming: () => void;
  closeSystemActionsAdmission?: () => void;
  sessionsGcSweeper?: { stop: () => Promise<void> } | null;
  wechatBroker?: { stop: () => Promise<void> };
  getContainerPreviewBridge: () => { shutdown: () => Promise<void> } | undefined;
  clearContainerPreviewBridge: () => void;
  getDirectContainerPreview: () => { shutdown: () => Promise<void> } | undefined;
  clearDirectContainerPreview: () => void;
  closeMusePublic?: () => Promise<void>;
  stopStudioOrchestrator?: () => Promise<void>;
  museHub?: { stop: () => Promise<void> };
  flowHub?: { stop: () => Promise<void> };
  voiceTranscribeHandler: { shutdown: () => Promise<void> };
  userChatBridge: { shutdown: () => Promise<void> };
  cursorExternalRoute?: { close: () => Promise<void> };
  drainManagedWorkers: () => Array<Promise<unknown> | undefined>;
  leaderLease?: { shutdown: () => Promise<void>; status?: () => { state: string } };
  leaderBundle: { stopAndDrain: () => Promise<unknown>; isRunning?: () => boolean };
  getTurnDispatchShutdownHandoff: () => (() => Promise<unknown>) | undefined;
  markGatewayShutdownEvidence?: (input?: { now?: Date; reason?: string }) => Promise<number>;
  controlListener?: { close: () => Promise<void> };
  deployDesiredWatch?: { stop: () => void };
  lifecycleScheduler?: { stop: () => Promise<void> };
  codexRefreshActor?: { stop: () => void };
  subscriptionRolloverSweeper?: { stop: () => void };
  accountSlotReaper?: { stop: () => void };
  configSyncBus?: { stop: () => Promise<void> };
  logLevelSync: { stop: () => void };
  codexDriftReconciler?: { stop: () => void };
  researchJobScheduler?: { stop: () => void };
  marketplaceAiReviewScheduler?: { stop: () => void };
  providerHealthScheduler?: { stop: () => void };
  baselineSrv?: { stop: () => Promise<void> };
  internalProxyServer?: HttpServer;
  externalMtlsServer?: HttpsServer;
  getDesktopTlsClose: () => (() => Promise<void>) | undefined;
  disposePendingDecisions?: () => void;
  clearGatewayProviders: () => void;
  pricing: { shutdown: () => Promise<void> };
  redis: IORedis;
}

const DEFAULT_HTTP_CLOSE_GRACE_MS = 5_000;

export async function closeNodeServer(
  server: HttpServer | HttpsServer,
  graceMs = DEFAULT_HTTP_CLOSE_GRACE_MS,
): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (forceTimer) clearTimeout(forceTimer);
      resolve();
    };
    try {
      const srv = server as unknown as {
        closeIdleConnections?: () => void;
        closeAllConnections?: () => void;
      };
      server.close(finish);
      if (typeof srv.closeIdleConnections === "function") {
        srv.closeIdleConnections();
      }
      if (typeof srv.closeAllConnections === "function") {
        // Keep the grace timer ref'd so force-close still fires even if the
        // HTTP listener itself is the only handle left during shutdown.
        forceTimer = setTimeout(() => {
          try {
            srv.closeAllConnections!();
          } catch {
            /* ignore */
          }
          finish();
        }, graceMs);
      }
    } catch {
      finish();
    }
  });
}

export function createCommercialShutdown(handles: CommercialShutdownHandles): () => Promise<void> {
  return async () => {
    handles.closeSystemActionsAdmission?.();
    handles.stopLogTiming();
    if (handles.sessionsGcSweeper) {
      try {
        await handles.sessionsGcSweeper.stop();
      } catch {
        /* ignore */
      }
    }
    if (handles.wechatBroker) {
      try {
        await handles.wechatBroker.stop();
      } catch {
        /* ignore */
      }
    }
    const previewBridge = handles.getContainerPreviewBridge();
    handles.clearContainerPreviewBridge();
    const directPreview = handles.getDirectContainerPreview();
    handles.clearDirectContainerPreview();
    try { await handles.closeMusePublic?.(); } catch { /* ignore */ }
    try { await handles.stopStudioOrchestrator?.(); } catch { /* ignore */ }
    try { await handles.museHub?.stop(); } catch { /* ignore */ }
    try { await handles.flowHub?.stop(); } catch { /* ignore */ }
    try { await directPreview?.shutdown(); } catch { /* ignore */ }
    try { await previewBridge?.shutdown(); } catch { /* ignore */ }
    try { await handles.voiceTranscribeHandler.shutdown(); } catch { /* ignore */ }
    try { await handles.userChatBridge.shutdown(); } catch { /* ignore */ }
    try { await handles.cursorExternalRoute?.close(); } catch { /* ignore */ }
    try {
      await Promise.allSettled(handles.drainManagedWorkers());
    } catch {
      /* ignore */
    }
    const wasActiveLeader = handles.leaderLease
      ? typeof handles.leaderLease.status === "function"
        ? handles.leaderLease.status().state === "leader"
        : typeof handles.leaderBundle.isRunning === "function"
          ? handles.leaderBundle.isRunning()
          : Boolean(handles.getTurnDispatchShutdownHandoff())
      : typeof handles.leaderBundle.isRunning === "function"
        ? handles.leaderBundle.isRunning()
        : true;
    const handoff = wasActiveLeader ? handles.getTurnDispatchShutdownHandoff() : undefined;
    // Run handoff BEFORE releasing leaderLease so a standby slot cannot acquire
    // leadership and accept new turns that a global shutdown update would clobber.
    if (wasActiveLeader) {
      try {
        if (handoff) {
          await handoff();
        } else {
          const markEvidence = handles.markGatewayShutdownEvidence ?? markGatewayShutdownEvidence;
          await markEvidence({ reason: "process_shutdown" });
        }
      } catch {
        /* ignore — exit takes precedence; conservative thresholds cover missing evidence */
      }
    }
    if (handles.leaderLease) {
      try { await handles.leaderLease.shutdown(); } catch { /* ignore */ }
    } else {
      try { await handles.leaderBundle.stopAndDrain(); } catch { /* ignore */ }
    }
    if (handles.controlListener) {
      try { await handles.controlListener.close(); } catch { /* ignore */ }
    }
    if (handles.deployDesiredWatch) {
      try { handles.deployDesiredWatch.stop(); } catch { /* ignore */ }
    }
    if (handles.lifecycleScheduler) {
      try { await handles.lifecycleScheduler.stop(); } catch { /* ignore */ }
    }
    try { getImagePromoteScheduler().stop(); } catch { /* ignore */ }
    if (handles.codexRefreshActor) {
      try { handles.codexRefreshActor.stop(); } catch { /* ignore */ }
    }
    if (handles.subscriptionRolloverSweeper) {
      try { handles.subscriptionRolloverSweeper.stop(); } catch { /* ignore */ }
    }
    if (handles.accountSlotReaper) {
      try { handles.accountSlotReaper.stop(); } catch { /* ignore */ }
    }
    try { handles.logLevelSync.stop(); } catch { /* ignore */ }
    if (handles.configSyncBus) {
      try { await handles.configSyncBus.stop(); } catch { /* ignore */ }
      setConfigSyncBus(null);
    }
    if (handles.codexDriftReconciler) {
      try { handles.codexDriftReconciler.stop(); } catch { /* ignore */ }
    }
    if (handles.researchJobScheduler) {
      try { handles.researchJobScheduler.stop(); } catch { /* ignore */ }
    }
    if (handles.marketplaceAiReviewScheduler) {
      try { handles.marketplaceAiReviewScheduler.stop(); } catch { /* ignore */ }
    }
    if (handles.providerHealthScheduler) {
      try { handles.providerHealthScheduler.stop(); } catch { /* ignore */ }
    }
    if (handles.baselineSrv) {
      try { await handles.baselineSrv.stop(); } catch { /* ignore */ }
    }
    if (handles.internalProxyServer) {
      await closeNodeServer(handles.internalProxyServer);
    }
    if (handles.externalMtlsServer) {
      await closeNodeServer(handles.externalMtlsServer);
    }
    const desktopTlsClose = handles.getDesktopTlsClose();
    if (desktopTlsClose) {
      await desktopTlsClose().catch(() => {});
    }
    try { handles.disposePendingDecisions?.(); } catch { /* ignore */ }
    handles.clearGatewayProviders();
    try { await handles.pricing.shutdown(); } catch { /* ignore */ }
    try { await shutdownModelCatalogRuntime(); } catch { /* ignore */ }
    try { await handles.redis.quit(); } catch { /* ignore */ }
    await closeModelCatalogAdminPool();
    try { await shutdownDurableMetricRollups(); } catch { /* best-effort */ }
    await closePool();
  };
}

export function createCommercialProbeDeps(
  redis: IORedis,
): () => Promise<Record<string, { ok: true } | { ok: false; error: string }>> {
  return async () => {
    const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`probe timeout ${ms}ms`)), ms);
        timer.unref?.();
      });
      return Promise.race([p, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
    };
    const out: Record<string, { ok: true } | { ok: false; error: string }> = {};
    try {
      await withTimeout(getPool().query("SELECT 1"), 2000);
      out.pg = { ok: true };
    } catch (err) {
      out.pg = { ok: false, error: (err as Error).message };
    }
    try {
      await withTimeout(redis.ping(), 2000);
      out.redis = { ok: true };
    } catch (err) {
      out.redis = { ok: false, error: (err as Error).message };
    }
    return out;
  };
}
