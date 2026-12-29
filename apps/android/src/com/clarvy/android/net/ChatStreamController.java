package com.clarvy.android.net;

import android.os.Handler;
import android.os.Looper;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.model.TurnPresentation;

import org.json.JSONArray;
import org.json.JSONObject;

import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

public final class ChatStreamController {

    public enum ConnectionState {
        DISCONNECTED,
        CONNECTING,
        COLD_START,
        READY,
        RECONNECTING
    }

    public interface Listener {
        void onConnectionStateChanged(ConnectionState state, String detail);
        void onTurnStatusChanged(String sessionId, String status, String detail);
        void onMessagesUpdated(String sessionId, List<Models.ChatMessage> messages, boolean streaming, String completedPreview);
        void onPermissionRequest(String sessionId, Models.PermissionRequestItem request);
        void onPermissionSettled(String sessionId, String requestId, String behavior);
        void onErrorNotice(String sessionId, String title, String message);
        void onCostCharged(String balanceAfter);
        void onNeedFullHistoryReload(String sessionId);
        default void onStreamingTextDelta(String sessionId, String msgId, String thinkingText, String rawText) {
        }
    }

    private static final long PING_INTERVAL_MS = 30000L;
    private static final long SILENCE_TIMEOUT_MS = 60000L;
    private static final long WATCHDOG_INTERVAL_MS = 10000L;
    private static final long FOREGROUND_PROBE_TIMEOUT_MS = 5000L;
    private static final long ACK_TIMEOUT_MS = 15000L;
    private static final long STREAM_THROTTLE_MS = 50L;
    private static final String ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

    private final ClarvyApiClient apiClient;
    private final Handler mainHandler;
    private final ScheduledExecutorService executor;
    private final SecureRandom random = new SecureRandom();

    private final Map<String, SessionStreamState> sessions = new HashMap<String, SessionStreamState>();
    private final Map<String, ScheduledFuture<?>> pendingAckTimers = new HashMap<String, ScheduledFuture<?>>();
    private final Deque<PendingFrame> pendingFrames = new ArrayDeque<PendingFrame>();

    private volatile Listener listener;
    private volatile ConnectionState state = ConnectionState.DISCONNECTED;
    private volatile String statusDetail = "未连接";
    private volatile long lastPingRttMs = 0L;

    private String activeSessionId = "";
    private ClarvyWebSocket activeSocket = null;
    private String wsAttemptToken = "";
    private boolean userDisconnected = true;
    private int reconnectAttempt = 0;
    private int pingCounter = 0;
    private long pingSentAtMs = 0L;
    private long lastPongAtMs = 0L;
    private int lastPingId = 0;
    private long lastInboundAtMs = 0L;

    private ScheduledFuture<?> pingTask;
    private ScheduledFuture<?> watchdogTask;
    private ScheduledFuture<?> probeTimeoutTask;
    private ScheduledFuture<?> reconnectTask;
    private ScheduledFuture<?> pendingDeltaTask;
    private String dirtyDeltaSessionId = "";
    private boolean dirtyDeltaNeedsFullUpdate = false;
    private long lastPeriodicSaveAtMs = 0L;
    private volatile boolean shutdownCalled = false;

    public ChatStreamController(ClarvyApiClient apiClient) {
        this.apiClient = apiClient;
        this.mainHandler = new Handler(Looper.getMainLooper());
        this.executor = Executors.newSingleThreadScheduledExecutor(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "clarvy-ws-ctrl");
                t.setDaemon(true);
                return t;
            }
        });
    }

    public void setListener(Listener listener) {
        this.listener = listener;
    }

    public ConnectionState getState() {
        return state;
    }

    public String getStatusDetail() {
        return statusDetail;
    }

    public long getLastPingRttMs() {
        return lastPingRttMs;
    }

    public void setSessionAgentId(final String sessionId, final String agentId) {
        if (sessionId == null || sessionId.trim().isEmpty()) {
            return;
        }
        final String safeSid = sessionId.trim();
        final String safeAgent = (agentId != null && !agentId.trim().isEmpty()) ? agentId.trim() : "main";
        SessionStreamState st = getOrCreateSessionState(safeSid);
        synchronized (st) {
            st.agentId = safeAgent;
        }
    }

    private static String resolveAgentId(SessionStreamState st) {
        if (st != null && st.agentId != null && st.agentId.trim().length() > 0) {
            return st.agentId.trim();
        }
        return "main";
    }

    public static boolean isServiceRestartCode(String code) {
        if (code == null || code.trim().isEmpty()) {
            return false;
        }
        String upper = code.trim().toUpperCase(Locale.US);
        return "SERVICE_RESTART".equals(upper) || "ENGINE_RESTART".equals(upper);
    }

    public static boolean isCompactInProgressCode(String code) {
        if (code == null || code.trim().isEmpty()) {
            return false;
        }
        return TurnPresentation.waiting(code);
    }

    public void connect() {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                userDisconnected = false;
                if (state == ConnectionState.CONNECTING || state == ConnectionState.COLD_START || state == ConnectionState.READY) {
                    return;
                }
                cancelReconnectTask();
                openSocketInternal(false);
            }
        });
    }

    public void disconnect() {
        if (shutdownCalled) {
            return;
        }
        executor.execute(new Runnable() {
            @Override
            public void run() {
                userDisconnected = true;
                cancelTimers();
                cancelAllAckTimers();
                cancelReconnectTask();
                cancelPendingDeltaFlush();
                ClarvyWebSocket ws = activeSocket;
                activeSocket = null;
                if (ws != null) {
                    ws.close(1000, "client_disconnect");
                }
                updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            }
        });
    }

    public void resetAll() {
        if (shutdownCalled) {
            return;
        }
        executor.execute(new Runnable() {
            @Override
            public void run() {
                userDisconnected = true;
                cancelTimers();
                cancelAllAckTimers();
                cancelReconnectTask();
                cancelPendingDeltaFlush();
                pendingFrames.clear();
                synchronized (sessions) {
                    sessions.clear();
                }
                activeSessionId = "";
                wsAttemptToken = "";
                ClarvyWebSocket ws = activeSocket;
                activeSocket = null;
                if (ws != null) {
                    ws.close(1000, "client_reset");
                }
                updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            }
        });
    }

    public void shutdown() {
        shutdownCalled = true;
        userDisconnected = true;
        listener = null;
        mainHandler.removeCallbacksAndMessages(null);
        ClarvyWebSocket ws = activeSocket;
        activeSocket = null;
        if (ws != null) {
            ws.cancel();
        }
        executor.shutdownNow();
    }

    public void onAppForeground() {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (userDisconnected) {
                    return;
                }
                ClarvyWebSocket ws = activeSocket;
                if (state != ConnectionState.READY || ws == null || !ws.isOpen()) {
                    reconnectAttempt = 0;
                    cancelReconnectTask();
                    openSocketInternal(true);
                    return;
                }
                probeConnectionAlive("foreground_probe");
            }
        });
    }

    public void onNetworkAvailable() {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (userDisconnected) {
                    return;
                }
                ClarvyWebSocket ws = activeSocket;
                if (state != ConnectionState.READY || ws == null || !ws.isOpen()) {
                    reconnectAttempt = 0;
                    cancelReconnectTask();
                    openSocketInternal(true);
                    return;
                }
                probeConnectionAlive("network_probe");
            }
        });
    }

    public List<Models.ChatMessage> getSessionMessagesSnapshot(String sessionId) {
        if (sessionId == null || sessionId.length() == 0) {
            return new ArrayList<Models.ChatMessage>();
        }
        SessionStreamState st;
        synchronized (sessions) {
            st = sessions.get(sessionId);
        }
        if (st == null) {
            return new ArrayList<Models.ChatMessage>();
        }
        synchronized (st) {
            List<Models.ChatMessage> snapshot = copyMessages(st.messages);
            if (st.currentAssistant != null) {
                String liveThinking = st.rawThinkingText.length() > 0 ? st.rawThinkingText.toString() : st.currentAssistant.thinkingText;
                String liveText = st.rawAssistantText.length() > 0 ? st.rawAssistantText.toString() : st.currentAssistant.text;
                String targetId = st.currentAssistant.id;
                String targetLocalKey = st.currentAssistant.localKey;
                for (int i = snapshot.size() - 1; i >= 0; i--) {
                    Models.ChatMessage m = snapshot.get(i);
                    if ((targetLocalKey.length() > 0 && targetLocalKey.equals(m.localKey))
                            || (targetId.length() > 0 && targetId.equals(m.id))) {
                        m.thinkingText = liveThinking;
                        m.text = liveText;
                        m.streaming = st.streaming;
                        break;
                    }
                }
            }
            return snapshot;
        }
    }

    public void hydrateLiveUnits(final String sessionId, final Models.LiveUnitsResult live) {
        if (sessionId == null || sessionId.length() == 0 || live == null) {
            return;
        }
        final List<Models.ChatMessage> liveMessagesCopy = copyMessages(live.messages);
        final List<Models.PermissionRequestItem> livePermsCopy = new ArrayList<Models.PermissionRequestItem>();
        if (live.permissionPrompts != null) {
            for (int i = 0; i < live.permissionPrompts.size(); i++) {
                Models.PermissionRequestItem cp = copyPermission(live.permissionPrompts.get(i));
                if (cp != null && cp.requestId.length() > 0) {
                    livePermsCopy.add(cp);
                }
            }
        }
        final boolean openDispatch = live.openDispatch;
        final long resumeFrameSeq = live.resumeFrameSeq;
        executor.execute(new Runnable() {
            @Override
            public void run() {
                SessionStreamState st = getOrCreateSessionState(sessionId);
                synchronized (st) {
                    if (resumeFrameSeq > 0L) {
                        st.lastFrameSeq = resumeFrameSeq;
                    }
                    Models.ChatMessage hydratedAssistant = null;
                    for (int i = 0; i < liveMessagesCopy.size(); i++) {
                        Models.ChatMessage lm = liveMessagesCopy.get(i);
                        if (lm == null) {
                            continue;
                        }
                        if (lm.localKey.length() == 0) {
                            lm.localKey = lm.id.length() > 0 ? lm.id : ("live_" + System.currentTimeMillis() + "_" + i);
                        }
                        Models.ChatMessage existing = null;
                        if ("assistant".equals(lm.role) && st.currentAssistant != null) {
                            existing = st.currentAssistant;
                        } else if (lm.id.length() > 0) {
                            for (int j = st.messages.size() - 1; j >= 0; j--) {
                                Models.ChatMessage candidate = st.messages.get(j);
                                if (lm.id.equals(candidate.id)
                                        || (lm.localKey.length() > 0 && lm.localKey.equals(candidate.localKey))) {
                                    existing = candidate;
                                    break;
                                }
                            }
                        }
                        if (existing == null && "assistant".equals(lm.role) && !st.messages.isEmpty()) {
                            Models.ChatMessage tail = st.messages.get(st.messages.size() - 1);
                            if ("assistant".equals(tail.role)
                                    && (tail.streaming || tail.id.startsWith("live_") || tail.id.startsWith("asst_"))) {
                                existing = tail;
                            }
                        }

                        if (existing != null) {
                            if (lm.text.length() >= existing.text.length()) {
                                existing.text = lm.text;
                            }
                            if (lm.rawText != null && lm.rawText.length() >= (existing.rawText != null ? existing.rawText.length() : 0)) {
                                existing.rawText = lm.rawText;
                            }
                            if (lm.thinkingText.length() >= existing.thinkingText.length()) {
                                existing.thinkingText = lm.thinkingText;
                            }
                            if (!lm.tools.isEmpty()) {
                                for (int t = 0; t < lm.tools.size(); t++) {
                                    mergeToolItemInto(existing.tools, lm.tools.get(t));
                                }
                            }
                            if (!lm.media.isEmpty()) {
                                for (int m = 0; m < lm.media.size(); m++) {
                                    appendMediaDedup(existing.media, lm.media.get(m));
                                }
                            }
                            if (!lm.optionGroups.isEmpty()) {
                                existing.optionGroups = copyOptionGroups(lm.optionGroups);
                            }
                            if (lm.nextSuggestion.length() > 0) {
                                existing.nextSuggestion = lm.nextSuggestion;
                            }
                            existing.streaming = openDispatch;
                            if ("assistant".equals(existing.role)) {
                                hydratedAssistant = existing;
                            }
                        } else {
                            lm.streaming = openDispatch && "assistant".equals(lm.role);
                            st.messages.add(lm);
                            if ("assistant".equals(lm.role)) {
                                hydratedAssistant = lm;
                            }
                        }
                    }

                    if (openDispatch) {
                        st.streaming = true;
                        if (hydratedAssistant != null) {
                            st.currentAssistant = hydratedAssistant;
                            st.currentAssistant.streaming = true;
                            st.rawAssistantText.setLength(0);
                            String seedRaw = (hydratedAssistant.rawText != null && hydratedAssistant.rawText.length() > 0)
                                    ? hydratedAssistant.rawText
                                    : (hydratedAssistant.text != null ? hydratedAssistant.text : "");
                            st.rawAssistantText.append(seedRaw);
                            st.rawThinkingText.setLength(0);
                            st.rawThinkingText.append(hydratedAssistant.thinkingText != null ? hydratedAssistant.thinkingText : "");
                        }
                    }

                    for (int pi = 0; pi < livePermsCopy.size(); pi++) {
                        Models.PermissionRequestItem req = livePermsCopy.get(pi);
                        boolean exists = false;
                        for (int j = st.messages.size() - 1; j >= 0; j--) {
                            Models.ChatMessage m = st.messages.get(j);
                            if (m.permission != null && req.requestId.equals(m.permission.requestId)) {
                                if (m.permission.settled && !m.permission.serverSettled && !req.settled) {
                                    if (!m.permission.selectedAnswers.isEmpty() && req.selectedAnswers.isEmpty()) {
                                        req.selectedAnswers.putAll(m.permission.selectedAnswers);
                                    }
                                    m.permission = req;
                                }
                                exists = true;
                                break;
                            }
                        }
                        if (!exists) {
                            Models.ChatMessage permMsg = new Models.ChatMessage();
                            permMsg.id = "perm_" + req.requestId;
                            permMsg.localKey = permMsg.id;
                            permMsg.role = "permission";
                            permMsg.ts = System.currentTimeMillis();
                            permMsg.permission = req;
                            st.messages.add(permMsg);
                        }
                    }
                }

                if (openDispatch || !liveMessagesCopy.isEmpty() || !livePermsCopy.isEmpty()) {
                    cancelPendingDeltaFlush();
                    notifyMessagesUpdated(sessionId, st);
                }
                if (openDispatch) {
                    if (state == ConnectionState.READY && activeSocket != null && activeSocket.isOpen()) {
                        sendHelloFrame();
                    } else if (!userDisconnected && state == ConnectionState.DISCONNECTED) {
                        openSocketInternal(false);
                    }
                }
            }
        });
    }

    public void setActiveSession(final String sessionId, final List<Models.ChatMessage> initialMessages) {
        final List<Models.ChatMessage> copiedInitial = copyMessages(initialMessages);
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String sid = sessionId != null ? sessionId : "";
                activeSessionId = sid;
                if (sid.length() == 0) {
                    return;
                }
                SessionStreamState st = getOrCreateSessionState(sid);
                boolean shouldPushLiveSnapshot = false;
                synchronized (st) {
                    if (st.streaming) {
                        // P0-2: Preserve live in-memory streaming state and push immediately to UI
                        syncAssistantRawBuffers(st);
                        shouldPushLiveSnapshot = true;
                    } else if (copiedInitial != null) {
                        st.messages.clear();
                        st.messages.addAll(copiedInitial);
                    }
                }
                if (shouldPushLiveSnapshot) {
                    notifyMessagesUpdated(sid, st);
                }
                if (state == ConnectionState.READY && activeSocket != null && activeSocket.isOpen()) {
                    sendHelloFrame();
                }
            }
        });
    }

    public boolean isStreaming(String sessionId) {
        if (sessionId == null || sessionId.length() == 0) {
            return false;
        }
        synchronized (sessions) {
            SessionStreamState st = sessions.get(sessionId);
            return st != null && st.streaming;
        }
    }

    public String sendMessage(final String sessionId, final String text, final String modelId, final String effortLevel, final List<Models.MediaAttachment> media) {
        final String clientMessageId = generateClientMessageId();
        final String safeSessionId = sessionId != null ? sessionId : "";
        final String safeText = text != null ? text : "";
        final List<Models.MediaAttachment> mediaCopy = copyMediaList(media);

        executor.execute(new Runnable() {
            @Override
            public void run() {
                sendMessageOnExecutor(safeSessionId, clientMessageId, safeText, modelId, effortLevel, mediaCopy);
            }
        });

        return clientMessageId;
    }

    public void retryUserMessage(final String sessionId, final Models.ChatMessage failedMsg, final String modelId, final String effortLevel) {
        if (sessionId == null || sessionId.length() == 0 || failedMsg == null) {
            return;
        }
        final String safeSessionId = sessionId;
        final String text = failedMsg.text != null ? failedMsg.text : "";
        final List<Models.MediaAttachment> mediaCopy = copyMediaList(failedMsg.media);
        final String oldId = failedMsg.id != null ? failedMsg.id : "";
        final String oldClientId = failedMsg.clientMessageId != null ? failedMsg.clientMessageId : "";
        final String oldLocalKey = failedMsg.localKey != null ? failedMsg.localKey : "";
        final String newClientMessageId = generateClientMessageId();

        executor.execute(new Runnable() {
            @Override
            public void run() {
                SessionStreamState st = getOrCreateSessionState(safeSessionId);
                if (oldClientId.length() > 0) {
                    cancelAckTimer(oldClientId);
                    removePendingFrameByClientMessageId(oldClientId);
                }
                synchronized (st) {
                    int matchIdx = -1;
                    for (int i = st.messages.size() - 1; i >= 0; i--) {
                        Models.ChatMessage m = st.messages.get(i);
                        if (!"user".equals(m.role)) {
                            continue;
                        }
                        if ((oldClientId.length() > 0 && oldClientId.equals(m.clientMessageId))
                                || (oldLocalKey.length() > 0 && oldLocalKey.equals(m.localKey))
                                || (oldId.length() > 0 && oldId.equals(m.id))) {
                            matchIdx = i;
                            break;
                        }
                    }
                    if (matchIdx >= 0) {
                        st.messages.remove(matchIdx);
                        if (matchIdx < st.messages.size()) {
                            Models.ChatMessage next = st.messages.get(matchIdx);
                            boolean isCompanionErrorAssistant = "assistant".equals(next.role)
                                    && (next.text == null || next.text.trim().length() == 0)
                                    && (next.errorMessage.length() > 0 || next.errorCode.length() > 0)
                                    && (oldClientId.length() == 0 || oldClientId.equals(next.clientMessageId));
                            if (isCompanionErrorAssistant) {
                                st.messages.remove(matchIdx);
                            }
                        }
                    }
                }
                sendMessageOnExecutor(safeSessionId, newClientMessageId, text, modelId, effortLevel, mediaCopy);
            }
        });
    }

    private void sendMessageOnExecutor(
            final String safeSessionId,
            final String clientMessageId,
            final String safeText,
            final String modelId,
            final String effortLevel,
            final List<Models.MediaAttachment> mediaCopy) {
        if (safeSessionId.length() == 0) {
            return;
        }
        activeSessionId = safeSessionId;
        SessionStreamState st = getOrCreateSessionState(safeSessionId);

        synchronized (st) {
            Models.ChatMessage userMsg = new Models.ChatMessage();
            userMsg.id = clientMessageId;
            userMsg.localKey = clientMessageId;
            userMsg.clientMessageId = clientMessageId;
            userMsg.role = "user";
            userMsg.text = safeText;
            userMsg.ts = System.currentTimeMillis();
            userMsg.status = (state == ConnectionState.READY) ? "sending" : "queued";
            userMsg.media = mediaCopy;
            st.messages.add(userMsg);

            st.streaming = true;
            st.inFlightClientMessageId = clientMessageId;
            st.currentAssistant = null;
            st.rawAssistantText.setLength(0);
            st.rawThinkingText.setLength(0);
            st.thinkingStartAtMs = 0L;
            st.partialToolJson.clear();
        }

        cancelPendingDeltaFlush();
        notifyMessagesUpdated(safeSessionId, st);
        scheduleAckTimeout(safeSessionId, clientMessageId);

        try {
            JSONObject frame = new JSONObject();
            frame.put("type", "inbound.message");
            frame.put("idempotencyKey", "idem-" + clientMessageId);
            frame.put("clientMessageId", clientMessageId);
            frame.put("channel", "webchat");

            JSONObject peer = new JSONObject();
            peer.put("id", safeSessionId);
            peer.put("kind", "dm");
            frame.put("peer", peer);

            frame.put("agentId", resolveAgentId(st));
            if (modelId != null && modelId.trim().length() > 0) {
                frame.put("model", modelId.trim());
            }
            if (effortLevel != null && effortLevel.trim().length() > 0) {
                frame.put("effortLevel", effortLevel.trim());
            }
            frame.put("clientDeviceClass", "mobile");

            JSONObject content = new JSONObject();
            content.put("text", safeText);
            if (!mediaCopy.isEmpty()) {
                JSONArray ma = new JSONArray();
                for (int i = 0; i < mediaCopy.size(); i++) {
                    Models.MediaAttachment att = mediaCopy.get(i);
                    JSONObject mo = new JSONObject();
                    mo.put("kind", att.kind.length() > 0 ? att.kind : "file");
                    mo.put("url", att.url);
                    if (att.mimeType.length() > 0) {
                        mo.put("mimeType", att.mimeType);
                    }
                    if (att.filename.length() > 0) {
                        mo.put("filename", att.filename);
                    }
                    ma.put(mo);
                }
                content.put("media", ma);
            }
            frame.put("content", content);
            frame.put("ts", System.currentTimeMillis());

            sendOrQueueFrame(safeSessionId, clientMessageId, frame.toString());
        } catch (Exception e) {
            cancelAckTimer(clientMessageId);
            markUserMessageError(safeSessionId, clientMessageId);
            notifyErrorNotice(safeSessionId, "发送失败", HumanCopy.friendlyError(0, "SEND_FAILED", e.getMessage()));
        }
    }

    public void stopGeneration(final String sessionId) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (sessionId == null || sessionId.length() == 0) {
                    return;
                }
                SessionStreamState st = getOrCreateSessionState(sessionId);
                try {
                    JSONObject frame = new JSONObject();
                    frame.put("type", "inbound.control.stop");
                    frame.put("controlId", "ctrl_stop_" + System.currentTimeMillis());
                    frame.put("channel", "webchat");
                    JSONObject peer = new JSONObject();
                    peer.put("id", sessionId);
                    peer.put("kind", "dm");
                    frame.put("peer", peer);
                    frame.put("agentId", resolveAgentId(st));
                    if (st.inFlightClientMessageId.length() > 0) {
                        frame.put("clientMessageId", st.inFlightClientMessageId);
                    }
                    sendOrQueueFrame(frame.toString());
                } catch (Exception ignored) {
                }
            }
        });
    }

    public void respondPermission(final String sessionId, final String requestId, final boolean allow, final String message, final Map<String, String> answers) {
        final Map<String, String> answersCopy = answers != null ? new LinkedHashMap<String, String>(answers) : null;
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (sessionId == null || sessionId.length() == 0 || requestId == null || requestId.length() == 0) {
                    return;
                }
                String behavior = allow ? "allow" : "deny";
                SessionStreamState st = getOrCreateSessionState(sessionId);
                // Optimistically update local permission card state
                synchronized (st) {
                    for (int i = st.messages.size() - 1; i >= 0; i--) {
                        Models.ChatMessage m = st.messages.get(i);
                        if (m.permission != null && requestId.equals(m.permission.requestId)) {
                            m.permission.settled = true;
                            m.permission.serverSettled = false;
                            m.permission.behavior = behavior;
                            if (answersCopy != null && !answersCopy.isEmpty()) {
                                m.permission.selectedAnswers.clear();
                                m.permission.selectedAnswers.putAll(answersCopy);
                            }
                            break;
                        }
                    }
                    syncAssistantRawBuffers(st);
                }
                cancelPendingDeltaFlush();
                notifyMessagesUpdated(sessionId, st);

                try {
                    JSONObject frame = new JSONObject();
                    frame.put("type", "inbound.permission_response");
                    frame.put("controlId", "ctrl_perm_" + System.currentTimeMillis());
                    frame.put("channel", "webchat");
                    JSONObject peer = new JSONObject();
                    peer.put("id", sessionId);
                    peer.put("kind", "dm");
                    frame.put("peer", peer);
                    frame.put("agentId", resolveAgentId(st));
                    frame.put("requestId", requestId);
                    frame.put("behavior", behavior);

                    if (answersCopy != null && !answersCopy.isEmpty()) {
                        JSONObject updatedInput = new JSONObject();
                        JSONObject ansObj = new JSONObject();
                        for (Map.Entry<String, String> entry : answersCopy.entrySet()) {
                            ansObj.put(entry.getKey(), entry.getValue() != null ? entry.getValue() : "");
                        }
                        updatedInput.put("answers", ansObj);
                        frame.put("updatedInput", updatedInput);
                    } else {
                        frame.put("message", message != null ? message : "");
                    }

                    sendOrQueueFrame(frame.toString());
                } catch (Exception ignored) {
                }
            }
        });
    }

    public void compactSession(final String sessionId) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (sessionId == null || sessionId.length() == 0) {
                    return;
                }
                try {
                    JSONObject frame = new JSONObject();
                    frame.put("type", "control.session.compact");
                    frame.put("sessionId", sessionId);
                    frame.put("requestId", "compact-" + System.currentTimeMillis());
                    sendOrQueueFrame(frame.toString());
                } catch (Exception ignored) {
                }
            }
        });
    }

    // --- Connection Lifecycle ---

    private void openSocketInternal(boolean isReconnect) {
        String token = apiClient.getStore().getAccessToken();
        if (token.length() == 0) {
            if (apiClient.getStore().getRefreshToken().length() > 0) {
                updateConnectionState(ConnectionState.RECONNECTING, "正在恢复登录状态…");
                boolean ok = apiClient.refreshTokenBlocking();
                token = apiClient.getStore().getAccessToken();
                if (!ok || token.length() == 0) {
                    updateConnectionState(ConnectionState.DISCONNECTED, HumanCopy.friendlyError(401, "INVALID_REFRESH", ""));
                    return;
                }
            } else {
                updateConnectionState(ConnectionState.DISCONNECTED, "未登录");
                return;
            }
        }

        ClarvyWebSocket old = activeSocket;
        if (old != null) {
            old.cancel();
            activeSocket = null;
        }
        cancelTimers();

        updateConnectionState(isReconnect ? ConnectionState.RECONNECTING : ConnectionState.CONNECTING,
                isReconnect ? HumanCopy.stageStatus("reconnecting", "") : HumanCopy.stageStatus("connecting", ""));

        String wsUrl = buildWebSocketUrl(apiClient.getBaseUrl());
        wsAttemptToken = token;
        Map<String, String> headers = new HashMap<String, String>();
        headers.put("Authorization", "Bearer " + token);

        final ClarvyWebSocket[] wsRef = new ClarvyWebSocket[1];
        final ClarvyWebSocket ws = new ClarvyWebSocket(wsUrl, headers, new ClarvyWebSocket.Listener() {
            @Override
            public void onOpen() {
                executor.execute(new Runnable() {
                    @Override
                    public void run() {
                        if (activeSocket == null || activeSocket != wsRef[0]) {
                            return;
                        }
                        reconnectAttempt = 0;
                        lastInboundAtMs = System.currentTimeMillis();
                        startTimers();
                        sendHelloFrame();
                    }
                });
            }

            @Override
            public void onTextMessage(final String text) {
                executor.execute(new Runnable() {
                    @Override
                    public void run() {
                        if (activeSocket == null || activeSocket != wsRef[0]) {
                            return;
                        }
                        lastInboundAtMs = System.currentTimeMillis();
                        cancelProbeTimeoutTask();
                        handleInboundFrame(text);
                    }
                });
            }

            @Override
            public void onClosing(int code, String reason) {
                // Handled in onClosed
            }

            @Override
            public void onClosed(final int code, final String reason) {
                executor.execute(new Runnable() {
                    @Override
                    public void run() {
                        if (activeSocket != wsRef[0]) {
                            return;
                        }
                        handleSocketClosed(code, reason);
                    }
                });
            }

            @Override
            public void onFailure(final Throwable error, final int httpStatus, final String detail) {
                executor.execute(new Runnable() {
                    @Override
                    public void run() {
                        if (activeSocket != wsRef[0]) {
                            return;
                        }
                        handleSocketFailure(httpStatus, detail);
                    }
                });
            }
        });
        wsRef[0] = ws;
        activeSocket = ws;
        ws.connectAsync();
    }

    private void handleSocketClosed(int code, String reason) {
        cancelTimers();
        activeSocket = null;
        if (userDisconnected) {
            updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            return;
        }

        if (code == 1000) {
            updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            return;
        }

        if (code == 1008) {
            updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.stageStatus("reconnecting", ""));
            boolean refreshed = apiClient.refreshTokenBlocking(wsAttemptToken);
            if (refreshed) {
                reconnectAttempt = 0;
                scheduleReconnect(300L);
            } else {
                String expiredMsg = HumanCopy.friendlyError(401, "INVALID_REFRESH", "");
                updateConnectionState(ConnectionState.DISCONNECTED, expiredMsg);
                notifyErrorNotice(activeSessionId, "登录已过期", expiredMsg);
            }
            return;
        }

        if (code == 4503) {
            long delayMs = parseSuggestedDelayMs(reason, computeExponentialBackoffMs());
            updateConnectionState(ConnectionState.COLD_START, HumanCopy.stageStatus("cold_start", ""));
            scheduleReconnect(delayMs);
            return;
        }

        if (code == 4504) {
            long delayMs = Math.max(15000L, Math.min(60000L, computeExponentialBackoffMs() * 2L));
            updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.friendlyError(4504, "WS_4504", ""));
            scheduleReconnect(delayMs);
            return;
        }

        if (code == 4505) {
            // Connection count exceeded — NEVER treat as auth expired!
            long delayMs = Math.max(10000L, Math.min(30000L, computeExponentialBackoffMs() * 2L));
            updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.friendlyError(4505, "WS_4505", ""));
            scheduleReconnect(delayMs);
            return;
        }

        if (code == 4506) {
            String msg = HumanCopy.friendlyError(4506, "WS_4506", reason);
            updateConnectionState(ConnectionState.DISCONNECTED, msg);
            notifyErrorNotice(activeSessionId, "当前积分不足", msg);
            return;
        }

        if (code == 4507) {
            String msg = HumanCopy.friendlyError(4507, "WS_4507", reason);
            updateConnectionState(ConnectionState.DISCONNECTED, msg);
            notifyErrorNotice(activeSessionId, "操作受限", msg);
            return;
        }

        if (code == 4508 || code == 4509) {
            updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.friendlyError(code, "WS_" + code, ""));
            scheduleReconnect(computeExponentialBackoffMs());
            return;
        }

        updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.stageStatus("reconnecting", ""));
        scheduleReconnect(computeExponentialBackoffMs());
    }

    private void handleSocketFailure(int httpStatus, String detail) {
        cancelTimers();
        activeSocket = null;
        if (userDisconnected) {
            updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            return;
        }

        if (httpStatus == 401 || httpStatus == 403) {
            updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.stageStatus("reconnecting", ""));
            boolean refreshed = apiClient.refreshTokenBlocking(wsAttemptToken);
            if (refreshed) {
                reconnectAttempt = 0;
                scheduleReconnect(300L);
            } else {
                updateConnectionState(ConnectionState.DISCONNECTED, HumanCopy.friendlyError(httpStatus, "", detail));
            }
            return;
        }

        updateConnectionState(ConnectionState.RECONNECTING, HumanCopy.stageStatus("reconnecting", ""));
        scheduleReconnect(computeExponentialBackoffMs());
    }

    private void scheduleReconnect(long delayMs) {
        cancelReconnectTask();
        if (userDisconnected) {
            return;
        }
        reconnectTask = executor.schedule(new Runnable() {
            @Override
            public void run() {
                if (!userDisconnected) {
                    openSocketInternal(true);
                }
            }
        }, delayMs, TimeUnit.MILLISECONDS);
    }

    private long computeExponentialBackoffMs() {
        int exp = Math.min(reconnectAttempt, 5);
        reconnectAttempt++;
        long base = 1000L << exp; // 1s, 2s, 4s, 8s, 16s, 32s
        long capped = Math.min(base, 30000L);
        long jitter = (long) (random.nextInt(500));
        return capped + jitter;
    }

    private static long parseSuggestedDelayMs(String reason, long fallbackMs) {
        if (reason == null || reason.trim().length() == 0) {
            return fallbackMs;
        }
        StringBuilder digits = new StringBuilder();
        for (int i = 0; i < reason.length(); i++) {
            char c = reason.charAt(i);
            if (c >= '0' && c <= '9') {
                digits.append(c);
            } else if (digits.length() > 0) {
                break;
            }
        }
        if (digits.length() > 0) {
            try {
                long sec = Long.parseLong(digits.toString());
                if (sec >= 1L && sec <= 60L) {
                    return sec * 1000L;
                }
            } catch (NumberFormatException ignored) {
            }
        }
        return fallbackMs;
    }

    private void startTimers() {
        cancelTimers();
        pingTask = executor.scheduleAtFixedRate(new Runnable() {
            @Override
            public void run() {
                ClarvyWebSocket ws = activeSocket;
                if (ws != null && ws.isOpen()) {
                    if (!sendPingFrameNow()) {
                        forceReconnectNow("ping_write_failed");
                    }
                }
            }
        }, PING_INTERVAL_MS, PING_INTERVAL_MS, TimeUnit.MILLISECONDS);

        watchdogTask = executor.scheduleAtFixedRate(new Runnable() {
            @Override
            public void run() {
                ClarvyWebSocket ws = activeSocket;
                if (ws != null && ws.isOpen() && lastInboundAtMs > 0L) {
                    long silence = System.currentTimeMillis() - lastInboundAtMs;
                    if (silence > SILENCE_TIMEOUT_MS) {
                        forceReconnectNow("timeout");
                    }
                }
            }
        }, WATCHDOG_INTERVAL_MS, WATCHDOG_INTERVAL_MS, TimeUnit.MILLISECONDS);
    }

    private boolean sendPingFrameNow() {
        ClarvyWebSocket ws = activeSocket;
        if (ws == null || !ws.isOpen()) {
            return false;
        }
        try {
            pingCounter++;
            lastPingId = pingCounter;
            pingSentAtMs = System.currentTimeMillis();
            JSONObject ping = new JSONObject();
            ping.put("type", "ping");
            ping.put("id", lastPingId);
            return ws.sendText(ping.toString());
        } catch (Exception e) {
            return false;
        }
    }

    private void probeConnectionAlive(final String reasonTag) {
        final ClarvyWebSocket probedWs = activeSocket;
        if (probedWs == null || !probedWs.isOpen()) {
            forceReconnectNow(reasonTag + "_closed");
            return;
        }
        boolean sent = sendPingFrameNow();
        if (!sent) {
            forceReconnectNow(reasonTag + "_send_failed");
            return;
        }
        final long probeSentAt = pingSentAtMs;
        cancelProbeTimeoutTask();
        probeTimeoutTask = executor.schedule(new Runnable() {
            @Override
            public void run() {
                if (userDisconnected) {
                    return;
                }
                if (activeSocket == probedWs
                        && lastPongAtMs < probeSentAt
                        && lastInboundAtMs < probeSentAt) {
                    forceReconnectNow(reasonTag + "_timeout");
                }
            }
        }, FOREGROUND_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS);
    }

    private void forceReconnectNow(String reason) {
        cancelTimers();
        cancelReconnectTask();
        ClarvyWebSocket ws = activeSocket;
        activeSocket = null;
        if (ws != null) {
            ws.cancel();
        }
        if (userDisconnected) {
            updateConnectionState(ConnectionState.DISCONNECTED, "未连接");
            return;
        }
        reconnectAttempt = 0;
        openSocketInternal(true);
    }

    private void cancelProbeTimeoutTask() {
        if (probeTimeoutTask != null) {
            probeTimeoutTask.cancel(false);
            probeTimeoutTask = null;
        }
    }

    private void cancelTimers() {
        if (pingTask != null) {
            pingTask.cancel(false);
            pingTask = null;
        }
        if (watchdogTask != null) {
            watchdogTask.cancel(false);
            watchdogTask = null;
        }
        cancelProbeTimeoutTask();
    }

    private void scheduleAckTimeout(final String sessionId, final String clientMessageId) {
        if (clientMessageId == null || clientMessageId.length() == 0) {
            return;
        }
        cancelAckTimer(clientMessageId);
        ScheduledFuture<?> future = executor.schedule(new Runnable() {
            @Override
            public void run() {
                pendingAckTimers.remove(clientMessageId);
                SessionStreamState st = getOrCreateSessionState(sessionId);
                boolean timedOut = false;
                synchronized (st) {
                    for (int i = st.messages.size() - 1; i >= 0; i--) {
                        Models.ChatMessage m = st.messages.get(i);
                        if (clientMessageId.equals(m.clientMessageId) && "user".equals(m.role)) {
                            if ("sending".equals(m.status) || "queued".equals(m.status)) {
                                m.status = "error";
                                timedOut = true;
                            }
                            break;
                        }
                    }
                    if (timedOut && clientMessageId.equals(st.inFlightClientMessageId) && st.currentAssistant == null) {
                        st.streaming = false;
                        st.inFlightClientMessageId = "";
                    }
                }
                if (timedOut) {
                    removePendingFrameByClientMessageId(clientMessageId);
                    notifyMessagesUpdated(sessionId, st);
                    notifyErrorNotice(sessionId, "发送超时", "消息发送超时，请点击重试");
                }
            }
        }, ACK_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        pendingAckTimers.put(clientMessageId, future);
    }

    private void cancelAckTimer(String clientMessageId) {
        if (clientMessageId == null || clientMessageId.length() == 0) {
            return;
        }
        ScheduledFuture<?> f = pendingAckTimers.remove(clientMessageId);
        if (f != null) {
            f.cancel(false);
        }
    }

    private void cancelAllAckTimers() {
        for (ScheduledFuture<?> f : pendingAckTimers.values()) {
            if (f != null) {
                f.cancel(false);
            }
        }
        pendingAckTimers.clear();
    }

    private void markUserMessageError(String sessionId, String clientMessageId) {
        if (sessionId == null || sessionId.length() == 0) {
            return;
        }
        SessionStreamState st = getOrCreateSessionState(sessionId);
        boolean changed = false;
        synchronized (st) {
            for (int i = st.messages.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = st.messages.get(i);
                if (!"user".equals(m.role)) {
                    continue;
                }
                if (clientMessageId != null && clientMessageId.length() > 0) {
                    if (clientMessageId.equals(m.clientMessageId)) {
                        if (!"replied".equals(m.status)) {
                            m.status = "error";
                            changed = true;
                        }
                        break;
                    }
                } else if ("sending".equals(m.status) || "queued".equals(m.status) || "sent".equals(m.status)) {
                    m.status = "error";
                    changed = true;
                    break;
                }
            }
            if (clientMessageId != null && clientMessageId.equals(st.inFlightClientMessageId) && st.currentAssistant == null) {
                st.streaming = false;
                st.inFlightClientMessageId = "";
            }
        }
        if (clientMessageId != null && clientMessageId.length() > 0) {
            removePendingFrameByClientMessageId(clientMessageId);
        }
        if (changed) {
            notifyMessagesUpdated(sessionId, st);
        }
    }

    private void cancelReconnectTask() {
        if (reconnectTask != null) {
            reconnectTask.cancel(false);
            reconnectTask = null;
        }
    }

    private void sendHelloFrame() {
        ClarvyWebSocket ws = activeSocket;
        if (ws == null || !ws.isOpen()) {
            return;
        }
        try {
            JSONObject hello = new JSONObject();
            hello.put("type", "inbound.hello");
            hello.put("channel", "webchat");
            hello.put("automaticRecoveryOwner", "master-v1");
            hello.put("clientDeviceClass", "mobile");

            JSONArray peers = new JSONArray();
            List<String> addedIds = new ArrayList<String>();
            if (activeSessionId.length() > 0) {
                peers.put(buildHelloPeer(activeSessionId, getOrCreateSessionState(activeSessionId)));
                addedIds.add(activeSessionId);
            }
            synchronized (sessions) {
                for (Map.Entry<String, SessionStreamState> entry : sessions.entrySet()) {
                    String sid = entry.getKey();
                    SessionStreamState st = entry.getValue();
                    if (!addedIds.contains(sid) && st.streaming) {
                        peers.put(buildHelloPeer(sid, st));
                        addedIds.add(sid);
                    }
                }
            }
            hello.put("peers", peers);
            ws.sendText(hello.toString());
        } catch (Exception ignored) {
        }
    }

    private static JSONObject buildHelloPeer(String sid, SessionStreamState st) throws Exception {
        JSONObject p = new JSONObject();
        p.put("peerId", sid);
        p.put("agentId", resolveAgentId(st));
        p.put("inFlight", st.streaming);
        p.put("lastFrameSeq", st.lastFrameSeq);
        if (st.streaming && st.inFlightClientMessageId.length() > 0) {
            p.put("inFlightClientMessageId", st.inFlightClientMessageId);
        }
        return p;
    }

    private void sendOrQueueFrame(String json) {
        sendOrQueueFrame("", "", json);
    }

    private void sendOrQueueFrame(String sessionId, String clientMessageId, String json) {
        ClarvyWebSocket ws = activeSocket;
        if (state == ConnectionState.READY && ws != null && ws.isOpen()) {
            boolean sent = ws.sendText(json);
            if (!sent) {
                pendingFrames.addLast(new PendingFrame(sessionId, clientMessageId, json));
            }
        } else {
            pendingFrames.addLast(new PendingFrame(sessionId, clientMessageId, json));
            if (!userDisconnected && state == ConnectionState.DISCONNECTED) {
                openSocketInternal(false);
            }
        }
    }

    private void removePendingFrameByClientMessageId(String clientMessageId) {
        if (clientMessageId == null || clientMessageId.length() == 0 || pendingFrames.isEmpty()) {
            return;
        }
        Iterator<PendingFrame> it = pendingFrames.iterator();
        while (it.hasNext()) {
            PendingFrame pf = it.next();
            if (pf != null && clientMessageId.equals(pf.clientMessageId)) {
                it.remove();
            }
        }
    }

    private void flushPendingFrames() {
        ClarvyWebSocket ws = activeSocket;
        if (ws == null || !ws.isOpen()) {
            return;
        }
        while (!pendingFrames.isEmpty()) {
            PendingFrame frame = pendingFrames.peekFirst();
            if (frame == null) {
                pendingFrames.pollFirst();
                continue;
            }
            if (ws.sendText(frame.rawJson)) {
                pendingFrames.pollFirst();
            } else {
                break;
            }
        }
    }

    // --- Inbound Frame Router ---

    private void handleInboundFrame(String rawText) {
        if (rawText == null || rawText.trim().length() == 0) {
            return;
        }
        try {
            JSONObject obj = new JSONObject(rawText);
            String type = optStr(obj, "type");

            if ("pong".equals(type)) {
                lastPongAtMs = System.currentTimeMillis();
                cancelProbeTimeoutTask();
                int id = obj.optInt("id", -1);
                if (pingSentAtMs > 0L && (id == lastPingId || id < 0)) {
                    lastPingRttMs = Math.max(1L, lastPongAtMs - pingSentAtMs);
                }
                return;
            }

            if ("sys.frontend_build".equals(type)) {
                return;
            }

            if ("sys.cold_start".equals(type)) {
                updateConnectionState(ConnectionState.COLD_START, HumanCopy.stageStatus("cold_start", ""));
                return;
            }

            if ("sys.relay_ready".equals(type)) {
                updateConnectionState(ConnectionState.READY, "在线");
                flushPendingFrames();
                return;
            }

            if ("outbound.cost_charged".equals(type)) {
                // Intentionally bypasses frameSeq deduplication
                String balanceAfter = optStr(obj, "balanceAfter");
                notifyCostCharged(balanceAfter);
                return;
            }

            String sessionId = extractPeerId(obj);

            if ("outbound.ack".equals(type)) {
                handleAck(sessionId, obj);
                return;
            }

            if ("outbound.message".equals(type)) {
                handleOutboundMessage(sessionId, obj);
                return;
            }

            if ("outbound.turn_status".equals(type)) {
                handleTurnStatus(sessionId, obj);
                return;
            }

            if ("outbound.permission_request".equals(type)) {
                handlePermissionRequest(sessionId, obj);
                return;
            }

            if ("outbound.permission_settled".equals(type)) {
                handlePermissionSettled(sessionId, obj);
                return;
            }

            if ("outbound.error".equals(type) || "error".equals(type)) {
                handleOutboundError(sessionId, obj, "error".equals(type));
                return;
            }

            if ("outbound.session_compact_result".equals(type)) {
                boolean ok = obj.optBoolean("ok", false);
                String err = optStr(obj, "error");
                if (sessionId.length() > 0) {
                    notifyTurnStatusChanged(sessionId, "", "");
                }
                if (!ok && err.length() > 0) {
                    notifyErrorNotice(sessionId, "整理对话未完成", HumanCopy.friendlyError(0, err, err));
                }
                return;
            }

            if ("sys.context_compacted".equals(type)) {
                if (sessionId.length() > 0) {
                    notifyTurnStatusChanged(sessionId, "", "");
                }
                return;
            }

            if ("outbound.resume_failed".equals(type)) {
                if (sessionId.length() > 0) {
                    SessionStreamState st = getOrCreateSessionState(sessionId);
                    synchronized (st) {
                        st.streaming = false;
                        st.inFlightClientMessageId = "";
                        syncAssistantRawBuffers(st);
                    }
                    cancelPendingDeltaFlush();
                    notifyMessagesUpdated(sessionId, st);
                    notifyNeedFullHistoryReload(sessionId);
                }
                return;
            }

            // outbound.control.receipt / outbound.turn_usage safely acknowledged
        } catch (Exception ignored) {
        }
    }

    private void handleAck(String sessionId, JSONObject obj) {
        if (sessionId.length() == 0) {
            return;
        }
        String cmId = optStr(obj, "clientMessageId");
        SessionStreamState st = getOrCreateSessionState(sessionId);
        if (cmId.length() > 0) {
            cancelAckTimer(cmId);
            synchronized (st) {
                for (int i = st.messages.size() - 1; i >= 0; i--) {
                    Models.ChatMessage m = st.messages.get(i);
                    if (cmId.equals(m.clientMessageId)) {
                        if (!"replied".equals(m.status)) {
                            m.status = "sent";
                        }
                        break;
                    }
                }
                syncAssistantRawBuffers(st);
            }
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        }
    }

    private void handleOutboundMessage(String sessionId, JSONObject obj) {
        if (sessionId.length() == 0) {
            return;
        }
        SessionStreamState st = getOrCreateSessionState(sessionId);

        long frameSeq = obj.optLong("frameSeq", 0L);
        boolean isFinal = obj.optBoolean("isFinal", false);
        String clientMessageId = optStr(obj, "clientMessageId");

        JSONArray blocks = obj.optJSONArray("blocks");
        JSONObject meta = obj.optJSONObject("meta");
        String reconcile = optStr(meta, "reconcile");

        // An async hello/tape reconciliation for A can arrive after B started.
        // Fence before touching ACKs, cursor, pending delta or the active buffers.
        if (!reconcile.isEmpty()) {
            if (clientMessageId.isEmpty()) {
                clientMessageId = optStr(meta, "clientMessageId");
            }
            if (!clientMessageId.isEmpty() && !st.inFlightClientMessageId.isEmpty()
                    && !clientMessageId.equals(st.inFlightClientMessageId)) {
                return;
            }
        }
        boolean completed = isFinal && "turn_completed".equals(reconcile)
                && (blocks == null || blocks.length() == 0);
        // Only coalesce an exact replay. A later tape commit still needs a fresh history read.
        String reconcileKey = completed && !clientMessageId.isEmpty()
                ? clientMessageId + ":" + optStr(meta, "reconcileSource") + ":" + obj.optLong("ts", 0L) : "";
        if (!st.streaming && !reconcileKey.isEmpty() && reconcileKey.equals(st.lastReconcileKey)) {
            return;
        }

        // P2-2: Reset frameSeq deduplication when a new turn clientMessageId arrives
        if (clientMessageId.length() > 0) {
            cancelAckTimer(clientMessageId);
            if (st.lastTurnClientMessageId.length() > 0
                    && !clientMessageId.equals(st.lastTurnClientMessageId)) {
                st.lastFrameSeq = 0L;
            }
            st.lastTurnClientMessageId = clientMessageId;
        }

        if (frameSeq > 0L) {
            if (frameSeq <= st.lastFrameSeq) {
                if (!isFinal || !st.streaming) {
                    return;
                }
            } else {
                st.lastFrameSeq = frameSeq;
            }
        }

        // Reconcile shortcut: turn completed while disconnected -> reload full history, do not create empty bubble
        if (completed) {
            st.lastReconcileKey = reconcileKey;
            if (clientMessageId.isEmpty()) {
                cancelAckTimer(st.inFlightClientMessageId);
            }
            cancelPendingDeltaFlush();
            synchronized (st) {
                st.streaming = false;
                st.inFlightClientMessageId = "";
                st.currentAssistant = null;
                st.rawAssistantText.setLength(0);
                st.rawThinkingText.setLength(0);
                st.thinkingStartAtMs = 0L;
            }
            notifyTurnStatusChanged(sessionId, "", "");
            notifyMessagesUpdated(sessionId, st);
            notifyNeedFullHistoryReload(sessionId);
            return;
        }

        long frameTs = obj.optLong("ts", System.currentTimeMillis());

        boolean structuralChange = false;
        boolean hasTextOrThinkingDelta = false;
        boolean hasToolTailDelta = false;

        JSONArray topMedia = obj.optJSONArray("_media");
        if (topMedia == null) {
            topMedia = obj.optJSONArray("media");
        }

        boolean hasBlocks = blocks != null && blocks.length() > 0;
        boolean hasTopMedia = topMedia != null && topMedia.length() > 0;

        synchronized (st) {
            if (clientMessageId.length() > 0) {
                for (int i = st.messages.size() - 1; i >= 0; i--) {
                    Models.ChatMessage um = st.messages.get(i);
                    if (clientMessageId.equals(um.clientMessageId) && "user".equals(um.role)) {
                        if ("sending".equals(um.status) || "queued".equals(um.status)) {
                            um.status = "sent";
                        }
                        break;
                    }
                }
            }

            if (hasBlocks || hasTopMedia) {
                boolean createdNewAssistant = (st.currentAssistant == null);
                Models.ChatMessage assistant = ensureCurrentAssistant(st, frameTs, clientMessageId);
                assistant.streaming = !isFinal;
                st.streaming = !isFinal;
                if (createdNewAssistant) {
                    structuralChange = true;
                }

                if (hasTopMedia) {
                    if (parseMediaArrayInto(topMedia, assistant.media)) {
                        structuralChange = true;
                    }
                }

                if (hasBlocks) {
                    for (int i = 0; i < blocks.length(); i++) {
                        JSONObject b = blocks.optJSONObject(i);
                        if (b == null) {
                            continue;
                        }
                        String kind = optStr(b, "kind");
                        String msgId = optStr(b, "messageId");
                        if (msgId.length() > 0 && assistant.id.startsWith("asst_")) {
                            // P2-2: Keep assistant.localKey immutable when server messageId arrives
                            if (assistant.localKey.length() == 0) {
                                assistant.localKey = assistant.id;
                            }
                            assistant.id = msgId;
                            structuralChange = true;
                        }

                        if ("thinking".equals(kind)) {
                            String delta = optStr(b, "text");
                            if (delta.length() > 0) {
                                if (st.thinkingStartAtMs == 0L) {
                                    st.thinkingStartAtMs = System.currentTimeMillis();
                                }
                                st.rawThinkingText.append(delta);
                                assistant.thinkingDurationMs = Math.max(100L, System.currentTimeMillis() - st.thinkingStartAtMs);
                                if (st.rawAssistantText.length() == 0) {
                                    assistant.thinkingExpanded = true;
                                }
                                hasTextOrThinkingDelta = true;
                            }
                        } else if ("text".equals(kind)) {
                            String delta = optStr(b, "text");
                            // Gateway emits one legacy terminator after an already handled structured error.
                            if (isFinal && blocks.length() == 1 && !hasTopMedia
                                    && TurnPresentation.compatibilityError(assistant, clientMessageId, delta)) continue;
                            if (delta.length() > 0) {
                                if (assistant.thinkingExpanded && st.thinkingStartAtMs > 0L) {
                                    assistant.thinkingExpanded = false;
                                }
                                st.rawAssistantText.append(delta);
                                hasTextOrThinkingDelta = true;
                            }
                        } else if ("tool_use".equals(kind)) {
                            if (handleToolUseBlock(st, assistant, b)) {
                                structuralChange = true;
                            }
                        } else if ("tool_result".equals(kind)) {
                            handleToolResultBlock(assistant, b);
                            structuralChange = true;
                        } else if ("tool_output_tail".equals(kind)) {
                            handleToolOutputTailBlock(assistant, b);
                        } else if ("plan".equals(kind)) {
                            handlePlanBlock(assistant, b);
                            structuralChange = true;
                        } else if ("delegate_progress".equals(kind)) {
                            handleDelegateProgressBlock(assistant, b);
                            structuralChange = true;
                        } else if ("media".equals(kind)
                                || "image".equals(kind)
                                || "file".equals(kind)
                                || "audio".equals(kind)
                                || "video".equals(kind)) {
                            if (handleMediaBlock(assistant, b, kind)) {
                                structuralChange = true;
                            }
                        }
                    }
                }
            }
        }

        if (isFinal) {
            finalizeTurn(sessionId, st, clientMessageId, meta);
        } else if (structuralChange) {
            synchronized (st) {
                syncAssistantRawBuffers(st);
            }
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        } else if (hasToolTailDelta) {
            scheduleDeltaFlush(sessionId, true);
        } else if (hasTextOrThinkingDelta) {
            scheduleDeltaFlush(sessionId, false);
        }
    }

    private boolean handleMediaBlock(Models.ChatMessage assistant, JSONObject b, String blockKind) {
        if (assistant == null || b == null) {
            return false;
        }
        boolean added = false;
        JSONArray nested = b.optJSONArray("media");
        if (nested == null) {
            nested = b.optJSONArray("items");
        }
        if (nested != null) {
            if (parseMediaArrayInto(nested, assistant.media)) {
                added = true;
            }
        }
        Models.MediaAttachment single = parseSingleMediaObject(b, blockKind);
        if (single != null && appendMediaDedup(assistant.media, single)) {
            added = true;
        }
        return added;
    }

    private static boolean parseMediaArrayInto(JSONArray arr, List<Models.MediaAttachment> dst) {
        if (arr == null || dst == null) {
            return false;
        }
        boolean added = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject mo = arr.optJSONObject(i);
            Models.MediaAttachment att = parseSingleMediaObject(mo, "");
            if (att != null && appendMediaDedup(dst, att)) {
                added = true;
            }
        }
        return added;
    }

    private static Models.MediaAttachment parseSingleMediaObject(JSONObject mo, String fallbackKind) {
        if (mo == null || mo.optBoolean("hidden", false)) {
            return null;
        }
        String url = optStr(mo, "url");
        if (url.length() == 0) {
            url = optStr(mo, "src");
        }
        if (url.length() == 0) {
            url = optStr(mo, "path");
        }
        String filename = optStr(mo, "filename");
        if (filename.length() == 0) {
            filename = optStr(mo, "name");
        }
        if (url.length() == 0 && filename.length() == 0) {
            return null;
        }
        Models.MediaAttachment att = new Models.MediaAttachment();
        att.url = url;
        att.mimeType = optStr(mo, "mimeType");
        if (att.mimeType.length() == 0) {
            att.mimeType = optStr(mo, "mime_type");
        }
        att.filename = filename;
        att.size = mo.optLong("size", 0L);

        String kind = optStr(mo, "mediaKind");
        if (kind.length() == 0) {
            String rawKind = optStr(mo, "kind");
            if (rawKind.length() > 0 && !"media".equalsIgnoreCase(rawKind)) {
                kind = rawKind;
            }
        }
        if (kind.length() == 0 && fallbackKind != null && !"media".equalsIgnoreCase(fallbackKind)) {
            kind = fallbackKind;
        }
        if (kind.length() == 0) {
            String lowerMime = att.mimeType.toLowerCase(Locale.US);
            String lowerUrl = att.url.toLowerCase(Locale.US);
            if (lowerMime.startsWith("image/")
                    || lowerUrl.endsWith(".png")
                    || lowerUrl.endsWith(".jpg")
                    || lowerUrl.endsWith(".jpeg")
                    || lowerUrl.endsWith(".webp")
                    || lowerUrl.endsWith(".gif")) {
                kind = "image";
            } else {
                kind = "file";
            }
        }
        att.kind = kind;
        return att;
    }

    private static boolean appendMediaDedup(List<Models.MediaAttachment> dst, Models.MediaAttachment att) {
        if (dst == null || att == null) {
            return false;
        }
        if (att.url.length() > 0) {
            for (int i = 0; i < dst.size(); i++) {
                if (att.url.equals(dst.get(i).url)) {
                    return false;
                }
            }
        }
        dst.add(att);
        return true;
    }

    private static void mergeToolItemInto(List<Models.ToolItem> list, Models.ToolItem incoming) {
        if (list == null || incoming == null) {
            return;
        }
        if (incoming.blockId.length() > 0) {
            for (int i = 0; i < list.size(); i++) {
                Models.ToolItem existing = list.get(i);
                if (incoming.blockId.equals(existing.blockId)) {
                    if (incoming.toolName.length() > 0) {
                        existing.toolName = incoming.toolName;
                    }
                    if (incoming.summary.length() > 0) {
                        existing.summary = incoming.summary;
                    }
                    if (incoming.inputPreview.length() > 0) {
                        existing.inputPreview = incoming.inputPreview;
                    }
                    if (incoming.output.length() > 0) {
                        existing.output = incoming.output;
                    }
                    if (incoming.preview.length() > 0) {
                        existing.preview = incoming.preview;
                    }
                    if (incoming.isError) {
                        existing.isError = true;
                    }
                    if (incoming.durationMs > 0L) {
                        existing.durationMs = incoming.durationMs;
                    }
                    existing.running = incoming.running;
                    return;
                }
            }
        }
        list.add(incoming);
    }

    private boolean handleToolUseBlock(SessionStreamState st, Models.ChatMessage assistant, JSONObject b) {
        String blockId = optStr(b, "blockId");
        String toolName = optStr(b, "toolName");
        String summary = optStr(b, "summary");
        String inputPreview = optStr(b, "inputPreview");
        boolean partial = b.optBoolean("partial", false);

        boolean visibleStateChanged = false;
        Models.ToolItem tool = findToolByBlockId(assistant.tools, blockId);
        if (tool == null) {
            tool = new Models.ToolItem();
            tool.blockId = blockId.length() > 0 ? blockId : ("tool_" + assistant.tools.size());
            tool.running = true;
            assistant.tools.add(tool);
            visibleStateChanged = true;
        }
        if (toolName.length() > 0 && !toolName.equals(tool.toolName)) {
            tool.toolName = toolName;
            visibleStateChanged = true;
        }
        if (summary.length() > 0) {
            tool.summary = truncate(summary, 256);
        }
        if (partial) {
            String delta = optStr(b, "partialJsonDelta");
            if (delta.length() > 0) {
                StringBuilder buf = st.partialToolJson.get(tool.blockId);
                if (buf == null) {
                    buf = new StringBuilder();
                    st.partialToolJson.put(tool.blockId, buf);
                }
                if (buf.length() < 512) {
                    int remaining = 512 - buf.length();
                    buf.append(delta.length() <= remaining ? delta : delta.substring(0, remaining));
                    if (tool.inputPreview.length() == 0) {
                        tool.inputPreview = truncate(buf.toString(), 256);
                    }
                }
            }
        } else {
            if (inputPreview.length() > 0) {
                tool.inputPreview = truncate(inputPreview, 256);
            } else if (!b.isNull("inputJson")) {
                Object ij = b.opt("inputJson");
                if (ij != null) {
                    tool.inputPreview = truncate(ij.toString(), 256);
                }
            }
        }
        return visibleStateChanged;
    }

    private void handleToolResultBlock(Models.ChatMessage assistant, JSONObject b) {
        String toolUseBlockId = optStr(b, "toolUseBlockId");
        if (toolUseBlockId.length() == 0) {
            toolUseBlockId = optStr(b, "blockId");
        }
        String toolName = optStr(b, "toolName");
        Models.ToolItem tool = findToolByBlockId(assistant.tools, toolUseBlockId);
        if (tool == null) {
            // Fallback to last running tool with same name
            for (int i = assistant.tools.size() - 1; i >= 0; i--) {
                Models.ToolItem candidate = assistant.tools.get(i);
                if (candidate.running && (toolName.length() == 0 || toolName.equals(candidate.toolName))) {
                    tool = candidate;
                    break;
                }
            }
        }
        if (tool == null) {
            tool = new Models.ToolItem();
            tool.blockId = toolUseBlockId;
            tool.toolName = toolName;
            assistant.tools.add(tool);
        }
        tool.running = false;
        tool.isError = b.optBoolean("isError", false);
        String output = optStr(b, "output");
        if (output.length() == 0 && !b.isNull("outputJson")) {
            Object oj = b.opt("outputJson");
            if (oj != null) {
                output = oj.toString();
            }
        }
        if (output.length() > 0) {
            tool.output = truncate(output, 512);
        }
        String preview = optStr(b, "preview");
        if (preview.length() > 0) {
            tool.preview = truncate(preview, 256);
        }
        long dur = b.optLong("durationMs", 0L);
        if (dur > 0L) {
            tool.durationMs = dur;
        }
    }

    private void handleToolOutputTailBlock(Models.ChatMessage assistant, JSONObject b) {
        String toolUseBlockId = optStr(b, "toolUseBlockId");
        Models.ToolItem tool = findToolByBlockId(assistant.tools, toolUseBlockId);
        if (tool == null) {
            return;
        }
        String tail = optStr(b, "tail");
        boolean truncatedHead = b.optBoolean("truncatedHead", false);
        // Replace rather than append, bounded to 512 chars
        tool.output = truncate(truncatedHead ? ("...(已截断前文)\n" + tail) : tail, 512);
    }

    private void handlePlanBlock(Models.ChatMessage assistant, JSONObject b) {
        String blockId = "plan_live";
        Models.ToolItem tool = findToolByBlockId(assistant.tools, blockId);
        if (tool == null) {
            tool = new Models.ToolItem();
            tool.blockId = blockId;
            tool.toolName = HumanCopy.toolLabel("Plan");
            assistant.tools.add(tool);
        }
        String explanation = optStr(b, "explanation");
        tool.summary = explanation.length() > 0 ? explanation : HumanCopy.toolLabel("Plan");
        StringBuilder sb = new StringBuilder();
        boolean anyPending = false;
        JSONArray steps = b.optJSONArray("steps");
        if (steps != null) {
            for (int i = 0; i < steps.length(); i++) {
                JSONObject stepObj = steps.optJSONObject(i);
                if (stepObj == null) {
                    continue;
                }
                String status = optStr(stepObj, "status");
                String stepText = optStr(stepObj, "step");
                String icon = "[ ] ";
                if ("completed".equals(status)) {
                    icon = "[✓] ";
                } else if ("inProgress".equals(status)) {
                    icon = "[▶] ";
                    anyPending = true;
                } else {
                    anyPending = true;
                }
                if (sb.length() > 0) {
                    sb.append('\n');
                }
                sb.append(icon).append(stepText);
            }
        }
        tool.output = truncate(sb.toString(), 512);
        tool.running = anyPending;
    }

    private void handleDelegateProgressBlock(Models.ChatMessage assistant, JSONObject b) {
        String runId = optStr(b, "runId");
        String agentId = optStr(b, "agentId");
        String phase = optStr(b, "phase");
        String text = optStr(b, "text");
        String goal = optStr(b, "goal");
        String toolName = optStr(b, "toolName");

        String blockId = "delegate_" + (runId.length() > 0 ? runId : agentId);
        Models.ToolItem tool = findToolByBlockId(assistant.tools, blockId);
        if (tool == null) {
            tool = new Models.ToolItem();
            tool.blockId = blockId;
            assistant.tools.add(tool);
        }
        tool.toolName = HumanCopy.toolLabel("Delegate");
        if (goal.length() > 0) {
            tool.summary = goal;
        } else if (toolName.length() > 0) {
            tool.summary = HumanCopy.toolLabel(toolName);
        } else {
            String stageLabel = HumanCopy.stageStatus(phase, "");
            tool.summary = stageLabel.length() > 0 ? stageLabel : HumanCopy.toolLabel("Delegate");
        }
        if (text.length() > 0) {
            tool.preview = text;
            tool.output = text;
        }
        tool.running = !"done".equalsIgnoreCase(phase)
                && !"completed".equalsIgnoreCase(phase)
                && !"error".equalsIgnoreCase(phase)
                && !"failed".equalsIgnoreCase(phase);
    }

    private void handleTurnStatus(String sessionId, JSONObject obj) {
        if (sessionId.length() == 0) {
            return;
        }
        String status = optStr(obj, "status");
        String detail = optStr(obj, "detail");
        String friendlyDetail = HumanCopy.stageStatus(status, detail);
        notifyTurnStatusChanged(sessionId, status, friendlyDetail);
    }

    private void handlePermissionRequest(String sessionId, JSONObject obj) {
        if (sessionId.length() == 0) {
            return;
        }
        Models.PermissionRequestItem req = ClarvyApiClient.parsePermissionItem(obj, sessionId);
        if (req.requestId.length() == 0) {
            return;
        }
        SessionStreamState st = getOrCreateSessionState(sessionId);
        boolean changed = false;
        synchronized (st) {
            boolean exists = false;
            for (int i = st.messages.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = st.messages.get(i);
                if (m.permission != null && req.requestId.equals(m.permission.requestId)) {
                    Models.PermissionRequestItem prev = m.permission;
                    if (req.settled) {
                        req.serverSettled = true;
                    } else if (prev.serverSettled) {
                        req.settled = true;
                        req.serverSettled = true;
                        req.behavior = prev.behavior;
                        req.settledReason = prev.settledReason;
                        if (req.selectedAnswers.isEmpty() && !prev.selectedAnswers.isEmpty()) {
                            req.selectedAnswers.putAll(prev.selectedAnswers);
                        }
                    } else if (req.selectedAnswers.isEmpty() && !prev.selectedAnswers.isEmpty()) {
                        req.selectedAnswers.putAll(prev.selectedAnswers);
                    }
                    if (req.toolName.length() == 0) {
                        req.toolName = prev.toolName;
                    }
                    if (req.inputPreview.length() == 0 && !req.approvalInvalid) {
                        req.inputPreview = prev.inputPreview;
                    }
                    if (req.computerReason.length() == 0) {
                        req.computerReason = prev.computerReason;
                    }
                    if (req.expiresAt <= 0L) {
                        req.expiresAt = prev.expiresAt;
                    }
                    m.permission = req;
                    syncAssistantRawBuffers(st);
                    exists = true;
                    changed = true;
                    break;
                }
            }
            if (!exists) {
                Models.ChatMessage permMsg = new Models.ChatMessage();
                permMsg.id = "perm_" + req.requestId;
                permMsg.localKey = permMsg.id;
                permMsg.role = "permission";
                permMsg.ts = System.currentTimeMillis();
                permMsg.permission = req;
                st.messages.add(permMsg);
                syncAssistantRawBuffers(st);
                changed = true;
            }
        }
        if (changed) {
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        }
        notifyPermissionRequest(sessionId, req);
    }

    private void handlePermissionSettled(String sessionId, JSONObject obj) {
        String requestId = optStr(obj, "requestId");
        String behavior = optStr(obj, "behavior");
        String reason = optStr(obj, "reason");
        if (requestId.length() == 0) {
            return;
        }
        if (sessionId.length() > 0) {
            SessionStreamState st = getOrCreateSessionState(sessionId);
            synchronized (st) {
                for (int i = st.messages.size() - 1; i >= 0; i--) {
                    Models.ChatMessage m = st.messages.get(i);
                    if (m.permission != null && requestId.equals(m.permission.requestId)) {
                        m.permission.settled = true;
                        m.permission.serverSettled = true;
                        m.permission.behavior = behavior;
                        m.permission.settledReason = reason;
                        JSONObject ansObj = obj.optJSONObject("answers");
                        if (ansObj != null) {
                            Iterator<String> keys = ansObj.keys();
                            while (keys.hasNext()) {
                                String k = keys.next();
                                m.permission.selectedAnswers.put(k, optStr(ansObj, k));
                            }
                        }
                        break;
                    }
                }
                syncAssistantRawBuffers(st);
            }
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        }
        notifyPermissionSettled(sessionId, requestId, behavior);
    }

    private void handleOutboundError(String sessionId, JSONObject obj, boolean legacyFrame) {
        JSONObject userError = obj.optJSONObject("userError");
        String code = TurnPresentation.liveCode(optStr(obj, "code"), optStr(obj, "admissionCode"),
                obj.opt("idleRecoveryMinutes"), optStr(userError, "code"));
        String rawMessage = optStr(userError, "message");
        if (rawMessage.isEmpty()) rawMessage = optStr(obj, "message");
        String title = "操作未能完成";
        String cmId = optStr(obj, "clientMessageId");
        boolean unstarted = TurnPresentation.unstarted(cmId, code, "");
        final boolean isServiceRestart = isServiceRestartCode(code);
        final boolean isCompactInProgress = isCompactInProgressCode(code);
        String friendlyMsg;
        if (unstarted) {
            friendlyMsg = "后台跟进未完成";
        } else if (isServiceRestart) {
            friendlyMsg = "服务刚刚完成更新，已有进度已保留，可点按下方继续完成剩余内容。";
            title = "服务刚刚完成更新";
        } else if (isCompactInProgress) {
            friendlyMsg = TurnPresentation.waitCopy(code);
            title = "正在整理上下文";
        } else {
            friendlyMsg = HumanCopy.friendlyError(0, code, rawMessage);
        }

        if (sessionId.length() > 0) {
            SessionStreamState st = getOrCreateSessionState(sessionId);
            if ((isCompactInProgress || unstarted) && !cmId.isEmpty() && !st.inFlightClientMessageId.isEmpty()
                    && !cmId.equals(st.inFlightClientMessageId)) {
                // A delayed background refusal must not change the active user turn.
                return;
            }
            String targetCmId = cmId.length() > 0 ? cmId : st.inFlightClientMessageId;
            if (targetCmId.length() > 0) {
                cancelAckTimer(targetCmId);
            }
            synchronized (st) {
                if (!isServiceRestart) {
                    // Retain the unsent user row; presentation distinguishes waiting from actionable failure.
                    for (int i = st.messages.size() - 1; i >= 0; i--) {
                        Models.ChatMessage um = st.messages.get(i);
                        if (!"user".equals(um.role)) {
                            continue;
                        }
                        if (targetCmId.length() > 0) {
                            if (targetCmId.equals(um.clientMessageId)) {
                                if (!"replied".equals(um.status)) {
                                    um.status = "error";
                                    if (isCompactInProgress || unstarted) {
                                        um.errorCode = code;
                                        um.errorMessage = friendlyMsg;
                                    }
                                }
                                break;
                            }
                        } else if ("sending".equals(um.status) || "queued".equals(um.status) || "sent".equals(um.status)) {
                            um.status = "error";
                            if (isCompactInProgress) {
                                um.errorCode = code;
                                um.errorMessage = friendlyMsg;
                            }
                            break;
                        }
                    }
                }
                Models.ChatMessage assistant = ensureCurrentAssistant(st, System.currentTimeMillis(), targetCmId);
                assistant.errorCode = code;
                assistant.errorTitle = title;
                assistant.errorMessage = friendlyMsg;
            }
            if (legacyFrame || isCompactInProgress) {
                // Legacy bridge error or compact rejection may not be followed by outbound.message isFinal:true
                finalizeTurn(sessionId, st, targetCmId, null);
            } else {
                // Standard outbound.error has isFinal:false and will be followed by outbound.message isFinal:true
                synchronized (st) {
                    syncAssistantRawBuffers(st);
                }
                cancelPendingDeltaFlush();
                notifyMessagesUpdated(sessionId, st);
            }
        }
        if (unstarted) return;
        if (isCompactInProgress) {
            notifyTurnStatusChanged(sessionId, "compacting", friendlyMsg);
        } else if (!isServiceRestart) {
            notifyErrorNotice(sessionId, title, friendlyMsg);
        }
    }

    private void finalizeTurn(String sessionId, SessionStreamState st, String clientMessageId, JSONObject meta) {
        String completedPreview = null;
        cancelPendingDeltaFlush();
        String targetCmId;
        List<Models.ChatMessage> cacheSnapshot;
        synchronized (st) {
            st.streaming = false;
            targetCmId = (clientMessageId != null && clientMessageId.length() > 0) ? clientMessageId : st.inFlightClientMessageId;
            st.inFlightClientMessageId = "";
            st.thinkingStartAtMs = 0L;
            st.partialToolJson.clear();

            boolean hadError = false;
            if (st.currentAssistant != null) {
                if (st.rawThinkingText.length() > 0) {
                    st.currentAssistant.thinkingText = st.rawThinkingText.toString();
                }
                if (st.rawAssistantText.length() > 0) {
                    MarkdownParser.ParsedAssistant parsed = MarkdownParser.parse(st.rawAssistantText.toString());
                    st.currentAssistant.text = parsed.cleanedMarkdown;
                    st.currentAssistant.optionGroups = parsed.optionGroups;
                    st.currentAssistant.nextSuggestion = parsed.nextSuggestion;
                }
                if (meta != null && (st.inFlightClientMessageId.isEmpty() || targetCmId.equals(st.inFlightClientMessageId))) {
                    completedPreview = TurnPresentation.completedPreview(st.currentAssistant, targetCmId,
                            optStr(meta, "stopReason"), optStr(meta, "interrupted"),
                            optStr(meta, "reconcile"), optStr(meta, "errorCode"));
                }
                boolean isSoftNotice = isServiceRestartCode(st.currentAssistant.errorCode)
                        || isCompactInProgressCode(st.currentAssistant.errorCode);
                hadError = !isSoftNotice && ((st.currentAssistant.errorCode != null && st.currentAssistant.errorCode.length() > 0)
                        || (st.currentAssistant.errorMessage != null && st.currentAssistant.errorMessage.length() > 0));
                st.currentAssistant.streaming = false;
                st.currentAssistant.thinkingExpanded = false;
                for (int i = 0; i < st.currentAssistant.tools.size(); i++) {
                    st.currentAssistant.tools.get(i).running = false;
                }
                st.currentAssistant = null;
            }
            st.rawAssistantText.setLength(0);
            st.rawThinkingText.setLength(0);

            if (targetCmId.length() > 0) {
                for (int i = st.messages.size() - 1; i >= 0; i--) {
                    Models.ChatMessage m = st.messages.get(i);
                    if (targetCmId.equals(m.clientMessageId) && "user".equals(m.role)) {
                        if (hadError || "error".equals(m.status)) {
                            completedPreview = null;
                            m.status = "error";
                        } else {
                            m.status = "replied";
                        }
                        break;
                    }
                }
            }
            cacheSnapshot = copyMessages(st.messages);
        }

        if (targetCmId.length() > 0) {
            cancelAckTimer(targetCmId);
        }

        apiClient.getStore().saveCachedMessagesAsync(sessionId, cacheSnapshot, true);
        notifyTurnStatusChanged(sessionId, "", "");
        notifyMessagesUpdated(sessionId, st, completedPreview);
    }

    private Models.ChatMessage ensureCurrentAssistant(SessionStreamState st, long ts, String clientMessageId) {
        if (st.currentAssistant != null) {
            return st.currentAssistant;
        }
        Models.ChatMessage msg = new Models.ChatMessage();
        String localId = "asst_" + System.currentTimeMillis() + "_" + random.nextInt(1000);
        msg.id = localId;
        msg.localKey = localId;
        msg.clientMessageId = clientMessageId != null ? clientMessageId : "";
        msg.role = "assistant";
        msg.ts = ts > 0L ? ts : System.currentTimeMillis();
        msg.streaming = true;
        st.messages.add(msg);
        st.currentAssistant = msg;
        st.rawAssistantText.setLength(0);
        st.rawThinkingText.setLength(0);
        return msg;
    }

    private void syncAssistantRawBuffers(SessionStreamState st) {
        if (st == null || st.currentAssistant == null) {
            return;
        }
        if (st.rawThinkingText.length() > 0) {
            st.currentAssistant.thinkingText = st.rawThinkingText.toString();
        }
        if (st.rawAssistantText.length() > 0) {
            st.currentAssistant.text = st.rawAssistantText.toString();
        }
    }

    private void scheduleDeltaFlush(final String sessionId, boolean needsFullUpdate) {
        if (sessionId == null || sessionId.length() == 0) {
            return;
        }
        if (pendingDeltaTask != null && dirtyDeltaSessionId.length() > 0 && !dirtyDeltaSessionId.equals(sessionId)) {
            flushPendingDeltaNow();
        }
        dirtyDeltaSessionId = sessionId;
        if (needsFullUpdate) {
            dirtyDeltaNeedsFullUpdate = true;
        }
        if (pendingDeltaTask == null) {
            pendingDeltaTask = executor.schedule(new Runnable() {
                @Override
                public void run() {
                    flushPendingDeltaNow();
                }
            }, STREAM_THROTTLE_MS, TimeUnit.MILLISECONDS);
        }
    }

    private void cancelPendingDeltaFlush() {
        if (pendingDeltaTask != null) {
            pendingDeltaTask.cancel(false);
            pendingDeltaTask = null;
        }
        dirtyDeltaSessionId = "";
        dirtyDeltaNeedsFullUpdate = false;
    }

    private void flushPendingDeltaNow() {
        String sid = dirtyDeltaSessionId;
        boolean fullUpdate = dirtyDeltaNeedsFullUpdate;
        if (pendingDeltaTask != null) {
            pendingDeltaTask.cancel(false);
            pendingDeltaTask = null;
        }
        dirtyDeltaSessionId = "";
        dirtyDeltaNeedsFullUpdate = false;

        if (sid == null || sid.length() == 0) {
            return;
        }
        SessionStreamState st = getOrCreateSessionState(sid);
        String msgId;
        String thinking;
        String text;
        List<Models.ChatMessage> periodicSaveCopy = null;
        long now = System.currentTimeMillis();
        boolean shouldPeriodicSave = !fullUpdate && (now - lastPeriodicSaveAtMs >= 1500L);
        synchronized (st) {
            if (st.currentAssistant == null) {
                return;
            }
            syncAssistantRawBuffers(st);
            msgId = st.currentAssistant.id;
            thinking = st.currentAssistant.thinkingText;
            text = st.currentAssistant.text;
            if (shouldPeriodicSave) {
                lastPeriodicSaveAtMs = now;
                periodicSaveCopy = copyMessages(st.messages);
            }
        }
        if (periodicSaveCopy != null && apiClient != null && apiClient.getStore() != null) {
            apiClient.getStore().savePreCopiedMessagesAsync(sid, periodicSaveCopy, false);
        }
        if (fullUpdate) {
            notifyMessagesUpdated(sid, st);
        } else {
            notifyStreamingTextDelta(sid, msgId, thinking, text);
        }
    }

    private SessionStreamState getOrCreateSessionState(String sessionId) {
        synchronized (sessions) {
            SessionStreamState st = sessions.get(sessionId);
            if (st == null) {
                st = new SessionStreamState();
                sessions.put(sessionId, st);
            }
            return st;
        }
    }

    private String extractPeerId(JSONObject obj) {
        JSONObject peer = obj.optJSONObject("peer");
        if (peer != null) {
            String id = optStr(peer, "id");
            if (id.length() > 0) {
                return id;
            }
        }
        String sid = optStr(obj, "sessionId");
        if (sid.length() > 0) {
            return sid;
        }
        String sk = optStr(obj, "sessionKey");
        if (sk.length() > 0) {
            int firstColon = sk.indexOf(':');
            if (firstColon >= 0 && firstColon + 1 < sk.length()) {
                int secondColon = sk.indexOf(':', firstColon + 1);
                String part1 = secondColon >= 0 ? sk.substring(firstColon + 1, secondColon) : sk.substring(firstColon + 1);
                if (part1.length() > 0) {
                    return part1;
                }
            }
        }
        return activeSessionId;
    }

    private static Models.ToolItem findToolByBlockId(List<Models.ToolItem> tools, String blockId) {
        if (blockId == null || blockId.length() == 0) {
            return null;
        }
        for (int i = tools.size() - 1; i >= 0; i--) {
            Models.ToolItem t = tools.get(i);
            if (blockId.equals(t.blockId)) {
                return t;
            }
        }
        return null;
    }

    private static String buildWebSocketUrl(String baseUrl) {
        String normalized = baseUrl != null ? baseUrl.trim() : "";
        if (normalized.startsWith("https://")) {
            normalized = "wss://" + normalized.substring("https://".length());
        } else if (normalized.startsWith("http://")) {
            normalized = "ws://" + normalized.substring("http://".length());
        } else if (!normalized.startsWith("wss://") && !normalized.startsWith("ws://")) {
            normalized = "wss://" + normalized;
        }
        while (normalized.endsWith("/")) {
            normalized = normalized.substring(0, normalized.length() - 1);
        }
        return normalized + "/ws/user-chat-bridge";
    }

    private String generateClientMessageId() {
        StringBuilder sb = new StringBuilder("cm_");
        sb.append(Long.toString(System.currentTimeMillis(), 36));
        sb.append('_');
        for (int i = 0; i < 6; i++) {
            sb.append(ID_CHARS.charAt(random.nextInt(ID_CHARS.length())));
        }
        return sb.toString();
    }

    // --- Main-thread Listener Notifications ---

    private void updateConnectionState(final ConnectionState newState, final String detail) {
        this.state = newState;
        this.statusDetail = detail != null ? detail : "";
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onConnectionStateChanged(newState, statusDetail);
                }
            });
        }
    }

    private void notifyTurnStatusChanged(final String sessionId, final String status, final String detail) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onTurnStatusChanged(sessionId, status != null ? status : "", detail != null ? detail : "");
                }
            });
        }
    }

    private void notifyMessagesUpdated(final String sessionId, SessionStreamState st) {
        notifyMessagesUpdated(sessionId, st, null);
    }

    private void notifyMessagesUpdated(final String sessionId, SessionStreamState st, final String completedPreview) {
        final Listener l = this.listener;
        if (l == null) {
            return;
        }
        final List<Models.ChatMessage> snapshot;
        final boolean streamingNow;
        synchronized (st) {
            snapshot = copyMessages(st.messages);
            streamingNow = st.streaming;
        }
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                l.onMessagesUpdated(sessionId, snapshot, streamingNow, completedPreview);
            }
        });
    }

    private void notifyStreamingTextDelta(final String sessionId, final String msgId, final String thinkingText, final String rawText) {
        final Listener l = this.listener;
        if (l == null) {
            return;
        }
        final String safeSid = sessionId != null ? sessionId : "";
        final String safeMsgId = msgId != null ? msgId : "";
        final String safeThinking = thinkingText != null ? thinkingText : "";
        final String safeRaw = rawText != null ? rawText : "";
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                l.onStreamingTextDelta(safeSid, safeMsgId, safeThinking, safeRaw);
            }
        });
    }

    private void notifyPermissionRequest(final String sessionId, final Models.PermissionRequestItem req) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onPermissionRequest(sessionId, req);
                }
            });
        }
    }

    private void notifyPermissionSettled(final String sessionId, final String requestId, final String behavior) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onPermissionSettled(sessionId, requestId, behavior);
                }
            });
        }
    }

    private void notifyErrorNotice(final String sessionId, final String title, final String message) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onErrorNotice(sessionId != null ? sessionId : "", title != null ? title : "", message != null ? message : "");
                }
            });
        }
    }

    private void notifyCostCharged(final String balanceAfter) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onCostCharged(balanceAfter != null ? balanceAfter : "");
                }
            });
        }
    }

    private void notifyNeedFullHistoryReload(final String sessionId) {
        final Listener l = this.listener;
        if (l != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    l.onNeedFullHistoryReload(sessionId);
                }
            });
        }
    }

    // --- Defensive Copies ---

    private static List<Models.ChatMessage> copyMessages(List<Models.ChatMessage> src) {
        List<Models.ChatMessage> out = new ArrayList<Models.ChatMessage>();
        if (src == null) {
            return out;
        }
        for (int i = 0; i < src.size(); i++) {
            Models.ChatMessage s = src.get(i);
            if (s == null) {
                continue;
            }
            Models.ChatMessage c = new Models.ChatMessage();
            c.id = s.id;
            c.localKey = (s.localKey != null && s.localKey.length() > 0) ? s.localKey : s.id;
            c.clientMessageId = s.clientMessageId;
            c.role = s.role;
            c.text = s.text;
            c.rawText = s.rawText;
            c.thinkingText = s.thinkingText;
            c.status = s.status;
            c.errorCode = s.errorCode;
            c.dispatchOutcome = s.dispatchOutcome;
            c.errorTitle = s.errorTitle;
            c.errorMessage = s.errorMessage;
            c.nextSuggestion = s.nextSuggestion;
            c.ts = s.ts;
            c.thinkingDurationMs = s.thinkingDurationMs;
            c.thinkingExpanded = s.thinkingExpanded;
            c.streaming = s.streaming;
            c.media = copyMediaList(s.media);
            c.tools = copyToolList(s.tools);
            c.optionGroups = copyOptionGroups(s.optionGroups);
            c.permission = copyPermission(s.permission);
            out.add(c);
        }
        return out;
    }

    private static List<Models.MediaAttachment> copyMediaList(List<Models.MediaAttachment> src) {
        List<Models.MediaAttachment> out = new ArrayList<Models.MediaAttachment>();
        if (src == null) {
            return out;
        }
        for (int i = 0; i < src.size(); i++) {
            Models.MediaAttachment s = src.get(i);
            if (s == null) {
                continue;
            }
            Models.MediaAttachment c = new Models.MediaAttachment();
            c.kind = s.kind;
            c.url = s.url;
            c.mimeType = s.mimeType;
            c.filename = s.filename;
            c.size = s.size;
            out.add(c);
        }
        return out;
    }

    private static List<Models.ToolItem> copyToolList(List<Models.ToolItem> src) {
        List<Models.ToolItem> out = new ArrayList<Models.ToolItem>();
        if (src == null) {
            return out;
        }
        for (int i = 0; i < src.size(); i++) {
            Models.ToolItem s = src.get(i);
            if (s == null) {
                continue;
            }
            Models.ToolItem c = new Models.ToolItem();
            c.blockId = s.blockId;
            c.toolName = s.toolName;
            c.summary = s.summary;
            c.inputPreview = s.inputPreview;
            c.output = s.output;
            c.preview = s.preview;
            c.isError = s.isError;
            c.running = s.running;
            c.durationMs = s.durationMs;
            out.add(c);
        }
        return out;
    }

    private static List<Models.OptionGroup> copyOptionGroups(List<Models.OptionGroup> src) {
        List<Models.OptionGroup> out = new ArrayList<Models.OptionGroup>();
        if (src == null) {
            return out;
        }
        for (int i = 0; i < src.size(); i++) {
            Models.OptionGroup g = src.get(i);
            if (g == null) {
                continue;
            }
            Models.OptionGroup cg = new Models.OptionGroup();
            cg.question = g.question;
            cg.multi = g.multi;
            if (g.options != null) {
                for (int j = 0; j < g.options.size(); j++) {
                    Models.OptionItem oi = g.options.get(j);
                    if (oi != null) {
                        cg.options.add(new Models.OptionItem(oi.label, oi.desc));
                    }
                }
            }
            out.add(cg);
        }
        return out;
    }

    private static Models.PermissionRequestItem copyPermission(Models.PermissionRequestItem s) {
        if (s == null) {
            return null;
        }
        Models.PermissionRequestItem c = new Models.PermissionRequestItem();
        c.requestId = s.requestId;
        c.peerId = s.peerId;
        c.toolName = s.toolName;
        c.inputPreview = s.inputPreview;
        c.computerReason = s.computerReason;
        c.expiresAt = s.expiresAt;
        c.approvalInvalid = s.approvalInvalid;
        c.behavior = s.behavior;
        c.settledReason = s.settledReason;
        c.isAskUserQuestion = s.isAskUserQuestion;
        c.settled = s.settled;
        c.serverSettled = s.serverSettled;
        c.questions = copyOptionGroups(s.questions);
        if (s.selectedAnswers != null) {
            c.selectedAnswers.putAll(s.selectedAnswers);
        }
        return c;
    }

    private static String optStr(JSONObject o, String key) {
        if (o == null || key == null || o.isNull(key)) {
            return "";
        }
        Object v = o.opt(key);
        if (v == null || v == JSONObject.NULL) {
            return "";
        }
        return String.valueOf(v);
    }

    private static String truncate(String s, int maxLen) {
        if (s == null) {
            return "";
        }
        if (s.length() <= maxLen) {
            return s;
        }
        return s.substring(0, maxLen) + "...";
    }

    private static final class PendingFrame {
        final String sessionId;
        final String clientMessageId;
        final String rawJson;

        PendingFrame(String sessionId, String clientMessageId, String rawJson) {
            this.sessionId = sessionId != null ? sessionId : "";
            this.clientMessageId = clientMessageId != null ? clientMessageId : "";
            this.rawJson = rawJson != null ? rawJson : "";
        }
    }

    private static final class SessionStreamState {
        final List<Models.ChatMessage> messages = new ArrayList<Models.ChatMessage>();
        final StringBuilder rawAssistantText = new StringBuilder();
        final StringBuilder rawThinkingText = new StringBuilder();
        final Map<String, StringBuilder> partialToolJson = new HashMap<String, StringBuilder>();
        boolean streaming = false;
        String agentId = "main";
        String inFlightClientMessageId = "";
        String lastTurnClientMessageId = "";
        String lastReconcileKey = "";
        long lastFrameSeq = 0L;
        long thinkingStartAtMs = 0L;
        Models.ChatMessage currentAssistant = null;
    }
}
