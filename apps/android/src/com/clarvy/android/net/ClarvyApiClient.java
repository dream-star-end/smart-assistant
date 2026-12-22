package com.clarvy.android.net;

import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.storage.ClarvyStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.Charset;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class ClarvyApiClient {

    public interface Callback<T> {
        void onSuccess(T data);
        void onError(int statusCode, String code, String message);
    }

    public interface AuthExpiredListener {
        void onAuthExpired(String reason);
    }

    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final int UPLOAD_TIMEOUT_MS = 120000;
    private static final int MAX_MEDIA_DOWNLOAD_BYTES = 20 * 1024 * 1024;

    private final ClarvyStore store;
    private final ExecutorService executor;
    private final Handler mainHandler;
    private final Object refreshLock = new Object();

    private volatile AuthExpiredListener authExpiredListener;

    public ClarvyApiClient(ClarvyStore store) {
        this.store = store;
        this.executor = Executors.newFixedThreadPool(4);
        this.mainHandler = new Handler(Looper.getMainLooper());
    }

    public void setAuthExpiredListener(AuthExpiredListener listener) {
        this.authExpiredListener = listener;
    }

    public ClarvyStore getStore() {
        return store;
    }

    public String getBaseUrl() {
        return store.getBaseUrl();
    }

    public String normalizeOrigin(String raw) {
        if (raw == null) {
            return ClarvyStore.DEFAULT_BASE_URL;
        }
        String trimmed = raw.trim();
        if (trimmed.length() == 0) {
            return ClarvyStore.DEFAULT_BASE_URL;
        }
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            trimmed = "https://" + trimmed;
        }
        while (trimmed.endsWith("/") && trimmed.length() > "https://".length()) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed;
    }

    public void checkHealth(final String baseUrl, final Callback<Models.HealthResult> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String origin = normalizeOrigin(baseUrl);
                long start = System.currentTimeMillis();
                try {
                    HttpResp resp = executeRaw("GET", origin + "/healthz", null, null, false, READ_TIMEOUT_MS);
                    if (resp.statusCode == 404) {
                        resp = executeRaw("GET", origin + "/api/healthz", null, null, false, READ_TIMEOUT_MS);
                    }
                    long latency = Math.max(1L, System.currentTimeMillis() - start);
                    Models.HealthResult result = new Models.HealthResult();
                    result.ok = resp.statusCode >= 200 && resp.statusCode < 300;
                    result.latencyMs = latency;
                    result.detail = result.ok ? "服务可用" : "暂时无法连接";
                    postSuccess(cb, result);
                } catch (Exception e) {
                    long latency = Math.max(1L, System.currentTimeMillis() - start);
                    Models.HealthResult result = new Models.HealthResult();
                    result.ok = false;
                    result.latencyMs = latency;
                    result.detail = safeExceptionMessage(e);
                    postSuccess(cb, result);
                }
            }
        });
    }

    public void fetchPublicConfig(final String baseUrl, final Callback<Models.PublicConfig> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String origin = normalizeOrigin(baseUrl);
                try {
                    HttpResp resp = executeRaw("GET", origin + "/api/public/config", null, null, false, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.PublicConfig cfg = new Models.PublicConfig();
                        cfg.turnstileBypass = o.optBoolean("turnstile_bypass", false);
                        cfg.allowRegistration = o.optBoolean("allow_registration", false);
                        cfg.featureAssistantMode = o.optBoolean("feature_assistant_mode", false);
                        cfg.featureSessionGoals = o.optBoolean("feature_session_goals", false);
                        postSuccess(cb, cfg);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void loginWithPassword(final String baseUrl, final String email, final String password, final Callback<Models.UserProfile> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String origin = normalizeOrigin(baseUrl);
                try {
                    JSONObject body = new JSONObject();
                    body.put("email", email != null ? email.trim() : "");
                    body.put("password", password != null ? password : "");
                    body.put("turnstile_token", "bypass-native");
                    body.put("remember", true);

                    HttpResp resp = executeRaw("POST", origin + "/api/auth/login", null, body.toString().getBytes(UTF8), false, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.AuthTokens tokens = new Models.AuthTokens();
                        tokens.accessToken = optStr(o, "access_token");
                        tokens.refreshToken = optStr(o, "refresh_token");
                        tokens.accessExp = o.optLong("access_exp", 0L);
                        tokens.refreshExp = o.optLong("refresh_exp", 0L);

                        Models.UserProfile user = parseUserProfile(o.optJSONObject("user"));
                        store.setBaseUrl(origin);
                        store.saveTokens(tokens);
                        store.saveUser(user);
                        postSuccess(cb, user);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public static final String NATIVE_AUTH_REDIRECT_URI = "openclaude://auth/callback";

    public static String generatePkceVerifier() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    public static String computePkceS256(String verifier) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest((verifier != null ? verifier : "").getBytes(UTF8));
            return Base64.encodeToString(digest, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
        } catch (Exception e) {
            return "";
        }
    }

    public static String generateOAuthState() {
        byte[] bytes = new byte[18];
        new SecureRandom().nextBytes(bytes);
        return "nat_" + Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP);
    }

    public String buildBrowserAuthorizeUrl(String baseUrl, String codeChallenge, String state) {
        String origin = normalizeOrigin(baseUrl);
        try {
            return origin + "/auth/native/authorize?client_mode=native"
                    + "&code_challenge=" + URLEncoder.encode(codeChallenge, "UTF-8")
                    + "&code_challenge_method=S256"
                    + "&redirect_uri=" + URLEncoder.encode(NATIVE_AUTH_REDIRECT_URI, "UTF-8")
                    + "&state=" + URLEncoder.encode(state, "UTF-8");
        } catch (Exception e) {
            return origin + "/auth/native/authorize";
        }
    }

    public void exchangeOAuthCode(final String baseUrl,
                                  final String code,
                                  final String codeVerifier,
                                  final String redirectUri,
                                  final Callback<Models.UserProfile> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String origin = normalizeOrigin(baseUrl);
                try {
                    JSONObject body = new JSONObject();
                    body.put("code", code != null ? code.trim() : "");
                    body.put("code_verifier", codeVerifier != null ? codeVerifier.trim() : "");
                    body.put("redirect_uri", (redirectUri != null && redirectUri.trim().length() > 0)
                            ? redirectUri.trim() : NATIVE_AUTH_REDIRECT_URI);

                    HttpResp resp = executeRaw("POST", origin + "/api/auth/oauth/exchange", null,
                            body.toString().getBytes(UTF8), false, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.AuthTokens tokens = new Models.AuthTokens();
                        tokens.accessToken = optStr(o, "access_token");
                        tokens.refreshToken = optStr(o, "refresh_token");
                        tokens.accessExp = o.optLong("access_exp", 0L);
                        tokens.refreshExp = o.optLong("refresh_exp", 0L);

                        Models.UserProfile user = parseUserProfile(o.optJSONObject("user"));
                        store.setBaseUrl(origin);
                        store.saveTokens(tokens);
                        store.saveUser(user);
                        postSuccess(cb, user);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void loginWithToken(final String baseUrl, final String token, final Callback<Models.UserProfile> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                String origin = normalizeOrigin(baseUrl);
                String trimmedToken = token != null ? token.trim() : "";
                if (trimmedToken.length() == 0) {
                    postError(cb, 400, "EMPTY_TOKEN", HumanCopy.friendlyError(400, "EMPTY_TOKEN", ""));
                    return;
                }
                try {
                    Map<String, String> headers = new HashMap<String, String>();
                    headers.put("Authorization", "Bearer " + trimmedToken);
                    HttpResp resp = executeRaw("GET", origin + "/api/me", headers, null, false, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.UserProfile user = parseUserProfile(o.optJSONObject("user"));
                        store.setBaseUrl(origin);
                        store.saveManualToken(trimmedToken);
                        store.saveUser(user);
                        postSuccess(cb, user);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void fetchMe(final Callback<Models.UserProfile> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/me", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.UserProfile user = parseUserProfile(o.optJSONObject("user"));
                        store.saveUser(user);
                        postSuccess(cb, user);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public boolean refreshTokenBlocking() {
        return refreshTokenBlockingInternal(null);
    }

    private boolean refreshTokenBlockingInternal(String failedAccessToken) {
        synchronized (refreshLock) {
            String currentAccess = store.getAccessToken();
            if (failedAccessToken != null && failedAccessToken.length() > 0
                    && currentAccess.length() > 0 && !currentAccess.equals(failedAccessToken)) {
                // Another thread already refreshed the token
                return true;
            }

            String refreshToken = store.getRefreshToken();
            if (refreshToken.length() == 0) {
                return false;
            }

            try {
                String origin = getBaseUrl();
                Map<String, String> headers = new HashMap<String, String>();
                headers.put("X-OpenClaude-Refresh-Token", refreshToken);

                JSONObject body = new JSONObject();
                body.put("refresh_token", refreshToken);
                body.put("client_mode", "native");

                HttpResp resp = executeRaw("POST", origin + "/api/auth/refresh", headers, body.toString().getBytes(UTF8), false, READ_TIMEOUT_MS);
                if (resp.is2xx()) {
                    JSONObject o = new JSONObject(resp.body);
                    Models.AuthTokens tokens = new Models.AuthTokens();
                    tokens.accessToken = optStr(o, "access_token");
                    String newRefresh = optStr(o, "refresh_token");
                    tokens.refreshToken = newRefresh.length() > 0 ? newRefresh : refreshToken;
                    tokens.accessExp = o.optLong("access_exp", 0L);
                    tokens.refreshExp = o.optLong("refresh_exp", 0L);
                    if (tokens.accessToken.length() > 0) {
                        store.saveTokens(tokens);
                        return true;
                    }
                    return false;
                }

                if (resp.statusCode == 401) {
                    ParsedError err = parseError(resp);
                    if ("REFRESH_RACE".equalsIgnoreCase(err.code)) {
                        // Do NOT clear auth on REFRESH_RACE (45s grace period)
                        try {
                            Thread.sleep(250L);
                        } catch (InterruptedException ignored) {
                        }
                        String afterAccess = store.getAccessToken();
                        return failedAccessToken != null
                                && afterAccess.length() > 0
                                && !afterAccess.equals(failedAccessToken);
                    }
                    if ("INVALID_REFRESH".equalsIgnoreCase(err.code) || err.code.length() == 0 || resp.statusCode == 401) {
                        store.clearAuth();
                        notifyAuthExpired(err.message.length() > 0 ? err.message : HumanCopy.friendlyError(401, "INVALID_REFRESH", ""));
                    }
                    return false;
                }
                return false;
            } catch (Exception e) {
                return false;
            }
        }
    }

    public void logout(final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String refreshToken = store.getRefreshToken();
                    if (refreshToken.length() > 0) {
                        Map<String, String> headers = new HashMap<String, String>();
                        headers.put("X-OpenClaude-Refresh-Token", refreshToken);
                        JSONObject body = new JSONObject();
                        body.put("refresh_token", refreshToken);
                        executeRaw("POST", getBaseUrl() + "/api/auth/logout", headers, body.toString().getBytes(UTF8), false, READ_TIMEOUT_MS);
                    }
                } catch (Exception ignored) {
                } finally {
                    store.clearAuth();
                }
                postSuccess(cb, Boolean.TRUE);
            }
        });
    }

    public void createWebSession(final Callback<Models.WebSessionCookies> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Map<String, String> extraHeaders = new HashMap<String, String>();
                    String rt = store.getRefreshToken();
                    if (rt.length() > 0) {
                        extraHeaders.put("X-OpenClaude-Refresh-Token", rt);
                    }
                    HttpResp resp = executeAuthed("POST", "/api/auth/native/web-session", extraHeaders, "{}".getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        Models.WebSessionCookies result = new Models.WebSessionCookies();
                        result.ok = true;
                        result.setCookies.addAll(resp.setCookies);
                        postSuccess(cb, result);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listSessions(final int limit, final Callback<List<Models.SessionMeta>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/list?limit=" + (limit > 0 ? limit : 50);
                    HttpResp resp = executeAuthed("GET", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        List<Models.SessionMeta> list = parseSessionList(o.optJSONArray("sessions"));
                        store.saveCachedSessions(list);
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listSessionsPage(final int limit, final long beforeCursor, final Callback<Models.SessionPage> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    int safeLimit = limit > 0 ? limit : 50;
                    StringBuilder path = new StringBuilder("/api/sessions/list?limit=").append(safeLimit);
                    if (beforeCursor > 0L) {
                        path.append("&before=").append(beforeCursor);
                    }
                    HttpResp resp = executeAuthed("GET", path.toString(), null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.SessionPage page = new Models.SessionPage();
                        page.sessions = parseSessionList(o.optJSONArray("sessions"));
                        long nextCursor = o.optLong("nextCursor", 0L);
                        if (nextCursor <= 0L) {
                            nextCursor = o.optLong("next_cursor", 0L);
                        }
                        boolean hasMore = nextCursor > 0L || o.optBoolean("hasMore", o.optBoolean("has_more", false));
                        if (hasMore && nextCursor <= 0L && !page.sessions.isEmpty()) {
                            Models.SessionMeta last = page.sessions.get(page.sessions.size() - 1);
                            long fallback = last.lastAt > 0L ? last.lastAt : (last.updatedAt > 0L ? last.updatedAt : last.createdAt);
                            if (fallback > 0L) {
                                nextCursor = fallback;
                            } else {
                                hasMore = false;
                            }
                        }
                        page.nextCursor = nextCursor;
                        page.hasMore = hasMore;
                        if (beforeCursor <= 0L) {
                            store.saveCachedSessions(page.sessions);
                        }
                        postSuccess(cb, page);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void searchSessions(final String query, final Callback<List<Models.SessionMeta>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String q = query != null ? query.trim() : "";
                    String path = "/api/sessions/search?q=" + urlEncode(q) + "&limit=30";
                    HttpResp resp = executeAuthed("GET", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("sessions");
                        if (arr == null) {
                            arr = o.optJSONArray("results");
                        }
                        if (arr == null) {
                            arr = o.optJSONArray("hits");
                        }
                        List<Models.SessionMeta> list = parseSessionList(arr);
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void fetchSessionMessages(final String sessionId, final Callback<List<Models.ChatMessage>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId);
                    HttpResp resp = executeAuthed("GET", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        List<Models.ChatMessage> list = parseAndMergeHistoryMessages(o.optJSONArray("messages"), sessionId);
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void fetchLiveUnits(final String sessionId, final Callback<List<Models.ChatMessage>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId) + "/live-frames?view=units&n=20";
                    HttpResp resp = executeAuthed("GET", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        List<Models.ChatMessage> list = parseLiveUnits(o);
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void fetchLiveUnitsDetail(final String sessionId, final Callback<Models.LiveUnitsResult> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId) + "/live-frames?view=units&n=20";
                    HttpResp resp = executeAuthed("GET", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.LiveUnitsResult result = new Models.LiveUnitsResult();
                        result.messages = parseLiveUnits(o);
                        result.openDispatch = o.optBoolean("openDispatch", false);
                        JSONObject resume = o.optJSONObject("resume");
                        if (resume != null) {
                            long seq = resume.optLong("frameSeq", 0L);
                            if (seq <= 0L) {
                                seq = resume.optLong("lastFrameSeq", 0L);
                            }
                            result.resumeFrameSeq = seq;
                        }
                        if (result.resumeFrameSeq <= 0L) {
                            long topSeq = o.optLong("resumeFrameSeq", 0L);
                            if (topSeq <= 0L) {
                                topSeq = o.optLong("frameSeq", 0L);
                            }
                            result.resumeFrameSeq = topSeq;
                        }
                        postSuccess(cb, result);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void signMediaUrl(final String path, final Callback<String> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (path == null || path.trim().length() == 0) {
                    postError(cb, 400, "EMPTY_PATH", HumanCopy.friendlyError(400, "EMPTY_PATH", ""));
                    return;
                }
                String trimmed = path.trim();
                try {
                    JSONObject body = new JSONObject();
                    JSONArray paths = new JSONArray();
                    paths.put(trimmed);
                    body.put("paths", paths);

                    HttpResp resp = executeAuthed("POST", "/api/media-sign", null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        String signed = "";
                        JSONObject urlsObj = o.optJSONObject("urls");
                        if (urlsObj != null) {
                            signed = optStr(urlsObj, trimmed);
                            if (signed.length() == 0) {
                                Iterator<String> keys = urlsObj.keys();
                                while (keys.hasNext()) {
                                    String k = keys.next();
                                    String v = optStr(urlsObj, k);
                                    if (v.length() > 0) {
                                        signed = v;
                                        break;
                                    }
                                }
                            }
                        }
                        if (signed.length() == 0) {
                            signed = optStr(o, "url");
                        }
                        if (signed.length() == 0) {
                            postError(cb, resp.statusCode, "MEDIA_SIGN_FAILED", HumanCopy.friendlyError(resp.statusCode, "MEDIA_SIGN_FAILED", ""));
                            return;
                        }
                        String absoluteUrl = resolveAbsoluteUrl(signed);
                        postSuccess(cb, absoluteUrl);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public byte[] fetchBytesAuthenticated(String urlOrPath) {
        if (urlOrPath == null || urlOrPath.trim().length() == 0) {
            return null;
        }
        String trimmed = urlOrPath.trim();
        String fullUrl;
        boolean attachAuth;
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            fullUrl = trimmed;
            attachAuth = isSameOriginAsBase(trimmed);
        } else {
            String rel = trimmed.startsWith("/") ? trimmed : ("/" + trimmed);
            fullUrl = getBaseUrl() + rel;
            attachAuth = true;
        }

        try {
            String usedToken = attachAuth ? store.getAccessToken() : "";
            BytesResp resp = executeRawBytes(fullUrl, attachAuth, READ_TIMEOUT_MS);
            if (resp.statusCode == 401 && attachAuth && store.getRefreshToken().length() > 0) {
                boolean refreshed = refreshTokenBlockingInternal(usedToken);
                if (refreshed) {
                    resp = executeRawBytes(fullUrl, true, READ_TIMEOUT_MS);
                }
            }
            if (resp.statusCode >= 200 && resp.statusCode < 300) {
                return resp.bytes;
            }
            return null;
        } catch (Exception e) {
            return null;
        }
    }

    public void createSession(final String sessionId, final String title, final String modelId, final String projectId, final Callback<Boolean> cb) {
        createSession(sessionId, "main", title, modelId, projectId, cb);
    }

    public void createSession(final String sessionId, final String agentId, final String title, final String modelId, final String projectId, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    long now = System.currentTimeMillis();
                    String resolvedAgent = (agentId != null && agentId.trim().length() > 0) ? agentId.trim() : "main";
                    JSONObject body = new JSONObject();
                    body.put("agentId", resolvedAgent);
                    if (title != null && title.length() > 0) {
                        body.put("title", title);
                    }
                    if (modelId != null && modelId.length() > 0) {
                        body.put("modelId", modelId);
                    }
                    if (projectId != null && projectId.length() > 0) {
                        body.put("projectId", projectId);
                    }
                    body.put("createdAt", now);
                    body.put("lastAt", now);

                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId);
                    HttpResp resp = executeAuthed("PUT", path, null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void patchSession(final String sessionId, final String title, final String modelId, final Boolean pinned, final Boolean archived, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    if (title != null) {
                        body.put("title", title);
                    }
                    if (modelId != null) {
                        body.put("modelId", modelId);
                    }
                    if (pinned != null) {
                        body.put("pinned", pinned.booleanValue());
                    }
                    if (archived != null) {
                        body.put("archived", archived.booleanValue());
                    }
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId);
                    HttpResp resp = executeAuthed("PATCH", path, null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void deleteSession(final String sessionId, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId);
                    HttpResp resp = executeAuthed("DELETE", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        store.saveCachedMessages(sessionId, null);
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void markSessionRead(final String sessionId, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/sessions/" + urlEncodePathSegment(sessionId) + "/read";
                    HttpResp resp = executeAuthed("POST", path, null, "{}".getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listProjects(final Callback<List<Models.ChatProject>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/chat-projects", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("projects");
                        List<Models.ChatProject> list = new ArrayList<Models.ChatProject>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject po = arr.optJSONObject(i);
                                if (po != null) {
                                    list.add(parseChatProject(po));
                                }
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void createProject(final String name, final String instructions, final Callback<Models.ChatProject> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("name", name != null ? name.trim() : "");
                    if (instructions != null && instructions.trim().length() > 0) {
                        body.put("instructions", instructions.trim());
                    }
                    HttpResp resp = executeAuthed("POST", "/api/chat-projects", null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONObject po = o.optJSONObject("project");
                        postSuccess(cb, parseChatProject(po != null ? po : o));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listModels(final Callback<List<Models.ModelInfo>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/public/models", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        List<Models.ModelInfo> list = new ArrayList<Models.ModelInfo>();
                        JSONArray modelsArr = o.optJSONArray("models");
                        if (modelsArr != null) {
                            for (int i = 0; i < modelsArr.length(); i++) {
                                JSONObject mo = modelsArr.optJSONObject(i);
                                if (mo != null) {
                                    list.add(parseModelInfo(mo, false));
                                }
                            }
                        }
                        JSONArray lockedArr = o.optJSONArray("locked_models");
                        if (lockedArr != null) {
                            for (int i = 0; i < lockedArr.length(); i++) {
                                JSONObject mo = lockedArr.optJSONObject(i);
                                if (mo != null) {
                                    list.add(parseModelInfo(mo, true));
                                }
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listAgents(final Callback<List<Models.AgentInfo>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/agents", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("agents");
                        List<Models.AgentInfo> list = new ArrayList<Models.AgentInfo>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject ao = arr.optJSONObject(i);
                                if (ao == null) {
                                    continue;
                                }
                                Models.AgentInfo a = new Models.AgentInfo();
                                a.id = optStr(ao, "id");
                                a.name = optStr(ao, "name");
                                a.model = optStr(ao, "model");
                                a.description = optStr(ao, "description");
                                list.add(a);
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listBoardProjects(final Callback<List<Models.BoardProject>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/board/projects", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("items");
                        if (arr == null) {
                            arr = o.optJSONArray("projects");
                        }
                        List<Models.BoardProject> list = new ArrayList<Models.BoardProject>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject po = arr.optJSONObject(i);
                                if (po == null) {
                                    continue;
                                }
                                Models.BoardProject p = new Models.BoardProject();
                                p.id = optStr(po, "id");
                                p.key = optStr(po, "key");
                                p.name = optStr(po, "name");
                                p.description = optStr(po, "description");
                                list.add(p);
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listBoardTickets(final String projectId, final String status, final Callback<List<Models.BoardTicket>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    StringBuilder path = new StringBuilder("/api/board/tickets?limit=100");
                    if (projectId != null && projectId.trim().length() > 0) {
                        path.append("&projectId=").append(urlEncode(projectId.trim()));
                    }
                    if (status != null && status.trim().length() > 0) {
                        path.append("&status=").append(urlEncode(status.trim()));
                    }
                    HttpResp resp = executeAuthed("GET", path.toString(), null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("items");
                        if (arr == null) {
                            arr = o.optJSONArray("tickets");
                        }
                        List<Models.BoardTicket> list = new ArrayList<Models.BoardTicket>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject to = arr.optJSONObject(i);
                                if (to != null) {
                                    list.add(parseBoardTicket(to));
                                }
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void createBoardTicket(final String projectId, final String type, final String title, final String bodyText, final String priority, final Callback<Models.BoardTicket> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    if (projectId != null && projectId.length() > 0) {
                        body.put("projectId", projectId);
                    }
                    body.put("type", (type != null && type.length() > 0) ? type : "task");
                    body.put("title", title != null ? title.trim() : "");
                    if (bodyText != null && bodyText.trim().length() > 0) {
                        body.put("body", bodyText.trim());
                    }
                    if (priority != null && priority.length() > 0) {
                        body.put("priority", priority);
                    }
                    HttpResp resp = executeAuthed("POST", "/api/board/tickets", null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONObject to = o.optJSONObject("ticket");
                        postSuccess(cb, parseBoardTicket(to != null ? to : o));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void approveBoardTicket(final String ticketId, final int expectedVersion, final Callback<Models.BoardTicket> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    if (expectedVersion > 0) {
                        body.put("expectedVersion", expectedVersion);
                    }
                    String path = "/api/board/tickets/" + urlEncodePathSegment(ticketId) + "/approve";
                    HttpResp resp = executeAuthed("POST", path, null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONObject to = o.optJSONObject("ticket");
                        postSuccess(cb, parseBoardTicket(to != null ? to : o));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listPendingDecisions(final Callback<List<Models.PendingDecision>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/me/pending-decisions?limit=50", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("items");
                        List<Models.PendingDecision> list = new ArrayList<Models.PendingDecision>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject dObj = arr.optJSONObject(i);
                                if (dObj == null) {
                                    continue;
                                }
                                Models.PendingDecision d = new Models.PendingDecision();
                                d.id = optStr(dObj, "id");
                                d.source = optStr(dObj, "source");
                                d.title = optStr(dObj, "title");
                                d.summary = optStr(dObj, "summary");
                                d.detail = optStr(dObj, "detail");
                                if (d.detail.length() == 0) {
                                    d.detail = optStr(dObj, "description");
                                }
                                d.status = optStr(dObj, "status");
                                d.targetId = optStr(dObj, "targetId");
                                if (d.targetId.length() == 0) {
                                    d.targetId = optStr(dObj, "target_id");
                                }
                                d.createdAt = parseTimestamp(dObj, "createdAt", "created_at");
                                list.add(d);
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void resolvePendingDecision(final String decisionId, final boolean approve, final String reason, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("decision", approve ? "approve" : "deny");
                    if (reason != null && reason.trim().length() > 0) {
                        body.put("reason", reason.trim());
                    }
                    body.put("idempotencyKey", "dec-" + System.currentTimeMillis());
                    String path = "/api/me/pending-decisions/" + urlEncodePathSegment(decisionId) + "/resolve";
                    HttpResp resp = executeAuthed("POST", path, null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void listCronJobs(final Callback<List<Models.CronJob>> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    HttpResp resp = executeAuthed("GET", "/api/cron", null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONArray arr = o.optJSONArray("jobs");
                        List<Models.CronJob> list = new ArrayList<Models.CronJob>();
                        if (arr != null) {
                            for (int i = 0; i < arr.length(); i++) {
                                JSONObject jo = arr.optJSONObject(i);
                                if (jo != null) {
                                    list.add(parseCronJob(jo));
                                }
                            }
                        }
                        postSuccess(cb, list);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void createCronJob(final String label, final String schedule, final String prompt, final boolean oneshot, final Callback<Models.CronJob> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("label", label != null ? label.trim() : "");
                    body.put("schedule", schedule != null ? schedule.trim() : "");
                    body.put("prompt", prompt != null ? prompt.trim() : "");
                    body.put("oneshot", oneshot);
                    body.put("agent", "main");
                    body.put("deliver", "webchat");
                    String selModel = store.getSelectedModelId();
                    if (selModel.length() > 0) {
                        body.put("model", selModel);
                    }
                    String selEffort = store.getSelectedEffort();
                    if (selEffort.length() > 0) {
                        body.put("effort", selEffort);
                    }

                    HttpResp resp = executeAuthed("POST", "/api/cron", null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONObject jo = o.optJSONObject("job");
                        postSuccess(cb, parseCronJob(jo != null ? jo : o));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void toggleCronJob(final String jobId, final boolean enabled, final Callback<Models.CronJob> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONObject body = new JSONObject();
                    body.put("enabled", enabled);
                    String path = "/api/cron/" + urlEncodePathSegment(jobId);
                    HttpResp resp = executeAuthed("PUT", path, null, body.toString().getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        JSONObject jo = o.optJSONObject("job");
                        postSuccess(cb, parseCronJob(jo != null ? jo : o));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void deleteCronJob(final String jobId, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/cron/" + urlEncodePathSegment(jobId);
                    HttpResp resp = executeAuthed("DELETE", path, null, null, READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void runCronJobNow(final String jobId, final Callback<Boolean> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    String path = "/api/cron/" + urlEncodePathSegment(jobId) + "/run";
                    HttpResp resp = executeAuthed("POST", path, null, "{}".getBytes(UTF8), READ_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, Boolean.TRUE);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void uploadFile(final String filename, final String mimeType, final byte[] bytes, final Callback<Models.MediaAttachment> cb) {
        executor.execute(new Runnable() {
            @Override
            public void run() {
                if (bytes == null || bytes.length == 0) {
                    postError(cb, 400, "EMPTY_FILE", HumanCopy.friendlyError(400, "EMPTY_FILE", ""));
                    return;
                }
                try {
                    String safeMime = (mimeType != null && mimeType.trim().length() > 0)
                            ? mimeType.trim()
                            : "application/octet-stream";
                    String safeName = (filename != null && filename.trim().length() > 0)
                            ? filename.trim()
                            : "upload.bin";

                    Map<String, String> headers = new HashMap<String, String>();
                    headers.put("Content-Type", safeMime);
                    headers.put("X-Filename", urlEncodeFilename(safeName));

                    HttpResp resp = executeAuthedRawBody("POST", "/api/uploads", headers, bytes, UPLOAD_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        JSONObject o = new JSONObject(resp.body);
                        Models.MediaAttachment media = new Models.MediaAttachment();
                        media.url = optStr(o, "url");
                        media.mimeType = optStr(o, "mimeType");
                        if (media.mimeType.length() == 0) {
                            media.mimeType = safeMime;
                        }
                        media.filename = safeName;
                        media.size = o.optLong("size", bytes.length);
                        media.kind = media.mimeType.toLowerCase(Locale.US).startsWith("image/") ? "image" : "file";
                        postSuccess(cb, media);
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void shutdown() {
        executor.shutdownNow();
    }

    // --- HTTP core with Single-Flight 401 refresh retry ---

    private HttpResp executeAuthed(String method, String path, Map<String, String> extraHeaders, byte[] jsonBody, int readTimeoutMs) throws IOException {
        Map<String, String> headers = new HashMap<String, String>();
        if (extraHeaders != null) {
            headers.putAll(extraHeaders);
        }
        if (jsonBody != null && !headers.containsKey("Content-Type")) {
            headers.put("Content-Type", "application/json; charset=utf-8");
        }
        return executeAuthedRawBody(method, path, headers, jsonBody, readTimeoutMs);
    }

    private HttpResp executeAuthedRawBody(String method, String path, Map<String, String> headers, byte[] body, int readTimeoutMs) throws IOException {
        String fullUrl = getBaseUrl() + path;
        String usedToken = store.getAccessToken();
        HttpResp resp = executeRaw(method, fullUrl, headers, body, true, readTimeoutMs);

        if (resp.statusCode == 401 && store.getRefreshToken().length() > 0) {
            boolean refreshed = refreshTokenBlockingInternal(usedToken);
            if (refreshed) {
                resp = executeRaw(method, fullUrl, headers, body, true, readTimeoutMs);
            }
        }
        return resp;
    }

    private HttpResp executeRaw(String method, String fullUrl, Map<String, String> extraHeaders, byte[] body, boolean attachAuth, int readTimeoutMs) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(readTimeoutMs);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod(method);

            conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
            conn.setRequestProperty("Accept", "application/json");

            if (attachAuth) {
                String token = store.getAccessToken();
                if (token.length() > 0) {
                    conn.setRequestProperty("Authorization", "Bearer " + token);
                }
            }

            boolean hasContentType = false;
            if (extraHeaders != null) {
                for (Map.Entry<String, String> e : extraHeaders.entrySet()) {
                    if (e.getKey() != null && e.getValue() != null) {
                        conn.setRequestProperty(e.getKey(), e.getValue());
                        if ("Content-Type".equalsIgnoreCase(e.getKey())) {
                            hasContentType = true;
                        }
                    }
                }
            }

            if (body != null) {
                if (!hasContentType) {
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                }
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(body.length);
                OutputStream os = conn.getOutputStream();
                try {
                    os.write(body);
                    os.flush();
                } finally {
                    os.close();
                }
            }

            int status = conn.getResponseCode();
            InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            String respBody = readStreamToString(is);

            List<String> cookies = new ArrayList<String>();
            Map<String, List<String>> respHeaders = conn.getHeaderFields();
            if (respHeaders != null) {
                for (Map.Entry<String, List<String>> entry : respHeaders.entrySet()) {
                    if (entry.getKey() != null && "Set-Cookie".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                        cookies.addAll(entry.getValue());
                    }
                }
            }

            return new HttpResp(status, respBody, cookies);
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private BytesResp executeRawBytes(String fullUrl, boolean attachAuth, int readTimeoutMs) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(readTimeoutMs);
            conn.setUseCaches(false);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestMethod("GET");

            conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
            conn.setRequestProperty("Accept", "*/*");

            if (attachAuth) {
                String token = store.getAccessToken();
                if (token.length() > 0) {
                    conn.setRequestProperty("Authorization", "Bearer " + token);
                }
            }

            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                InputStream errIs = conn.getErrorStream();
                if (errIs != null) {
                    try {
                        errIs.close();
                    } catch (Exception ignored) {
                    }
                }
                return new BytesResp(status, null);
            }
            InputStream is = conn.getInputStream();
            byte[] data = readStreamToBytesBounded(is, MAX_MEDIA_DOWNLOAD_BYTES);
            return new BytesResp(status, data);
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static byte[] readStreamToBytesBounded(InputStream is, int maxBytes) throws IOException {
        if (is == null) {
            return null;
        }
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    return null;
                }
                baos.write(buf, 0, n);
            }
            return baos.toByteArray();
        } finally {
            try {
                is.close();
            } catch (Exception ignored) {
            }
        }
    }

    private String resolveAbsoluteUrl(String urlOrPath) {
        if (urlOrPath == null) {
            return "";
        }
        String trimmed = urlOrPath.trim();
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
            return trimmed;
        }
        String rel = trimmed.startsWith("/") ? trimmed : ("/" + trimmed);
        return getBaseUrl() + rel;
    }

    private boolean isSameOriginAsBase(String targetUrl) {
        try {
            URL base = new URL(getBaseUrl());
            URL target = new URL(targetUrl);
            if (!base.getProtocol().equalsIgnoreCase(target.getProtocol())) {
                return false;
            }
            if (!base.getHost().equalsIgnoreCase(target.getHost())) {
                return false;
            }
            int basePort = base.getPort() > 0 ? base.getPort() : base.getDefaultPort();
            int targetPort = target.getPort() > 0 ? target.getPort() : target.getDefaultPort();
            return basePort == targetPort;
        } catch (Exception e) {
            return false;
        }
    }

    private static String readStreamToString(InputStream is) throws IOException {
        if (is == null) {
            return "";
        }
        try {
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = is.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            return new String(baos.toByteArray(), UTF8);
        } finally {
            try {
                is.close();
            } catch (Exception ignored) {
            }
        }
    }

    // --- JSON Parsers ---

    private static Models.UserProfile parseUserProfile(JSONObject o) {
        Models.UserProfile u = new Models.UserProfile();
        if (o == null) {
            return u;
        }
        u.id = optStr(o, "id");
        u.email = optStr(o, "email");
        u.role = optStr(o, "role");
        u.displayName = optStr(o, "display_name");
        if (u.displayName.length() == 0) {
            u.displayName = optStr(o, "displayName");
        }
        u.avatarUrl = optStr(o, "avatar_url");
        if (u.avatarUrl.length() == 0) {
            u.avatarUrl = optStr(o, "avatarUrl");
        }
        u.credits = optStr(o, "credits");
        u.walletCredits = optStr(o, "wallet_credits");
        if (u.walletCredits.length() == 0) {
            u.walletCredits = optStr(o, "walletCredits");
        }
        u.periodCredits = optStr(o, "period_credits");
        if (u.periodCredits.length() == 0) {
            u.periodCredits = optStr(o, "periodCredits");
        }
        u.emailVerified = o.optBoolean("email_verified", o.optBoolean("emailVerified", false));
        u.studioAvailable = o.optBoolean("studio_available", o.optBoolean("studioAvailable", false));
        return u;
    }

    private static List<Models.SessionMeta> parseSessionList(JSONArray arr) {
        List<Models.SessionMeta> list = new ArrayList<Models.SessionMeta>();
        if (arr == null) {
            return list;
        }
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) {
                continue;
            }
            // Some search endpoints wrap session inside "session"
            JSONObject src = o.optJSONObject("session") != null ? o.optJSONObject("session") : o;
            Models.SessionMeta s = new Models.SessionMeta();
            s.id = optStr(src, "id");
            if (s.id.length() == 0) {
                s.id = optStr(src, "sessionId");
            }
            s.agentId = optStr(src, "agentId");
            s.title = optStr(src, "title");
            s.modelId = optStr(src, "modelId");
            s.projectId = optStr(src, "projectId");
            s.runState = optStr(src, "runState");
            s.lastOutcome = optStr(src, "lastOutcome");
            s.lastErrorCode = optStr(src, "lastErrorCode");
            s.lastMessagePreview = optStr(src, "lastMessagePreview");
            if (s.lastMessagePreview.length() == 0) {
                s.lastMessagePreview = optStr(o, "snippet");
            }
            s.pinned = src.optBoolean("pinned", false);
            s.archived = src.optBoolean("archived", false);
            s.unread = src.optBoolean("unread", false);
            s.createdAt = src.optLong("createdAt", 0L);
            s.lastAt = src.optLong("lastAt", 0L);
            s.updatedAt = src.optLong("updatedAt", 0L);
            s.messageCount = src.optInt("messageCount", 0);
            if (s.id.length() > 0) {
                list.add(s);
            }
        }
        return list;
    }

    private static List<Models.ChatMessage> parseAndMergeHistoryMessages(JSONArray arr, String sessionId) {
        List<Models.ChatMessage> result = new ArrayList<Models.ChatMessage>();
        if (arr == null) {
            return result;
        }

        Models.ChatMessage pendingAssistant = null;

        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) {
                continue;
            }
            String role = optStr(o, "role");
            long ts = o.optLong("ts", 0L);
            String id = optStr(o, "id");
            if (id.length() == 0) {
                id = "hist_" + i + "_" + ts;
            }

            if ("thinking".equals(role)) {
                String tText = optStr(o, "text");
                if (tText.length() == 0) {
                    continue;
                }
                if (pendingAssistant == null) {
                    pendingAssistant = new Models.ChatMessage();
                    pendingAssistant.id = id;
                    pendingAssistant.localKey = id;
                    pendingAssistant.role = "assistant";
                    pendingAssistant.ts = ts;
                }
                if (pendingAssistant.thinkingText.length() > 0) {
                    pendingAssistant.thinkingText = pendingAssistant.thinkingText + "\n\n" + tText;
                } else {
                    pendingAssistant.thinkingText = tText;
                }
                long dur = o.optLong("durationMs", o.optLong("thinkingDurationMs", 0L));
                if (dur > 0L) {
                    pendingAssistant.thinkingDurationMs += dur;
                }
            } else if ("tool".equals(role)) {
                if (pendingAssistant == null) {
                    pendingAssistant = new Models.ChatMessage();
                    pendingAssistant.id = id;
                    pendingAssistant.localKey = id;
                    pendingAssistant.role = "assistant";
                    pendingAssistant.ts = ts;
                }
                Models.ToolItem tool = parseHistoryToolItem(o);
                mergeToolIntoList(pendingAssistant.tools, tool);
            } else if ("assistant".equals(role)) {
                Models.ChatMessage msg = pendingAssistant != null ? pendingAssistant : new Models.ChatMessage();
                pendingAssistant = null;
                msg.id = id;
                msg.localKey = id;
                msg.role = "assistant";
                msg.clientMessageId = optStr(o, "_clientMessageId");
                if (msg.clientMessageId.length() == 0) {
                    msg.clientMessageId = optStr(o, "clientMessageId");
                }
                if (ts > 0L) {
                    msg.ts = ts;
                }
                String rawText = optStr(o, "text");
                MarkdownParser.ParsedAssistant parsed = MarkdownParser.parse(rawText);
                msg.text = parsed.cleanedMarkdown;
                msg.optionGroups = parsed.optionGroups;
                msg.nextSuggestion = parsed.nextSuggestion;

                // Error fields
                msg.errorCode = optStr(o, "_errorCode");
                String errorDetail = optStr(o, "_errorDetail");
                JSONObject userErr = o.optJSONObject("_userError");
                if (userErr != null) {
                    if (msg.errorCode.length() == 0) {
                        msg.errorCode = optStr(userErr, "code");
                    }
                    msg.errorTitle = optStr(userErr, "title");
                    msg.errorMessage = optStr(userErr, "message");
                }
                JSONObject errSnap = o.optJSONObject("_errorCardSnapshot");
                if (errSnap != null && msg.errorMessage.length() == 0) {
                    if (msg.errorTitle.length() == 0) {
                        msg.errorTitle = optStr(errSnap, "title");
                    }
                    msg.errorMessage = optStr(errSnap, "message");
                    if (msg.errorCode.length() == 0) {
                        msg.errorCode = optStr(errSnap, "code");
                    }
                }
                if (msg.errorCode.length() > 0 && msg.errorMessage.length() == 0 && errorDetail.length() > 0) {
                    msg.errorMessage = errorDetail;
                }
                if (msg.errorCode.length() > 0 || msg.errorMessage.length() > 0) {
                    msg.errorMessage = HumanCopy.friendlyError(0, msg.errorCode, msg.errorMessage);
                    if (msg.errorTitle.length() == 0) {
                        msg.errorTitle = "操作未能完成";
                    }
                }

                // Inline thinking/tools if present directly on assistant object
                String inlineThinking = optStr(o, "thinkingText");
                if (inlineThinking.length() > 0) {
                    msg.thinkingText = msg.thinkingText.length() > 0
                            ? (msg.thinkingText + "\n\n" + inlineThinking)
                            : inlineThinking;
                }

                // Assistant multimodal media attachments (_media / media)
                JSONArray asstMediaArr = o.optJSONArray("_media");
                if (asstMediaArr == null) {
                    asstMediaArr = o.optJSONArray("media");
                }
                parseMediaArrayInto(asstMediaArr, msg.media);

                result.add(msg);
            } else if ("user".equals(role)) {
                if (pendingAssistant != null) {
                    result.add(pendingAssistant);
                    pendingAssistant = null;
                }
                Models.ChatMessage msg = new Models.ChatMessage();
                msg.id = id;
                msg.localKey = id;
                msg.role = "user";
                msg.text = optStr(o, "text");
                msg.ts = ts;
                msg.status = optStr(o, "status");
                msg.clientMessageId = optStr(o, "_clientMessageId");
                if (msg.clientMessageId.length() == 0) {
                    msg.clientMessageId = optStr(o, "clientMessageId");
                }
                JSONArray mediaArr = o.optJSONArray("_media");
                if (mediaArr == null) {
                    mediaArr = o.optJSONArray("media");
                }
                parseMediaArrayInto(mediaArr, msg.media);
                result.add(msg);
            } else if ("permission".equals(role)) {
                if (pendingAssistant != null) {
                    result.add(pendingAssistant);
                    pendingAssistant = null;
                }
                Models.ChatMessage msg = new Models.ChatMessage();
                msg.id = id;
                msg.localKey = id;
                msg.role = "permission";
                msg.ts = ts;
                msg.text = optStr(o, "text");
                msg.permission = parsePermissionItem(o, sessionId);
                result.add(msg);
            } else {
                // system / plan / goal / agent-group / delegate-progress / runtime-event
                String sysText = optStr(o, "text");
                if (sysText.length() == 0) {
                    sysText = optStr(o, "summary");
                }
                if (sysText.length() == 0) {
                    sysText = optStr(o, "explanation");
                }
                if (sysText.length() > 0) {
                    if (pendingAssistant != null) {
                        result.add(pendingAssistant);
                        pendingAssistant = null;
                    }
                    Models.ChatMessage msg = new Models.ChatMessage();
                    msg.id = id;
                    msg.localKey = id;
                    msg.role = "system";
                    msg.text = sysText;
                    msg.ts = ts;
                    result.add(msg);
                }
            }
        }

        if (pendingAssistant != null) {
            result.add(pendingAssistant);
        }

        return result;
    }

    private static List<Models.ChatMessage> parseLiveUnits(JSONObject o) {
        List<Models.ChatMessage> result = new ArrayList<Models.ChatMessage>();
        if (o == null) {
            return result;
        }
        JSONArray units = o.optJSONArray("units");
        if (units == null || units.length() == 0) {
            return result;
        }
        boolean openDispatch = o.optBoolean("openDispatch", false);
        Models.ChatMessage assistant = new Models.ChatMessage();
        assistant.id = "live_" + System.currentTimeMillis();
        assistant.localKey = assistant.id;
        assistant.role = "assistant";
        assistant.ts = System.currentTimeMillis();
        assistant.streaming = openDispatch;

        StringBuilder rawText = new StringBuilder();
        for (int i = 0; i < units.length(); i++) {
            JSONObject u = units.optJSONObject(i);
            if (u == null) {
                continue;
            }
            String kind = optStr(u, "kind");
            if ("thinking".equals(kind)) {
                String t = optStr(u, "text");
                if (t.length() > 0) {
                    if (assistant.thinkingText.length() > 0) {
                        assistant.thinkingText = assistant.thinkingText + "\n\n" + t;
                    } else {
                        assistant.thinkingText = t;
                    }
                }
            } else if ("text".equals(kind)) {
                String t = optStr(u, "text");
                if (t.length() > 0) {
                    if (rawText.length() > 0) {
                        rawText.append('\n');
                    }
                    rawText.append(t);
                }
            } else if ("tool".equals(kind)) {
                Models.ToolItem tool = parseHistoryToolItem(u);
                tool.running = u.optBoolean("open", false);
                if (tool.blockId.length() == 0) {
                    tool.blockId = optStr(u, "id");
                }
                mergeToolIntoList(assistant.tools, tool);
            } else if ("plan".equals(kind) || "agent_group".equals(kind)) {
                Models.ToolItem tool = new Models.ToolItem();
                tool.blockId = optStr(u, "id");
                tool.toolName = "plan".equals(kind) ? HumanCopy.toolLabel("Plan") : HumanCopy.toolLabel("Agent");
                tool.summary = optStr(u, "text");
                if (tool.summary.length() == 0) {
                    tool.summary = optStr(u, "explanation");
                }
                tool.running = u.optBoolean("open", false);
                assistant.tools.add(tool);
            } else if ("media".equals(kind) || "image".equals(kind)) {
                JSONArray nested = u.optJSONArray("media");
                if (nested != null) {
                    parseMediaArrayInto(nested, assistant.media);
                } else {
                    Models.MediaAttachment att = parseSingleMediaObject(u, kind);
                    if (att != null) {
                        appendMediaDedup(assistant.media, att);
                    }
                }
            }
            JSONArray unitMedia = u.optJSONArray("_media");
            if (unitMedia == null && !"media".equals(kind)) {
                unitMedia = u.optJSONArray("media");
            }
            if (unitMedia != null) {
                parseMediaArrayInto(unitMedia, assistant.media);
            }
        }

        MarkdownParser.ParsedAssistant parsed = MarkdownParser.parse(rawText.toString());
        assistant.text = parsed.cleanedMarkdown;
        assistant.optionGroups = parsed.optionGroups;
        assistant.nextSuggestion = parsed.nextSuggestion;

        if (assistant.text.length() > 0
                || assistant.thinkingText.length() > 0
                || !assistant.tools.isEmpty()
                || !assistant.media.isEmpty()) {
            result.add(assistant);
        }
        return result;
    }

    private static void parseMediaArrayInto(JSONArray mediaArr, List<Models.MediaAttachment> dst) {
        if (mediaArr == null || dst == null) {
            return;
        }
        for (int m = 0; m < mediaArr.length(); m++) {
            JSONObject mo = mediaArr.optJSONObject(m);
            Models.MediaAttachment att = parseSingleMediaObject(mo, "");
            if (att != null) {
                appendMediaDedup(dst, att);
            }
        }
    }

    private static Models.MediaAttachment parseSingleMediaObject(JSONObject mo, String fallbackKind) {
        if (mo == null) {
            return null;
        }
        if (mo.optBoolean("hidden", false)) {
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
        String kind = optStr(mo, "kind");
        if (kind.length() == 0 || "media".equalsIgnoreCase(kind)) {
            kind = optStr(mo, "mediaKind");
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

    private static void appendMediaDedup(List<Models.MediaAttachment> dst, Models.MediaAttachment att) {
        if (att == null) {
            return;
        }
        if (att.url.length() > 0) {
            for (int i = 0; i < dst.size(); i++) {
                if (att.url.equals(dst.get(i).url)) {
                    return;
                }
            }
        }
        dst.add(att);
    }

    private static Models.ToolItem parseHistoryToolItem(JSONObject o) {
        Models.ToolItem t = new Models.ToolItem();
        t.blockId = optStr(o, "blockId");
        if (t.blockId.length() == 0) {
            t.blockId = optStr(o, "toolUseBlockId");
        }
        t.toolName = optStr(o, "toolName");
        if (t.toolName.length() == 0) {
            t.toolName = optStr(o, "name");
        }
        t.summary = optStr(o, "summary");
        if (t.summary.length() == 0) {
            t.summary = optStr(o, "text");
        }
        t.inputPreview = optStr(o, "inputPreview");
        if (t.inputPreview.length() == 0 && !o.isNull("inputJson")) {
            Object ij = o.opt("inputJson");
            if (ij != null) {
                t.inputPreview = truncate(ij.toString(), 400);
            }
        }
        t.output = optStr(o, "output");
        if (t.output.length() == 0 && !o.isNull("outputJson")) {
            Object oj = o.opt("outputJson");
            if (oj != null) {
                t.output = oj.toString();
            }
        }
        t.preview = optStr(o, "preview");
        t.isError = o.optBoolean("isError", false);
        t.running = false;
        t.durationMs = o.optLong("durationMs", 0L);
        return t;
    }

    private static void mergeToolIntoList(List<Models.ToolItem> list, Models.ToolItem incoming) {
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

    public static Models.PermissionRequestItem parsePermissionItem(JSONObject o, String fallbackPeerId) {
        Models.PermissionRequestItem p = new Models.PermissionRequestItem();
        if (o == null) {
            return p;
        }
        p.requestId = optStr(o, "requestId");
        JSONObject peer = o.optJSONObject("peer");
        p.peerId = peer != null ? optStr(peer, "id") : optStr(o, "peerId");
        if (p.peerId.length() == 0 && fallbackPeerId != null) {
            p.peerId = fallbackPeerId;
        }
        p.toolName = optStr(o, "toolName");
        p.inputPreview = optStr(o, "inputPreview");
        p.behavior = optStr(o, "behavior");
        p.settledReason = optStr(o, "reason");
        if (p.settledReason.length() == 0) {
            p.settledReason = optStr(o, "settledReason");
        }
        p.isAskUserQuestion = "AskUserQuestion".equals(p.toolName);
        p.settled = p.behavior.length() > 0 || o.optBoolean("settled", false);

        JSONObject inputJson = o.optJSONObject("inputJson");
        if (inputJson != null) {
            if (p.inputPreview.length() == 0) {
                p.inputPreview = truncate(inputJson.toString(), 400);
            }
            JSONArray questions = inputJson.optJSONArray("questions");
            if (questions != null) {
                for (int i = 0; i < questions.length(); i++) {
                    JSONObject qObj = questions.optJSONObject(i);
                    if (qObj == null) {
                        continue;
                    }
                    Models.OptionGroup g = new Models.OptionGroup();
                    g.question = optStr(qObj, "question");
                    g.multi = qObj.optBoolean("multiSelect", qObj.optBoolean("multi", false));
                    JSONArray opts = qObj.optJSONArray("options");
                    if (opts != null) {
                        for (int j = 0; j < opts.length(); j++) {
                            JSONObject optObj = opts.optJSONObject(j);
                            if (optObj != null) {
                                String label = optStr(optObj, "label");
                                String desc = optStr(optObj, "description");
                                if (desc.length() == 0) {
                                    desc = optStr(optObj, "desc");
                                }
                                if (label.length() > 0) {
                                    g.options.add(new Models.OptionItem(label, desc));
                                }
                            }
                        }
                    }
                    p.questions.add(g);
                }
            }
        }

        JSONObject answersObj = o.optJSONObject("answers");
        if (answersObj != null) {
            Iterator<String> keys = answersObj.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                p.selectedAnswers.put(k, optStr(answersObj, k));
            }
        }
        return p;
    }

    private static Models.ChatProject parseChatProject(JSONObject o) {
        Models.ChatProject p = new Models.ChatProject();
        if (o == null) {
            return p;
        }
        p.id = optStr(o, "id");
        p.name = optStr(o, "name");
        p.instructions = optStr(o, "instructions");
        p.color = optStr(o, "color");
        p.sessionCount = o.optInt("sessionCount", 0);
        p.updatedAt = o.optLong("updatedAt", 0L);
        p.archived = o.optBoolean("archived", false) || (!o.isNull("archivedAt") && o.optLong("archivedAt", 0L) > 0L);
        p.pinned = o.optBoolean("pinned", false) || (!o.isNull("pinnedAt") && o.optLong("pinnedAt", 0L) > 0L);
        return p;
    }

    private static Models.ModelInfo parseModelInfo(JSONObject o, boolean locked) {
        Models.ModelInfo m = new Models.ModelInfo();
        m.id = optStr(o, "id");
        m.displayName = optStr(o, "display_name");
        if (m.displayName.length() == 0) {
            m.displayName = optStr(o, "displayName");
        }
        if (m.displayName.length() == 0) {
            m.displayName = m.id;
        }
        m.engine = optStr(o, "engine");
        JSONArray eff = o.optJSONArray("supported_efforts");
        if (eff == null) {
            eff = o.optJSONArray("supportedEfforts");
        }
        if (eff != null) {
            for (int i = 0; i < eff.length(); i++) {
                String s = eff.optString(i, "");
                if (s != null && s.length() > 0 && !"null".equals(s)) {
                    m.supportedEfforts.add(s);
                }
            }
        }
        m.contextWindow = o.optInt("context_window", o.optInt("contextWindow", 0));
        m.supportsVision = o.optBoolean("supports_vision", o.optBoolean("supportsVision", false));
        m.degraded = o.optBoolean("degraded", false);
        m.locked = locked;
        m.costX = o.optDouble("cost_x", o.optDouble("costX", 1.0));
        m.promoLabel = optStr(o, "promo_label");
        m.minPlanName = optStr(o, "min_plan_name");
        return m;
    }

    private static Models.BoardTicket parseBoardTicket(JSONObject o) {
        Models.BoardTicket t = new Models.BoardTicket();
        if (o == null) {
            return t;
        }
        t.id = optStr(o, "id");
        t.identifier = optStr(o, "identifier");
        t.projectId = optStr(o, "projectId");
        t.type = optStr(o, "type");
        t.title = optStr(o, "title");
        t.body = optStr(o, "body");
        t.priority = optStr(o, "priority");
        t.status = optStr(o, "status");
        t.stageId = optStr(o, "stageId");
        t.assignee = optStr(o, "assignee");
        t.version = o.optInt("version", 0);
        t.updatedAt = parseTimestamp(o, "updatedAt", "updated_at");
        return t;
    }

    private static Models.CronJob parseCronJob(JSONObject o) {
        Models.CronJob j = new Models.CronJob();
        if (o == null) {
            return j;
        }
        j.id = optStr(o, "id");
        j.label = optStr(o, "label");
        j.schedule = optStr(o, "schedule");
        j.prompt = optStr(o, "prompt");
        j.agent = optStr(o, "agent");
        j.deliver = optStr(o, "deliver");
        j.model = optStr(o, "model");
        j.effort = optStr(o, "effort");
        j.enabled = o.optBoolean("enabled", true);
        j.oneshot = o.optBoolean("oneshot", false);
        j.nextRunAt = parseTimestamp(o, "nextRunAt", "next_run_at");
        j.lastRunAt = parseTimestamp(o, "lastRunAt", "last_run_at");
        j.lastStatus = optStr(o, "lastStatus");
        if (j.lastStatus.length() == 0) {
            j.lastStatus = optStr(o, "last_status");
        }
        return j;
    }

    private static long parseTimestamp(JSONObject o, String key1, String key2) {
        long v = o.optLong(key1, 0L);
        if (v > 0L) {
            return v;
        }
        return o.optLong(key2, 0L);
    }

    // --- Helpers & Main Thread Dispatch ---

    private void notifyAuthExpired(final String reason) {
        final AuthExpiredListener listener = this.authExpiredListener;
        if (listener != null) {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    listener.onAuthExpired(reason);
                }
            });
        }
    }

    private <T> void postSuccess(final Callback<T> cb, final T data) {
        if (cb == null) {
            return;
        }
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                cb.onSuccess(data);
            }
        });
    }

    private <T> void postError(final Callback<T> cb, final int statusCode, final String code, final String message) {
        if (cb == null) {
            return;
        }
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                cb.onError(statusCode, code != null ? code : "", message != null ? message : "");
            }
        });
    }

    private <T> void dispatchHttpError(HttpResp resp, Callback<T> cb) {
        ParsedError err = parseError(resp);
        postError(cb, resp.statusCode, err.code, err.message);
    }

    private static ParsedError parseError(HttpResp resp) {
        String code = "HTTP_" + resp.statusCode;
        String rawMessage = "";
        if (resp.body != null && resp.body.trim().length() > 0) {
            try {
                JSONObject o = new JSONObject(resp.body);
                Object errVal = o.opt("error");
                if (errVal instanceof JSONObject) {
                    JSONObject eo = (JSONObject) errVal;
                    String c = optStr(eo, "code");
                    String m = optStr(eo, "message");
                    if (c.length() > 0) {
                        code = c;
                    }
                    if (m.length() > 0) {
                        rawMessage = m;
                    }
                } else if (errVal instanceof String) {
                    String m = ((String) errVal).trim();
                    if (m.length() > 0) {
                        rawMessage = m;
                    }
                } else {
                    String m = optStr(o, "message");
                    if (m.length() > 0) {
                        rawMessage = m;
                    }
                }
            } catch (Exception ignored) {
                // Non-JSON / HTML error body: never expose raw body to users
                rawMessage = "";
            }
        }
        String friendly = HumanCopy.friendlyError(resp.statusCode, code, rawMessage);
        return new ParsedError(code, friendly);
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

    private static String urlEncode(String s) {
        try {
            return URLEncoder.encode(s != null ? s : "", "UTF-8");
        } catch (Exception e) {
            return s != null ? s : "";
        }
    }

    private static String urlEncodePathSegment(String s) {
        return urlEncode(s).replace("+", "%20");
    }

    private static String urlEncodeFilename(String s) {
        return urlEncode(s).replace("+", "%20");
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

    private static String safeExceptionMessage(Exception e) {
        if (e == null) {
            return HumanCopy.friendlyError(0, "NETWORK_ERROR", "");
        }
        StringBuilder hint = new StringBuilder();
        hint.append(e.getClass().getSimpleName());
        if (e.getMessage() != null && e.getMessage().trim().length() > 0) {
            hint.append(": ").append(e.getMessage());
        }
        Throwable cause = e.getCause();
        if (cause != null) {
            hint.append(" | ").append(cause.getClass().getSimpleName());
            if (cause.getMessage() != null && cause.getMessage().trim().length() > 0) {
                hint.append(": ").append(cause.getMessage());
            }
        }
        return HumanCopy.friendlyError(0, "NETWORK_ERROR", hint.toString());
    }

    private static final class HttpResp {
        final int statusCode;
        final String body;
        final List<String> setCookies;

        HttpResp(int statusCode, String body, List<String> setCookies) {
            this.statusCode = statusCode;
            this.body = body != null ? body : "";
            this.setCookies = setCookies != null ? setCookies : new ArrayList<String>();
        }

        boolean is2xx() {
            return statusCode >= 200 && statusCode < 300;
        }
    }

    private static final class BytesResp {
        final int statusCode;
        final byte[] bytes;

        BytesResp(int statusCode, byte[] bytes) {
            this.statusCode = statusCode;
            this.bytes = bytes;
        }
    }

    private static final class ParsedError {
        final String code;
        final String message;

        ParsedError(String code, String message) {
            this.code = code;
            this.message = message;
        }
    }
}
