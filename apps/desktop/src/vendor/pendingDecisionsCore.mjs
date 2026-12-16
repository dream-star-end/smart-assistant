// AUTO-GENERATED from packages/client-core/src/pendingDecisions/index.ts via apps/desktop/scripts/build-client-core.mjs — do not edit by hand.

// packages/protocol/src/pendingDecisions.ts
var PENDING_DECISION_SOURCES = [
  "turn_permission",
  "connector_write",
  "taskboard",
  "browser_handoff"
];
var PENDING_DECISION_SOURCE_LABELS = {
  turn_permission: "\u5DE5\u5177\u6743\u9650\u786E\u8BA4",
  connector_write: "\u8FDE\u63A5\u5668\u5916\u90E8\u5199\u5165",
  taskboard: "\u4EFB\u52A1\u5355\u5F85\u9A8C\u6536",
  browser_handoff: "\u6D4F\u89C8\u5668\u4EBA\u5DE5\u63A5\u7BA1"
};
function isPendingDecisionSource(value) {
  return typeof value === "string" && PENDING_DECISION_SOURCES.includes(value);
}
function isPendingDecisionAction(value) {
  return value === "approve" || value === "deny";
}
function emptyPendingDecisionCounts() {
  return {
    turn_permission: 0,
    connector_write: 0,
    taskboard: 0,
    browser_handoff: 0
  };
}

// packages/client-core/src/pendingDecisions/controller.ts
var DEFAULT_PENDING_DECISIONS_POLL_MS = 15e3;
var DEFAULT_PENDING_DECISIONS_WS_POLL_MS = 6e4;
var DEFAULT_PENDING_DECISIONS_THROTTLE_MS = 2e3;
var VALID_RISK_LEVELS = /* @__PURE__ */ new Set([
  "low",
  "medium",
  "high",
  "critical"
]);
function isInteractiveOnlyPendingDecision(item) {
  if (item.source === "browser_handoff") return true;
  if (item.metadata?.requiresInteractiveAnswer === true) return true;
  if (!item.allowedActions.includes("approve")) return true;
  return false;
}
function computePendingDecisionCounts(items) {
  const bySource = emptyPendingDecisionCounts();
  for (const item of items) {
    if (isPendingDecisionSource(item.source)) {
      bySource[item.source] += 1;
    }
  }
  return { total: items.length, bySource };
}
function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function sanitizePendingDecisionItems(rawItems) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const raw of rawItems) {
    if (!isPlainRecord(raw)) continue;
    if (raw.type === "system_action" || raw.kind === "system_action" || typeof raw.previewHash === "string") {
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;
    if (!isPendingDecisionSource(raw.source)) continue;
    const status = typeof raw.status === "string" ? raw.status : "pending";
    if (status !== "pending") continue;
    const sourceId = typeof raw.sourceId === "string" ? raw.sourceId : "";
    const userId = typeof raw.userId === "string" ? raw.userId : "";
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : null;
    const title = typeof raw.title === "string" ? raw.title : "";
    const summary = typeof raw.summary === "string" ? raw.summary : "";
    const riskLevel = typeof raw.riskLevel === "string" && VALID_RISK_LEVELS.has(raw.riskLevel) ? raw.riskLevel : "medium";
    const metadata = isPlainRecord(raw.metadata) ? raw.metadata : {};
    const createdAt = typeof raw.createdAt === "string" ? raw.createdAt : "";
    const expiresAt = typeof raw.expiresAt === "string" ? raw.expiresAt : null;
    const allowedActions = Array.isArray(raw.allowedActions) ? raw.allowedActions.filter(isPendingDecisionAction) : [];
    seen.add(id);
    out.push({
      id,
      source: raw.source,
      sourceId,
      userId,
      sessionId,
      title,
      summary,
      riskLevel,
      status: "pending",
      metadata,
      createdAt,
      expiresAt,
      allowedActions
    });
  }
  return out;
}
function sanitizePendingDecisionWarnings(rawWarnings) {
  if (!Array.isArray(rawWarnings) || rawWarnings.length === 0) return [];
  const out = [];
  for (const raw of rawWarnings) {
    if (!isPlainRecord(raw)) continue;
    if (!isPendingDecisionSource(raw.source)) continue;
    if (typeof raw.code !== "string" || typeof raw.message !== "string") continue;
    out.push({ source: raw.source, code: raw.code, message: raw.message });
  }
  return out;
}
function defaultClassifyError(err) {
  if (err && typeof err === "object") {
    const rec = err;
    const name = typeof rec.name === "string" ? rec.name : "";
    const status = typeof rec.status === "number" ? rec.status : void 0;
    const code = typeof rec.code === "string" ? rec.code : void 0;
    const message = typeof rec.message === "string" ? rec.message : void 0;
    const staleAuth = rec.staleAuth === true || name === "AuthEpochStaleError";
    return { status, code, message, staleAuth };
  }
  return { message: String(err) };
}
function createEmptyPendingDecisionsSnapshot(authEpoch = 0, overrides = {}) {
  return {
    authEpoch,
    items: [],
    counts: { total: 0, bySource: emptyPendingDecisionCounts() },
    warnings: [],
    generatedAt: null,
    loading: false,
    fetching: false,
    refreshing: false,
    hasLoaded: false,
    visible: overrides.visible ?? true,
    wsConnected: overrides.wsConnected ?? false,
    pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_PENDING_DECISIONS_POLL_MS,
    resolvingById: {},
    activeResolve: null,
    lastFetchAt: null,
    lastError: null
  };
}
function createPendingDecisionsController(deps) {
  const now = deps.now ?? (() => Date.now());
  const scheduleTimer = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = deps.clearTimeout ?? ((handle) => clearTimeout(handle));
  const classifyError = deps.classifyError ?? defaultClassifyError;
  const fallbackPollMs = Math.max(0, deps.fallbackPollMs ?? DEFAULT_PENDING_DECISIONS_POLL_MS);
  const wsFallbackPollMs = Math.max(0, deps.wsFallbackPollMs ?? DEFAULT_PENDING_DECISIONS_WS_POLL_MS);
  const defaultThrottleMs = Math.max(0, deps.throttleMs ?? DEFAULT_PENDING_DECISIONS_THROTTLE_MS);
  const listeners = /* @__PURE__ */ new Set();
  let disposed = false;
  let active = deps.initialActive ?? true;
  let visible = deps.initialVisible ?? true;
  let wsConnected = deps.initialWsConnected ?? false;
  let pollIntervalOverrideMs = null;
  let authEpoch = deps.getAuthEpoch();
  let authoritativeItems = [];
  let warnings = [];
  let generatedAt = null;
  let hasLoaded = false;
  let lastFetchAt = null;
  let lastFetchStartAt = 0;
  let lastError = null;
  let inFlightFetch = null;
  let pendingAgain = false;
  let pendingAgainSilent = true;
  let pendingAgainImmediate = false;
  let mutationVersion = 0;
  let pollTimer = void 0;
  let throttleTimer = void 0;
  const resolvingMap = /* @__PURE__ */ new Map();
  const inFlightResolves = /* @__PURE__ */ new Map();
  const settledHiddenIds = /* @__PURE__ */ new Set();
  const computeEffectivePollMs = () => {
    if (pollIntervalOverrideMs !== null) return Math.max(0, pollIntervalOverrideMs);
    return wsConnected ? wsFallbackPollMs : fallbackPollMs;
  };
  const deriveVisibleItems = () => {
    if (inFlightResolves.size === 0 && settledHiddenIds.size === 0) {
      return [...authoritativeItems];
    }
    return authoritativeItems.filter(
      (item) => !inFlightResolves.has(item.id) && !settledHiddenIds.has(item.id)
    );
  };
  const buildSnapshot = () => {
    const resolvingById = {};
    let latestResolve = null;
    for (const [id, entry] of resolvingMap.entries()) {
      resolvingById[id] = entry;
      if (!latestResolve || entry.startedAt >= latestResolve.startedAt) {
        latestResolve = entry;
      }
    }
    const visibleItems = deriveVisibleItems();
    const fetching = inFlightFetch !== null;
    const refreshing = inFlightFetch !== null && !inFlightFetch.silent;
    return {
      authEpoch,
      items: visibleItems,
      counts: computePendingDecisionCounts(visibleItems),
      warnings: [...warnings],
      generatedAt,
      loading: fetching && !hasLoaded,
      fetching,
      refreshing,
      hasLoaded,
      visible,
      wsConnected,
      pollIntervalMs: computeEffectivePollMs(),
      resolvingById,
      activeResolve: latestResolve,
      lastFetchAt,
      lastError
    };
  };
  let snapshot = buildSnapshot();
  const emit = () => {
    snapshot = buildSnapshot();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
      }
    }
  };
  const isAuthenticated = () => deps.isAuthenticated ? deps.isAuthenticated() : true;
  const isCurrentEpoch = (expectedEpoch) => !disposed && expectedEpoch === authEpoch && deps.getAuthEpoch() === expectedEpoch && isAuthenticated();
  const clearPollTimer = () => {
    if (pollTimer !== void 0) {
      cancelTimer(pollTimer);
      pollTimer = void 0;
    }
  };
  const clearThrottleTimer = () => {
    if (throttleTimer !== void 0) {
      cancelTimer(throttleTimer);
      throttleTimer = void 0;
    }
  };
  const clearAllTimers = () => {
    clearPollTimer();
    clearThrottleTimer();
  };
  const scheduleNextPoll = () => {
    clearPollTimer();
    if (disposed || !active || !visible || !isAuthenticated()) return;
    if (inFlightFetch !== null || throttleTimer !== void 0) return;
    const delay = computeEffectivePollMs();
    if (delay <= 0) return;
    pollTimer = scheduleTimer(() => {
      pollTimer = void 0;
      void pull({ silent: true });
    }, delay);
  };
  const resetForEpochChange = (nextEpoch) => {
    clearAllTimers();
    authEpoch = nextEpoch;
    authoritativeItems = [];
    warnings = [];
    generatedAt = null;
    hasLoaded = false;
    lastFetchAt = null;
    lastFetchStartAt = 0;
    lastError = null;
    inFlightFetch = null;
    pendingAgain = false;
    pendingAgainSilent = true;
    pendingAgainImmediate = false;
    mutationVersion += 1;
    resolvingMap.clear();
    inFlightResolves.clear();
    settledHiddenIds.clear();
    emit();
  };
  const syncAuthEpoch = (explicitEpoch) => {
    if (disposed) return false;
    const nextEpoch = explicitEpoch ?? deps.getAuthEpoch();
    const authed = isAuthenticated();
    if (nextEpoch !== authEpoch) {
      resetForEpochChange(nextEpoch);
      return true;
    }
    if (!authed && (authoritativeItems.length > 0 || settledHiddenIds.size > 0 || hasLoaded || inFlightFetch !== null || resolvingMap.size > 0)) {
      resetForEpochChange(nextEpoch);
      return true;
    }
    return false;
  };
  const pull = (opts) => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ status: "skipped", staleAuth: !isAuthenticated() });
    }
    if (inFlightFetch && inFlightFetch.epoch === authEpoch) {
      if (!opts.silent && inFlightFetch.silent) {
        inFlightFetch.silent = false;
        emit();
      }
      return inFlightFetch.promise.then(
        (res) => res.status === "ok" ? { status: "coalesced" } : res
      );
    }
    clearAllTimers();
    const requestEpoch = authEpoch;
    const versionAtStart = mutationVersion;
    lastFetchStartAt = now();
    let settledResult = { status: "ok" };
    const flightRecord = {
      epoch: requestEpoch,
      silent: opts.silent,
      promise: Promise.resolve({ status: "ok" })
    };
    const run = (async () => {
      try {
        const rawPayload = await deps.fetchList();
        if (!isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          settledResult = { status: "skipped", staleAuth: true };
          return settledResult;
        }
        if (mutationVersion !== versionAtStart) {
          pendingAgain = true;
          pendingAgainImmediate = true;
          settledResult = { status: "ok" };
          return settledResult;
        }
        const sanitized = sanitizePendingDecisionItems(
          Array.isArray(rawPayload?.items) ? rawPayload.items : []
        );
        authoritativeItems = sanitized;
        settledHiddenIds.clear();
        warnings = sanitizePendingDecisionWarnings(rawPayload?.warnings);
        generatedAt = typeof rawPayload?.generatedAt === "string" ? rawPayload.generatedAt : null;
        hasLoaded = true;
        lastFetchAt = now();
        lastError = null;
        settledResult = { status: "ok" };
        return settledResult;
      } catch (err) {
        const classified = classifyError(err);
        if (classified.staleAuth || !isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          settledResult = { status: "skipped", staleAuth: true };
          return settledResult;
        }
        if (classified.status === 404 || classified.status === 503) {
          authoritativeItems = [];
          settledHiddenIds.clear();
          warnings = [];
          generatedAt = null;
          hasLoaded = true;
          lastFetchAt = now();
          lastError = null;
          settledResult = { status: "ok" };
          return settledResult;
        }
        lastError = {
          message: classified.message ?? "Failed to fetch pending decisions",
          status: classified.status,
          code: classified.code
        };
        settledResult = { status: "error" };
        return settledResult;
      } finally {
        if (inFlightFetch === flightRecord) {
          inFlightFetch = null;
          if (isCurrentEpoch(requestEpoch)) {
            emit();
            if (pendingAgain) {
              const followUpSilent = pendingAgainSilent;
              const followUpImmediate = pendingAgainImmediate;
              pendingAgain = false;
              pendingAgainSilent = true;
              pendingAgainImmediate = false;
              void refresh({ silent: followUpSilent, throttle: !followUpImmediate });
            } else {
              scheduleNextPoll();
            }
          }
        }
      }
    })();
    flightRecord.promise = run;
    inFlightFetch = flightRecord;
    emit();
    return run;
  };
  const refresh = (opts = {}) => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ status: "skipped", staleAuth: !isAuthenticated() });
    }
    const silent = opts.silent ?? true;
    if (inFlightFetch && inFlightFetch.epoch === authEpoch) {
      if (opts.force) {
        pendingAgain = true;
        pendingAgainSilent = pendingAgainSilent && silent;
        pendingAgainImmediate = pendingAgainImmediate || !opts.throttle;
      }
      if (!silent && inFlightFetch.silent) {
        inFlightFetch.silent = false;
        emit();
      }
      return inFlightFetch.promise.then(
        (res) => res.status === "ok" ? { status: "coalesced" } : res
      );
    }
    if (opts.throttle) {
      const windowMs = Math.max(0, opts.throttleMs ?? defaultThrottleMs);
      const wait = lastFetchStartAt > 0 ? lastFetchStartAt + windowMs - now() : 0;
      if (wait > 0) {
        const trailing = opts.trailing ?? true;
        if (!trailing) {
          return Promise.resolve({ status: "throttled" });
        }
        clearAllTimers();
        throttleTimer = scheduleTimer(() => {
          throttleTimer = void 0;
          void pull({ silent });
        }, wait);
        return Promise.resolve({ status: "throttled" });
      }
    }
    return pull({ silent });
  };
  const resolve = (id, decision, opts = {}) => {
    syncAuthEpoch();
    if (disposed || !isAuthenticated()) {
      return Promise.resolve({ ok: false, staleAuth: true });
    }
    const trimmedId = id.trim();
    if (!trimmedId || !isPendingDecisionAction(decision)) {
      return Promise.resolve({ ok: false });
    }
    const existing = inFlightResolves.get(trimmedId);
    if (existing && existing.epoch === authEpoch) {
      if (existing.decision === decision) {
        return existing.promise.then((res) => ({ ...res, deduplicated: true }));
      }
      return Promise.resolve({ ok: false, inFlight: true });
    }
    const requestEpoch = authEpoch;
    mutationVersion += 1;
    resolvingMap.set(trimmedId, { id: trimmedId, action: decision, startedAt: now() });
    const payload = {
      decision,
      ...opts.reason ? { reason: opts.reason } : {},
      idempotencyKey: opts.idempotencyKey ?? `web-${trimmedId}-${decision}`,
      originChannel: opts.originChannel ?? "web"
    };
    const resolveRecord = {
      epoch: requestEpoch,
      decision,
      promise: Promise.resolve({ ok: false })
    };
    const run = (async () => {
      try {
        const response = await deps.resolveItem(trimmedId, payload);
        const isOwner = inFlightResolves.get(trimmedId) === resolveRecord;
        if (isOwner) {
          inFlightResolves.delete(trimmedId);
          resolvingMap.delete(trimmedId);
        }
        if (!isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          return { ok: false, staleAuth: true };
        }
        mutationVersion += 1;
        settledHiddenIds.add(trimmedId);
        emit();
        deps.onResolved?.({ id: trimmedId, decision, conflict: false, response });
        return { ok: true, response };
      } catch (err) {
        const isOwner = inFlightResolves.get(trimmedId) === resolveRecord;
        if (isOwner) {
          inFlightResolves.delete(trimmedId);
          resolvingMap.delete(trimmedId);
        }
        const classified = classifyError(err);
        if (classified.staleAuth || !isCurrentEpoch(requestEpoch)) {
          syncAuthEpoch();
          return { ok: false, staleAuth: true };
        }
        mutationVersion += 1;
        if (classified.status === 409) {
          settledHiddenIds.add(trimmedId);
          emit();
          void refresh({ silent: true, force: true });
          deps.onResolved?.({ id: trimmedId, decision, conflict: true });
          return { ok: false, conflict: true, error: err };
        }
        emit();
        if (opts.refreshOnError !== false) {
          void refresh({ silent: true, force: true });
        }
        return { ok: false, error: err };
      }
    })();
    resolveRecord.promise = run;
    inFlightResolves.set(trimmedId, resolveRecord);
    emit();
    return run;
  };
  const setVisible = (nextVisible) => {
    if (disposed || visible === nextVisible) return;
    visible = nextVisible;
    if (!visible) {
      clearPollTimer();
      emit();
      return;
    }
    emit();
    if (active && isAuthenticated()) {
      void refresh({ silent: true });
    }
  };
  const setWsConnected = (nextConnected) => {
    if (disposed || wsConnected === nextConnected) return;
    wsConnected = nextConnected;
    emit();
    scheduleNextPoll();
  };
  const setPollIntervalMs = (ms) => {
    if (disposed) return;
    const normalized = ms === null ? null : Math.max(0, ms);
    if (pollIntervalOverrideMs === normalized) return;
    pollIntervalOverrideMs = normalized;
    emit();
    if (computeEffectivePollMs() <= 0) {
      clearPollTimer();
    } else {
      scheduleNextPoll();
    }
  };
  const setActive = (nextActive) => {
    if (disposed || active === nextActive) return;
    active = nextActive;
    if (!active) {
      clearAllTimers();
      return;
    }
    scheduleNextPoll();
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    active = false;
    clearAllTimers();
    listeners.clear();
    resolvingMap.clear();
    inFlightResolves.clear();
    settledHiddenIds.clear();
    inFlightFetch = null;
  };
  return {
    subscribe: (listener) => {
      if (disposed) return () => {
      };
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    refresh,
    resolve,
    setVisible,
    setWsConnected,
    setPollIntervalMs,
    setActive,
    syncAuthEpoch,
    dispose
  };
}
export {
  DEFAULT_PENDING_DECISIONS_POLL_MS,
  DEFAULT_PENDING_DECISIONS_THROTTLE_MS,
  DEFAULT_PENDING_DECISIONS_WS_POLL_MS,
  PENDING_DECISION_SOURCES,
  PENDING_DECISION_SOURCE_LABELS,
  computePendingDecisionCounts,
  createEmptyPendingDecisionsSnapshot,
  createPendingDecisionsController,
  isInteractiveOnlyPendingDecision,
  sanitizePendingDecisionItems
};
