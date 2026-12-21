package com.clarvy.android.net;

import android.os.Handler;
import android.os.Looper;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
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
        void onMessagesUpdated(String sessionId, List<Models.ChatMessage> messages, boolean streaming);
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
    private static final long STREAM_THROTTLE_MS = 50L;
    private static final String ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

    private final ClarvyApiClient apiClient;
    private final Handler mainHandler;
    private final ScheduledExecutorService executor;
    private final Random random = new Random();

    private final Map<String, SessionStreamState> sessions = new HashMap<String, SessionStreamState>();
    private final Deque<String> pendingFrames = new ArrayDeque<String>();

    private volatile Listener listener;
    private volatile ConnectionState state = ConnectionState.DISCONNECTED;
    private volatile String statusDetail = "未连接";
    private volatile long lastPingRttMs = 0L;

    private String activeSessionId = "";
    private ClarvyWebSocket activeSocket = null;
    private boolean userDisconnected = true;
    private int reconnectAttempt = 0;
    private int pingCounter = 0;
    private long pingSentAtMs = 0L;
    private int lastPingId = 0;
    private long lastInboundAtMs = 0L;

    private ScheduledFuture<?> pingTask;
    private ScheduledFuture<?> watchdogTask;
    private ScheduledFuture<?> reconnectTask;
    private ScheduledFuture<?> pendingDeltaTask;
    private String dirtyDeltaSessionId = "";
    private boolean dirtyDeltaNeedsFullUpdate = false;

    public ChatStreamController(ClarvyApiClient apiClient) {
        this.apiClient = apiClient;
        this.mainHandler = new Handler(Looper.getMainLooper());
        this.executor = Executors.newSingleThreadScheduledExecutor();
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
        executor.execute(new Runnable() {
            @Override
            public void run() {
                userDisconnected = true;
                cancelTimers();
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
                if (!st.streaming && copiedInitial != null) {
                    st.messages.clear();
                    st.messages.addAll(copiedInitial);
                } else if (st.messages.isEmpty() && copiedInitial != null) {
                    st.messages.addAll(copiedInitial);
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
                if (safeSessionId.length() == 0) {
                    return;
                }
                activeSessionId = safeSessionId;
                SessionStreamState st = getOrCreateSessionState(safeSessionId);

                Models.ChatMessage userMsg = new Models.ChatMessage();
                userMsg.id = clientMessageId;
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

                cancelPendingDeltaFlush();
                notifyMessagesUpdated(safeSessionId, st);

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

                    frame.put("agentId", "main");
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

                    sendOrQueueFrame(frame.toString());
                } catch (Exception e) {
                    notifyErrorNotice(safeSessionId, "发送失败", HumanCopy.friendlyError(0, "SEND_FAILED", e.getMessage()));
                }
            }
        });

        return clientMessageId;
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
                    frame.put("agentId", "main");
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
                for (int i = st.messages.size() - 1; i >= 0; i--) {
                    Models.ChatMessage m = st.messages.get(i);
                    if (m.permission != null && requestId.equals(m.permission.requestId)) {
                        m.permission.settled = true;
                        m.permission.behavior = behavior;
                        if (answersCopy != null && !answersCopy.isEmpty()) {
                            m.permission.selectedAnswers.clear();
                            m.permission.selectedAnswers.putAll(answersCopy);
                        }
                        break;
                    }
                }
                syncAssistantRawBuffers(st);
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
                    frame.put("agentId", "main");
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
            boolean refreshed = apiClient.refreshTokenBlocking();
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
            boolean refreshed = apiClient.refreshTokenBlocking();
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
                    try {
                        pingCounter++;
                        lastPingId = pingCounter;
                        pingSentAtMs = System.currentTimeMillis();
                        JSONObject ping = new JSONObject();
                        ping.put("type", "ping");
                        ping.put("id", lastPingId);
                        ws.sendText(ping.toString());
                    } catch (Exception ignored) {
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
                        ws.cancel();
                        handleSocketFailure(0, "timeout");
                    }
                }
            }
        }, WATCHDOG_INTERVAL_MS, WATCHDOG_INTERVAL_MS, TimeUnit.MILLISECONDS);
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
        p.put("agentId", "main");
        p.put("inFlight", st.streaming);
        p.put("lastFrameSeq", st.lastFrameSeq);
        if (st.streaming && st.inFlightClientMessageId.length() > 0) {
            p.put("inFlightClientMessageId", st.inFlightClientMessageId);
        }
        return p;
    }

    private void sendOrQueueFrame(String json) {
        ClarvyWebSocket ws = activeSocket;
        if (state == ConnectionState.READY && ws != null && ws.isOpen()) {
            boolean sent = ws.sendText(json);
            if (!sent) {
                pendingFrames.addLast(json);
            }
        } else {
            pendingFrames.addLast(json);
            if (!userDisconnected && state == ConnectionState.DISCONNECTED) {
                openSocketInternal(false);
            }
        }
    }

    private void flushPendingFrames() {
        ClarvyWebSocket ws = activeSocket;
        if (ws == null || !ws.isOpen()) {
            return;
        }
        while (!pendingFrames.isEmpty()) {
            String frame = pendingFrames.peekFirst();
            if (ws.sendText(frame)) {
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
                int id = obj.optInt("id", -1);
                if (pingSentAtMs > 0L && (id == lastPingId || id < 0)) {
                    lastPingRttMs = Math.max(1L, System.currentTimeMillis() - pingSentAtMs);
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

            if ("outbound.resume_failed".equals(type)) {
                if (sessionId.length() > 0) {
                    SessionStreamState st = getOrCreateSessionState(sessionId);
                    st.streaming = false;
                    st.inFlightClientMessageId = "";
                    syncAssistantRawBuffers(st);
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
            for (int i = st.messages.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = st.messages.get(i);
                if (cmId.equals(m.clientMessageId)) {
                    m.status = "sent";
                    break;
                }
            }
            syncAssistantRawBuffers(st);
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

        if (frameSeq > 0L) {
            if (frameSeq <= st.lastFrameSeq) {
                if (!isFinal || !st.streaming) {
                    return;
                }
            } else {
                st.lastFrameSeq = frameSeq;
            }
        }

        JSONArray blocks = obj.optJSONArray("blocks");
        JSONObject meta = obj.optJSONObject("meta");
        String reconcile = meta != null ? optStr(meta, "reconcile") : "";

        // Reconcile shortcut: turn completed while disconnected -> reload full history, do not create empty bubble
        if (isFinal && "turn_completed".equals(reconcile) && (blocks == null || blocks.length() == 0)) {
            cancelPendingDeltaFlush();
            st.streaming = false;
            st.inFlightClientMessageId = "";
            st.currentAssistant = null;
            st.rawAssistantText.setLength(0);
            st.rawThinkingText.setLength(0);
            st.thinkingStartAtMs = 0L;
            notifyTurnStatusChanged(sessionId, "", "");
            notifyMessagesUpdated(sessionId, st);
            notifyNeedFullHistoryReload(sessionId);
            return;
        }

        long frameTs = obj.optLong("ts", System.currentTimeMillis());
        String clientMessageId = optStr(obj, "clientMessageId");

        boolean structuralChange = false;
        boolean hasTextOrThinkingDelta = false;
        boolean hasToolTailDelta = false;

        if (blocks != null && blocks.length() > 0) {
            boolean createdNewAssistant = (st.currentAssistant == null);
            Models.ChatMessage assistant = ensureCurrentAssistant(st, frameTs, clientMessageId);
            assistant.streaming = !isFinal;
            st.streaming = !isFinal;
            if (createdNewAssistant) {
                structuralChange = true;
            }

            for (int i = 0; i < blocks.length(); i++) {
                JSONObject b = blocks.optJSONObject(i);
                if (b == null) {
                    continue;
                }
                String kind = optStr(b, "kind");
                String msgId = optStr(b, "messageId");
                if (msgId.length() > 0 && assistant.id.startsWith("asst_")) {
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
                    if (delta.length() > 0) {
                        if (assistant.thinkingExpanded && st.thinkingStartAtMs > 0L) {
                            assistant.thinkingExpanded = false;
                        }
                        st.rawAssistantText.append(delta);
                        hasTextOrThinkingDelta = true;
                    }
                } else if ("tool_use".equals(kind)) {
                    handleToolUseBlock(st, assistant, b);
                    structuralChange = true;
                } else if ("tool_result".equals(kind)) {
                    handleToolResultBlock(assistant, b);
                    structuralChange = true;
                } else if ("tool_output_tail".equals(kind)) {
                    handleToolOutputTailBlock(assistant, b);
                    hasToolTailDelta = true;
                } else if ("plan".equals(kind)) {
                    handlePlanBlock(assistant, b);
                    structuralChange = true;
                } else if ("delegate_progress".equals(kind)) {
                    handleDelegateProgressBlock(assistant, b);
                    structuralChange = true;
                }
            }
        }

        if (isFinal) {
            finalizeTurn(sessionId, st, clientMessageId);
        } else if (structuralChange) {
            syncAssistantRawBuffers(st);
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        } else if (hasToolTailDelta) {
            scheduleDeltaFlush(sessionId, true);
        } else if (hasTextOrThinkingDelta) {
            scheduleDeltaFlush(sessionId, false);
        }
    }

    private void handleToolUseBlock(SessionStreamState st, Models.ChatMessage assistant, JSONObject b) {
        String blockId = optStr(b, "blockId");
        String toolName = optStr(b, "toolName");
        String summary = optStr(b, "summary");
        String inputPreview = optStr(b, "inputPreview");
        boolean partial = b.optBoolean("partial", false);

        Models.ToolItem tool = findToolByBlockId(assistant.tools, blockId);
        if (tool == null) {
            tool = new Models.ToolItem();
            tool.blockId = blockId.length() > 0 ? blockId : ("tool_" + assistant.tools.size());
            tool.running = true;
            assistant.tools.add(tool);
        }
        if (toolName.length() > 0) {
            tool.toolName = toolName;
        }
        if (summary.length() > 0) {
            tool.summary = summary;
        }
        if (partial) {
            String delta = optStr(b, "partialJsonDelta");
            if (delta.length() > 0) {
                StringBuilder buf = st.partialToolJson.get(tool.blockId);
                if (buf == null) {
                    buf = new StringBuilder();
                    st.partialToolJson.put(tool.blockId, buf);
                }
                buf.append(delta);
                if (tool.inputPreview.length() == 0) {
                    tool.inputPreview = truncate(buf.toString(), 400);
                }
            }
        } else {
            if (inputPreview.length() > 0) {
                tool.inputPreview = inputPreview;
            } else if (!b.isNull("inputJson")) {
                Object ij = b.opt("inputJson");
                if (ij != null) {
                    tool.inputPreview = truncate(ij.toString(), 400);
                }
            }
        }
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
            tool.output = output;
        }
        String preview = optStr(b, "preview");
        if (preview.length() > 0) {
            tool.preview = preview;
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
        // Replace rather than append
        tool.output = truncatedHead ? ("...(已截断前文)\n" + tail) : tail;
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
        tool.output = sb.toString();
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
        boolean exists = false;
        for (int i = st.messages.size() - 1; i >= 0; i--) {
            Models.ChatMessage m = st.messages.get(i);
            if (m.permission != null && req.requestId.equals(m.permission.requestId)) {
                exists = true;
                break;
            }
        }
        if (!exists) {
            Models.ChatMessage permMsg = new Models.ChatMessage();
            permMsg.id = "perm_" + req.requestId;
            permMsg.role = "permission";
            permMsg.ts = System.currentTimeMillis();
            permMsg.permission = req;
            st.messages.add(permMsg);
            syncAssistantRawBuffers(st);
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
            for (int i = st.messages.size() - 1; i >= 0; i--) {
                Models.ChatMessage m = st.messages.get(i);
                if (m.permission != null && requestId.equals(m.permission.requestId)) {
                    m.permission.settled = true;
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
            cancelPendingDeltaFlush();
            notifyMessagesUpdated(sessionId, st);
        }
        notifyPermissionSettled(sessionId, requestId, behavior);
    }

    private void handleOutboundError(String sessionId, JSONObject obj, boolean legacyFrame) {
        String code = optStr(obj, "code");
        String rawMessage = optStr(obj, "message");
        String title = "操作未能完成";

        JSONObject userError = obj.optJSONObject("userError");
        if (userError != null) {
            String uc = optStr(userError, "code");
            String ut = optStr(userError, "title");
            String um = optStr(userError, "message");
            if (uc.length() > 0) {
                code = uc;
            }
            if (ut.length() > 0) {
                title = ut;
            }
            if (um.length() > 0) {
                rawMessage = um;
            }
        }
        String friendlyMsg = HumanCopy.friendlyError(0, code, rawMessage);
        if (title.length() == 0 || "请求异常".equals(title)) {
            title = "操作未能完成";
        }

        if (sessionId.length() > 0) {
            SessionStreamState st = getOrCreateSessionState(sessionId);
            String cmId = optStr(obj, "clientMessageId");
            Models.ChatMessage assistant = ensureCurrentAssistant(st, System.currentTimeMillis(), cmId);
            assistant.errorCode = code;
            assistant.errorTitle = title;
            assistant.errorMessage = friendlyMsg;
            if (legacyFrame) {
                // Legacy bridge error may not be followed by outbound.message isFinal:true
                finalizeTurn(sessionId, st, cmId);
            } else {
                // Standard outbound.error has isFinal:false and will be followed by outbound.message isFinal:true
                syncAssistantRawBuffers(st);
                cancelPendingDeltaFlush();
                notifyMessagesUpdated(sessionId, st);
            }
        }
        notifyErrorNotice(sessionId, title, friendlyMsg);
    }

    private void finalizeTurn(String sessionId, SessionStreamState st, String clientMessageId) {
        cancelPendingDeltaFlush();
        st.streaming = false;
        String targetCmId = clientMessageId.length() > 0 ? clientMessageId : st.inFlightClientMessageId;
        st.inFlightClientMessageId = "";
        st.thinkingStartAtMs = 0L;
        st.partialToolJson.clear();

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
                    m.status = "replied";
                    break;
                }
            }
        }

        apiClient.getStore().saveCachedMessagesAsync(sessionId, st.messages, true);
        notifyTurnStatusChanged(sessionId, "", "");
        notifyMessagesUpdated(sessionId, st);
    }

    private Models.ChatMessage ensureCurrentAssistant(SessionStreamState st, long ts, String clientMessageId) {
        if (st.currentAssistant != null) {
            return st.currentAssistant;
        }
        Models.ChatMessage msg = new Models.ChatMessage();
        msg.id = "asst_" + System.currentTimeMillis();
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
        if (st.currentAssistant == null) {
            return;
        }
        syncAssistantRawBuffers(st);
        if (fullUpdate) {
            notifyMessagesUpdated(sid, st);
        } else {
            notifyStreamingTextDelta(sid, st.currentAssistant.id, st.currentAssistant.thinkingText, st.currentAssistant.text);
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
            String[] parts = sk.split(":");
            if (parts.length >= 2 && parts[1].length() > 0) {
                return parts[1];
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
        final Listener l = this.listener;
        if (l == null) {
            return;
        }
        final List<Models.ChatMessage> snapshot = copyMessages(st.messages);
        final boolean streamingNow = st.streaming;
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                l.onMessagesUpdated(sessionId, snapshot, streamingNow);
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
            c.clientMessageId = s.clientMessageId;
            c.role = s.role;
            c.text = s.text;
            c.thinkingText = s.thinkingText;
            c.status = s.status;
            c.errorCode = s.errorCode;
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
        c.behavior = s.behavior;
        c.settledReason = s.settledReason;
        c.isAskUserQuestion = s.isAskUserQuestion;
        c.settled = s.settled;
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

    private static final class SessionStreamState {
        final List<Models.ChatMessage> messages = new ArrayList<Models.ChatMessage>();
        final StringBuilder rawAssistantText = new StringBuilder();
        final StringBuilder rawThinkingText = new StringBuilder();
        final Map<String, StringBuilder> partialToolJson = new HashMap<String, StringBuilder>();
        boolean streaming = false;
        String inFlightClientMessageId = "";
        long lastFrameSeq = 0L;
        long thinkingStartAtMs = 0L;
        Models.ChatMessage currentAssistant = null;
    }
}
