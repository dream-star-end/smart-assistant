package com.clarvy.android.net;

import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import com.clarvy.android.model.HumanCopy;
import com.clarvy.android.model.Models;
import com.clarvy.android.model.TurnPresentation;
import com.clarvy.android.storage.ClarvyStore;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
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
import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;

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
    private static final int MAX_REDIRECT_HOPS = 5;
    private static final int MAX_ERROR_DRAIN_BYTES = 4096;
    private static final long MEDIA_SIGN_DEFAULT_TTL_MS = 4L * 60L * 1000L;
    private static final long MEDIA_SIGN_STREAMING_TTL_MS = 2L * 60L * 60L * 1000L;
    private static final long MEDIA_SIGN_REFRESH_MARGIN_MS = 30L * 1000L;
    private static final int MAX_UPLOAD_503_RETRIES = 5;

    private final ClarvyStore store;
    private final ExecutorService executor;
    private final ExecutorService mediaExecutor;
    private final Handler mainHandler;
    private final Object refreshLock = new Object();
    private final Object mediaSignLock = new Object();
    private final Map<String, SignedUrlEntry> signedUrlCache = new HashMap<String, SignedUrlEntry>();
    private final Map<String, List<Callback<String>>> inFlightSign = new HashMap<String, List<Callback<String>>>();

    private volatile AuthExpiredListener authExpiredListener;

    public ClarvyApiClient(ClarvyStore store) {
        this.store = store;
        this.executor = Executors.newFixedThreadPool(4, new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "clarvy-api-ctrl");
                t.setDaemon(true);
                return t;
            }
        });
        this.mediaExecutor = Executors.newFixedThreadPool(2, new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "clarvy-api-media");
                t.setDaemon(true);
                return t;
            }
        });
        this.mainHandler = new Handler(Looper.getMainLooper());
    }

    public void clearSignedMediaCache() {
        synchronized (mediaSignLock) {
            signedUrlCache.clear();
        }
    }

    public void invalidateSignedMediaCache(String path) {
        if (path == null || path.trim().length() == 0) {
            return;
        }
        String cacheKey = getBaseUrl() + "|" + path.trim();
        synchronized (mediaSignLock) {
            signedUrlCache.remove(cacheKey);
        }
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
        String current = store.getAccessToken();
        return refreshTokenBlockingInternal(current.length() > 0 ? current : null);
    }

    public boolean refreshTokenBlocking(String failedAccessToken) {
        return refreshTokenBlockingInternal(failedAccessToken);
    }

    private static boolean isTerminalRefreshError(String code) {
        return "INVALID_REFRESH".equals(code) || "TOKEN_REVOKED".equals(code)
                || "ACCOUNT_DISABLED".equals(code) || "VALIDATION".equals(code);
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

                if (resp.statusCode >= 400 && resp.statusCode < 500) {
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
                    // Non-JSON errors have a synthetic HTTP_* code. Never evict a newer login.
                    if (isTerminalRefreshError(err.code) && refreshToken.equals(store.getRefreshToken())) {
                        store.clearAuth();
                        notifyAuthExpired(err.message.length() > 0 ? err.message : HumanCopy.friendlyError(resp.statusCode, err.code, ""));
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
                        mergeTopLevelPermissionPrompts(o, sessionId, list);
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
                        parsePendingPermissionPromptsInto(o, sessionId, result.permissionPrompts);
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
        if (path == null || path.trim().length() == 0) {
            postError(cb, 400, "EMPTY_PATH", HumanCopy.friendlyError(400, "EMPTY_PATH", ""));
            return;
        }
        final String trimmed = path.trim();
        final String origin = getBaseUrl();
        final String cacheKey = origin + "|" + trimmed;
        final long now = System.currentTimeMillis();

        synchronized (mediaSignLock) {
            SignedUrlEntry cached = signedUrlCache.get(cacheKey);
            if (cached != null && now < cached.expiresAtMs - MEDIA_SIGN_REFRESH_MARGIN_MS) {
                postSuccess(cb, cached.signedUrl);
                return;
            }
            List<Callback<String>> waiters = inFlightSign.get(cacheKey);
            if (waiters != null) {
                if (cb != null) {
                    waiters.add(cb);
                }
                return;
            }
            waiters = new ArrayList<Callback<String>>(2);
            if (cb != null) {
                waiters.add(cb);
            }
            inFlightSign.put(cacheKey, waiters);
        }

        executor.execute(new Runnable() {
            @Override
            public void run() {
                String resolvedUrl = null;
                int errStatus = 0;
                String errCode = "NETWORK_ERROR";
                String errMsg = "";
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
                            errStatus = resp.statusCode;
                            errCode = "MEDIA_SIGN_FAILED";
                            errMsg = HumanCopy.friendlyError(resp.statusCode, "MEDIA_SIGN_FAILED", "");
                        } else {
                            resolvedUrl = resolveAbsoluteUrl(signed);
                            long expiresAtMs = resolveSignedUrlExpiryMs(trimmed, resolvedUrl, o);
                            synchronized (mediaSignLock) {
                                if (signedUrlCache.size() > 512) {
                                    pruneExpiredSignedUrlsLocked(System.currentTimeMillis());
                                }
                                signedUrlCache.put(cacheKey, new SignedUrlEntry(resolvedUrl, expiresAtMs));
                            }
                        }
                    } else {
                        ParsedError pe = parseError(resp);
                        errStatus = resp.statusCode;
                        errCode = pe.code;
                        errMsg = pe.message;
                    }
                } catch (Exception e) {
                    errStatus = 0;
                    errCode = "NETWORK_ERROR";
                    errMsg = safeExceptionMessage(e);
                }

                List<Callback<String>> callbacks;
                synchronized (mediaSignLock) {
                    callbacks = inFlightSign.remove(cacheKey);
                }
                if (callbacks != null) {
                    for (int i = 0; i < callbacks.size(); i++) {
                        Callback<String> waiter = callbacks.get(i);
                        if (resolvedUrl != null) {
                            postSuccess(waiter, resolvedUrl);
                        } else {
                            postError(waiter, errStatus, errCode, errMsg);
                        }
                    }
                }
            }
        });
    }

    private static long resolveSignedUrlExpiryMs(String path, String signedUrl, JSONObject respObj) {
        long now = System.currentTimeMillis();
        if (respObj != null) {
            long expAt = parseTimestamp(respObj, "expiresAt", "expires_at");
            if (expAt > now + 35000L) {
                return expAt;
            }
            long ttlMs = respObj.optLong("ttlMs", 0L);
            if (ttlMs > 35000L) {
                return now + ttlMs;
            }
            long expiresInSec = respObj.optLong("expiresIn", respObj.optLong("expires_in", 0L));
            if (expiresInSec > 35L) {
                return now + expiresInSec * 1000L;
            }
        }
        long urlExp = extractExpParamMs(signedUrl);
        if (urlExp > now + 35000L) {
            return urlExp;
        }
        return isStreamingMediaPath(path) ? (now + MEDIA_SIGN_STREAMING_TTL_MS) : (now + MEDIA_SIGN_DEFAULT_TTL_MS);
    }

    private static boolean isStreamingMediaPath(String path) {
        if (path == null) {
            return false;
        }
        String lower = path.toLowerCase(Locale.US);
        int q = lower.indexOf('?');
        if (q >= 0) {
            lower = lower.substring(0, q);
        }
        return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov")
                || lower.endsWith(".m4v") || lower.endsWith(".mkv")
                || lower.endsWith(".mp3") || lower.endsWith(".wav") || lower.endsWith(".ogg")
                || lower.endsWith(".oga") || lower.endsWith(".m4a") || lower.endsWith(".flac")
                || lower.endsWith(".aac");
    }

    private static long extractExpParamMs(String url) {
        if (url == null) {
            return 0L;
        }
        int q = url.indexOf('?');
        if (q < 0) {
            return 0L;
        }
        String query = url.substring(q + 1);
        int start = 0;
        int n = query.length();
        while (start <= n) {
            int amp = query.indexOf('&', start);
            int end = amp >= 0 ? amp : n;
            int eq = query.indexOf('=', start);
            if (eq > start && eq < end) {
                String k = query.substring(start, eq);
                if ("exp".equalsIgnoreCase(k) || "expires".equalsIgnoreCase(k) || "expiresAt".equalsIgnoreCase(k)) {
                    String val = query.substring(eq + 1, end).trim();
                    try {
                        long v = Long.parseLong(val);
                        if (v > 0L) {
                            return v < 100000000000L ? (v * 1000L) : v;
                        }
                    } catch (NumberFormatException ignored) {
                    }
                }
            }
            if (amp < 0) {
                break;
            }
            start = amp + 1;
        }
        return 0L;
    }

    private void pruneExpiredSignedUrlsLocked(long now) {
        Iterator<Map.Entry<String, SignedUrlEntry>> it = signedUrlCache.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, SignedUrlEntry> entry = it.next();
            if (entry.getValue() == null || now >= entry.getValue().expiresAtMs - MEDIA_SIGN_REFRESH_MARGIN_MS) {
                it.remove();
            }
        }
    }

    public boolean downloadToFileAuthenticated(String urlOrPath, File targetFile) {
        if (urlOrPath == null || urlOrPath.trim().length() == 0 || targetFile == null) {
            return false;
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
            int status = executeRawToFile(fullUrl, attachAuth, READ_TIMEOUT_MS, targetFile);
            if (status == 401 && attachAuth && store.getRefreshToken().length() > 0) {
                boolean refreshed = refreshTokenBlockingInternal(usedToken);
                if (refreshed) {
                    status = executeRawToFile(fullUrl, true, READ_TIMEOUT_MS, targetFile);
                }
            }
            return status >= 200 && status < 300;
        } catch (Exception e) {
            return false;
        }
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
                                d.sourceId = optStr(dObj, "sourceId");
                                if (d.sourceId.length() == 0) {
                                    d.sourceId = optStr(dObj, "source_id");
                                }
                                d.sessionId = optStr(dObj, "sessionId");
                                if (d.sessionId.length() == 0) {
                                    d.sessionId = optStr(dObj, "session_id");
                                }
                                d.title = optStr(dObj, "title");
                                d.summary = optStr(dObj, "summary");
                                d.detail = optStr(dObj, "detail");
                                if (d.detail.length() == 0) {
                                    d.detail = optStr(dObj, "description");
                                }
                                d.riskLevel = optStr(dObj, "riskLevel");
                                if (d.riskLevel.length() == 0) {
                                    d.riskLevel = optStr(dObj, "risk_level");
                                }
                                d.status = optStr(dObj, "status");
                                d.targetId = optStr(dObj, "targetId");
                                if (d.targetId.length() == 0) {
                                    d.targetId = optStr(dObj, "target_id");
                                }
                                if (d.targetId.length() == 0 && d.sourceId.length() > 0) {
                                    d.targetId = d.sourceId;
                                }
                                d.createdAt = parseTimestamp(dObj, "createdAt", "created_at");
                                d.expiresAt = parseTimestamp(dObj, "expiresAt", "expires_at");
                                JSONArray actionsArr = dObj.optJSONArray("allowedActions");
                                if (actionsArr == null) {
                                    actionsArr = dObj.optJSONArray("allowed_actions");
                                }
                                if (actionsArr != null) {
                                    for (int ai = 0; ai < actionsArr.length(); ai++) {
                                        String act = actionsArr.optString(ai, "").trim();
                                        if (act.length() > 0) {
                                            d.allowedActions.add(act);
                                        }
                                    }
                                }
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
                    body.put("originChannel", "mobile");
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
        mediaExecutor.execute(new Runnable() {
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

                    HttpResp resp = executeAuthedRawBodyWith503Retry("POST", "/api/uploads", headers, bytes, UPLOAD_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, buildUploadedMediaAttachment(resp.body, safeName, safeMime, bytes.length));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    public void uploadFileFromFile(final File sourceFile, final String filename, final String mimeType, final Callback<Models.MediaAttachment> cb) {
        mediaExecutor.execute(new Runnable() {
            @Override
            public void run() {
                if (sourceFile == null || !sourceFile.isFile() || sourceFile.length() <= 0L) {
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

                    HttpResp resp = executeAuthedFileUploadWith503Retry("/api/uploads", headers, sourceFile, UPLOAD_TIMEOUT_MS);
                    if (resp.is2xx()) {
                        postSuccess(cb, buildUploadedMediaAttachment(resp.body, safeName, safeMime, sourceFile.length()));
                    } else {
                        dispatchHttpError(resp, cb);
                    }
                } catch (Exception e) {
                    postError(cb, 0, "NETWORK_ERROR", safeExceptionMessage(e));
                }
            }
        });
    }

    private static Models.MediaAttachment buildUploadedMediaAttachment(String respBody, String safeName, String safeMime, long fallbackSize) throws Exception {
        JSONObject o = new JSONObject(respBody);
        Models.MediaAttachment media = new Models.MediaAttachment();
        media.url = optStr(o, "url");
        media.mimeType = optStr(o, "mimeType");
        if (media.mimeType.length() == 0) {
            media.mimeType = safeMime;
        }
        media.filename = safeName;
        media.size = o.optLong("size", fallbackSize);
        media.kind = inferMediaKindFromMime(media.mimeType);
        return media;
    }

    private static String inferMediaKindFromMime(String mime) {
        if (mime == null) {
            return "file";
        }
        String lower = mime.trim().toLowerCase(Locale.US);
        if (lower.startsWith("image/")) {
            return "image";
        }
        if (lower.startsWith("video/")) {
            return "video";
        }
        if (lower.startsWith("audio/")) {
            return "audio";
        }
        return "file";
    }

    public void shutdown() {
        clearSignedMediaCache();
        executor.shutdownNow();
        mediaExecutor.shutdownNow();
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

    private HttpResp executeAuthedRawBodyWith503Retry(String method, String path, Map<String, String> headers, byte[] body, int readTimeoutMs) throws IOException {
        HttpResp resp = executeAuthedRawBody(method, path, headers, body, readTimeoutMs);
        for (int attempt = 0; attempt < MAX_UPLOAD_503_RETRIES && resp.statusCode == 503; attempt++) {
            long delayMs = resp.retryAfterMs > 0L
                    ? resp.retryAfterMs
                    : Math.min(1000L * (1L << Math.min(attempt, 3)), 8000L);
            try {
                Thread.sleep(delayMs);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                break;
            }
            resp = executeAuthedRawBody(method, path, headers, body, readTimeoutMs);
        }
        return resp;
    }

    private HttpResp executeAuthedFileUploadWith503Retry(String path, Map<String, String> headers, File sourceFile, int readTimeoutMs) throws IOException {
        HttpResp resp = executeAuthedFileUpload(path, headers, sourceFile, readTimeoutMs);
        for (int attempt = 0; attempt < MAX_UPLOAD_503_RETRIES && resp.statusCode == 503; attempt++) {
            long delayMs = resp.retryAfterMs > 0L
                    ? resp.retryAfterMs
                    : Math.min(1000L * (1L << Math.min(attempt, 3)), 8000L);
            try {
                Thread.sleep(delayMs);
            } catch (InterruptedException ie) {
                Thread.currentThread().interrupt();
                break;
            }
            resp = executeAuthedFileUpload(path, headers, sourceFile, readTimeoutMs);
        }
        return resp;
    }

    private HttpResp executeAuthedFileUpload(String path, Map<String, String> headers, File sourceFile, int readTimeoutMs) throws IOException {
        String fullUrl = getBaseUrl() + path;
        String usedToken = store.getAccessToken();
        HttpResp resp = executeRawFileUpload(fullUrl, headers, sourceFile, true, readTimeoutMs);
        if (resp.statusCode == 401 && store.getRefreshToken().length() > 0) {
            boolean refreshed = refreshTokenBlockingInternal(usedToken);
            if (refreshed) {
                resp = executeRawFileUpload(fullUrl, headers, sourceFile, true, readTimeoutMs);
            }
        }
        return resp;
    }

    private HttpResp executeRawFileUpload(String fullUrl, Map<String, String> extraHeaders, File sourceFile, boolean attachAuth, int readTimeoutMs) throws IOException {
        String currentUrl = fullUrl;
        String currentMethod = "POST";
        boolean currentAttachAuth = attachAuth;
        File currentFile = sourceFile;

        for (int hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            HttpURLConnection conn = null;
            boolean keepAliveEligible = false;
            try {
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod(currentMethod);

                conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
                conn.setRequestProperty("Accept", "application/json");

                if (currentAttachAuth) {
                    String token = store.getAccessToken();
                    if (token.length() > 0) {
                        conn.setRequestProperty("Authorization", "Bearer " + token);
                    }
                }

                if (extraHeaders != null) {
                    for (Map.Entry<String, String> e : extraHeaders.entrySet()) {
                        if (e.getKey() != null && e.getValue() != null) {
                            conn.setRequestProperty(e.getKey(), e.getValue());
                        }
                    }
                }

                if (currentFile != null && "POST".equals(currentMethod)) {
                    long fileLen = currentFile.length();
                    conn.setDoOutput(true);
                    if (fileLen > 0L && fileLen <= Integer.MAX_VALUE) {
                        conn.setFixedLengthStreamingMode((int) fileLen);
                    } else {
                        conn.setChunkedStreamingMode(16384);
                    }
                    FileInputStream fis = null;
                    OutputStream os = conn.getOutputStream();
                    try {
                        fis = new FileInputStream(currentFile);
                        byte[] buf = new byte[16384];
                        int n;
                        while ((n = fis.read(buf)) != -1) {
                            os.write(buf, 0, n);
                        }
                        os.flush();
                    } finally {
                        if (fis != null) {
                            try {
                                fis.close();
                            } catch (Exception ignored) {
                            }
                        }
                        try {
                            os.close();
                        } catch (Exception ignored) {
                        }
                    }
                }

                int status = conn.getResponseCode();
                if (isRedirectStatus(status) && hop < MAX_REDIRECT_HOPS) {
                    String loc = conn.getHeaderField("Location");
                    keepAliveEligible = drainAndCloseQuietly((status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    if (loc != null && loc.trim().length() > 0) {
                        String nextUrl = new URL(url, loc.trim()).toString();
                        currentAttachAuth = currentAttachAuth && isSameOriginAsBase(nextUrl);
                        if (status == 301 || status == 302 || status == 303) {
                            currentMethod = "GET";
                            currentFile = null;
                        }
                        currentUrl = nextUrl;
                        continue;
                    }
                }

                InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
                String respBody = readStreamToString(is);
                keepAliveEligible = true;
                long retryAfterMs = parseRetryAfterMs(conn.getHeaderField("Retry-After"));
                return new HttpResp(status, respBody, extractSetCookies(conn), retryAfterMs);
            } finally {
                if (conn != null && !keepAliveEligible) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("Too many redirects");
    }

    private HttpResp executeRaw(String method, String fullUrl, Map<String, String> extraHeaders, byte[] body, boolean attachAuth, int readTimeoutMs) throws IOException {
        String currentUrl = fullUrl;
        String currentMethod = method;
        byte[] currentBody = body;
        boolean currentAttachAuth = attachAuth;

        for (int hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            HttpURLConnection conn = null;
            boolean keepAliveEligible = false;
            try {
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod(currentMethod);

                conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
                conn.setRequestProperty("Accept", "application/json");

                if (currentAttachAuth) {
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

                if (currentBody != null) {
                    if (!hasContentType) {
                        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    }
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(currentBody.length);
                    OutputStream os = conn.getOutputStream();
                    try {
                        os.write(currentBody);
                        os.flush();
                    } finally {
                        os.close();
                    }
                }

                int status = conn.getResponseCode();
                if (isRedirectStatus(status) && hop < MAX_REDIRECT_HOPS) {
                    String loc = conn.getHeaderField("Location");
                    keepAliveEligible = drainAndCloseQuietly((status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    if (loc != null && loc.trim().length() > 0) {
                        String nextUrl = new URL(url, loc.trim()).toString();
                        currentAttachAuth = currentAttachAuth && isSameOriginAsBase(nextUrl);
                        if (status == 303 || ((status == 301 || status == 302) && "POST".equalsIgnoreCase(currentMethod))) {
                            currentMethod = "GET";
                            currentBody = null;
                        }
                        currentUrl = nextUrl;
                        continue;
                    }
                }

                InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
                String respBody = readStreamToString(is);
                keepAliveEligible = true;
                long retryAfterMs = parseRetryAfterMs(conn.getHeaderField("Retry-After"));
                return new HttpResp(status, respBody, extractSetCookies(conn), retryAfterMs);
            } finally {
                if (conn != null && !keepAliveEligible) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("Too many redirects");
    }

    private BytesResp executeRawBytes(String fullUrl, boolean attachAuth, int readTimeoutMs) throws IOException {
        String currentUrl = fullUrl;
        boolean currentAttachAuth = attachAuth;

        for (int hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            HttpURLConnection conn = null;
            boolean keepAliveEligible = false;
            try {
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("GET");

                conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
                conn.setRequestProperty("Accept", "*/*");

                if (currentAttachAuth) {
                    String token = store.getAccessToken();
                    if (token.length() > 0) {
                        conn.setRequestProperty("Authorization", "Bearer " + token);
                    }
                }

                int status = conn.getResponseCode();
                if (isRedirectStatus(status) && hop < MAX_REDIRECT_HOPS) {
                    String loc = conn.getHeaderField("Location");
                    keepAliveEligible = drainAndCloseQuietly((status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    if (loc != null && loc.trim().length() > 0) {
                        String nextUrl = new URL(url, loc.trim()).toString();
                        currentAttachAuth = currentAttachAuth && isSameOriginAsBase(nextUrl);
                        currentUrl = nextUrl;
                        continue;
                    }
                }
                if (status < 200 || status >= 300) {
                    keepAliveEligible = drainAndCloseQuietly(conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    return new BytesResp(status, null);
                }
                InputStream is = conn.getInputStream();
                byte[] data = readStreamToBytesBounded(is, MAX_MEDIA_DOWNLOAD_BYTES);
                keepAliveEligible = (data != null);
                return new BytesResp(status, data);
            } finally {
                if (conn != null && !keepAliveEligible) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("Too many redirects");
    }

    private int executeRawToFile(String fullUrl, boolean attachAuth, int readTimeoutMs, File targetFile) throws IOException {
        String currentUrl = fullUrl;
        boolean currentAttachAuth = attachAuth;

        for (int hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
            HttpURLConnection conn = null;
            boolean keepAliveEligible = false;
            try {
                URL url = new URL(currentUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(readTimeoutMs);
                conn.setUseCaches(false);
                conn.setInstanceFollowRedirects(false);
                conn.setRequestMethod("GET");

                conn.setRequestProperty("X-OpenClaude-Client-Mode", "native");
                conn.setRequestProperty("Accept", "*/*");

                if (currentAttachAuth) {
                    String token = store.getAccessToken();
                    if (token.length() > 0) {
                        conn.setRequestProperty("Authorization", "Bearer " + token);
                    }
                }

                int status = conn.getResponseCode();
                if (isRedirectStatus(status) && hop < MAX_REDIRECT_HOPS) {
                    String loc = conn.getHeaderField("Location");
                    keepAliveEligible = drainAndCloseQuietly((status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    if (loc != null && loc.trim().length() > 0) {
                        String nextUrl = new URL(url, loc.trim()).toString();
                        currentAttachAuth = currentAttachAuth && isSameOriginAsBase(nextUrl);
                        currentUrl = nextUrl;
                        continue;
                    }
                }
                if (status < 200 || status >= 300) {
                    keepAliveEligible = drainAndCloseQuietly(conn.getErrorStream(), MAX_ERROR_DRAIN_BYTES);
                    return status;
                }
                InputStream is = conn.getInputStream();
                boolean ok = streamToFileBounded(is, targetFile, MAX_MEDIA_DOWNLOAD_BYTES);
                keepAliveEligible = ok;
                return ok ? status : 0;
            } finally {
                if (conn != null && !keepAliveEligible) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("Too many redirects");
    }

    private static boolean streamToFileBounded(InputStream is, File targetFile, int maxBytes) throws IOException {
        if (is == null || targetFile == null) {
            return false;
        }
        FileOutputStream fos = null;
        boolean ok = false;
        try {
            fos = new FileOutputStream(targetFile);
            byte[] buf = new byte[8192];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1) {
                total += n;
                if (total > maxBytes) {
                    return false;
                }
                fos.write(buf, 0, n);
            }
            fos.flush();
            ok = total > 0;
            return ok;
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Exception ignored) {
                }
            }
            try {
                is.close();
            } catch (Exception ignored) {
            }
            if (!ok && targetFile.exists()) {
                targetFile.delete();
            }
        }
    }

    private static boolean isRedirectStatus(int status) {
        return status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
    }

    private static boolean drainAndCloseQuietly(InputStream is, int maxDrainBytes) {
        if (is == null) {
            return true;
        }
        boolean fullyDrained = false;
        try {
            byte[] buf = new byte[1024];
            int total = 0;
            int n;
            while ((n = is.read(buf)) != -1) {
                total += n;
                if (total > maxDrainBytes) {
                    return false;
                }
            }
            fullyDrained = true;
            return true;
        } catch (Exception ignored) {
            return false;
        } finally {
            try {
                is.close();
            } catch (Exception ignored) {
            }
        }
    }

    private static List<String> extractSetCookies(HttpURLConnection conn) {
        List<String> cookies = new ArrayList<String>();
        Map<String, List<String>> respHeaders = conn.getHeaderFields();
        if (respHeaders != null) {
            for (Map.Entry<String, List<String>> entry : respHeaders.entrySet()) {
                if (entry.getKey() != null && "Set-Cookie".equalsIgnoreCase(entry.getKey()) && entry.getValue() != null) {
                    cookies.addAll(entry.getValue());
                }
            }
        }
        return cookies;
    }

    private static long parseRetryAfterMs(String rawHeader) {
        if (rawHeader == null || rawHeader.trim().length() == 0) {
            return 0L;
        }
        try {
            long sec = Long.parseLong(rawHeader.trim());
            if (sec > 0L) {
                return Math.min(Math.max(sec * 1000L, 500L), 15000L);
            }
        } catch (NumberFormatException ignored) {
        }
        return 0L;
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
            s.createdAt = parseTimestamp(src, "createdAt", "created_at");
            s.lastAt = parseTimestamp(src, "lastAt", "last_at");
            s.updatedAt = parseTimestamp(src, "updatedAt", "updated_at");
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
                msg.dispatchOutcome = optStr(o, "_dispatchOutcome");
                String errorDetail = optStr(o, "_errorDetail");
                JSONObject userErr = o.optJSONObject("_userError");
                if (userErr != null) {
                    if (msg.errorCode.length() == 0) {
                        msg.errorCode = optStr(userErr, "code");
                    }
                    msg.errorMessage = optStr(userErr, "message");
                }
                JSONObject errSnap = o.optJSONObject("_errorCardSnapshot");
                if (errSnap != null && msg.errorMessage.length() == 0) {
                    msg.errorMessage = optStr(errSnap, "message");
                    if (msg.errorCode.length() == 0) {
                        msg.errorCode = optStr(errSnap, "code");
                    }
                }
                if (msg.errorCode.length() > 0 && msg.errorMessage.length() == 0 && errorDetail.length() > 0) {
                    msg.errorMessage = errorDetail;
                }
                if (msg.errorCode.length() > 0 || msg.errorMessage.length() > 0) {
                    if (TurnPresentation.compatibilityError(msg, msg.clientMessageId, rawText)
                            && rawText.indexOf('\n') < 0 && rawText.indexOf('\r') < 0) {
                        msg.text = "";
                    }
                    msg.errorMessage = HumanCopy.friendlyError(0, msg.errorCode, msg.errorMessage);
                    msg.errorTitle = "操作未能完成";
                    if ((TurnPresentation.unstarted(msg) || TurnPresentation.waiting(msg))
                            && !msg.clientMessageId.isEmpty() && !result.isEmpty()) {
                        Models.ChatMessage user = result.get(result.size() - 1);
                        if ("user".equals(user.role) && msg.clientMessageId.equals(user.clientMessageId)) {
                            user.errorCode = msg.errorCode;
                            user.dispatchOutcome = msg.dispatchOutcome;
                        }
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
                if (msg.clientMessageId.isEmpty() && TurnPresentation.callback(msg)) msg.clientMessageId = msg.id;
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

        String rawMarkdown = rawText.toString();
        assistant.rawText = rawMarkdown;
        MarkdownParser.ParsedAssistant parsed = MarkdownParser.parse(rawMarkdown);
        assistant.text = parsed.cleanedMarkdown;
        assistant.optionGroups = parsed.optionGroups;
        assistant.nextSuggestion = parsed.nextSuggestion;

        if (assistant.text.length() > 0
                || assistant.rawText.length() > 0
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
        String rawOut = optStr(o, "output");
        if (rawOut.length() == 0 && !o.isNull("outputJson")) {
            Object oj = o.opt("outputJson");
            if (oj != null) {
                rawOut = oj.toString();
            }
        }
        t.output = truncate(rawOut, 512);
        t.preview = truncate(optStr(o, "preview"), 256);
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
        p.expiresAt = parseTimestamp(o, "expiresAt", "expires_at");
        p.behavior = optStr(o, "behavior");
        p.settledReason = optStr(o, "reason");
        if (p.settledReason.length() == 0) {
            p.settledReason = optStr(o, "settledReason");
        }
        String status = optStr(o, "status").trim().toLowerCase(Locale.US);
        boolean statusSettled = "responded".equals(status)
                || "cancelled".equals(status)
                || "canceled".equals(status)
                || "expired".equals(status);
        p.settled = statusSettled || p.behavior.length() > 0 || o.optBoolean("settled", false);
        p.serverSettled = p.settled;
        if (p.settledReason.length() == 0
                && ("cancelled".equals(status) || "canceled".equals(status) || "expired".equals(status))) {
            p.settledReason = status;
        }

        JSONObject inputJson = o.optJSONObject("inputJson");
        if (inputJson == null) {
            inputJson = o.optJSONObject("toolInput");
        }
        if (HumanCopy.isComputerTool(p.toolName)) {
            String reason = inputJson != null ? optStr(inputJson, "computerReason").trim()
                    : optStr(o, "computerReason").trim();
            String summary = inputJson != null ? optStr(inputJson, "summary").trim()
                    : optStr(o, "summary").trim();
            boolean validKeys = inputJson != null && inputJson.length() == 2;
            boolean valid = validKeys
                    && HumanCopy.computerReasonHint(reason).length() > 0
                    && HumanCopy.isValidComputerSummary(summary);
            p.computerReason = reason;
            p.inputPreview = valid ? summary : "";
            p.approvalInvalid = !valid;
        } else {
            p.inputPreview = optStr(o, "inputPreview");
            if (p.inputPreview.length() == 0) {
                p.inputPreview = optStr(o, "description");
            }
            if (inputJson != null && p.inputPreview.length() == 0) {
                String[] keys = new String[] {
                        "summary", "description", "command", "file_path", "path", "url", "query", "prompt"
                };
                for (int ki = 0; ki < keys.length; ki++) {
                    String cand = optStr(inputJson, keys[ki]).trim();
                    if (cand.length() > 0) {
                        p.inputPreview = truncate(cand, 400);
                        break;
                    }
                }
                if (p.inputPreview.length() == 0) {
                    p.inputPreview = truncate(inputJson.toString(), 400);
                }
            }
        }
        JSONArray questions = inputJson != null ? inputJson.optJSONArray("questions") : null;
        if (questions == null) {
            questions = o.optJSONArray("questions");
        }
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
        p.isAskUserQuestion = "AskUserQuestion".equals(p.toolName)
                || "ask_user_question".equalsIgnoreCase(p.toolName)
                || "ask_question".equalsIgnoreCase(p.toolName)
                || (p.toolName != null && p.toolName.endsWith("__AskUserQuestion"))
                || !p.questions.isEmpty();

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

    private static JSONArray extractPermissionPromptsArray(JSONObject root) {
        if (root == null) {
            return null;
        }
        Object raw = root.opt("permissionPrompts");
        if (raw == null || raw == JSONObject.NULL) {
            JSONObject snap = root.optJSONObject("snapshot");
            if (snap != null) {
                raw = snap.opt("permissionPrompts");
            }
        }
        if (raw instanceof JSONObject) {
            return ((JSONObject) raw).optJSONArray("items");
        }
        if (raw instanceof JSONArray) {
            return (JSONArray) raw;
        }
        return null;
    }

    private static void parsePendingPermissionPromptsInto(JSONObject root, String sessionId, List<Models.PermissionRequestItem> out) {
        JSONArray promptsArr = extractPermissionPromptsArray(root);
        if (promptsArr == null || out == null) {
            return;
        }
        for (int i = 0; i < promptsArr.length(); i++) {
            JSONObject po = promptsArr.optJSONObject(i);
            if (po == null) {
                continue;
            }
            Models.PermissionRequestItem item = parsePermissionItem(po, sessionId);
            if (item.requestId.length() > 0 && !item.settled) {
                out.add(item);
            }
        }
    }

    private static void mergeTopLevelPermissionPrompts(JSONObject root, String sessionId, List<Models.ChatMessage> list) {
        JSONArray promptsArr = extractPermissionPromptsArray(root);
        if (promptsArr == null || promptsArr.length() == 0 || list == null) {
            return;
        }
        for (int i = 0; i < promptsArr.length(); i++) {
            JSONObject po = promptsArr.optJSONObject(i);
            if (po == null) {
                continue;
            }
            Models.PermissionRequestItem req = parsePermissionItem(po, sessionId);
            if (req.requestId.length() == 0) {
                continue;
            }
            Models.PermissionRequestItem existing = null;
            for (int j = list.size() - 1; j >= 0; j--) {
                Models.ChatMessage m = list.get(j);
                if (m.permission != null && req.requestId.equals(m.permission.requestId)) {
                    existing = m.permission;
                    break;
                }
            }
            if (existing != null) {
                if (req.settled) {
                    existing.settled = true;
                    existing.serverSettled = true;
                    if (req.behavior.length() > 0) {
                        existing.behavior = req.behavior;
                    }
                    if (req.settledReason.length() > 0) {
                        existing.settledReason = req.settledReason;
                    }
                    if (!req.selectedAnswers.isEmpty()) {
                        existing.selectedAnswers.putAll(req.selectedAnswers);
                    }
                } else if (existing.settled && !existing.serverSettled) {
                    existing.settled = false;
                    existing.behavior = "";
                    existing.settledReason = "";
                }
            } else if (!req.settled) {
                Models.ChatMessage permMsg = new Models.ChatMessage();
                permMsg.id = "perm_" + req.requestId;
                permMsg.localKey = permMsg.id;
                permMsg.role = "permission";
                long createdTs = parseTimestamp(po, "createdAt", "created_at");
                permMsg.ts = createdTs > 0L ? createdTs : System.currentTimeMillis();
                permMsg.permission = req;
                list.add(permMsg);
            }
        }
    }

    private static long parseTimestamp(JSONObject o, String key1, String key2) {
        long v = parseSingleTimestamp(o, key1);
        if (v > 0L) {
            return v;
        }
        return parseSingleTimestamp(o, key2);
    }

    private static long parseSingleTimestamp(JSONObject o, String key) {
        if (o == null || key == null || o.isNull(key)) {
            return 0L;
        }
        Object raw = o.opt(key);
        if (raw == null || raw == JSONObject.NULL) {
            return 0L;
        }
        if (raw instanceof Number) {
            long val = ((Number) raw).longValue();
            if (val <= 0L) {
                return 0L;
            }
            return val < 100000000000L ? (val * 1000L) : val;
        }
        if (raw instanceof String) {
            return parseTimestampString((String) raw);
        }
        return 0L;
    }

    public static long parseTimestampString(String raw) {
        if (raw == null) {
            return 0L;
        }
        String s = raw.trim();
        int len = s.length();
        if (len == 0) {
            return 0L;
        }
        boolean allDigits = true;
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            if (c < '0' || c > '9') {
                allDigits = false;
                break;
            }
        }
        if (allDigits) {
            try {
                long v = Long.parseLong(s);
                if (v <= 0L) {
                    return 0L;
                }
                return v < 100000000000L ? (v * 1000L) : v;
            } catch (NumberFormatException ignored) {
                return 0L;
            }
        }
        // Pure Java 8 lock-free ISO-8601 parser: YYYY-MM-DD[T ]HH:mm:ss(.sss)?(Z|+HH:MM|-HH:MM)
        if (len < 19 || s.charAt(4) != '-' || s.charAt(7) != '-'
                || (s.charAt(10) != 'T' && s.charAt(10) != 't' && s.charAt(10) != ' ')
                || s.charAt(13) != ':' || s.charAt(16) != ':') {
            return 0L;
        }
        int year = parseFixedInt(s, 0, 4);
        int month = parseFixedInt(s, 5, 2);
        int day = parseFixedInt(s, 8, 2);
        int hour = parseFixedInt(s, 11, 2);
        int minute = parseFixedInt(s, 14, 2);
        int second = parseFixedInt(s, 17, 2);
        if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31
                || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60) {
            return 0L;
        }
        int p = 19;
        int millis = 0;
        if (p < len && s.charAt(p) == '.') {
            p++;
            int fracDigits = 0;
            while (p < len && s.charAt(p) >= '0' && s.charAt(p) <= '9') {
                if (fracDigits < 3) {
                    millis = millis * 10 + (s.charAt(p) - '0');
                }
                fracDigits++;
                p++;
            }
            while (fracDigits < 3) {
                millis *= 10;
                fracDigits++;
            }
        }
        long tzOffsetMs = 0L;
        if (p < len) {
            char tz = s.charAt(p);
            if (tz == 'Z' || tz == 'z') {
                tzOffsetMs = 0L;
            } else if (tz == '+' || tz == '-') {
                int sign = (tz == '+') ? 1 : -1;
                int tzHour = parseFixedInt(s, p + 1, 2);
                int tzMin = 0;
                if (p + 3 < len && s.charAt(p + 3) == ':') {
                    tzMin = parseFixedInt(s, p + 4, 2);
                } else if (p + 4 < len) {
                    tzMin = parseFixedInt(s, p + 3, 2);
                }
                if (tzHour < 0 || tzMin < 0) {
                    return 0L;
                }
                tzOffsetMs = sign * ((tzHour * 60L + tzMin) * 60000L);
            }
        }
        GregorianCalendar cal = new GregorianCalendar(TimeZone.getTimeZone("UTC"), Locale.US);
        cal.clear();
        cal.set(year, month - 1, day, hour, minute, Math.min(second, 59));
        cal.set(Calendar.MILLISECOND, millis);
        return cal.getTimeInMillis() - tzOffsetMs;
    }

    private static int parseFixedInt(String s, int offset, int count) {
        if (offset < 0 || offset + count > s.length()) {
            return -1;
        }
        int val = 0;
        for (int i = 0; i < count; i++) {
            char c = s.charAt(offset + i);
            if (c < '0' || c > '9') {
                return -1;
            }
            val = val * 10 + (c - '0');
        }
        return val;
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
        final long retryAfterMs;

        HttpResp(int statusCode, String body, List<String> setCookies, long retryAfterMs) {
            this.statusCode = statusCode;
            this.body = body != null ? body : "";
            this.setCookies = setCookies != null ? setCookies : new ArrayList<String>();
            this.retryAfterMs = retryAfterMs;
        }

        boolean is2xx() {
            return statusCode >= 200 && statusCode < 300;
        }
    }

    private static final class SignedUrlEntry {
        final String signedUrl;
        final long expiresAtMs;

        SignedUrlEntry(String signedUrl, long expiresAtMs) {
            this.signedUrl = signedUrl;
            this.expiresAtMs = expiresAtMs;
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
