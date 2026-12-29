package com.clarvy.android.storage;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import com.clarvy.android.model.Models;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.Charset;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.TimeUnit;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public final class ClarvyStore {

    public static final String DEFAULT_BASE_URL = "https://38.55.252.217";

    private static final Charset UTF8 = Charset.forName("UTF-8");
    private static final String PREF_MAIN = "clarvy_store_v1";
    private static final String PREF_MESSAGES = "clarvy_msg_cache_v1";
    private static final String MSG_CACHE_DIR_NAME = "msg_cache";

    private static final String KEY_BASE_URL = "base_url";
    private static final String KEY_ACCESS_TOKEN = "access_token";
    private static final String KEY_REFRESH_TOKEN = "refresh_token";
    private static final String KEY_ACCESS_EXP = "access_exp";
    private static final String KEY_REFRESH_EXP = "refresh_exp";
    private static final String KEY_USER_JSON = "user_json";
    private static final String KEY_THEME_MODE = "theme_mode";
    private static final String KEY_HAPTIC_ENABLED = "haptic_enabled";
    private static final String KEY_SELECTED_MODEL = "selected_model_id";
    private static final String KEY_SELECTED_EFFORT = "selected_effort";
    private static final String KEY_ACTIVE_SESSION = "active_session_id";
    private static final String KEY_CACHED_SESSIONS = "cached_sessions_json";
    private static final String KEY_CACHED_SESSION_COUNT = "cached_session_count";
    private static final String KEY_OAUTH_STATE = "pending_oauth_state";
    private static final String KEY_OAUTH_VERIFIER = "pending_oauth_verifier";
    private static final String KEY_OAUTH_ORIGIN = "pending_oauth_origin";
    private static final String KEY_OAUTH_TS = "pending_oauth_ts";

    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEYSTORE_ALIAS = "clarvy_auth_aes_v1";
    private static final String CIPHER_TRANSFORMATION = "AES/GCM/NoPadding";
    private static final String ENC_PREFIX_V1 = "enc_v1:";
    private static final int GCM_TAG_BITS = 128;

    private static final int MAX_CACHED_MESSAGES = 200;
    private static final long MSG_SAVE_DEBOUNCE_MS = 1500L;

    private final SharedPreferences prefs;
    private final SharedPreferences msgPrefs;
    private final File msgCacheDir;
    private final ScheduledExecutorService ioExecutor;

    private final Object cryptoLock = new Object();
    private SecretKey cachedAuthKey = null;
    private boolean accessTokenLoaded = false;
    private boolean refreshTokenLoaded = false;
    private String cachedAccessToken = "";
    private String cachedRefreshToken = "";

    private final Object saveLock = new Object();
    private final Map<String, ScheduledFuture<?>> pendingMessageFutures = new HashMap<String, ScheduledFuture<?>>();
    private final Map<String, PendingMessageSave> pendingMessageSaves = new HashMap<String, PendingMessageSave>();
    private final android.util.LruCache<String, List<Models.ChatMessage>> recentMessagesCache =
            new android.util.LruCache<String, List<Models.ChatMessage>>(4);

    public interface MessagesCallback {
        void onLoaded(List<Models.ChatMessage> messages);
    }

    private volatile int cachedSessionCount;
    private volatile boolean clearingInProgress = false;
    private volatile long clearGeneration = 0L;

    public ClarvyStore(Context context) {
        Context appCtx = context.getApplicationContext();
        if (appCtx == null) {
            appCtx = context;
        }
        this.prefs = appCtx.getSharedPreferences(PREF_MAIN, Context.MODE_PRIVATE);
        this.msgPrefs = appCtx.getSharedPreferences(PREF_MESSAGES, Context.MODE_PRIVATE);
        File filesDir = appCtx.getFilesDir();
        this.msgCacheDir = filesDir != null ? new File(filesDir, MSG_CACHE_DIR_NAME) : null;
        this.ioExecutor = Executors.newSingleThreadScheduledExecutor(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable r) {
                Thread t = new Thread(r, "clarvy-store-io");
                t.setDaemon(true);
                return t;
            }
        });
        this.cachedSessionCount = prefs.getInt(KEY_CACHED_SESSION_COUNT, 0);
    }

    public String getBaseUrl() {
        String saved = prefs.getString(KEY_BASE_URL, DEFAULT_BASE_URL);
        return normalizeBaseUrl(saved);
    }

    public void setBaseUrl(String baseUrl) {
        String normalized = normalizeBaseUrl(baseUrl);
        prefs.edit().putString(KEY_BASE_URL, normalized).apply();
        recentMessagesCache.evictAll();
    }

    private static String normalizeBaseUrl(String raw) {
        if (raw == null) {
            return DEFAULT_BASE_URL;
        }
        String trimmed = raw.trim();
        if (trimmed.length() == 0) {
            return DEFAULT_BASE_URL;
        }
        if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
            trimmed = "https://" + trimmed;
        }
        while (trimmed.endsWith("/") && trimmed.length() > "https://".length()) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        return trimmed;
    }

    public List<Models.ServerPreset> getServerPresets() {
        return Models.ServerPreset.defaults();
    }

    public void savePendingOAuth(String state, String verifier, String origin) {
        prefs.edit()
                .putString(KEY_OAUTH_STATE, state != null ? state : "")
                .putString(KEY_OAUTH_VERIFIER, verifier != null ? verifier : "")
                .putString(KEY_OAUTH_ORIGIN, origin != null ? normalizeBaseUrl(origin) : DEFAULT_BASE_URL)
                .putLong(KEY_OAUTH_TS, System.currentTimeMillis())
                .apply();
    }

    public String getPendingOAuthState() {
        return prefs.getString(KEY_OAUTH_STATE, "");
    }

    public String getPendingOAuthVerifier() {
        return prefs.getString(KEY_OAUTH_VERIFIER, "");
    }

    public String getPendingOAuthOrigin() {
        return prefs.getString(KEY_OAUTH_ORIGIN, DEFAULT_BASE_URL);
    }

    public long getPendingOAuthTs() {
        return prefs.getLong(KEY_OAUTH_TS, 0L);
    }

    public void clearPendingOAuth() {
        prefs.edit()
                .remove(KEY_OAUTH_STATE)
                .remove(KEY_OAUTH_VERIFIER)
                .remove(KEY_OAUTH_ORIGIN)
                .remove(KEY_OAUTH_TS)
                .apply();
    }

    public String getAccessToken() {
        synchronized (cryptoLock) {
            if (!accessTokenLoaded) {
                cachedAccessToken = readAndMigrateTokenLocked(KEY_ACCESS_TOKEN);
                accessTokenLoaded = true;
            }
            return cachedAccessToken;
        }
    }

    public String getRefreshToken() {
        synchronized (cryptoLock) {
            if (!refreshTokenLoaded) {
                cachedRefreshToken = readAndMigrateTokenLocked(KEY_REFRESH_TOKEN);
                refreshTokenLoaded = true;
            }
            return cachedRefreshToken;
        }
    }

    public long getAccessExp() {
        return prefs.getLong(KEY_ACCESS_EXP, 0L);
    }

    public long getRefreshExp() {
        return prefs.getLong(KEY_REFRESH_EXP, 0L);
    }

    public boolean hasSession() {
        return getAccessToken().length() > 0 || getRefreshToken().length() > 0;
    }

    public void saveTokens(Models.AuthTokens tokens) {
        if (tokens == null) {
            return;
        }
        String accessPlain = safeStr(tokens.accessToken);
        String refreshPlain = safeStr(tokens.refreshToken);
        synchronized (cryptoLock) {
            cachedAccessToken = accessPlain;
            cachedRefreshToken = refreshPlain;
            accessTokenLoaded = true;
            refreshTokenLoaded = true;

            SharedPreferences.Editor ed = prefs.edit();
            ed.putString(KEY_ACCESS_TOKEN, encryptTokenOrFallbackLocked(accessPlain));
            ed.putString(KEY_REFRESH_TOKEN, encryptTokenOrFallbackLocked(refreshPlain));
            ed.putLong(KEY_ACCESS_EXP, tokens.accessExp);
            ed.putLong(KEY_REFRESH_EXP, tokens.refreshExp);
            ed.apply();
        }
    }

    public void saveManualToken(String accessToken) {
        String accessPlain = safeStr(accessToken).trim();
        synchronized (cryptoLock) {
            cachedAccessToken = accessPlain;
            cachedRefreshToken = "";
            accessTokenLoaded = true;
            refreshTokenLoaded = true;

            SharedPreferences.Editor ed = prefs.edit();
            ed.putString(KEY_ACCESS_TOKEN, encryptTokenOrFallbackLocked(accessPlain));
            ed.putString(KEY_REFRESH_TOKEN, "");
            ed.putLong(KEY_ACCESS_EXP, 0L);
            ed.putLong(KEY_REFRESH_EXP, 0L);
            ed.apply();
        }
    }

    public void clearAuth() {
        synchronized (cryptoLock) {
            cachedAccessToken = "";
            cachedRefreshToken = "";
            cachedAuthKey = null;
            accessTokenLoaded = true;
            refreshTokenLoaded = true;

            SharedPreferences.Editor ed = prefs.edit();
            ed.remove(KEY_ACCESS_TOKEN);
            ed.remove(KEY_REFRESH_TOKEN);
            ed.remove(KEY_ACCESS_EXP);
            ed.remove(KEY_REFRESH_EXP);
            ed.remove(KEY_USER_JSON);
            ed.remove(KEY_ACTIVE_SESSION);
            ed.apply();
        }
    }

    private SecretKey getOrCreateAuthKeyLocked() throws Exception {
        if (cachedAuthKey != null) {
            return cachedAuthKey;
        }
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        if (ks.containsAlias(KEYSTORE_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                SecretKey existing = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                if (existing != null) {
                    cachedAuthKey = existing;
                    return existing;
                }
            }
            ks.deleteEntry(KEYSTORE_ALIAS);
        }
        KeyGenerator keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        keyGenerator.init(spec);
        SecretKey generated = keyGenerator.generateKey();
        cachedAuthKey = generated;
        return generated;
    }

    private String encryptTokenOrFallbackLocked(String plain) {
        if (plain == null || plain.length() == 0) {
            return "";
        }
        try {
            SecretKey key = getOrCreateAuthKeyLocked();
            Cipher cipher = Cipher.getInstance(CIPHER_TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key);
            byte[] iv = cipher.getIV();
            byte[] cipherBytes = cipher.doFinal(plain.getBytes(UTF8));
            if (iv == null || iv.length == 0 || cipherBytes == null || cipherBytes.length == 0) {
                return plain;
            }
            return ENC_PREFIX_V1
                    + Base64.encodeToString(iv, Base64.NO_WRAP)
                    + ":"
                    + Base64.encodeToString(cipherBytes, Base64.NO_WRAP);
        } catch (Throwable ignored) {
            // Safe degradation when AndroidKeyStore is unavailable on a device/emulator
            return plain;
        }
    }

    private String readAndMigrateTokenLocked(String prefKey) {
        String stored = prefs.getString(prefKey, "");
        if (stored == null || stored.length() == 0) {
            return "";
        }
        if (stored.startsWith(ENC_PREFIX_V1)) {
            String rest = stored.substring(ENC_PREFIX_V1.length());
            int sep = rest.indexOf(':');
            if (sep <= 0 || sep >= rest.length() - 1) {
                prefs.edit().remove(prefKey).apply();
                return "";
            }
            try {
                byte[] iv = Base64.decode(rest.substring(0, sep), Base64.NO_WRAP);
                byte[] ct = Base64.decode(rest.substring(sep + 1), Base64.NO_WRAP);
                SecretKey key = getOrCreateAuthKeyLocked();
                Cipher cipher = Cipher.getInstance(CIPHER_TRANSFORMATION);
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(GCM_TAG_BITS, iv));
                byte[] plainBytes = cipher.doFinal(ct);
                return new String(plainBytes, UTF8);
            } catch (Throwable ignored) {
                // Corrupted ciphertext or invalidated keystore entry: clean up safely without crashing
                cachedAuthKey = null;
                prefs.edit().remove(prefKey).apply();
                return "";
            }
        }
        // Legacy plaintext token: return immediately and silently re-encrypt on disk
        String migrated = encryptTokenOrFallbackLocked(stored);
        if (migrated.startsWith(ENC_PREFIX_V1)) {
            prefs.edit().putString(prefKey, migrated).apply();
        }
        return stored;
    }

    public Models.UserProfile getUser() {
        String raw = prefs.getString(KEY_USER_JSON, "");
        if (raw == null || raw.trim().length() == 0) {
            return null;
        }
        try {
            JSONObject obj = new JSONObject(raw);
            Models.UserProfile u = new Models.UserProfile();
            u.id = obj.optString("id", "");
            u.email = obj.optString("email", "");
            u.role = obj.optString("role", "");
            u.displayName = obj.optString("displayName", "");
            u.avatarUrl = obj.optString("avatarUrl", "");
            u.credits = obj.optString("credits", "");
            u.walletCredits = obj.optString("walletCredits", "");
            u.periodCredits = obj.optString("periodCredits", "");
            u.emailVerified = obj.optBoolean("emailVerified", false);
            u.studioAvailable = obj.optBoolean("studioAvailable", false);
            return u;
        } catch (Exception e) {
            return null;
        }
    }

    public void saveUser(Models.UserProfile user) {
        if (user == null) {
            prefs.edit().remove(KEY_USER_JSON).apply();
            return;
        }
        try {
            JSONObject obj = new JSONObject();
            obj.put("id", safeStr(user.id));
            obj.put("email", safeStr(user.email));
            obj.put("role", safeStr(user.role));
            obj.put("displayName", safeStr(user.displayName));
            obj.put("avatarUrl", safeStr(user.avatarUrl));
            obj.put("credits", safeStr(user.credits));
            obj.put("walletCredits", safeStr(user.walletCredits));
            obj.put("periodCredits", safeStr(user.periodCredits));
            obj.put("emailVerified", user.emailVerified);
            obj.put("studioAvailable", user.studioAvailable);
            prefs.edit().putString(KEY_USER_JSON, obj.toString()).apply();
        } catch (Exception ignored) {
        }
    }

    public String getThemeMode() {
        String mode = prefs.getString(KEY_THEME_MODE, "system");
        if (!"light".equals(mode) && !"dark".equals(mode) && !"system".equals(mode)) {
            return "system";
        }
        return mode;
    }

    public void setThemeMode(String mode) {
        String valid = "system";
        if ("light".equals(mode) || "dark".equals(mode) || "system".equals(mode)) {
            valid = mode;
        }
        prefs.edit().putString(KEY_THEME_MODE, valid).apply();
    }

    public boolean isHapticEnabled() {
        return prefs.getBoolean(KEY_HAPTIC_ENABLED, true);
    }

    public void setHapticEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_HAPTIC_ENABLED, enabled).apply();
    }

    public String getSelectedModelId() {
        String s = prefs.getString(KEY_SELECTED_MODEL, "");
        return s != null ? s : "";
    }

    public void setSelectedModelId(String modelId) {
        prefs.edit().putString(KEY_SELECTED_MODEL, safeStr(modelId)).apply();
    }

    public String getSelectedEffort() {
        String s = prefs.getString(KEY_SELECTED_EFFORT, "");
        return s != null ? s : "";
    }

    public void setSelectedEffort(String effort) {
        prefs.edit().putString(KEY_SELECTED_EFFORT, safeStr(effort)).apply();
    }

    public String getActiveSessionId() {
        String s = prefs.getString(KEY_ACTIVE_SESSION, "");
        return s != null ? s : "";
    }

    public void setActiveSessionId(String sessionId) {
        prefs.edit().putString(KEY_ACTIVE_SESSION, safeStr(sessionId)).apply();
    }

    public List<Models.SessionMeta> getCachedSessions() {
        List<Models.SessionMeta> list = new ArrayList<Models.SessionMeta>();
        String raw = prefs.getString(KEY_CACHED_SESSIONS, "");
        if (raw == null || raw.trim().length() == 0) {
            return list;
        }
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) {
                    continue;
                }
                Models.SessionMeta s = new Models.SessionMeta();
                s.id = o.optString("id", "");
                s.agentId = o.optString("agentId", "");
                s.title = o.optString("title", "");
                s.modelId = o.optString("modelId", "");
                s.projectId = o.optString("projectId", "");
                s.runState = o.optString("runState", "");
                s.lastOutcome = o.optString("lastOutcome", "");
                s.lastErrorCode = o.optString("lastErrorCode", "");
                s.lastMessagePreview = o.optString("lastMessagePreview", "");
                s.pinned = o.optBoolean("pinned", false);
                s.archived = o.optBoolean("archived", false);
                s.unread = o.optBoolean("unread", false);
                s.createdAt = o.optLong("createdAt", 0L);
                s.lastAt = o.optLong("lastAt", 0L);
                s.updatedAt = o.optLong("updatedAt", 0L);
                s.messageCount = o.optInt("messageCount", 0);
                if (s.id.length() > 0) {
                    list.add(s);
                }
            }
            if (cachedSessionCount != list.size()) {
                cachedSessionCount = list.size();
                prefs.edit().putInt(KEY_CACHED_SESSION_COUNT, cachedSessionCount).apply();
            }
        } catch (Exception ignored) {
        }
        return list;
    }

    public void saveCachedSessions(List<Models.SessionMeta> sessions) {
        if (sessions == null) {
            cachedSessionCount = 0;
            ioExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    prefs.edit()
                            .remove(KEY_CACHED_SESSIONS)
                            .putInt(KEY_CACHED_SESSION_COUNT, 0)
                            .apply();
                }
            });
            return;
        }
        final List<Models.SessionMeta> snapshot = copySessions(sessions);
        final int count = snapshot.size();
        cachedSessionCount = count;
        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    JSONArray arr = new JSONArray();
                    for (int i = 0; i < snapshot.size(); i++) {
                        Models.SessionMeta s = snapshot.get(i);
                        JSONObject o = new JSONObject();
                        o.put("id", safeStr(s.id));
                        o.put("agentId", safeStr(s.agentId));
                        o.put("title", safeStr(s.title));
                        o.put("modelId", safeStr(s.modelId));
                        o.put("projectId", safeStr(s.projectId));
                        o.put("runState", safeStr(s.runState));
                        o.put("lastOutcome", safeStr(s.lastOutcome));
                        o.put("lastErrorCode", safeStr(s.lastErrorCode));
                        o.put("lastMessagePreview", safeStr(s.lastMessagePreview));
                        o.put("pinned", s.pinned);
                        o.put("archived", s.archived);
                        o.put("unread", s.unread);
                        o.put("createdAt", s.createdAt);
                        o.put("lastAt", s.lastAt);
                        o.put("updatedAt", s.updatedAt);
                        o.put("messageCount", s.messageCount);
                        arr.put(o);
                    }
                    prefs.edit()
                            .putString(KEY_CACHED_SESSIONS, arr.toString())
                            .putInt(KEY_CACHED_SESSION_COUNT, count)
                            .apply();
                } catch (Exception ignored) {
                }
            }
        });
    }

    public List<Models.ChatMessage> getCachedMessagesFromMemory(String sessionId) {
        if (sessionId == null || sessionId.trim().length() == 0) {
            return null;
        }
        String key = sessionId.trim();
        synchronized (saveLock) {
            PendingMessageSave pending = pendingMessageSaves.get(key);
            if (pending != null) {
                if (pending.delete || pending.messages == null) {
                    return new ArrayList<Models.ChatMessage>();
                }
                return copyMessagesTail(pending.messages);
            }
        }
        String memKey = getBaseUrl() + "|" + key;
        List<Models.ChatMessage> cached = recentMessagesCache.get(memKey);
        return cached != null ? copyMessagesTail(cached) : null;
    }

    public void getCachedMessagesAsync(final String sessionId,
                                       final android.os.Handler callbackHandler,
                                       final MessagesCallback cb) {
        if (cb == null) {
            return;
        }
        if (sessionId == null || sessionId.trim().length() == 0) {
            cb.onLoaded(new ArrayList<Models.ChatMessage>());
            return;
        }
        List<Models.ChatMessage> memHit = getCachedMessagesFromMemory(sessionId);
        if (memHit != null) {
            cb.onLoaded(memHit);
            return;
        }
        final String key = sessionId.trim();
        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                final List<Models.ChatMessage> loaded = getCachedMessages(key);
                if (callbackHandler != null) {
                    callbackHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            cb.onLoaded(loaded);
                        }
                    });
                } else {
                    cb.onLoaded(loaded);
                }
            }
        });
    }

    public List<Models.ChatMessage> getCachedMessages(String sessionId) {
        List<Models.ChatMessage> list = new ArrayList<Models.ChatMessage>();
        if (sessionId == null || sessionId.trim().length() == 0) {
            return list;
        }
        String key = sessionId.trim();

        synchronized (saveLock) {
            PendingMessageSave pending = pendingMessageSaves.get(key);
            if (pending != null) {
                if (pending.delete || pending.messages == null) {
                    return list;
                }
                return copyMessagesTail(pending.messages);
            }
        }

        String memKey = getBaseUrl() + "|" + key;
        List<Models.ChatMessage> memCached = recentMessagesCache.get(memKey);
        if (memCached != null) {
            return copyMessagesTail(memCached);
        }

        // 1. Prefer independent file in filesDir/msg_cache/<originHash>_<safeId>.json
        File cacheFile = getMessageCacheFile(key);
        if (cacheFile != null && cacheFile.isFile()) {
            String raw = readFileUtf8(cacheFile);
            if (raw != null && raw.trim().length() > 0) {
                parseMessagesJsonInto(raw, list);
                recentMessagesCache.put(memKey, copyMessagesTail(list));
                return list;
            }
        }

        // 2. Fallback & migrate from legacy SharedPreferences
        String legacyKey = "s_" + key;
        String legacyRaw = msgPrefs.getString(legacyKey, "");
        if (legacyRaw != null && legacyRaw.trim().length() > 0) {
            parseMessagesJsonInto(legacyRaw, list);
            if (!list.isEmpty()) {
                saveCachedMessagesAsync(key, list, true);
            }
            msgPrefs.edit().remove(legacyKey).apply();
        }
        return list;
    }

    public void saveCachedMessages(String sessionId, List<Models.ChatMessage> messages) {
        saveCachedMessagesAsync(sessionId, messages, true);
    }

    public void saveCachedMessagesAsync(String sessionId, List<Models.ChatMessage> messages, boolean immediate) {
        if (sessionId == null || sessionId.trim().length() == 0) {
            return;
        }
        List<Models.ChatMessage> preCopied = (messages == null) ? null : copyMessagesTail(messages);
        savePreCopiedMessagesAsync(sessionId, preCopied, immediate);
    }

    public void savePreCopiedMessagesAsync(String sessionId, List<Models.ChatMessage> preCopiedMessages, boolean immediate) {
        if (sessionId == null || sessionId.trim().length() == 0) {
            return;
        }
        final String key = sessionId.trim();
        final String memKey = getBaseUrl() + "|" + key;
        if (preCopiedMessages == null) {
            recentMessagesCache.remove(memKey);
        } else {
            recentMessagesCache.put(memKey, preCopiedMessages);
        }
        final PendingMessageSave saveItem = (preCopiedMessages == null)
                ? new PendingMessageSave(null, true)
                : new PendingMessageSave(preCopiedMessages, false);

        synchronized (saveLock) {
            ScheduledFuture<?> existing = pendingMessageFutures.remove(key);
            if (existing != null) {
                existing.cancel(false);
            }
            pendingMessageSaves.put(key, saveItem);
            long delayMs = immediate ? 0L : MSG_SAVE_DEBOUNCE_MS;
            if (!ioExecutor.isShutdown()) {
                ScheduledFuture<?> future = ioExecutor.schedule(new Runnable() {
                    @Override
                    public void run() {
                        flushPendingMessageSave(key);
                    }
                }, delayMs, TimeUnit.MILLISECONDS);
                pendingMessageFutures.put(key, future);
            }
        }
    }

    private void flushPendingMessageSave(String sessionKey) {
        PendingMessageSave item;
        synchronized (saveLock) {
            item = pendingMessageSaves.remove(sessionKey);
            pendingMessageFutures.remove(sessionKey);
        }
        if (item == null) {
            return;
        }

        File target = getMessageCacheFile(sessionKey);
        if (item.delete || item.messages == null) {
            if (target != null && target.exists()) {
                target.delete();
            }
            String legacyKey = "s_" + sessionKey;
            if (msgPrefs.contains(legacyKey)) {
                msgPrefs.edit().remove(legacyKey).apply();
            }
            return;
        }

        if (target == null) {
            return;
        }
        try {
            File parent = target.getParentFile();
            if (parent != null && !parent.exists()) {
                parent.mkdirs();
            }
            JSONArray arr = new JSONArray();
            for (int i = 0; i < item.messages.size(); i++) {
                Models.ChatMessage m = item.messages.get(i);
                if (m != null) {
                    arr.put(serializeMessage(m));
                }
            }
            byte[] data = arr.toString().getBytes(UTF8);
            writeFileAtomically(target, data);

            String legacyKey = "s_" + sessionKey;
            if (msgPrefs.contains(legacyKey)) {
                msgPrefs.edit().remove(legacyKey).apply();
            }
        } catch (Exception ignored) {
        }
    }

    public int getCachedSessionCount() {
        return Math.max(0, cachedSessionCount);
    }

    public long getCacheSizeBytes() {
        if (clearingInProgress) {
            return 0L;
        }
        long total = 0L;
        if (msgCacheDir != null && msgCacheDir.isDirectory()) {
            File[] files = msgCacheDir.listFiles();
            if (files != null) {
                for (int i = 0; i < files.length; i++) {
                    File f = files[i];
                    if (f != null && f.isFile() && !f.getName().endsWith(".tmp")) {
                        total += f.length();
                    }
                }
            }
        }
        String cachedSessionsRaw = prefs.getString(KEY_CACHED_SESSIONS, "");
        if (cachedSessionsRaw != null && cachedSessionsRaw.length() > 0) {
            total += cachedSessionsRaw.getBytes(UTF8).length;
        }
        return total;
    }

    public String formatCacheSize() {
        long bytes = getCacheSizeBytes();
        if (bytes <= 0L) {
            return "暂无缓存";
        }
        if (bytes < 1024L) {
            return "1 KB";
        }
        if (bytes < 1024L * 1024L) {
            long kb = (bytes + 512L) / 1024L;
            if (kb < 1L) {
                kb = 1L;
            }
            return kb + " KB";
        }
        double mb = bytes / (1024.0 * 1024.0);
        return String.format(Locale.US, "%.1f MB", mb);
    }

    public void clearCaches() {
        recentMessagesCache.evictAll();
        synchronized (saveLock) {
            for (ScheduledFuture<?> f : pendingMessageFutures.values()) {
                if (f != null) {
                    f.cancel(false);
                }
            }
            pendingMessageFutures.clear();
            pendingMessageSaves.clear();
        }

        cachedSessionCount = 0;
        final long gen = ++clearGeneration;
        clearingInProgress = true;

        prefs.edit()
                .remove(KEY_CACHED_SESSIONS)
                .putInt(KEY_CACHED_SESSION_COUNT, 0)
                .apply();
        msgPrefs.edit().clear().apply();

        if (!ioExecutor.isShutdown()) {
            ioExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (msgCacheDir != null && msgCacheDir.isDirectory()) {
                            File[] files = msgCacheDir.listFiles();
                            if (files != null) {
                                for (int i = 0; i < files.length; i++) {
                                    File f = files[i];
                                    if (f != null) {
                                        f.delete();
                                    }
                                }
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        if (clearGeneration == gen) {
                            clearingInProgress = false;
                        }
                    }
                }
            });
        } else {
            clearingInProgress = false;
        }
    }

    public void flushPendingSavesSync() {
        List<String> keysToFlush;
        synchronized (saveLock) {
            for (ScheduledFuture<?> f : pendingMessageFutures.values()) {
                if (f != null) {
                    f.cancel(false);
                }
            }
            pendingMessageFutures.clear();
            if (pendingMessageSaves.isEmpty()) {
                return;
            }
            keysToFlush = new ArrayList<String>(pendingMessageSaves.keySet());
        }
        for (int i = 0; i < keysToFlush.size(); i++) {
            flushPendingMessageSave(keysToFlush.get(i));
        }
    }

    public void shutdown() {
        flushPendingSavesSync();
        recentMessagesCache.evictAll();
        ioExecutor.shutdown();
        try {
            ioExecutor.awaitTermination(500L, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    // --- File I/O Helpers (Java 8 & API 24 compatible) ---

    private File getMessageCacheFile(String sessionId) {
        if (msgCacheDir == null || sessionId == null || sessionId.length() == 0) {
            return null;
        }
        String originTag = Integer.toHexString(getBaseUrl().hashCode());
        return new File(msgCacheDir, originTag + "_" + safeFileId(sessionId) + ".json");
    }

    private static String safeFileId(String sessionId) {
        StringBuilder sb = new StringBuilder();
        int maxPrefix = Math.min(sessionId.length(), 64);
        for (int i = 0; i < maxPrefix; i++) {
            char c = sessionId.charAt(i);
            if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
                    || (c >= '0' && c <= '9') || c == '-' || c == '_') {
                sb.append(c);
            } else {
                sb.append('_');
            }
        }
        sb.append('_').append(Integer.toHexString(sessionId.hashCode()));
        return sb.toString();
    }

    private static void writeFileAtomically(File target, byte[] data) throws Exception {
        File tmp = new File(target.getParentFile(), target.getName() + ".tmp");
        FileOutputStream fos = null;
        try {
            fos = new FileOutputStream(tmp);
            fos.write(data);
            fos.flush();
            try {
                fos.getFD().sync();
            } catch (Exception ignored) {
            }
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (Exception ignored) {
                }
            }
        }
        if (!tmp.renameTo(target)) {
            if (target.exists()) {
                target.delete();
            }
            if (!tmp.renameTo(target)) {
                tmp.delete();
            }
        }
    }

    private static String readFileUtf8(File file) {
        FileInputStream fis = null;
        try {
            fis = new FileInputStream(file);
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) != -1) {
                baos.write(buf, 0, n);
            }
            return new String(baos.toByteArray(), UTF8);
        } catch (Exception e) {
            return "";
        } finally {
            if (fis != null) {
                try {
                    fis.close();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static void parseMessagesJsonInto(String raw, List<Models.ChatMessage> out) {
        try {
            JSONArray arr = new JSONArray(raw);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) {
                    continue;
                }
                Models.ChatMessage m = deserializeMessage(o);
                if (m != null) {
                    out.add(m);
                }
            }
        } catch (Exception ignored) {
        }
    }

    // --- Defensive Snapshots ---

    private static List<Models.SessionMeta> copySessions(List<Models.SessionMeta> src) {
        List<Models.SessionMeta> out = new ArrayList<Models.SessionMeta>();
        if (src == null) {
            return out;
        }
        for (int i = 0; i < src.size(); i++) {
            Models.SessionMeta s = src.get(i);
            if (s == null) {
                continue;
            }
            Models.SessionMeta c = new Models.SessionMeta();
            c.id = s.id;
            c.agentId = s.agentId;
            c.title = s.title;
            c.modelId = s.modelId;
            c.projectId = s.projectId;
            c.runState = s.runState;
            c.lastOutcome = s.lastOutcome;
            c.lastErrorCode = s.lastErrorCode;
            c.lastMessagePreview = s.lastMessagePreview;
            c.pinned = s.pinned;
            c.archived = s.archived;
            c.unread = s.unread;
            c.createdAt = s.createdAt;
            c.lastAt = s.lastAt;
            c.updatedAt = s.updatedAt;
            c.messageCount = s.messageCount;
            out.add(c);
        }
        return out;
    }

    private static List<Models.ChatMessage> copyMessagesTail(List<Models.ChatMessage> src) {
        List<Models.ChatMessage> out = new ArrayList<Models.ChatMessage>();
        if (src == null || src.isEmpty()) {
            return out;
        }
        int start = 0;
        if (src.size() > MAX_CACHED_MESSAGES) {
            start = src.size() - MAX_CACHED_MESSAGES;
        }
        for (int i = start; i < src.size(); i++) {
            Models.ChatMessage s = src.get(i);
            if (s == null) {
                continue;
            }
            Models.ChatMessage c = new Models.ChatMessage();
            c.id = s.id;
            c.localKey = s.localKey;
            c.clientMessageId = s.clientMessageId;
            c.role = s.role;
            c.text = s.text;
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
            c.streaming = false;

            if (s.media != null && !s.media.isEmpty()) {
                for (int j = 0; j < s.media.size(); j++) {
                    Models.MediaAttachment a = s.media.get(j);
                    if (a == null) {
                        continue;
                    }
                    Models.MediaAttachment ca = new Models.MediaAttachment();
                    ca.kind = a.kind;
                    ca.url = a.url;
                    ca.mimeType = a.mimeType;
                    ca.filename = a.filename;
                    ca.size = a.size;
                    c.media.add(ca);
                }
            }

            if (s.tools != null && !s.tools.isEmpty()) {
                for (int j = 0; j < s.tools.size(); j++) {
                    Models.ToolItem t = s.tools.get(j);
                    if (t == null) {
                        continue;
                    }
                    Models.ToolItem ct = new Models.ToolItem();
                    ct.blockId = t.blockId;
                    ct.toolName = t.toolName;
                    ct.summary = capStr(t.summary, 256);
                    ct.inputPreview = capStr(t.inputPreview, 256);
                    ct.output = capStr(t.output, 512);
                    ct.preview = capStr(t.preview, 256);
                    ct.isError = t.isError;
                    ct.running = false;
                    ct.durationMs = t.durationMs;
                    c.tools.add(ct);
                }
            }

            if (s.optionGroups != null && !s.optionGroups.isEmpty()) {
                copyOptionGroupsInto(s.optionGroups, c.optionGroups);
            }

            if (s.permission != null) {
                Models.PermissionRequestItem p = s.permission;
                Models.PermissionRequestItem cp = new Models.PermissionRequestItem();
                cp.requestId = p.requestId;
                cp.peerId = p.peerId;
                cp.toolName = p.toolName;
                cp.inputPreview = p.inputPreview;
                cp.computerReason = p.computerReason;
                cp.expiresAt = p.expiresAt;
                cp.approvalInvalid = p.approvalInvalid;
                cp.behavior = p.behavior;
                cp.settledReason = p.settledReason;
                cp.isAskUserQuestion = p.isAskUserQuestion;
                cp.settled = p.settled;
                cp.serverSettled = p.serverSettled;
                if (p.questions != null && !p.questions.isEmpty()) {
                    copyOptionGroupsInto(p.questions, cp.questions);
                }
                if (p.selectedAnswers != null && !p.selectedAnswers.isEmpty()) {
                    cp.selectedAnswers.putAll(p.selectedAnswers);
                }
                c.permission = cp;
            }
            out.add(c);
        }
        return out;
    }

    private static void copyOptionGroupsInto(List<Models.OptionGroup> src, List<Models.OptionGroup> dst) {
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
            dst.add(cg);
        }
    }

    // --- JSON Serialization ---

    private static JSONObject serializeMessage(Models.ChatMessage m) throws Exception {
        JSONObject o = new JSONObject();
        o.put("id", safeStr(m.id));
        o.put("localKey", safeStr(m.localKey));
        o.put("clientMessageId", safeStr(m.clientMessageId));
        o.put("role", safeStr(m.role));
        o.put("text", safeStr(m.text));
        o.put("thinkingText", safeStr(m.thinkingText));
        o.put("status", safeStr(m.status));
        o.put("errorCode", safeStr(m.errorCode));
        o.put("dispatchOutcome", safeStr(m.dispatchOutcome));
        o.put("errorTitle", safeStr(m.errorTitle));
        o.put("errorMessage", safeStr(m.errorMessage));
        o.put("nextSuggestion", safeStr(m.nextSuggestion));
        o.put("ts", m.ts);
        o.put("thinkingDurationMs", m.thinkingDurationMs);
        o.put("thinkingExpanded", m.thinkingExpanded);
        o.put("streaming", false);

        if (m.media != null && !m.media.isEmpty()) {
            JSONArray ma = new JSONArray();
            for (int i = 0; i < m.media.size(); i++) {
                Models.MediaAttachment a = m.media.get(i);
                if (a == null) {
                    continue;
                }
                JSONObject ao = new JSONObject();
                ao.put("kind", safeStr(a.kind));
                ao.put("url", safeStr(a.url));
                ao.put("mimeType", safeStr(a.mimeType));
                ao.put("filename", safeStr(a.filename));
                ao.put("size", a.size);
                ma.put(ao);
            }
            o.put("media", ma);
        }

        if (m.tools != null && !m.tools.isEmpty()) {
            JSONArray ta = new JSONArray();
            for (int i = 0; i < m.tools.size(); i++) {
                Models.ToolItem t = m.tools.get(i);
                if (t == null) {
                    continue;
                }
                JSONObject to = new JSONObject();
                to.put("blockId", safeStr(t.blockId));
                to.put("toolName", safeStr(t.toolName));
                to.put("summary", capStr(t.summary, 256));
                to.put("inputPreview", capStr(t.inputPreview, 256));
                to.put("output", capStr(t.output, 512));
                to.put("preview", capStr(t.preview, 256));
                to.put("isError", t.isError);
                to.put("running", false);
                to.put("durationMs", t.durationMs);
                ta.put(to);
            }
            o.put("tools", ta);
        }

        if (m.optionGroups != null && !m.optionGroups.isEmpty()) {
            o.put("optionGroups", serializeOptionGroups(m.optionGroups));
        }

        if (m.permission != null) {
            Models.PermissionRequestItem p = m.permission;
            JSONObject po = new JSONObject();
            po.put("requestId", safeStr(p.requestId));
            po.put("peerId", safeStr(p.peerId));
            po.put("toolName", safeStr(p.toolName));
            po.put("inputPreview", safeStr(p.inputPreview));
            po.put("computerReason", safeStr(p.computerReason));
            po.put("expiresAt", p.expiresAt);
            po.put("approvalInvalid", p.approvalInvalid);
            po.put("behavior", safeStr(p.behavior));
            po.put("settledReason", safeStr(p.settledReason));
            po.put("isAskUserQuestion", p.isAskUserQuestion);
            po.put("settled", p.settled);
            po.put("serverSettled", p.serverSettled);
            if (p.questions != null && !p.questions.isEmpty()) {
                po.put("questions", serializeOptionGroups(p.questions));
            }
            if (p.selectedAnswers != null && !p.selectedAnswers.isEmpty()) {
                JSONObject ans = new JSONObject();
                for (Map.Entry<String, String> entry : p.selectedAnswers.entrySet()) {
                    ans.put(entry.getKey(), safeStr(entry.getValue()));
                }
                po.put("selectedAnswers", ans);
            }
            o.put("permission", po);
        }
        return o;
    }

    private static JSONArray serializeOptionGroups(List<Models.OptionGroup> groups) throws Exception {
        JSONArray ga = new JSONArray();
        for (int i = 0; i < groups.size(); i++) {
            Models.OptionGroup g = groups.get(i);
            if (g == null) {
                continue;
            }
            JSONObject go = new JSONObject();
            go.put("question", safeStr(g.question));
            go.put("multi", g.multi);
            JSONArray oa = new JSONArray();
            if (g.options != null) {
                for (int j = 0; j < g.options.size(); j++) {
                    Models.OptionItem oi = g.options.get(j);
                    if (oi == null) {
                        continue;
                    }
                    JSONObject oio = new JSONObject();
                    oio.put("label", safeStr(oi.label));
                    oio.put("desc", safeStr(oi.desc));
                    oa.put(oio);
                }
            }
            go.put("options", oa);
            ga.put(go);
        }
        return ga;
    }

    private static Models.ChatMessage deserializeMessage(JSONObject o) {
        Models.ChatMessage m = new Models.ChatMessage();
        m.id = o.optString("id", "");
        m.localKey = o.optString("localKey", "");
        m.clientMessageId = o.optString("clientMessageId", "");
        m.role = o.optString("role", "");
        m.text = o.optString("text", "");
        m.thinkingText = o.optString("thinkingText", "");
        m.status = o.optString("status", "");
        m.errorCode = o.optString("errorCode", "");
        m.dispatchOutcome = o.optString("dispatchOutcome", "");
        m.errorTitle = o.optString("errorTitle", "");
        m.errorMessage = o.optString("errorMessage", "");
        m.nextSuggestion = o.optString("nextSuggestion", "");
        m.ts = o.optLong("ts", 0L);
        m.thinkingDurationMs = o.optLong("thinkingDurationMs", 0L);
        m.thinkingExpanded = o.optBoolean("thinkingExpanded", false);
        m.streaming = false;

        JSONArray ma = o.optJSONArray("media");
        if (ma != null) {
            for (int i = 0; i < ma.length(); i++) {
                JSONObject ao = ma.optJSONObject(i);
                if (ao == null) {
                    continue;
                }
                Models.MediaAttachment a = new Models.MediaAttachment();
                a.kind = ao.optString("kind", "");
                a.url = ao.optString("url", "");
                a.mimeType = ao.optString("mimeType", "");
                a.filename = ao.optString("filename", "");
                a.size = ao.optLong("size", 0L);
                m.media.add(a);
            }
        }

        JSONArray ta = o.optJSONArray("tools");
        if (ta != null) {
            for (int i = 0; i < ta.length(); i++) {
                JSONObject to = ta.optJSONObject(i);
                if (to == null) {
                    continue;
                }
                Models.ToolItem t = new Models.ToolItem();
                t.blockId = to.optString("blockId", "");
                t.toolName = to.optString("toolName", "");
                t.summary = to.optString("summary", "");
                t.inputPreview = to.optString("inputPreview", "");
                t.output = to.optString("output", "");
                t.preview = to.optString("preview", "");
                t.isError = to.optBoolean("isError", false);
                t.running = false;
                t.durationMs = to.optLong("durationMs", 0L);
                m.tools.add(t);
            }
        }

        JSONArray ga = o.optJSONArray("optionGroups");
        if (ga != null) {
            deserializeOptionGroups(ga, m.optionGroups);
        }

        JSONObject po = o.optJSONObject("permission");
        if (po != null) {
            Models.PermissionRequestItem p = new Models.PermissionRequestItem();
            p.requestId = po.optString("requestId", "");
            p.peerId = po.optString("peerId", "");
            p.toolName = po.optString("toolName", "");
            p.inputPreview = po.optString("inputPreview", "");
            p.computerReason = po.optString("computerReason", "");
            p.expiresAt = po.optLong("expiresAt", 0L);
            p.approvalInvalid = po.optBoolean("approvalInvalid", false);
            p.behavior = po.optString("behavior", "");
            p.settledReason = po.optString("settledReason", "");
            p.isAskUserQuestion = po.optBoolean("isAskUserQuestion", false);
            p.settled = po.optBoolean("settled", false);
            p.serverSettled = po.optBoolean("serverSettled", p.settled);
            JSONArray qArr = po.optJSONArray("questions");
            if (qArr != null) {
                deserializeOptionGroups(qArr, p.questions);
            }
            JSONObject ans = po.optJSONObject("selectedAnswers");
            if (ans != null) {
                Iterator<String> keys = ans.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    p.selectedAnswers.put(k, ans.optString(k, ""));
                }
            }
            m.permission = p;
        }
        return m;
    }

    private static void deserializeOptionGroups(JSONArray ga, List<Models.OptionGroup> out) {
        for (int i = 0; i < ga.length(); i++) {
            JSONObject go = ga.optJSONObject(i);
            if (go == null) {
                continue;
            }
            Models.OptionGroup g = new Models.OptionGroup();
            g.question = go.optString("question", "");
            g.multi = go.optBoolean("multi", false);
            JSONArray oa = go.optJSONArray("options");
            if (oa != null) {
                for (int j = 0; j < oa.length(); j++) {
                    JSONObject oio = oa.optJSONObject(j);
                    if (oio == null) {
                        continue;
                    }
                    g.options.add(new Models.OptionItem(
                            oio.optString("label", ""),
                            oio.optString("desc", "")
                    ));
                }
            }
            out.add(g);
        }
    }

    private static String safeStr(String s) {
        return s != null ? s : "";
    }

    private static String capStr(String s, int maxLen) {
        if (s == null || s.length() == 0) {
            return "";
        }
        return s.length() <= maxLen ? s : s.substring(0, maxLen);
    }

    private static final class PendingMessageSave {
        final List<Models.ChatMessage> messages;
        final boolean delete;

        PendingMessageSave(List<Models.ChatMessage> messages, boolean delete) {
            this.messages = messages;
            this.delete = delete;
        }
    }
}
